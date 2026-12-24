import fs from 'node:fs';
import { Browser, BrowserContext, chromium, Page } from 'playwright-core';
import { AppSettings, PortalSystemEntry } from '../../packages/core';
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
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastActivityAt = 0;

  constructor(
    private readonly db: LocalDb,
    private readonly secrets: SecretStore,
    private readonly onStatus?: (msg: string) => void
  ) {}

  private emit(msg: string): void {
    this.onStatus?.(msg);
  }

  async ensureBrowser(): Promise<BrowserContext> {
    if (this.context && this.browser?.isConnected()) {
      return this.context;
    }

    const settings = this.db.getSettings();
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

    this.context = await this.browser.newContext({
      viewport: { width: 1366, height: 860 },
      acceptDownloads: true,
      ignoreHTTPSErrors: true,
    });

    this.portalPage = null;
    this.systemPages.clear();
    this.startKeepAlive();
    return this.context;
  }

  async close(): Promise<void> {
    this.stopKeepAlive();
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
   * 检测任意业务页是否已触发 WebVPN / 统一身份认证超时离线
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
      const hasExpiredSignal = await page.evaluate(() => {
        const text = (document.body?.innerText || '').slice(0, 1200);
        const hasPasswordBox = Boolean(
          document.querySelector('input[type="password"]:not([disabled])')
        );
        if (hasPasswordBox && /登录|统一身份认证|账号|工号|WebVPN/i.test(text)) {
          return true;
        }
        return /会话已过期|登录已超时|请重新登录|认证失效|Session\s*Expired|超时退出/i.test(text);
      });
      return hasExpiredSignal;
    } catch {
      return true;
    }
  }

  /**
   * 登录 https://sso.fvti.cn/login 并进入校内信息门户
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
    await this.portalPage.waitForTimeout(600);

    // 如果浏览器已有有效 Cookie 且自动跳转到了门户，直接返回
    if (!(await this.isPageSessionExpired(this.portalPage))) {
      this.lastActivityAt = Date.now();
      return { ok: true, message: '已复用有效登录会话并进入信息门户', page: this.portalPage };
    }

    if (!username || !password) {
      return {
        ok: false,
        message: '尚未在「一次配置」中保存校内统一认证账号与密码（或在可视窗口手动登录后继续）。',
        page: this.portalPage,
      };
    }

    // 填充用户名与密码（密码仅在本地内存填充，绝不写入日志）
    const filledCreds = await this.portalPage.evaluate(
      ({ u, p }) => {
        const isVis = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        };
        const passEl = Array.from(
          document.querySelectorAll<HTMLInputElement>('input[type="password"]')
        ).find((el) => isVis(el) && !el.disabled);
        const userCandidates = Array.from(
          document.querySelectorAll<HTMLInputElement>(
            'input[type="text"], input:not([type]), input[type="tel"], input[name*="user"], input[id*="user"]'
          )
        ).filter((el) => isVis(el) && !el.disabled && !/captcha|code|verify|验证/i.test(el.name + el.id + el.placeholder));
        const userEl = userCandidates[0];
        if (!userEl || !passEl) return { ok: false, hasCaptcha: false };

        const setVal = (el: HTMLInputElement, val: string) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setVal(userEl, u);
        setVal(passEl, p);

        const captchaEl = Array.from(
          document.querySelectorAll<HTMLInputElement>('input[type="text"], input:not([type])')
        ).find(
          (el) =>
            isVis(el) &&
            el !== userEl &&
            /captcha|code|verify|验证/i.test(`${el.name} ${el.id} ${el.placeholder}`)
        );
        return { ok: true, hasCaptcha: Boolean(captchaEl) };
      },
      { u: username, p: password }
    );

    if (!filledCreds.ok) {
      return {
        ok: false,
        message: '在登录页未定位到账号/密码输入框，请点击「查看浏览器现场」检查登录页结构。',
        page: this.portalPage,
      };
    }

    if (filledCreds.hasCaptcha) {
      await this.portalPage.bringToFront().catch(() => {});
      return {
        ok: false,
        needsCaptcha: true,
        message: '检测到登录页存在图形/短信验证码，请在弹出的浏览器窗口完成验证并登录，完成后点击「已登录，继续运行」。',
        page: this.portalPage,
      };
    }

    // 点击登录按钮
    const clicked = await this.portalPage.evaluate(() => {
      const btns = Array.from(
        document.querySelectorAll<HTMLElement>(
          'button[type="submit"], input[type="submit"], button, a.login-btn, .submit-btn'
        )
      );
      const target = btns.find((el) => /登\s*录|Login|Sign\s*in/i.test(el.innerText || (el as HTMLInputElement).value || ''));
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
    });

    if (!clicked) {
      await this.portalPage.keyboard.press('Enter').catch(() => {});
    }

    await this.portalPage.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    await this.portalPage.waitForTimeout(1000);

    if (await this.isPageSessionExpired(this.portalPage)) {
      return {
        ok: false,
        needsCaptcha: true,
        message: '自动提交登录后仍停留在认证页（可能密码有误或需要二次验证），请在浏览器窗口核对后继续。',
        page: this.portalPage,
      };
    }

    this.lastActivityAt = Date.now();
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
   * 统一从信息门户进入目标业务系统（内置掉线检测与自动重登自愈）
   */
  async openSystem(system: PortalSystemId): Promise<SessionEnsureResult> {
    const existing = this.systemPages.get(system);
    if (existing && !existing.isClosed()) {
      const expired = await this.isPageSessionExpired(existing);
      if (!expired) {
        this.lastActivityAt = Date.now();
        return { ok: true, message: `复用已打开的 ${system} 活跃会话`, page: existing };
      }
      this.emit(`检测到 ${system} 会话因无操作离线，正在启动掉线自愈重登...`);
      await existing.close().catch(() => {});
      this.systemPages.delete(system);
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
        // 同窗口跳转时保留新页作为目标页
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
    return {
      ok: true,
      recoveredFromTimeout: Boolean(existing),
      message: `已进入 ${entry.displayName}`,
      page: targetPage,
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

  async bringBrowserToFront(system?: PortalSystemId): Promise<boolean> {
    const target = (system && this.systemPages.get(system)) || this.portalPage;
    if (!target || target.isClosed()) return false;
    await target.bringToFront().catch(() => {});
    return true;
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
