import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Browser, BrowserContext, chromium, Page } from 'playwright-core';
import {
  AppSettings,
  PdfQualityValidationResult,
  PortalSystemEntry,
  validateExportedPdf,
} from '../../packages/core';
import { LocalDb } from '../store/localDb';
import { SecretStore } from '../store/secretStore';

export type PortalSystemId = PortalSystemEntry['system'];

export interface SessionEnsureResult {
  ok: boolean;
  needsCaptcha?: boolean;
  recoveredFromTimeout?: boolean;
  message: string;
  page?: Page;
}

export interface DiscoveredPortalIcon {
  text: string;
  href?: string;
  matchedSystem?: PortalSystemId;
}

export interface WindowMatchCriteria {
  urlPatterns?: string[];
  /** 若为 true，则仅允许主窗口 URL 命中至少一个 urlPatterns，防止普通列表页/主窗口仅靠正文关键字误命中弹窗 */
  requireUrlPatternMatch?: boolean;
  titleKeywords?: string[];
  contentKeywords?: string[];
  requiredFieldLabels?: string[];
  buttonKeywords?: string[];
  excludeUrlPatterns?: string[];
}

function detectSystemChromePath(configuredPath?: string): string | undefined {
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/microsoft-edge',
          ];
  return candidates.find((p) => fs.existsSync(p));
}

/**
 * 会话管家（SessionManager）：
 * 1. 统一从 https://sso.fvti.cn/login 登录 WebVPN 与校内统一身份认证；
 * 2. 登录成功后以「信息门户」为统一枢纽，点击各业务系统图标直达 OA / 采购 / 资产 / 财务；
 * 3. 内置心跳保活定时任务与「掉线嗅探 + 静默重登自愈」机制；
 * 4. 内置 CDP 底层 `Page.printToPDF`，静默导出高清 A4 PDF 彻底告别手动另存。
 */
export class SessionManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private portalPage: Page | null = null;
  private systemPages = new Map<PortalSystemId, Page>();
  private systemHomeUrls = new Map<PortalSystemId, string>();
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastActivityAt = 0;

  constructor(
    private readonly db: LocalDb,
    private readonly secrets: SecretStore,
    private readonly onStatus?: (msg: string) => void
  ) {
    this.loadSessionMeta();
  }

  private getSessionStatePath(): string {
    return path.join(this.db.getDataDir(), 'session-state.json');
  }

  private getSessionMetaPath(): string {
    return path.join(this.db.getDataDir(), 'session-meta.json');
  }

  private loadSessionMeta(): void {
    try {
      const metaPath = this.getSessionMetaPath();
      if (!fs.existsSync(metaPath)) return;
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        systemHomeUrls?: Partial<Record<PortalSystemId, string>>;
      };
      if (parsed.systemHomeUrls) {
        for (const [k, v] of Object.entries(parsed.systemHomeUrls)) {
          if (v && /^https?:\/\//i.test(v)) {
            this.systemHomeUrls.set(k as PortalSystemId, v);
          }
        }
      }
    } catch {
      // ignore corrupted meta
    }
  }

  getSystemHomeUrl(system: PortalSystemId): string | undefined {
    return this.systemHomeUrls.get(system);
  }

  rememberSystemHomeUrl(system: PortalSystemId, url: string): void {
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (system === 'oa' && /newColl|printForm\.jsp|method=detail|method=summary|openFrom=listPending/i.test(url)) {
      return;
    }
    this.systemHomeUrls.set(system, url);
    try {
      const obj: Record<string, string> = {};
      for (const [k, v] of this.systemHomeUrls.entries()) obj[k] = v;
      fs.writeFileSync(this.getSessionMetaPath(), JSON.stringify({ systemHomeUrls: obj }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // non-fatal
    }
  }

  async saveSessionState(): Promise<void> {
    if (!this.context) return;
    try {
      const statePath = this.getSessionStatePath();
      await this.context.storageState({ path: statePath });
      try {
        fs.chmodSync(statePath, 0o600);
      } catch {
        // ignore chmod on Windows
      }
    } catch {
      // non-fatal if context is closing
    }
  }

  private emit(msg: string): void {
    this.onStatus?.(msg);
  }

  async ensureBrowser(): Promise<BrowserContext> {
    if (this.context && this.browser?.isConnected()) {
      try {
        // 检测 context 是否仍存活（macOS 上关闭全部窗口后 browser 可能仍连接但 context 已关闭）
        this.context.pages();
        return this.context;
      } catch {
        this.context = null;
        this.portalPage = null;
        this.systemPages.clear();
      }
    }

    const settings = this.db.getSettings();
    if (!this.browser || !this.browser.isConnected()) {
      const executablePath = detectSystemChromePath(settings.chromeExecutablePath);
      if (!executablePath) {
        throw new Error(
          '未在本机找到 Chrome 或 Edge 浏览器。请在「一次配置」中指定 Chrome 可执行文件路径，或先安装 Google Chrome。'
        );
      }

      this.browser = await chromium.launch({
        executablePath,
        headless: settings.headlessMode,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        ],
      });
      this.browser.on('disconnected', () => {
        this.browser = null;
        this.context = null;
        this.portalPage = null;
        this.systemPages.clear();
      });
    }

    const statePath = this.getSessionStatePath();
    const hasSavedState = fs.existsSync(statePath);

    try {
      this.context = await this.browser.newContext({
        viewport: { width: 1366, height: 860 },
        acceptDownloads: true,
        ignoreHTTPSErrors: true,
        ...(hasSavedState ? { storageState: statePath } : {}),
      });
    } catch {
      try {
        // 若旧 storageState 损坏则退回全新上下文
        this.context = await this.browser.newContext({
          viewport: { width: 1366, height: 860 },
          acceptDownloads: true,
          ignoreHTTPSErrors: true,
        });
      } catch {
        // 如果旧浏览器进程已不可新建上下文，重新启动新浏览器实例
        await this.browser.close().catch(() => {});
        this.browser = null;
        return this.ensureBrowser();
      }
    }

    const activeCtx = this.context;
    activeCtx.on('close', () => {
      if (this.context === activeCtx) {
        this.context = null;
        this.portalPage = null;
        this.systemPages.clear();
      }
    });

    // 在可视窗口模式下，用户于自动化浏览器内点击「下载」复核附件时，自动将其按真实文件名保存到系统「下载」夹（避免落入 Playwright 临时目录引发误判）
    if (!settings.headlessMode) {
      this.context.on('page', (openedPage) => {
        openedPage.on('download', async (download) => {
          try {
            const suggested = (download.suggestedFilename() || `oa_download_${Date.now()}`).replace(/[\\/:*?"<>|]+/g, '_');
            const downloadsDir = path.join(os.homedir(), 'Downloads');
            fs.mkdirSync(downloadsDir, { recursive: true });
            const ext = path.extname(suggested);
            const stem = ext ? suggested.slice(0, -ext.length) : suggested;
            let target = path.join(downloadsDir, suggested);
            let idx = 1;
            while (fs.existsSync(target) && idx < 50) {
              target = path.join(downloadsDir, `${stem}(${idx})${ext}`);
              idx++;
            }
            await download.saveAs(target);
            this.emit(`已将浏览器下载文件保存至「下载」夹：${path.basename(target)}`);
          } catch {
            // ignore canceled downloads
          }
        });
      });
    }

    this.portalPage = null;
    this.systemPages.clear();
    this.startKeepAlive();
    return this.context;
  }

  async close(): Promise<void> {
    this.stopKeepAlive();
    await this.saveSessionState();
    this.systemPages.clear();
    this.portalPage = null;
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }

  startKeepAlive(): void {
    this.stopKeepAlive();
    const settings = this.db.getSettings();
    const intervalMs = Math.max(2, settings.keepAliveMinutes || 8) * 60 * 1000;
    this.keepAliveTimer = setInterval(() => {
      void this.performKeepAlivePing();
    }, intervalMs);
    this.keepAliveTimer.unref?.();
  }

  stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  async performKeepAlivePing(): Promise<boolean> {
    if (!this.portalPage || this.portalPage.isClosed()) return false;
    try {
      const expired = await this.isPageSessionExpired(this.portalPage);
      if (expired) {
        this.emit('保活检测发现信息门户会话已离线，准备在下次操作前自动重登');
        return false;
      }
      // 无副作用轻量心跳（触发一次页面上下文活跃刷新）
      await this.portalPage.evaluate(() => {
        window.dispatchEvent(new Event('mousemove'));
        return document.title;
      });
      this.lastActivityAt = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 检测任意业务页是否已触发 WebVPN / 统一身份认证超时离线（穿透主文档与全部 iframe）
   */
  async isPageSessionExpired(page: Page): Promise<boolean> {
    if (page.isClosed()) return true;
    try {
      const settings = this.db.getSettings();
      const loginHost = (() => {
        try {
          return new URL(settings.ssoLoginUrl).hostname;
        } catch {
          return 'sso.fvti.cn';
        }
      })();
      const url = page.url();
      if (!url || url === 'about:blank') return true;
      if (url.includes('/login') || (url.includes(loginHost) && /login|auth|cas/i.test(url))) {
        return true;
      }

      for (const frame of page.frames().filter((f) => !f.isDetached())) {
        const expired = await frame
          .evaluate(() => {
            const text = (document.body?.innerText || '').slice(0, 1500);
            const hasPasswordBox = Boolean(
              document.querySelector(
                'input[type="password"]:not([disabled]), input[placeholder*="密码"]:not([disabled])'
              )
            );
            if (hasPasswordBox && /登录|统一身份认证|学号|工号|账号|WebVPN/i.test(text)) {
              return true;
            }
            return /会话已过期|登录已超时|请重新登录|认证失效|Session\s*Expired|超时退出/i.test(text);
          })
          .catch(() => false);
        if (expired) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /**
   * 登录 https://sso.fvti.cn/login 并进入校内信息门户：
   * - 支持 Vue/React SPA 异步渲染、嵌套 iframe 与开放 Shadow DOM；
   * - 精准匹配「请输入学号/工号」「请输入密码」以及图形「校验码」；
   * - 若页面包含图形校验码或企业微信扫码，自动填完账号密码后将浏览器置顶并聚焦校验码框，交由经办人手动输入校验码。
   */
  async ensurePortalLoggedIn(forceRelogin = false): Promise<SessionEnsureResult> {
    const context = await this.ensureBrowser();
    const settings = this.db.getSettings();
    const username = settings.ssoUsername.trim();
    const password = this.secrets.getSecret('ssoPassword');

    if (!this.portalPage || this.portalPage.isClosed()) {
      this.portalPage = await context.newPage();
    }

    if (!forceRelogin && this.portalPage.url() && this.portalPage.url() !== 'about:blank') {
      const expired = await this.isPageSessionExpired(this.portalPage);
      if (!expired) {
        return { ok: true, message: '信息门户会话在线', page: this.portalPage };
      }
    }

    this.emit(`正在访问统一认证入口：${settings.ssoLoginUrl}`);
    await this.portalPage.goto(settings.ssoLoginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.portalPage.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

    // 等待 SPA/iframe 渲染完成（最长 12 秒），边等边判断是否已自动跳入信息门户或出现登录框
    let loginFrame: import('playwright-core').Frame | null = null;
    let detectedMeta: {
      foundUser: boolean;
      foundPass: boolean;
      hasCaptcha: boolean;
      userInShadow?: boolean;
      passInShadow?: boolean;
    } = { foundUser: false, foundPass: false, hasCaptcha: false };

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (!(await this.isPageSessionExpired(this.portalPage))) {
        this.lastActivityAt = Date.now();
        return { ok: true, message: '已复用有效登录会话并进入信息门户', page: this.portalPage };
      }

      for (const frame of this.portalPage.frames().filter((f) => !f.isDetached())) {
        const probe = await frame
          .evaluate(() => {
            const collectInputs = (root: Document | ShadowRoot): HTMLInputElement[] => {
              const out: HTMLInputElement[] = [];
              const walker = (node: Document | ShadowRoot | Element) => {
                const els = node.querySelectorAll('*');
                for (const el of Array.from(els)) {
                  if (el.tagName === 'INPUT') out.push(el as HTMLInputElement);
                  if ((el as HTMLElement).shadowRoot) walker((el as HTMLElement).shadowRoot!);
                }
              };
              walker(root);
              return out;
            };

            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 10 && r.height > 10 && st.visibility !== 'hidden' && st.display !== 'none';
            };

            const allInputs = collectInputs(document).filter(
              (el) =>
                isVis(el) &&
                !el.disabled &&
                !el.readOnly &&
                !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes((el.type || 'text').toLowerCase())
            );

            const hintOf = (el: HTMLInputElement) =>
              `${el.placeholder || ''} ${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('autocomplete') || ''}`;

            const isCaptchaInput = (el: HTMLInputElement) =>
              /校验码|验证码|图形码|动态码|captcha|vcode|verify|authcode|imgcode/i.test(hintOf(el));

            const passEl =
              allInputs.find((el) => (el.type || '').toLowerCase() === 'password') ||
              allInputs.find((el) => /密码|password|passwd|pwd/i.test(hintOf(el)) && !isCaptchaInput(el));

            const nonPass = allInputs.filter((el) => el !== passEl && !isCaptchaInput(el));
            const userEl =
              nonPass.find((el) => /学号|工号|账号|用户名|手机号|邮箱|user|account|loginname|uid/i.test(hintOf(el))) ||
              nonPass[0];

            const captchaEl = allInputs.find((el) => el !== userEl && el !== passEl && isCaptchaInput(el));

            // 给已定位控件打上临时属性便于 Playwright 原生 fill 触发 Vue/React 响应
            if (userEl) userEl.setAttribute('data-oa-sso-field', 'username');
            if (passEl) passEl.setAttribute('data-oa-sso-field', 'password');
            if (captchaEl) captchaEl.setAttribute('data-oa-sso-field', 'captcha');

            const hasShadow = (el?: HTMLElement) => Boolean(el && el.getRootNode() instanceof ShadowRoot);
            return {
              foundUser: Boolean(userEl),
              foundPass: Boolean(passEl),
              hasCaptcha: Boolean(captchaEl),
              userInShadow: hasShadow(userEl),
              passInShadow: hasShadow(passEl),
            };
          })
          .catch(() => null);

        if (probe && probe.foundUser && probe.foundPass) {
          loginFrame = frame;
          detectedMeta = probe;
          break;
        }
      }

      if (loginFrame) break;
      await this.portalPage.waitForTimeout(400);
    }

    if (!username || !password) {
      await this.portalPage.bringToFront().catch(() => {});
      return {
        ok: false,
        needsCaptcha: true,
        message: '尚未在「一次配置」中保存校内统一认证学号/工号与密码。您可先去配置，或在当前弹出的浏览器窗口手动/企业微信扫码登录后点击「已登录，继续运行」。',
        page: this.portalPage,
      };
    }

    if (!loginFrame) {
      await this.portalPage.bringToFront().catch(() => {});
      return {
        ok: false,
        needsCaptcha: true,
        message:
          '未在统一认证页自动定位到账号/密码输入框（可能正在跳转到 WebVPN 或使用了非标准登录框）。已为您打开浏览器窗口，请直接手动登录或使用企业微信扫码，进入信息门户后点击「已登录，继续运行」。',
        page: this.portalPage,
      };
    }

    // 使用 Playwright 原生 fill 填入账号与密码（支持 Vue/ElementUI/React 双向绑定，绝不打印密码）
    try {
      if (!detectedMeta.userInShadow && !detectedMeta.passInShadow) {
        const userLoc = loginFrame.locator('[data-oa-sso-field="username"]').first();
        const passLoc = loginFrame.locator('[data-oa-sso-field="password"]').first();
        await userLoc.click({ timeout: 3000 }).catch(() => {});
        await userLoc.fill(username, { timeout: 5000 });
        await passLoc.click({ timeout: 3000 }).catch(() => {});
        await passLoc.fill(password, { timeout: 5000 });
      } else {
        await loginFrame.evaluate(
          ({ u, p }) => {
            const findMarked = (root: Document | ShadowRoot, val: string): HTMLInputElement | null => {
              const hit = root.querySelector<HTMLInputElement>(`[data-oa-sso-field="${val}"]`);
              if (hit) return hit;
              for (const el of Array.from(root.querySelectorAll('*'))) {
                if ((el as HTMLElement).shadowRoot) {
                  const nested = findMarked((el as HTMLElement).shadowRoot!, val);
                  if (nested) return nested;
                }
              }
              return null;
            };
            const setVal = (el: HTMLInputElement | null, val: string) => {
              if (!el) return;
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
              el.focus();
              if (setter) setter.call(el, val);
              else el.value = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            };
            setVal(findMarked(document, 'username'), u);
            setVal(findMarked(document, 'password'), p);
          },
          { u: username, p: password }
        );
      }
    } catch {
      // 回退到 DOM setter 赋值
      await loginFrame.evaluate(
        ({ u, p }) => {
          const setVal = (sel: string, val: string) => {
            const el = document.querySelector<HTMLInputElement>(sel);
            if (!el) return;
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            el.focus();
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          setVal('[data-oa-sso-field="username"]', u);
          setVal('[data-oa-sso-field="password"]', p);
        },
        { u: username, p: password }
      );
    }

    if (detectedMeta.hasCaptcha) {
      await loginFrame.locator('[data-oa-sso-field="captcha"]').first().focus().catch(() => {});
      await this.portalPage.bringToFront().catch(() => {});
      return {
        ok: false,
        needsCaptcha: true,
        message:
          '已为您自动填入工号与密码！检测到登录页带有「图形校验码」（也可使用下方企业微信扫码），请在弹出的浏览器窗口输入校验码并点击「登录」，成功进入信息门户后回到本软件点击「已登录，继续运行」。',
        page: this.portalPage,
      };
    }

    // 无校验码时自动点击登录按钮
    const clicked = await loginFrame
      .evaluate(() => {
        const btns = Array.from(
          document.querySelectorAll<HTMLElement>(
            'button[type="submit"], input[type="submit"], button, a.login-btn, .submit-btn, .el-button'
          )
        );
        const target = btns.find((el) =>
          /登\s*录|Login|Sign\s*in/i.test(el.innerText || (el as HTMLInputElement).value || '')
        );
        if (target) {
          target.click();
          return true;
        }
        const form = document.querySelector('form');
        if (form) {
          form.submit();
          return true;
        }
        return false;
      })
      .catch(() => false);

    if (!clicked) {
      await this.portalPage.keyboard.press('Enter').catch(() => {});
    }

    await this.portalPage.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    await this.portalPage.waitForTimeout(1000);

    if (await this.isPageSessionExpired(this.portalPage)) {
      await this.portalPage.bringToFront().catch(() => {});
      return {
        ok: false,
        needsCaptcha: true,
        message:
          '已自动提交登录，但页面仍停留在统一认证页（可能是账号密码有误、或触发了图形校验码/二次验证）。请在弹出的浏览器窗口完成登录后，点击「已登录，继续运行」。',
        page: this.portalPage,
      };
    }

    this.lastActivityAt = Date.now();
    await this.saveSessionState();
    this.emit('统一身份认证成功，已进入信息门户');
    return { ok: true, message: '已成功登录校内信息门户', page: this.portalPage };
  }

  /**
   * 自动扫描信息门户页面上的业务系统图标，匹配 OA / 采购 / 资产 / 财务
   */
  async scanPortalIcons(): Promise<DiscoveredPortalIcon[]> {
    const loginRes = await this.ensurePortalLoggedIn();
    if (!loginRes.ok || !loginRes.page) {
      throw new Error(loginRes.message);
    }
    const settings = this.db.getSettings();
    const rawItems = await loginRes.page.evaluate(() => {
      const els = Array.from(
        document.querySelectorAll<HTMLElement>('a, button, [role="button"], [data-system], .app-item, .portal-card, li')
      );
      const out: { text: string; href?: string }[] = [];
      const seen = new Set<string>();
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const text = (el.innerText || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 32 || seen.has(text)) continue;
        seen.add(text);
        out.push({ text, href: (el as HTMLAnchorElement).href || undefined });
      }
      return out.slice(0, 120);
    });

    return rawItems.map((item) => {
      const matched = settings.portalSystems.find((sys) =>
        sys.iconAliases.some((alias) => item.text.includes(alias))
      );
      return { ...item, matchedSystem: matched?.system };
    });
  }

  /**
   * 统一从信息门户进入目标业务系统（内置掉线检测、误关窗口重开、软件重启断点续连与自动重登自愈）
   */
  async openSystem(system: PortalSystemId): Promise<SessionEnsureResult> {
    const existing = this.systemPages.get(system);
    if (existing && !existing.isClosed()) {
      const expired = await this.isPageSessionExpired(existing);
      if (!expired) {
        this.lastActivityAt = Date.now();
        this.rememberSystemHomeUrl(system, existing.url());
        await existing.bringToFront().catch(() => {});
        return { ok: true, message: `复用已打开的 ${system} 活跃会话`, page: existing };
      }
      this.emit(`检测到 ${system} 会话因无操作离线，正在启动掉线自愈重登...`);
      await existing.close().catch(() => {});
      this.systemPages.delete(system);
    }

    // 优先复用浏览器里已打开（含经办人手动点开或位于后台非主活动标签）的对应系统主窗口（OA 排除新建/详情/待办处理/打印弹窗）
    if (this.context) {
      const settingsNow = this.db.getSettings();
      const entryNow = settingsNow.portalSystems.find((s) => s.system === system);
      if (entryNow?.directUrlHint) {
        const alreadyOpen = await this.findBestWindow({
          urlPatterns: [entryNow.directUrlHint],
          contentKeywords: entryNow.iconAliases.slice(0, 3),
          excludeUrlPatterns:
            system === 'oa'
              ? ['newColl', 'printForm.jsp', 'method=detail', 'method=summary', 'openFrom=listPending']
              : undefined,
        });
        if (alreadyOpen && !(await this.isPageSessionExpired(alreadyOpen))) {
          this.systemPages.set(system, alreadyOpen);
          this.lastActivityAt = Date.now();
          this.rememberSystemHomeUrl(system, alreadyOpen.url());
          await alreadyOpen.bringToFront().catch(() => {});
          return { ok: true, message: `已自动识别并切换到打开中的 ${entryNow.displayName} 窗口`, page: alreadyOpen };
        }
      }
    }

    // 若浏览器被误关或软件重启后存在持久化会话 Cookie 与上次主页地址，先尝试直连免重新扫码/校验码断点续连！
    const savedHomeUrl = this.systemHomeUrls.get(system);
    if (savedHomeUrl && fs.existsSync(this.getSessionStatePath())) {
      try {
        const ctx = await this.ensureBrowser();
        const tryPage = await ctx.newPage();
        await tryPage.goto(savedHomeUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 800));
        if (!tryPage.isClosed() && !(await this.isPageSessionExpired(tryPage))) {
          this.systemPages.set(system, tryPage);
          this.lastActivityAt = Date.now();
          this.rememberSystemHomeUrl(system, tryPage.url());
          await tryPage.bringToFront().catch(() => {});
          await this.saveSessionState();
          this.emit(`已通过本地会话快照免重登恢复 ${system} 主窗口`);
          return { ok: true, message: `已自动恢复 ${system} 主窗口（断点续连）`, page: tryPage };
        }
        await tryPage.close().catch(() => {});
      } catch {
        // fallback to normal portal login
      }
    }

    const portalRes = await this.ensurePortalLoggedIn();
    if (!portalRes.ok || !portalRes.page) {
      return portalRes;
    }

    const portal = portalRes.page;
    const settings = this.db.getSettings();
    const entry = settings.portalSystems.find((s) => s.system === system);
    if (!entry) {
      return { ok: false, message: `未配置系统 ${system} 的门户图标映射` };
    }

    await portal.bringToFront().catch(() => {});
    const context = portal.context();
    const popupPromise = context.waitForEvent('page', { timeout: 6000 }).catch(() => null);

    // 优先在门户页面按图标别名查找并点击
    const clicked = await portal.evaluate((aliases: string[]) => {
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>(
          'a, button, [role="button"], [data-system], .app-item, .portal-card, .service-item, li'
        )
      );
      for (const alias of aliases) {
        const hit = candidates.find((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const txt = (el.innerText || el.getAttribute('title') || '').replace(/\s+/g, '').trim();
          return txt === alias || (txt.includes(alias) && txt.length <= 24);
        });
        if (hit) {
          hit.click();
          return true;
        }
      }
      return false;
    }, entry.iconAliases);

    let targetPage: Page | null = null;
    if (clicked) {
      const newPage = await popupPromise;
      if (newPage) {
        await newPage.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
        targetPage = newPage;
      } else {
        await portal.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
        targetPage = portal;
      }
    } else if (entry.directUrlHint && /^https?:\/\//i.test(entry.directUrlHint)) {
      const directPage = await context.newPage();
      await directPage.goto(entry.directUrlHint, { waitUntil: 'domcontentloaded', timeout: 25000 });
      targetPage = directPage;
    }

    if (!targetPage) {
      return {
        ok: false,
        message: `在信息门户中未找到「${entry.displayName}」图标（已尝试关键词：${entry.iconAliases.join('、')}）。请到「一次配置」补充该图标的准确名称。`,
        page: portal,
      };
    }

    // 二次校验进入子系统后是否再次弹登录（掉线自愈）
    if (await this.isPageSessionExpired(targetPage)) {
      if (targetPage !== portal) {
        await targetPage.close().catch(() => {});
      }
      const relogin = await this.ensurePortalLoggedIn(true);
      if (!relogin.ok) return relogin;
      return this.openSystem(system);
    }

    this.systemPages.set(system, targetPage);
    this.lastActivityAt = Date.now();
    this.rememberSystemHomeUrl(system, targetPage.url());
    await this.saveSessionState();
    return {
      ok: true,
      recoveredFromTimeout: Boolean(existing),
      message: `已进入 ${entry.displayName}`,
      page: targetPage,
    };
  }

  /**
   * 全局多窗口/弹窗智能识别与自动切换器：
   * 扫描浏览器中全部已打开的标签页与 window.open 独立弹窗（并穿透每个窗口内的全部 iframe），
   * 按 URL、标题、正文关键字、可编辑表单标签与按钮特征打分，自动切换到最匹配的正确窗口！
   */
  async findBestWindow(criteria: WindowMatchCriteria): Promise<Page | null> {
    if (!this.context) return null;
    const pages = this.context.pages().filter((p) => !p.isClosed());
    if (pages.length === 0) return null;

    let best: { page: Page; score: number } | null = null;

    for (let idx = 0; idx < pages.length; idx++) {
      const page = pages[idx];
      const url = page.url() || '';
      if (!url || url === 'about:blank') continue;
      if (criteria.excludeUrlPatterns?.some((pat) => url.toLowerCase().includes(pat.toLowerCase()))) {
        continue;
      }
      if (
        criteria.requireUrlPatternMatch &&
        criteria.urlPatterns &&
        criteria.urlPatterns.length > 0 &&
        !criteria.urlPatterns.some((pat) => url.toLowerCase().includes(pat.toLowerCase()))
      ) {
        continue;
      }
      if (await this.isPageSessionExpired(page)) continue;

      let score = 0;
      const title = await page.title().catch(() => '');

      if (criteria.urlPatterns?.some((pat) => url.toLowerCase().includes(pat.toLowerCase()))) {
        score += 45;
      }
      if (criteria.titleKeywords?.some((kw) => title.includes(kw))) {
        score += 30;
      }

      // 穿透该窗口内的主文档及全部 iframe 扫描文本、可编辑表单标签与按钮
      let combinedText = '';
      let matchedFieldCount = 0;
      let matchedBtn = false;

      for (const frame of page.frames().filter((f) => !f.isDetached())) {
        const frameUrl = frame.url() || '';
        if (criteria.urlPatterns?.some((pat) => frameUrl.toLowerCase().includes(pat.toLowerCase()))) {
          score += 30;
        }
        const info = await frame
          .evaluate(
            ({ fieldLabels, btnWords }) => {
              const txt = (document.body?.innerText || '').slice(0, 3500);
              const inputs = Array.from(
                document.querySelectorAll<HTMLElement>(
                  'input:not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]'
                )
              );
              let fieldsHit = 0;
              for (const lbl of fieldLabels) {
                const hasLblText = txt.includes(lbl);
                if (hasLblText && inputs.length > 0) fieldsHit++;
              }
              let hasBtn = false;
              if (btnWords.length > 0) {
                const btns = Array.from(
                  document.querySelectorAll<HTMLElement>('button, a, input[type="button"], input[type="submit"], span')
                );
                hasBtn = btns.some((el) => {
                  const t = (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '');
                  return btnWords.some((w) => t === w || (t.includes(w) && t.length <= 16));
                });
              }
              return { txt, fieldsHit, hasBtn };
            },
            {
              fieldLabels: criteria.requiredFieldLabels || [],
              btnWords: criteria.buttonKeywords || [],
            }
          )
          .catch(() => null);
        if (!info) continue;
        combinedText += ' ' + info.txt;
        matchedFieldCount = Math.max(matchedFieldCount, info.fieldsHit);
        if (info.hasBtn) matchedBtn = true;
      }

      if (criteria.contentKeywords) {
        let kwHits = 0;
        for (const kw of criteria.contentKeywords) {
          if (combinedText.includes(kw)) kwHits++;
        }
        score += Math.min(60, kwHits * 25);
      }
      score += matchedFieldCount * 35;
      if (matchedBtn) score += 20;

      // 越晚弹出的窗口在同分时优先级更高
      if (score > 0) score += idx * 2;

      if (score >= 40 && (!best || score > best.score)) {
        best = { page, score };
      }
    }

    if (best) {
      await best.page.bringToFront().catch(() => {});
      return best.page;
    }
    return null;
  }

  /**
   * 列出当前浏览器全部打开的窗口摘要（便于日志诊断与弹窗追踪）
   */
  async listOpenWindows(): Promise<{ index: number; url: string; title: string }[]> {
    if (!this.context) return [];
    const pages = this.context.pages().filter((p) => !p.isClosed());
    const out: { index: number; url: string; title: string }[] = [];
    for (let i = 0; i < pages.length; i++) {
      out.push({
        index: i,
        url: pages[i].url(),
        title: await pages[i].title().catch(() => ''),
      });
    }
    return out;
  }

  /**
   * 在源页面（含全部 iframe）点击目标入口文字（如「请示报告文件传阅单」或「打印」），
   * 自动捕获由此弹出的新窗口/新标签页并切换过去；若在原页打开或弹窗已存在也自动识别返回。
   */
  async clickAndCaptureTargetWindow(
    sourcePage: Page,
    clickTexts: string[],
    criteria: WindowMatchCriteria,
    timeoutMs = 7000
  ): Promise<Page | null> {
    if (sourcePage.isClosed()) return null;
    const context = sourcePage.context();
    const popupPromise = context.waitForEvent('page', { timeout: timeoutMs }).catch(() => null);

    let clicked = false;
    for (const frame of sourcePage.frames().filter((f) => !f.isDetached())) {
      clicked = await frame
        .evaluate((texts: string[]) => {
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          const nodes = Array.from(
            document.querySelectorAll<HTMLElement>(
              'a, button, span, div, li, td, p, [role="button"], [onclick]'
            )
          ).filter((el) => {
            if (!isVis(el)) return false;
            if (el.closest('thead, th, .el-table__header, .ant-table-thead')) return false;
            const r = el.getBoundingClientRect();
            // 排除整块外层大容器（避免误点整页/整卡片）
            return r.height <= 110 && el.children.length <= 8;
          });

          for (const targetText of texts) {
            const clean = targetText.replace(/\s+/g, '');
            if (!clean) continue;
            const matched = nodes
              .map((el) => {
                const rawInner = (el.innerText || '').trim();
                const txt = rawInner.replace(/\s+/g, '');
                const titleAttr = (el.getAttribute('title') || '').replace(/\s+/g, '');
                const exactHit = txt === clean || titleAttr === clean;
                const partialHit =
                  (txt.includes(clean) && txt.length <= 160 && rawInner.split('\n').length <= 3) ||
                  (titleAttr.includes(clean) && titleAttr.length <= 160);
                if (!exactHit && !partialHit) return null;
                const isInteractive = /^(A|BUTTON)$/.test(el.tagName) || el.hasAttribute('onclick') || el.getAttribute('role') === 'button';
                const effectiveLen = txt.length || titleAttr.length;
                return { el, exactHit, isInteractive, children: el.children.length, effectiveLen };
              })
              .filter((x): x is NonNullable<typeof x> => Boolean(x));

            matched.sort((a, b) => {
              if (a.exactHit !== b.exactHit) return a.exactHit ? -1 : 1;
              if (a.children !== b.children) return a.children - b.children;
              if (a.isInteractive !== b.isInteractive) return a.isInteractive ? -1 : 1;
              return a.effectiveLen - b.effectiveLen;
            });

            if (matched[0]) {
              matched[0].el.scrollIntoView({ block: 'center' });
              matched[0].el.click();
              return true;
            }
          }
          return false;
        }, clickTexts)
        .catch(() => false);
      if (clicked) break;
    }

    if (!clicked) return null;

    const newPage = await popupPromise;
    if (newPage && !newPage.isClosed()) {
      await newPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await newPage.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 600));
      if (!newPage.isClosed()) {
        await newPage.bringToFront().catch(() => {});
        return newPage;
      }
      return null;
    }

    await new Promise((r) => setTimeout(r, 800));
    return (await this.findBestWindow(criteria)) || (sourcePage.isClosed() ? null : sourcePage);
  }

  /**
   * 静默导出前等待页面（含所有嵌套 iframe）彻底加载完成：
   * 1. 等待所有全屏/大面积灰色 loading 遮罩与旋转加载图标（致远 A8 / ElementUI / AntD 等）消失；
   * 2. 等待真实业务正文渲染达到最小字数并命中预期关键词，避免把转圈加载遮罩打印成 PDF！
   */
  async waitForPageReadyForPdf(
    page: Page,
    options?: {
      expectedKeywords?: string[];
      minTextLength?: number;
      timeoutMs?: number;
    }
  ): Promise<{
    ready: boolean;
    hasLoadingMask: boolean;
    textLength: number;
    matchedKeywords: string[];
    reason?: string;
  }> {
    if (page.isClosed()) {
      return { ready: false, hasLoadingMask: false, textLength: 0, matchedKeywords: [], reason: '目标页面已关闭' };
    }

    const timeoutMs = options?.timeoutMs ?? 14000;
    const minTextLength = options?.minTextLength ?? 16;
    const expectedKeywords = (options?.expectedKeywords || [])
      .map((k) => k.replace(/\s+/g, '').trim())
      .filter((k) => k.length >= 2);

    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});

    const deadline = Date.now() + timeoutMs;
    let lastMask = false;
    let lastTextLen = 0;
    let lastMatched: string[] = [];

    while (Date.now() < deadline) {
      if (page.isClosed()) {
        return { ready: false, hasLoadingMask: false, textLength: 0, matchedKeywords: [], reason: '等待渲染期间页面被关闭' };
      }

      let anyMaskVisible = false;
      let combinedCompact = '';

      for (const frame of page.frames().filter((f) => !f.isDetached())) {
        const probe = await frame
          .evaluate(() => {
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return (
                r.width > 4 &&
                r.height > 4 &&
                st.display !== 'none' &&
                st.visibility !== 'hidden' &&
                parseFloat(st.opacity) > 0.05
              );
            };

            const vw = Math.max(window.innerWidth, 1);
            const vh = Math.max(window.innerHeight, 1);

            // 1. 显式 loading 遮罩与旋转加载图标（覆盖致远 Seeyon、ElementUI、AntD、Layui 等）
            const explicitMasks = Array.from(
              document.querySelectorAll<HTMLElement>(
                [
                  '.el-loading-mask',
                  '.ant-spin-spinning',
                  '.ant-spin-blur',
                  '.layui-layer-loading',
                  '.seeyon-loading',
                  '.v5-loading',
                  '.c-loading',
                  '.loading-mask',
                  '.loading_mask',
                  '.page-loading',
                  '.page_loading',
                  '.process_loading',
                  '.mask_layer',
                  '.ajax-loading',
                  '[id*="loading"]',
                  '[class*="loading-mask"]',
                  '[class*="loadingMask"]',
                  'img[src*="loading"]',
                  'img[src*="spinner"]',
                  'img[src*="wait"]',
                ].join(', ')
              )
            ).filter((el) => {
              if (!isVis(el)) return false;
              const r = el.getBoundingClientRect();
              // 忽略纯文本里包含“加载”的普通按钮，仅识别真实遮罩或旋转图
              if (el.tagName === 'IMG') return true;
              const st = getComputedStyle(el);
              const isOverlay = st.position === 'fixed' || st.position === 'absolute';
              const bigEnough = r.width >= vw * 0.25 && r.height >= vh * 0.25;
              const hasSpinnerChild = Boolean(
                el.querySelector('img, svg, .spinner, .el-loading-spinner, [class*="spin"], [class*="load"]')
              );
              const shortText = (el.innerText || '').trim().length <= 24;
              return (isOverlay && (bigEnough || hasSpinnerChild)) || (hasSpinnerChild && shortText);
            });

            let hasMask = explicitMasks.length > 0;

            // 2. 兜底检测致远 OA 常见的匿名全屏灰色遮罩层（position:fixed/absolute，覆盖 ≥35% 视口，带灰色半透明背景且文字极少）
            if (!hasMask) {
              const allDivs = Array.from(document.querySelectorAll<HTMLElement>('div'));
              hasMask = allDivs.some((el) => {
                if (!isVis(el)) return false;
                const st = getComputedStyle(el);
                if (st.position !== 'fixed' && st.position !== 'absolute') return false;
                const z = parseInt(st.zIndex, 10);
                if (Number.isNaN(z) || z < 10) return false;
                const r = el.getBoundingClientRect();
                if (r.width < vw * 0.35 || r.height < vh * 0.35) return false;
                const bg = st.backgroundColor || '';
                const hasOpaqueOrDimBg =
                  bg !== 'transparent' &&
                  bg !== 'rgba(0, 0, 0, 0)' &&
                  !/rgba\(\s*255,\s*255,\s*255,\s*0\)/.test(bg);
                if (!hasOpaqueOrDimBg) return false;
                const txtLen = (el.innerText || '').replace(/\s+/g, '').length;
                const hasFormContent = el.querySelectorAll('table, tr, td, p, h1, h2, h3, form').length >= 2;
                return !hasFormContent && txtLen <= 20;
              });
            }

            const bodyText = (document.body?.innerText || '').replace(/\s+/g, '');
            return { hasMask, bodyText };
          })
          .catch(() => ({ hasMask: false, bodyText: '' }));

        if (probe.hasMask) anyMaskVisible = true;
        if (probe.bodyText) combinedCompact += probe.bodyText;
      }

      lastMask = anyMaskVisible;
      lastTextLen = combinedCompact.length;
      lastMatched = expectedKeywords.filter((k) => combinedCompact.includes(k));

      const keywordsOk = expectedKeywords.length === 0 || lastMatched.length > 0;
      if (!anyMaskVisible && lastTextLen >= minTextLength && keywordsOk) {
        // 遮罩消失且正文就绪后再稳等 350ms，确保图片/公章/表格排版完成绘制
        await new Promise((r) => setTimeout(r, 350));
        return {
          ready: true,
          hasLoadingMask: false,
          textLength: lastTextLen,
          matchedKeywords: lastMatched,
        };
      }

      await new Promise((r) => setTimeout(r, 450));
    }

    const reason = lastMask
      ? '页面超时仍存在全屏 loading 加载遮罩（未渲染完成）'
      : lastTextLen < minTextLength
        ? `页面超时后正文仍过少（仅 ${lastTextLen} 字）`
        : `页面超时后未出现预期业务正文关键词（期望：${expectedKeywords.slice(0, 4).join(' / ')}）`;
    return {
      ready: false,
      hasLoadingMask: lastMask,
      textLength: lastTextLen,
      matchedKeywords: lastMatched,
      reason,
    };
  }

  /**
   * 静默导出任意页面（含 window.open 打印弹窗）为高清 A4 PDF（通过 CDP Page.printToPDF）
   */
  async printPageToPdf(page: Page): Promise<Buffer> {
    try {
      const cdp = await page.context().newCDPSession(page);
      try {
        const res = (await cdp.send('Page.printToPDF', {
          printBackground: true,
          preferCSSPageSize: true,
          paperWidth: 8.27, // A4 inches
          paperHeight: 11.69,
          marginTop: 0.35,
          marginBottom: 0.35,
          marginLeft: 0.35,
          marginRight: 0.35,
        })) as { data: string };
        return Buffer.from(res.data, 'base64');
      } finally {
        await cdp.detach().catch(() => {});
      }
    } catch {
      return Buffer.from(await page.pdf({ format: 'A4', printBackground: true }));
    }
  }

  /**
   * 经过「页面去遮罩等待 → CDP 导出 → pdfjs 文本层质量门禁」全链路核验的安全 PDF 导出器：
   * 彻底杜绝把灰色转圈加载遮罩、空白页或登录超时页误归档！
   */
  async exportVerifiedPdf(
    page: Page,
    options?: {
      expectedKeywords?: string[];
      minTextLength?: number;
      docLabel?: string;
      waitTimeoutMs?: number;
    }
  ): Promise<{
    ok: boolean;
    buffer?: Buffer;
    validation: PdfQualityValidationResult;
    pageReadiness: {
      ready: boolean;
      hasLoadingMask: boolean;
      textLength: number;
      matchedKeywords: string[];
      reason?: string;
    };
  }> {
    const docLabel = options?.docLabel || '审批归档 PDF';
    const expectedKeywords = options?.expectedKeywords || [];
    const minTextLength = options?.minTextLength ?? 12;

    let readiness = await this.waitForPageReadyForPdf(page, {
      expectedKeywords,
      minTextLength,
      timeoutMs: options?.waitTimeoutMs ?? 14000,
    });

    // 若页面明确被 loading 遮罩挡住且正文未就绪，禁止直接归档坏 PDF
    if (!readiness.ready && readiness.hasLoadingMask) {
      return {
        ok: false,
        pageReadiness: readiness,
        validation: {
          ok: false,
          pageCount: 0,
          byteLength: 0,
          textLength: 0,
          matchedKeywords: [],
          textPreview: '',
          reason: `${docLabel}导出前拦截：${readiness.reason}`,
        },
      };
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      if (page.isClosed()) {
        return {
          ok: false,
          pageReadiness: readiness,
          validation: {
            ok: false,
            pageCount: 0,
            byteLength: 0,
            textLength: 0,
            matchedKeywords: [],
            textPreview: '',
            reason: `${docLabel}导出失败：打印窗口已提前关闭`,
          },
        };
      }
      const pdfBuf = await this.printPageToPdf(page);
      const validation = await validateExportedPdf(pdfBuf, {
        expectedKeywords,
        minTextLength,
        docLabel,
      });
      if (validation.ok) {
        return { ok: true, buffer: pdfBuf, validation, pageReadiness: readiness };
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 1800));
        readiness = await this.waitForPageReadyForPdf(page, {
          expectedKeywords,
          minTextLength,
          timeoutMs: 5000,
        });
      } else {
        return { ok: false, buffer: pdfBuf, validation, pageReadiness: readiness };
      }
    }

    return {
      ok: false,
      pageReadiness: readiness,
      validation: {
        ok: false,
        pageCount: 0,
        byteLength: 0,
        textLength: 0,
        matchedKeywords: [],
        textPreview: '',
        reason: `${docLabel}校验未通过`,
      },
    };
  }

  async bringBrowserToFront(system?: PortalSystemId): Promise<boolean> {
    if (system) {
      const opened = await this.openSystem(system).catch(() => null);
      if (opened?.page && !opened.page.isClosed()) {
        await opened.page.bringToFront().catch(() => {});
        return true;
      }
    }
    const preferred =
      (system && this.systemPages.get(system)) ||
      this.systemPages.get('oa') ||
      this.portalPage;
    if (preferred && !preferred.isClosed()) {
      await preferred.bringToFront().catch(() => {});
      return true;
    }
    if (this.context) {
      const livePages = this.context.pages().filter((p) => !p.isClosed() && p.url() !== 'about:blank');
      if (livePages.length > 0) {
        await livePages[livePages.length - 1].bringToFront().catch(() => {});
        return true;
      }
    }
    return false;
  }

  getSessionSummary(): {
    browserOpen: boolean;
    portalOnline: boolean;
    openSystems: PortalSystemId[];
    lastActivityAt: number;
  } {
    const openSystems: PortalSystemId[] = [];
    for (const [sys, p] of this.systemPages.entries()) {
      if (!p.isClosed()) openSystems.push(sys);
    }
    return {
      browserOpen: Boolean(this.browser?.isConnected()),
      portalOnline: Boolean(this.portalPage && !this.portalPage.isClosed()),
      openSystems,
      lastActivityAt: this.lastActivityAt,
    };
  }
}
