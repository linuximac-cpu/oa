import { Page } from 'playwright-core';
import {
  AttachmentMeta,
  AutonomyLevel,
  calcFinanceDocPageCount,
  calcWarrantyDate,
  CaseData,
  EnhancedWorkflowPlan,
  formatBeijingDate,
  getEffectiveTotalAmount,
  LearnedBusinessRule,
  MissingFieldQuestion,
  normalizeOaFlow,
  PendingInteraction,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../../packages/core';
import { ArchiveManager } from '../../store/archiveManager';
import { LocalDb } from '../../store/localDb';
import { FieldFillLog, PageAgent } from '../pageAgent';
import { SessionManager } from '../sessionManager';

export interface PlaybookContext {
  db: LocalDb;
  archive: ArchiveManager;
  session: SessionManager;
  agent: PageAgent;
  caseData: CaseData;
  plan: EnhancedWorkflowPlan;
  memory: UserMemoryProfile;
  learnedRules: LearnedBusinessRule[];
  submitPolicy: AutonomyLevel;
  log: (level: 'info' | 'warn' | 'error' | 'success', track: 'rule' | 'script' | 'ai' | 'session', message: string, screenshotPath?: string) => void;
}

export interface PlaybookStageResult {
  outcome:
    | 'submitted_awaiting_approval'
    | 'completed'
    | 'needs_submit_confirm'
    | 'needs_input'
    | 'needs_offline_files'
    | 'needs_captcha'
    | 'needs_manual_approver'
    | 'error';
  message: string;
  updatedCase?: Partial<CaseData>;
  pendingInteraction?: PendingInteraction;
  fillLogs?: FieldFillLog[];
  screenshotPath?: string;
  teachContext?: {
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    intentLabel: string;
  };
}

function shouldSilentSubmit(
  policy: AutonomyLevel,
  stage: WorkflowStageId,
  plan: EnhancedWorkflowPlan,
  fillLogs: FieldFillLog[],
  warnings: string[],
  opts?: {
    minFilledCount?: number;
    requiredFilledLabels?: string[];
  }
): boolean {
  if (plan.forceConfirmStages.includes(stage)) return false;
  if (policy === 'L3_confirm') return false;
  const filledLogs = fillLogs.filter((l) => l.status === 'filled');
  const minRequired = opts?.minFilledCount ?? 1;
  if (filledLogs.length < minRequired) return false;
  if (opts?.requiredFilledLabels && opts.requiredFilledLabels.length > 0) {
    const filledSet = new Set(filledLogs.map((l) => l.label));
    if (opts.requiredFilledLabels.some((reqLbl) => !filledSet.has(reqLbl))) {
      return false;
    }
  }
  const hasUncertain = fillLogs.some((l) => l.status === 'failed' || l.confidence !== 'high');
  if (policy === 'L1_silent') return !hasUncertain && warnings.length === 0;
  // L2_conditional：核心必填项真实填报达标、无真实写入失败、无中低置信度猜测、无告警且金额 < 1万时才允许静默提交
  return !hasUncertain && warnings.length === 0 && plan.budgetTier === 'under_10k';
}

const safeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function buildVerificationPatch(
  existing: CaseData['stageVerification'],
  stage: WorkflowStageId,
  summary: string
): CaseData['stageVerification'] {
  return {
    ...(existing || {}),
    [stage]: {
      verified: true,
      summary,
      verifiedAt: new Date().toISOString(),
    },
  };
}

function buildPersonVars(names: string[], extra?: Record<string, string>): Record<string, string> {
  const vars: Record<string, string> = { ...(extra || {}) };
  names.forEach((n, idx) => {
    if (n.trim()) vars[`person_${idx}`] = n.trim();
  });
  if (names.length > 0) vars.personsAll = names.join('、');
  return vars;
}

function makeVisualLogger(ctx: PlaybookContext) {
  return (level: 'info' | 'warn' | 'success' | 'error', msg: string) => {
    ctx.log(level, 'ai', msg);
  };
}

/**
 * 跨全部活动 frame 检测页面是否存在可见的校验失败 / 提交报错提示条
 */
async function detectPageValidationError(page: Page): Promise<string> {
  if (page.isClosed()) return '';
  for (const frame of page.frames().filter((f) => !f.isDetached())) {
    const err = await frame
      .evaluate(() => {
        const isVis = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
        };
        const selectors = [
          '.el-message--error',
          '.el-form-item__error',
          '.ant-message-error',
          '.ant-form-item-explain-error',
          '.alert-danger',
          '.msg_box_error',
          '.seeyon-error',
          '.dialog_box_error',
          '[role="alert"]',
        ].join(', ');
        const nodes = Array.from(document.querySelectorAll<HTMLElement>(selectors)).filter(isVis);
        for (const n of nodes) {
          const t = (n.innerText || '').replace(/\s+/g, ' ').trim();
          if (t && t.length <= 140) return t;
        }
        const body = document.body?.innerText || '';
        const m = body.match(/(提交失败[^\n]{0,40}|保存失败[^\n]{0,40}|发送失败[^\n]{0,40}|校验失败[^\n]{0,40}|不能为空[^\n]{0,20})/);
        return m ? m[1].trim() : '';
      })
      .catch(() => '');
    if (err) return err;
  }
  return '';
}

/**
 * 「结果核验驱动」动作执行器（v1.2.0 核心引擎闭环）：
 * 1. 先执行常规精准点击；
 * 2. 若配置了客观后置结果校验 `verify`，即使常规点击返回 true，也必须通过 `verify()` 轮询才算成功；
 * 3. 常规点击失败或后置结果未达成（假阳性误点）时，强制唤醒「站点经验库 0 Token 回放 → 通义千问视觉读屏自愈」，
 *    并把同一个 `verify` 传给 `verifySuccess`，只有真正核验达成才允许沉淀进经验库并返回 `ok: true`！
 */
async function actAndVerifyOrRescue(
  ctx: PlaybookContext,
  page: Page,
  texts: string[],
  cfg: {
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    intentLabel: string;
    goalDescription: string;
    expectCloseOnSuccess?: boolean;
    variables?: Record<string, string>;
    clickOptions?: { exactOnly?: boolean; interactiveOnly?: boolean };
    verify?: (targetPage: Page) => Promise<boolean>;
    postClickWaitMs?: number;
  }
): Promise<{ ok: boolean; via: 'script' | 'learned_experience' | 'qwen_vl_rescue' | 'none'; reason?: string }> {
  const pollVerify = async (rounds = 3, delayMs = 350): Promise<boolean> => {
    if (!cfg.verify) return true;
    for (let i = 0; i < rounds; i++) {
      if (page.isClosed()) return Boolean(cfg.expectCloseOnSuccess);
      const passed = await cfg.verify(page).catch(() => false);
      if (passed) return true;
      if (i < rounds - 1) await safeSleep(delayMs);
    }
    return false;
  };

  const clicked = await ctx.agent.clickByTexts(page, texts, cfg.clickOptions).catch(() => false);
  if (clicked) {
    await safeSleep(cfg.postClickWaitMs ?? 450);
    if (page.isClosed()) {
      return cfg.expectCloseOnSuccess
        ? { ok: true, via: 'script' }
        : { ok: false, via: 'none', reason: '点击后页面意外关闭' };
    }
    if (!cfg.verify) {
      return { ok: true, via: 'script' };
    }
    if (await pollVerify(4, 380)) {
      return { ok: true, via: 'script' };
    }
    ctx.log(
      'warn',
      'ai',
      `常规脚本虽点击了「${texts[0]}」，但客观结果核验未通过（疑似误点或未触发跳转），立即唤醒视觉读屏自愈纠偏...`
    );
  } else if (page.isClosed() && cfg.expectCloseOnSuccess) {
    return { ok: true, via: 'script' };
  }

  const failureContext = clicked
    ? `常规脚本虽点击了候选按钮（${texts.join(' / ')}），但点击后预期业务结果未达成，请核对当前画面并点击真正有效的目标控件`
    : `常规脚本未找到匹配的可点击按钮（期望：${texts.join(' / ')}）`;

  const res = await ctx.agent.rescueOrReplayUi({
    page,
    system: cfg.system,
    intentKey: cfg.intentKey,
    intentLabel: cfg.intentLabel,
    goalDescription: cfg.goalDescription,
    failureContext,
    variables: cfg.variables,
    expectCloseOnSuccess: cfg.expectCloseOnSuccess,
    verifySuccess: cfg.verify,
    onLog: makeVisualLogger(ctx),
  });

  if (res.ok) {
    return { ok: true, via: res.via };
  }
  if (page.isClosed() && cfg.expectCloseOnSuccess) {
    return { ok: true, via: res.via };
  }
  return {
    ok: false,
    via: res.via,
    reason: res.reason || failureContext,
  };
}

async function captureScreenshot(ctx: PlaybookContext, page: Page, stage: WorkflowStageId, label: string): Promise<string | undefined> {
  if (page.isClosed()) return undefined;
  const buf = await page.screenshot({ type: 'png', fullPage: false }).catch(() => null);
  if (!buf) return undefined;
  return ctx.archive.saveStepScreenshot(ctx.caseData, stage, label, buf);
}

/**
 * 从事项名称/OA标题提取多组高区分度匹配关键词（自动去除「请示报告文件传阅单-」「信息工程学院关于」「的请示报告」等通用前后缀，
 * 兼顾致远表格中被省略号截断的标题与完整标题）。
 */
function buildOaMatchKeys(caseData: CaseData): string[] {
  const candidates: string[] = [];
  const rawOaTitle = (caseData.oaTitle || '').replace(/^请示报告文件传阅单[-－—]?/, '').trim();
  const rawProj = (caseData.projectName || '').trim();
  const rawShort = (caseData.shortName || '').trim();

  const pushKey = (k: string) => {
    const clean = k.replace(/\s+/g, '').trim();
    if (clean.length >= 4 && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  // 提取「关于...的请示报告」中间最具区分度的核心短语
  const aboutMatch = rawOaTitle.match(/关于(.+?)(?:的请示报告|请示报告|的请示|请示)?$/);
  if (aboutMatch?.[1]) {
    const core = aboutMatch[1].trim();
    pushKey(core);
    if (core.length > 12) pushKey(core.slice(0, 12));
    if (core.length > 8) pushKey(core.slice(0, 8));
  }

  if (rawOaTitle) {
    pushKey(rawOaTitle);
    if (rawOaTitle.length > 16) pushKey(rawOaTitle.slice(0, 16));
    if (rawOaTitle.length > 12) pushKey(rawOaTitle.slice(0, 12));
  }
  if (rawProj) {
    pushKey(rawProj);
    if (rawProj.length > 12) pushKey(rawProj.slice(0, 12));
  }
  if (rawShort) {
    pushKey(rawShort);
  }
  return candidates;
}

/**
 * 确保致远 OA 主窗口回到「我的工作 / 待办工作 / 我的模板」所在首页。
 * 兼容顶部栏无「个人空间」文字、仅显示指南针/主页图标的致远 A8 门户（必要时直接回跳已记录的 OA 首页 URL）。
 */
async function ensureOaMainOnHome(ctx: PlaybookContext, oaMain: Page): Promise<boolean> {
  if (!oaMain || oaMain.isClosed()) return false;

  const checkHome = async (): Promise<boolean> => {
    for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
      const hasHome = await frame
        .evaluate(() => {
          const txt = document.body?.innerText || '';
          return (
            (txt.includes('我的工作') && (txt.includes('待办工作') || txt.includes('跟踪事项'))) ||
            txt.includes('我的模板')
          );
        })
        .catch(() => false);
      if (hasHome) return true;
    }
    return false;
  };

  if (await checkHome()) return true;

  // 1. 尝试点击「个人空间 / 首页 / 空间图标」
  const clickedText = await ctx.agent.clickByTexts(oaMain, ['个人空间', '首页', '工作台']).catch(() => false);
  if (!clickedText) {
    await oaMain
      .evaluate(() => {
        const homeIcon = document.querySelector<HTMLElement>(
          '[title*="个人空间"], [title*="首页"], [title*="空间"], .portal_home, .home_icon, .vportal_home, #home_btn'
        );
        if (homeIcon) homeIcon.click();
      })
      .catch(() => {});
  }
  await safeSleep(750);
  if (await checkHome()) return true;

  // 2. 仅针对致远多页主框架（seeyon），当顶部栏仅有图标且无法直接识别时，才回跳已保存的 OA 主页地址（绝不误刷新简单单页 OA）
  const curUrl = oaMain.url() || '';
  const savedHomeUrl = ctx.session.getSystemHomeUrl('oa');
  if (savedHomeUrl && /seeyon/i.test(curUrl) && !oaMain.isClosed()) {
    await oaMain.goto(savedHomeUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    await safeSleep(900);
    if (await checkHome()) return true;
  }

  return false;
}

/**
 * 检测当前致远 OA 主窗口是否已经展示「已发事项」真实列表（含「当前待办人 / 发起时间 / 标题」列）
 */
async function isOaSentListVisible(oaMain: Page): Promise<boolean> {
  if (!oaMain || oaMain.isClosed()) return false;
  for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
    const ok = await frame
      .evaluate(() => {
        const txt = document.body?.innerText || '';
        const hasHeader = /当前待办人/.test(txt) && (/发起时间|标题/.test(txt));
        const hasSentWord = /已发事项/.test(txt);
        return hasSentWord && hasHeader;
      })
      .catch(() => false);
    if (ok) return true;
  }
  return false;
}

/**
 * 扫描致远 OA「协同工作 → 已发事项」（支持主文档与嵌套 iframe，同时检查文本与 HTML title 属性防截断）：
 * 1. 先采用 Playwright 原生 hover 展开「协同工作」下拉再点「已发事项」（杜绝 mouseover+click 同帧把下拉菜单关掉）；
 * 2. 强校验 `isOaSentListVisible()` 是否真正进入「已发事项」表格，未进入时自动唤醒通义千问视觉自愈（`oa.open_sent_list`）并沉淀站点经验库；
 * 3. 行匹配优先匹配已采集的 `oaAffairId`，其次优先匹配发起时间不早于本事项创建的最新记录，防同名历史旧单串行误判！
 */
async function inspectOaSentList(
  ctx: PlaybookContext,
  oaMain: Page,
  keysOrTitle: string | string[],
  options?: { affairId?: string; allowVisualRescue?: boolean }
): Promise<{ found: boolean; finished: boolean; currentApprover: string; affairId?: string; sentListOpened: boolean }> {
  if (!oaMain || oaMain.isClosed()) {
    return { found: false, finished: false, currentApprover: '', sentListOpened: false };
  }
  const keys = (Array.isArray(keysOrTitle) ? keysOrTitle : [keysOrTitle])
    .map((k) => k.replace(/^请示报告文件传阅单[-－—]?/, '').replace(/\s+/g, '').trim())
    .filter((k) => k.length >= 4);
  if (keys.length === 0) return { found: false, finished: false, currentApprover: '', sentListOpened: false };

  const alreadyVisible = await isOaSentListVisible(oaMain);
  let sentListOpened = alreadyVisible;

  if (alreadyVisible) {
    // 已在「已发事项」页时，再点一次「已发事项」标签主动触发刷新，确保抓到最新审批进度
    await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true }).catch(() => false);
    await safeSleep(550);
  } else {
    // 路径 1：直接点击页面可见的「已发事项」标签/菜单
    let clickedSent = await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true }).catch(() => false);

    // 路径 2：先用 Playwright 原生 hover 悬停顶部「协同工作」展开悬停菜单（不要立刻 click 把悬停菜单关掉！）
    if (!clickedSent) {
      for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
        const coopLoc = frame
          .locator('a, span, div, li, button')
          .filter({ hasText: /^\s*协同工作\s*$/ })
          .first();
        const visible = await coopLoc.isVisible().catch(() => false);
        if (!visible) continue;
        await coopLoc.hover({ timeout: 2500 }).catch(() => {});
        await safeSleep(550);
        clickedSent = await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true }).catch(() => false);
        if (clickedSent) break;

        // 路径 3：若悬停无下拉（需点击进入「协同工作」子界面再选「已发事项」），则点击并轮询等待子导航渲染
        await coopLoc.click({ timeout: 2500 }).catch(() => {});
        for (let attempt = 0; attempt < 6; attempt++) {
          await safeSleep(450);
          if (await isOaSentListVisible(oaMain)) {
            sentListOpened = true;
            clickedSent = true;
            break;
          }
          clickedSent = await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true }).catch(() => false);
          if (clickedSent) break;
        }
        if (clickedSent || sentListOpened) break;
      }
    }

    if (clickedSent && !sentListOpened) {
      await safeSleep(500);
      for (let w = 0; w < 6; w++) {
        if (await isOaSentListVisible(oaMain)) {
          sentListOpened = true;
          break;
        }
        await safeSleep(450);
      }
    }
  }

  // 路径 4（结果核验驱动自愈）：若是致远多页框架（或存在「协同工作」导航）但仍未真正打开「已发事项」表格，立刻唤醒视觉自愈纠偏并沉淀！
  if (!sentListOpened && options?.allowVisualRescue !== false && !oaMain.isClosed()) {
    const looksLikeSeeyonPortal = await (async () => {
      if (/seeyon/i.test(oaMain.url() || '')) return true;
      for (const f of oaMain.frames().filter((fr) => !fr.isDetached())) {
        const hasNav = await f
          .evaluate(() => /协同工作|我的工作|个人空间/.test(document.body?.innerText || ''))
          .catch(() => false);
        if (hasNav) return true;
      }
      return false;
    })();

    if (looksLikeSeeyonPortal) {
      ctx.log('warn', 'ai', '常规脚本未能打开致远 OA「协同工作 → 已发事项」列表，唤醒视觉读屏自愈纠偏并沉淀路径...');
      const rescueSent = await ctx.agent.rescueOrReplayUi({
        page: oaMain,
        system: 'oa',
        intentKey: 'oa.open_sent_list',
        intentLabel: '致远 OA 进入「协同工作 → 已发事项」列表',
        goalDescription:
          '在致远 OA 主界面通过顶部菜单「协同工作」或左侧导航点击进入「已发事项」列表页面，使屏幕显示包含「标题」「发起时间」「当前待办人」三列的已发事项表格。',
        failureContext: '常规脚本尝试点击协同工作/已发事项后，页面仍未出现包含「当前待办人」列的已发事项列表',
        verifySuccess: (p) => isOaSentListVisible(p),
        onLog: makeVisualLogger(ctx),
      });
      if (rescueSent.ok) {
        sentListOpened = await isOaSentListVisible(oaMain);
        await safeSleep(450);
      }
    }
  }

  const preferredAffairId = options?.affairId || ctx.caseData.oaAffairId || '';
  const minDateStr = (() => {
    try {
      const created = ctx.caseData.createdAt ? new Date(ctx.caseData.createdAt) : null;
      if (!created || Number.isNaN(created.getTime())) return '';
      // 允许 1 天容差，过滤数天前的同名历史旧单
      const threshold = new Date(created.getTime() - 24 * 60 * 60 * 1000);
      return formatBeijingDate(threshold);
    } catch {
      return '';
    }
  })();

  for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
    const res = await frame
      .evaluate(
        ({ matchKeys, affairIdHint, minDate }) => {
          const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .oa-item, .list-row'));
          const rowCombinedText = (el: HTMLElement): string => {
            const titles = Array.from(el.querySelectorAll<HTMLElement>('[title], [data-title]'))
              .map((c) => `${c.getAttribute('title') || ''} ${c.getAttribute('data-title') || ''}`)
              .join(' ');
            return `${el.innerText || el.textContent || ''} ${el.getAttribute('title') || ''} ${titles}`.replace(/\s+/g, ' ');
          };

          const matchedRows = rows.filter((r) => {
            if (r.closest('thead')) return false;
            const combined = rowCombinedText(r).replace(/\s+/g, '');
            if (!combined || combined.length > 800) return false;
            return matchKeys.some((k) => combined.includes(k));
          });

          let hit: HTMLElement | undefined;
          if (matchedRows.length > 0) {
            // 1. 优先精确匹配已记录的 affairId
            if (affairIdHint) {
              hit = matchedRows.find((r) => (r.innerHTML || '').includes(affairIdHint));
            }
            // 2. 其次优先匹配发起时间 >= 事项创建日-1天 的最新行，防止旧测试单串行
            if (!hit && minDate && matchedRows.length > 1) {
              hit = matchedRows.find((r) => {
                const dm = rowCombinedText(r).match(/(20\d{2}-\d{2}-\d{2})/);
                return Boolean(dm && dm[1] >= minDate);
              });
            }
            // 3. 默认取列表最顶部最新匹配行
            if (!hit) hit = matchedRows[0];
          }

          if (hit) {
            const fullTxt = rowCombinedText(hit).trim();
            const finished = /已结束|已办结|已通过|审批完结/.test(fullTxt);
            let approver = '';
            const cells = Array.from(hit.querySelectorAll<HTMLElement>('td'));
            if (cells.length >= 3) {
              const table = hit.closest('table');
              const headers = table ? Array.from(table.querySelectorAll<HTMLElement>('th, thead td')) : [];
              const apIdx = headers.findIndex((h) => /当前待办人|待办人|状态/.test(h.innerText || ''));
              if (apIdx >= 0 && cells[apIdx]) {
                approver = (cells[apIdx].innerText || cells[apIdx].getAttribute('title') || '').trim();
              } else {
                for (const c of cells.slice(1)) {
                  const ct = (c.innerText || '').trim();
                  const isTitleCell = matchKeys.some((k) => `${ct} ${c.getAttribute('title') || ''}`.replace(/\s+/g, '').includes(k));
                  if (ct && ct.length <= 20 && !isTitleCell && !/^\d{4}-\d{2}-\d{2}/.test(ct)) {
                    approver = ct;
                    break;
                  }
                }
              }
            }
            if (!approver && finished) approver = '已结束';

            const rawHtml = hit.innerHTML || '';
            const affairMatch = rawHtml.match(/affairId=([-\d]+)/i);
            return { found: true, finished, currentApprover: approver, affairId: affairMatch?.[1] };
          }
          // 兼容简单单页测试环境（无 table 行但正文出现「已办结/已通过」）
          if (/已办结|已通过|审批完结/.test(document.body?.innerText || '')) {
            return { found: true, finished: true, currentApprover: '已结束', affairId: undefined };
          }
          return null;
        },
        { matchKeys: keys, affairIdHint: preferredAffairId, minDate: minDateStr }
      )
      .catch(() => null);
    if (res) return { ...res, sentListOpened };
  }

  return { found: false, finished: false, currentApprover: '', sentListOpened };
}

/**
 * 扫描致远 OA 首页「我的工作 → 待办工作」（及协同工作 → 待办事项）中是否存在与本事项匹配的回流待办条目
 * （严防把「已发事项」误判为待办，且支持 HTML title 属性匹配防截断）。
 */
async function hasMatchingTodoInOaMain(oaMain: Page, matchKeys: string[]): Promise<boolean> {
  if (!oaMain || oaMain.isClosed() || matchKeys.length === 0) return false;
  for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
    const hit = await frame
      .evaluate((keys: string[]) => {
        const bodyTxt = document.body?.innerText || '';
        // 排除「已发事项」表格 frame（已发事项带有「当前待办人」列）
        if (/已发事项/.test(bodyTxt) && /当前待办人/.test(bodyTxt) && !/我的工作/.test(bodyTxt)) {
          return false;
        }
        if (!/待办工作|待办事项|我的工作|发起者/.test(bodyTxt)) return false;

        const rows = Array.from(
          document.querySelectorAll<HTMLElement>('tr, li, a, .oa-item, .list-row, [onclick], div, span, p')
        );
        return rows.some((r) => {
          const rect = r.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0 || rect.height > 110) return false;
          if (r.children.length > 8) return false;
          const t = (r.innerText || '').replace(/\s+/g, '');
          const titleAttr = (r.getAttribute('title') || '').replace(/\s+/g, '');
          const combined = `${t} ${titleAttr}`;
          if (!combined.trim() || t.length > 160) return false;
          if (/已结束|已办结|已通过|审批完结/.test(combined)) return false;
          return keys.some((k) => combined.includes(k));
        });
      }, matchKeys)
      .catch(() => false);
    if (hit) return true;
  }
  return false;
}

/**
 * 处理已打开的致远 OA 回流待办弹窗（method=summary&openFrom=listPending）：
 * - 若预设了「加签人员」（如李晋）且尚未完成加签 → 自动执行加签（1人选串发+勾选流程回到我；多人选并发）并点击「提交」；
 * - 若未设加签或已完成加签二次回流 → 直接点击「提交」，按弹窗实际出现的节点自动勾选「会签岗 / 分管校领导 / 院长 / 书记 / 空节点」推送，
 *   并如实回传本次实际处理的节点（空节点跳过时绝不把状态倒写回会签岗人员！）。
 */
async function handleReturnedOaTodoPopup(
  ctx: PlaybookContext,
  todoPopup: Page
): Promise<{
  handled: boolean;
  handledEmptyNode?: boolean;
  addSignDone?: boolean;
  needsManual?: boolean;
  currentApprover?: string;
  affairId?: string;
  stageNote?: string;
  message: string;
}> {
  if (!todoPopup || todoPopup.isClosed()) {
    return { handled: false, message: '回流待办弹窗已关闭' };
  }

  await todoPopup.bringToFront().catch(() => {});
  await safeSleep(500);

  const urlAffairMatch = todoPopup.url().match(/[?&]affairId=([-\d]+)/i);
  const affairId = urlAffairMatch?.[1] || ctx.caseData.oaAffairId;

  const rawFlow = ctx.caseData.oaFlow || ctx.memory.defaultOaFlow;
  const flow = rawFlow ? normalizeOaFlow(rawFlow) : undefined;
  const addSignNames = flow?.addSignNames || [];

  // 检查页面「部门意见 / 意见」区域：如果所有预设加签人已经签过意见，则视为已完成加签（即使此前重启过软件也不重复加签！）
  let alreadySignedByAddSigners = false;
  if (addSignNames.length > 0 && !ctx.caseData.oaAddSignDone) {
    let allText = '';
    for (const f of todoPopup.frames().filter((fr) => !fr.isDetached())) {
      allText += '\n' + (await f.evaluate(() => document.body?.innerText || '').catch(() => ''));
    }
    alreadySignedByAddSigners = addSignNames.every((name) => {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\[\\s*${esc}\\s+20\\d{2}-|${esc}\\s+20\\d{2}-\\d{2}-\\d{2}`).test(allText);
    });
  }

  const shouldDoAddSign =
    addSignNames.length > 0 && !ctx.caseData.oaAddSignDone && !alreadySignedByAddSigners;

  // 分支 A：执行「加签」（搜索人员 → 选中确定 → 1人串发+勾选流程回到我 / 多人并发 → 确定 → 点右侧「提交」）
  if (shouldDoAddSign) {
    ctx.log(
      'info',
      'script',
      `检测到流程已回流到您手中，准备按预设执行「加签」（${addSignNames.join('、')}，${addSignNames.length === 1 ? '串发+流程回到我' : '并发'}）...`
    );
    const addRes = await ctx.agent.handleSeeyonAddSignFlow(todoPopup, addSignNames);
    let addSignSucceeded = addRes.ok;
    let addSignPicked = addRes.pickedNames;
    let addSignErrDetail = addRes.detail;

    if (!addSignSucceeded && !todoPopup.isClosed()) {
      const modeInstruction =
        addSignNames.length === 1
          ? `仅1人（${addSignNames[0]}）：选人确定后，在「加签」设置窗选择「串发」并勾选「流程回到我」，点确定，再点页面右侧蓝色「提交」`
          : `共${addSignNames.length}人（${addSignNames.join('、')}）：全部选入右侧「已选${addSignNames.length}个」后点顶层确定，在「加签」设置窗选择「并发」（勿选与下一节点并发）并点确定，再点右侧「提交」`;
      const rescue = await ctx.agent.rescueOrReplayUi({
        page: todoPopup,
        system: 'oa',
        intentKey: 'oa.addsign_flow',
        intentLabel: '致远 OA 回流待办加签选人与模式提交',
        goalDescription: `在当前致远 OA 待办窗口中完成「加签」全流程：${modeInstruction}。`,
        failureContext: addRes.detail,
        variables: buildPersonVars(addSignNames),
        expectCloseOnSuccess: true,
        onLog: makeVisualLogger(ctx),
      });
      if (rescue.ok) {
        addSignSucceeded = true;
        addSignPicked = addSignNames;
      } else if (rescue.reason) {
        addSignErrDetail = `${addRes.detail}；${rescue.reason}`;
      }
    }

    if (!addSignSucceeded) {
      return {
        handled: false,
        needsManual: true,
        affairId,
        message: `已自动打开回流待办，但「加签」未完全自动完成（${addSignErrDetail}）。请在打开的 OA 窗口中完成加签并点击「提交」。`,
      };
    }

    // 加签配置确定后（流程图中已插入加签人与回流发起者节点），点击右侧蓝色「提交」按钮正式发给加签人！
    if (!todoPopup.isClosed()) {
      const clickedSubmit = await ctx.agent.clickByTexts(todoPopup, ['提交', '发 送', '发送'], { interactiveOnly: true }).catch(() => false);
      if (!clickedSubmit && !todoPopup.isClosed()) {
        await ctx.agent.rescueOrReplayUi({
          page: todoPopup,
          system: 'oa',
          intentKey: 'oa.todo_submit',
          intentLabel: '致远 OA 待办弹窗点击「提交」',
          goalDescription: '点击当前致远 OA 回流待办窗口右侧的蓝色「提交」按钮，将已加签流程正式发出。',
          failureContext: '加签配置完成后未定位到「提交」按钮',
          expectCloseOnSuccess: true,
          onLog: makeVisualLogger(ctx),
        });
      }
      await safeSleep(900);
      if (!todoPopup.isClosed()) {
        await ctx.agent.handleSeeyonBranchOrPersonDialog(todoPopup, flow, addSignNames, false).catch(() => null);
        await safeSleep(600);
      }
    }

    const modeLabel = addRes.mode === 'serial' ? '串发·流程回到我' : '并发';
    const approverStr = (addSignPicked.length > 0 ? addSignPicked : addSignNames).join('、');
    return {
      handled: true,
      addSignDone: true,
      affairId,
      currentApprover: approverStr,
      stageNote: `已自动加签给 ${approverStr}（${modeLabel}）并提交，等待处理后回流`,
      message: `在「我的工作 → 待办工作」检测到流程回流，已自动完成加签（${modeLabel}：${approverStr}）并提交！`,
    };
  }

  // 分支 B：无需加签（或已完成加签二次回流）→ 直接点击右侧蓝色「提交」，自动勾选「会签岗 / 分管校领导 / 院长 / 书记 / 空节点」推送！
  const clickedPushSubmit = await ctx.agent.clickByTexts(todoPopup, ['提交', '同意', '发送'], { interactiveOnly: true }).catch(() => false);
  if (!clickedPushSubmit && !todoPopup.isClosed()) {
    await ctx.agent.rescueOrReplayUi({
      page: todoPopup,
      system: 'oa',
      intentKey: 'oa.todo_submit',
      intentLabel: '致远 OA 待办弹窗点击「提交」',
      goalDescription: '点击当前致远 OA 回流待办窗口右侧的蓝色「提交」按钮，触发下一审批节点分支选择或直接完成当前空节点推进。',
      failureContext: '未在待办处理窗中找到「提交」按钮',
      expectCloseOnSuccess: true,
      onLog: makeVisualLogger(ctx),
    });
  }
  await safeSleep(850);

  const nextPreferred = flow
    ? [
        ...(!flow.skipCountersign ? flow.countersignNames || [] : []),
        ...(flow.vicePresidentNames || []),
        ...(flow.needPresidentApproval ? flow.presidentNames || ['党委副书记'] : []),
        ...(flow.needSecretaryApproval ? flow.secretaryNames || ['党委书记'] : []),
      ].filter(Boolean)
    : [];

  // 若点击「提交」后弹窗直接自动关闭（未弹出分支框，常见于空节点或最终节点自动流转），绝不硬编码覆盖回会签岗！
  if (todoPopup.isClosed()) {
    return {
      handled: true,
      handledEmptyNode: true,
      addSignDone: ctx.caseData.oaAddSignDone || alreadySignedByAddSigners,
      affairId,
      currentApprover: undefined,
      stageNote: '已自动提交回流节点，正在同步「已发事项」最新审批状态',
      message: `在「我的工作 → 待办工作」检测到回流节点，机器人已自动提交推进，正在实时核验最新流转进度！`,
    };
  }

  const branchRes = await ctx.agent.handleSeeyonBranchOrPersonDialog(
    todoPopup,
    flow,
    nextPreferred,
    true
  );

  if ((branchRes.dialogFound && branchRes.resolved) || todoPopup.isClosed()) {
    const handledNodes = branchRes.handledNodes || [];
    const lastNode = handledNodes.length > 0 ? handledNodes[handledNodes.length - 1] : undefined;
    const isOnlyEmpty = Boolean(lastNode?.pickedEmpty);
    if (isOnlyEmpty) {
      const skipSummary = branchRes.summaryLabel || `跳过空节点（${lastNode?.nodeLabel || '后续节点'}）`;
      return {
        handled: true,
        handledEmptyNode: true,
        addSignDone: ctx.caseData.oaAddSignDone || alreadySignedByAddSigners,
        affairId,
        currentApprover: undefined,
        stageNote: `已自动${skipSummary}，正在核验后续节点或办结状态`,
        message: `检测到回流节点，机器人已自动${skipSummary}并确认推进！`,
      };
    }

    const actualPickedLabel =
      (lastNode && lastNode.pickedNames.length > 0 ? lastNode.pickedNames.join('、') : '') ||
      branchRes.summaryLabel ||
      '下一审批节点';
    return {
      handled: true,
      handledEmptyNode: false,
      addSignDone: ctx.caseData.oaAddSignDone || alreadySignedByAddSigners,
      affairId,
      currentApprover: lastNode && lastNode.pickedNames.length > 0 ? lastNode.pickedNames.join('、') : undefined,
      stageNote: `已自动推送至下一环节（${actualPickedLabel}）`,
      message: `在「我的工作 → 待办工作」检测到流程已回流给您，机器人已按预设领导自动勾选并推送至下一节点（${actualPickedLabel}）！`,
    };
  }

  // 若确定性两级选人弹窗脚本受阻（如遇未知控件或弹出「系统提示」），自动唤醒通义千问视觉读屏自愈纠偏并沉淀经验库！
  if (!todoPopup.isClosed()) {
    const rescue = await ctx.agent.rescueOrReplayUi({
      page: todoPopup,
      system: 'oa',
      intentKey: 'oa.branch_and_person_select',
      intentLabel: '致远 OA 选择节点执行人并确认推送',
      goalDescription: `在当前致远 OA 节点选人弹窗中，按预设选人完成推送（若当前是无需审批的后续节点则勾选「空节点」；若需选人则按预设人员：${nextPreferred.join('、') || '空节点'}；若弹出「系统提示」告警先点掉，再确保最顶层选人窗选入全部目标人并点最顶层确定关闭，最后点外层弹窗确定提交）。`,
      failureContext: branchRes.detail || '两级节点选人弹窗脚本未能自动完成推送',
      variables: buildPersonVars(nextPreferred),
      expectCloseOnSuccess: true,
      verifySuccess: async (p) => p.isClosed(),
      onLog: makeVisualLogger(ctx),
    });
    if (rescue.ok || todoPopup.isClosed()) {
      return {
        handled: true,
        handledEmptyNode: true,
        addSignDone: ctx.caseData.oaAddSignDone || alreadySignedByAddSigners,
        affairId,
        currentApprover: undefined,
        stageNote: `已通过${rescue.via === 'learned_experience' ? '站点经验库' : '视觉读屏自愈'}自动完成节点推送，正在同步最新进度`,
        message: `机器人已自动完成下一审批节点推送${rescue.learnedAction ? '，并将正确操作方式沉淀至「站点经验库」' : ''}！`,
      };
    }
    return {
      handled: false,
      needsManual: true,
      affairId,
      message: `${branchRes.detail || '未能自动完成节点人员选择'}${rescue.reason ? `（${rescue.reason}）` : ''}。请在浏览器弹窗中确认并提交。`,
    };
  }

  return {
    handled: false,
    needsManual: branchRes.dialogFound && !branchRes.resolved,
    affairId,
    message:
      branchRes.detail ||
      '已自动打开「我的工作 → 待办工作」回流窗口，但未能自动匹配下一节点人员，请在浏览器弹窗中确认并提交。',
  };
}

/**
 * 环节一：办公协同审批（致远 OA《校内请示报告文件传阅单》）
 * 1. 【严格防重发断点中继】在打开新模板之前，始终先核查是否已有打开中的回流待办弹窗、OA 首页「待办工作」或「已发事项」记录；
 *    一旦发现本事项已在 OA 中发出，绝不重复新建同一请示报告模板，直接断点中继（加签 / 推送下一节点 / 导出完结 PDF / 继续巡检）！
 * 2. 若确实尚未发起，再定位已打开的填报弹窗或从「我的模板」打开《请示报告文件传阅单》，精准填写标题/正文并防重上传附件；
 * 3. L3 核对卡完整展示正文全文、附件核对按钮与各节点领导（含加签人）；
 * 4. 发送后容忍致远弹窗自动 window.close()，自动核验「已发事项」抓取当前待办人并标记 oaSentConfirmed=true。
 */
export async function runOaPlaybook(
  ctx: PlaybookContext,
  forceSubmitNow = false,
  options?: { forceRecreateNew?: boolean }
): Promise<PlaybookStageResult> {
  const oaFormCriteria = {
    urlPatterns: ['collaboration.do', 'newColl', 'templateNewColl'],
    titleKeywords: ['请示报告文件传阅单', '新建协同', '校内请示报告'],
    contentKeywords: ['校内请示报告文件传阅单', '文件标题', '拟稿人', '拟稿部门'],
    requiredFieldLabels: ['文件标题', '正文'],
    buttonKeywords: ['发送', '保存待发'],
    excludeUrlPatterns: ['printForm.jsp', 'method=detail', 'method=summary', 'openFrom=listPending'],
  };

  const matchKeys = buildOaMatchKeys(ctx.caseData);

  // 第 0 步：先检查是否已存在打开中的「回流待办处理弹窗」（method=summary&openFrom=listPending），命中则直接断点中继绝不新建！
  if (!options?.forceRecreateNew && matchKeys.length > 0) {
    const openTodoPopup = await ctx.session.findBestWindow({
      urlPatterns: ['openFrom=listPending', 'method=summary', 'todoDeal'],
      requireUrlPatternMatch: true,
      excludeUrlPatterns: ['newColl', 'templateNewColl', 'printForm.jsp', 'seeyon/main.do'],
      contentKeywords: matchKeys.slice(0, 4),
    });
    if (openTodoPopup && !openTodoPopup.isClosed()) {
      const todoRes = await handleReturnedOaTodoPopup(ctx, openTodoPopup);
      if (todoRes.handled) {
        return {
          outcome: 'submitted_awaiting_approval',
          message: todoRes.message,
          updatedCase: {
            oaSentConfirmed: true,
            oaAddSignDone: todoRes.addSignDone ?? ctx.caseData.oaAddSignDone,
            oaAffairId: todoRes.affairId || ctx.caseData.oaAffairId,
            oaCurrentApprover: todoRes.currentApprover || ctx.caseData.oaCurrentApprover,
            oaFlowStageNote: todoRes.stageNote,
            lastPollAt: new Date().toISOString(),
            lastPollSummary: todoRes.message,
          },
        };
      }
      if (todoRes.needsManual) {
        return {
          outcome: 'needs_manual_approver',
          message: todoRes.message,
          updatedCase: {
            oaSentConfirmed: true,
            oaAffairId: todoRes.affairId || ctx.caseData.oaAffairId,
          },
        };
      }
    }
  }

  // 第 1 步：全局多窗口扫描——若《请示报告文件传阅单》新建填报弹窗已打开（即使在后台非主活动窗口），直接切过去继续填报/发送
  let formPage = await ctx.session.findBestWindow(oaFormCriteria);
  let oaMainPage: Page | null = null;

  if (!formPage) {
    const openRes = await ctx.session.openSystem('oa');
    if (!openRes.ok || !openRes.page) {
      return {
        outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error',
        message: openRes.message,
      };
    }
    oaMainPage = openRes.page;

    // 兼容简单单页 OA（页面本身就是填报表单）
    const alreadyForm = await oaMainPage
      .evaluate(() => {
        const txt = document.body?.innerText || '';
        const hasInputs = document.querySelectorAll('input:not([type="hidden"]), textarea').length >= 2;
        return txt.includes('文件标题') && txt.includes('正文') && hasInputs;
      })
      .catch(() => false);

    if (alreadyForm) {
      formPage = oaMainPage;
    } else {
      // 【关键防重发检查】除非用户明确要求强制新建，否则打开新模板前必定核验「我的工作→待办工作」与「协同工作→已发事项」！
      if (!options?.forceRecreateNew && matchKeys.length > 0) {
        await ensureOaMainOnHome(ctx, oaMainPage);
        const foundInTodo = await hasMatchingTodoInOaMain(oaMainPage, matchKeys);
        if (foundInTodo) {
          ctx.log('info', 'script', '断点防重发检测：在 OA「我的工作 → 待办工作」已找到本请示回流记录，自动打开中继，不重复新建模板');
          const todoPopup = await ctx.session.clickAndCaptureTargetWindow(
            oaMainPage,
            matchKeys,
            { urlPatterns: ['collaboration.do', 'method=summary', 'openFrom=listPending'], contentKeywords: ['提交', '加签', '处理', '校内请示报告'] },
            7000
          );
          if (todoPopup && todoPopup !== oaMainPage && !todoPopup.isClosed()) {
            const todoRes = await handleReturnedOaTodoPopup(ctx, todoPopup);
            if (todoRes.handled) {
              return {
                outcome: 'submitted_awaiting_approval',
                message: todoRes.message,
                updatedCase: {
                  oaSentConfirmed: true,
                  oaAddSignDone: todoRes.addSignDone ?? ctx.caseData.oaAddSignDone,
                  oaAffairId: todoRes.affairId || ctx.caseData.oaAffairId,
                  oaCurrentApprover: todoRes.currentApprover || ctx.caseData.oaCurrentApprover,
                  oaFlowStageNote: todoRes.stageNote,
                  lastPollAt: new Date().toISOString(),
                  lastPollSummary: todoRes.message,
                },
              };
            }
            if (todoRes.needsManual) {
              return {
                outcome: 'needs_manual_approver',
                message: todoRes.message,
                updatedCase: {
                  oaSentConfirmed: true,
                  oaAffairId: todoRes.affairId || ctx.caseData.oaAffairId,
                },
              };
            }
          }
        }

        const sentCheck = await inspectOaSentList(ctx, oaMainPage, matchKeys);
        if (sentCheck.found) {
          if (sentCheck.finished) {
            ctx.log('success', 'script', '断点防重发检测：在「已发事项」发现本请示已审批结束，直接导出归档 PDF！');
            const exportRes = await pollOaApprovalAndExport(ctx);
            if (exportRes.approved) {
              return {
                outcome: 'completed',
                message: exportRes.message,
                updatedCase: {
                  oaSentConfirmed: true,
                  oaAffairId: sentCheck.affairId || ctx.caseData.oaAffairId,
                  oaCurrentApprover: '已结束',
                  lastPollAt: new Date().toISOString(),
                  lastPollSummary: exportRes.message,
                },
              };
            }
          }
          ctx.log(
            'success',
            'script',
            `断点防重发检测：本请示已在致远 OA「已发事项」中发出（当前待办人：${sentCheck.currentApprover || '审批中'}），严禁重复新建模板，自动中继转入巡检`
          );
          return {
            outcome: 'submitted_awaiting_approval',
            message: `已识别到本请示已在致远 OA「已发事项」中发出（当前待办人：${sentCheck.currentApprover || '领导审批中'}），已自动断点中继并继续巡检，未重复新建请示模板！`,
            updatedCase: {
              oaSentConfirmed: true,
              oaAffairId: sentCheck.affairId || ctx.caseData.oaAffairId,
              oaCurrentApprover: sentCheck.currentApprover || ctx.caseData.oaCurrentApprover || undefined,
              lastPollAt: new Date().toISOString(),
              lastPollSummary: sentCheck.currentApprover ? `当前待办人：${sentCheck.currentApprover}` : '已在已发事项确认发出',
            },
          };
        }
      }

      // 确认 OA 中尚未发出后，回到首页「我的模板」打开《请示报告文件传阅单》
      await ensureOaMainOnHome(ctx, oaMainPage);

      ctx.log('info', 'script', '正在致远 OA「我的模板」中查找并打开《请示报告文件传阅单》弹窗...');
      formPage = await ctx.session.clickAndCaptureTargetWindow(
        oaMainPage,
        ['请示报告文件传阅单', '校内请示报告文件传阅单'],
        oaFormCriteria,
        8000
      );

      if (!formPage) {
        formPage = await ctx.session.clickAndCaptureTargetWindow(
          oaMainPage,
          ['新建事项', '新建请示', '发起请示', '新建协同'],
          oaFormCriteria,
          6000
        );
      }

      if (!formPage && !oaMainPage.isClosed()) {
        const rescueOpen = await ctx.agent.rescueOrReplayUi({
          page: oaMainPage,
          system: 'oa',
          intentKey: 'oa.open_template',
          intentLabel: '致远 OA 打开「请示报告文件传阅单」模板',
          goalDescription: '在致远 OA 主界面「我的模板」或协同入口中点击「请示报告文件传阅单」，打开新建请示报告表单弹窗。',
          failureContext: '常规脚本未能在 OA 首页打开《请示报告文件传阅单》弹窗',
          onLog: makeVisualLogger(ctx),
        });
        if (rescueOpen.ok) {
          await safeSleep(900);
          formPage = await ctx.session.findBestWindow(oaFormCriteria);
        }
      }
    }
  } else {
    ctx.log('info', 'script', '已自动识别并切换到打开中的《请示报告文件传阅单》独立弹窗');
  }

  if (!formPage) {
    if (oaMainPage && matchKeys.length > 0) {
      const sentCheck = await inspectOaSentList(ctx, oaMainPage, matchKeys);
      if (sentCheck.found) {
        return {
          outcome: 'submitted_awaiting_approval',
          message: `在致远 OA「已发事项」中已检测到本请示发送成功（当前待办人：${sentCheck.currentApprover || '领导审批中'}），已自动断点中继进入后台巡检！`,
          updatedCase: {
            oaSentConfirmed: true,
            oaAffairId: sentCheck.affairId || ctx.caseData.oaAffairId,
            oaCurrentApprover: sentCheck.currentApprover || undefined,
            lastPollAt: new Date().toISOString(),
            lastPollSummary: sentCheck.currentApprover ? `当前待办人：${sentCheck.currentApprover}` : '已在已发事项确认发出',
          },
        };
      }
    }
    return {
      outcome: 'error',
      message:
        '未定位到致远 OA《请示报告文件传阅单》填报弹窗（在 OA 首页「我的模板」中未自动打开成功）。请点击「打开目标系统网页」，在 OA 首页左下角「我的模板」点开「请示报告文件传阅单」弹窗后，直接回到本软件点击「已处理，重新尝试当前环节」，或点击「我来示范点一次」教会机器人！',
      teachContext: {
        system: 'oa',
        intentKey: 'oa.open_template',
        intentLabel: '致远 OA 打开「请示报告文件传阅单」模板',
      },
    };
  }

  await formPage.bringToFront().catch(() => {});
  await safeSleep(500);

  const fillLogs: FieldFillLog[] = [];
  const warnings: string[] = [];

  // 反向自采集系统自动带出的拟稿人 / 拟稿部门 / 日期
  const sysName = await ctx.agent.readByLabels(formPage, ['拟稿人', '发起人']);
  const sysDept = await ctx.agent.readByLabels(formPage, ['拟稿部门', '发起部门']);
  const sysDate = await ctx.agent.readByLabels(formPage, ['日期']);
  if (sysName || sysDept) {
    ctx.db.enrichMemoryFromCollected({ applicantName: sysName, applicantDept: sysDept });
  }

  const titleVal =
    ctx.caseData.oaTitle ||
    `${sysDept || ctx.memory.applicantDept || '信息工程学院'}关于${ctx.caseData.projectName}的请示报告`;
  const bodyVal =
    ctx.caseData.oaBody ||
    `各位领导：\n因工作需要，拟开展「${ctx.caseData.projectName}」（${ctx.caseData.applyReason}）。\n本次采购预算为${getEffectiveTotalAmount(ctx.caseData).toFixed(2)}元，拟从${ctx.caseData.fundingSource || '专项经费'}中列支。\n妥否，请批示。`;

  const rTitle = await ctx.agent.fillByLabels(formPage, ['文件标题', '标题'], titleVal);
  fillLogs.push({
    label: '文件标题',
    value: titleVal,
    status: rTitle.ok ? 'filled' : 'failed',
    confidence: 'high',
    track: 'script',
    reason: rTitle.reason,
  });

  const rBody = await ctx.agent.fillByLabels(formPage, ['正文', '请示正文', '请示内容', '内容'], bodyVal);
  fillLogs.push({
    label: '正文',
    value: bodyVal,
    status: rBody.ok ? 'filled' : 'failed',
    confidence: 'high',
    track: 'script',
    reason: rBody.reason,
  });

  if (!rTitle.ok && !rBody.ok) {
    const shotErr = await captureScreenshot(ctx, formPage, 'oa', 'oa_form_not_found');
    return {
      outcome: 'error',
      message:
        '已切换到当前窗口，但未能定位到《校内请示报告文件传阅单》的「文件标题」和「正文」输入框（可能当前仍停留在 OA 首页而非模板弹窗）。请点开「我的模板 → 请示报告文件传阅单」后重试。',
      fillLogs,
      screenshotPath: shotErr,
    };
  }

  // 上传全部前置佐证附件（同时比对完整文件名、HTML title 属性及前 10 字前缀，防致远截断显示「实训室安全秩序设施采..(10KB)」引发重复上传！）
  const oaAttachments = ctx.db
    .listAttachments(ctx.caseData.id)
    .filter((a) =>
      ['procurement_excel', 'budget_or_minutes', 'quote_file', 'procurement_approval_form_pdf', 'other'].includes(
        a.kind
      )
    );
  if (oaAttachments.length > 0) {
    let existingPageText = '';
    for (const f of formPage.frames().filter((fr) => !fr.isDetached())) {
      existingPageText +=
        ' ' +
        (await f
          .evaluate(() => {
            const titles = Array.from(document.querySelectorAll<HTMLElement>('[title]'))
              .map((el) => el.getAttribute('title') || '')
              .join(' ');
            return `${document.body?.innerText || ''} ${titles}`;
          })
          .catch(() => ''));
    }
    const pendingToUpload = oaAttachments.filter((a) => {
      const stem = a.fileName.replace(/\.[^.]+$/, '');
      const prefix = stem.length >= 8 ? stem.slice(0, Math.min(10, stem.length)) : stem;
      return !existingPageText.includes(a.fileName) && !(prefix.length >= 6 && existingPageText.includes(prefix));
    });
    if (pendingToUpload.length === 0) {
      fillLogs.push({
        label: `OA 附件上传（${oaAttachments.length}份）`,
        value: oaAttachments.map((a) => a.fileName).join('、'),
        status: 'filled',
        confidence: 'high',
        track: 'script',
        reason: '弹窗中已检测到全部附件，跳过重复上传',
      });
    } else {
      const upRes = await ctx.agent.uploadFiles(
        formPage,
        pendingToUpload.map((a) => a.localPath),
        '附件',
        ['上传附件(最大100M)', '上传附件', '添加附件']
      );
      if (upRes.blockedBySecurity) {
        return {
          outcome: 'error',
          message:
            upRes.reason ||
            '安全拦截：检测到待上传附件中包含敏感 API Key / 密钥信息，已强制中止上传！请在下方附件列表中删除该文件并重新上传正确的采购明细表。',
          fillLogs,
        };
      }
      fillLogs.push({
        label: `OA 附件上传（${pendingToUpload.length}份）`,
        value: pendingToUpload.map((a) => a.fileName).join('、'),
        status: upRes.ok ? 'filled' : 'skipped',
        confidence: 'high',
        track: 'script',
        reason: upRes.reason,
      });
      if (!upRes.ok) {
        warnings.push(`自动上传 OA 附件未完成（${upRes.reason || '请于 OA 弹窗左上角点「上传附件」确认'}）`);
      }
    }
  }

  // Track 2 自感知补位
  const aiRes = await ctx.agent.fillRemainingFieldsWithAiAndExperience({
    page: formPage,
    system: 'oa',
    stage: 'oa',
    caseData: ctx.caseData,
    memoryProfile: ctx.memory,
    learnedRules: ctx.learnedRules,
  });
  fillLogs.push(...aiRes.logs);

  const shot = await captureScreenshot(ctx, formPage, 'oa', 'oa_filled');
  if (aiRes.questionsForUser.length > 0) {
    return {
      outcome: 'needs_input',
      message: '致远 OA 页面有必填项需补充确认',
      fillLogs,
      screenshotPath: shot,
      pendingInteraction: {
        id: `int_oa_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'missing_field',
        stage: 'oa',
        title: '致远 OA 需补充必填信息',
        description: '机器人已自动填好大部分字段，请补充以下必填项后继续：',
        questions: aiRes.questionsForUser,
        createdAt: new Date().toISOString(),
      },
    };
  }

  const rawFlow = ctx.caseData.oaFlow || ctx.memory.defaultOaFlow;
  const oaFlow = rawFlow ? normalizeOaFlow(rawFlow) : undefined;
  const flowSummary = oaFlow
    ? [
        oaFlow.skipDeputyLeader
          ? '部门副职：跳过(空节点)'
          : `部门副职：${(oaFlow.deputyLeaderNames || []).join('、') || '系统默认/待选'}`,
        `部门主管(正职)：${(oaFlow.deptHeadNames || []).join('、') || '系统默认/待选'}`,
        (oaFlow.addSignNames || []).length > 0
          ? `回流加签：${oaFlow.addSignNames!.join('、')}（${oaFlow.addSignNames!.length === 1 ? '串发+流程回到我' : '并发'}）`
          : '',
        oaFlow.skipCountersign
          ? '会签岗：跳过(空节点)'
          : `会签岗：${(oaFlow.countersignNames || []).join('、') || '流程回发起人时再选'}`,
        `分管校领导：${(oaFlow.vicePresidentNames || []).join('、') || '跳过(空节点)'}`,
        oaFlow.needPresidentApproval
          ? `党委副书记/院长：${(oaFlow.presidentNames || []).join('、') || '需要'}`
          : '',
        oaFlow.needSecretaryApproval
          ? `党委书记：${(oaFlow.secretaryNames || []).join('、') || '需要'}`
          : '',
      ]
        .filter(Boolean)
        .join(' → ')
    : '使用 OA 模板默认流程';

  const canSilent = forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'oa', ctx.plan, fillLogs, warnings);
  if (!canSilent) {
    return {
      outcome: 'needs_submit_confirm',
      message: '致远 OA 请示单已自动填入弹窗，请先审核正文全文、复核附件内容与审批人员，确认后再一键勾选推送',
      updatedCase: {
        oaTitle: titleVal,
        oaBody: bodyVal,
        oaFlow,
        applicantName: sysName || ctx.caseData.applicantName,
        applicantDept: sysDept || ctx.caseData.applicantDept,
        oaDate: sysDate || ctx.caseData.oaDate,
      },
      fillLogs,
      screenshotPath: shot,
      pendingInteraction: {
        id: `sub_oa_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'submit_confirm',
        stage: 'oa',
        title: '审核致远 OA 请示报告（核对正文全文、附件内容与多节点审批领导）',
        description:
          '机器人已将标题、正文全文和附件填入致远 OA 弹窗（尚未发送）。请仔细核对正文并可点击附件直接打开复核内容，确认无误后点击下方绿色按钮，机器人将自动点击「发送」并按下方设定的审批领导自动勾选填入推送。',
        submitSummary: {
          stageLabel: '环节一：致远 OA 请示审批',
          riskLevel: ctx.submitPolicy,
          oaFullTitle: titleVal,
          oaFullBody: bodyVal,
          oaFlow,
          keyFields: [
            { label: '文件标题', value: titleVal, confidence: 'high' },
            { label: '预算总额', value: `¥${getEffectiveTotalAmount(ctx.caseData).toFixed(2)}`, confidence: 'high' },
            { label: '经费来源', value: ctx.caseData.fundingSource || '待补充', confidence: ctx.caseData.fundingSource ? 'high' : 'medium' },
            { label: '预设审批路线', value: flowSummary, confidence: 'high' },
            { label: '请示正文全文', value: bodyVal, confidence: 'high', multiline: true },
          ],
          attachments: oaAttachments.map((a) => a.fileName),
          attachmentItems: oaAttachments.map((a) => ({
            id: a.id,
            fileName: a.fileName,
            localPath: a.localPath,
            sizeBytes: a.size,
            note: a.note,
          })),
          screenshotPath: shot,
          warnings,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  // 点击「发送」并严格校验是否弹出两级「选择节点执行人」分支与多人选人弹窗
  let clickedSend = await ctx.agent.clickByTexts(formPage, ['发送', '发 送', '提交审批', '提交']);
  if (!clickedSend && !formPage.isClosed()) {
    const rescueSend = await ctx.agent.rescueOrReplayUi({
      page: formPage,
      system: 'oa',
      intentKey: 'oa.click_send',
      intentLabel: '致远 OA 请示弹窗点击「发送」',
      goalDescription: '在当前《校内请示报告文件传阅单》弹窗顶部工具栏找到并点击「发送」按钮。',
      failureContext: '常规脚本未能在传阅单弹窗点击「发送」按钮',
      expectCloseOnSuccess: true,
      onLog: makeVisualLogger(ctx),
    });
    clickedSend = rescueSend.ok || formPage.isClosed();
  }
  if (!clickedSend) {
    const errShot = await captureScreenshot(ctx, formPage, 'oa', 'oa_send_btn_missing');
    return {
      outcome: 'error',
      message: '未能点击致远 OA 弹窗左上角的「发送」按钮，请切换到浏览器窗口检查是否已打开传阅单并点击发送，或点「我来示范点一次」教会机器人。',
      fillLogs,
      screenshotPath: errShot,
      teachContext: {
        system: 'oa',
        intentKey: 'oa.click_send',
        intentLabel: '致远 OA 请示弹窗点击「发送」',
      },
    };
  }

  // 使用 safeSleep：致远 OA 发送成功后常会自动 window.close() 关闭弹窗，切不可调用 formPage.waitForTimeout 导致抛 Target closed！
  await safeSleep(900);

  if (!formPage.isClosed()) {
    const preferredAtSend = [
      ...(oaFlow && !oaFlow.skipDeputyLeader ? oaFlow.deputyLeaderNames || [] : []),
      ...(oaFlow?.deptHeadNames || []),
    ].filter(Boolean);
    const branchRes = await ctx.agent.handleSeeyonBranchOrPersonDialog(
      formPage,
      oaFlow,
      preferredAtSend,
      Boolean(oaFlow?.skipDeputyLeader || preferredAtSend.length === 0)
    );
    if (branchRes.dialogFound && !branchRes.resolved && !formPage.isClosed()) {
      const rescueBranch = await ctx.agent.rescueOrReplayUi({
        page: formPage,
        system: 'oa',
        intentKey: 'oa.branch_and_person_select',
        intentLabel: '致远 OA 选择节点执行人并确认推送',
        goalDescription: `在致远 OA「选择节点执行人」弹窗中，按预设人员（${preferredAtSend.join('、') || '空节点'}）勾选对应分支并完成选人确认发送（若有系统提示告警先关闭，再确保最顶层选人窗选完并点最顶层确定关闭，最后点外层确定发出）。`,
        failureContext: branchRes.detail || '两级节点选人弹窗脚本未能自动完成',
        variables: buildPersonVars(preferredAtSend),
        expectCloseOnSuccess: true,
        onLog: makeVisualLogger(ctx),
      });
      if (!rescueBranch.ok && !formPage.isClosed()) {
        const waitShot = await captureScreenshot(ctx, formPage, 'oa', 'oa_approver_manual');
        return {
          outcome: 'needs_manual_approver',
          message: `${branchRes.detail || '致远 OA 弹出了「选择节点执行人」窗口，需您确认勾选审批人员'}${rescueBranch.reason ? `（${rescueBranch.reason}）` : ''}。请在弹出的致远 OA 浏览器弹窗内点选审批人并点「确定」推送，完成后回到本软件点击「我已在 OA 选人并点确定发送，进入等审批」。`,
          screenshotPath: waitShot,
          teachContext: {
            system: 'oa',
            intentKey: 'oa.branch_and_person_select',
            intentLabel: '致远 OA 选择节点执行人并确认推送',
          },
        };
      }
    }
    await safeSleep(700);
  }

  if (!formPage.isClosed()) {
    const errBanner = await formPage
      .evaluate(() => {
        const alertEl = document.querySelector<HTMLElement>(
          '.error, .alert-danger, .msg_box_error, .el-message--error, [role="alert"], .seeyon-error, .dialog_box_error'
        );
        if (alertEl) {
          const st = getComputedStyle(alertEl);
          const rect = alertEl.getBoundingClientRect();
          if (st.display !== 'none' && st.visibility !== 'hidden' && rect.width > 0 && alertEl.innerText.trim()) {
            return alertEl.innerText.trim();
          }
        }
        const body = document.body?.innerText || '';
        const m = body.match(/(发送失败[^\n]{0,40}|提交失败[^\n]{0,40}|标题不能为空[^\n]{0,20}|正文不能为空[^\n]{0,20})/);
        return m ? m[1] : '';
      })
      .catch(() => '');
    if (errBanner) {
      const errShot = await captureScreenshot(ctx, formPage, 'oa', 'oa_send_error');
      return {
        outcome: 'error',
        message: `致远 OA 点击发送后页面提示未通过校验：「${errBanner}」。请点击「打开目标系统网页」处理该提示后再重试。`,
        fillLogs,
        screenshotPath: errShot,
      };
    }
  }

  // 若致远弹窗已自动关闭，顺手查一下 OA 主窗口「已发事项」确认当前待办人与 affairId
  let detectedApprover = '';
  let detectedAffairId: string | undefined;
  const popupClosedAfterSend = formPage.isClosed();
  if (popupClosedAfterSend) {
    const mainWin =
      (await ctx.session.findBestWindow({
        urlPatterns: ['seeyon/main.do'],
        contentKeywords: ['协同工作', '我的工作', '已发事项'],
        excludeUrlPatterns: ['newColl', 'printForm.jsp', 'method=summary', 'method=detail'],
      })) || oaMainPage;
    if (mainWin && !mainWin.isClosed()) {
      await mainWin.bringToFront().catch(() => {});
      const sentInfo = await inspectOaSentList(ctx, mainWin, buildOaMatchKeys({ ...ctx.caseData, oaTitle: titleVal })).catch(() => ({
        found: false,
        finished: false,
        currentApprover: '',
        affairId: undefined,
      }));
      if (sentInfo.currentApprover) detectedApprover = sentInfo.currentApprover;
      if (sentInfo.affairId) detectedAffairId = sentInfo.affairId;
    }
  }

  const afterShot = !formPage.isClosed()
    ? await captureScreenshot(ctx, formPage, 'oa', 'oa_submitted')
    : undefined;
  const approverNote = detectedApprover ? `（当前待办人：${detectedApprover}）` : '';
  const oaVerifySummary = detectedApprover
    ? `已核验：致远 OA「已发事项」确认发出，当前待办人 ${detectedApprover}`
    : popupClosedAfterSend
      ? '已核验：致远 OA 传阅单点击发送后弹窗已正常关闭'
      : '已发送致远 OA 传阅单，正在巡检核验';
  ctx.log(
    'success',
    'script',
    `致远 OA《${titleVal}》已按预设审批人员自动勾选推送${approverNote}，进入不间断自动巡检`,
    afterShot
  );

  return {
    outcome: 'submitted_awaiting_approval',
    message: `致远 OA 请示审批已发送成功${approverNote}！系统将在后台不间断自动巡检「我的工作 → 待办工作（回流自动加签或推会签岗/连过空节点）」与「已发事项（已结束导出核验 PDF）」。`,
    updatedCase: {
      oaTitle: titleVal,
      oaBody: bodyVal,
      oaFlow,
      oaSentConfirmed: true,
      oaAddSignDone: false,
      oaAffairId: detectedAffairId || ctx.caseData.oaAffairId,
      oaCurrentApprover: detectedApprover || oaFlow?.deputyLeaderNames?.[0] || undefined,
      lastPollAt: new Date().toISOString(),
      lastPollSummary: detectedApprover ? `已发送，当前待办人：${detectedApprover}` : '已发送，等待领导审批',
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'oa', oaVerifySummary),
      applicantName: sysName || ctx.caseData.applicantName,
      applicantDept: sysDept || ctx.caseData.applicantDept,
      oaDate: sysDate || ctx.caseData.oaDate,
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}

/**
 * 在致远 OA「已发事项」已确认「已结束」后，安全打开完结单并执行：
 * 1. 等待详情页灰色 loading 遮罩完全消失、表单正文渲染完成；
 * 2. 点击「打印 / 打印表单」并自动处理致远「打印设置（勾选表单/正文/处理意见 → 确定）」弹窗进入真正打印预览页（常规受阻时唤醒视觉自愈 `oa.open_print_form`）；
 * 3. 经 `exportVerifiedPdf` 核验 PDF 文本层非空白、非 loading 遮罩且含业务正文后才允许归档（坏 PDF 严禁覆盖归档！）。
 */
export async function exportOaFinishedPdf(
  ctx: PlaybookContext,
  oaMain: Page,
  matchKeys: string[],
  affairId?: string
): Promise<{
  ok: boolean;
  attachment?: AttachmentMeta;
  verifiedSummary?: string;
  screenshotPath?: string;
  reason?: string;
}> {
  const expectedKeywords = Array.from(
    new Set([...matchKeys.slice(0, 4), '请示', '传阅单', '同意', '审批', '信息工程学院'])
  );

  let detailPage: Page | null = null;
  let printPage = await ctx.session.findBestWindow({
    urlPatterns: ['printForm.jsp', 'oa-print', 'print'],
    requireUrlPatternMatch: true,
    contentKeywords: ['校内请示报告文件传阅单', '请示', ...matchKeys.slice(0, 2)],
  });

  if (!printPage) {
    // 若当前在已发事项页且有精确 affairId 匹配行，优先点击该行或「打印表单」链接
    const opened =
      (await ctx.session.clickAndCaptureTargetWindow(
        oaMain,
        ['打印表单', '查看详情', ...matchKeys],
        {
          urlPatterns: ['printForm.jsp', 'oa-print', 'collaboration.do', 'method=summary', 'method=detail'],
          contentKeywords: ['请示', ...matchKeys.slice(0, 2)],
        },
        7500
      )) || oaMain;

    if (opened && /print/i.test(opened.url())) {
      printPage = opened;
    } else {
      detailPage = opened;
    }
  }

  // 若先打开了详情页（而非直接是 printForm.jsp），先等详情页 loading 遮罩彻底消失，再点「打印」并处理「打印设置」弹窗！
  if (!printPage && detailPage && !detailPage.isClosed()) {
    await detailPage.bringToFront().catch(() => {});
    const detailReady = await ctx.session.waitForPageReadyForPdf(detailPage, {
      expectedKeywords: [...matchKeys.slice(0, 3), '请示', '传阅单'],
      minTextLength: 8,
      timeoutMs: 14000,
    });
    if (!detailReady.ready && detailReady.hasLoadingMask) {
      ctx.log('warn', 'script', `致远 OA 详情页加载较慢（${detailReady.reason}），继续等待遮罩消散后再触发打印...`);
      await safeSleep(2000);
    }

    if (detailPage !== oaMain && !/print/i.test(detailPage.url())) {
      const prePages = new Set(detailPage.context().pages());
      const popupPromise = detailPage.context().waitForEvent('page', { timeout: 4500 }).catch(() => null);
      const clickedPrint = await ctx.agent
        .clickByTexts(detailPage, ['打印表单', '打印'], { interactiveOnly: true })
        .catch(() => false);

      if (clickedPrint) {
        await safeSleep(900);
        // 优先处理致远 OA「打印设置（表单 / 正文 / 处理意见 → 确定）」小窗口
        const printSetRes = await ctx.agent.handleSeeyonPrintSettingsDialog(detailPage);
        if (printSetRes.found && printSetRes.confirmed) {
          ctx.log(
            'info',
            'script',
            `已自动确认致远 OA「打印设置」弹窗（已勾选：${printSetRes.checkedLabels.join('、') || '表单/正文/处理意见'}）`
          );
          if (printSetRes.printPage && !printSetRes.printPage.isClosed()) {
            printPage = printSetRes.printPage;
          }
        }
        if (!printPage) {
          const pop = await popupPromise;
          if (pop && !pop.isClosed()) {
            printPage = pop;
          } else {
            const newlyOpened = detailPage
              .context()
              .pages()
              .find((p) => !p.isClosed() && !prePages.has(p));
            if (newlyOpened) printPage = newlyOpened;
          }
        }
      }

      // 若常规点击未能打开打印预览页（且不是简单单页测试），唤醒通义千问视觉读屏自愈（意图 oa.open_print_form）！
      if (!printPage && !detailPage.isClosed() && (/seeyon|collaboration\.do/i.test(detailPage.url()) || !clickedPrint)) {
        const beforeSet = new Set(detailPage.context().pages());
        const rescuePrint = await ctx.agent.rescueOrReplayUi({
          page: detailPage,
          system: 'oa',
          intentKey: 'oa.open_print_form',
          intentLabel: '致远 OA 完结单点击「打印」并确认「打印设置」',
          goalDescription:
            '在当前致远 OA 已审批完结的请示详情页，点击工具栏上的「打印」或「打印表单」图标/按钮；若弹出「打印设置」小窗口，确保勾选「表单」「正文」「处理意见」并点击「确定」，以打开最终的打印预览页。',
          failureContext: clickedPrint
            ? '常规脚本点击打印后未打开打印预览页（可能打印按钮位于折叠菜单或「打印设置」弹窗未点确定）'
            : '常规脚本未能在致远 OA 完结详情页定位「打印 / 打印表单」按钮',
          verifySuccess: async (p) => {
            if (p.isClosed()) return true;
            const newWin = p.context().pages().find((w) => !w.isClosed() && !beforeSet.has(w));
            if (newWin) return true;
            const ps = await ctx.agent.handleSeeyonPrintSettingsDialog(p).catch(() => ({
              found: false,
              confirmed: false,
              checkedLabels: [] as string[],
              printPage: undefined as Page | undefined,
            }));
            if (ps.found && ps.confirmed) {
              if (ps.printPage) printPage = ps.printPage;
              return true;
            }
            return /print/i.test(p.url());
          },
          onLog: makeVisualLogger(ctx),
        });
        if (rescuePrint.ok && !printPage) {
          await safeSleep(700);
          printPage =
            detailPage
              .context()
              .pages()
              .find((w) => !w.isClosed() && !beforeSet.has(w)) ||
            (await ctx.session.findBestWindow({
              urlPatterns: ['printForm.jsp', 'oa-print', 'print'],
              requireUrlPatternMatch: true,
            }));
        }
      }

      // 若仍在详情页（未单独新开 printForm.jsp 窗口，例如页面本身已加载完整表单），尝试对已就绪的详情页执行带质检的导出
      if (!printPage) {
        printPage = detailPage;
      }
    } else {
      printPage = detailPage;
    }
  }

  if (!printPage || printPage.isClosed()) {
    return {
      ok: false,
      reason: '未能打开致远 OA 审批完结单的打印预览窗口，请查看浏览器现场或点击「重抓归档 PDF」',
    };
  }

  // 核心质量门禁：等灰色遮罩完全消失 + CDP 导出 + pdfjs 文本层核验（严禁把灰屏转圈图误归档！）
  const exportRes = await ctx.session.exportVerifiedPdf(printPage, {
    expectedKeywords,
    minTextLength: 12,
    docLabel: '致远 OA 请示审批单 PDF',
    waitTimeoutMs: 15000,
  });

  if (!exportRes.ok || !exportRes.buffer) {
    const errShot = await captureScreenshot(ctx, printPage, 'oa', 'oa_pdf_invalid');
    ctx.log(
      'error',
      'script',
      `致远 OA 审批已结束，但导出的 PDF 未通过正文质检（${exportRes.validation.reason}），已拦截坏文件覆盖归档！`,
      errShot
    );
    return {
      ok: false,
      screenshotPath: errShot,
      reason: exportRes.validation.reason || '导出的 OA 审批单 PDF 内容校验未通过（疑似仍在加载遮罩）',
    };
  }

  if (printPage !== oaMain) await printPage.close().catch(() => {});
  if (detailPage && detailPage !== oaMain && detailPage !== printPage && !detailPage.isClosed()) {
    await detailPage.close().catch(() => {});
  }

  const verifiedSummary = `已核验：致远 OA「已发事项」已结束${affairId ? `（ID:${affairId}）` : ''}，归档 PDF 正文质检通过（${exportRes.validation.pageCount}页，提取 ${exportRes.validation.textLength} 字）`;
  const attachment = await ctx.archive.saveBufferToArchive(ctx.caseData, 'oa_approval_pdf', exportRes.buffer, {
    replaceExistingOfKind: true,
    note: verifiedSummary,
  });

  return {
    ok: true,
    attachment,
    verifiedSummary,
  };
}

/**
 * 巡检与断点中继致远 OA 审批状态（v1.2.0 结果核验驱动升级版）：
 * 1. 支持「会签岗之后连续多个空节点」在一轮巡检内自动连过（最多连过 5 轮），并如实记录实际处理节点（绝不再把状态倒写回会签岗人员）；
 * 2. 每次回流推进或常规巡检，都必须真实进入「协同工作 → 已发事项」同步最新待办人/已结束状态（常规进不去时自动唤醒视觉自愈 `oa.open_sent_list` 并沉淀）；
 * 3. 识别「已结束」后，自动等加载遮罩消失 → 处理致远「打印设置（表单/正文/处理意见→确定）」→ `pdfjs` 文本质检通过后才归档并把 OA 标为已完成！
 */
export async function pollOaApprovalAndExport(
  ctx: PlaybookContext
): Promise<{
  approved: boolean;
  routedNextNode?: boolean;
  addSignDone?: boolean;
  needsManual?: boolean;
  pdfExportFailed?: boolean;
  foundInSent?: boolean;
  currentApprover?: string;
  affairId?: string;
  stageNote?: string;
  verifiedSummary?: string;
  screenshotPath?: string;
  attachment?: AttachmentMeta;
  message: string;
}> {
  const matchKeys = buildOaMatchKeys(ctx.caseData);

  let anyRouted = false;
  let latestAddSignDone = Boolean(ctx.caseData.oaAddSignDone);
  let latestAffairId = ctx.caseData.oaAffairId;
  let latestApprover: string | undefined;
  const routedNotes: string[] = [];

  // 0. 优先检测是否已有打开中的回流待办弹窗（即使不在主活动窗口也会自动识别并置顶聚焦！）
  if (matchKeys.length > 0) {
    const openTodoPopup = await ctx.session.findBestWindow({
      urlPatterns: ['openFrom=listPending', 'method=summary', 'todoDeal'],
      requireUrlPatternMatch: true,
      excludeUrlPatterns: ['newColl', 'templateNewColl', 'printForm.jsp', 'seeyon/main.do'],
      contentKeywords: matchKeys.slice(0, 4),
    });
    if (openTodoPopup && !openTodoPopup.isClosed()) {
      const todoRes = await handleReturnedOaTodoPopup(ctx, openTodoPopup);
      if (todoRes.affairId) latestAffairId = todoRes.affairId;
      if (todoRes.addSignDone) latestAddSignDone = true;
      if (todoRes.needsManual) {
        return {
          approved: false,
          routedNextNode: false,
          addSignDone: latestAddSignDone,
          needsManual: true,
          foundInSent: true,
          currentApprover: todoRes.currentApprover,
          affairId: latestAffairId,
          stageNote: todoRes.stageNote,
          message: todoRes.message,
        };
      }
      if (todoRes.handled) {
        anyRouted = true;
        if (todoRes.currentApprover) latestApprover = todoRes.currentApprover;
        if (todoRes.stageNote) routedNotes.push(todoRes.stageNote);
        ctx.log('success', 'script', todoRes.message);
        await safeSleep(900);
      }
    }
  }

  // 1. 优先复用浏览器中任意未关闭且在线的 OA 主窗口（无论是否在主活动窗口）；若被关闭或会话过期则自动重开！
  let oaMain = await ctx.session.findBestWindow({
    urlPatterns: ['seeyon/main.do', '/oa'],
    contentKeywords: ['协同工作', '已发事项', '我的工作', '待办工作', '致远OA'],
    excludeUrlPatterns: ['newColl', 'printForm.jsp', 'method=detail', 'method=summary', 'openFrom=listPending'],
  });

  if (!oaMain || oaMain.isClosed() || (await ctx.session.isPageSessionExpired(oaMain))) {
    const reopen = await ctx.session.openSystem('oa');
    if (!reopen.ok || !reopen.page) {
      return { approved: false, message: reopen.message || '未能重连致远 OA 窗口（如需扫码/校验码请先登录）' };
    }
    oaMain = reopen.page;
  }

  await oaMain.bringToFront().catch(() => {});

  // 1.5 若用户或上一轮已经停留在「已发事项」且未发生本轮待办处理，先快扫一次是否已「已结束」以省去绕回首页再进列表
  if (!anyRouted && (await isOaSentListVisible(oaMain))) {
    const quickSent = await inspectOaSentList(ctx, oaMain, matchKeys, {
      affairId: latestAffairId,
      allowVisualRescue: false,
    });
    if (quickSent.finished) {
      if (quickSent.affairId) latestAffairId = quickSent.affairId;
      const exp = await exportOaFinishedPdf(ctx, oaMain, matchKeys, latestAffairId);
      if (!exp.ok || !exp.attachment) {
        return {
          approved: false,
          pdfExportFailed: true,
          foundInSent: true,
          affairId: latestAffairId,
          currentApprover: '已结束（待重导PDF）',
          stageNote: 'OA 审批已结束，但 PDF 正文质检未通过，已拦截坏文件归档',
          screenshotPath: exp.screenshotPath,
          message: `致远 OA「已发事项」已显示「已结束」，但归档 PDF 未通过正文质检（${exp.reason}），未标记为已完成，请点击「重抓归档 PDF」或查看打印页！`,
        };
      }
      return {
        approved: true,
        foundInSent: true,
        affairId: latestAffairId,
        currentApprover: '已结束',
        stageNote: '审批已结束，归档 PDF 已通过正文质检',
        verifiedSummary: exp.verifiedSummary,
        attachment: exp.attachment,
        message: `致远 OA 已审批完结并通过 PDF 正文质检，静默导出归档：${exp.attachment.fileName}（${exp.attachment.pageCount}页）`,
      };
    }
  }

  // 2. 自动扫描并连续处理 OA 首页「我的工作 → 待办工作」回流条目（支持会签岗后连续多个空节点在一轮巡检内自动连过！）
  for (let chainRound = 0; chainRound < 5; chainRound++) {
    if (/seeyon/i.test(oaMain.url() || '')) {
      const homeUrl = ctx.session.getSystemHomeUrl('oa') || oaMain.url();
      await oaMain.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await safeSleep(750);
    }
    await ensureOaMainOnHome(ctx, oaMain);
    let returnedToInitiator = await hasMatchingTodoInOaMain(oaMain, matchKeys);

    if (!returnedToInitiator) {
      const clickedTodoTab = await ctx.agent.clickByTexts(oaMain, ['待办工作', '待办事项'], { exactOnly: true }).catch(() => false);
      if (clickedTodoTab) {
        await safeSleep(800);
        returnedToInitiator = await hasMatchingTodoInOaMain(oaMain, matchKeys);
      }
    }

    if (!returnedToInitiator) break;

    const todoPopup = await ctx.session.clickAndCaptureTargetWindow(
      oaMain,
      matchKeys,
      {
        urlPatterns: ['collaboration.do', 'method=summary', 'openFrom=listPending', 'todoDeal'],
        contentKeywords: ['提交', '加签', '处理', '校内请示报告'],
      },
      7500
    );
    if (!todoPopup || todoPopup === oaMain || todoPopup.isClosed()) {
      break;
    }

    const todoRes = await handleReturnedOaTodoPopup(ctx, todoPopup);
    if (todoRes.affairId) latestAffairId = todoRes.affairId;
    if (todoRes.addSignDone) latestAddSignDone = true;

    if (todoRes.needsManual) {
      return {
        approved: false,
        routedNextNode: anyRouted,
        addSignDone: latestAddSignDone,
        needsManual: true,
        foundInSent: true,
        currentApprover: todoRes.currentApprover,
        affairId: latestAffairId,
        stageNote: todoRes.stageNote,
        message: todoRes.message,
      };
    }

    if (!todoRes.handled) break;

    anyRouted = true;
    if (todoRes.stageNote) routedNotes.push(todoRes.stageNote);
    if (todoRes.currentApprover) latestApprover = todoRes.currentApprover;
    ctx.log('success', 'script', todoRes.message);

    // 若本次处理的是空节点（或弹窗直接关闭自动流转），短等 1.1 秒后立即复查首页待办，自动连过后续空节点！
    if (todoRes.handledEmptyNode) {
      latestApprover = undefined;
      await safeSleep(1100);
      continue;
    }

    // 若已精准推送给具体领导（加签 / 会签岗 / 分管校领导），跳出待办循环，紧接着去「已发事项」核验真实待办人！
    await safeSleep(900);
    break;
  }

  // 3. 无论本轮是否处理过回流待办，均强制巡检「协同工作 → 已发事项」读取真实「当前待办人」与「已结束」状态！
  const sentInfo = await inspectOaSentList(ctx, oaMain, matchKeys, {
    affairId: latestAffairId,
    allowVisualRescue: true,
  });
  if (sentInfo.affairId) latestAffairId = sentInfo.affairId;

  if (!sentInfo.finished) {
    const liveApprover = sentInfo.currentApprover || latestApprover || undefined;
    const lastRouteNote = routedNotes.length > 0 ? routedNotes[routedNotes.length - 1] : '';
    const stageNote = sentInfo.found && sentInfo.currentApprover
      ? anyRouted
        ? `${lastRouteNote}；已核验当前待办：${sentInfo.currentApprover}`
        : `已核验 OA「已发事项」实时待办人：${sentInfo.currentApprover}`
      : !sentInfo.sentListOpened && /seeyon/i.test(oaMain.url() || '')
        ? '本轮未能切入「协同工作 → 已发事项」刷新列表，建议核对 OA 窗口或使用视觉示范教学'
        : lastRouteNote || undefined;

    return {
      approved: false,
      routedNextNode: anyRouted,
      addSignDone: latestAddSignDone,
      foundInSent: sentInfo.found || anyRouted,
      affairId: latestAffairId,
      currentApprover: liveApprover,
      stageNote,
      message: liveApprover
        ? anyRouted
          ? `已自动完成回流节点推进（共 ${routedNotes.length} 步），实时核验当前待办人：${liveApprover}`
          : `致远 OA 审批中（已核验「已发事项」），当前待办人：${liveApprover}`
        : anyRouted
          ? `已自动推进 ${routedNotes.length} 个回流节点，正在等待下一节点同步`
          : sentInfo.found
            ? '致远 OA 已发出，尚在领导审批中'
            : !sentInfo.sentListOpened && /seeyon/i.test(oaMain.url() || '')
              ? '未能自动进入致远 OA「协同工作 → 已发事项」核对最新进度（请检查 OA 窗口或点击查看浏览器现场）'
              : '致远 OA 尚在领导审批中（当前待办人尚未显示「已结束」）',
    };
  }

  // 4. 「已发事项」已确认「已结束」→ 打开完结单、自动确认「打印设置」弹窗并执行 PDF 文本质检后归档！
  const exp = await exportOaFinishedPdf(ctx, oaMain, matchKeys, latestAffairId);
  if (!exp.ok || !exp.attachment) {
    return {
      approved: false,
      routedNextNode: anyRouted,
      addSignDone: latestAddSignDone,
      pdfExportFailed: true,
      foundInSent: true,
      affairId: latestAffairId,
      currentApprover: '已结束（待重导PDF）',
      stageNote: 'OA 审批已结束，但 PDF 导出未通过正文质检（疑似加载遮罩未消失），已拦截坏文件归档',
      screenshotPath: exp.screenshotPath,
      message: `致远 OA 审批已结束，但自动导出的归档 PDF 未通过正文质检（${exp.reason}），未将环节标为已完成，请重试或查看浏览器现场！`,
    };
  }

  return {
    approved: true,
    routedNextNode: anyRouted,
    addSignDone: latestAddSignDone,
    foundInSent: true,
    affairId: latestAffairId,
    currentApprover: '已结束',
    stageNote: '审批已结束，归档 PDF 已通过正文质检',
    verifiedSummary: exp.verifiedSummary,
    attachment: exp.attachment,
    message: `致远 OA 已审批完结并通过 PDF 正文质检，静默导出归档：${exp.attachment.fileName}（${exp.attachment.pageCount}页）`,
  };
}

/**
 * 判定当前采购管理系统页面是否真正身处「采购申请填报表单页」（严防停留在「我的采购项目」列表页误把搜索框当表单！）
 */
async function isProcurementApplyFormPage(page: Page): Promise<boolean> {
  if (!page || page.isClosed()) return false;
  for (const frame of page.frames().filter((f) => !f.isDetached())) {
    const ok = await frame
      .evaluate(() => {
        const isVis = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
        };
        const bodyTxt = document.body?.innerText || '';
        const formLabelKeywords = ['经费来源', '申购理由', '项目用途', '供应商', '采购明细', '预算金额', '采购方式', '申购单位', '采购内容'];
        const formLabelHits = formLabelKeywords.filter((k) => bodyTxt.includes(k)).length;

        const formControls = Array.from(
          document.querySelectorAll<HTMLElement>(
            'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="search"]), textarea, select'
          )
        ).filter((el) => {
          if (!isVis(el) || (el as HTMLInputElement).disabled) return false;
          const inp = el as HTMLInputElement;
          const meta = `${inp.placeholder || ''} ${inp.name || ''} ${inp.id || ''} ${inp.getAttribute('aria-label') || ''}`;
          if (/搜索|查询|关键字|关键词|检索|search|filter/i.test(meta)) return false;
          const parentTxt = (el.parentElement?.parentElement?.innerText || '').slice(0, 80);
          if (/高级搜索|搜索条件|清空条件|保存条件/.test(parentTxt) && !el.closest('td')?.previousElementSibling?.textContent?.trim()) {
            return false;
          }
          return true;
        });

        const hasFileInput = document.querySelectorAll('input[type="file"]').length > 0;
        const looksLikeListOnly =
          /我的采购项目/.test(bodyTxt) &&
          /发起采购申请/.test(bodyTxt) &&
          /审核状态/.test(bodyTxt) &&
          formControls.length < 2;

        if (looksLikeListOnly) return false;
        return (formControls.length >= 2 && formLabelHits >= 2) || (formControls.length >= 2 && formLabelHits >= 1 && hasFileInput);
      })
      .catch(() => false);
    if (ok) return true;
  }
  return false;
}

/**
 * 处理点击「发起采购申请」后弹出的入口/类型选择弹窗（如「1万以下直购备案 / 货物类 / 服务类」）：
 * 按规划的预算档位与业务类型自动点选入口，并点击弹窗确认按钮，返回可能新弹出的表单窗口。
 */
async function handleProcurementEntryChooserDialog(
  ctx: PlaybookContext,
  page: Page
): Promise<{ found: boolean; acted: boolean; targetPage?: Page }> {
  if (page.isClosed()) return { found: false, acted: false };

  const tierChoices =
    ctx.plan.budgetTier === 'under_10k'
      ? [ctx.plan.procurementEntryLabel, '1万以下直购备案', '一万以下直购备案', '1万元以下直购', '直购备案', '零星直购']
      : [ctx.plan.procurementEntryLabel, '分散采购', '自行采购', '校内采购', '竞价采购'];
  const kindChoices =
    ctx.plan.branch === 'pure_service' ? ['服务类', '服务采购', '服务'] : ['货物类', '货物采购', '货物'];

  let foundAny = false;
  let actedAny = false;

  for (let round = 0; round < 2; round++) {
    if (page.isClosed()) break;
    if (await isProcurementApplyFormPage(page)) {
      return { found: foundAny, acted: actedAny, targetPage: page };
    }

    const prePages = new Set(page.context().pages());
    const popupPromise = page.context().waitForEvent('page', { timeout: 3000 }).catch(() => null);

    let stepResult: { found: boolean; clicked: boolean } = { found: false, clicked: false };
    for (const frame of page.frames().filter((f) => !f.isDetached())) {
      const r = await frame
        .evaluate(
          ({ tierWords, kindWords }) => {
            const isVis = (el: HTMLElement) => {
              const rect = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return rect.width > 0 && rect.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
            };
            const modalSelectors =
              '[role="dialog"], .el-dialog, .ant-modal, .modal, .dialog, .layui-layer, .el-drawer, .popup-dialog';
            const modals = Array.from(document.querySelectorAll<HTMLElement>(modalSelectors)).filter(isVis);
            const chooserModal = modals.find((m) =>
              /直购备案|货物类|服务类|工程类|采购方式|采购类型|选择入口|发起采购/.test(m.innerText || '')
            );
            if (!chooserModal) return { found: false, clicked: false };

            const clickables = Array.from(
              chooserModal.querySelectorAll<HTMLElement>(
                'button, a, label, input[type="radio"], input[type="checkbox"], [role="button"], [role="radio"], .el-radio, .el-button, .card, .item, li, span, div'
              )
            ).filter((el) => {
              if (!isVis(el) || (el as HTMLButtonElement).disabled) return false;
              const rect = el.getBoundingClientRect();
              if (rect.height > 140 || el.children.length > 6) return false;
              // 排除包裹了多个子选项（label / input / button / a）的外层容器 div，防止误点容器而不触发单选框！
              if (
                (el.tagName === 'DIV' || el.tagName === 'LI') &&
                el.querySelectorAll('label, input, button, a, .el-radio, [role="radio"]').length >= 1
              ) {
                return false;
              }
              return true;
            });

            const activateOption = (el: HTMLElement) => {
              const innerInp = el.querySelector<HTMLInputElement>('input[type="radio"], input[type="checkbox"]');
              if (innerInp && !innerInp.disabled) {
                if (!innerInp.checked) innerInp.click();
                return;
              }
              el.click();
            };

            const tryPick = (words: string[]): boolean => {
              // 优先全部关键词做精确匹配，且叶子/语义控件优先
              for (const w of words) {
                const clean = w.replace(/\s+/g, '');
                if (!clean) continue;
                const exacts = clickables.filter((el) => (el.innerText || '').replace(/\s+/g, '') === clean);
                if (exacts.length > 0) {
                  exacts.sort((a, b) => a.children.length - b.children.length);
                  activateOption(exacts[0]);
                  return true;
                }
              }
              for (const w of words) {
                const clean = w.replace(/\s+/g, '');
                if (!clean) continue;
                const fuzzies = clickables.filter((el) => {
                  const t = (el.innerText || '').replace(/\s+/g, '');
                  return t.includes(clean) && t.length <= clean.length + 14;
                });
                if (fuzzies.length > 0) {
                  fuzzies.sort((a, b) => a.innerText.length - b.innerText.length || a.children.length - b.children.length);
                  activateOption(fuzzies[0]);
                  return true;
                }
              }
              return false;
            };

            const pickedTier = tryPick(tierWords);
            const pickedKind = tryPick(kindWords);
            let clickedConfirm = false;
            if (pickedTier || pickedKind) {
              const confirmBtn = clickables.find((el) =>
                /^(确定|确认|下一步|开始填报|立即发起|发起申请)$/.test((el.innerText || '').replace(/\s+/g, ''))
              );
              if (confirmBtn) {
                confirmBtn.click();
                clickedConfirm = true;
              }
            }
            return { found: true, clicked: pickedTier || pickedKind || clickedConfirm };
          },
          { tierWords: tierChoices, kindWords: kindChoices }
        )
        .catch(() => ({ found: false, clicked: false }));

      if (r.found) {
        stepResult = r;
        break;
      }
    }

    if (!stepResult.found) break;
    foundAny = true;
    if (stepResult.clicked) actedAny = true;

    const pop = await popupPromise;
    if (pop && !pop.isClosed()) {
      await pop.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {});
      await pop.bringToFront().catch(() => {});
      return { found: true, acted: true, targetPage: pop };
    }
    const newlyOpened = page
      .context()
      .pages()
      .find((w) => !w.isClosed() && !prePages.has(w));
    if (newlyOpened) {
      await newlyOpened.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {});
      return { found: true, acted: true, targetPage: newlyOpened };
    }
    await safeSleep(750);
  }

  return { found: foundAny, acted: actedAny, targetPage: page };
}

/**
 * 环节二：采购管理系统（v1.2.0 三道核验闸门升级版）：
 * 1. 闸门一（准入核验）：严格区分「我的采购项目」列表页与真实「采购申请填报表单页」；
 *    自动点击「发起采购申请」并处理「1万以下直购备案 / 货物类 / 服务类」入口选择弹窗，未进入表单立即唤醒视觉自愈，绝不在列表页搜索框误填！
 * 2. 闸门二（填报核验）：校验核心必填项真实写入与 7 列 Excel 导入覆盖率，核心项跳过绝不放行静默提交；
 * 3. 闸门三（提交后结果核验）：必须核验到无报错提示 + 追踪号 / 提交成功回执 / 列表中出现本项目审核中记录，才允许状态变为「等领导审批」！
 */
export async function runProcurementPlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  // 1. 优先扫描浏览器中是否已经打开了真正的采购申请填报表单窗口
  let page: Page | null = null;
  const openWindows = await ctx.session.listOpenWindows().catch(() => []);
  if (openWindows.length > 0) {
    const candidateForm = await ctx.session.findBestWindow({
      urlPatterns: ['purchase', 'procurement', 'cg'],
      contentKeywords: ['经费来源', '申购理由', '供应商', '采购明细'],
      requiredFieldLabels: ['项目名称', '经费来源'],
    });
    if (candidateForm && (await isProcurementApplyFormPage(candidateForm))) {
      page = candidateForm;
      ctx.log('info', 'script', '已自动识别并切换到打开中的采购申请填报表单窗口');
    }
  }

  if (!page) {
    const openRes = await ctx.session.openSystem('procurement');
    if (!openRes.ok || !openRes.page) {
      return {
        outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error',
        message: openRes.message,
      };
    }
    page = openRes.page;
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    await safeSleep(450);
  }

  const fillLogs: FieldFillLog[] = [];
  const warnings: string[] = [];

  // 自动生成 7 列采购批量导入 Excel
  const excelRes = await ctx.archive.generateAndArchiveProcurementExcel(ctx.caseData);
  if (excelRes.hasErrors) {
    warnings.push(...excelRes.issues.filter((i) => i.severity === 'error').map((i) => i.message));
  }

  // ==================== 闸门一：准入核验（确保真正进入采购申请填报表单页，而非停留在我的采购项目列表页！）====================
  let inApplyForm = await isProcurementApplyFormPage(page);

  if (!inApplyForm) {
    // 若当前在「首页」，先点左侧菜单「我的采购项目」再点蓝色的「发起采购申请」
    const hasApplyBtn = await page
      .evaluate(() => /发起采购申请|发起采购|新建采购|直购备案/.test(document.body?.innerText || ''))
      .catch(() => false);
    if (!hasApplyBtn) {
      const clickedMenu = await ctx.agent.clickByTexts(page, ['我的采购项目', '采购申请', '个人业务']).catch(() => false);
      if (clickedMenu) {
        await safeSleep(900);
      }
    }

    const preOpenPages = new Set(page.context().pages());
    const clickedEntry = await ctx.agent
      .clickByTexts(page, ['发起采购申请', '发起采购', ctx.plan.procurementEntryLabel, '新建采购', '直购备案'], {
        interactiveOnly: true,
      })
      .catch(() => false);

    if (clickedEntry) {
      await safeSleep(900);
      const popWin = page
        .context()
        .pages()
        .find((w) => !w.isClosed() && !preOpenPages.has(w));
      if (popWin) {
        await popWin.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {});
        await popWin.bringToFront().catch(() => {});
        page = popWin;
      }

      // 处理点击「发起采购申请」后弹出的「1万以下直购备案 / 货物类 / 服务类」入口选择弹窗
      const chooserRes = await handleProcurementEntryChooserDialog(ctx, page);
      if (chooserRes.targetPage && !chooserRes.targetPage.isClosed()) {
        page = chooserRes.targetPage;
      }
      await safeSleep(500);
      inApplyForm = await isProcurementApplyFormPage(page);
    }

    // 闸门一结果核验未通过 → 立即唤醒通义千问视觉读屏自愈（意图 procurement.open_apply_form）并沉淀站点经验库！
    if (!inApplyForm && !page.isClosed()) {
      const categoryLabel = ctx.plan.branch === 'pure_service' ? '服务类' : '货物类';
      const beforeRescuePages = new Set(page.context().pages());
      const rescueEntry = await ctx.agent.rescueOrReplayUi({
        page,
        system: 'procurement',
        intentKey: 'procurement.open_apply_form',
        intentLabel: '采购系统点击「发起采购申请」并选择入口进入填报表单',
        goalDescription: `在采购管理系统中点击蓝色的「发起采购申请」按钮（若在首页先点左侧「我的采购项目」）；若弹出入口/类型选择弹窗，请选择「${ctx.plan.procurementEntryLabel}」和「${categoryLabel}」并点确定，直到真正打开包含「项目名称、经费来源、申购理由、供应商」等字段的新建采购申请填报表单页（严禁停留在「我的采购项目」列表页，严禁在列表右侧搜索框输入项目名称！）。`,
        failureContext: clickedEntry
          ? '常规脚本点击入口后仍停留在「我的采购项目」列表页或入口选择弹窗，未真正进入采购申请填报表单页'
          : '常规脚本未能在采购管理系统找到并点击「发起采购申请」按钮进入填报表单页',
        verifySuccess: async (p) => {
          if (await isProcurementApplyFormPage(p)) return true;
          const newTab = p.context().pages().find((w) => !w.isClosed() && !beforeRescuePages.has(w));
          if (newTab && (await isProcurementApplyFormPage(newTab))) {
            page = newTab;
            return true;
          }
          return false;
        },
        onLog: makeVisualLogger(ctx),
      });

      if (rescueEntry.ok) {
        const newTab = page
          .context()
          .pages()
          .find((w) => !w.isClosed() && !beforeRescuePages.has(w));
        if (newTab && (await isProcurementApplyFormPage(newTab))) {
          page = newTab;
        }
        inApplyForm = await isProcurementApplyFormPage(page);
      }
    }
  }

  // 准入硬闸门：如果此时仍不在真正的采购申请表单页，立刻报错阻断，绝不允许在列表搜索框乱填并伪造「等领导审批」！
  if (!inApplyForm) {
    const errShot = await captureScreenshot(ctx, page, 'procurement', 'proc_form_entry_failed');
    return {
      outcome: 'error',
      message: `未能进入采购管理系统「${ctx.plan.procurementEntryLabel}」新建申请填报表单（当前可能仍停留在「我的采购项目」列表页或入口选择弹窗）。为防止误填列表搜索框，已中止执行。请点击「查看浏览器现场」点开「发起采购申请 → 选好入口进入表单」后重试，或点击「我来示范点一次」教会机器人！`,
      fillLogs,
      screenshotPath: errShot,
      teachContext: {
        system: 'procurement',
        intentKey: 'procurement.open_apply_form',
        intentLabel: '采购系统点击「发起采购申请」并选择入口进入填报表单',
      },
    };
  }

  await page.bringToFront().catch(() => {});
  await safeSleep(300);

  // 反向采集系统自动带出的申购单位和联系人（含电话）
  const sysDept = await ctx.agent.readByLabels(page, ['申购单位']);
  const sysContact = await ctx.agent.readByLabels(page, ['联系人'], { excludeKeywords: ['供应商'] });
  let applicantName = ctx.caseData.applicantName;
  let applicantPhone = ctx.caseData.applicantPhone;
  if (sysContact) {
    const pm = sysContact.match(/1\d{10}/);
    if (pm) {
      applicantPhone = pm[0];
      applicantName = sysContact.replace(pm[0], '').trim() || applicantName;
    } else if (!applicantName) {
      applicantName = sysContact;
    }
    ctx.db.enrichMemoryFromCollected({ applicantName, applicantPhone, applicantDept: sysDept });
  }

  // ==================== 闸门二：表单填报与覆盖率核验 ====================
  const step2Pairs: [string, string[], string, { excludeKeywords?: string[] }?][] = [
    ['*项目名称', ['项目名称', '采购内容的简写'], ctx.caseData.projectName],
    ['*经费来源', ['经费来源'], ctx.caseData.fundingSource],
    ['*申购理由', ['申购理由'], ctx.caseData.applyReason],
    ['*项目用途', ['项目用途'], ctx.caseData.projectUsage || '教学'],
    ['*供应商', ['供应商', '供应商名称'], ctx.caseData.supplierName, { excludeKeywords: ['联系人', '电话', '地址', '账号', '银行'] }],
    ['*供应商联系人', ['供应商联系人'], ctx.caseData.supplierContact],
    ['*供应商联系电话', ['供应商联系电话'], ctx.caseData.supplierPhone],
    ['供应商地址', ['供应商地址'], ctx.caseData.supplierAddress],
  ];

  for (const [label, candidates, val, opts] of step2Pairs) {
    if (!val) continue;
    const res = await ctx.agent.fillByLabels(page, candidates, val, opts);
    fillLogs.push({
      label,
      value: val,
      status: res.ok ? 'filled' : res.skipped ? 'skipped' : 'failed',
      confidence: 'high',
      track: 'script',
      reason: res.reason,
    });
  }

  // 上传 OA 批复单及规则要求的额外附件（如 1万以上《采购文件审批表》《比价单》）
  const procAttachments = ctx.db
    .listAttachments(ctx.caseData.id)
    .filter((a) =>
      ['oa_approval_pdf', 'procurement_approval_form_pdf', 'quote_file', 'contract_pdf', 'budget_or_minutes'].includes(a.kind)
    );
  if (procAttachments.length > 0) {
    await ctx.agent.uploadFiles(page, procAttachments.map((a) => a.localPath), '附件');
  }

  // Step 3：若当前页尚未展示 Excel 导入控件，再点击「下一步 / 采购明细」并校验是否成功切入明细页
  const hasExcelImportNow = async (p: Page): Promise<boolean> => {
    for (const f of p.frames().filter((fr) => !fr.isDetached())) {
      const ok = await f
        .evaluate(() => {
          const fileInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'));
          if (
            fileInputs.some((el) =>
              /导入|excel|明细|xlsx/i.test(`${el.name} ${el.id} ${el.accept} ${el.closest('td,div,tr')?.textContent || ''}`)
            )
          ) {
            return true;
          }
          return /批量导入|导入明细|导入Excel|下载模板/.test(document.body?.innerText || '');
        })
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  };

  if (!(await hasExcelImportNow(page))) {
    const nextStepRes = await actAndVerifyOrRescue(ctx, page, ['下一步', '采购明细'], {
      system: 'procurement',
      intentKey: 'procurement.next_step',
      intentLabel: '采购系统进入「采购明细 / 下一步」',
      goalDescription: '在当前采购申请表单点击「下一步」或「采购明细」标签，切换到可批量导入 7 列 Excel 明细的界面。',
      clickOptions: { interactiveOnly: true },
      verify: hasExcelImportNow,
    });
    if (!nextStepRes.ok) {
      warnings.push(`未能自动切换到「采购明细」导入页（${nextStepRes.reason || '请核对向导步骤'}）`);
    }
    await safeSleep(250);
  }

  const upExcel = await ctx.agent.uploadFiles(page, [excelRes.attachment.localPath], '导入');
  fillLogs.push({
    label: 'Step3 批量导入7列Excel',
    value: excelRes.attachment.fileName,
    status: upExcel.ok ? 'filled' : 'skipped',
    confidence: 'high',
    track: 'script',
    reason: upExcel.reason,
  });
  if (!upExcel.ok) {
    warnings.push(`采购明细 7 列 Excel 未能自动导入（${upExcel.reason || '请核对明细页导入按钮'}）`);
  }

  // Step 4：常用经费卡快捷预填（按校内规则：严禁填报/采集 *本次使用）
  if (ctx.caseData.fundingCardId) {
    const card = ctx.memory.fundingCards.find((c) => c.id === ctx.caseData.fundingCardId);
    if (card) {
      await ctx.agent.fillByLabels(page, ['经费账号'], card.accountNo);
      await ctx.agent.fillByLabels(page, ['经费名称'], card.fundName);
      await ctx.agent.fillByLabels(page, ['经费主管部门'], card.department);
      await ctx.agent.fillByLabels(page, ['经费负责人'], card.owner, { excludeKeywords: ['电话'] });
    }
  }

  // Step 5：相关人员（如部门副职）
  const reviewer = ctx.caseData.reviewerName || ctx.memory.reviewers[0] || '';
  if (reviewer) {
    const rRev = await ctx.agent.fillByLabels(page, ['相关人员', '部门副职', '审核人'], reviewer);
    fillLogs.push({ label: '相关人员', value: reviewer, status: rRev.ok ? 'filled' : 'skipped', confidence: 'high', track: 'script', reason: rRev.reason });
  }

  // Track 2 AI 自感知补位（特别适用于 1 万以上新页面字段）
  const aiRes = await ctx.agent.fillRemainingFieldsWithAiAndExperience({
    page,
    system: 'procurement',
    stage: 'procurement',
    caseData: ctx.caseData,
    memoryProfile: ctx.memory,
    learnedRules: ctx.learnedRules,
  });
  fillLogs.push(...aiRes.logs);

  const filledCoreCount = fillLogs.filter((l) => l.status === 'filled').length;
  const shot = await captureScreenshot(ctx, page, 'procurement', 'proc_filled');

  if (filledCoreCount < 2) {
    return {
      outcome: 'error',
      message: `采购申请表单真实填报项不足（仅成功写入 ${filledCoreCount} 项，疑似页面控件结构变化或尚未进入完整申请单）。已阻断提交并避免误标状态，请查看浏览器现场或使用示范教学。`,
      fillLogs,
      screenshotPath: shot,
      teachContext: {
        system: 'procurement',
        intentKey: 'procurement.open_apply_form',
        intentLabel: '采购系统进入采购申请填报表单',
      },
    };
  }

  if (aiRes.questionsForUser.length > 0) {
    return {
      outcome: 'needs_input',
      message: '采购管理系统存在需确认的必填项',
      fillLogs,
      screenshotPath: shot,
      pendingInteraction: {
        id: `int_proc_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'missing_field',
        stage: 'procurement',
        title: '采购申请需补充信息',
        description: '检测到当前采购表单有以下必填项尚未完善，请补充后继续：',
        questions: aiRes.questionsForUser,
        createdAt: new Date().toISOString(),
      },
    };
  }

  const requiredProcLabels = ['*项目名称', ...(ctx.caseData.fundingSource ? ['*经费来源'] : [])];
  const canSilent =
    forceSubmitNow ||
    shouldSilentSubmit(ctx.submitPolicy, 'procurement', ctx.plan, fillLogs, warnings, {
      minFilledCount: 2,
      requiredFilledLabels: requiredProcLabels,
    });

  if (!canSilent) {
    return {
      outcome: 'needs_submit_confirm',
      message: '采购申请单已自动填好，请核对后提交',
      updatedCase: { applicantName, applicantPhone, applicantDept: sysDept || ctx.caseData.applicantDept },
      fillLogs,
      screenshotPath: shot,
      pendingInteraction: {
        id: `sub_proc_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'submit_confirm',
        stage: 'procurement',
        title: '核对采购申请并提交',
        description: `已按「${ctx.plan.procurementEntryLabel}」自动填完采购信息（成功填入 ${filledCoreCount} 项）并导入 ${ctx.caseData.items.length} 条明细。`,
        submitSummary: {
          stageLabel: `环节二：${ctx.plan.procurementEntryLabel}`,
          riskLevel: ctx.submitPolicy,
          keyFields: [
            { label: '项目名称', value: ctx.caseData.projectName, confidence: 'high' },
            { label: '预算总额', value: `¥${getEffectiveTotalAmount(ctx.caseData).toFixed(2)}`, confidence: 'high' },
            { label: '经费来源', value: ctx.caseData.fundingSource, confidence: 'high' },
            { label: '供应商', value: ctx.caseData.supplierName || '待定', confidence: 'high' },
            { label: '明细导入文件', value: excelRes.attachment.fileName, confidence: 'high' },
          ],
          attachments: [excelRes.attachment.fileName, ...procAttachments.map((a) => a.fileName)],
          screenshotPath: shot,
          warnings,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  // ==================== 闸门三：提交后客观业务结果硬核验（未核验到提交回执/追踪号/列表审核中记录，绝不标为「等领导审批」！）====================
  const projKey = (ctx.caseData.projectName || ctx.caseData.shortName || '').replace(/\s+/g, '').slice(0, 8);
  let verifiedEvidence = '';
  let detectedTrackingNo = ctx.caseData.procurementTrackingNo || '';

  const verifyProcurementSubmitted = async (targetPage: Page): Promise<boolean> => {
    if (targetPage.isClosed()) {
      verifiedEvidence = '采购申请提交后填报窗口已正常关闭';
      return true;
    }
    const errText = await detectPageValidationError(targetPage);
    if (errText) return false;

    for (const frame of targetPage.frames().filter((f) => !f.isDetached())) {
      const probe = await frame
        .evaluate((pKey: string) => {
          const bodyTxt = document.body?.innerText || '';
          const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .el-table__row, .ant-table-row, .list-row'));
          const hitRow = pKey
            ? rows.find((r) => !r.closest('thead') && (r.innerText || '').replace(/\s+/g, '').includes(pKey))
            : undefined;
          const rowTxt = hitRow ? (hitRow.innerText || '').replace(/\s+/g, ' ').trim() : '';
          const rowTrack = rowTxt.match(/\b(20\d{10})\b/)?.[1] || '';
          const rowHasStatus = /审核中|审批中|审批通过|已通过|审核通过|待验收|执行中|准备中/.test(rowTxt);

          const toastMatch = bodyTxt.match(/(提交成功|申请已提交|发起成功|提交审批成功|已提交审核)/);
          const bodyTrackMatch = toastMatch ? bodyTxt.match(/\b(20\d{10})\b/)?.[1] || '' : '';
          const emptyList = /抱歉，没有找到相关的数据|共\s*0\s*项/.test(bodyTxt);

          return {
            hasMatchedRow: Boolean(hitRow),
            rowHasStatus,
            rowTrack,
            toast: toastMatch?.[1] || '',
            bodyTrack: bodyTrackMatch,
            emptyList,
          };
        }, projKey)
        .catch(() => null);
      if (!probe) continue;

      if (probe.hasMatchedRow && (probe.rowTrack || probe.rowHasStatus)) {
        if (probe.rowTrack) detectedTrackingNo = probe.rowTrack;
        verifiedEvidence = probe.rowTrack
          ? `已核验：采购列表已生成追踪号 ${probe.rowTrack} 并进入审批流`
          : '已核验：采购列表已出现本项目审核/审批记录';
        return true;
      }
      if (probe.toast) {
        if (probe.bodyTrack) detectedTrackingNo = probe.bodyTrack;
        verifiedEvidence = `已核验：采购系统返回「${probe.toast}」${probe.bodyTrack ? `（追踪号 ${probe.bodyTrack}）` : ''}`;
        return true;
      }
    }
    return false;
  };

  const submitRes = await actAndVerifyOrRescue(ctx, page, ['提交申请', '确认提交', '提交'], {
    system: 'procurement',
    intentKey: 'procurement.submit',
    intentLabel: '采购管理系统提交采购申请',
    goalDescription:
      '点击当前采购申请表单底部/顶部的「提交申请 / 确认提交 / 提交」按钮完成提交（如弹出二次确认对话框请一并点击「确定」），直到页面出现提交成功提示、追踪号或跳转回列表显示本项目「审核中」。',
    clickOptions: { interactiveOnly: true },
    verify: verifyProcurementSubmitted,
    postClickWaitMs: 650,
  });

  if (!submitRes.ok) {
    const errText = await detectPageValidationError(page);
    const errShot = await captureScreenshot(ctx, page, 'procurement', 'proc_submit_unverified');
    return {
      outcome: 'error',
      message: `采购申请未能通过提交后结果核验${errText ? `（页面提示：${errText}）` : ''}：未检测到提交成功回执、追踪号或「我的采购项目」审核中记录，因此**未将状态标为等待领导审批**。${submitRes.reason ? `（${submitRes.reason}）` : ''}请查看浏览器现场核对并提交，或点击「我来示范点一次」。`,
      fillLogs,
      screenshotPath: errShot,
      teachContext: {
        system: 'procurement',
        intentKey: 'procurement.submit',
        intentLabel: '采购管理系统提交采购申请',
      },
    };
  }

  const afterShot = await captureScreenshot(ctx, page, 'procurement', 'proc_submitted');
  const finalVerifyNote =
    verifiedEvidence || `已核验：采购申请已真实提交${detectedTrackingNo ? `（追踪号 ${detectedTrackingNo}）` : ''}`;
  ctx.log('success', 'script', `采购申请已提交并核验通过：${finalVerifyNote}`, afterShot);

  return {
    outcome: 'submitted_awaiting_approval',
    message: `采购申请已提交并核验通过${detectedTrackingNo ? `（追踪号 ${detectedTrackingNo}）` : ''}，后台将定时巡检审批并静默导出《采购申请表.pdf》。`,
    updatedCase: {
      procurementTrackingNo: detectedTrackingNo || ctx.caseData.procurementTrackingNo,
      procurementSubmitDate: formatBeijingDate(),
      lastPollAt: new Date().toISOString(),
      lastPollSummary: finalVerifyNote,
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'procurement', finalVerifyNote),
      applicantName,
      applicantPhone,
      applicantDept: sysDept || ctx.caseData.applicantDept,
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}

export async function pollProcurementApprovalAndExport(
  ctx: PlaybookContext
): Promise<{
  approved: boolean;
  pdfExportFailed?: boolean;
  trackingNo?: string;
  verifiedSummary?: string;
  screenshotPath?: string;
  attachment?: AttachmentMeta;
  message: string;
}> {
  const openRes = await ctx.session.openSystem('procurement');
  if (!openRes.ok || !openRes.page) return { approved: false, message: openRes.message };
  const page = openRes.page;
  await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});

  const projKey = (ctx.caseData.projectName || ctx.caseData.shortName || '').replace(/\s+/g, '').slice(0, 8);
  const trackHint = (ctx.caseData.procurementTrackingNo || '').trim();

  // 严禁把全页其他历史已成交项目的“审批通过”误判为本项目！必须命中包含本项目名或追踪号的真实数据行
  let info = { foundRow: false, approved: false, trackingNo: '', rowStatus: '' };
  for (const frame of page.frames().filter((f) => !f.isDetached())) {
    const res = await frame
      .evaluate(
        ({ pKey, tHint }) => {
          const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .el-table__row, .ant-table-row, .list-row'));
          const hit = rows.find((r) => {
            if (r.closest('thead')) return false;
            const txt = (r.innerText || r.textContent || '').replace(/\s+/g, '');
            if (!txt) return false;
            if (tHint && txt.includes(tHint)) return true;
            return Boolean(pKey && txt.includes(pKey));
          });
          if (!hit) return null;
          const scope = (hit.innerText || hit.textContent || '').replace(/\s+/g, ' ').trim();
          const trackMatch = scope.match(/\b(20\d{10})\b/);
          const approved = /审批通过|已通过|审核通过|审核完成|待验收|已批准|已成交/.test(scope);
          const statusMatch = scope.match(/(审批通过|审核通过|审核完成|审批中|审核中|待验收|已驳回|被驳回|已撤回|已成交)/);
          return {
            foundRow: true,
            approved,
            trackingNo: trackMatch?.[1] || '',
            rowStatus: statusMatch?.[1] || '',
          };
        },
        { pKey: projKey, tHint: trackHint }
      )
      .catch(() => null);
    if (res) {
      info = res;
      break;
    }
  }

  if (!info.foundRow) {
    return {
      approved: false,
      message: '在「我的采购项目」列表中尚未查到本项目记录（若尚未真正发起，请点「核验/补发」重新发起）',
    };
  }
  if (!info.approved) {
    return {
      approved: false,
      trackingNo: info.trackingNo || trackHint || undefined,
      message: `采购申请审批中（当前列表状态：${info.rowStatus || '审核中'}${info.trackingNo ? `，追踪号 ${info.trackingNo}` : ''}）`,
    };
  }

  const prePages = new Set(page.context().pages());
  const popupPromise = page.context().waitForEvent('page', { timeout: 3500 }).catch(() => null);
  const printClickRes = await actAndVerifyOrRescue(ctx, page, ['打印申请表', '打印采购申请表', '打印单据', '打印'], {
    system: 'procurement',
    intentKey: 'procurement.print_form',
    intentLabel: '采购系统打开打印《采购申请表》',
    goalDescription: `在采购管理系统找到项目「${ctx.caseData.projectName}」对应的已审批通过记录，点击其「打印申请表 / 打印单据 / 打印」按钮打开可打印视图。`,
    clickOptions: { interactiveOnly: true },
    verify: async (p) => {
      const hasNew = p.context().pages().some((w) => !w.isClosed() && !prePages.has(w));
      if (hasNew) return true;
      return /print/i.test(p.url());
    },
  });

  const popped =
    (await popupPromise) ||
    page
      .context()
      .pages()
      .find((w) => !w.isClosed() && !prePages.has(w)) ||
    null;
  const printPage = popped || page;

  const exportRes = await ctx.session.exportVerifiedPdf(printPage, {
    expectedKeywords: [projKey, '采购', '申请表', '申请'],
    minTextLength: 10,
    docLabel: '《采购申请表.pdf》',
    waitTimeoutMs: 12000,
  });

  if (!exportRes.ok || !exportRes.buffer) {
    const errShot = await captureScreenshot(ctx, printPage, 'procurement', 'proc_pdf_invalid');
    if (printPage !== page) await printPage.close().catch(() => {});
    return {
      approved: false,
      pdfExportFailed: true,
      trackingNo: info.trackingNo || ctx.caseData.procurementTrackingNo,
      screenshotPath: errShot,
      message: `采购审批已通过，但导出的《采购申请表.pdf》未通过正文质检（${exportRes.validation.reason}${!printClickRes.ok ? `；${printClickRes.reason}` : ''}），已拦截坏文件归档`,
    };
  }

  if (printPage !== page) await printPage.close().catch(() => {});

  const verifiedSummary = `已核验：采购审批已通过${info.trackingNo ? `（追踪号 ${info.trackingNo}）` : ''}，《采购申请表.pdf》正文质检通过（${exportRes.validation.pageCount}页/${exportRes.validation.textLength}字）`;
  const attachment = await ctx.archive.saveBufferToArchive(ctx.caseData, 'procurement_application_pdf', exportRes.buffer, {
    replaceExistingOfKind: true,
    note: verifiedSummary,
  });
  return {
    approved: true,
    trackingNo: info.trackingNo || ctx.caseData.procurementTrackingNo,
    verifiedSummary,
    attachment,
    message: `采购审批已通过并通过 PDF 正文质检，静默导出归档：${attachment.fileName}`,
  };
}

/**
 * 环节四：资产入库（普诺迪《资产综合管理系统 V2.36》，v1.2.0 三道核验闸门版）
 */
export async function runAssetPlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  const attachments = ctx.db.listAttachments(ctx.caseData.id);
  const invoiceAtt = attachments.find((a) => a.kind === 'invoice_original');
  const signedAccAtt = attachments.find((a) => a.kind === 'fast_acceptance_signed_pdf');
  const photoAtts = attachments.filter((a) => a.kind === 'physical_photo');

  // 检查前置线下文件：电子发票（入库必传）、固定资产需签章快速验收单与实物照
  const needSignedAcc = ctx.plan.needFastAcceptanceDoc && ctx.plan.assetBuckets.fixed.length > 0 && !signedAccAtt;
  const needPhotos = ctx.plan.needPhysicalPhoto && photoAtts.length === 0;
  const needInvoice = !invoiceAtt && ctx.caseData.invoices.length === 0;

  if (needInvoice || needSignedAcc || needPhotos) {
    let draftPath: string | undefined;
    if (needSignedAcc) {
      const draft = await ctx.archive.generateAndArchiveFastAcceptance(ctx.caseData);
      draftPath = draft.localPath;
    }
    return {
      outcome: 'needs_offline_files',
      message: '资产入库前请先拖入必需的线下/电子材料，机器人将自动识别命名并续跑',
      pendingInteraction: {
        id: `off_asset_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'offline_files',
        stage: 'asset',
        title: '资产入库前请补充线下材料',
        description: '只需把文件直接拖进下方区域，机器人会自动解析发票、命名归档并立即自动录入普诺迪资产系统：',
        offlineFilesRequest: {
          needFastAcceptanceSigned: needSignedAcc,
          fastAcceptanceDraftPath: draftPath,
          needInvoice,
          needPhysicalPhoto: needPhotos,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  const isAssetFormVisible = async (p: Page): Promise<boolean> => {
    if (p.isClosed()) return false;
    for (const f of p.frames().filter((fr) => !fr.isDetached())) {
      const ok = await f
        .evaluate(() => {
          const txt = document.body?.innerText || '';
          const inputs = document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]), select, textarea').length;
          return inputs >= 2 && /资产名称|耗材名称|单价|取得日期|保修期限|发票号/.test(txt);
        })
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  };

  let page = await ctx.session.findBestWindow({
    urlPatterns: ['asset', 'zcgl', 'pnd'],
    contentKeywords: ['资产名称', '保修期限', '低值耐用品', '固定资产', '普诺迪'],
    requiredFieldLabels: ['资产名称', '单价'],
  });
  if (!page) {
    const openRes = await ctx.session.openSystem('asset');
    if (!openRes.ok || !openRes.page) {
      return { outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error', message: openRes.message };
    }
    page = openRes.page;
  } else {
    ctx.log('info', 'script', '已自动识别并切换到普诺迪资产系统登记窗口');
  }

  const fillLogs: FieldFillLog[] = [];
  const inv = ctx.caseData.invoices[0];
  const allGoods = [
    ...ctx.plan.assetBuckets.fixed.map((it) => ({ item: it, bucket: 'fixed' as const })),
    ...ctx.plan.assetBuckets.lowValue.map((it) => ({ item: it, bucket: 'low_value' as const })),
    ...ctx.plan.assetBuckets.consumable.map((it) => ({ item: it, bucket: 'consumable' as const })),
  ];

  const entryNos = new Set<string>(ctx.caseData.assetEntryNos);
  for (const { item, bucket } of allGoods) {
    const tabName =
      bucket === 'low_value'
        ? '低值耐用品'
        : bucket === 'consumable'
          ? '易耗品'
          : item.goodsSubType === 'furniture'
            ? '家具'
            : item.goodsSubType === 'software'
              ? '无形资产'
              : item.goodsSubType === 'book'
                ? '图书和档案'
                : '设备';

    // 闸门一：若尚未进入资产登记表单，点击对应分类入口并核验是否出现登记表单
    if (!(await isAssetFormVisible(page))) {
      const openTabRes = await actAndVerifyOrRescue(ctx, page, [tabName, '资产登记', '新增'], {
        system: 'asset',
        intentKey: `asset.open_tab_${bucket}`,
        intentLabel: `普诺迪资产进入「${tabName}」登记`,
        goalDescription: `在普诺迪资产系统中点击「${tabName}」或「资产登记 / 新增」按钮，打开包含「资产名称 / 单价 / 发票号」的资产登记表单。`,
        verify: isAssetFormVisible,
      });
      if (!openTabRes.ok) {
        const errShot = await captureScreenshot(ctx, page, 'asset', 'asset_form_missing');
        return {
          outcome: 'error',
          message: `未能进入普诺迪资产系统「${tabName}」新增登记表单（${openTabRes.reason || '页面未出现资产登记表单'}），已停止执行。`,
          fillLogs,
          screenshotPath: errShot,
          teachContext: {
            system: 'asset',
            intentKey: `asset.open_tab_${bucket}`,
            intentLabel: `普诺迪资产进入「${tabName}」登记`,
          },
        };
      }
      await safeSleep(250);
    }

    const subtotal = Math.round(item.unitPrice * item.quantity * 100) / 100;
    const pairs: [string, string[], string, { excludeKeywords?: string[]; onlyIfEmpty?: boolean }?][] = [
      ['*台件/*批量', ['台件', '批量', '数量'], String(item.quantity)],
      ['*资产名称', ['资产名称', '耗材名称'], item.name],
      ['*单价(元)', ['单价(元)', '单价'], String(item.unitPrice)],
      ['*金额(元)', ['金额(元)', '金额'], String(subtotal), { excludeKeywords: ['单价', '合同'] }],
      ['*品牌', ['品牌'], item.brand || '*'],
      ['*规格/型号', ['规格/型号', '规格型号', '型号/规格'], item.spec || '/'],
      // 明确不填销售商/电话
      ['*厂家/*开发方', ['厂家', '开发方'], inv?.sellerName || ctx.caseData.supplierName, { excludeKeywords: ['销售商', '电话'] }],
      ['*取得日期', ['取得日期'], inv?.issueDate || ctx.caseData.deliveryDate],
      ['*保修期限', ['保修期限', '保修日期'], inv?.issueDate ? calcWarrantyDate(inv.issueDate) : ''],
      ['*发票号', ['发票号'], inv?.invoiceNumber || ''],
      ['*经手人', ['经手人'], ctx.caseData.applicantName || ctx.memory.applicantName, { excludeKeywords: ['电话'] }],
      ['*是否有合同', ['是否有合同'], ctx.plan.needContract ? '是' : '否'],
      ['备注', ['备注'], ctx.caseData.projectName],
      ['*使用单位', ['使用单位'], ctx.memory.assetPrefs.useDept, { onlyIfEmpty: true }],
      ['*存放地', ['存放地'], ctx.memory.assetPrefs.storageLocation, { onlyIfEmpty: true }],
      ['*使用人', ['使用人', '管理人'], ctx.memory.assetPrefs.userName || ctx.caseData.applicantName, { onlyIfEmpty: true, excludeKeywords: ['电话', '单位'] }],
    ];

    let itemFilledCount = 0;
    for (const [label, candidates, val, opts] of pairs) {
      if (!val) continue;
      const r = await ctx.agent.fillByLabels(page, candidates, val, opts);
      if (r.ok) itemFilledCount++;
      fillLogs.push({ label: `${item.name}-${label}`, value: val, status: r.ok ? 'filled' : 'skipped', confidence: 'high', track: 'script', reason: r.reason });
    }

    // 发票图片直接上传电子发票 PDF 文档
    if (invoiceAtt) {
      await ctx.agent.uploadFiles(page, [invoiceAtt.localPath], '发票');
    }
    if (bucket === 'fixed') {
      if (signedAccAtt) await ctx.agent.uploadFiles(page, [signedAccAtt.localPath], '验收');
      if (photoAtts.length > 0) await ctx.agent.uploadFiles(page, photoAtts.map((p) => p.localPath), '实物');
    }

    const aiRes = await ctx.agent.fillRemainingFieldsWithAiAndExperience({
      page,
      system: 'asset',
      stage: 'asset',
      caseData: ctx.caseData,
      memoryProfile: ctx.memory,
      learnedRules: ctx.learnedRules,
    });
    fillLogs.push(...aiRes.logs);

    if (aiRes.questionsForUser.length > 0) {
      const shot = await captureScreenshot(ctx, page, 'asset', 'asset_need_input');
      return {
        outcome: 'needs_input',
        message: `资产「${item.name}」登记页存在必填项需补充`,
        fillLogs,
        screenshotPath: shot,
        pendingInteraction: {
          id: `int_asset_${Date.now()}`,
          caseId: ctx.caseData.id,
          kind: 'missing_field',
          stage: 'asset',
          title: `资产登记需补充信息（${item.name}）`,
          description: '请补充以下信息后机器人将继续完成入库：',
          questions: aiRes.questionsForUser,
          createdAt: new Date().toISOString(),
        },
      };
    }

    if (itemFilledCount < 2) {
      const shot = await captureScreenshot(ctx, page, 'asset', 'asset_fill_insufficient');
      return {
        outcome: 'error',
        message: `资产「${item.name}」实际填报字段过少（仅 ${itemFilledCount} 项），疑似未正确定位资产表单，已阻断提交。`,
        fillLogs,
        screenshotPath: shot,
      };
    }

    // 闸门三：资产提交入库 + 提交结果核验
    if (forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'asset', ctx.plan, fillLogs, [], { minFilledCount: 2 })) {
      const submitAssetRes = await actAndVerifyOrRescue(ctx, page, ['提交入库', '提交审核', '保存并提交', '提交'], {
        system: 'asset',
        intentKey: 'asset.submit',
        intentLabel: '普诺迪资产提交入库',
        goalDescription: '点击普诺迪资产登记页的「提交入库 / 提交审核 / 保存并提交」按钮完成当前物资入库。',
        clickOptions: { interactiveOnly: true },
        verify: async (p) => {
          if (p.isClosed()) return true;
          if (await detectPageValidationError(p)) return false;
          const ok = await p
            .evaluate(() => {
              const txt = document.body?.innerText || '';
              return /\b(?:DJ|DD|CR)\d{8,12}\b|入库单号|提交成功|保存成功|登记成功/.test(txt);
            })
            .catch(() => false);
          return ok;
        },
      });
      if (!submitAssetRes.ok) {
        const errShot = await captureScreenshot(ctx, page, 'asset', 'asset_submit_failed');
        return {
          outcome: 'error',
          message: `普诺迪资产「${item.name}」未能通过提交入库核验（${submitAssetRes.reason || '未检测到入库单号或提交成功提示'}），未将资产入库标为已完成。`,
          fillLogs,
          screenshotPath: errShot,
          teachContext: {
            system: 'asset',
            intentKey: 'asset.submit',
            intentLabel: '普诺迪资产提交入库',
          },
        };
      }
      await safeSleep(400);
    }

    const foundNos = await page
      .evaluate(() => {
        const ms = [...(document.body?.innerText || '').matchAll(/\b((?:DJ|DD|CR)\d{8,12})\b/g)];
        return ms.map((m) => m[1]);
      })
      .catch(() => []);
    foundNos.forEach((n) => entryNos.add(n));

    // 静默导出对应类别的入库单 PDF（带质检门禁，绝不归档灰屏/空白页）
    const exportAssetPdf = await ctx.session.exportVerifiedPdf(page, {
      expectedKeywords: [item.name.slice(0, 4), '入库', '资产', '低值', '易耗', '登记'],
      minTextLength: 10,
      docLabel: `《${tabName}入库单.pdf》`,
      waitTimeoutMs: 10000,
    });
    if (!exportAssetPdf.ok || !exportAssetPdf.buffer) {
      const errShot = await captureScreenshot(ctx, page, 'asset', 'asset_pdf_invalid');
      return {
        outcome: 'error',
        message: `资产「${item.name}」入库单 PDF 未通过正文质检（${exportAssetPdf.validation.reason}），已拦截坏文件归档。`,
        fillLogs,
        screenshotPath: errShot,
      };
    }

    const kind =
      bucket === 'fixed'
        ? 'asset_fixed_pdf'
        : bucket === 'low_value'
          ? 'asset_low_value_pdf'
          : 'asset_consumable_pdf';
    await ctx.archive.saveBufferToArchive(ctx.caseData, kind, exportAssetPdf.buffer, {
      replaceExistingOfKind: true,
      note: `普诺迪资产入库核验通过（${exportAssetPdf.validation.pageCount}页/${exportAssetPdf.validation.textLength}字）`,
    });
  }

  const shot = await captureScreenshot(ctx, page, 'asset', 'asset_done');
  const assetVerify = `已核验：完成 ${allGoods.length} 条资产入库${entryNos.size > 0 ? `（单号 ${Array.from(entryNos).join('、')}）` : ''}，入库单 PDF 正文质检通过`;
  ctx.log('success', 'script', assetVerify, shot);
  return {
    outcome: 'completed',
    message: `已完成 ${allGoods.length} 条物资的普诺迪资产入库并通过入库单 PDF 质检归档。`,
    updatedCase: {
      assetEntryNos: Array.from(entryNos),
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'asset', assetVerify),
    },
    fillLogs,
    screenshotPath: shot,
  };
}

/**
 * 环节三：采购验收入库（v1.2.0 三道核验闸门版）
 */
export async function runAcceptancePlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  const attachments = ctx.db.listAttachments(ctx.caseData.id);
  const signedAcc = attachments.find((a) => a.kind === 'fast_acceptance_signed_pdf');
  const assetReceiptPdf = attachments.find(
    (a) => a.kind === 'asset_low_value_pdf' || a.kind === 'asset_consumable_pdf' || a.kind === 'asset_fixed_pdf'
  );

  // 需要纸质快速验收单但尚未回传签章扫描件时，自动生成 .docx 并通知经办人打印签章拖回
  if (ctx.plan.needFastAcceptanceDoc && !signedAcc) {
    const draft = await ctx.archive.generateAndArchiveFastAcceptance(ctx.caseData);
    return {
      outcome: 'needs_offline_files',
      message: '已自动填好《快速验收单.docx》，请打印签字盖章后扫描拖回，机器人将自动完成验收',
      pendingInteraction: {
        id: `off_acc_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'offline_files',
        stage: 'acceptance',
        title: '请打印《快速验收单》签章并拖回扫描件',
        description: ctx.plan.fastAcceptanceReason,
        offlineFilesRequest: {
          needFastAcceptanceSigned: true,
          fastAcceptanceDraftPath: draft.localPath,
          needInvoice: false,
          needPhysicalPhoto: false,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  const isAcceptanceFormVisible = async (p: Page): Promise<boolean> => {
    if (p.isClosed()) return false;
    for (const f of p.frames().filter((fr) => !fr.isDetached())) {
      const ok = await f
        .evaluate(() => {
          const txt = document.body?.innerText || '';
          const hasInputs = document.querySelectorAll('input:not([type="hidden"]):not([type="button"]), textarea').length >= 1;
          return hasInputs && /验收时间|验收日期|验收报告|采购验收入库/.test(txt);
        })
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  };

  const reportToUpload = ctx.plan.needFastAcceptanceDoc ? signedAcc : assetReceiptPdf || signedAcc;
  let page = await ctx.session.findBestWindow({
    urlPatterns: ['purchase', 'procurement', 'accept'],
    contentKeywords: ['采购验收入库', '验收时间', '验收报告'],
    requiredFieldLabels: ['验收时间'],
  });
  if (!page) {
    const openRes = await ctx.session.openSystem('procurement');
    if (!openRes.ok || !openRes.page) {
      return { outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error', message: openRes.message };
    }
    page = openRes.page;
  } else {
    ctx.log('info', 'script', '已自动识别并切换到采购验收入库窗口');
  }
  const fillLogs: FieldFillLog[] = [];

  // 闸门一：确认进入采购验收入库填报表单
  if (!(await isAcceptanceFormVisible(page))) {
    const accPopup = await ctx.session.clickAndCaptureTargetWindow(
      page,
      ['采购验收入库', '验收入库', '发起验收', '快速验收'],
      { contentKeywords: ['验收时间', '验收报告'], requiredFieldLabels: ['验收时间'] },
      3500
    );
    if (accPopup) page = accPopup;
    await safeSleep(300);

    if (!(await isAcceptanceFormVisible(page))) {
      const rescueAccOpen = await ctx.agent.rescueOrReplayUi({
        page,
        system: 'acceptance',
        intentKey: 'acceptance.open_form',
        intentLabel: '采购系统进入「采购验收入库」填报表单',
        goalDescription: '在采购管理系统点击左侧「采购验收入库」或对应项目的「发起验收」按钮，进入包含「验收时间」「验收报告」的验收填报界面。',
        failureContext: '常规脚本未能在采购系统切入「采购验收入库」填报表单',
        verifySuccess: isAcceptanceFormVisible,
        onLog: makeVisualLogger(ctx),
      });
      if (!rescueAccOpen.ok && !(await isAcceptanceFormVisible(page))) {
        const errShot = await captureScreenshot(ctx, page, 'acceptance', 'acc_form_missing');
        return {
          outcome: 'error',
          message: `未能进入「采购验收入库」填报表单（${rescueAccOpen.reason || '未找到验收时间/验收报告输入框'}），已中止执行。`,
          fillLogs,
          screenshotPath: errShot,
          teachContext: {
            system: 'acceptance',
            intentKey: 'acceptance.open_form',
            intentLabel: '采购系统进入「采购验收入库」填报表单',
          },
        };
      }
    }
  }

  const accDate = ctx.caseData.acceptanceDate || formatBeijingDate();
  const rDate = await ctx.agent.fillByLabels(page, ['验收时间', '验收日期'], accDate);
  fillLogs.push({ label: '*验收时间', value: accDate, status: rDate.ok ? 'filled' : 'skipped', confidence: 'high', track: 'script', reason: rDate.reason });

  if (reportToUpload) {
    const rUp = await ctx.agent.uploadFiles(page, [reportToUpload.localPath], '验收');
    fillLogs.push({
      label: '*验收报告',
      value: reportToUpload.fileName,
      status: rUp.ok ? 'filled' : 'failed',
      confidence: 'high',
      track: 'script',
      reason: rUp.reason,
    });
  }

  const aiRes = await ctx.agent.fillRemainingFieldsWithAiAndExperience({
    page,
    system: 'acceptance',
    stage: 'acceptance',
    caseData: ctx.caseData,
    memoryProfile: ctx.memory,
    learnedRules: ctx.learnedRules,
  });
  fillLogs.push(...aiRes.logs);

  const shot = await captureScreenshot(ctx, page, 'acceptance', 'acc_filled');
  if (aiRes.questionsForUser.length > 0) {
    return {
      outcome: 'needs_input',
      message: '验收页面有未知必填字段需确认',
      fillLogs,
      screenshotPath: shot,
      pendingInteraction: {
        id: `int_acc_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'missing_field',
        stage: 'acceptance',
        title: '采购验收页需补充信息',
        description: '机器人自动识别出以下新必填项（填完后将记住供下次自动填）：',
        questions: aiRes.questionsForUser,
        createdAt: new Date().toISOString(),
      },
    };
  }

  if (forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'acceptance', ctx.plan, fillLogs, [], { minFilledCount: 1 })) {
    const submitAccRes = await actAndVerifyOrRescue(ctx, page, ['提交验收', '确认提交', '提交'], {
      system: 'acceptance',
      intentKey: 'acceptance.submit',
      intentLabel: '采购系统提交验收入库',
      goalDescription: '点击当前采购验收入库表单的「提交验收 / 确认提交 / 提交」按钮完成验收提交。',
      clickOptions: { interactiveOnly: true },
      verify: async (p) => {
        if (p.isClosed()) return true;
        if (await detectPageValidationError(p)) return false;
        return p
          .evaluate(() => /打印办结通知书|办结通知书|验收成功|提交成功|已验收/.test(document.body?.innerText || ''))
          .catch(() => false);
      },
    });
    if (!submitAccRes.ok) {
      const errShot = await captureScreenshot(ctx, page, 'acceptance', 'acc_submit_failed');
      return {
        outcome: 'error',
        message: `采购验收入库未能通过提交结果核验（${submitAccRes.reason || '未检测到验收成功或办结通知书入口'}），未标为已完成。`,
        fillLogs,
        screenshotPath: errShot,
        teachContext: {
          system: 'acceptance',
          intentKey: 'acceptance.submit',
          intentLabel: '采购系统提交验收入库',
        },
      };
    }
    await safeSleep(400);
  } else {
    return {
      outcome: 'needs_submit_confirm',
      message: '采购验收单已填好，请核对后提交',
      fillLogs,
      screenshotPath: shot,
      pendingInteraction: {
        id: `sub_acc_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'submit_confirm',
        stage: 'acceptance',
        title: '核对采购验收入库并提交',
        description: '验收日期与验收报告已自动就绪。',
        submitSummary: {
          stageLabel: '环节三：采购验收入库',
          riskLevel: ctx.submitPolicy,
          keyFields: [
            { label: '验收时间', value: accDate, confidence: 'high' },
            { label: '验收报告文件', value: reportToUpload?.fileName || '未上传', confidence: 'high' },
          ],
          attachments: reportToUpload ? [reportToUpload.fileName] : [],
          screenshotPath: shot,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  // 静默导出《办结通知书.pdf》（带正文质检）
  const prePages = new Set(page.context().pages());
  const popupPromise = page.context().waitForEvent('page', { timeout: 3500 }).catch(() => null);
  await actAndVerifyOrRescue(ctx, page, ['打印办结通知书', '打印单据', '办结通知书'], {
    system: 'acceptance',
    intentKey: 'acceptance.print_notice',
    intentLabel: '采购验收打开打印《办结通知书》',
    goalDescription: '点击当前页面的「打印办结通知书 / 打印单据 / 办结通知书」按钮打开办结通知书打印页。',
    clickOptions: { interactiveOnly: true },
    verify: async (p) => p.context().pages().some((w) => !w.isClosed() && !prePages.has(w)) || /notice|print/i.test(p.url()),
  });
  const printPage =
    (await popupPromise) ||
    page
      .context()
      .pages()
      .find((w) => !w.isClosed() && !prePages.has(w)) ||
    page;

  const exportNotice = await ctx.session.exportVerifiedPdf(printPage, {
    expectedKeywords: ['办结', '通知书', '验收', (ctx.caseData.projectName || '').slice(0, 6)],
    minTextLength: 8,
    docLabel: '《办结通知书.pdf》',
    waitTimeoutMs: 10000,
  });

  if (!exportNotice.ok || !exportNotice.buffer) {
    const errShot = await captureScreenshot(ctx, printPage, 'acceptance', 'acc_notice_invalid');
    if (printPage !== page) await printPage.close().catch(() => {});
    return {
      outcome: 'error',
      message: `采购验收已完成提交，但《办结通知书.pdf》未通过正文质检（${exportNotice.validation.reason}），已拦截坏文件归档。`,
      fillLogs,
      screenshotPath: errShot,
    };
  }

  if (printPage !== page) await printPage.close().catch(() => {});

  const accVerify = `已核验：采购验收提交通过，《办结通知书.pdf》正文质检通过（${exportNotice.validation.pageCount}页/${exportNotice.validation.textLength}字）`;
  const noticeAtt = await ctx.archive.saveBufferToArchive(ctx.caseData, 'completion_notice_pdf', exportNotice.buffer, {
    replaceExistingOfKind: true,
    note: accVerify,
  });
  ctx.log('success', 'script', `采购验收完成并核验通过，归档：${noticeAtt.fileName}`, shot);

  return {
    outcome: 'completed',
    message: `采购验收已完成并通过质检，静默导出《${noticeAtt.fileName}》。`,
    updatedCase: {
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'acceptance', accVerify),
    },
    fillLogs,
    screenshotPath: shot,
  };
}

/**
 * 环节五：财务报销（神州浩天《网上自助报账平台》，v1.2.0 三道核验闸门版）
 */
export async function runFinancePlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  const attachments = ctx.db.listAttachments(ctx.caseData.id);
  const invoiceAtt = attachments.find((a) => a.kind === 'invoice_original');

  if (!invoiceAtt && ctx.caseData.invoices.length === 0) {
    return {
      outcome: 'needs_offline_files',
      message: '财务报销前请先拖入电子发票 PDF',
      pendingInteraction: {
        id: `off_fin_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'offline_files',
        stage: 'finance',
        title: '请拖入电子发票 PDF',
        description: '机器人将自动离线解析 20 位发票号、开票日期、价税合计与销售方银行信息并填入网报系统。',
        offlineFilesRequest: {
          needFastAcceptanceSigned: false,
          needInvoice: true,
          needPhysicalPhoto: false,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  const isFinanceFormVisible = async (p: Page): Promise<boolean> => {
    if (p.isClosed()) return false;
    for (const f of p.frames().filter((fr) => !fr.isDetached())) {
      const ok = await f
        .evaluate(() => {
          const txt = document.body?.innerText || '';
          const inputs = document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea').length;
          return inputs >= 2 && /发票号码|委托业务费|日常报销|资产报销|开票日期/.test(txt);
        })
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  };

  let page = await ctx.session.findBestWindow({
    urlPatterns: ['finance', 'wf', 'cw', 'baoxiao'],
    contentKeywords: ['日常报销', '资产报销', '发票号码', '委托业务费', '网上自助报账'],
    requiredFieldLabels: ['发票号码'],
  });
  if (!page) {
    const openRes = await ctx.session.openSystem('finance');
    if (!openRes.ok || !openRes.page) {
      return { outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error', message: openRes.message };
    }
    page = openRes.page;
  } else {
    ctx.log('info', 'script', '已自动识别并切换到神州浩天网上报账窗口');
  }
  const fillLogs: FieldFillLog[] = [];
  const warnings: string[] = [];

  // 闸门一：确认进入「资产报销 / 日常报销」填报页
  if (!(await isFinanceFormVisible(page))) {
    const finPopup = await ctx.session.clickAndCaptureTargetWindow(
      page,
      [ctx.plan.financeEntry, '我要报销', '新建报销'],
      { contentKeywords: ['发票号码', '委托业务费', ctx.plan.financeEntry], requiredFieldLabels: ['发票号码'] },
      3500
    );
    if (finPopup) page = finPopup;
    await safeSleep(300);

    if (!(await isFinanceFormVisible(page))) {
      const rescueFinOpen = await ctx.agent.rescueOrReplayUi({
        page,
        system: 'finance',
        intentKey: 'finance.open_form',
        intentLabel: `神州浩天进入「${ctx.plan.financeEntry}」填报页`,
        goalDescription: `在神州浩天网上报账平台点击「${ctx.plan.financeEntry} / 我要报销 / 新建报销」，进入包含费用明细与「发票号码」的报销填报表单。`,
        failureContext: `常规脚本未能进入神州浩天「${ctx.plan.financeEntry}」填报页面`,
        verifySuccess: isFinanceFormVisible,
        onLog: makeVisualLogger(ctx),
      });
      if (!rescueFinOpen.ok && !(await isFinanceFormVisible(page))) {
        const errShot = await captureScreenshot(ctx, page, 'finance', 'finance_form_missing');
        return {
          outcome: 'error',
          message: `未能进入神州浩天「${ctx.plan.financeEntry}」填报表单（${rescueFinOpen.reason || '未检测到报销表单控件'}），已中止执行。`,
          fillLogs,
          screenshotPath: errShot,
          teachContext: {
            system: 'finance',
            intentKey: 'finance.open_form',
            intentLabel: `神州浩天进入「${ctx.plan.financeEntry}」填报页`,
          },
        };
      }
    }
  }

  // 采集报销业务编号 YB...
  const bizNo =
    (await page
      .evaluate(() => {
        const m = (document.body?.innerText || '').match(/\b(YB\d{10,16})\b/);
        return m ? m[1] : '';
      })
      .catch(() => '')) || ctx.caseData.financeBizNo;

  // Step 2：自动统计全部计入报销的 PDF 总页数 = 单据数
  const docCountInfo = calcFinanceDocPageCount(attachments);
  const totalAmount = getEffectiveTotalAmount(ctx.caseData);
  const expenseRowName = ctx.caseData.financeExpenseRow || '委托业务费';

  // 填充费用明细表格行（摘要 / 单据数 / 金额）
  const rowFilled = await page
    .evaluate(
      ({ rowName, summary, docPages, amount }) => {
        const trs = Array.from(document.querySelectorAll('tr'));
        const target = trs.find((tr) => (tr.textContent || '').includes(rowName) && tr.querySelectorAll('input').length >= 3);
        if (!target) return false;
        const inputs = Array.from(target.querySelectorAll<HTMLInputElement>('input')).filter((i) => i.type !== 'hidden');
        const setVal = (el: HTMLInputElement, v: string) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(el, v);
          else el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        if (inputs[0]) setVal(inputs[0], summary);
        if (inputs[1]) setVal(inputs[1], String(docPages));
        if (inputs[2]) setVal(inputs[2], String(amount));
        return true;
      },
      {
        rowName: expenseRowName,
        summary: ctx.caseData.projectName,
        docPages: Math.max(1, docCountInfo.totalPages),
        amount: totalAmount,
      }
    )
    .catch(() => false);

  fillLogs.push({
    label: `${expenseRowName}（摘要/单据数${docCountInfo.totalPages}页/金额${totalAmount}）`,
    value: `${ctx.caseData.projectName} | ${docCountInfo.totalPages}页 | ¥${totalAmount}`,
    status: rowFilled ? 'filled' : 'skipped',
    confidence: 'high',
    track: 'script',
  });

  // Step 3：税票录入（严格遵循 H6 护栏：输入20位发票号后动态等待 *价税合计，绝不写校验码）
  const inv = ctx.caseData.invoices[0];
  if (inv) {
    const rNum = await ctx.agent.fillByLabels(page, ['发票号码', '请输入发票号码'], inv.invoiceNumber);
    fillLogs.push({ label: '发票号码', value: inv.invoiceNumber, status: rNum.ok ? 'filled' : 'failed', confidence: 'high', track: 'script', reason: rNum.reason });
    await ctx.agent.fillByLabels(page, ['开票日期', '请选择开票日期'], inv.issueDate);

    if (inv.totalAmount > 0) {
      const rAmt = await ctx.agent.waitAndFillByLabels(page, ['价税合计'], String(inv.totalAmount), 3000, {
        excludeKeywords: ['校验码'],
      });
      fillLogs.push({ label: '*价税合计', value: String(inv.totalAmount), status: rAmt.ok ? 'filled' : 'failed', confidence: 'high', track: 'script', reason: rAmt.reason });
      if (!rAmt.ok) warnings.push('等待「*价税合计」动态出现超时，已保护未写入校验码');
    }

    if (invoiceAtt) {
      await ctx.agent.uploadFiles(page, [invoiceAtt.localPath], '发票');
    }
    // 若页面存在「发票查验 / 查验并绑定」按钮则点击查验
    const hasVerifyBtn = await page
      .evaluate(() => /发票查验|查验并绑定|查验/.test(document.body?.innerText || ''))
      .catch(() => false);
    if (hasVerifyBtn) {
      await actAndVerifyOrRescue(ctx, page, ['发票查验', '查验并绑定', '查验', '绑定'], {
        system: 'finance',
        intentKey: 'finance.verify_invoice',
        intentLabel: '神州浩天发票查验与绑定',
        goalDescription: '点击当前神州浩天报账页的「发票查验 / 查验并绑定 / 查验」按钮完成电子发票核验绑定。',
        clickOptions: { interactiveOnly: true },
      });
      await safeSleep(400);
    }

    // 对公支付信息辅助填写
    if (inv.sellerName || ctx.caseData.supplierName) {
      await ctx.agent.fillByLabels(page, ['对方单位', '收款单位'], inv.sellerName || ctx.caseData.supplierName);
    }
    if (inv.sellerBankName) {
      await ctx.agent.fillByLabels(page, ['对方银行', '开户银行'], inv.sellerBankName);
    }
    if (inv.sellerBankAccount) {
      await ctx.agent.fillByLabels(page, ['对方账号', '银行账号'], inv.sellerBankAccount);
    }
  }

  // Step 4：批量上传全部非发票佐证 PDF（自动过滤电子发票防止重复，文件名已严格 ≤50 汉字）
  const step4Files = attachments.filter(
    (a) => a.uploadToFinanceStep4 && a.kind !== 'invoice_original'
  );
  if (step4Files.length > 0) {
    const rUp = await ctx.agent.uploadFiles(page, step4Files.map((a) => a.localPath), '附件');
    fillLogs.push({
      label: `Step4 佐证附件（${step4Files.length}份）`,
      value: step4Files.map((a) => a.fileName).join('、'),
      status: rUp.ok ? 'filled' : 'skipped',
      confidence: 'high',
      track: 'script',
      reason: rUp.reason,
    });
  }

  // Track 2 AI 自感知补位（如资产报销特有字段）
  const aiRes = await ctx.agent.fillRemainingFieldsWithAiAndExperience({
    page,
    system: 'finance',
    stage: 'finance',
    caseData: ctx.caseData,
    memoryProfile: ctx.memory,
    learnedRules: ctx.learnedRules,
  });
  fillLogs.push(...aiRes.logs);

  const shot = await captureScreenshot(ctx, page, 'finance', 'finance_filled');

  // 校验发票总额与明细总额差异
  const itemsTotal = ctx.caseData.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
  if (inv && itemsTotal > 0 && Math.abs(inv.totalAmount - itemsTotal) > 0.01) {
    warnings.push(`电子发票金额（¥${inv.totalAmount.toFixed(2)}）与采购明细总额（¥${itemsTotal.toFixed(2)}）存在差异，请仔细核对！`);
  }

  // 财务报销默认走 L3 高风险确认闸门（除非用户点击了确认或主动降级策略）
  const canSilent =
    forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'finance', ctx.plan, fillLogs, warnings, { minFilledCount: 2 });
  if (!canSilent) {
    return {
      outcome: 'needs_submit_confirm',
      message: '财务报销单与全部附件已自动填好，请扫一眼《报销核对卡》后一键确认提交',
      updatedCase: { financeBizNo: bizNo },
      fillLogs,
      screenshotPath: shot,
      pendingInteraction: {
        id: `sub_fin_${Date.now()}`,
        caseId: ctx.caseData.id,
        kind: 'submit_confirm',
        stage: 'finance',
        title: `财务报销最终确认（${ctx.plan.financeEntry}）`,
        description: '涉及真实经费支出与对公打款，请核对以下关键信息后点击「确认提交」：',
        submitSummary: {
          stageLabel: `环节五：神州浩天 ${ctx.plan.financeEntry}`,
          riskLevel: 'L3_confirm',
          keyFields: [
            { label: '报销入口', value: ctx.plan.financeEntry, confidence: 'high' },
            { label: '报销业务编号', value: bizNo || '提交后生成', confidence: 'high' },
            { label: '报销总金额', value: `¥${totalAmount.toFixed(2)}`, confidence: 'high' },
            { label: '单据数（PDF总页数）', value: `${docCountInfo.totalPages} 页（共 ${docCountInfo.pdfCount} 份 PDF）`, confidence: 'high' },
            { label: '收款单位', value: inv?.sellerName || ctx.caseData.supplierName || '待核对', confidence: 'high' },
            { label: '对公账号', value: inv?.sellerBankAccount || '请于系统页核对', confidence: inv?.sellerBankAccount ? 'high' : 'medium' },
          ],
          attachments: step4Files.map((f) => `${f.fileName} (${f.pageCount}页)`),
          screenshotPath: shot,
          warnings,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  // 闸门三：财务最终提交 + 报错拦截核验
  const submitFinRes = await actAndVerifyOrRescue(ctx, page, ['正式提交', '提交审批', '提交报销', '提交'], {
    system: 'finance',
    intentKey: 'finance.submit',
    intentLabel: '神州浩天报账正式提交',
    goalDescription: '用户已完成 L3 财务核对确认，请点击神州浩天报账页面的「正式提交 / 提交审批 / 提交报销」按钮完成最终提交（如有二次确认弹窗请点确定）。',
    clickOptions: { interactiveOnly: true },
    expectCloseOnSuccess: true,
    verify: async (p) => {
      if (p.isClosed()) return true;
      const errMsg = await detectPageValidationError(p);
      return !errMsg;
    },
  });

  if (!submitFinRes.ok) {
    const errMsg = await detectPageValidationError(page);
    const errShot = await captureScreenshot(ctx, page, 'finance', 'finance_submit_failed');
    return {
      outcome: 'error',
      message: `神州浩天财务报销未能通过提交核验${errMsg ? `（页面提示：${errMsg}）` : ''}（${submitFinRes.reason || '未触发有效提交'}），未标为已完成。`,
      fillLogs,
      screenshotPath: errShot,
      teachContext: {
        system: 'finance',
        intentKey: 'finance.submit',
        intentLabel: '神州浩天报账正式提交',
      },
    };
  }

  await safeSleep(500);
  const afterShot = await captureScreenshot(ctx, page, 'finance', 'finance_submitted');
  const finVerify = `已核验：神州浩天「${ctx.plan.financeEntry}」正式提交成功且无校验报错${bizNo ? `（编号 ${bizNo}）` : ''}`;
  ctx.log('success', 'script', `${finVerify}，事项全流程闭环！`, afterShot);

  return {
    outcome: 'completed',
    message: `神州浩天「${ctx.plan.financeEntry}」已正式提交并核验通过，全流程办理闭环！`,
    updatedCase: {
      financeBizNo: bizNo,
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'finance', finVerify),
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}
