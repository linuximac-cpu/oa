export interface SensitiveFileCheckResult {
  blocked: boolean;
  reason?: string;
  matchedPatterns: string[];
}

const SENSITIVE_FILENAME_RULES: { label: string; regex: RegExp }[] = [
  { label: '文件名含 apiKey/API密钥', regex: /(api[-_ ]?key|apikey|默认业务空间[-_ ]?apikey)/i },
  { label: '文件名含 AccessKey/Secret', regex: /(access[-_ ]?key|secret[-_ ]?key|credentials?\.json)/i },
  { label: '私钥或环境密钥文件后缀', regex: /\.(env|pem|key|p12|pfx|keystore)$/i },
  { label: 'SSH 私钥文件', regex: /(^|[\\/])(id_rsa|id_ed25519|id_ecdsa)(\.|$)/i },
];

const SENSITIVE_CONTENT_RULES: { label: string; regex: RegExp }[] = [
  { label: '包含大模型/云服务 API Key（sk-...）', regex: /\bsk-[a-zA-Z0-9._-]{16,}\b/ },
  { label: '包含阿里云 AccessKey ID（LTAI...）', regex: /\bLTAI[a-zA-Z0-9]{12,}\b/ },
  { label: '包含阿里云百炼/DashScope 密钥导出字段', regex: /(dashScope|openAICompatible|maas\.aliyuncs\.com)[\s\S]{0,400}(apiKey|sk-)/i },
  { label: '包含 API Key 键值表格（apiKey / apiHost）', regex: /(^|[\r\n,"'\s])(apiKey|api_key|accessKeySecret|secretKey|secret_key)["']?\s*[,=:\t]\s*["']?[A-Za-z0-9._-]{10,}/im },
  { label: '包含私钥证书头（PRIVATE KEY）', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/ },
];

const TEXT_INSPECT_EXT_RE = /\.(csv|tsv|txt|json|env|yml|yaml|ini|conf|cfg|log|xml|html|htm|md|properties)$/i;

/**
 * 敏感密钥 / API Key 文件防泄漏防火墙：
 * 在文件导入归档前与浏览器上传前双重拦截，严防将阿里云 apiKey CSV、AccessKey、私钥等敏感文件误导入或误上传至校内系统。
 */
export function detectSensitiveCredentialFile(
  fileName: string,
  content?: Uint8Array | Buffer | string
): SensitiveFileCheckResult {
  const matchedPatterns: string[] = [];
  const baseName = (fileName || '').split(/[\\/]/).pop() || '';

  for (const rule of SENSITIVE_FILENAME_RULES) {
    if (rule.regex.test(baseName)) {
      matchedPatterns.push(rule.label);
    }
  }

  if (content !== undefined) {
    let text = '';
    if (typeof content === 'string') {
      text = content.slice(0, 128 * 1024);
    } else {
      // 对文本类后缀扫描前 128KB；对其他二进制文件也抽检前 32KB 文本防伪装后缀
      const limit = TEXT_INSPECT_EXT_RE.test(baseName) ? 128 * 1024 : 32 * 1024;
      const slice = content.subarray(0, Math.min(content.byteLength, limit));
      text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
    }

    for (const rule of SENSITIVE_CONTENT_RULES) {
      if (rule.regex.test(text)) {
        matchedPatterns.push(rule.label);
      }
    }
  }

  const unique = Array.from(new Set(matchedPatterns));
  if (unique.length > 0) {
    return {
      blocked: true,
      matchedPatterns: unique,
      reason: `安全拦截：文件「${baseName || '未命名文件'}」疑似包含敏感密钥或 API Key（${unique.join('；')}），已禁止导入及上传至任何外部/校内系统！请核对并更换为正确的采购明细/业务附件。`,
    };
  }
  return { blocked: false, matchedPatterns: [] };
}
