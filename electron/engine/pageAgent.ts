import fs from 'node:fs';
import path from 'node:path';
import { ElementHandle, Frame, Page } from 'playwright-core';
import {
  CaseData,
  detectSensitiveCredentialFile,
  getEffectiveTotalAmount,
  LearnedBusinessRule,
  LearnedFieldMapping,
  MissingFieldQuestion,
  normalizeOaFlow,
  OaApprovalFlowConfig,
  SCHOOL_VICE_PRESIDENTS,
  SharedFieldKey,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../packages/core';
import { PageFormSnapshot, QwenClient, ScrapedFormField } from '../llm/qwenClient';
import { LocalDb } from '../store/localDb';
import { VisualRescueAgent, VisualRescueRequest, VisualRescueResult } from './visualRescueAgent';

export interface FieldFillLog {
  label: string;
  value: string;
  status: 'filled' | 'skipped' | 'failed';
  confidence: 'high' | 'medium' | 'low';
  track: 'script' | 'learned_mapping' | 'ai';
  reason?: string;
}

export interface FindFieldOptions {
  excludeKeywords?: string[];
  onlyIfEmpty?: boolean;
}

/**
 * 双轨页面执行器（PageAgent）：
 * - 全 Frame 穿透（主文档 + 嵌套 iframe + 弹窗内表单）；
 * - Track 1：高精度确定性标签定位、自动补全下拉、动态等待（如数电票 *价税合计）、原生文件注入；
 * - Track 2：页面结构自采集 + 站点经验库（字段经验 + 视觉交互动作经验）+ 通义千问视觉读屏自愈与纠偏沉淀。
 */
export class PageAgent {
  public readonly visualRescue: VisualRescueAgent;

  constructor(
    private readonly db: LocalDb,
    private readonly qwen: QwenClient,
    private readonly scope?: { frame: Frame; root: ElementHandle<HTMLElement> }
  ) {
    this.visualRescue = new VisualRescueAgent(db, qwen);
  }

  /**
   * 当确定性交互脚本受阻时，统一调度「站点交互经验 0 Token 回放 → 通义千问 qwen-vl-max 标号读屏自愈 → 覆写沉淀经验库」
   */
  async rescueOrReplayUi(req: VisualRescueRequest): Promise<VisualRescueResult> {
    // 通用视觉动作覆盖整页，不能越过同屏申请表或子框架边界。
    if (this.scope && (this.scope.frame !== req.page.mainFrame() ||
        !await this.scope.root.evaluate((root) => root === document.body).catch(() => false))) {
      return { ok: false, usedLlm: false, via: 'none', stepsExecuted: 0, reason: '独立表单内禁止跨区域视觉回放' };
    }
    return this.visualRescue.rescueOrReplay(req);
  }

  withinForm(frame: Frame, root: ElementHandle<HTMLElement>): PageAgent {
    return new PageAgent(this.db, this.qwen, { frame, root });
  }

  private getActiveFrames(page: Page): Frame[] {
    if (this.scope) return page.frames().filter((f) => f === this.scope?.frame && !f.isDetached());
    return page.frames().filter((f) => !f.isDetached());
  }

  /**
   * 跨全部 Frame 按中文标签填充表单控件（支持 input / textarea / select / contenteditable）
   */
  async fillByLabels(
    page: Page,
    candidates: string[],
    value: string,
    options: FindFieldOptions = {}
  ): Promise<{ ok: boolean; found?: boolean; skipped?: boolean; reason?: string }> {
    if (!value) return { ok: false, found: false, skipped: true, reason: '待填值为空' };

    for (const frame of this.getActiveFrames(page)) {
      const result = await frame
        .evaluate(
          ({ labels, val, exclude, onlyIfEmpty, root }) => {
            const norm = (s: string) => s.replace(/[：:*＊\s()（）]+/g, '').toLowerCase();
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const isSearchFilterControl = (ctrl: HTMLElement): boolean => {
              const inp = ctrl as HTMLInputElement;
              if (ctrl.tagName === 'INPUT' && (inp.type || '').toLowerCase() === 'search') return true;
              const rawMeta = `${inp.placeholder || ''} ${inp.getAttribute('aria-label') || ''} ${inp.name || ''} ${inp.id || ''} ${typeof inp.className === 'string' ? inp.className : ''}`;
              const hasExplicitSearchWord = /搜索|查询|关键字|关键词|检索|筛选|\bsearch\b|\bfilter\b|\bkeyword\b|\bquery\b/i.test(rawMeta);

              if (root && hasExplicitSearchWord) return true;
              // 检查祖先容器是否属于「列表查询/筛选区」（即使带 label 或 td，只要身处查询工具条/筛选表单也绝不当作业务填报表单！）
              let parent: HTMLElement | null = ctrl.parentElement;
              for (let depth = 0; depth < 5 && parent && parent !== document.body; depth++) {
                const pCls = `${typeof parent.className === 'string' ? parent.className : ''} ${parent.id || ''}`;
                const pTxt = (parent.innerText || '').slice(0, 260);
                const buttons = Array.from(
                  parent.querySelectorAll<HTMLElement>('button, input[type="button"], input[type="submit"], a.btn, .el-button')
                ).map((b) => (b.innerText || (b as HTMLInputElement).value || '').replace(/\s+/g, ''));
                const hasQueryBtn = buttons.some((t) => /^(查询|搜索|检索|筛选|重置|清空|清空条件)$/.test(t));
                const hasRealSubmitBtn = buttons.some((t) =>
                  /^(提交申请|确认提交|正式提交|保存并提交|提交入库|提交验收|发送|提交审批|下一步)$/.test(t)
                );
                if (hasQueryBtn && !hasRealSubmitBtn) {
                  return true;
                }
                if (
                  /\b(search|filter|query)[-_]?(bar|box|form|panel|area|toolbar|header)\b|table[-_]?toolbar/i.test(pCls) &&
                  !hasRealSubmitBtn
                ) {
                  return true;
                }
                if (/高级搜索|搜索条件|清空条件|保存条件/.test(pTxt) && !hasRealSubmitBtn) {
                  return true;
                }
                parent = parent.parentElement;
              }

              if (ctrl.tagName === 'TEXTAREA' || ctrl.tagName === 'SELECT') return false;

              const tdPrev = ctrl.closest('td')?.previousElementSibling;
              const hasTdFormLabel = Boolean(tdPrev?.textContent?.trim() && !tdPrev.querySelector('input,select,textarea'));
              const explicitFormItem = ctrl.closest('.el-form-item, .ant-form-item, .form-group, .field-row');
              const hasExplicitFormLabel = Boolean(
                explicitFormItem?.querySelector('label, .el-form-item__label, .ant-form-item-label, .label')?.textContent?.trim()
              );
              if (hasExplicitSearchWord && !hasTdFormLabel && !hasExplicitFormLabel) {
                return true;
              }
              return false;
            };

            const getLabelFor = (ctrl: HTMLElement): string => {
              const parts: string[] = [];
              const id = ctrl.getAttribute('id');
              if (id) {
                const lbl = (root ?? document).querySelector(`label[for="${CSS.escape(id)}"]`);
                if (lbl?.textContent) parts.push(lbl.textContent);
              }
              const aria = ctrl.getAttribute('aria-label') || ctrl.getAttribute('placeholder') || '';
              if (aria) parts.push(aria);
              const td = ctrl.closest('td');
              if (td) {
                const prev = td.previousElementSibling;
                if (prev?.textContent && !prev.querySelector('input,select,textarea')) {
                  parts.push(prev.textContent);
                }
              }
              const formItem = ctrl.closest('.el-form-item, .form-group, .ant-form-item, .field-row, tr');
              if (formItem) {
                const lblEl = formItem.querySelector('label, th, .label, .el-form-item__label, .ant-form-item-label');
                if (lblEl?.textContent) parts.push(lblEl.textContent);
              } else {
                // 仅在紧邻的小型包裹 div（不含表格且至多含 1 个输入框）内回溯 label，防止跨容器抓到列表页的表头 <th>！
                const wrapDiv = ctrl.closest('div');
                if (
                  wrapDiv &&
                  !wrapDiv.querySelector('table') &&
                  wrapDiv.querySelectorAll('input:not([type="hidden"]), textarea, select').length <= 1
                ) {
                  const lblEl = wrapDiv.querySelector('label, .label');
                  if (lblEl?.textContent) parts.push(lblEl.textContent);
                }
              }
              return parts.join(' ').trim();
            };

            const controls = Array.from(
              (root ?? document).querySelectorAll<HTMLElement>(
                'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]'
              )
            ).filter((el) => isVis(el) && !(el as HTMLInputElement).disabled && !(el as HTMLInputElement).readOnly);

            const normTargets = labels.map(norm);
            const normExclude = (exclude || []).map(norm);
            const targetWantsSearch = labels.some((l) => /搜索|查询|关键字|检索/.test(l));

            let best: { el: HTMLElement; score: number } | null = null;
            for (const el of controls) {
              if (!targetWantsSearch && isSearchFilterControl(el)) continue;
              const rawLbl = getLabelFor(el);
              const nLbl = norm(rawLbl);
              if (!nLbl) continue;
              if (normExclude.some((ex) => ex && nLbl.includes(ex))) continue;
              for (const t of normTargets) {
                if (!t) continue;
                let score = 0;
                if (nLbl === t) score = 100;
                else if (nLbl.includes(t)) score = 70 - Math.min(30, Math.abs(nLbl.length - t.length));
                if (score > 0 && (!best || score > best.score)) {
                  best = { el, score };
                }
              }
            }

            if (!best) return { found: false, ok: false };
            const el = best.el;

            if (el instanceof HTMLSelectElement) {
              if (onlyIfEmpty && el.value.trim() !== '') {
                return { found: true, ok: false, skipped: true, reason: '已有值，保留原值' };
              }
              const opt = Array.from(el.options).find(
                (o) => o.value === val || o.text.trim() === val || o.text.includes(val)
              );
              if (!opt) return { found: true, ok: false, reason: `下拉框未找到选项「${val}」` };
              if (el.value === opt.value) return { found: true, ok: true };
              el.value = opt.value;
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { found: true, ok: true };
            }

            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
              if (onlyIfEmpty && el.value.trim() !== '') {
                return { found: true, ok: false, skipped: true, reason: '已有值，保留原值' };
              }
              if (el.value === val) {
                return { found: true, ok: true };
              }
              const proto =
                el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              el.focus();
              if (setter) setter.call(el, val);
              else el.value = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
              return { found: true, ok: !root || (el.isConnected && el.value === val) };
            }

            if (el.getAttribute('contenteditable') === 'true') {
              if (onlyIfEmpty && (el.innerText || '').trim() !== '') {
                return { found: true, ok: false, skipped: true, reason: '正文已有值' };
              }
              el.focus();
              el.innerText = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
              return { found: true, ok: !root || (el.isConnected && el.innerText === val) };
            }

            return { found: true, ok: false, reason: '不支持的控件类型' };
          },
          {
            root: this.scope?.root,
            labels: candidates,
            val: value,
            exclude: options.excludeKeywords || [],
            onlyIfEmpty: Boolean(options.onlyIfEmpty),
          }
        )
        .catch(() => ({ found: false, ok: false }));

      if (result.found) {
        return {
          ok: result.ok,
          found: true,
          skipped: (result as { skipped?: boolean }).skipped,
          reason: (result as { reason?: string }).reason,
        };
      }
    }

    return { ok: false, found: false, skipped: true, reason: `当前页未包含标签「${candidates[0]}」` };
  }

  /**
   * 等待动态出现的表单字段（例如神州浩天输入 20 位数电票号后才出现的「*价税合计」，严禁写入校验码）
   */
  async waitAndFillByLabels(
    page: Page,
    candidates: string[],
    value: string,
    timeoutMs = 3000,
    options: FindFieldOptions = {}
  ): Promise<{ ok: boolean; reason?: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await this.fillByLabels(page, candidates, value, options);
      if (res.ok || (res.found && res.skipped)) return res;
      await page.waitForTimeout(200);
    }
    return { ok: false, reason: `等待动态字段「${candidates[0]}」出现超时` };
  }

  /**
   * 跨 Frame 读取表单字段或只读审批表（<td>标签</td><td>值</td>）
   */
  async readByLabels(
    page: Page,
    candidates: string[],
    options: FindFieldOptions = {}
  ): Promise<string> {
    for (const frame of this.getActiveFrames(page)) {
      const val = await frame
        .evaluate(
          ({ labels, exclude, root }) => {
            const norm = (s: string) => s.replace(/[：:*＊\s()（）]+/g, '').toLowerCase();
            const normTargets = labels.map(norm);
            const normExclude = (exclude || []).map(norm);

            // 1. 尝试读取控件值
            const controls = Array.from(
              (root ?? document).querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
                'input:not([type="hidden"]):not([type="file"]), textarea, select'
              )
            );
            for (const ctrl of controls) {
              const td = ctrl.closest('td');
              const prevTxt = td?.previousElementSibling?.textContent || '';
              const formLbl =
                ctrl.closest('.el-form-item, .form-group, tr, div')?.querySelector('label, th')?.textContent || '';
              const explicitLabel = ctrl.labels?.[0]?.textContent || '';
              const nLbl = norm([prevTxt, formLbl, explicitLabel, ctrl.getAttribute('aria-label'), ctrl.getAttribute('placeholder')].join(' '));
              if (!nLbl || normExclude.some((ex) => ex && nLbl.includes(ex))) continue;
              if (normTargets.some((t) => t && nLbl.includes(t))) {
                if (ctrl instanceof HTMLSelectElement) {
                  return ctrl.options[ctrl.selectedIndex]?.text?.trim() || ctrl.value || '';
                }
                const v = (ctrl.value || '').trim();
                if (v) return v;
              }
            }

            // 2. 兼容只读审批表格 <td>标签</td><td>值</td>
            const tds = Array.from((root ?? document).querySelectorAll<HTMLElement>('td, th'));
            for (const td of tds) {
              if (td.querySelector('table')) continue;
              const nTxt = norm(td.textContent || '');
              if (!nTxt || normExclude.some((ex) => ex && nTxt.includes(ex))) continue;
              if (normTargets.some((t) => t && nTxt === t)) {
                const next = td.nextElementSibling as HTMLElement | null;
                if (!next) continue;
                const txt = (next.innerText || next.textContent || '').trim();
                if (txt) return txt;
              }
            }
            return '';
          },
          { root: this.scope?.root, labels: candidates, exclude: options.excludeKeywords || [] }
        )
        .catch(() => '');
      if (val) return val;
    }
    return '';
  }

  /**
   * 跨 Frame 原生文件上传（兼容 3 种校内系统上传形态）：
   * 1) 页面/iframe 中已有 `<input type="file">` 直接注入；
   * 2) 点击触发按钮（如致远 OA「上传附件(最大100M)」）触发浏览器原生 filechooser；
   * 3) 点击触发按钮后弹出文件上传弹窗或 iframe 对话框（如致远 OA 文件上传框），注入文件后自动点确定。
   */
  async uploadFiles(
    page: Page,
    filePaths: string[],
    labelHint?: string,
    triggerTexts?: string[]
  ): Promise<{ ok: boolean; reason?: string; blockedBySecurity?: boolean }> {
    if (filePaths.length === 0) return { ok: false, reason: '文件列表为空' };

    // 上传前安全复核防火墙：逐份扫描文件名与真实内容，严禁将任何含 API Key / 私钥 / AccessKey 的文件上传至校内系统！
    for (const fp of filePaths) {
      if (!fs.existsSync(fp)) {
        return { ok: false, reason: `待上传文件不存在：${path.basename(fp)}` };
      }
      const rawBuf = fs.readFileSync(fp);
      const sec = detectSensitiveCredentialFile(path.basename(fp), rawBuf);
      if (sec.blocked) {
        return { ok: false, blockedBySecurity: true, reason: sec.reason };
      }
    }

    if (this.scope) {
      const inputs = await this.scope.root.$$('input[type="file"]');
      const matches = [];
      for (const input of inputs) {
        const isDetail = await input.evaluate((el) => {
          const field = el as HTMLInputElement;
          const label = el.closest('tr, .el-form-item, .form-group, label')?.textContent || '';
          return /导入|明细|excel|xlsx/i.test([field.name, field.id, field.accept, label].join(' '));
        });
        if (isDetail === (labelHint === '导入')) matches.push(input);
      }
      if (matches.length !== 1) return { ok: false, reason: '申请表内未找到唯一匹配的上传控件' };
      await matches[0].setInputFiles(filePaths);
      return { ok: true };
    }

    const tryInjectDirect = async (targetPage: Page): Promise<boolean> => {
      for (const frame of this.getActiveFrames(targetPage)) {
        const inputs = frame.locator('input[type="file"]');
        const count = await inputs.count().catch(() => 0);
        if (count === 0) continue;

        let chosenIdx = 0;
        if (labelHint && count > 1) {
          const matchedIdx = await frame
            .evaluate((hint: string) => {
              const list = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'));
              return list.findIndex((el) => {
                const ctx = `${el.name} ${el.id} ${el.accept} ${el.closest('td,div,tr,.upload-box')?.textContent || ''}`;
                return ctx.includes(hint);
              });
            }, labelHint)
            .catch(() => -1);
          if (matchedIdx >= 0) chosenIdx = matchedIdx;
        }

        try {
          const target = inputs.nth(chosenIdx);
          const multiple = await target.getAttribute('multiple');
          if (multiple !== null || filePaths.length === 1) {
            await target.setInputFiles(filePaths);
          } else {
            for (const fp of filePaths) {
              await target.setInputFiles(fp);
              await targetPage.waitForTimeout(250);
            }
          }
          return true;
        } catch {
          // continue trying other frames
        }
      }
      return false;
    };

    // 路径 1：页面直接存在 <input type="file">
    if (await tryInjectDirect(page)) {
      return { ok: true };
    }

    // 路径 2 & 3：点击上传按钮（如致远 OA「上传附件(最大100M)」），同时监听 filechooser、新弹窗与新模态框
    const buttonsToClick = triggerTexts && triggerTexts.length > 0
      ? triggerTexts
      : ['上传附件', '上传附件(最大100M)', '添加附件', '选择文件', '批量导入', '上传'];

    const chooserPromise = page.waitForEvent('filechooser', { timeout: 3500 }).catch(() => null);
    const popupPromise = page.context().waitForEvent('page', { timeout: 3500 }).catch(() => null);

    const clickedTrigger = await this.clickByTexts(page, buttonsToClick);
    if (!clickedTrigger) {
      return { ok: false, reason: `未在页面找到文件上传控件或「${buttonsToClick[0]}」按钮` };
    }

    const chooser = await chooserPromise;
    if (chooser) {
      try {
        await chooser.setFiles(chooser.isMultiple() ? filePaths : [filePaths[0]]);
        await page.waitForTimeout(500);
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: `filechooser 上传失败：${String(err)}` };
      }
    }

    const uploadPopup = await popupPromise;
    const hostPage = uploadPopup || page;
    await hostPage.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    await hostPage.waitForTimeout(500);

    if (await tryInjectDirect(hostPage)) {
      await hostPage.waitForTimeout(700);
      // 若打开了模态上传框/独立弹窗，尝试点击「确定/完成/上传」确认保存
      await this.clickByTexts(hostPage, ['确定', '确 定', '完成', '开始上传']).catch(() => false);
      await hostPage.waitForTimeout(400);
      return { ok: true };
    }

    return { ok: false, reason: `已点击上传按钮但未找到文件选择输入框${labelHint ? `（${labelHint}）` : ''}` };
  }

  /** 详情工具栏常用委托事件，图标本身没有文本、role 或 onclick。只允许纯打印动作。 */
  async clickOaDetailPrint(page: Page): Promise<boolean> {
    for (const frame of this.getActiveFrames(page)) {
      if (await this.isFrameVisuallyHidden(frame)) continue;
      const clicked = await frame.evaluate(() => {
        const selectors = [
          'span.sy-print[title="打印"]', 'span.syIcon.sy-print', '[title="打印"]',
          'button, input[type="button"], a, [role="button"], span[onclick], div[onclick], .el-button, .ant-btn',
        ];
        for (const selector of selectors) {
          for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
            if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible' ||
                el.closest('thead, th, :disabled, [aria-disabled="true"], [hidden]')) continue;
            const control = el.closest<HTMLElement>('button, input, a, [role="button"], .el-button, .ant-btn') || el;
            if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) &&
                control.form && control.type === 'submit') continue;
            const labels = [el, control].flatMap((e) => [e.innerText, e.title, e.getAttribute('aria-label'),
              e instanceof HTMLInputElement ? e.value : '']).map((s) => (s || '').normalize('NFKC').replace(/\s+/g, ''));
            if (!el.matches('span.syIcon.sy-print') && !labels.some((s) => /^(打印|打印表单)$/.test(s))) continue;
            if (el.matches('span.syIcon.sy-print') && labels.some(s => s && !/^(打印|打印表单)$/.test(s))) continue;
            const wrapper = el.parentElement?.closest<HTMLElement>('[onclick]');
            if (/提交|发送|加签|同意|保存|删除|作废|退回|驳回/.test(
              [...labels, wrapper?.innerText, wrapper?.title, wrapper?.getAttribute('aria-label')].join(' ').replace(/\s+/g, '')
            )) continue;
            el.click();
            return true;
          }
        }
        return false;
      }).catch(() => false);
      if (clicked) return true;
    }
    return false;
  }

  /**
   * 跨 Frame 点击文本匹配的按钮/链接/菜单项（兼容 span / div / li 菜单与图标按钮）：
   * - 严禁误点表格表头（thead / th / 排序列标题，如「提交时间」误命中「提交」）；
   * - 对短动词（≤2字，如「提交 / 保存 / 打印 / 发送」），模糊匹配仅允许真正的可交互按钮，并剔除「提交时间 / 保存条件 / 打印记录」等非动作名词。
   */
  async clickByTexts(
    page: Page,
    texts: string[],
    options?: { exactOnly?: boolean; interactiveOnly?: boolean; readOnly?: boolean }
  ): Promise<boolean> {
    for (const frame of this.getActiveFrames(page)) {
      const clicked = await frame
        .evaluate(
          ({ candidates, exactOnly, interactiveOnly, readOnly, root }) => {
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const isInTableHeader = (el: HTMLElement) =>
              Boolean(el.closest('thead, th, .el-table__header, .el-table__header-wrapper, .ant-table-thead, .table-header'));
            const isStrongInteractive = (el: HTMLElement): boolean => {
              if (/^(BUTTON|A|INPUT)$/.test(el.tagName)) return true;
              if (el.getAttribute('role') === 'button' || el.hasAttribute('onclick')) return true;
              const cls = typeof el.className === 'string' ? el.className : '';
              if (/(?:^|\s|[-_])(btn|button|el-button|ant-btn|menuitem|tab)(?:$|\s|[-_])/i.test(cls)) return true;
              if (el.closest('button, a, [role="button"], .el-button, .ant-btn')) return true;
              return false;
            };
            const nonActionNounSuffix = /(时间|日期|状态|数量|记录|列表|历史|条件|总额|金额|编码|编号|名称|人|部门)$/;

            const safeNavigation = (el: HTMLElement) => {
              const control = el.closest<HTMLElement>('button, input, a, [role="button"]') || el;
              if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) &&
                  control.type === 'submit' && control.form) return false;
              const label = (control.innerText || (control as HTMLInputElement).value || '').replace(/\s+/g, '');
              return candidates.some((t) => label === t.replace(/\s+/g, ''));
            };
            const els = Array.from(
              (root ?? document).querySelectorAll<HTMLElement>(
                'button, input[type="button"], input[type="submit"], a, [role="button"], .el-button, .ant-btn, span, li, div[onclick]'
              )
            ).filter(
              (el) =>
                isVis(el) &&
                !(el as HTMLButtonElement).disabled &&
                !isInTableHeader(el) &&
                (!readOnly || safeNavigation(el)) &&
                (!interactiveOnly || isStrongInteractive(el))
            );

            for (const txt of candidates) {
              const clean = txt.replace(/\s+/g, '');
              if (!clean) continue;
              const exact = els.filter(
                (el) => (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '') === clean
              );
              if (exact.length > 0) {
                exact.sort((a, b) => {
                  const ai = isStrongInteractive(a) ? 0 : 1;
                  const bi = isStrongInteractive(b) ? 0 : 1;
                  if (ai !== bi) return ai - bi;
                  return a.children.length - b.children.length;
                });
                exact[0].click();
                return true;
              }
              if (exactOnly) continue;
              const fuzzy = els.filter((el) => {
                const t = (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '');
                if (!t.includes(clean) || t.length > clean.length + 12) return false;
                if (clean.length <= 2) {
                  if (!isStrongInteractive(el)) return false;
                  if (nonActionNounSuffix.test(t)) return false;
                }
                return true;
              });
              if (fuzzy.length > 0) {
                fuzzy.sort((a, b) => {
                  const ai = isStrongInteractive(a) ? 0 : 1;
                  const bi = isStrongInteractive(b) ? 0 : 1;
                  if (ai !== bi) return ai - bi;
                  return a.children.length - b.children.length;
                });
                fuzzy[0].click();
                return true;
              }
            }
            return false;
          },
          {
            root: this.scope?.root,
            candidates: texts,
            exactOnly: Boolean(options?.exactOnly),
            interactiveOnly: Boolean(options?.interactiveOnly),
            readOnly: Boolean(options?.readOnly),
          }
        )
        .catch(() => false);
      if (clicked) return true;
    }
    return false;
  }

  /**
   * 致远 OA 两级「选择节点执行人」分支与多人并列选人自动勾选推送器：
   * - Level 1（分支和人员选项）：自动识别当前弹窗对应节点（部门副职 / 部门正职 / 会签岗 / 分管校领导 / 院长 / 书记 / 空节点），
   *   精准勾选目标分支复选框/单选框（支持分管校领导、会签岗等多人并列），取消无关分支/空节点；
   * - Level 2（点击「<点击此处选择人员>」弹出的 备选项 / 已选项 双栏穿梭框）：
   *   支持跨 iframe，逐个搜索/定位所有配置的领导姓名，点击「→」右移箭头（或双击）移入「已选项」，验证全部加入后点 Level 2「确定」；
   * - 最后点 Level 1「确定」完成推送，并支持连续弹出多轮分支弹窗的自动续选。
   */
  async handleSeeyonBranchOrPersonDialog(
    page: Page,
    oaFlow?: OaApprovalFlowConfig,
    fallbackPreferredNames: string[] = [],
    fallbackAllowEmpty = false
  ): Promise<{
    dialogFound: boolean;
    resolved: boolean;
    dialogText?: string;
    detail?: string;
    handledNodes?: Array<{ nodeLabel: string; pickedEmpty: boolean; pickedNames: string[] }>;
    summaryLabel?: string;
  }> {
    const flow = oaFlow ? normalizeOaFlow(oaFlow) : undefined;

    const resolvePlanFromDialogText = (
      txt: string
    ): {
      nodeLabel: string;
      branchKeywords: string[];
      personNames: string[];
      pickEmpty: boolean;
      multiBranch: boolean;
      missingHint?: string;
    } => {
      if (flow) {
        if (/部门主管\s*[（(]?副职[）)]?|发起者部门主管.*副职/.test(txt)) {
          const names = flow.deputyLeaderNames || [];
          if (flow.skipDeputyLeader) {
            return { nodeLabel: '部门主管（副职）', branchKeywords: ['空节点'], personNames: [], pickEmpty: true, multiBranch: false };
          }
          if (names.length > 0) {
            return {
              nodeLabel: '部门主管（副职）',
              branchKeywords: ['部门主管(副职)', '部门主管（副职）', '副职'],
              personNames: names,
              pickEmpty: false,
              multiBranch: false,
            };
          }
          return {
            nodeLabel: '部门主管（副职）',
            branchKeywords: ['副职'],
            personNames: [],
            pickEmpty: false,
            multiBranch: false,
            missingHint: '未预设「部门主管（副职）」姓名',
          };
        }

        if (/部门主管\s*[（(]?正职[）)]?|发起者部门主管.*正职/.test(txt)) {
          const names = flow.deptHeadNames || [];
          if (names.length > 0) {
            return {
              nodeLabel: '部门主管（正职）',
              branchKeywords: ['部门主管(正职)', '部门主管（正职）', '正职'],
              personNames: names,
              pickEmpty: false,
              multiBranch: false,
            };
          }
          return {
            nodeLabel: '部门主管（正职）',
            branchKeywords: ['正职'],
            personNames: [],
            pickEmpty: false,
            multiBranch: false,
            missingHint: '未预设「部门主管（正职）」姓名',
          };
        }

        if (/会签岗|会签/.test(txt)) {
          const names = flow.countersignNames || [];
          if (flow.skipCountersign || names.length === 0) {
            return { nodeLabel: '会签岗', branchKeywords: ['空节点'], personNames: [], pickEmpty: true, multiBranch: false };
          }
          return {
            nodeLabel: '会签岗',
            branchKeywords: ['会签岗', '会签'],
            personNames: names,
            pickEmpty: false,
            multiBranch: false,
          };
        }

        if (SCHOOL_VICE_PRESIDENTS.some((vp) => txt.includes(vp))) {
          const vps = flow.vicePresidentNames || [];
          if (vps.length === 0) {
            return { nodeLabel: '分管校领导', branchKeywords: ['空节点'], personNames: [], pickEmpty: true, multiBranch: false };
          }
          return {
            nodeLabel: '分管校领导',
            branchKeywords: vps,
            personNames: vps,
            pickEmpty: false,
            multiBranch: true,
          };
        }

        if (/党委副书记|院长/.test(txt)) {
          if (!flow.needPresidentApproval) {
            return { nodeLabel: '党委副书记/院长', branchKeywords: ['空节点'], personNames: [], pickEmpty: true, multiBranch: false };
          }
          return {
            nodeLabel: '党委副书记/院长',
            branchKeywords: ['党委副书记', '院长'],
            personNames: flow.presidentNames || [],
            pickEmpty: false,
            multiBranch: false,
          };
        }

        if (/党委书记/.test(txt)) {
          if (!flow.needSecretaryApproval) {
            return { nodeLabel: '党委书记', branchKeywords: ['空节点'], personNames: [], pickEmpty: true, multiBranch: false };
          }
          return {
            nodeLabel: '党委书记',
            branchKeywords: ['党委书记'],
            personNames: flow.secretaryNames || [],
            pickEmpty: false,
            multiBranch: false,
          };
        }
      }

      const fallbackNames = fallbackPreferredNames.filter(Boolean);
      return {
        nodeLabel: fallbackNames.length === 0 && fallbackAllowEmpty ? '后续空节点' : '下一审批节点',
        branchKeywords: fallbackNames.length > 0 ? fallbackNames : fallbackAllowEmpty ? ['空节点'] : [],
        personNames: fallbackNames,
        pickEmpty: fallbackNames.length === 0 && fallbackAllowEmpty,
        multiBranch: fallbackNames.length > 1,
      };
    };

    /**
     * 驱动致远 OA Level 2 双栏选人弹窗（人员搜索框 + 备选项 + → 右移箭头 + 已选项），支持一次多选并列多人！
     */
    const driveLevel2DualListPicker = async (
      hostPage: Page,
      targetNames: string[]
    ): Promise<{ found: boolean; pickedNames: string[]; missingNames: string[]; confirmClosed?: boolean }> => {
      const candidatePages = [
        ...hostPage.context().pages().filter((p) => !p.isClosed() && p !== hostPage),
        hostPage,
      ];

      let pickerPage: Page | null = null;
      let pickerFrame: Frame | null = null;

      for (const p of candidatePages) {
        for (const frame of this.getActiveFrames(p)) {
          if (await this.isFrameVisuallyHidden(frame)) continue;
          const isDualList = await frame
            .evaluate(() => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };
              const hdrs = Array.from(document.querySelectorAll<HTMLElement>('div, span, p, label, h4, h5, th')).filter(
                (el) => isVis(el) && ((el.innerText || '').trim() === '备选项' || (el.innerText || '').trim() === '已选项')
              );
              return hdrs.length >= 2;
            })
            .catch(() => false);
          if (isDualList) {
            pickerPage = p;
            pickerFrame = frame;
            break;
          }
        }
        if (pickerFrame) break;
      }

      if (!pickerPage || !pickerFrame) {
        return { found: false, pickedNames: [], missingNames: targetNames };
      }

      const pickedNames: string[] = [];
      const missingNames: string[] = [];

      for (const personName of targetNames) {
        const cleanName = personName.trim();
        if (!cleanName) continue;

        const attemptPick = async (): Promise<'picked' | 'not_found'> => {
          return pickerFrame!
            .evaluate((name: string) => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };

              // 1. 定位「备选项」与「已选项」容器（支持原生 <select multiple> 与自定义 div/ul/table 双栏列表）
              const allSelects = Array.from(document.querySelectorAll<HTMLSelectElement>('select')).filter(isVis);
              const sortedSelects = [...allSelects].sort(
                (a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left
              );

              const findRightArrowButton = (leftBox: DOMRect, rightBox?: DOMRect): HTMLElement | null => {
                const midXMin = leftBox.right - 20;
                const midXMax = rightBox ? rightBox.left + 20 : leftBox.right + 140;
                const btns = Array.from(
                  document.querySelectorAll<HTMLElement>(
                    'button, input[type="button"], a, span, div, i, img'
                  )
                )
                  .filter((el) => {
                    if (!isVis(el)) return false;
                    // 跳过包裹了真实按钮/链接的外层容器 div/span，确保点击的是最内层可交互按钮！
                    if (!/^(BUTTON|INPUT|A)$/.test(el.tagName) && el.querySelector('button, input[type="button"], a')) {
                      return false;
                    }
                    const r = el.getBoundingClientRect();
                    if (r.width > 90 || r.height > 90) return false;
                    const cx = r.left + r.width / 2;
                    return cx >= midXMin && cx <= midXMax && r.top >= leftBox.top - 60 && r.bottom <= leftBox.bottom + 60;
                  })
                  .sort((a, b) => {
                    const aInteractive = /^(BUTTON|INPUT|A)$/.test(a.tagName) ? 0 : 1;
                    const bInteractive = /^(BUTTON|INPUT|A)$/.test(b.tagName) ? 0 : 1;
                    if (aInteractive !== bInteractive) return aInteractive - bInteractive;
                    return a.children.length - b.children.length;
                  });

                // 优先文本/属性明确指向右移/添加的最内层按钮
                const explicitRight = btns.find((el) => {
                  const meta = `${el.innerText} ${el.title} ${el.getAttribute('aria-label') || ''} ${el.className} ${el.id}`;
                  return /→|->|>|right|add|moveRight|toRight|右移|添加/i.test(meta) && !/left|remove|←|左移/i.test(meta);
                });
                if (explicitRight) return explicitRight;

                // 几何兜底：在「备选项」和「已选项」中间区域垂直排列的两个圆形箭头按钮中，靠上的那个就是「→」右移按钮！
                const centered = btns
                  .filter((el) => el.children.length <= 2)
                  .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
                return centered[0] || null;
              };

              // 形态 A：双 <select> 穿梭框（致远 A8 经典表单最常见形态）
              if (sortedSelects.length >= 2) {
                const leftSel = sortedSelects[0];
                const rightSel = sortedSelects[sortedSelects.length - 1];
                // 已在「已选项」中则直接视为成功
                if (Array.from(rightSel.options).some((o) => (o.text || '').includes(name))) {
                  return 'picked';
                }
                const targetOpt = Array.from(leftSel.options).find((o) => (o.text || '').includes(name));
                if (!targetOpt) return 'not_found';

                Array.from(leftSel.options).forEach((o) => {
                  o.selected = o === targetOpt;
                });
                leftSel.dispatchEvent(new Event('change', { bubbles: true }));
                targetOpt.click();

                const arrowBtn = findRightArrowButton(
                  leftSel.getBoundingClientRect(),
                  rightSel.getBoundingClientRect()
                );
                if (arrowBtn) arrowBtn.click();

                if (!Array.from(rightSel.options).some((o) => (o.text || '').includes(name))) {
                  targetOpt.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
                  leftSel.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
                }
                return Array.from(rightSel.options).some((o) => (o.text || '').includes(name)) ? 'picked' : 'not_found';
              }

              // 形态 B：自定义 <ul>/<div>/<table> 双栏列表（如截图中 备选项 / 已选项）
              const findPaneByHeader = (headerText: string): HTMLElement | null => {
                const headers = Array.from(document.querySelectorAll<HTMLElement>('div, span, p, label, h4, h5, th')).filter(
                  (el) => isVis(el) && (el.innerText || '').trim() === headerText
                );
                for (const h of headers) {
                  const hRect = h.getBoundingClientRect();
                  const sibling = h.nextElementSibling as HTMLElement | null;
                  if (sibling && isVis(sibling) && sibling.getBoundingClientRect().height >= 60) {
                    return sibling;
                  }
                  const parent = h.parentElement;
                  if (parent) {
                    const box = Array.from(parent.querySelectorAll<HTMLElement>('ul, div, select, table')).find((el) => {
                      if (!isVis(el) || el === h) return false;
                      const r = el.getBoundingClientRect();
                      return r.top >= hRect.top && r.height >= 60 && r.width >= 100;
                    });
                    if (box) return box;
                  }
                }
                return null;
              };

              const leftPane = findPaneByHeader('备选项');
              const rightPane = findPaneByHeader('已选项');
              if (rightPane && (rightPane.innerText || '').includes(name)) {
                return 'picked';
              }
              const searchRoot: HTMLElement | Document = leftPane || document;
              const items = Array.from(searchRoot.querySelectorAll<HTMLElement>('li, option, tr, div, span, p')).filter(
                (el) => {
                  if (!isVis(el)) return false;
                  if (rightPane && rightPane.contains(el)) return false;
                  const t = (el.innerText || '').trim();
                  return t.includes(name) && t.length <= 80 && t !== '备选项' && t !== '已选项';
                }
              );
              items.sort((a, b) => a.children.length - b.children.length);
              const item = items[0];
              if (!item) return 'not_found';

              item.scrollIntoView({ block: 'center' });
              item.click();

              const leftRect = (leftPane || item.parentElement || item).getBoundingClientRect();
              const rightRect = rightPane?.getBoundingClientRect();
              const arrowBtn = findRightArrowButton(leftRect, rightRect);
              if (arrowBtn) arrowBtn.click();

              if (rightPane && !(rightPane.innerText || '').includes(name)) {
                item.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
              }
              return 'picked';
            }, cleanName)
            .catch(() => 'not_found' as const);
        };

        let pickStatus = await attemptPick();

        // 若默认备选项列表中没有直接显示，自动输入到「人员:」搜索框中检索后再点选！
        if (pickStatus === 'not_found') {
          const searched = await pickerFrame
            .evaluate((name: string) => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };
              const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="text"], input:not([type])')).filter(
                (el) => isVis(el) && !el.readOnly && !el.disabled
              );
              const searchBox =
                inputs.find((el) => /人员|姓名|搜索|查找|keyword|search/i.test(`${el.placeholder} ${el.name} ${el.id} ${el.parentElement?.textContent || ''}`)) ||
                inputs[0];
              if (!searchBox) return false;
              searchBox.focus();
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
              if (setter) setter.call(searchBox, name);
              else searchBox.value = name;
              searchBox.dispatchEvent(new Event('input', { bubbles: true }));
              searchBox.dispatchEvent(new Event('change', { bubbles: true }));
              searchBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
              searchBox.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));

              // 点击搜索框右侧的放大镜图标按钮
              const sr = searchBox.getBoundingClientRect();
              const icon = Array.from(
                document.querySelectorAll<HTMLElement>('button, a, span, i, img, svg')
              ).find((el) => {
                if (!isVis(el) || el === searchBox) return false;
                const r = el.getBoundingClientRect();
                return r.left >= sr.right - 8 && r.left <= sr.right + 48 && Math.abs(r.top - sr.top) < 25;
              });
              if (icon) icon.click();
              return true;
            }, cleanName)
            .catch(() => false);

          if (searched) {
            await new Promise((r) => setTimeout(r, 450));
            if (pickerPage.isClosed()) break;
            pickStatus = await attemptPick();
            // 清空搜索框以便继续搜索下一位并列领导
            await pickerFrame
              .evaluate(() => {
                const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="text"], input:not([type])'));
                const box = inputs.find((el) => el.value);
                if (box) {
                  box.value = '';
                  box.dispatchEvent(new Event('input', { bubbles: true }));
                  box.dispatchEvent(new Event('change', { bubbles: true }));
                }
              })
              .catch(() => {});
          }
        }

        if (pickStatus === 'picked') {
          pickedNames.push(cleanName);
          await new Promise((r) => setTimeout(r, 220));
        } else {
          missingNames.push(cleanName);
        }
      }

      let confirmClosed = false;
      if (pickedNames.length > 0 && missingNames.length === 0) {
        if (pickerPage.isClosed()) {
          confirmClosed = true;
        } else {
          const clicked = await this.clickTopmostModalConfirm(pickerPage, pickerFrame).catch(() => false);
          if (clicked) {
            for (let w = 0; w < 10; w++) {
              await new Promise((r) => setTimeout(r, 250));
              if (pickerPage.isClosed() || pickerFrame.isDetached()) {
                confirmClosed = true;
                break;
              }
              const frameHidden = await this.isFrameVisuallyHidden(pickerFrame);
              if (frameHidden) {
                confirmClosed = true;
                break;
              }
              const stillOpen = await pickerFrame
                .evaluate(() => {
                  const isVis = (el: HTMLElement) => {
                    const r = el.getBoundingClientRect();
                    const st = getComputedStyle(el);
                    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
                  };
                  const hdrs = Array.from(document.querySelectorAll<HTMLElement>('div, span, p, label, h4, h5, th')).filter(
                    (el) => isVis(el) && ((el.innerText || '').trim() === '备选项' || (el.innerText || '').trim() === '已选项')
                  );
                  return hdrs.length >= 2;
                })
                .catch(() => false);
              if (!stillOpen) {
                confirmClosed = true;
                break;
              }
            }
          }
        }
      }

      return { found: true, pickedNames, missingNames, confirmClosed };
    };

    const detectSystemAlertText = async (targetPage: Page): Promise<string> => {
      if (targetPage.isClosed()) return '';
      for (const frame of this.getActiveFrames(targetPage)) {
        const alertMsg = await frame
          .evaluate(() => {
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const nodes = Array.from(
              document.querySelectorAll<HTMLElement>(
                '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog, .dialog_main, .c-dialog, .v5-dialog, div'
              )
            ).filter((el) => {
              if (!isVis(el)) return false;
              const r = el.getBoundingClientRect();
              if (r.width < 180 || r.width > 650 || r.height < 80 || r.height > 420) return false;
              const t = (el.innerText || '').trim();
              return t.includes('系统提示') && /为空|请选择|不能为空|失败|错误/.test(t) && t.length <= 200;
            });
            nodes.sort((a, b) => a.innerText.length - b.innerText.length);
            return nodes[0] ? (nodes[0].innerText || '').replace(/\s+/g, ' ').trim() : '';
          })
          .catch(() => '');
        if (alertMsg) return alertMsg;
      }
      return '';
    };

    const modalPattern =
      /选择节点执行人|分支和人员选项|手动选择分支|选择分支|分支选择|选择人员|审批人员|选择节点|空节点|下一节点|部门主管|会签岗|流程分支/;

    let anyDialogFound = false;
    let lastDialogText = '';
    const handledNodes: Array<{ nodeLabel: string; pickedEmpty: boolean; pickedNames: string[] }> = [];

    const buildSummaryLabel = (): string | undefined => {
      if (handledNodes.length === 0) return undefined;
      const last = handledNodes[handledNodes.length - 1];
      if (last.pickedEmpty) {
        const emptyLabels = handledNodes.filter((n) => n.pickedEmpty).map((n) => n.nodeLabel);
        return `跳过空节点（${Array.from(new Set(emptyLabels)).join(' / ')}）`;
      }
      return last.pickedNames.length > 0 ? last.pickedNames.join('、') : last.nodeLabel;
    };

    // 最多连续处理 6 轮弹出弹窗（兼容连续跳过多个空节点或连续询问副职/正职/会签/分管校领导等多级分支）
    for (let round = 0; round < 6; round++) {
      if (page.isClosed()) {
        return {
          dialogFound: anyDialogFound,
          resolved: true,
          dialogText: lastDialogText,
          handledNodes,
          summaryLabel: buildSummaryLabel(),
        };
      }

      const candidatePages = [
        ...page.context().pages().filter((p) => !p.isClosed() && p !== page),
        page,
      ];

      // 严防在已弹出「系统提示（如会签岗执行人为空，请选择！）」时反复点击底层确定叠加多层黑屏遮罩！
      for (const p of candidatePages) {
        const alertMsg = await detectSystemAlertText(p);
        if (alertMsg) {
          return {
            dialogFound: true,
            resolved: false,
            dialogText: alertMsg,
            handledNodes,
            summaryLabel: buildSummaryLabel(),
            detail: `致远 OA 弹出「${alertMsg}」，已停止自动点击，避免重复弹框，请在浏览器弹窗中核对并点确定`,
          };
        }
      }

      let hostPage: Page | null = null;
      let combinedModalText = '';

      for (const p of candidatePages) {
        if (p.isClosed()) continue;
        let pageModalText = '';
        for (const frame of this.getActiveFrames(p)) {
          const txt = await frame
            .evaluate(() => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };
              const modalSelectors =
                '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog, .dialog_main, .c-dialog';
              const visModals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(isVis);
              if (visModals.length > 0) {
                return visModals.map((m) => m.innerText || '').join('\n');
              }
              return (document.body?.innerText || '').slice(0, 2200);
            })
            .catch(() => '');
          if (modalPattern.test(txt)) {
            pageModalText += '\n' + txt;
          }
        }
        if (pageModalText.trim()) {
          hostPage = p;
          combinedModalText = pageModalText.trim();
          break;
        }
      }

      if (!hostPage) {
        // 没有更多分支弹窗了
        return {
          dialogFound: anyDialogFound,
          resolved: anyDialogFound,
          dialogText: lastDialogText,
          handledNodes,
          summaryLabel: buildSummaryLabel(),
        };
      }

      anyDialogFound = true;
      lastDialogText = combinedModalText.slice(0, 300);
      await hostPage.bringToFront().catch(() => {});

      const plan = resolvePlanFromDialogText(combinedModalText);
      if (plan.missingHint || (plan.branchKeywords.length === 0 && !plan.pickEmpty)) {
        return {
          dialogFound: true,
          resolved: false,
          dialogText: lastDialogText,
          handledNodes,
          summaryLabel: buildSummaryLabel(),
          detail: plan.missingHint || '当前审批节点尚未预设目标人员',
        };
      }

      // Level 1：跨 frame 勾选目标分支复选框/单选框，并判断是否需要点击「<点击此处选择人员>」
      let matchedBranchCount = 0;
      let clickedPersonTrigger = false;

      for (const frame of this.getActiveFrames(hostPage)) {
        const step1 = await frame
          .evaluate(
            ({ keywords, pickEmpty, multiBranch }) => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };
              const modalSelectors =
                '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog, .dialog_main, .c-dialog';
              const visModals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(isVis);
              const root: HTMLElement | Document =
                visModals.find((m) => /分支|执行人|空节点|审批|部门主管|会签/.test(m.innerText || '')) || document;

              // 找出所有分支选择项（checkbox 或 radio 所在行）
              const checkInputs = Array.from(
                root.querySelectorAll<HTMLInputElement>('input[type="checkbox"], input[type="radio"]')
              ).filter((el) => isVis(el) && !el.disabled);

              if (checkInputs.length === 0) {
                return { matched: 0, clickedTrigger: false };
              }

              const findRowForInput = (inp: HTMLInputElement): HTMLElement => {
                const countInputs = (el: HTMLElement) =>
                  el.querySelectorAll('input[type="checkbox"], input[type="radio"]').length;
                let cur: HTMLElement = inp;
                let best: HTMLElement = inp.parentElement || inp;
                for (let depth = 0; depth < 5; depth++) {
                  const p = cur.parentElement;
                  if (!p || p === document.body || p === root) break;
                  if (countInputs(p) === 1) {
                    best = p;
                    cur = p;
                  } else {
                    break;
                  }
                }
                return best;
              };

              const rowMeta = checkInputs.map((inp) => {
                const row = findRowForInput(inp);
                const labelTxt = (row.innerText || inp.value || '').replace(/\s+/g, '');
                const isSelectAll = /^全选/.test(labelTxt) && labelTxt.length <= 6;
                return { inp, row, labelTxt, isSelectAll };
              });

              const branchRows = rowMeta.filter((r) => !r.isSelectAll);
              const matchedRows: typeof branchRows = [];

              for (const r of branchRows) {
                const isTarget = pickEmpty
                  ? r.labelTxt.includes('空节点')
                  : keywords.some((kw) => kw && r.labelTxt.includes(kw.replace(/\s+/g, '')));
                if (isTarget) {
                  matchedRows.push(r);
                }
              }

              if (matchedRows.length === 0) {
                return { matched: 0, clickedTrigger: false };
              }

              // 若为非并列单分支且匹配到多个，仅保留第一个精确匹配；若为并列多分支（如多位分管校领导）则全部勾选！
              const finalTargets = multiBranch ? matchedRows : [matchedRows[0]];

              // 先取消无关分支勾选（含「空节点」或误勾的其他分支），再勾选目标分支
              for (const r of branchRows) {
                const shouldCheck = finalTargets.includes(r);
                if (r.inp.type === 'checkbox') {
                  if (r.inp.checked !== shouldCheck) {
                    r.inp.click();
                  }
                } else if (r.inp.type === 'radio' && shouldCheck && !r.inp.checked) {
                  r.inp.click();
                }
              }

              // 检查已勾选的分支行是否带有「<点击此处选择人员>」输入框/按钮
              let triggered = false;
              if (!pickEmpty) {
                for (const t of finalTargets) {
                  const triggerEl = Array.from(
                    t.row.querySelectorAll<HTMLElement>('input[type="text"], input:not([type]), button, a, span, div')
                  ).find((el) => {
                    if (!isVis(el)) return false;
                    const v = ((el as HTMLInputElement).value || el.getAttribute('placeholder') || el.innerText || '').trim();
                    return /点击此处选择人员|请选择人员|选择执行人/.test(v);
                  });
                  if (triggerEl) {
                    triggerEl.click();
                    triggered = true;
                    break;
                  }
                }
              }

              return { matched: finalTargets.length, clickedTrigger: triggered };
            },
            {
              keywords: plan.branchKeywords,
              pickEmpty: plan.pickEmpty,
              multiBranch: plan.multiBranch,
            }
          )
          .catch(() => ({ matched: 0, clickedTrigger: false }));

        if (step1.matched > 0) {
          matchedBranchCount = step1.matched;
          clickedPersonTrigger = step1.clickedTrigger;
          break;
        }
      }

      if (matchedBranchCount === 0) {
        return {
          dialogFound: true,
          resolved: false,
          dialogText: lastDialogText,
          handledNodes,
          summaryLabel: buildSummaryLabel(),
          detail: `在「选择节点执行人」弹窗中未找到匹配分支（期望：${plan.branchKeywords.join('、') || '空节点'}）`,
        };
      }

      let pickedInRound: string[] = plan.pickEmpty ? [] : [...plan.personNames];

      // 若点击了「<点击此处选择人员>」，进入 Level 2 选人窗（支持双栏穿梭框及新版组织树选人窗，带 WebVPN 加载等待！）
      if (clickedPersonTrigger) {
        if (plan.personNames.length === 0) {
          return {
            dialogFound: true,
            resolved: false,
            dialogText: lastDialogText,
            handledNodes,
            summaryLabel: buildSummaryLabel(),
            detail: '该节点需要点击选择具体审批人，但未预设审批人姓名',
          };
        }
        let l2: { found: boolean; pickedNames: string[]; missingNames: string[]; confirmClosed?: boolean } = {
          found: false,
          pickedNames: [],
          missingNames: plan.personNames,
        };
        for (let waitIdx = 0; waitIdx < 8; waitIdx++) {
          await new Promise((r) => setTimeout(r, 450));
          if (hostPage.isClosed()) {
            handledNodes.push({ nodeLabel: plan.nodeLabel, pickedEmpty: plan.pickEmpty, pickedNames: pickedInRound });
            return {
              dialogFound: true,
              resolved: true,
              dialogText: lastDialogText,
              handledNodes,
              summaryLabel: buildSummaryLabel(),
            };
          }
          l2 = await driveLevel2DualListPicker(hostPage, plan.personNames);
          if (l2.found) break;
          l2 = await this.driveSeeyonOrgTreePersonPicker(hostPage, plan.personNames);
          if (l2.found) break;
        }
        if (!l2.found) {
          return {
            dialogFound: true,
            resolved: false,
            dialogText: lastDialogText,
            handledNodes,
            summaryLabel: buildSummaryLabel(),
            detail: '已点击「选择人员」但未检测到「备选项/已选项」或「组织架构选人」窗口',
          };
        }
        if (l2.missingNames.length > 0) {
          return {
            dialogFound: true,
            resolved: false,
            dialogText: lastDialogText,
            handledNodes,
            summaryLabel: buildSummaryLabel(),
            detail: `在致远 OA 选人列表中未找到：${l2.missingNames.join('、')}（已选入：${l2.pickedNames.join('、') || '无'}），请在弹窗中核对姓名并手动勾选确定`,
          };
        }
        if (l2.confirmClosed === false) {
          return {
            dialogFound: true,
            resolved: false,
            dialogText: lastDialogText,
            handledNodes,
            summaryLabel: buildSummaryLabel(),
            detail: `已选入 ${l2.pickedNames.join('、')}，但选人弹窗未能自动点击顶层「确定」关闭，请手动点击该选人窗右下角「确定」后继续`,
          };
        }
        pickedInRound = l2.pickedNames;
        // 等待 Level 1 已选分支行的「<点击此处选择人员>」回填为实际人员（适配 WebVPN 异步回调）
        for (let bIdx = 0; bIdx < 6; bIdx++) {
          await new Promise((r) => setTimeout(r, 300));
          if (hostPage.isClosed()) break;
          let stillPlaceholder = false;
          for (const frame of this.getActiveFrames(hostPage)) {
            const hasEmptyChecked = await frame
              .evaluate((picked: string[]) => {
                const isVis = (el: HTMLElement) => {
                  const r = el.getBoundingClientRect();
                  const st = getComputedStyle(el);
                  return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
                };
                const checked = Array.from(
                  document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked, input[type="radio"]:checked')
                ).filter((el) => isVis(el) && !el.disabled);
                for (const inp of checked) {
                  let row: HTMLElement = inp.parentElement || inp;
                  for (let d = 0; d < 4 && row.parentElement && row.parentElement !== document.body; d++) {
                    if (row.parentElement.querySelectorAll('input[type="checkbox"], input[type="radio"]').length <= 1) {
                      row = row.parentElement;
                    } else {
                      break;
                    }
                  }
                  const rowInputsVal = Array.from(row.querySelectorAll<HTMLInputElement>('input[type="text"], input:not([type])'))
                    .map((i) => i.value || '')
                    .join(' ');
                  const combinedRowText = `${row.innerText || ''} ${rowInputsVal}`;
                  if (picked.some((n) => n && combinedRowText.includes(n))) {
                    continue;
                  }
                  const hasPlaceholder = Array.from(
                    row.querySelectorAll<HTMLElement>('input[type="text"], input:not([type]), button, a, span, div')
                  ).some((el) => {
                    if (!isVis(el)) return false;
                    const v = ((el as HTMLInputElement).value || el.getAttribute('placeholder') || el.innerText || '').trim();
                    return /点击此处选择人员|请选择人员|选择执行人/.test(v);
                  });
                  if (hasPlaceholder) return true;
                }
                return false;
              }, l2.pickedNames)
              .catch(() => false);
            if (hasEmptyChecked) {
              stillPlaceholder = true;
              break;
            }
          }
          if (!stillPlaceholder) break;
        }
      }

      // 再次确认没有弹出「系统提示」错误后再点击 Level 1 顶层「确定」
      if (!hostPage.isClosed()) {
        const preAlert = await detectSystemAlertText(hostPage);
        if (preAlert) {
          return {
            dialogFound: true,
            resolved: false,
            dialogText: preAlert,
            handledNodes,
            summaryLabel: buildSummaryLabel(),
            detail: `致远 OA 提示「${preAlert}」，已停止自动点击，请在浏览器窗口核对`,
          };
        }
        await this.clickTopmostModalConfirm(hostPage).catch(() => false);
      }
      handledNodes.push({
        nodeLabel: plan.nodeLabel,
        pickedEmpty: plan.pickEmpty,
        pickedNames: pickedInRound,
      });
      await new Promise((r) => setTimeout(r, 800));
      if (page.isClosed() || hostPage.isClosed()) {
        return {
          dialogFound: true,
          resolved: true,
          dialogText: lastDialogText,
          handledNodes,
          summaryLabel: buildSummaryLabel(),
        };
      }
      const postAlert = await detectSystemAlertText(hostPage);
      if (postAlert) {
        return {
          dialogFound: true,
          resolved: false,
          dialogText: postAlert,
          handledNodes,
          summaryLabel: buildSummaryLabel(),
          detail: `点击确定后致远 OA 提示「${postAlert}」，已立即中止循环防止叠层黑屏，请在浏览器弹窗中处理`,
        };
      }
    }

    return {
      dialogFound: anyDialogFound,
      resolved: anyDialogFound,
      dialogText: lastDialogText,
      handledNodes,
      summaryLabel: buildSummaryLabel(),
    };
  }

  /**
   * 检测子 iframe（或其祖先 iframe 容器）是否已被父页面隐藏或移除
   */
  async isFrameVisuallyHidden(frame: Frame): Promise<boolean> {
    if (frame.isDetached()) return true;
    let cur: Frame = frame;
    while (cur.parentFrame()) {
      const fe = await cur.frameElement().catch(() => null);
      if (!fe) return true;
      const hidden = await fe
        .evaluate((el: Element) => {
          const h = el as HTMLElement;
          const r = h.getBoundingClientRect();
          const st = getComputedStyle(h);
          return r.width <= 0 || r.height <= 0 || st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity) <= 0.05;
        })
        .catch(() => true);
      await fe.dispose().catch(() => {});
      if (hidden) return true;
      cur = cur.parentFrame()!;
    }
    return false;
  }

  /**
   * 跨全部 frame 定位视觉最顶层、未被遮罩挡住的「确定 / 确认」按钮并执行真实鼠标点击：
   * 1. 扫描所有 active frame 中可见且可用的「确定 / 确认」按钮（不依赖写死的弹窗 CSS 类名）；
   * 2. 通过本 frame + 逐级父 frame 的 `document.elementFromPoint(cx, cy)` 命中检测，剔除一切被遮罩或上层弹窗盖住的底层按钮；
   * 3. 剔除「系统提示（如执行人为空、失败等）」告警框内的确认按钮，防止误关告警并继续循环；
   * 4. 沿完整祖先链及父 iframe 包装层计算真实 CSS 层叠上下文 `zPath` 与 DOM 顺序，按最顶层优先排序；
   * 5. 仅使用 Playwright 原生 `locator.click()`（绝不降级 `force: true` 或 JS `el.click()` 穿透遮罩点击底层按钮！）。
   */
  private async clickTopmostModalConfirm(targetPage: Page, preferredFrame?: Frame): Promise<boolean> {
    if (targetPage.isClosed()) return false;
    const frames = this.getActiveFrames(targetPage);

    interface ConfirmCandidate {
      frame: Frame;
      id: string;
      fullZPath: number[];
      topDomOrder: number;
      inPreferredFrame: boolean;
      frameDepth: number;
      frameIdx: number;
      docOrder: number;
    }

    const candidates: ConfirmCandidate[] = [];

    for (let fIdx = 0; fIdx < frames.length; fIdx++) {
      const frame = frames[fIdx];
      if (frame.isDetached()) continue;

      let frameDepth = 0;
      let walkParent = frame.parentFrame();
      while (walkParent) {
        frameDepth++;
        walkParent = walkParent.parentFrame();
      }

      const localCands = await frame
        .evaluate((prefix: string) => {
          document.querySelectorAll('[data-oa-cfm-id]').forEach((el) => el.removeAttribute('data-oa-cfm-id'));
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return (
              r.width >= 18 &&
              r.width <= 320 &&
              r.height >= 16 &&
              r.height <= 90 &&
              st.visibility !== 'hidden' &&
              st.display !== 'none' &&
              parseFloat(st.opacity) > 0.05
            );
          };
          const getBtnText = (el: HTMLElement) =>
            (el instanceof HTMLInputElement ? el.value : el.innerText || el.getAttribute('value') || '').replace(/\s+/g, '');

          const rawPool = Array.from(
            document.querySelectorAll<HTMLElement>('button, input[type="button"], input[type="submit"], a, span, div')
          ).filter((el) => {
            if (!isVis(el) || (el as HTMLButtonElement).disabled) return false;
            const txt = getBtnText(el);
            return txt === '确定' || txt === '确认';
          });

          const rawSet = new Set<HTMLElement>(rawPool);
          const isSemantic = (el: HTMLElement) =>
            el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'INPUT';

          // 去重：优先保留语义化按钮（button/a/input）跳过其内层 span，跳过包裹内层按钮的外层 div/span
          const deduped = rawPool.filter((el) => {
            if (!isSemantic(el)) {
              let p = el.parentElement;
              while (p) {
                if (rawSet.has(p) && isSemantic(p)) return false;
                p = p.parentElement;
              }
              const hasInnerMatch = Array.from(el.querySelectorAll<HTMLElement>('*')).some((child) => rawSet.has(child));
              if (hasInnerMatch) return false;
            }
            return true;
          });

          const results: Array<{
            id: string;
            cx: number;
            cy: number;
            zPath: number[];
            domOrder: number;
            docOrder: number;
            isAlertModal: boolean;
          }> = [];

          deduped.forEach((rawEl, idx) => {
            let el = rawEl;
            let r = el.getBoundingClientRect();
            if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
              el.scrollIntoView({ block: 'center', inline: 'center' });
              r = el.getBoundingClientRect();
            }
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) return;

            const hit = document.elementFromPoint(cx, cy) as HTMLElement | null;
            if (!hit) return;
            const txt = getBtnText(el);
            if (hit !== el && !el.contains(hit)) {
              // 兼容内层文字 span 设置了 pointer-events:none 而由紧邻父按钮元素承接点击
              const hr = hit.getBoundingClientRect();
              if (
                hit.contains(el) &&
                getBtnText(hit) === txt &&
                hr.width >= 18 &&
                hr.width <= 320 &&
                hr.height >= 16 &&
                hr.height <= 90
              ) {
                el = hit;
              } else {
                return; // 被同 frame 遮罩或上层弹窗挡住，直接剔除！
              }
            }

            // 沿完整祖先链计算真实 CSS 层叠上下文 zPath 与最外层层叠容器 DOM 顺序
            const zPath: number[] = [];
            let domOrder = 0;
            let isAlertModal = false;
            let cur: HTMLElement | null = el;
            while (cur && cur !== document.documentElement) {
              const cst = getComputedStyle(cur);
              const parentDisplay = cur.parentElement ? getComputedStyle(cur.parentElement).display : '';
              const isFlexOrGridChild = /flex|grid/.test(parentDisplay);
              const zNum = parseInt(cst.zIndex, 10);
              if (!Number.isNaN(zNum) && (cst.position !== 'static' || isFlexOrGridChild)) {
                zPath.unshift(zNum);
                if (cur.parentElement) {
                  domOrder = Array.prototype.indexOf.call(cur.parentElement.children, cur);
                }
              }
              const cr = cur.getBoundingClientRect();
              if (cr.width >= 180 && cr.width <= 680 && cr.height >= 80 && cr.height <= 450) {
                const ct = (cur.innerText || '').trim();
                if (ct.includes('系统提示') && /为空|请选择|不能为空|失败|错误/.test(ct) && ct.length <= 240) {
                  isAlertModal = true;
                }
              }
              cur = cur.parentElement;
            }

            const id = `${prefix}_${idx}`;
            el.setAttribute('data-oa-cfm-id', id);
            results.push({ id, cx, cy, zPath, domOrder, docOrder: idx, isAlertModal });
          });

          return results;
        }, `f${fIdx}`)
        .catch(() => []);

      for (const cand of localCands) {
        if (cand.isAlertModal) continue;

        let curFrame: Frame = frame;
        let ptX = cand.cx;
        let ptY = cand.cy;
        let occludedByParent = false;
        const ancestorZSegments: number[][] = [];
        let topDomOrder = cand.domOrder;
        let topIsAlert = false;

        // 若按钮位于子 iframe 中，逐级向上在每个父 frame 执行坐标映射与 elementFromPoint 遮挡校验！
        while (curFrame.parentFrame()) {
          const parent = curFrame.parentFrame()!;
          const feHandle = await curFrame.frameElement().catch(() => null);
          if (!feHandle) {
            occludedByParent = true;
            break;
          }
          const parentCheck = await feHandle
            .evaluate(
              (iframeEl: Element, pt: { x: number; y: number }) => {
                const el = iframeEl as HTMLElement;
                const st = getComputedStyle(el);
                let rect = el.getBoundingClientRect();
                if (
                  rect.width <= 0 ||
                  rect.height <= 0 ||
                  st.visibility === 'hidden' ||
                  st.display === 'none' ||
                  parseFloat(st.opacity) <= 0.05
                ) {
                  return { ok: false, nextX: 0, nextY: 0, zPath: [] as number[], domOrder: 0, isAlert: false };
                }
                const bl = parseFloat(st.borderLeftWidth) || 0;
                const bt = parseFloat(st.borderTopWidth) || 0;
                const pl = parseFloat(st.paddingLeft) || 0;
                const ptPad = parseFloat(st.paddingTop) || 0;
                let px = rect.left + bl + pl + pt.x;
                let py = rect.top + bt + ptPad + pt.y;
                if (px < 0 || py < 0 || px > window.innerWidth || py > window.innerHeight) {
                  el.scrollIntoView({ block: 'center', inline: 'center' });
                  rect = el.getBoundingClientRect();
                  px = rect.left + bl + pl + pt.x;
                  py = rect.top + bt + ptPad + pt.y;
                }
                if (px < 0 || py < 0 || px > window.innerWidth || py > window.innerHeight) {
                  return { ok: false, nextX: px, nextY: py, zPath: [] as number[], domOrder: 0, isAlert: false };
                }
                const hit = document.elementFromPoint(px, py);
                if (!hit || (hit !== el && !el.contains(hit))) {
                  return { ok: false, nextX: px, nextY: py, zPath: [] as number[], domOrder: 0, isAlert: false };
                }

                const zStack: number[] = [];
                let domOrd = 0;
                let isAlert = false;
                let cur: HTMLElement | null = el;
                while (cur && cur !== document.documentElement) {
                  const cst = getComputedStyle(cur);
                  const parentDisplay = cur.parentElement ? getComputedStyle(cur.parentElement).display : '';
                  const isFlexOrGridChild = /flex|grid/.test(parentDisplay);
                  const zNum = parseInt(cst.zIndex, 10);
                  if (!Number.isNaN(zNum) && (cst.position !== 'static' || isFlexOrGridChild)) {
                    zStack.unshift(zNum);
                    if (cur.parentElement) {
                      domOrd = Array.prototype.indexOf.call(cur.parentElement.children, cur);
                    }
                  }
                  const cr = cur.getBoundingClientRect();
                  if (cr.width >= 180 && cr.width <= 680 && cr.height >= 80 && cr.height <= 450) {
                    const ct = (cur.innerText || '').trim();
                    if (ct.includes('系统提示') && /为空|请选择|不能为空|失败|错误/.test(ct) && ct.length <= 240) {
                      isAlert = true;
                    }
                  }
                  cur = cur.parentElement;
                }
                return { ok: true, nextX: px, nextY: py, zPath: zStack, domOrder: domOrd, isAlert };
              },
              { x: ptX, y: ptY }
            )
            .catch(() => null);
          await feHandle.dispose().catch(() => {});

          if (!parentCheck || !parentCheck.ok) {
            occludedByParent = true;
            break;
          }
          ancestorZSegments.unshift(parentCheck.zPath);
          if (parentCheck.zPath.length > 0) {
            topDomOrder = parentCheck.domOrder;
          }
          if (parentCheck.isAlert) topIsAlert = true;
          ptX = parentCheck.nextX;
          ptY = parentCheck.nextY;
          curFrame = parent;
        }

        if (occludedByParent || topIsAlert) continue;

        const fullZPath = [...ancestorZSegments.flat(), ...cand.zPath];
        candidates.push({
          frame,
          id: cand.id,
          fullZPath,
          topDomOrder,
          inPreferredFrame: Boolean(preferredFrame && frame === preferredFrame),
          frameDepth,
          frameIdx: fIdx,
          docOrder: cand.docOrder,
        });
      }
    }

    if (candidates.length === 0) return false;

    const compareZPaths = (a: number[], b: number[]): number => {
      const len = Math.max(a.length, b.length);
      for (let i = 0; i < len; i++) {
        const av = a[i] ?? 0;
        const bv = b[i] ?? 0;
        if (av !== bv) return av - bv;
      }
      return 0;
    };

    candidates.sort((a, b) => {
      const zDiff = compareZPaths(b.fullZPath, a.fullZPath);
      if (zDiff !== 0) return zDiff;
      if (b.topDomOrder !== a.topDomOrder) return b.topDomOrder - a.topDomOrder;
      if (a.inPreferredFrame !== b.inPreferredFrame) return a.inPreferredFrame ? -1 : 1;
      if (b.frameDepth !== a.frameDepth) return b.frameDepth - a.frameDepth;
      if (b.frameIdx !== a.frameIdx) return b.frameIdx - a.frameIdx;
      return b.docOrder - a.docOrder;
    });

    // 严禁使用 { force: true } 或 JS el.click() 绕过遮罩穿透点击底层模态框！
    for (const cand of candidates) {
      if (targetPage.isClosed() || cand.frame.isDetached()) continue;
      try {
        await cand.frame.locator(`[data-oa-cfm-id="${cand.id}"]`).first().click({ timeout: 2500 });
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  /**
   * 统一处理致远 OA 两种打印设置/工具栏形态（仅作用于当前目标窗口，绝不误扫无关旧窗口）：
   * - 形态 A（现场截图 `printForm.jsp` 工具栏，9项复选框 + 左上角第二次「打印」）：
   *   按可访问名称 / label[for] / 单选包裹 label / 紧邻兄弟文字精确解析每项（兼容共用长父容器 D3），
   *   仅勾选【正文、原协同意见、处理人意见区】，强制取消其余勾选并回读全集；三项不齐或存在歧义立即中止不打印；
   *   等待意见区刷新后再触发第二次「打印」并核验真实输出目标（弹窗 / 打印子框架 / window.print 调用）。
   * - 形态 B（详情页内「打印设置」弹窗：表单 / 正文 / 处理意见 → 确定）：
   *   同样按精确标签解析、清除额外勾选并回读核验三项齐全后，点击顶层「确定」捕获打印预览页。
   */
  async handleSeeyonPrintSettingsDialog(
    page: Page,
    options?: { expectedTitleKeys?: string[]; waitForToolbarMs?: number; verifyNineOnly?: boolean }
  ): Promise<{
    found: boolean;
    mode?: 'toolbar_9' | 'settings_modal';
    confirmed: boolean;
    verifiedExactSet?: boolean;
    printPage?: Page;
    checkedLabels: string[];
    missingLabels?: string[];
    extraLabels?: string[];
    invokedWindowPrint?: boolean;
    reason?: string;
  }> {
    if (page.isClosed()) return { found: false, confirmed: false, checkedLabels: [] };

    const waitMs = options?.waitForToolbarMs ?? 0;
    const deadline = Date.now() + Math.max(0, waitMs);

    type ProbeRes = {
      clicked?: boolean;
      invoked?: boolean;
      found: boolean;
      mode?: 'toolbar_9' | 'settings_modal';
      verifiedExactSet: boolean;
      checkedLabels: string[];
      missingLabels: string[];
      extraLabels: string[];
      ambiguousCount: number;
      reason?: string;
    };

    let dialogFrame: Frame | null = null;
    let probeResult: ProbeRes = {
      found: false,
      verifiedExactSet: false,
      checkedLabels: [],
      missingLabels: [],
      extraLabels: [],
      ambiguousCount: 0,
    };

    const runProbeOnce = async (confirmMode?: ProbeRes['mode']): Promise<{ frame: Frame | null; res: ProbeRes }> => {
      for (const frame of this.getActiveFrames(page)) {
        if (confirmMode && frame !== dialogFrame) continue;
        if (await this.isFrameVisuallyHidden(frame)) continue;
        const hit = await frame
          .evaluate(async ({ confirm, verifyNineOnly }) => {
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const norm = (s: string) => s.normalize('NFKC').replace(/[\s：:、,，()（）]+/g, '').trim();

            // 精确定位单个 checkbox 的自身标签，绝不因共用长父容器（如 D3）丢失选项！
            const resolveCheckboxLabel = (cb: HTMLInputElement): string => {
              const aria = cb.getAttribute('aria-label');
              if (aria && norm(aria)) return norm(aria);
              const labelledBy = cb.getAttribute('aria-labelledby');
              if (labelledBy) {
                const txt = labelledBy
                  .split(/\s+/)
                  .map((id) => document.getElementById(id)?.textContent || '')
                  .join(' ');
                if (norm(txt)) return norm(txt);
              }
              if (cb.id) {
                const explicit = document.querySelector(`label[for="${CSS.escape(cb.id)}"]`);
                if (explicit?.textContent && norm(explicit.textContent)) {
                  return norm(explicit.textContent);
                }
              }
              const closestLbl = cb.closest('label');
              if (closestLbl && closestLbl.querySelectorAll('input[type="checkbox"], input[type="radio"]').length === 1) {
                const t = norm(closestLbl.innerText || closestLbl.textContent || '');
                if (t && t.length <= 24) return t;
              }

              // 沿紧邻后续兄弟节点扫描（直到遇到下一个 input / button / br / hr 为止）
              const readAdjacent = (dir: 'next' | 'prev'): string => {
                let cur: Node | null = dir === 'next' ? cb.nextSibling : cb.previousSibling;
                const chunks: string[] = [];
                let steps = 0;
                while (cur && steps < 6) {
                  steps++;
                  if (cur.nodeType === Node.TEXT_NODE) {
                    const t = (cur.textContent || '').trim();
                    if (t) {
                      chunks.push(t);
                      break;
                    }
                  } else if (cur.nodeType === Node.ELEMENT_NODE) {
                    const el = cur as HTMLElement;
                    if (/^(INPUT|BUTTON|BR|HR|SELECT|TEXTAREA|TABLE|DIV)$/.test(el.tagName)) {
                      if (el.tagName === 'DIV' && !el.querySelector('input, button') && (el.innerText || '').trim().length <= 18) {
                        chunks.push(el.innerText || '');
                      }
                      break;
                    }
                    if (el.querySelector('input, button')) break;
                    const t = (el.innerText || el.textContent || '').trim();
                    if (t) {
                      chunks.push(t);
                      break;
                    }
                  }
                  cur = dir === 'next' ? cur.nextSibling : cur.previousSibling;
                }
                return norm(chunks.join(''));
              };

              const nextTxt = readAdjacent('next');
              if (nextTxt && nextTxt.length <= 20) return nextTxt;
              const prevTxt = readAdjacent('prev');
              if (prevTxt && prevTxt.length <= 20) return prevTxt;

              const titleAttr = norm(cb.getAttribute('title') || '');
              if (titleAttr && titleAttr.length <= 20) return titleAttr;
              const valAttr = norm(cb.value || '');
              if (valAttr && /[\u4e00-\u9fa5]/.test(valAttr) && valAttr.length <= 20) return valAttr;
              return '';
            };

            const modalSelectors =
              '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog, .dialog_main, .c-dialog, .v5-dialog';
            const visModals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(isVis);
            const printModal = visModals.find((m) =>
              /打印设置|打印范围|打印内容|打印选项|原协同意见|处理人意见区|处理意见/.test(m.innerText || '')
            );

            const toolbarSelectors =
              '.print_toolbar, .print-toolbar, #printToolbar, #print_bar, .toolbar, .print-bar, .print_head, .print-header, [class*="printToolbar"], [id*="printTool"]';
            const visToolbars = Array.from(document.querySelectorAll<HTMLElement>(toolbarSelectors)).filter(isVis);
            const printToolbar = visToolbars.find(
              (tb) => tb.querySelectorAll('input[type="checkbox"]').length >= 2
            );

            const scope: HTMLElement | Document = printModal || printToolbar || document;
            const checkboxes = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).filter(
              (el) => isVis(el)
            );
            if (checkboxes.length < 2) {
              return {
                found: false,
                verifiedExactSet: false,
                checkedLabels: [] as string[],
                missingLabels: [] as string[],
                extraLabels: [] as string[],
                ambiguousCount: 0,
              };
            }

            const entries = checkboxes.map((cb) => ({ cb, label: resolveCheckboxLabel(cb) }));
            const resolvedLabels = entries.map((e) => e.label).filter(Boolean);
            const scopeTxt = (scope instanceof Document ? document.body?.innerText : scope.innerText) || '';

            const isToolbar9 =
              resolvedLabels.some((l) => /原协同意见|处理人意见区/.test(l)) ||
              (/原协同意见/.test(scopeTxt) && /处理人意见区/.test(scopeTxt)) ||
              (/printForm/i.test(location.href) && checkboxes.length >= 4);

            const hasModalTitle = /打印设置|打印内容|打印范围|打印选项/.test(scopeTxt);
            const isLegacyModal =
              !isToolbar9 &&
              (Boolean(printModal) ||
                hasModalTitle ||
                (resolvedLabels.some((l) => l === '表单') &&
                  resolvedLabels.some((l) => l === '正文') &&
                  resolvedLabels.some((l) => /处理意见|审批意见/.test(l))));

            if (!isToolbar9 && !isLegacyModal) {
              return {
                found: false,
                verifiedExactSet: false,
                checkedLabels: [] as string[],
                missingLabels: [] as string[],
                extraLabels: [] as string[],
                ambiguousCount: 0,
              };
            }

            const mode: 'toolbar_9' | 'settings_modal' = isToolbar9 ? 'toolbar_9' : 'settings_modal';
            const requiredSpecs: { canonical: string; match: (lbl: string) => boolean }[] =
              mode === 'toolbar_9'
                ? [
                    { canonical: '正文', match: (l) => l === '正文' || l === '协同正文' },
                    { canonical: '原协同意见', match: (l) => l === '原协同意见' },
                    { canonical: '处理人意见区', match: (l) => l === '处理人意见区' || l === '处理人意见' },
                  ]
                : [
                    { canonical: '表单', match: (l) => l === '表单' },
                    { canonical: '正文', match: (l) => l === '正文' },
                    { canonical: '处理意见', match: (l) => l === '处理意见' || l === '审批意见' },
                  ];

            const ambiguousCount = entries.filter((e) => !e.label).length;
            const targetEntries = new Map<string, { cb: HTMLInputElement; label: string }[]>();
            for (const spec of requiredSpecs) {
              const hits = entries.filter((e) => e.label && spec.match(e.label));
              targetEntries.set(spec.canonical, hits);
            }

            const missingBefore = requiredSpecs
              .filter((s) => (targetEntries.get(s.canonical)?.length || 0) !== 1)
              .map((s) => s.canonical);

            if (missingBefore.length > 0 || ambiguousCount > 0) {
              return {
                found: true,
                mode,
                verifiedExactSet: false,
                checkedLabels: entries.filter((e) => e.cb.checked).map((e) => e.label || '未知选项'),
                missingLabels: missingBefore,
                extraLabels: [] as string[],
                ambiguousCount,
                reason:
                  ambiguousCount > 0
                    ? `打印选项存在 ${ambiguousCount} 个无法精确识别标签的复选框（已停止打印防错勾）`
                    : `打印选项不完整或存在歧义（缺少/重复：${missingBefore.join('、')}）`,
              };
            }

            const wantedCbs = new Set<HTMLInputElement>();
            for (const hits of targetEntries.values()) {
              wantedCbs.add(hits[0].cb);
            }

            // 第二遍只读当前 DOM，禁止把被页面撤销的选项重新勾回。
            if (!confirm && !verifyNineOnly) {
              for (const { cb } of entries) {
                if (!cb.disabled && cb.checked !== wantedCbs.has(cb)) cb.click();
              }
            }

            // 严格回读最终勾选全集！
            const finalChecked = entries.filter((e) => e.cb.checked);
            const checkedLabels = finalChecked.map((e) => e.label);
            const missingAfter = requiredSpecs
              .filter((s) => !targetEntries.get(s.canonical)![0].cb.checked)
              .map((s) => s.canonical);
            const extraAfter = finalChecked.filter((e) => !wantedCbs.has(e.cb)).map((e) => e.label);

            const verifiedExactSet = missingAfter.length === 0 && extraAfter.length === 0 && checkedLabels.length === requiredSpecs.length;
            let clicked = false;
            let invoked = false;
            if (verifyNineOnly && (mode !== 'toolbar_9' || entries.length !== 9 ||
                scope.querySelectorAll('input[type="checkbox"]:checked').length !== requiredSpecs.length)) {
              return { found: true, mode, verifiedExactSet: false, checkedLabels, missingLabels: missingAfter,
                extraLabels: extraAfter, ambiguousCount, reason: '未能核对完整的九项打印工具栏' };
            }
            if (!verifyNineOnly && confirm === mode && verifiedExactSet) {
              const action = mode === 'toolbar_9' ? /^(打印|开始打印|打印表单|确认打印)$/ : /^(确定|开始打印|确认打印|打印)$/;
              const buttons = Array.from(scope.querySelectorAll<HTMLElement>(
                'button, a, input[type="button"], [role="button"], span[onclick], div[onclick]'
              )).filter((el) => isVis(el) && !el.matches(':disabled,[aria-disabled="true"]') &&
                !(el instanceof HTMLButtonElement && el.type === 'submit' && el.form) &&
                action.test((el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '')));
              if (buttons.length === 1) {
                const originalPrint = window.print;
                try {
                  if (mode === 'toolbar_9') window.print = () => { invoked = true; };
                  // 同一浏览器任务内完成精确回读和点击，不跨 frame 另找同名按钮。
                  buttons[0].click();
                  clicked = true;
                  if (mode === 'toolbar_9' && !invoked) await new Promise((resolve) => setTimeout(resolve, 450));
                } finally {
                  if (mode === 'toolbar_9') window.print = originalPrint;
                }
              }
            }
            return {
              found: true,
              mode,
              clicked,
              invoked,
              verifiedExactSet,
              checkedLabels,
              missingLabels: missingAfter,
              extraLabels: extraAfter,
              ambiguousCount: 0,
              reason: verifiedExactSet
                ? undefined
                : `打印选项回读校验未通过（缺少：${missingAfter.join('、') || '无'}；多余：${extraAfter.join('、') || '无'}）`,
            };
          }, { confirm: confirmMode, verifyNineOnly: options?.verifyNineOnly })
          .catch(
            (): ProbeRes => ({
              found: false,
              verifiedExactSet: false,
              checkedLabels: [],
              missingLabels: [],
              extraLabels: [],
              ambiguousCount: 0,
            })
          );

        if (hit.found) {
          return { frame, res: hit };
        }
      }
      return {
        frame: null,
        res: {
          found: false,
          verifiedExactSet: false,
          checkedLabels: [],
          missingLabels: [],
          extraLabels: [],
          ambiguousCount: 0,
        },
      };
    };

    do {
      const attempt = await runProbeOnce();
      if (attempt.res.found) {
        dialogFrame = attempt.frame;
        probeResult = attempt.res;
        break;
      }
      if (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 350));
      }
    } while (Date.now() < deadline);

    if (!probeResult.found || !dialogFrame) {
      return { found: false, confirmed: false, checkedLabels: [] };
    }

    // 三项不齐或存在歧义 / 额外勾选未清除 → 严禁点击确认或打印！
    if (!probeResult.verifiedExactSet) {
      return {
        found: true,
        mode: probeResult.mode,
        confirmed: false,
        verifiedExactSet: false,
        checkedLabels: probeResult.checkedLabels,
        missingLabels: probeResult.missingLabels,
        extraLabels: probeResult.extraLabels,
        reason: probeResult.reason || '打印选项未通过精确回读核验，已停止触发打印',
      };
    }

    // 勾选完成后等待意见区/表单区域动态刷新渲染
    await new Promise((r) => setTimeout(r, 450));

    // 直出路径仅核对选项，真正的打印由 CDP 执行，禁止唤起原生打印对话框。
    if (options?.verifyNineOnly) {
      const { res } = await runProbeOnce(probeResult.mode);
      return { ...res, confirmed: false };
    }
    const popupPromise = page.waitForEvent('popup', { timeout: 3500 }).catch(() => null);
    const { res } = await runProbeOnce(probeResult.mode);
    if (!res.verifiedExactSet || res.mode !== probeResult.mode || !res.clicked) {
      return {
        ...res, found: true, confirmed: false,
        verifiedExactSet: res.mode === probeResult.mode && res.verifiedExactSet,
        reason: res.reason || '打印选项已变化或未找到唯一可用的打印按钮',
      };
    }
    const popup = res.invoked ? null : await popupPromise;
    if (popup && !popup.isClosed()) {
      await popup.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {});
      return { ...res, confirmed: true, printPage: popup };
    }
    if (res.invoked) return { ...res, confirmed: true, invokedWindowPrint: true, printPage: page };
    return { ...res, confirmed: false, invokedWindowPrint: false, reason: '未触发打印或打开本页的打印预览窗口' };
  }

  /**
   * 驱动致远 OA 新版组织架构选人弹窗（顶部「最近 / 部门 / 组 / 岗位」，左侧搜索框 + 同行放大镜 + 底部「人员」复选框列表，右侧「已选N个」）：
   * 严格按致远真实交互执行：
   * 1. 在左侧搜索框填入加签人姓名；
   * 2. 精准点击同一行（位于搜索框右侧、「已选N个」竖线左侧）的放大镜图标触发搜索；
   * 3. 轮询等待下方「人员」列表出现对应人员并勾选复选框（兼容原生 checkbox 与自定义蓝色复选框，跳过「全选」）；
   * 4. 严格校验右侧「已选N个」区域确实出现该人员后，再继续下一位或点击右下角蓝色「确定」按钮！
   */
  async driveSeeyonOrgTreePersonPicker(
    hostPage: Page,
    targetNames: string[]
  ): Promise<{ found: boolean; pickedNames: string[]; missingNames: string[]; confirmClosed?: boolean }> {
    const candidatePages = [
      ...hostPage.context().pages().filter((p) => !p.isClosed() && p !== hostPage),
      hostPage,
    ];

    let pickerPage: Page | null = null;
    let pickerFrame: Frame | null = null;

    for (const p of candidatePages) {
      if (p.isClosed()) continue;
      for (const frame of this.getActiveFrames(p)) {
        if (await this.isFrameVisuallyHidden(frame)) continue;
        const isOrgPicker = await frame
          .evaluate(() => {
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const txt = document.body?.innerText || '';
            const hasTabs = (txt.includes('部门') && txt.includes('人员')) || (txt.includes('最近') && txt.includes('岗位'));
            if (!hasTabs) return false;
            return Array.from(document.querySelectorAll<HTMLElement>('div, span, p, label, td, th')).some(
              (el) => isVis(el) && /已选\s*\d+\s*个/.test((el.innerText || '').trim())
            );
          })
          .catch(() => false);
        if (isOrgPicker) {
          pickerPage = p;
          pickerFrame = frame;
          break;
        }
      }
      if (pickerFrame) break;
    }

    if (!pickerPage || !pickerFrame) {
      return { found: false, pickedNames: [], missingNames: targetNames };
    }

    const isConfirmedInRightPane = async (frame: Frame, name: string): Promise<boolean> => {
      return frame
        .evaluate((target: string) => {
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          const selectedHdr = Array.from(document.querySelectorAll<HTMLElement>('div, span, p, label, td, th'))
            .filter((el) => isVis(el) && /已选\s*[1-9]\d*\s*个/.test((el.innerText || '').trim()))
            .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
          if (!selectedHdr) return false;
          const hdrRect = selectedHdr.getBoundingClientRect();
          const rightItems = Array.from(document.querySelectorAll<HTMLElement>('div, li, span, p, td')).filter((el) => {
            if (!isVis(el)) return false;
            const r = el.getBoundingClientRect();
            if (r.left < hdrRect.left - 14 || r.top < hdrRect.bottom - 6) return false;
            const t = (el.innerText || '').trim();
            return t.includes(target) && t.length <= 120;
          });
          return rightItems.length > 0;
        }, name)
        .catch(() => false);
    };

    const pickedNames: string[] = [];
    const missingNames: string[] = [];

    for (const rawName of targetNames) {
      const cleanName = rawName.trim();
      if (!cleanName) continue;

      // 1. 若右侧「已选N个」已包含该人，直接确认跳过
      if (await isConfirmedInRightPane(pickerFrame, cleanName)) {
        pickedNames.push(cleanName);
        continue;
      }

      // 2. 定位左侧搜索框与同一行的放大镜图标（位于搜索框右侧、「已选N个」竖线左侧）
      const located = await pickerFrame
        .evaluate(() => {
          document.querySelectorAll('[data-oa-org-search], [data-oa-org-search-btn]').forEach((el) => {
            el.removeAttribute('data-oa-org-search');
            el.removeAttribute('data-oa-org-search-btn');
          });
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          const modalSelectors =
            '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog, .dialog_main, .c-dialog, .v5-dialog';
          const visModals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(
            (m) => isVis(m) && /已选\s*\d+\s*个/.test(m.innerText || '')
          );
          const root: HTMLElement | Document = visModals[visModals.length - 1] || document;
          const rootRect =
            root instanceof HTMLElement
              ? root.getBoundingClientRect()
              : { left: 0, width: window.innerWidth };

          // 精准计算左右两栏分隔线 X 坐标（即「已选N个」标题的左边缘）
          const selectedHdr = Array.from(root.querySelectorAll<HTMLElement>('div, span, p, label, td, th'))
            .filter((el) => isVis(el) && /已选\s*\d+\s*个/.test((el.innerText || '').trim()))
            .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
          const dividerX = selectedHdr
            ? selectedHdr.getBoundingClientRect().left
            : rootRect.left + rootRect.width * 0.54;

          const textInputs = Array.from(
            root.querySelectorAll<HTMLInputElement>('input[type="text"], input[type="search"], input:not([type])')
          ).filter((el) => isVis(el) && !el.readOnly && !el.disabled && el.getBoundingClientRect().left < dividerX - 10);

          const searchBox = textInputs.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
          if (!searchBox) return { hasInput: false, hasSearchBtn: false };
          searchBox.setAttribute('data-oa-org-search', '1');

          const sr = searchBox.getBoundingClientRect();
          const srCy = sr.top + sr.height / 2;

          // 在搜索框同一行（纵坐标对齐，且位于搜索框左侧起点之右、「已选N个」分界线之左）精准定位放大镜图标！
          const iconCandidates = Array.from(
            root.querySelectorAll<HTMLElement>('button, a, span, i, em, svg, img, div')
          ).filter((el) => {
            if (!isVis(el) || el === searchBox || el.contains(searchBox)) return false;
            // 排除包含更内层可点击图标/按钮的外层大容器
            if (el.tagName === 'DIV' && el.querySelector('button, a, i, em, svg, img, span')) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 8 || r.width > 64 || r.height < 8 || r.height > 48) return false;
            const cy = r.top + r.height / 2;
            const cx = r.left + r.width / 2;
            return (
              Math.abs(cy - srCy) <= 24 &&
              cx > sr.left + 16 &&
              r.right <= dividerX + 12
            );
          });

          // 优先带明确搜索语义类/属性/符号的图标，其次取同行最靠右（紧靠左栏右边界、位于分界线左侧）的图标！
          iconCandidates.sort((a, b) => {
            const metaA = `${a.innerText || ''} ${a.title || ''} ${a.getAttribute('aria-label') || ''} ${a.className || ''} ${a.id || ''}`;
            const metaB = `${b.innerText || ''} ${b.title || ''} ${b.getAttribute('aria-label') || ''} ${b.className || ''} ${b.id || ''}`;
            const explicitA = /search|搜索|查询|magnif|🔍|ico.*search/i.test(metaA) ? 0 : 1;
            const explicitB = /search|搜索|查询|magnif|🔍|ico.*search/i.test(metaB) ? 0 : 1;
            if (explicitA !== explicitB) return explicitA - explicitB;
            // 同一行靠右优先（正对应截图中「李晋」同行的右侧放大镜图标）
            const rightDiff = b.getBoundingClientRect().right - a.getBoundingClientRect().right;
            if (Math.abs(rightDiff) > 6) return rightDiff;
            return a.children.length - b.children.length;
          });

          if (iconCandidates[0]) {
            iconCandidates[0].setAttribute('data-oa-org-search-btn', '1');
          }
          return { hasInput: true, hasSearchBtn: Boolean(iconCandidates[0]) };
        })
        .catch(() => ({ hasInput: false, hasSearchBtn: false }));

      if (!located.hasInput) {
        missingNames.push(cleanName);
        continue;
      }

      // 3. 使用 Playwright 原生 fill 写入搜索框（100% 触发框架响应式绑定），并点击同行放大镜图标触发搜索！
      const searchLoc = pickerFrame.locator('[data-oa-org-search="1"]').first();
      try {
        await searchLoc.click({ timeout: 2000 });
        await searchLoc.fill(cleanName, { timeout: 2500 });
      } catch {
        await pickerFrame
          .evaluate((name: string) => {
            const box = document.querySelector<HTMLInputElement>('[data-oa-org-search="1"]');
            if (!box) return;
            box.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(box, name);
            else box.value = name;
            box.dispatchEvent(new Event('input', { bubbles: true }));
            box.dispatchEvent(new Event('change', { bubbles: true }));
          }, cleanName)
          .catch(() => {});
      }

      await new Promise((r) => setTimeout(r, 200));

      // 精准点击同一行的放大镜图标（真实鼠标点击优先，JS click 兜底）
      let clickedMagnifier = false;
      if (located.hasSearchBtn) {
        try {
          await pickerFrame.locator('[data-oa-org-search-btn="1"]').first().click({ force: true, timeout: 2500 });
          clickedMagnifier = true;
        } catch {
          clickedMagnifier = await pickerFrame
            .evaluate(() => {
              const btn = document.querySelector<HTMLElement>('[data-oa-org-search-btn="1"]');
              if (!btn) return false;
              btn.click();
              return true;
            })
            .catch(() => false);
        }
      }
      if (!clickedMagnifier) {
        // 仅当未能定位到放大镜图标时才用回车兜底
        await searchLoc.press('Enter').catch(() => {});
      }

      // 4. 轮询等待下方「人员」结果框出现对应人员（兼容 WebVPN 慢网速，最长等 5 秒）
      let foundPersonRow = false;
      for (let waitIdx = 0; waitIdx < 16; waitIdx++) {
        await new Promise((r) => setTimeout(r, 300));
        if (pickerPage.isClosed()) break;

        foundPersonRow = await pickerFrame
          .evaluate((name: string) => {
            document.querySelectorAll('[data-oa-org-person-cb], [data-oa-org-person-row]').forEach((el) => {
              el.removeAttribute('data-oa-org-person-cb');
              el.removeAttribute('data-oa-org-person-row');
            });
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const modalSelectors =
              '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog, .dialog_main, .c-dialog, .v5-dialog';
            const visModals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(
              (m) => isVis(m) && /已选\s*\d+\s*个/.test(m.innerText || '')
            );
            const root: HTMLElement | Document = visModals[visModals.length - 1] || document;
            const rootRect =
              root instanceof HTMLElement
                ? root.getBoundingClientRect()
                : { left: 0, width: window.innerWidth };

            const selectedHdr = Array.from(root.querySelectorAll<HTMLElement>('div, span, p, label, td, th'))
              .filter((el) => isVis(el) && /已选\s*\d+\s*个/.test((el.innerText || '').trim()))
              .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
            const dividerX = selectedHdr
              ? selectedHdr.getBoundingClientRect().left
              : rootRect.left + rootRect.width * 0.54;

            // 定位中间「● 人员 ○ 岗位」分界条，确保优先从下方「人员」区域勾选而非上方部门树！
            const peopleTabEl = Array.from(root.querySelectorAll<HTMLElement>('label, span, div')).find((el) => {
              if (!isVis(el)) return false;
              const r = el.getBoundingClientRect();
              const t = (el.innerText || '').replace(/\s+/g, '');
              return r.left < dividerX && (t === '人员' || t === '●人员' || (t.includes('人员') && t.includes('岗位') && t.length <= 12));
            });
            const peopleMinTop = peopleTabEl ? peopleTabEl.getBoundingClientRect().bottom - 4 : 0;

            // 方案 A：原生 input[type="checkbox"]（即使 input 隐藏由外部样式框代理也能找到其所属行）
            const allCbs = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).filter(
              (cb) => !cb.disabled
            );
            const findRowForEl = (start: HTMLElement): HTMLElement => {
              let cur: HTMLElement = start;
              let best: HTMLElement = start.parentElement || start;
              for (let depth = 0; depth < 5; depth++) {
                const p = cur.parentElement;
                if (!p || p === document.body || p === root) break;
                const pRect = p.getBoundingClientRect();
                if (pRect.height > 0 && pRect.height <= 64 && p.querySelectorAll('input[type="checkbox"]').length <= 1) {
                  best = p;
                  cur = p;
                } else {
                  break;
                }
              }
              return best;
            };

            const cbMatches = allCbs
              .map((cb) => {
                const row = findRowForEl(cb);
                if (!isVis(row)) return null;
                const rr = row.getBoundingClientRect();
                if (rr.left >= dividerX - 10) return null;
                const rowTxt = (row.innerText || '').replace(/\s+/g, ' ').trim();
                if (!rowTxt || rowTxt.includes('全选') || !rowTxt.includes(name)) return null;
                const inLowerPeoplePane = rr.top >= peopleMinTop;
                const exactStart =
                  rowTxt === name ||
                  rowTxt.startsWith(`${name} `) ||
                  rowTxt.startsWith(`${name}(`) ||
                  rowTxt.startsWith(`${name}（`);
                return { cb, row, inLowerPeoplePane, exactStart, top: rr.top };
              })
              .filter((x): x is NonNullable<typeof x> => Boolean(x))
              .sort((a, b) => {
                if (a.inLowerPeoplePane !== b.inLowerPeoplePane) return a.inLowerPeoplePane ? -1 : 1;
                if (a.exactStart !== b.exactStart) return a.exactStart ? -1 : 1;
                return b.top - a.top;
              });

            if (cbMatches.length > 0) {
              const hit = cbMatches[0];
              hit.row.setAttribute('data-oa-org-person-row', '1');
              // 若原生 input 可见则点原生 input，否则点同行的自定义复选框或 label
              const clickTarget = isVis(hit.cb)
                ? hit.cb
                : hit.row.querySelector<HTMLElement>('[class*="check"], [role="checkbox"], label, em, i, span') || hit.row;
              clickTarget.setAttribute('data-oa-org-person-cb', '1');
              return true;
            }

            // 方案 B：纯自定义非原生 checkbox 列表项（如 div/li + 自定义图标勾选框）
            const customRows = Array.from(root.querySelectorAll<HTMLElement>('li, tr, div, label')).filter((el) => {
              if (!isVis(el)) return false;
              const r = el.getBoundingClientRect();
              if (r.left >= dividerX - 10 || r.height > 64 || r.height < 16) return false;
              const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
              return t.includes(name) && !t.includes('全选') && t.length <= 64;
            });
            customRows.sort((a, b) => {
              const aLower = a.getBoundingClientRect().top >= peopleMinTop ? 0 : 1;
              const bLower = b.getBoundingClientRect().top >= peopleMinTop ? 0 : 1;
              if (aLower !== bLower) return aLower - bLower;
              return a.children.length - b.children.length;
            });
            if (customRows[0]) {
              const row = customRows[0];
              row.setAttribute('data-oa-org-person-row', '1');
              const cbVisual =
                row.querySelector<HTMLElement>('[class*="check"], [role="checkbox"], em, i, span') || row;
              cbVisual.setAttribute('data-oa-org-person-cb', '1');
              return true;
            }
            return false;
          }, cleanName)
          .catch(() => false);

        if (foundPersonRow) break;
      }

      if (!foundPersonRow) {
        missingNames.push(cleanName);
        continue;
      }

      // 5. 勾选下方人员框中的对应人员，并严格校验右侧「已选N个」确实出现该人员！
      try {
        await pickerFrame.locator('[data-oa-org-person-cb="1"]').first().click({ force: true, timeout: 2500 });
      } catch {
        await pickerFrame
          .evaluate(() => {
            const el = document.querySelector<HTMLElement>('[data-oa-org-person-cb="1"]');
            if (el) el.click();
          })
          .catch(() => {});
      }

      let confirmedRight = false;
      for (let w = 0; w < 5; w++) {
        await new Promise((r) => setTimeout(r, 250));
        if (await isConfirmedInRightPane(pickerFrame, cleanName)) {
          confirmedRight = true;
          break;
        }
      }

      // 若点击复选框后右侧仍未出现该人员，补点击整行（兼容整行绑定选中的自定义控件）并再次校验右侧！
      if (!confirmedRight) {
        try {
          await pickerFrame.locator('[data-oa-org-person-row="1"]').first().click({ force: true, timeout: 2500 });
        } catch {
          await pickerFrame
            .evaluate(() => {
              const row = document.querySelector<HTMLElement>('[data-oa-org-person-row="1"]');
              if (row) row.click();
            })
            .catch(() => {});
        }
        for (let w = 0; w < 6; w++) {
          await new Promise((r) => setTimeout(r, 250));
          if (await isConfirmedInRightPane(pickerFrame, cleanName)) {
            confirmedRight = true;
            break;
          }
        }
      }

      if (confirmedRight) {
        pickedNames.push(cleanName);
      } else {
        missingNames.push(cleanName);
      }
    }

    // 6. 仅在右侧已选区确认出现全部目标人员后，点击最顶层未被遮挡的蓝色「确定」按钮，并验证选人弹窗真正关闭！
    let confirmClosed = false;
    if (pickedNames.length > 0 && missingNames.length === 0) {
      if (pickerPage.isClosed()) {
        confirmClosed = true;
      } else {
        const clicked = await this.clickTopmostModalConfirm(pickerPage, pickerFrame).catch(() => false);
        if (clicked) {
          for (let w = 0; w < 10; w++) {
            await new Promise((r) => setTimeout(r, 250));
            if (pickerPage.isClosed() || pickerFrame.isDetached()) {
              confirmClosed = true;
              break;
            }
            if (await this.isFrameVisuallyHidden(pickerFrame)) {
              confirmClosed = true;
              break;
            }
            const stillOpen = await pickerFrame
              .evaluate(() => {
                const isVis = (el: HTMLElement) => {
                  const r = el.getBoundingClientRect();
                  const st = getComputedStyle(el);
                  return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
                };
                return Array.from(document.querySelectorAll<HTMLElement>('div, span, p, label, td, th')).some(
                  (el) => isVis(el) && /已选\s*\d+\s*个/.test((el.innerText || '').trim())
                );
              })
              .catch(() => false);
            if (!stillOpen) {
              confirmClosed = true;
              break;
            }
          }
        }
      }
    }

    return { found: true, pickedNames, missingNames, confirmClosed };
  }

  /**
   * 自动执行致远 OA 回流待办弹窗（method=summary&openFrom=listPending）中的「加签」全流程：
   * 1. 若组织选人弹窗尚未打开，点击右上角「加签」按钮并轮询等待弹窗就绪；
   * 2. 在选人弹窗中：输入加签人 → 点击同一行放大镜图标搜索 → 勾选下方人员框对应人员 → 确认右侧出现已选人员后点击下方「确定」；
   * 3. 轮询等待弹出的「加签」设置窗：
   *    - 仅 1 位加签人 → 选择「串发」，并勾选「流程回到我」，点击「确定」；
   *    - 多位加签人（≥2 人）→ 选择「并发」（避免误选「与下一节点并发」），确保勾选回流，点击「确定」。
   */
  async handleSeeyonAddSignFlow(
    page: Page,
    addSignNames: string[]
  ): Promise<{
    ok: boolean;
    mode: 'serial' | 'parallel';
    pickedNames: string[];
    detail: string;
  }> {
    const names = addSignNames.map((n) => n.trim()).filter(Boolean);
    const mode: 'serial' | 'parallel' = names.length <= 1 ? 'serial' : 'parallel';
    if (names.length === 0) {
      return { ok: false, mode, pickedNames: [], detail: '未提供加签人员姓名' };
    }

    const isPickerAlreadyOpen = async (): Promise<boolean> => {
      const pages = [...page.context().pages().filter((p) => !p.isClosed() && p !== page), page];
      for (const p of pages) {
        for (const frame of this.getActiveFrames(p)) {
          if (await this.isFrameVisuallyHidden(frame)) continue;
          const hit = await frame
            .evaluate(() => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };
              const txt = document.body?.innerText || '';
              if (!((txt.includes('部门') && txt.includes('人员')) || (txt.includes('最近') && txt.includes('岗位')))) {
                return false;
              }
              return Array.from(document.querySelectorAll<HTMLElement>('div, span, p, label, td, th')).some(
                (el) => isVis(el) && /已选\s*\d+\s*个/.test((el.innerText || '').trim())
              );
            })
            .catch(() => false);
          if (hit) return true;
        }
      }
      return false;
    };

    // 1. 若选人弹窗尚未打开，点击右上角「加签」按钮并轮询等待选人弹窗加载完成（适配 WebVPN 延迟）
    if (!(await isPickerAlreadyOpen())) {
      const clickedAddSign = await this.clickByTexts(page, ['加签']);
      if (!clickedAddSign) {
        return {
          ok: false,
          mode,
          pickedNames: [],
          detail: '在当前致远 OA 待办页面未找到「加签」按钮',
        };
      }
      for (let w = 0; w < 12; w++) {
        await new Promise((r) => setTimeout(r, 350));
        if (page.isClosed()) {
          return { ok: false, mode, pickedNames: [], detail: '点击加签后窗口意外关闭' };
        }
        if (await isPickerAlreadyOpen()) break;
      }
    }

    // 2. 驱动组织架构选人弹窗（输入姓名 → 点击同行放大镜搜索 → 勾选下方人员 → 验证右侧已选 → 点击确定）
    const pickRes = await this.driveSeeyonOrgTreePersonPicker(page, names);
    if (!pickRes.found) {
      return {
        ok: false,
        mode,
        pickedNames: [],
        detail: '点击「加签」后未检测到组织架构选人弹窗（部门/人员/已选N个）',
      };
    }
    if (pickRes.missingNames.length > 0) {
      return {
        ok: false,
        mode,
        pickedNames: pickRes.pickedNames,
        detail: `在加签选人窗口中未成功选中（未出现在右侧已选栏）：${pickRes.missingNames.join('、')}（已选：${pickRes.pickedNames.join('、') || '无'}）`,
      };
    }
    if (pickRes.confirmClosed === false) {
      return {
        ok: false,
        mode,
        pickedNames: pickRes.pickedNames,
        detail: `已选入加签人员 ${pickRes.pickedNames.join('、')}，但选人窗未能自动点击顶层「确定」关闭，请在浏览器手动点「确定」继续`,
      };
    }

    // 3. 轮询等待「加签」设置弹窗出现（最长 4.5 秒适配 WebVPN），并配置流程模式与回流选项
    let configApplied = false;
    let configHostPage: Page | null = null;
    let configFrame: Frame | undefined;

    for (let w = 0; w < 12 && !configApplied; w++) {
      await new Promise((r) => setTimeout(r, 380));
      if (page.isClosed()) {
        return { ok: true, mode, pickedNames: pickRes.pickedNames, detail: '加签窗口已完成并关闭' };
      }

      const candidatePages = [
        ...page.context().pages().filter((p) => !p.isClosed() && p !== page),
        page,
      ];

      for (const p of candidatePages) {
        if (p.isClosed()) continue;
        for (const frame of this.getActiveFrames(p)) {
          const applied = await frame
            .evaluate(({ targetMode }: { targetMode: 'serial' | 'parallel' }) => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };
              const txt = document.body?.innerText || '';
              if (!txt.includes('流程模式') && !txt.includes('加签节点处理后') && !txt.includes('流程回到我')) {
                return false;
              }

              const modalSelectors =
                '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog, .dialog_main, .c-dialog, .v5-dialog';
              const visModals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(
                (m) => isVis(m) && (/流程模式|加签节点处理后|流程回到我/.test(m.innerText || ''))
              );
              const root: HTMLElement | Document = visModals[visModals.length - 1] || document;

              const getNearbyLabel = (inp: HTMLInputElement): string => {
                if (inp.id) {
                  const lbl = root.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(inp.id)}"]`);
                  if (lbl) return (lbl.innerText || '').replace(/\s+/g, '');
                }
                const wrapLabel = inp.closest('label');
                if (wrapLabel) return (wrapLabel.innerText || '').replace(/\s+/g, '');
                let cur: HTMLElement | null = inp.parentElement;
                for (let i = 0; i < 3 && cur && cur !== root; i++) {
                  const siblingInputs = cur.querySelectorAll('input[type="radio"], input[type="checkbox"]').length;
                  if (siblingInputs === 1) {
                    return (cur.innerText || '').replace(/\s+/g, '');
                  }
                  cur = cur.parentElement;
                }
                return (inp.nextSibling?.textContent || inp.parentElement?.innerText || '').replace(/\s+/g, '');
              };

              // A. 选择「流程模式」：1人 -> 串发；多人 -> 并发（严禁误选「与下一节点并发」！）
              const radios = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="radio"]')).filter(
                (r) => isVis(r) && !r.disabled
              );
              const modeRadio = radios.find((r) => {
                const lbl = getNearbyLabel(r);
                if (targetMode === 'serial') {
                  return lbl.includes('串发');
                }
                return lbl.includes('并发') && !lbl.includes('与下一节点');
              });
              if (modeRadio && !modeRadio.checked) {
                modeRadio.click();
              } else if (!modeRadio) {
                const wanted = targetMode === 'serial' ? '串发' : '并发';
                const textEl = Array.from(root.querySelectorAll<HTMLElement>('label, span, div')).find((el) => {
                  if (!isVis(el)) return false;
                  const t = (el.innerText || '').replace(/\s+/g, '');
                  return t === wanted;
                });
                if (textEl) textEl.click();
              }

              // B. 配置「加签节点处理后」：
              // - 1 人（串发）：务必勾选「流程回到我」
              // - 多人（并发）：若「流程回到我」与「流程回到发起人」均未勾选，勾选「流程回到我」确保可自动回流推送下一环节
              const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).filter(
                (c) => isVis(c) && !c.disabled
              );
              const backToMeCb = checkboxes.find((c) => {
                const lbl = getNearbyLabel(c);
                return lbl.includes('流程回到我') && !lbl.includes('发起人');
              });
              const backToInitiatorCb = checkboxes.find((c) => getNearbyLabel(c).includes('流程回到发起人'));

              if (targetMode === 'serial') {
                if (backToMeCb && !backToMeCb.checked) {
                  backToMeCb.click();
                }
              } else if (backToMeCb && !backToMeCb.checked && (!backToInitiatorCb || !backToInitiatorCb.checked)) {
                backToMeCb.click();
              }

              return true;
            }, { targetMode: mode })
            .catch(() => false);

          if (applied) {
            configApplied = true;
            configHostPage = p;
            configFrame = frame;
            break;
          }
        }
        if (configApplied) break;
      }
    }

    if (!configApplied || !configHostPage) {
      return {
        ok: false,
        mode,
        pickedNames: pickRes.pickedNames,
        detail: '选人确认后未检测到「加签」流程模式设置弹窗（并发/串发/流程回到我）',
      };
    }

    await new Promise((r) => setTimeout(r, 300));
    if (!configHostPage.isClosed()) {
      await this.clickTopmostModalConfirm(configHostPage, configFrame).catch(() => false);
    }
    await new Promise((r) => setTimeout(r, 850));

    const modeDesc = mode === 'serial' ? '串发 + 勾选「流程回到我」' : '并发';
    return {
      ok: true,
      mode,
      pickedNames: pickRes.pickedNames,
      detail: `已完成加签配置（${modeDesc}：${pickRes.pickedNames.join('、')}）`,
    };
  }

  /**
   * 抓取当前页面的完整精简表单快照（供站点经验库与 Track 2 通义千问读屏决策使用）
   */
  async scrapePageFormSnapshot(page: Page): Promise<PageFormSnapshot> {
    const allFields: ScrapedFormField[] = [];
    const allButtons: { text: string; selector: string }[] = [];
    const allFiles: { label: string; selector: string; accept?: string }[] = [];
    let visibleTextSnippet = '';
    let errorBannerText = '';

    for (const frame of this.getActiveFrames(page)) {
      const part = await frame
        .evaluate(({ frameUrl, root }) => {
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          const buildSelector = (el: HTMLElement, idx: number): string => {
            if (el.id) return `#${CSS.escape(el.id)}`;
            const name = el.getAttribute('name');
            if (name) return `${el.tagName.toLowerCase()}[name="${CSS.escape(name)}"]`;
            return `[data-oa-agent-fid="${idx}"]`;
          };
          const getLabel = (ctrl: HTMLElement): string => {
            const id = ctrl.getAttribute('id');
            if (id) {
              const lbl = (root ?? document).querySelector(`label[for="${CSS.escape(id)}"]`);
              if (lbl?.textContent?.trim()) return lbl.textContent.trim();
            }
            const td = ctrl.closest('td');
            if (td?.previousElementSibling?.textContent?.trim()) {
              return td.previousElementSibling.textContent.trim();
            }
            const lblEl = ctrl
              .closest('.el-form-item, .form-group, .ant-form-item, .field-row, tr, div')
              ?.querySelector('label, th, .label, .el-form-item__label');
            if (lblEl?.textContent?.trim()) return lblEl.textContent.trim();
            return ctrl.getAttribute('placeholder') || ctrl.getAttribute('aria-label') || ctrl.getAttribute('name') || '';
          };

          const fields: ScrapedFormField[] = [];
          const controls = Array.from(
            (root ?? document).querySelectorAll<HTMLElement>(
              'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]'
            )
          ).filter((el) => isVis(el) && !(el as HTMLInputElement).disabled);

          controls.forEach((el, idx) => {
            el.setAttribute('data-oa-agent-fid', String(idx));
            const label = getLabel(el).replace(/\s+/g, ' ').slice(0, 50);
            const st = getComputedStyle(el);
            const reasons: string[] = [];
            if (label.includes('*') || label.includes('＊')) reasons.push('asterisk');
            if ((el as HTMLInputElement).required) reasons.push('html_required');
            if (/rgb\(\s*255,\s*25[0-5],\s*2[0-3]\d\)/.test(st.backgroundColor)) reasons.push('yellow_bg');
            if (/rgb\(\s*25[0-5],\s*1[0-7]\d,\s*[0-5]\d\)/.test(st.borderColor)) reasons.push('orange_border');

            const options =
              el instanceof HTMLSelectElement
                ? Array.from(el.options)
                    .map((o) => o.text.trim())
                    .filter(Boolean)
                    .slice(0, 40)
                : undefined;

            const currentValue =
              el instanceof HTMLSelectElement
                ? el.options[el.selectedIndex]?.text?.trim() || el.value
                : el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
                  ? el.value
                  : (el.innerText || '').trim();

            fields.push({
              fieldId: `f_${idx}`,
              label,
              name: el.getAttribute('name') || '',
              tagName: el.tagName.toLowerCase(),
              inputType: el.getAttribute('type') || el.tagName.toLowerCase(),
              currentValue: currentValue.slice(0, 120),
              required: reasons.length > 0,
              requiredReasons: reasons,
              options,
              placeholder: el.getAttribute('placeholder') || undefined,
              frameUrl,
              selector: buildSelector(el, idx),
            });
          });

          const buttons = Array.from(
            (root ?? document).querySelectorAll<HTMLElement>('button, input[type="submit"], input[type="button"], a.btn')
          )
            .filter((el) => isVis(el))
            .map((el, i) => ({
              text: (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim(),
              selector: el.id ? `#${CSS.escape(el.id)}` : `btn_${i}`,
            }))
            .filter((b) => b.text.length > 0 && b.text.length <= 24)
            .slice(0, 30);

          const fileInputs = Array.from((root ?? document).querySelectorAll<HTMLInputElement>('input[type="file"]')).map(
            (el, i) => ({
              label: (el.closest('td,div,tr')?.textContent || el.name || `文件上传${i + 1}`)
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 40),
              selector: el.id ? `#${CSS.escape(el.id)}` : `input[type="file"]`,
              accept: el.accept || undefined,
            })
          );

          const errEl = (root ?? document).querySelector<HTMLElement>(
            '.error, .alert-danger, .el-message--error, .ant-message-error, [role="alert"]'
          );
          const errText = errEl && isVis(errEl) ? (errEl.innerText || '').trim() : '';
          const textSnippet = ((root ?? document.body)?.innerText || '').replace(/\s+/g, ' ').slice(0, 800);

          return { fields, buttons, fileInputs, errText, textSnippet };
        }, { frameUrl: frame.url(), root: this.scope?.root })
        .catch(() => null);

      if (!part) continue;
      allFields.push(...part.fields);
      allButtons.push(...part.buttons);
      allFiles.push(...part.fileInputs);
      if (!visibleTextSnippet && part.textSnippet) visibleTextSnippet = part.textSnippet;
      if (!errorBannerText && part.errText) errorBannerText = part.errText;
    }

    const url = page.url();
    const title = await page.title().catch(() => '');
    const pageSignature = `${(() => {
      try {
        const u = new URL(url);
        return `${u.hostname}${u.pathname}`;
      } catch {
        return url;
      }
    })()}::${title.slice(0, 24)}`;

    return {
      url,
      title,
      pageSignature,
      visibleTextSnippet,
      errorBannerText: errorBannerText || undefined,
      fields: allFields,
      buttons: allButtons,
      fileInputs: allFiles,
    };
  }

  private resolveSharedValue(key: SharedFieldKey, caseData: CaseData): string {
    const inv = caseData.invoices[0];
    switch (key) {
      case 'projectName':
        return caseData.projectName;
      case 'fundingSource':
        return caseData.fundingSource;
      case 'applyReason':
        return caseData.applyReason;
      case 'projectUsage':
        return caseData.projectUsage;
      case 'applicantName':
        return caseData.applicantName;
      case 'applicantPhone':
        return caseData.applicantPhone;
      case 'applicantDept':
        return caseData.applicantDept;
      case 'supplierName':
        return caseData.supplierName;
      case 'supplierContact':
        return caseData.supplierContact;
      case 'supplierPhone':
        return caseData.supplierPhone;
      case 'supplierAddress':
        return caseData.supplierAddress;
      case 'reviewerName':
        return caseData.reviewerName;
      case 'procurementTrackingNo':
        return caseData.procurementTrackingNo;
      case 'deliveryDate':
        return caseData.deliveryDate;
      case 'acceptanceDate':
        return caseData.acceptanceDate;
      case 'acceptanceSummary':
        return caseData.acceptanceSummary;
      case 'totalAmount':
        return String(getEffectiveTotalAmount(caseData) || '');
      case 'invoiceNumber':
        return inv?.invoiceNumber || '';
      case 'invoiceDate':
        return inv?.issueDate || '';
      case 'invoiceSeller':
        return inv?.sellerName || caseData.supplierName || '';
      case 'invoiceAmount':
        return inv?.totalAmount ? String(inv.totalAmount) : '';
      default:
        return caseData.extraFields[key] || '';
    }
  }

  /**
   * Track 2 智能自感知补位：
   * 1. 先命中本地「站点经验库（LearnedFieldMapping）」填已知新字段；
   * 2. 若仍有空白的必填字段（如 1 万以上新页面字段或验收暂缺字段），唤醒通义千问决策补位；
   * 3. 高置信度动作自动执行并沉淀进站点经验库，低置信度/缺失项生成反问卡片推送给新人。
   */
  async fillRemainingFieldsWithAiAndExperience(params: {
    page: Page;
    system: LearnedFieldMapping['system'];
    stage: WorkflowStageId;
    caseData: CaseData;
    memoryProfile: UserMemoryProfile;
    learnedRules: LearnedBusinessRule[];
    includeScreenshot?: boolean;
  }): Promise<{
    logs: FieldFillLog[];
    questionsForUser: MissingFieldQuestion[];
    pageErrorDiagnosis?: string;
    detectedNewRuleHint?: string;
  }> {
    const logs: FieldFillLog[] = [];
    const snapshot = await this.scrapePageFormSnapshot(params.page);
    const savedMappings = this.db
      .listLearnedMappings(params.system)
      .filter((m) => m.pageSignature === snapshot.pageSignature);

    // 1. 先执行站点经验库命中
    for (const mapping of savedMappings) {
      const matchedField = snapshot.fields.find(
        (f) => f.label.includes(mapping.labelText) && !f.currentValue.trim()
      );
      if (!matchedField) continue;

      let value = '';
      if (mapping.valueSource === 'fixed') value = mapping.fixedValue || '';
      else if (mapping.valueSource === 'memory') {
        value =
          (params.memoryProfile as unknown as Record<string, string>)[mapping.memoryKey || ''] ||
          (params.memoryProfile.assetPrefs as unknown as Record<string, string>)[mapping.memoryKey || ''] ||
          '';
      } else {
        value = this.resolveSharedValue(mapping.valueSource, params.caseData);
      }

      if (!value && params.caseData.extraFields[mapping.labelText]) {
        value = params.caseData.extraFields[mapping.labelText];
      }
      if (!value) continue;

      const res = await this.fillByLabels(params.page, [mapping.labelText], value, { onlyIfEmpty: true });
      logs.push({
        label: mapping.labelText,
        value,
        status: res.ok ? 'filled' : res.skipped ? 'skipped' : 'failed',
        confidence: mapping.confidence,
        track: 'learned_mapping',
        reason: res.reason || '命中站点历史经验库',
      });
    }

    // 检查是否还存在未填的必填项，或页面有报错
    const refreshed = await this.scrapePageFormSnapshot(params.page);
    const remainingEmptyRequired = refreshed.fields.filter(
      (f) => f.required && !f.currentValue.trim()
    );

    if (remainingEmptyRequired.length === 0 && !refreshed.errorBannerText) {
      return { logs, questionsForUser: [] };
    }

    // 先检查 caseData.extraFields 里是否已有用户之前回答过的值
    const stillUnfilled: ScrapedFormField[] = [];
    for (const f of remainingEmptyRequired) {
      const cleanLbl = f.label.replace(/[*＊：:\s]/g, '');
      const knownVal = params.caseData.extraFields[cleanLbl] || params.caseData.extraFields[f.name];
      if (knownVal) {
        const res = await this.fillByLabels(params.page, [cleanLbl, f.label], knownVal);
        logs.push({
          label: cleanLbl,
          value: knownVal,
          status: res.ok ? 'filled' : 'failed',
          confidence: 'high',
          track: 'script',
          reason: '使用用户已补充字段',
        });
      } else {
        stillUnfilled.push(f);
      }
    }

    if (stillUnfilled.length === 0 && !refreshed.errorBannerText) {
      return { logs, questionsForUser: [] };
    }

    // 2. 唤醒通义千问页面自感知决策（统一复用跨全部子框架的敏感登录/密码页安全边界，绝不外发密码页截图或字段！）
    const isSensitivePage = await this.visualRescue.isSensitiveAuthPage(params.page);
    if (isSensitivePage) {
      return { logs, questionsForUser: [] };
    }
    let screenshotBase64: string | undefined;
    const shouldCaptureVisual =
      params.includeScreenshot ??
      (this.qwen.isConfigured() && this.db.getSettings().visualRescueEnabled !== false);
    if (!this.scope && shouldCaptureVisual && !params.page.isClosed()) {
      const buf = await params.page.screenshot({ type: 'png' }).catch(() => null);
      if (buf) screenshotBase64 = buf.toString('base64');
    }

    if (await this.visualRescue.isSensitiveAuthPage(params.page)) {
      return { logs, questionsForUser: [] };
    }
    const aiPlan = await this.qwen.planPageFormFill({
      stage: params.stage,
      snapshot: refreshed,
      caseData: params.caseData,
      memoryProfile: params.memoryProfile,
      learnedRules: params.learnedRules,
      screenshotBase64,
    });

    const questionsForUser: MissingFieldQuestion[] = [...aiPlan.questionsForUser];

    for (const act of aiPlan.actions) {
      if (act.action === 'skip' || !act.value) continue;
      if (act.confidence === 'low') {
        questionsForUser.push({
          fieldKey: act.label.replace(/[*＊：:\s]/g, ''),
          label: act.label,
          question: `页面必填项「${act.label}」AI 建议填「${act.value}」（置信度较低），请您确认或修改：`,
          defaultValue: act.value,
          required: true,
          stage: params.stage,
        });
        continue;
      }

      const res = await this.fillByLabels(params.page, [act.label], act.value, { onlyIfEmpty: true });
      logs.push({
        label: act.label,
        value: act.value,
        status: res.ok ? 'filled' : res.skipped ? 'skipped' : 'failed',
        confidence: act.confidence,
        track: 'ai',
        reason: act.reason,
      });

      // 高置信度 AI 映射自动沉淀到站点经验库，下次走 Track 1 秒填
      if (res.ok && act.confidence === 'high' && act.learnableMapping) {
        this.db.recordLearnedMapping({
          system: params.system,
          pageSignature: refreshed.pageSignature,
          labelText: act.label.replace(/[*＊：:\s]/g, ''),
          valueSource: act.learnableMapping.valueSource,
          fixedValue: act.learnableMapping.fixedValue,
          memoryKey: act.learnableMapping.memoryKey,
          confidence: 'high',
        });
      }
    }

    // 如果无 API Key 且仍有未填必填项，自动根据页面 DOM 生成极简反问卡片（带页面真实下拉选项！）
    if (!aiPlan.usedLlm && stillUnfilled.length > 0) {
      for (const f of stillUnfilled) {
        const cleanLbl = f.label.replace(/[*＊：:\s]/g, '') || f.name || f.fieldId;
        questionsForUser.push({
          fieldKey: cleanLbl,
          label: cleanLbl,
          question: `当前页面必填项「${cleanLbl}」需要补充，请选择或填写：`,
          options: f.options && f.options.length > 0 ? f.options : undefined,
          required: true,
          stage: params.stage,
        });
      }
    }

    return {
      logs,
      questionsForUser,
      pageErrorDiagnosis: aiPlan.pageErrorDiagnosis,
      detectedNewRuleHint: aiPlan.detectedNewRuleHint,
    };
  }
}
