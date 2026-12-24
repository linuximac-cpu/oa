import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface StoredSecretFile {
  version: 1;
  mode: 'electron_safe_storage' | 'aes_256_gcm';
  entries: Record<string, string>; // key -> base64 payload
}

/**
 * 本地密钥安全存储：
 * - 在 Electron 桌面运行时优先调用操作系统钥匙串（macOS Keychain / Windows DPAPI）加密；
 * - 在纯 Node 测试/CLI 环境回退至本机指纹派生的 AES-256-GCM 加密文件（0600 权限），绝不明文落盘。
 */
export class SecretStore {
  private readonly filePath: string;
  private readonly safeStorage?: SafeStorageLike;

  constructor(dataDir: string, safeStorage?: SafeStorageLike) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'secrets.vault.json');
    this.safeStorage = safeStorage;
  }

  private deriveLocalKey(): Buffer {
    const seed = `${os.hostname()}::${os.userInfo().username}::${this.filePath}::fvti-oa-vault-v1`;
    return crypto.createHash('sha256').update(seed).digest();
  }

  private useSafeStorage(): boolean {
    try {
      return Boolean(this.safeStorage && this.safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  private encrypt(plain: string): { mode: StoredSecretFile['mode']; payload: string } {
    if (this.useSafeStorage() && this.safeStorage) {
      const buf = this.safeStorage.encryptString(plain);
      return { mode: 'electron_safe_storage', payload: buf.toString('base64') };
    }
    const key = this.deriveLocalKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      mode: 'aes_256_gcm',
      payload: Buffer.concat([iv, tag, enc]).toString('base64'),
    };
  }

  private decrypt(mode: StoredSecretFile['mode'], payload: string): string {
    const raw = Buffer.from(payload, 'base64');
    if (mode === 'electron_safe_storage') {
      if (!this.safeStorage) {
        throw new Error('当前环境缺少系统钥匙串支持，无法解密安全凭据');
      }
      return this.safeStorage.decryptString(raw);
    }
    const key = this.deriveLocalKey();
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const enc = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  }

  private readVault(): StoredSecretFile {
    if (!fs.existsSync(this.filePath)) {
      return { version: 1, mode: this.useSafeStorage() ? 'electron_safe_storage' : 'aes_256_gcm', entries: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as StoredSecretFile;
      if (parsed && parsed.entries && typeof parsed.entries === 'object') {
        return parsed;
      }
    } catch {
      // ignore corrupted vault and re-init
    }
    return { version: 1, mode: this.useSafeStorage() ? 'electron_safe_storage' : 'aes_256_gcm', entries: {} };
  }

  private writeVault(vault: StoredSecretFile): void {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(vault, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  setSecret(key: string, value: string): void {
    const vault = this.readVault();
    const trimmed = value.trim();
    if (!trimmed) {
      delete vault.entries[key];
      this.writeVault(vault);
      return;
    }
    const { mode, payload } = this.encrypt(trimmed);
    // 若加密模式变化，重新加密全部已有条目以保持一致
    if (vault.mode !== mode && Object.keys(vault.entries).length > 0) {
      const migrated: Record<string, string> = {};
      for (const [k, v] of Object.entries(vault.entries)) {
        try {
          const oldPlain = this.decrypt(vault.mode, v);
          migrated[k] = this.encrypt(oldPlain).payload;
        } catch {
          // skip unreadable entry
        }
      }
      vault.entries = migrated;
    }
    vault.mode = mode;
    vault.entries[key] = payload;
    this.writeVault(vault);
  }

  getSecret(key: string): string {
    const vault = this.readVault();
    const payload = vault.entries[key];
    if (!payload) return '';
    try {
      return this.decrypt(vault.mode, payload);
    } catch {
      return '';
    }
  }

  hasSecret(key: string): boolean {
    const vault = this.readVault();
    return Boolean(vault.entries[key]);
  }

  deleteSecret(key: string): void {
    const vault = this.readVault();
    delete vault.entries[key];
    this.writeVault(vault);
  }
}
