import { Frame, Page } from 'playwright-core';
import {
  LearnedUiAction,
  LearnedUiAnchor,
  LearnedUiStep,
  UiActionType,
} from '../../packages/core';
import { LocalDb } from '../store/localDb';
import { QwenClient, VisualActionCommand, VisualMarkElement } from '../llm/qwenClient';

export type RescueSystemId = LearnedUiAction['system'];

export interface VisualRescueRequest {
  page: Page;
  system: RescueSystemId;
  intentKey: string;
  intentLabel: string;
  goalDescription: string;
  failureContext: string;
  variables?: Record<string, string>;
  /** 达成目标后是否可能伴随弹窗自动关闭（如致远 OA 发送/确认提交） */
  expectCloseOnSuccess?: boolean;
  /** 跳过旧经验回放，直接触发视觉 AI 重新探索修正 */
  skipReplay?: boolean;
  maxTurns?: number;
  /** 可选：自定义回调校验（用于额外核验回放或视觉操作是否真正达成） */
  verifySuccess?: (page: Page) => Promise<boolean>;
  /** 可选：日志上报钩子（写入事项执行日志） */
  onLog?: (level: 'info' | 'warn' | 'success' | 'error', message: string) => void;
}

export interface VisualRescueResult {
  ok: boolean;
  via: 'learned_experience' | 'qwen_vl_rescue' | 'none';
  usedLlm: boolean;
  needHuman?: boolean;
  observation?: string;
  reasoning?: string;
  reason?: string;
  learnedAction?: LearnedUiAction;
  stepsExecuted: number;
}

interface MarkedCandidate {
  markId: number;
  frame: Frame;
  meta: VisualMarkElement;
  anchor: LearnedUiAnchor;
  fullZPath: number[];
  absX: number;
  absY: number;
  absW: number;
  absH: number;
}

export function buildUiPageSignature(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const method = u.searchParams.get('method') || u.searchParams.get('openFrom') || '';
    const base = `${u.hostname}${u.pathname}`;
    return method ? `${base}?method=${method}` : base;
  } catch {
    return rawUrl.slice(0, 120);
  }
}

function buildFrameUrlHint(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const method = u.searchParams.get('method');
    const tail = u.pathname.split('/').filter(Boolean).slice(-2).join('/');
    return method ? `${tail}?method=${method}` : tail || u.pathname;
  } catch {
    return rawUrl.slice(-48);
  }
}

function compareZPaths(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

function resolveTemplate(tpl: string | undefined, variables?: Record<string, string>): string {
  if (!tpl) return '';
  if (!variables) return tpl;
  return tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) =>
    variables[key] !== undefined ? variables[key] : ''
  );
}

function generalizeValueToTemplate(val: string | undefined, variables?: Record<string, string>): string | undefined {
  if (!val) return undefined;
  const clean = val.trim();
  if (!clean) return undefined;
  if (variables) {
    for (const [k, v] of Object.entries(variables)) {
      if (v && v.trim() === clean) {
        return `{{${k}}}`;
      }
    }
  }
  return clean;
}

/**
 * 视觉读屏自愈 + 交互动作经验库引擎（v1.1.0）：
 * 1. 先尝试 0 Token 回放「站点交互经验库（LearnedUiAction）」，并校验结果；
 * 2. 回放失败或尚无经验时，跨全部 iframe 执行 elementFromPoint 真实遮挡过滤，仅给视觉最顶层可交互元素贴上 Set-of-Mark 红框数字编号；
 * 3. 调用通义千问视觉模型（qwen-vl-max）看图决策 1~3 步连贯动作，执行后自动复拍验证、多轮纠偏；
 * 4. 成功后自动提取稳定多特征锚点并泛化变量模板，覆写沉淀进本地「站点经验库」（修正旧预判，下次 0 Token 秒过）；
 * 5. 支持「人工示范一次（Teach-by-Demo）」直接录制用户在浏览器里的真实操作并沉淀。
 */
export class VisualRescueAgent {
  constructor(
    private readonly db: LocalDb,
    private readonly qwen: QwenClient
  ) {}

  private getActiveFrames(page: Page): Frame[] {
    if (page.isClosed()) return [];
    return page.frames().filter((f) => !f.isDetached());
  }

  /**
   * 安全边界：严禁对统一认证登录页 / 含密码输入框页面进行云端截屏读屏！
   */
  private async isSensitiveAuthPage(page: Page): Promise<boolean> {
    if (page.isClosed()) return true;
    const url = page.url();
    if (/\/(login|cas\/login|sso\/login|oauth)/i.test(url)) return true;
    for (const frame of this.getActiveFrames(page)) {
      const hasPwd = await frame
        .evaluate(() => {
          const pwds = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'));
          return pwds.some((el) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
          });
        })
        .catch(() => false);
      if (hasPwd) return true;
    }
    return false;
  }

  /**
   * 跨全部 frame 采集视觉最顶层、未被遮罩挡住的可交互元素（与 v1.0.7 同源的跨 frame elementFromPoint 命中校验）
   */
  async collectUncoveredInteractiveElements(page: Page): Promise<MarkedCandidate[]> {
    if (page.isClosed()) return [];
    const frames = this.getActiveFrames(page);
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const collected: Omit<MarkedCandidate, 'markId'>[] = [];

    for (let fIdx = 0; fIdx < frames.length; fIdx++) {
      const frame = frames[fIdx];
      if (frame.isDetached()) continue;
      const frameUrlHint = buildFrameUrlHint(frame.url());

      const localItems = await frame
        .evaluate((prefix: string) => {
          document.querySelectorAll('[data-oa-som-tmp]').forEach((el) => el.removeAttribute('data-oa-som-tmp'));
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return (
              r.width >= 10 &&
              r.height >= 10 &&
              st.visibility !== 'hidden' &&
              st.display !== 'none' &&
              parseFloat(st.opacity) > 0.05 &&
              st.pointerEvents !== 'none'
            );
          };

          const selector = [
            'button',
            'a',
            'input:not([type="hidden"])',
            'select',
            'textarea',
            '[role="button"]',
            '[role="checkbox"]',
            '[role="radio"]',
            '[role="tab"]',
            '[role="menuitem"]',
            '[onclick]',
            'em[class*="ico"]',
            'i[class*="ico"]',
            'em[class*="search"]',
            'i[class*="search"]',
            'span[class*="btn"]',
            'span[class*="ico"]',
            'span[class*="check"]',
            'div[class*="btn"]',
            'label',
          ].join(', ');

          const rawPool = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((el) => {
            if (!isVis(el)) return false;
            if ((el as HTMLButtonElement).disabled) return false;
            const r = el.getBoundingClientRect();
            if (el.tagName !== 'TEXTAREA' && (r.width > 640 || r.height > 120)) return false;
            return true;
          });

          const rawSet = new Set<HTMLElement>(rawPool);
          const isSemantic = (el: HTMLElement) =>
            ['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName);

          // 去重：语义化控件优先，跳过包裹了独立子控件的容器 label/div
          const deduped = rawPool.filter((el) => {
            if (el.tagName === 'LABEL') {
              const innerInput = el.querySelector<HTMLElement>('input, select, textarea');
              if (innerInput && rawSet.has(innerInput)) return false;
            }
            if (!isSemantic(el)) {
              let p = el.parentElement;
              while (p) {
                if (rawSet.has(p) && isSemantic(p)) return false;
                p = p.parentElement;
              }
              const hasInner = Array.from(el.querySelectorAll<HTMLElement>('*')).some((ch) => rawSet.has(ch));
              if (hasInner) return false;
            }
            return true;
          });

          const out: Array<{
            tmpId: string;
            cx: number;
            cy: number;
            left: number;
            top: number;
            width: number;
            height: number;
            zPath: number[];
            tag: string;
            type?: string;
            role?: string;
            text: string;
            placeholder?: string;
            title?: string;
            ariaLabel?: string;
            idHint?: string;
            nameAttr?: string;
            classHint?: string;
            value?: string;
            checked?: boolean;
          }> = [];

          deduped.forEach((el, idx) => {
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return;

            const hit = document.elementFromPoint(cx, cy) as HTMLElement | null;
            if (!hit) return;
            const hitOk =
              hit === el ||
              el.contains(hit) ||
              (hit.contains(el) &&
                hit.getBoundingClientRect().width <= 360 &&
                hit.getBoundingClientRect().height <= 100);
            if (!hitOk) return;

            const zPath: number[] = [];
            let cur: HTMLElement | null = el;
            while (cur && cur !== document.documentElement) {
              const cst = getComputedStyle(cur);
              const parentDisplay = cur.parentElement ? getComputedStyle(cur.parentElement).display : '';
              const zNum = parseInt(cst.zIndex, 10);
              if (!Number.isNaN(zNum) && (cst.position !== 'static' || /flex|grid/.test(parentDisplay))) {
                zPath.unshift(zNum);
              }
              cur = cur.parentElement;
            }

            const isInput = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
            const isSelect = el instanceof HTMLSelectElement;
            const text = (
              el instanceof HTMLInputElement
                ? el.type === 'button' || el.type === 'submit'
                  ? el.value
                  : el.closest('label')?.innerText ||
                    (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent : '') ||
                    el.parentElement?.innerText ||
                    ''
                : el.innerText || ''
            )
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 48);

            const classStr = typeof el.className === 'string' ? el.className.trim().slice(0, 60) : '';
            const tmpId = `${prefix}_${idx}`;
            el.setAttribute('data-oa-som-tmp', tmpId);

            out.push({
              tmpId,
              cx,
              cy,
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
              zPath,
              tag: el.tagName.toLowerCase(),
              type: el.getAttribute('type') || undefined,
              role: el.getAttribute('role') || undefined,
              text,
              placeholder: el.getAttribute('placeholder') || undefined,
              title: el.getAttribute('title') || undefined,
              ariaLabel: el.getAttribute('aria-label') || undefined,
              idHint: el.id || undefined,
              nameAttr: el.getAttribute('name') || undefined,
              classHint: classStr || undefined,
              value: isInput
                ? (el.value || '').slice(0, 48)
                : isSelect
                  ? (el.options[el.selectedIndex]?.text || el.value || '').slice(0, 48)
                  : undefined,
              checked: el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')
                ? el.checked
                : undefined,
            });
          });

          return out;
        }, `som_${fIdx}`)
        .catch(() => []);

      for (const item of localItems) {
        let curFrame: Frame = frame;
        let ptX = item.cx;
        let ptY = item.cy;
        let absLeft = item.left;
        let absTop = item.top;
        let occluded = false;
        const ancestorZSegments: number[][] = [];

        while (curFrame.parentFrame()) {
          const parent = curFrame.parentFrame()!;
          const fe = await curFrame.frameElement().catch(() => null);
          if (!fe) {
            occluded = true;
            break;
          }
          const check = await fe
            .evaluate(
              (iframeEl: Element, pt: { x: number; y: number }) => {
                const el = iframeEl as HTMLElement;
                const st = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                if (
                  r.width <= 0 ||
                  r.height <= 0 ||
                  st.display === 'none' ||
                  st.visibility === 'hidden' ||
                  parseFloat(st.opacity) <= 0.05
                ) {
                  return { ok: false, offX: 0, offY: 0, nextX: 0, nextY: 0, zPath: [] as number[] };
                }
                const offX = r.left + (parseFloat(st.borderLeftWidth) || 0) + (parseFloat(st.paddingLeft) || 0);
                const offY = r.top + (parseFloat(st.borderTopWidth) || 0) + (parseFloat(st.paddingTop) || 0);
                const px = offX + pt.x;
                const py = offY + pt.y;
                if (px < 0 || py < 0 || px > window.innerWidth || py > window.innerHeight) {
                  return { ok: false, offX, offY, nextX: px, nextY: py, zPath: [] as number[] };
                }
                const hit = document.elementFromPoint(px, py);
                if (!hit || (hit !== el && !el.contains(hit))) {
                  return { ok: false, offX, offY, nextX: px, nextY: py, zPath: [] as number[] };
                }
                const zPath: number[] = [];
                let cur: HTMLElement | null = el;
                while (cur && cur !== document.documentElement) {
                  const cst = getComputedStyle(cur);
                  const parentDisplay = cur.parentElement ? getComputedStyle(cur.parentElement).display : '';
                  const zNum = parseInt(cst.zIndex, 10);
                  if (!Number.isNaN(zNum) && (cst.position !== 'static' || /flex|grid/.test(parentDisplay))) {
                    zPath.unshift(zNum);
                  }
                  cur = cur.parentElement;
                }
                return { ok: true, offX, offY, nextX: px, nextY: py, zPath };
              },
              { x: ptX, y: ptY }
            )
            .catch(() => null);
          await fe.dispose().catch(() => {});

          if (!check || !check.ok) {
            occluded = true;
            break;
          }
          ancestorZSegments.unshift(check.zPath);
          absLeft += check.offX;
          absTop += check.offY;
          ptX = check.nextX;
          ptY = check.nextY;
          curFrame = parent;
        }

        if (occluded) continue;

        const fullZPath = [...ancestorZSegments.flat(), ...item.zPath];
        const normX = Number(Math.max(0, Math.min(1, (absLeft + item.width / 2) / Math.max(vp.width, 1))).toFixed(3));
        const normY = Number(Math.max(0, Math.min(1, (absTop + item.height / 2) / Math.max(vp.height, 1))).toFixed(3));

        const anchor: LearnedUiAnchor = {
          tagName: item.tag,
          ...(item.text ? { textExact: item.text.length <= 20 ? item.text : undefined, textContains: item.text.slice(0, 24) } : {}),
          ...(item.role ? { role: item.role } : {}),
          ...(item.idHint && !/^\d+$/.test(item.idHint) ? { idHint: item.idHint } : {}),
          ...(item.nameAttr ? { nameAttr: item.nameAttr } : {}),
          ...(item.classHint ? { classHint: item.classHint } : {}),
          ...(item.placeholder ? { placeholder: item.placeholder } : {}),
          ...(item.title ? { titleAttr: item.title } : {}),
          ...(item.ariaLabel ? { ariaLabel: item.ariaLabel } : {}),
          frameUrlHint,
          normX,
          normY,
        };

        collected.push({
          frame,
          fullZPath,
          absX: absLeft,
          absY: absTop,
          absW: item.width,
          absH: item.height,
          anchor,
          meta: {
            markId: 0, // assigned after sorting
            tag: item.tag,
            type: item.type,
            role: item.role,
            text: item.text,
            placeholder: item.placeholder,
            title: item.title,
            ariaLabel: item.ariaLabel,
            idHint: item.idHint,
            nameAttr: item.nameAttr,
            classHint: item.classHint,
            value: item.value,
            checked: item.checked,
            frameUrlHint,
            normX,
            normY,
          },
        });

        // 暂存临时 ID 以便二次回写正式 markId
        (collected[collected.length - 1] as unknown as { __tmpId: string }).__tmpId = item.tmpId;
      }
    }

    // 按视觉层叠顺序（最顶层弹窗优先）→ 从上到下、从左到右稳定排序，最多保留 85 个标号
    collected.sort((a, b) => {
      const zDiff = compareZPaths(b.fullZPath, a.fullZPath);
      if (zDiff !== 0) return zDiff;
      if (Math.abs(a.absY - b.absY) > 12) return a.absY - b.absY;
      return a.absX - b.absX;
    });

    const topCands = collected.slice(0, 85);
    const frameTagMaps = new Map<Frame, Array<{ tmpId: string; markId: number }>>();
    const marked: MarkedCandidate[] = topCands.map((c, idx) => {
      const markId = idx + 1;
      const tmpId = (c as unknown as { __tmpId: string }).__tmpId;
      const arr = frameTagMaps.get(c.frame) || [];
      arr.push({ tmpId, markId });
      frameTagMaps.set(c.frame, arr);
      return {
        ...c,
        markId,
        meta: { ...c.meta, markId },
      };
    });

    // 将正式 data-oa-som-id 写回对应 frame 元素
    for (const [frame, pairs] of frameTagMaps.entries()) {
      await frame
        .evaluate((entries: Array<{ tmpId: string; markId: number }>) => {
          document.querySelectorAll('[data-oa-som-id]').forEach((el) => el.removeAttribute('data-oa-som-id'));
          for (const { tmpId, markId } of entries) {
            const el = document.querySelector<HTMLElement>(`[data-oa-som-tmp="${tmpId}"]`);
            if (el) {
              el.setAttribute('data-oa-som-id', String(markId));
              el.removeAttribute('data-oa-som-tmp');
            }
          }
        }, pairs)
        .catch(() => {});
    }

    return marked;
  }

  /**
   * 临时绘制 Set-of-Mark 红框数字编号层 → 截取整页 PNG → 立即清除覆盖层
   */
  async captureAnnotatedScreen(page: Page): Promise<{
    screenshotBase64: string;
    candidates: MarkedCandidate[];
    visibleTextSnippet: string;
  }> {
    const candidates = await this.collectUncoveredInteractiveElements(page);

    const boxes = candidates.map((c) => ({
      id: c.markId,
      x: Math.round(c.absX),
      y: Math.round(c.absY),
      w: Math.round(c.absW),
      h: Math.round(c.absH),
    }));

    // 注入非阻断红框编号层（pointer-events: none）
    await page
      .evaluate((items: Array<{ id: number; x: number; y: number; w: number; h: number }>) => {
        document.getElementById('__oa_som_overlay__')?.remove();
        const root = document.createElement('div');
        root.id = '__oa_som_overlay__';
        root.style.cssText =
          'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
        for (const it of items) {
          const box = document.createElement('div');
          box.style.cssText = `position:fixed;left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px;border:1.5px solid #dc2626;box-sizing:border-box;pointer-events:none;`;
          const tag = document.createElement('span');
          tag.textContent = String(it.id);
          const tagTop = it.y >= 16 ? -15 : 0;
          tag.style.cssText = `position:absolute;left:-1px;top:${tagTop}px;background:#dc2626;color:#fff;font:700 11px/14px monospace;padding:0 3px;border-radius:2px;white-space:nowrap;`;
          box.appendChild(tag);
          root.appendChild(box);
        }
        document.documentElement.appendChild(root);
      }, boxes)
      .catch(() => {});

    let screenshotBase64 = '';
    try {
      const buf = await page.screenshot({ type: 'png' });
      screenshotBase64 = buf.toString('base64');
    } finally {
      await page
        .evaluate(() => {
          document.getElementById('__oa_som_overlay__')?.remove();
        })
        .catch(() => {});
    }

    const textParts: string[] = [];
    for (const f of this.getActiveFrames(page)) {
      const t = await f.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400)).catch(() => '');
      if (t) textParts.push(t);
    }

    return {
      screenshotBase64,
      candidates,
      visibleTextSnippet: textParts.join(' | ').slice(0, 1000),
    };
  }

  /**
   * 检测当前页是否存在致远/通用系统报错提示框（用于阻止把失败操作误判为成功）
   */
  private async detectBlockingAlertText(page: Page): Promise<string> {
    if (page.isClosed()) return '';
    for (const frame of this.getActiveFrames(page)) {
      const msg = await frame
        .evaluate(() => {
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          const nodes = Array.from(document.querySelectorAll<HTMLElement>('div')).filter((el) => {
            if (!isVis(el)) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 180 || r.width > 680 || r.height < 80 || r.height > 440) return false;
            const t = (el.innerText || '').trim();
            return t.includes('系统提示') && /为空|请选择|不能为空|失败|错误/.test(t) && t.length <= 220;
          });
          nodes.sort((a, b) => a.innerText.length - b.innerText.length);
          return nodes[0] ? (nodes[0].innerText || '').replace(/\s+/g, ' ').trim() : '';
        })
        .catch(() => '');
      if (msg) return msg;
    }
    return '';
  }

  /**
   * 针对已采集的顶层未遮挡候选集，按多特征锚点打分找到最佳匹配控件（供 0 Token 经验回放使用）
   */
  private scoreAnchorMatch(cand: MarkedCandidate, anchor: LearnedUiAnchor): number {
    let score = 0;
    const m = cand.meta;
    if (anchor.idHint && m.idHint && anchor.idHint === m.idHint) score += 52;
    if (anchor.textExact && m.text && m.text.replace(/\s+/g, '') === anchor.textExact.replace(/\s+/g, '')) {
      score += 48;
    } else if (anchor.textContains && m.text && m.text.includes(anchor.textContains)) {
      score += 24;
    }
    if (anchor.placeholder && m.placeholder && m.placeholder.includes(anchor.placeholder)) score += 32;
    if (anchor.titleAttr && m.title && m.title.includes(anchor.titleAttr)) score += 28;
    if (anchor.ariaLabel && m.ariaLabel && m.ariaLabel.includes(anchor.ariaLabel)) score += 28;
    if (anchor.nameAttr && m.nameAttr && m.nameAttr === anchor.nameAttr) score += 26;
    if (anchor.classHint && m.classHint) {
      const aTokens = anchor.classHint.split(/\s+/).filter((t) => t.length >= 3);
      const mTokens = new Set(m.classHint.split(/\s+/));
      const overlap = aTokens.filter((t) => mTokens.has(t)).length;
      if (overlap > 0) score += Math.min(22, overlap * 10);
    }
    if (anchor.tagName && m.tag === anchor.tagName) score += 12;
    if (anchor.role && m.role === anchor.role) score += 12;
    if (anchor.frameUrlHint && m.frameUrlHint && m.frameUrlHint.includes(anchor.frameUrlHint)) score += 14;
    if (anchor.normX !== undefined && anchor.normY !== undefined) {
      const dist = Math.hypot(m.normX - anchor.normX, m.normY - anchor.normY);
      if (dist <= 0.12) score += 12;
      else if (dist <= 0.25) score += 6;
    }
    return score;
  }

  /**
   * 对某个被标记的真实元素执行 Playwright 原生交互（严禁对普通按钮使用 JS 穿透点击遮罩！）
   */
  private async executeMarkedAction(
    cand: MarkedCandidate,
    action: UiActionType,
    value?: string,
    key?: string
  ): Promise<boolean> {
    if (cand.frame.isDetached()) return false;
    const loc = cand.frame.locator(`[data-oa-som-id="${cand.markId}"]`).first();
    try {
      if (action === 'click') {
        await loc.click({ timeout: 3000 });
        return true;
      }
      if (action === 'check') {
        try {
          await loc.check({ timeout: 2500 });
        } catch {
          await loc.click({ timeout: 2500 });
        }
        return true;
      }
      if (action === 'fill') {
        const textVal = value ?? '';
        await loc.click({ timeout: 2500 });
        await loc.fill(textVal, { timeout: 3000 });
        return true;
      }
      if (action === 'select') {
        const optVal = value ?? '';
        try {
          await loc.selectOption({ label: optVal }, { timeout: 2500 });
        } catch {
          await loc.selectOption(optVal, { timeout: 2500 });
        }
        return true;
      }
      if (action === 'press_key') {
        await loc.press(key || value || 'Enter', { timeout: 2500 });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * 尝试 0 Token 回放「站点交互经验库」中已沉淀的操作配方，并校验回放结果！
   */
  async tryReplayLearnedUiAction(params: {
    page: Page;
    system: RescueSystemId;
    intentKey: string;
    variables?: Record<string, string>;
    expectCloseOnSuccess?: boolean;
    verifySuccess?: (page: Page) => Promise<boolean>;
  }): Promise<{ replayed: boolean; action?: LearnedUiAction; failReason?: string }> {
    if (params.page.isClosed()) return { replayed: false, failReason: '页面已关闭' };
    const sig = buildUiPageSignature(params.page.url());
    const all = this.db
      .listLearnedUiActions(params.system, params.intentKey)
      .filter((a) => a.enabled && a.steps.length > 0);
    if (all.length === 0) return { replayed: false };

    // 优先匹配相同 pageSignature，其次同系统同 intentKey
    const ordered = [
      ...all.filter((a) => a.pageSignature === sig),
      ...all.filter((a) => a.pageSignature !== sig),
    ];

    for (const recipe of ordered) {
      let stepFailed = false;
      let failDetail = '';

      for (let sIdx = 0; sIdx < recipe.steps.length; sIdx++) {
        const step = recipe.steps[sIdx];
        if (params.page.isClosed()) {
          if (params.expectCloseOnSuccess || recipe.verifyHint?.expectPageClosed) {
            this.db.markUiActionOutcome(recipe.id, true);
            return { replayed: true, action: recipe };
          }
          stepFailed = true;
          failDetail = '页面提前关闭';
          break;
        }

        // 等待异步渲染：最多轮询 4 次寻找该步骤的未遮挡锚点元素
        let best: MarkedCandidate | null = null;
        let bestScore = 0;
        for (let attempt = 0; attempt < 4; attempt++) {
          const cands = await this.collectUncoveredInteractiveElements(params.page);
          best = null;
          bestScore = 0;
          for (const c of cands) {
            const sc = this.scoreAnchorMatch(c, step.anchor);
            if (sc > bestScore) {
              bestScore = sc;
              best = c;
            }
          }
          if (best && bestScore >= 36) break;
          await new Promise((r) => setTimeout(r, 320));
        }

        if (!best || bestScore < 36) {
          stepFailed = true;
          failDetail = `步骤 ${sIdx + 1}（${step.purpose}）未匹配到足够相似的可见控件（最高分 ${bestScore}）`;
          break;
        }

        const resolvedVal = resolveTemplate(step.valueTemplate, params.variables);
        const ok = await this.executeMarkedAction(best, step.action, resolvedVal, resolvedVal);
        if (!ok) {
          stepFailed = true;
          failDetail = `步骤 ${sIdx + 1}（${step.purpose}）执行动作 ${step.action} 失败`;
          break;
        }
        await new Promise((r) => setTimeout(r, 380));
      }

      if (stepFailed) {
        this.db.markUiActionOutcome(recipe.id, false);
        return { replayed: false, failReason: failDetail };
      }

      // 回放后校验（含告警检查、页面关闭检查、verifyHint、自定义校验）
      await new Promise((r) => setTimeout(r, 420));
      if (params.page.isClosed()) {
        if (params.expectCloseOnSuccess || recipe.verifyHint?.expectPageClosed) {
          this.db.markUiActionOutcome(recipe.id, true);
          return { replayed: true, action: recipe };
        }
      }

      const alertMsg = await this.detectBlockingAlertText(params.page);
      if (alertMsg) {
        this.db.markUiActionOutcome(recipe.id, false);
        return { replayed: false, failReason: `回放后出现系统提示：${alertMsg}` };
      }

      if (recipe.verifyHint) {
        const allText = await this.collectAllVisibleText(params.page);
        if (recipe.verifyHint.expectTextGone?.some((t) => t && allText.includes(t))) {
          this.db.markUiActionOutcome(recipe.id, false);
          return { replayed: false, failReason: `预期消失的内容仍存在：${recipe.verifyHint.expectTextGone.join('、')}` };
        }
        if (recipe.verifyHint.expectTextPresent?.some((t) => t && !allText.includes(t))) {
          this.db.markUiActionOutcome(recipe.id, false);
          return { replayed: false, failReason: `预期出现的内容尚未出现：${recipe.verifyHint.expectTextPresent.join('、')}` };
        }
      }

      if (params.verifySuccess) {
        const customOk = await params.verifySuccess(params.page).catch(() => false);
        if (!customOk) {
          this.db.markUiActionOutcome(recipe.id, false);
          return { replayed: false, failReason: '自定义成功校验未通过' };
        }
      }

      this.db.markUiActionOutcome(recipe.id, true);
      return { replayed: true, action: recipe };
    }

    return { replayed: false };
  }

  private async collectAllVisibleText(page: Page): Promise<string> {
    if (page.isClosed()) return '';
    const chunks: string[] = [];
    for (const f of this.getActiveFrames(page)) {
      const t = await f.evaluate(() => document.body?.innerText || '').catch(() => '');
      if (t) chunks.push(t);
    }
    return chunks.join('\n');
  }

  /**
   * 完整自愈主入口：
   * 1. 若存在已沉淀站点交互经验，先 0 Token 极速回放并验证；
   * 2. 回放未命中/失效时，自动唤醒通义千问视觉模型（qwen-vl-max）进行多轮标号读屏自愈；
   * 3. 视觉自愈成功后，自动将正确操作步骤泛化并覆写沉淀进本地「站点经验库」！
   */
  async rescueOrReplay(req: VisualRescueRequest): Promise<VisualRescueResult> {
    const settings = this.db.getSettings();
    if (settings.visualRescueEnabled === false) {
      return { ok: false, via: 'none', usedLlm: false, stepsExecuted: 0, reason: '已在设置中关闭视觉自愈' };
    }
    if (req.page.isClosed()) {
      return {
        ok: Boolean(req.expectCloseOnSuccess),
        via: 'none',
        usedLlm: false,
        stepsExecuted: 0,
        reason: '目标页面已关闭',
      };
    }

    const initialSignature = buildUiPageSignature(req.page.url());
    let effectiveFailureContext = req.failureContext;

    // 第一层：先 0 Token 尝试回放已沉淀站点交互经验！
    if (!req.skipReplay) {
      const replay = await this.tryReplayLearnedUiAction({
        page: req.page,
        system: req.system,
        intentKey: req.intentKey,
        variables: req.variables,
        expectCloseOnSuccess: req.expectCloseOnSuccess,
        verifySuccess: req.verifySuccess,
      });
      if (replay.replayed) {
        req.onLog?.(
          'success',
          `⚡ 命中站点交互经验库「${replay.action?.intentLabel || req.intentLabel}」，0 Token 自动完成操作`
        );
        return {
          ok: true,
          via: 'learned_experience',
          usedLlm: false,
          learnedAction: replay.action,
          stepsExecuted: replay.action?.steps.length || 0,
          observation: '已通过历史沉淀的站点交互经验自动完成',
        };
      }
      if (replay.failReason) {
        effectiveFailureContext = `${effectiveFailureContext}；历史站点经验回放失效（${replay.failReason}），需重新读屏纠偏`;
        req.onLog?.('warn', `历史站点经验回放失效（${replay.failReason}），正在唤醒通义千问视觉自愈重新修正...`);
      }
    }

    // 安全边界检查：绝不对登录页/密码框调用云端视觉读屏
    if (await this.isSensitiveAuthPage(req.page)) {
      return {
        ok: false,
        via: 'none',
        usedLlm: false,
        stepsExecuted: 0,
        reason: '当前处于登录或密码输入界面，按安全策略不调用云端视觉读屏',
      };
    }

    if (!this.qwen.isConfigured()) {
      return {
        ok: false,
        via: 'none',
        usedLlm: false,
        stepsExecuted: 0,
        reason: '未配置阿里云通义千问 API Key，无法自动唤醒视觉读屏自愈',
      };
    }

    req.onLog?.(
      'info',
      `🤖 常规脚本受阻（${req.failureContext.slice(0, 60)}），自动唤醒通义千问视觉读屏（qwen-vl-max）接管排障...`
    );

    const maxTurns = req.maxTurns ?? 6;
    const stepHistory: string[] = [];
    const recordedSteps: LearnedUiStep[] = [];
    let lastObservation = '';
    let lastReasoning = '';

    for (let turn = 0; turn < maxTurns; turn++) {
      if (req.page.isClosed()) {
        if (req.expectCloseOnSuccess && recordedSteps.length > 0) {
          const saved = this.db.recordLearnedUiAction({
            system: req.system,
            intentKey: req.intentKey,
            intentLabel: req.intentLabel,
            pageSignature: initialSignature,
            steps: recordedSteps,
            verifyHint: { expectPageClosed: true },
            source: 'qwen_vl_rescue',
            lastCorrectionNote: lastReasoning || `视觉自愈纠偏：${req.failureContext.slice(0, 80)}`,
          });
          req.onLog?.(
            'success',
            `✅ 通义千问视觉自愈成功（弹窗已关闭），已将 ${recordedSteps.length} 步正确操作沉淀至「站点经验库」`
          );
          return {
            ok: true,
            via: 'qwen_vl_rescue',
            usedLlm: true,
            observation: lastObservation || '操作完成后目标弹窗已自动关闭',
            reasoning: lastReasoning,
            learnedAction: saved,
            stepsExecuted: recordedSteps.length,
          };
        }
        break;
      }

      const { screenshotBase64, candidates, visibleTextSnippet } = await this.captureAnnotatedScreen(req.page);
      const pageUrl = req.page.url();
      const pageTitle = await req.page.title().catch(() => '');

      const decision = await this.qwen.planNextVisualUiAction({
        system: req.system,
        intentKey: req.intentKey,
        goalDescription: req.goalDescription,
        failureContext: effectiveFailureContext,
        pageUrl,
        pageTitle,
        visibleTextSnippet,
        annotatedScreenshotBase64: screenshotBase64,
        elements: candidates.map((c) => c.meta),
        stepHistory,
        variables: req.variables,
      });

      lastObservation = decision.observation || lastObservation;
      lastReasoning = decision.reasoning || lastReasoning;

      if (!decision.usedLlm) {
        return {
          ok: false,
          via: 'none',
          usedLlm: false,
          stepsExecuted: recordedSteps.length,
          reason: decision.humanHint || decision.reasoning,
        };
      }

      if (decision.status === 'done') {
        if (req.verifySuccess && !req.page.isClosed()) {
          const verified = await req.verifySuccess(req.page).catch(() => false);
          if (!verified) {
            stepHistory.push(`第${turn + 1}轮：模型认为已完成，但本地校验尚未满足，继续观察纠偏`);
            continue;
          }
        }
        let saved: LearnedUiAction | undefined;
        if (recordedSteps.length > 0) {
          saved = this.db.recordLearnedUiAction({
            system: req.system,
            intentKey: req.intentKey,
            intentLabel: req.intentLabel,
            pageSignature: initialSignature,
            steps: recordedSteps,
            verifyHint: decision.verifyHint,
            source: 'qwen_vl_rescue',
            lastCorrectionNote: decision.reasoning || `视觉自愈修正：${req.failureContext.slice(0, 80)}`,
          });
          req.onLog?.(
            'success',
            `✅ 通义千问视觉自愈成功！已将 ${recordedSteps.length} 步正确操作覆写沉淀至「站点经验库」（下次 0 Token 秒过）：${decision.reasoning.slice(0, 90)}`
          );
        } else {
          req.onLog?.('success', `✅ 通义千问读屏确认当前目标已达成：${decision.observation}`);
        }
        return {
          ok: true,
          via: 'qwen_vl_rescue',
          usedLlm: true,
          observation: decision.observation,
          reasoning: decision.reasoning,
          learnedAction: saved,
          stepsExecuted: recordedSteps.length,
        };
      }

      if (decision.status === 'need_human') {
        req.onLog?.('warn', `视觉读屏判定需人工介入：${decision.humanHint || decision.observation}`);
        return {
          ok: false,
          via: 'none',
          usedLlm: true,
          needHuman: true,
          observation: decision.observation,
          reasoning: decision.reasoning,
          reason: decision.humanHint || decision.observation,
          stepsExecuted: recordedSteps.length,
        };
      }

      // 执行模型返回的 1~3 个连贯原子动作
      const cmds: VisualActionCommand[] = decision.actions || [];
      if (cmds.length === 0) {
        stepHistory.push(`第${turn + 1}轮：未返回可执行动作`);
        continue;
      }

      const candById = new Map<number, MarkedCandidate>(candidates.map((c) => [c.markId, c]));
      let anyActOk = false;

      for (const cmd of cmds) {
        if (req.page.isClosed()) break;
        if (cmd.action === 'wait') {
          await new Promise((r) => setTimeout(r, 700));
          stepHistory.push(`等待加载（${cmd.purpose}）`);
          anyActOk = true;
          continue;
        }
        const target = cmd.markId !== undefined ? candById.get(cmd.markId) : undefined;
        if (!target) {
          stepHistory.push(`标号 #${cmd.markId} 不存在（${cmd.purpose}）`);
          continue;
        }

        const actOk = await this.executeMarkedAction(target, cmd.action, cmd.value, cmd.key);
        if (actOk) {
          anyActOk = true;
          stepHistory.push(
            `已执行 ${cmd.action}(#${cmd.markId}「${target.meta.text || target.meta.classHint || target.meta.tag}」${cmd.value ? `="${cmd.value}"` : ''}) - ${cmd.purpose}`
          );
          recordedSteps.push({
            action: cmd.action,
            purpose: cmd.purpose || `${cmd.action} ${target.meta.text || target.meta.tag}`,
            anchor: target.anchor,
            valueTemplate:
              cmd.valueTemplate ||
              generalizeValueToTemplate(cmd.value || cmd.key, req.variables),
          });
          await new Promise((r) => setTimeout(r, 420));
        } else {
          stepHistory.push(`执行 ${cmd.action}(#${cmd.markId}) 失败（被遮挡或已失效）`);
        }
      }

      if (!anyActOk) {
        await new Promise((r) => setTimeout(r, 400));
      } else {
        await new Promise((r) => setTimeout(r, 450));
      }
    }

    // 循环结束再做一次兜底校验：如果自定义验证或页面关闭其实已经达成，仍算自愈成功并沉淀！
    if (
      (req.page.isClosed() && req.expectCloseOnSuccess && recordedSteps.length > 0) ||
      (!req.page.isClosed() && req.verifySuccess && (await req.verifySuccess(req.page).catch(() => false)) && recordedSteps.length > 0)
    ) {
      const saved = this.db.recordLearnedUiAction({
        system: req.system,
        intentKey: req.intentKey,
        intentLabel: req.intentLabel,
        pageSignature: initialSignature,
        steps: recordedSteps,
        verifyHint: req.page.isClosed() ? { expectPageClosed: true } : undefined,
        source: 'qwen_vl_rescue',
        lastCorrectionNote: lastReasoning || `视觉自愈纠偏：${req.failureContext.slice(0, 80)}`,
      });
      req.onLog?.(
        'success',
        `✅ 通义千问视觉自愈已达成目标，已沉淀 ${recordedSteps.length} 步操作至「站点经验库」`
      );
      return {
        ok: true,
        via: 'qwen_vl_rescue',
        usedLlm: true,
        observation: lastObservation,
        reasoning: lastReasoning,
        learnedAction: saved,
        stepsExecuted: recordedSteps.length,
      };
    }

    return {
      ok: false,
      via: 'none',
      usedLlm: true,
      observation: lastObservation,
      reasoning: lastReasoning,
      stepsExecuted: recordedSteps.length,
      reason: `通义千问视觉读屏尝试 ${maxTurns} 轮后仍未完全达成目标（最新观察：${lastObservation || '无'}），请查看浏览器现场或点击「我来示范点一次」教会机器人`,
    };
  }

  /**
   * 「我来示范点一次（Teach-by-Demo）」：
   * 在浏览器顶部显示非侵入提示条，监听用户在当前页面（跨全部 frame）亲手点击的正确按钮/控件，
   * 自动提取稳定多特征锚点并沉淀至本地「站点经验库」，以后同类场景 0 Token 自动回放！
   */
  async recordUserDemonstration(params: {
    page: Page;
    system: RescueSystemId;
    intentKey: string;
    intentLabel: string;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; action?: LearnedUiAction; message: string }> {
    const { page, system, intentKey, intentLabel, timeoutMs = 30000 } = params;
    if (page.isClosed()) {
      return { ok: false, message: '当前浏览器页面已关闭，无法录制示范操作' };
    }
    if (await this.isSensitiveAuthPage(page)) {
      return { ok: false, message: '安全策略：登录与密码页面不支持录制教学示范' };
    }

    await page.bringToFront().catch(() => {});
    const pageSignature = buildUiPageSignature(page.url());

    // 注入顶部醒目提示条
    await page
      .evaluate((label: string) => {
        document.getElementById('__oa_teach_banner__')?.remove();
        const bar = document.createElement('div');
        bar.id = '__oa_teach_banner__';
        bar.style.cssText =
          'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#1d4ed8;color:#fff;padding:10px 18px;font:600 14px/1.4 sans-serif;text-align:center;box-shadow:0 4px 16px rgba(0,0,0,0.28);pointer-events:none;';
        bar.textContent = `🎯 正在学习示范「${label}」：请在下方网页直接点击您想教机器人的正确按钮或控件（30秒内自动记住）`;
        document.documentElement.appendChild(bar);
      }, intentLabel)
      .catch(() => {});

    let captured: {
      frameUrl: string;
      anchor: LearnedUiAnchor;
      action: UiActionType;
      value?: string;
    } | null = null;

    const bindingName = `__oaTeachCap_${Date.now().toString(36)}`;
    let resolveCapture: (() => void) | null = null;
    const waitPromise = new Promise<void>((resolve) => {
      resolveCapture = resolve;
    });

    await page
      .exposeBinding(
        bindingName,
        (
          source,
          payload: {
            tagName: string;
            text: string;
            role?: string;
            idHint?: string;
            nameAttr?: string;
            classHint?: string;
            placeholder?: string;
            titleAttr?: string;
            ariaLabel?: string;
            normX: number;
            normY: number;
            action: UiActionType;
            value?: string;
          }
        ) => {
          if (captured) return;
          captured = {
            frameUrl: source.frame.url(),
            action: payload.action,
            value: payload.value,
            anchor: {
              tagName: payload.tagName,
              ...(payload.text
                ? {
                    textExact: payload.text.length <= 20 ? payload.text : undefined,
                    textContains: payload.text.slice(0, 24),
                  }
                : {}),
              ...(payload.role ? { role: payload.role } : {}),
              ...(payload.idHint ? { idHint: payload.idHint } : {}),
              ...(payload.nameAttr ? { nameAttr: payload.nameAttr } : {}),
              ...(payload.classHint ? { classHint: payload.classHint } : {}),
              ...(payload.placeholder ? { placeholder: payload.placeholder } : {}),
              ...(payload.titleAttr ? { titleAttr: payload.titleAttr } : {}),
              ...(payload.ariaLabel ? { ariaLabel: payload.ariaLabel } : {}),
              frameUrlHint: buildFrameUrlHint(source.frame.url()),
              normX: payload.normX,
              normY: payload.normY,
            },
          };
          resolveCapture?.();
        }
      )
      .catch(() => {});

    // 向所有活动 frame 挂上一次性的 capture click 监听
    for (const f of this.getActiveFrames(page)) {
      await f
        .evaluate((bName: string) => {
          const handler = (ev: MouseEvent) => {
            const target = ev.target as HTMLElement | null;
            if (!target || target.id === '__oa_teach_banner__') return;
            const clickable =
              (target.closest('button, a, input, select, textarea, [role="button"], [onclick], label') as HTMLElement | null) ||
              target;
            const r = clickable.getBoundingClientRect();
            const txt = (
              clickable instanceof HTMLInputElement
                ? clickable.value || clickable.placeholder
                : clickable.innerText || clickable.getAttribute('title') || ''
            )
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 48);
            const fn = (window as unknown as Record<string, (p: unknown) => void>)[bName];
            if (typeof fn === 'function') {
              fn({
                tagName: clickable.tagName.toLowerCase(),
                text: txt,
                role: clickable.getAttribute('role') || undefined,
                idHint: clickable.id || undefined,
                nameAttr: clickable.getAttribute('name') || undefined,
                classHint: typeof clickable.className === 'string' ? clickable.className.trim().slice(0, 60) : undefined,
                placeholder: clickable.getAttribute('placeholder') || undefined,
                titleAttr: clickable.getAttribute('title') || undefined,
                ariaLabel: clickable.getAttribute('aria-label') || undefined,
                normX: Number(((r.left + r.width / 2) / Math.max(window.innerWidth, 1)).toFixed(3)),
                normY: Number(((r.top + r.height / 2) / Math.max(window.innerHeight, 1)).toFixed(3)),
                action: 'click',
              });
            }
            document.removeEventListener('click', handler, true);
          };
          document.addEventListener('click', handler, true);
        }, bindingName)
        .catch(() => {});
    }

    await Promise.race([waitPromise, new Promise<void>((r) => setTimeout(r, timeoutMs))]);

    // 清理横幅
    if (!page.isClosed()) {
      await page
        .evaluate(() => {
          document.getElementById('__oa_teach_banner__')?.remove();
        })
        .catch(() => {});
    }

    if (!captured) {
      return { ok: false, message: '30 秒内未检测到网页点击示范，已自动结束录制' };
    }

    const cap = captured as {
      frameUrl: string;
      anchor: LearnedUiAnchor;
      action: UiActionType;
      value?: string;
    };
    const labelHint = cap.anchor.textExact || cap.anchor.textContains || cap.anchor.titleAttr || cap.anchor.classHint || cap.anchor.tagName || '目标控件';
    const saved = this.db.recordLearnedUiAction({
      system,
      intentKey,
      intentLabel,
      pageSignature,
      steps: [
        {
          action: cap.action,
          purpose: `用户示范点击「${labelHint}」`,
          anchor: cap.anchor,
          valueTemplate: cap.value,
        },
      ],
      source: 'user_teach',
      lastCorrectionNote: `用户亲手示范点击了「${labelHint}」（已沉淀至站点经验库，下次自动照办）`,
    });

    return {
      ok: true,
      action: saved,
      message: `已学会您的示范操作「点击 ${labelHint}」，并永久沉淀至「站点经验库」！`,
    };
  }
}
