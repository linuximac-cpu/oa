import { Frame, Page } from 'playwright-core';
import {
  CaseData,
  getEffectiveTotalAmount,
  LearnedBusinessRule,
  LearnedFieldMapping,
  MissingFieldQuestion,
  SharedFieldKey,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../packages/core';
import { PageFormSnapshot, QwenClient, ScrapedFormField } from '../llm/qwenClient';
import { LocalDb } from '../store/localDb';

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
 * - Track 2：页面结构自采集 + 站点经验库命中 + 通义千问决策补位，并将高置信度映射沉淀到本地经验库。
 */
export class PageAgent {
  constructor(
    private readonly db: LocalDb,
    private readonly qwen: QwenClient
  ) {}

  private getActiveFrames(page: Page): Frame[] {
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
          ({ labels, val, exclude, onlyIfEmpty }) => {
            const norm = (s: string) => s.replace(/[：:*＊\s()（）]+/g, '').toLowerCase();
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const getLabelFor = (ctrl: HTMLElement): string => {
              const parts: string[] = [];
              const id = ctrl.getAttribute('id');
              if (id) {
                const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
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
              const formItem = ctrl.closest('.el-form-item, .form-group, .ant-form-item, .field-row, tr, div');
              if (formItem) {
                const lblEl = formItem.querySelector('label, th, .label, .el-form-item__label');
                if (lblEl?.textContent) parts.push(lblEl.textContent);
              }
              return parts.join(' ').trim();
            };

            const controls = Array.from(
              document.querySelectorAll<HTMLElement>(
                'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]'
              )
            ).filter((el) => isVis(el) && !(el as HTMLInputElement).disabled && !(el as HTMLInputElement).readOnly);

            const normTargets = labels.map(norm);
            const normExclude = (exclude || []).map(norm);

            let best: { el: HTMLElement; score: number } | null = null;
            for (const el of controls) {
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
              return { found: true, ok: true };
            }

            if (el.getAttribute('contenteditable') === 'true') {
              if (onlyIfEmpty && (el.innerText || '').trim() !== '') {
                return { found: true, ok: false, skipped: true, reason: '正文已有值' };
              }
              el.focus();
              el.innerText = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
              return { found: true, ok: true };
            }

            return { found: true, ok: false, reason: '不支持的控件类型' };
          },
          {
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
          ({ labels, exclude }) => {
            const norm = (s: string) => s.replace(/[：:*＊\s()（）]+/g, '').toLowerCase();
            const normTargets = labels.map(norm);
            const normExclude = (exclude || []).map(norm);

            // 1. 尝试读取控件值
            const controls = Array.from(
              document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
                'input:not([type="hidden"]):not([type="file"]), textarea, select'
              )
            );
            for (const ctrl of controls) {
              const td = ctrl.closest('td');
              const prevTxt = td?.previousElementSibling?.textContent || '';
              const formLbl =
                ctrl.closest('.el-form-item, .form-group, tr, div')?.querySelector('label, th')?.textContent || '';
              const nLbl = norm(`${prevTxt} ${formLbl} ${ctrl.getAttribute('aria-label') || ''}`);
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
            const tds = Array.from(document.querySelectorAll<HTMLElement>('td, th'));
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
          { labels: candidates, exclude: options.excludeKeywords || [] }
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
  ): Promise<{ ok: boolean; reason?: string }> {
    if (filePaths.length === 0) return { ok: false, reason: '文件列表为空' };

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

  /**
   * 跨 Frame 点击文本匹配的按钮/链接/菜单项（兼容 span / div / li 菜单与图标按钮）
   */
  async clickByTexts(page: Page, texts: string[]): Promise<boolean> {
    for (const frame of this.getActiveFrames(page)) {
      const clicked = await frame
        .evaluate((candidates: string[]) => {
          const isVis = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          const els = Array.from(
            document.querySelectorAll<HTMLElement>(
              'button, input[type="button"], input[type="submit"], a, [role="button"], .el-button, span, li, div[onclick]'
            )
          ).filter((el) => isVis(el) && !(el as HTMLButtonElement).disabled);

          for (const txt of candidates) {
            const clean = txt.replace(/\s+/g, '');
            const exact = els.filter(
              (el) => (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '') === clean
            );
            if (exact.length > 0) {
              exact.sort((a, b) => a.children.length - b.children.length);
              exact[0].click();
              return true;
            }
            const fuzzy = els.filter((el) => {
              const t = (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '');
              return t.includes(clean) && t.length <= clean.length + 14;
            });
            if (fuzzy.length > 0) {
              fuzzy.sort((a, b) => a.children.length - b.children.length);
              fuzzy[0].click();
              return true;
            }
          }
          return false;
        }, texts)
        .catch(() => false);
      if (clicked) return true;
    }
    return false;
  }

  /**
   * 致远 OA 分支/选人弹窗自动识别与点选器：
   * 检测发送或「流程回到发起人」时弹出的分支选择/选人模态框或独立弹窗，
   * 根据预填的「部门副职 / 部门主管 / 会签岗 / 分管校领导 / 院长 / 书记 / 空节点」自动点选并确认。
   */
  async handleSeeyonBranchOrPersonDialog(
    page: Page,
    preferredNames: string[],
    allowEmptyNode: boolean
  ): Promise<{ dialogFound: boolean; resolved: boolean; dialogText?: string }> {
    const candidatePages = [
      ...page.context().pages().filter((p) => !p.isClosed() && p !== page),
      page,
    ];

    for (const p of candidatePages) {
      for (const frame of this.getActiveFrames(p)) {
        const res = await frame
          .evaluate(
            ({ names, allowEmpty }) => {
              const isVis = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                const st = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              };

              // 优先锁定页面上当前可见的模态弹窗容器，避免误点背景表单工具栏上的「发送」按钮
              const modalSelectors =
                '[role="dialog"], .dialog, .modal, .layui-layer, .el-dialog, .ant-modal, .seeyon-dialog, .common_dialog_box, .ui-dialog';
              const visibleModals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(isVis);
              const modalPattern =
                /选择分支|分支选择|选择人员|审批人员|选择节点|空节点|下一节点|部门主管|会签岗|流程分支/;

              const matchedModal = visibleModals.find((m) => modalPattern.test(m.innerText || ''));
              const scopeRoot: HTMLElement | Document = matchedModal || document;
              const scopeTxt = (
                matchedModal ? matchedModal.innerText : document.body?.innerText || ''
              ).slice(0, 2000);

              // 若没有显式模态框，仅在独立弹窗/iframe 自身文本明显属于分支选人页时触发
              const looksLikeWorkflowModal = Boolean(matchedModal) || modalPattern.test(scopeTxt);
              if (!looksLikeWorkflowModal) return { dialogFound: false, resolved: false };

              const targets = [...names.filter(Boolean), ...(allowEmpty ? ['空节点'] : [])];
              let picked = false;

              // 1. 尝试勾选单选/复选分支或节点名称（优先最内层精确节点）
              const labels = Array.from(scopeRoot.querySelectorAll<HTMLElement>('label, li, tr, div, span')).filter(isVis);
              for (const target of targets) {
                const hits = labels.filter((el) => {
                  const t = (el.innerText || '').replace(/\s+/g, '');
                  return t.includes(target) && t.length <= 45;
                });
                hits.sort((a, b) => a.children.length - b.children.length);
                const hit = hits[0];
                if (hit) {
                  const input =
                    hit.querySelector<HTMLInputElement>('input[type="radio"], input[type="checkbox"]') ||
                    hit.closest('label,tr,li,div')?.querySelector<HTMLInputElement>('input[type="radio"], input[type="checkbox"]');
                  if (input) input.click();
                  else hit.click();
                  picked = true;
                  break;
                }
              }

              // 2. 若有选人搜索框，填入目标人名
              if (!picked && names[0]) {
                const searchInput = Array.from(scopeRoot.querySelectorAll<HTMLInputElement>('input[type="text"]')).find(
                  (el) => isVis(el) && /搜索|姓名|人员|查找/.test(`${el.placeholder} ${el.name} ${el.id}`)
                );
                if (searchInput) {
                  searchInput.value = names[0];
                  searchInput.dispatchEvent(new Event('input', { bubbles: true }));
                  picked = true;
                }
              }

              if (picked) {
                // 严格按优先级点击弹窗确认按钮：确定 > 确认 > 提交 > 发送，杜绝误点背景栏「发送」
                const btnPool = Array.from(
                  scopeRoot.querySelectorAll<HTMLElement>('button, input[type="button"], input[type="submit"], a')
                ).filter((el) => isVis(el) && !(el as HTMLButtonElement).disabled);
                const priorityLabels = ['确定', '确认', '提交', '发送'];
                let confirmBtn: HTMLElement | undefined;
                for (const lbl of priorityLabels) {
                  confirmBtn = btnPool.find(
                    (el) => (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '') === lbl
                  );
                  if (confirmBtn) break;
                }
                if (confirmBtn) confirmBtn.click();
              }

              return { dialogFound: true, resolved: picked, dialogText: scopeTxt.slice(0, 300) };
            },
            { names: preferredNames, allowEmpty: allowEmptyNode }
          )
          .catch(() => ({ dialogFound: false, resolved: false }));

        if (res.dialogFound) {
          await p.bringToFront().catch(() => {});
          return res;
        }
      }
    }
    return { dialogFound: false, resolved: false };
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
        .evaluate((frameUrl: string) => {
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
              const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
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
            document.querySelectorAll<HTMLElement>(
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
            document.querySelectorAll<HTMLElement>('button, input[type="submit"], input[type="button"], a.btn')
          )
            .filter((el) => isVis(el))
            .map((el, i) => ({
              text: (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim(),
              selector: el.id ? `#${CSS.escape(el.id)}` : `btn_${i}`,
            }))
            .filter((b) => b.text.length > 0 && b.text.length <= 24)
            .slice(0, 30);

          const fileInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]')).map(
            (el, i) => ({
              label: (el.closest('td,div,tr')?.textContent || el.name || `文件上传${i + 1}`)
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 40),
              selector: el.id ? `#${CSS.escape(el.id)}` : `input[type="file"]`,
              accept: el.accept || undefined,
            })
          );

          const errEl = document.querySelector<HTMLElement>(
            '.error, .alert-danger, .el-message--error, .ant-message-error, [role="alert"]'
          );
          const errText = errEl && isVis(errEl) ? (errEl.innerText || '').trim() : '';
          const textSnippet = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 800);

          return { fields, buttons, fileInputs, errText, textSnippet };
        }, frame.url())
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

    // 2. 唤醒通义千问页面自感知决策
    let screenshotBase64: string | undefined;
    if (params.includeScreenshot) {
      const buf = await params.page.screenshot({ type: 'png' }).catch(() => null);
      if (buf) screenshotBase64 = buf.toString('base64');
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
