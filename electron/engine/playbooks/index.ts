import { ElementHandle, Frame, Page, Response as PwResponse } from 'playwright-core';
import {
  AssetCompletedItemRecord,
  AttachmentMeta,
  AutonomyLevel,
  calcFinanceDocPageCount,
  calcWarrantyDate,
  CaseData,
  EnhancedWorkflowPlan,
  extractPdfText,
  formatBeijingDate,
  getEffectiveTotalAmount,
  LearnedBusinessRule,
  MissingFieldQuestion,
  normalizeOaFlow,
  normalizePdfMatchText,
  OaApprovalLifecycleState,
  PendingInteraction,
  PendingSubmitRecord,
  ProcurementLifecycleState,
  StageVerificationRecord,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../../packages/core';
import { ArchiveManager } from '../../store/archiveManager';
import { LocalDb } from '../../store/localDb';
import { FieldFillLog, PageAgent } from '../pageAgent';
import { SessionManager } from '../sessionManager';
import { queryMyProjects } from './procurementLookup';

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
  /** 本次操作尝试编号（用于幂等日志与核验凭据关联） */
  attemptId?: string;
  log: (level: 'info' | 'warn' | 'error' | 'success', track: 'rule' | 'script' | 'ai' | 'session', message: string, screenshotPath?: string) => void;
}

export interface PlaybookStageResult {
  outcome:
    | 'submitted_awaiting_approval'
    | 'not_submitted'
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

// 只推进本次操作自身的版本，不能把等待期间发生的外部编辑当作本次操作结果。
function patchDuringRun(ctx: PlaybookContext, update: (latest: CaseData) => Partial<CaseData>): void {
  const current = ctx.db.requireCurrentCase(ctx.caseData);
  ctx.caseData = ctx.db.patchCase(current.id, update, { expectedVersion: current.version });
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

function stripUrlHash(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    return u.toString();
  } catch {
    return (rawUrl || '').split('#')[0];
  }
}

export function buildVerificationPatch(
  existing: CaseData['stageVerification'],
  stage: WorkflowStageId,
  summary: string,
  meta?: Omit<Partial<StageVerificationRecord>, 'verified' | 'summary' | 'verifiedAt' | 'history'>
): CaseData['stageVerification'] {
  const prev = existing?.[stage];
  const prevHistory = prev?.history ? [...prev.history] : [];
  if (prev && prev.summary) {
    prevHistory.unshift({
      verified: prev.verified,
      summary: prev.summary,
      verifiedAt: prev.verifiedAt,
      businessKey: prev.businessKey,
      actionType: prev.actionType,
      attemptId: prev.attemptId,
      evidenceSource: prev.evidenceSource,
      failureReason: prev.failureReason,
    });
  }
  return {
    ...(existing || {}),
    [stage]: {
      verified: true,
      summary,
      verifiedAt: new Date().toISOString(),
      ...(meta || {}),
      ...(prevHistory.length > 0 ? { history: prevHistory.slice(0, 12) } : {}),
    },
  };
}

export function invalidateVerificationPatch(
  existing: CaseData['stageVerification'],
  stage: WorkflowStageId,
  reason: string,
  meta?: Omit<Partial<StageVerificationRecord>, 'verified' | 'summary' | 'verifiedAt' | 'history'>
): CaseData['stageVerification'] {
  const prev = existing?.[stage];
  const prevHistory = prev?.history ? [...prev.history] : [];
  if (prev && prev.summary) {
    prevHistory.unshift({
      verified: prev.verified,
      summary: prev.summary,
      verifiedAt: prev.verifiedAt,
      businessKey: prev.businessKey,
      actionType: prev.actionType,
      attemptId: prev.attemptId,
      evidenceSource: prev.evidenceSource,
      failureReason: prev.failureReason,
    });
  }
  return {
    ...(existing || {}),
    [stage]: {
      verified: false,
      summary: reason,
      verifiedAt: new Date().toISOString(),
      failureReason: reason,
      ...(meta || {}),
      ...(prevHistory.length > 0 ? { history: prevHistory.slice(0, 12) } : {}),
    },
  };
}

interface WriteNetworkObservation {
  anyWriteRequested: boolean;
  okWriteResponses: Array<{ url: string; status: number; bodySnippet: string; matchesProject?: boolean }>;
  failedWriteResponses: Array<{ url: string; status: number; bodySnippet: string }>;
  dispose: () => void;
}

/**
 * 观察目标页面发出的真实 HTTP POST/PUT/PATCH 业务写请求（区分「后端真实 2xx 受理」与「仅前端点计数器的空按钮」，并在写请求已发出时阻止重复重击！）
 */
function attachWriteResponseObserver(page: Page, procurement?: { frame: Frame; projectName: string }): WriteNetworkObservation {
  const obs: WriteNetworkObservation = {
    anyWriteRequested: false,
    okWriteResponses: [],
    failedWriteResponses: [],
    dispose: () => {},
  };
  if (page.isClosed()) return obs;

  const observed = new Set<import('playwright-core').Request>();
  const onReq = (req: import('playwright-core').Request) => {
    if (procurement && (req.serviceWorker() || req.frame() !== procurement.frame)) return;
    const method = req.method().toUpperCase();
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const u = req.url();
      if (!/heartbeat|keepalive|ping|metrics|telemetry/i.test(u)) {
        observed.add(req);
        obs.anyWriteRequested = true;
      }
    }
  };
  const onRes = async (res: PwResponse) => {
    if (!observed.has(res.request())) return;
    const method = res.request().method().toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return;
    const u = res.url();
    if (/heartbeat|keepalive|ping|metrics|telemetry/i.test(u)) return;
    obs.anyWriteRequested = true;
    const status = res.status();
    let snippet = '';
    try {
      snippet = (await res.text()).slice(0, 240);
    } catch {
      snippet = '';
    }
    const looksFailed =
      status >= 400 ||
      (status !== 202 && /"(?:ok|success)"\s*:\s*false|"code"\s*:\s*[1-9]\d*|提交失败|保存失败|校验失败|错误/i.test(snippet));
    if (looksFailed) {
      obs.failedWriteResponses.push({ url: u, status, bodySnippet: snippet });
    } else if (status >= 200 && status < 300) {
      // 仅保留是否命中本单的判断，不持久化请求正文。
      const matchesProject = procurement && (res.request().postData() || '')
        .normalize('NFKC').replace(/\s+/g, '').includes(procurement.projectName);
      obs.okWriteResponses.push({ url: u, status, bodySnippet: snippet, matchesProject });
    }
  };

  page.on('request', onReq);
  page.on('response', onRes);
  obs.dispose = () => {
    page.off('request', onReq);
    page.off('response', onRes);
  };
  return obs;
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
 * 「结果核验驱动」动作执行器（v1.3.0 防重复提交 + 强制业务校验版）：
 * 1. 提交/写入类动作强制要求提供只读 `verify` 验证器；
 * 2. 若点击常规按钮后已真实发出 HTTP 写请求但结果超时未明，严禁让视觉模型立即再点一次提交（防重复送审）；
 * 3. 若未发出真实写请求（如误点假按钮或未找到按钮），才唤醒「站点经验库 0 Token 回放 → 通义千问视觉读屏自愈」，
 *    并复用同一 `verify` 验证器确保只有客观达成后才沉淀经验库！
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
    isWriteAction?: boolean;
    variables?: Record<string, string>;
    clickOptions?: { exactOnly?: boolean; interactiveOnly?: boolean };
    verify?: (targetPage: Page) => Promise<boolean>;
    postClickWaitMs?: number;
  }
): Promise<{
  ok: boolean;
  via: 'script' | 'learned_experience' | 'qwen_vl_rescue' | 'none';
  writeRequestSent?: boolean;
  writeRejected?: boolean;
  httpStatus?: number;
  reason?: string;
}> {
  const isWrite = Boolean(cfg.isWriteAction || /(submit|send|approve|addsign|push)/i.test(cfg.intentKey));
  if (isWrite && !cfg.verify) {
    return {
      ok: false,
      via: 'none',
      reason: `安全拦截：写入/提交类动作（${cfg.intentKey}）缺少只读结果验证器`,
    };
  }

  const pollVerify = async (rounds = 4, delayMs = 380): Promise<boolean> => {
    if (!cfg.verify) return true;
    for (let i = 0; i < rounds; i++) {
      const passed = await cfg.verify(page).catch(() => false);
      if (passed) return true;
      if (page.isClosed()) {
        return Boolean(cfg.expectCloseOnSuccess && !isWrite);
      }
      if (i < rounds - 1) await safeSleep(delayMs);
    }
    return false;
  };

  if (isWrite) ctx.db.requireCurrentCase(ctx.caseData);
  const netObs = isWrite ? attachWriteResponseObserver(page) : null;
  let clicked = false;
  try {
    clicked = await ctx.agent.clickByTexts(page, texts, cfg.clickOptions).catch(() => false);
    if (clicked) {
      await safeSleep(cfg.postClickWaitMs ?? 500);
      if (!cfg.verify) {
        if (page.isClosed()) {
          return cfg.expectCloseOnSuccess
            ? { ok: true, via: 'script' }
            : { ok: false, via: 'none', reason: '点击后页面意外关闭' };
        }
        return { ok: true, via: 'script' };
      }
      if (await pollVerify(4, 380)) {
        return {
          ok: true,
          via: 'script',
          writeRequestSent: Boolean(netObs?.anyWriteRequested),
          httpStatus: netObs?.okWriteResponses[0]?.status,
        };
      }
      // 关键防重护栏：若是提交/写入类动作，且点击后已经真实发出了 POST/PUT 写请求但结果未知/超时（如 HTTP 202），严禁让视觉模型立即再点提交！
      if (isWrite && netObs?.anyWriteRequested) {
        const failedResp = netObs.failedWriteResponses[0];
        const okResp = netObs.okWriteResponses[0];
        ctx.log(
          'warn',
          'script',
          failedResp
            ? `已发出提交请求但服务端返回异常（HTTP ${failedResp.status}），已中止重试并等待核实`
            : `已点击「${texts[0]}」且检测到网络写请求已发出${okResp ? `（HTTP ${okResp.status}）` : ''}，但未在等待窗口内核验到明确回执；为防止重复提交，禁止自动重击，请执行只读查证`
        );
        return {
          ok: false,
          via: 'none',
          writeRequestSent: true,
          writeRejected: Boolean(failedResp && !okResp && failedResp.status >= 400 && failedResp.status < 500 &&
            /"(?:ok|success)"\s*:\s*false|提交失败|校验失败/i.test(failedResp.bodySnippet)),
          httpStatus: failedResp?.status ?? okResp?.status,
          reason: failedResp
            ? `提交请求返回异常（HTTP ${failedResp.status}：${failedResp.bodySnippet.slice(0, 60)}）`
            : `提交请求已发出${okResp ? `（HTTP ${okResp.status}）` : ''}但回执未确认（防重复提交保护：禁止再次点击，请只读查证来源系统）`,
        };
      }
      ctx.log(
        'warn',
        'ai',
        `常规脚本虽点击了「${texts[0]}」，但客观结果核验未通过且未发出有效业务提交，立即唤醒视觉读屏自愈纠偏...`
      );
    } else if (page.isClosed() && cfg.verify) {
      if (await cfg.verify(page).catch(() => false)) {
        return { ok: true, via: 'script' };
      }
    }
  } finally {
    netObs?.dispose();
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
    requireValidator: isWrite,
    verifySuccess: cfg.verify,
    onLog: makeVisualLogger(ctx),
  });

  if (res.ok) {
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
 * 从事项名称/OA标题提取高区分度匹配关键词（P0-02：去除通用前后缀但严禁将简称或截断短前缀混入已有完整标题的案件，防止同简称不同全称串单！）。
 */
function buildOaMatchKeys(caseData: CaseData): string[] {
  const candidates: string[] = [];
  const rawOaTitle = (caseData.oaTitle || '').normalize('NFKC').replace(/^请示报告文件传阅单[-－—]?/, '').trim();
  const rawProj = (caseData.projectName || '').normalize('NFKC').trim();
  const rawShort = (caseData.shortName || '').normalize('NFKC').trim();

  const pushKey = (k: string) => {
    const clean = k.normalize('NFKC').replace(/\s+/g, '').trim();
    if (clean.length >= 4 && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  const aboutMatch = rawOaTitle.match(/关于(.+?)(?:的请示报告|请示报告|的请示|请示)?$/);
  if (aboutMatch?.[1]) {
    pushKey(aboutMatch[1].trim());
  }

  if (rawOaTitle) {
    pushKey(rawOaTitle);
  }
  if (rawProj) {
    pushKey(rawProj);
  }
  // 仅当完整 OA 标题与项目全称均缺失时才允许回退到简称
  if (candidates.length === 0 && rawShort) {
    pushKey(rawShort);
  }
  return candidates;
}

/**
 * 提取用于严格身份核对的高区分度主标题键（P0-02：仅使用完整标题/核心全称/项目全称，绝不在已有全称时混入 shortName，防止同简称串单！）
 */
function buildStrongOaIdentityKeys(caseData: CaseData): string[] {
  const keys: string[] = [];
  const push = (s?: string) => {
    const c = (s || '')
      .normalize('NFKC')
      .replace(/^请示报告文件传阅单[-－—]?/, '')
      .replace(/\s+/g, '')
      .trim();
    if (c.length >= 4 && !keys.includes(c)) keys.push(c);
  };
  const about = (caseData.oaTitle || '').normalize('NFKC').match(/关于(.+?)(?:的请示报告|请示报告|的请示|请示)?$/);
  if (about?.[1]) push(about[1]);
  push(caseData.oaTitle);
  push(caseData.projectName);
  // 严禁在已有完整 OA 标题或项目全称时把 shortName 加入强身份键！
  if (keys.length === 0) {
    push(caseData.shortName);
  }
  return keys;
}

/**
 * 确保致远 OA 主窗口回到「我的工作 / 待办工作 / 我的模板」所在首页。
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
 * 检测当前致远 OA 主窗口是否已经展示「已发事项」真实列表（支持跨父子 iframe：外层菜单含「已发事项」、子框架含表头「当前待办人 + 发起时间/标题」）
 */
async function isOaSentListVisible(oaMain: Page): Promise<boolean> {
  if (!oaMain || oaMain.isClosed()) return false;
  let anySentWord = false;
  let anySentTableHeader = false;
  for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
    const probe = await frame
      .evaluate(() => {
        const txt = document.body?.innerText || '';
        const hasSentWord = /已发事项/.test(txt);
        const hasHeader = /当前待办人/.test(txt) && (/发起时间|标题/.test(txt));
        return { hasSentWord, hasHeader };
      })
      .catch(() => ({ hasSentWord: false, hasHeader: false }));
    if (probe.hasSentWord) anySentWord = true;
    if (probe.hasHeader) anySentTableHeader = true;
    if (probe.hasSentWord && probe.hasHeader) return true;
  }
  return anySentWord && anySentTableHeader;
}

export interface OaSentListInspectResult {
  found: boolean;
  finished: boolean;
  rejected?: boolean;
  withdrawn?: boolean;
  ambiguous?: boolean;
  conflictingIdRejected?: boolean;
  currentApprover: string;
  affairId?: string;
  summaryId?: string;
  matchedRowText?: string;
  sentListOpened: boolean;
  loadingIncomplete?: boolean;
}

/**
 * 扫描致远 OA「协同工作 → 已发事项」（v1.3.0 跨框架稳定等待 + 严格主键绑定防串单版）：
 * 1. 支持跨父子 frame 判定列表就绪，改用 Playwright 原生 hover 展开菜单，必要时触发视觉自愈；
 * 2. 列表打开后自动等待加载指示消失及表格数据行稳定（彻底解决 O3 表头先出、行数据延后 1.4 秒导致的漏读旧人问题）；
 * 3. 以 summaryId / affairId 为主键，拒绝已知编号冲突行；无主键时用完整标题 + 发起人 + 发起日期交叉核对并要求唯一（多行无法区分直接返回 ambiguous，绝不乱取首行）；
 * 4. 彻底移除「未命中行时凭全页『已通过』推断完结」的危险兜底！
 */
async function inspectOaSentList(
  ctx: PlaybookContext,
  oaMain: Page,
  keysOrTitle: string | string[],
  options?: {
    affairId?: string;
    summaryId?: string;
    strictIdMatch?: boolean;
    allowVisualRescue?: boolean;
    readOnly?: boolean;
    waitForRowsMs?: number;
  }
): Promise<OaSentListInspectResult> {
  if (!oaMain || oaMain.isClosed()) {
    return { found: false, finished: false, currentApprover: '', sentListOpened: false };
  }
  const keys = (Array.isArray(keysOrTitle) ? keysOrTitle : [keysOrTitle])
    .map((k) => k.normalize('NFKC').replace(/^请示报告文件传阅单[-－—]?/, '').replace(/\s+/g, '').trim())
    .filter((k) => k.length >= 4);
  if (keys.length === 0) return { found: false, finished: false, currentApprover: '', sentListOpened: false };

  const fullTitleKey = (ctx.caseData.oaTitle || ctx.caseData.projectName || '')
    .normalize('NFKC')
    .replace(/^请示报告文件传阅单[-－—]?/, '')
    .replace(/\s+/g, '')
    .trim();

  const alreadyVisible = await isOaSentListVisible(oaMain);
  let sentListOpened = alreadyVisible;

  if (alreadyVisible) {
    if (!options?.readOnly) {
      const preUrl = oaMain.url();
      await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true, readOnly: true }).catch(() => false);
      await safeSleep(450);
      if (!(await isOaSentListVisible(oaMain)) && !oaMain.isClosed() && oaMain.url() !== preUrl) {
        await oaMain.goBack({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
        await safeSleep(350);
      }
      sentListOpened = await isOaSentListVisible(oaMain);
    }
  } else {
    let clickedSent = await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true, readOnly: true }).catch(() => false);
    if (clickedSent) {
      await safeSleep(450);
      sentListOpened = await isOaSentListVisible(oaMain);
    }

    // 即使直点返回了 true，若列表未真正打开也必须继续走 hover 展开「协同工作」菜单！
    if (!sentListOpened) {
      for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
        const coopLoc = frame
          .locator('a, span, div, li, button')
          .filter({ hasText: /^\s*协同工作\s*$/ })
          .first();
        const visible = await coopLoc.isVisible().catch(() => false);
        if (!visible) continue;
        await coopLoc.hover({ timeout: 2500 }).catch(() => {});
        await safeSleep(550);
        clickedSent = await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true, readOnly: true }).catch(() => false);
        if (clickedSent) {
          await safeSleep(450);
          sentListOpened = await isOaSentListVisible(oaMain);
          if (sentListOpened) break;
        }

        await ctx.agent.clickByTexts(oaMain, ['协同工作'], { exactOnly: true, readOnly: true }).catch(() => false);
        for (let attempt = 0; attempt < 6; attempt++) {
          await safeSleep(450);
          if (await isOaSentListVisible(oaMain)) {
            sentListOpened = true;
            clickedSent = true;
            break;
          }
          clickedSent = await ctx.agent.clickByTexts(oaMain, ['已发事项'], { exactOnly: true, readOnly: true }).catch(() => false);
          if (clickedSent) {
            await safeSleep(400);
            if (await isOaSentListVisible(oaMain)) {
              sentListOpened = true;
              break;
            }
          }
        }
        if (sentListOpened) break;
      }
    }

    if (clickedSent && !sentListOpened) {
      for (let w = 0; w < 6; w++) {
        if (await isOaSentListVisible(oaMain)) {
          sentListOpened = true;
          break;
        }
        await safeSleep(450);
      }
    }
  }

  if (!sentListOpened && !options?.readOnly && options?.allowVisualRescue !== false && !oaMain.isClosed()) {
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

  const preferredSummaryId = (options?.summaryId || ctx.caseData.oaSummaryId || '').trim();
  const preferredAffairId = (options?.affairId || ctx.caseData.oaAffairId || '').trim();
  const strictIdMatch = Boolean(options?.strictIdMatch);
  const applicantHint = (ctx.caseData.applicantName || ctx.memory.applicantName || '').trim();
  const minDateStr = (() => {
    try {
      const created = ctx.caseData.createdAt ? new Date(ctx.caseData.createdAt) : null;
      if (!created || Number.isNaN(created.getTime())) return '';
      const threshold = new Date(created.getTime() - 24 * 60 * 60 * 1000);
      return formatBeijingDate(threshold);
    } catch {
      return '';
    }
  })();

  type RowCandidate = {
    fullTxt: string;
    compactTxt: string;
    finished: boolean;
    rejected: boolean;
    withdrawn: boolean;
    approver: string;
    affairId: string;
    summaryId: string;
    dateStr: string;
    exactFullTitleHit: boolean;
    bestKeyLen: number;
  };

  const scanOnce = async (): Promise<{
    totalDataRows: number;
    hasLoading: boolean;
    candidates: RowCandidate[];
  }> => {
    let totalDataRows = 0;
    let hasLoading = false;
    const candidates: RowCandidate[] = [];

    for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
      const part = await frame
        .evaluate(
          ({ matchKeys, fullKey, sentOpened }) => {
            const isVis = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
            };
            const loadingSel =
              '.el-loading-mask, .ant-spin-spinning, .seeyon-loading, .loading-mask, .loading_mask, .ajax-loading, [data-loading="true"]';
            const loadingNow = Array.from(document.querySelectorAll<HTMLElement>(loadingSel)).some(isVis);

            const bodyTxt = document.body?.innerText || '';
            // 如果未打开标准「已发事项」列表，仅允许扫描明确含数据表的简单页面（绝不误扫无关页面正文）
            const isSentTableFrame = /当前待办人/.test(bodyTxt) && (/发起时间|标题/.test(bodyTxt));
            const hasSimpleOaList = Boolean(document.querySelector('#oa_list tr, table tr'));
            if (!sentOpened && !isSentTableFrame && !hasSimpleOaList) {
              return { totalRows: 0, loadingNow, matched: [] as RowCandidate[] };
            }

            const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .oa-item, .list-row')).filter((r) => {
              if (r.closest('thead')) return false;
              if (r.querySelectorAll('th').length > 0 && r.querySelectorAll('td').length === 0) return false;
              return isVis(r);
            });

            const rowCombinedText = (el: HTMLElement): string => {
              const titles = Array.from(el.querySelectorAll<HTMLElement>('[title], [data-title]'))
                .map((c) => `${c.getAttribute('title') || ''} ${c.getAttribute('data-title') || ''}`)
                .join(' ');
              return `${el.innerText || el.textContent || ''} ${el.getAttribute('title') || ''} ${titles}`
                .normalize('NFKC')
                .replace(/\s+/g, ' ');
            };

            const matched: RowCandidate[] = [];
            for (const r of rows) {
              const fullTxt = rowCombinedText(r).trim();
              const compactTxt = fullTxt.replace(/\s+/g, '');
              if (!compactTxt || compactTxt.length > 900) continue;

              const hitKeys = matchKeys.filter((k) => compactTxt.includes(k));
              const rawHtml = `${r.outerHTML || ''} ${r.innerHTML || ''}`;
              const affairMatch =
                rawHtml.match(/affairId=(-?\d+)/i) ||
                rawHtml.match(/data-affair-id=["'](-?\d+)["']/i);
              const summaryMatch =
                rawHtml.match(/summaryId=([-\d]+)/i) ||
                rawHtml.match(/data-summary-id=["']([-\d]+)["']/i);

              const affairId = affairMatch?.[1] || '';
              const summaryId = summaryMatch?.[1] || '';
              if (hitKeys.length === 0 && !affairId && !summaryId) continue;

              const rejected = /已驳回|被驳回|不同意|已终止|已退回/.test(fullTxt);
              const withdrawn = /已撤销|已撤回/.test(fullTxt);
              const finished = !rejected && !withdrawn && /已结束|已办结|已通过|审批完结/.test(fullTxt);

              let approver = '';
              const cells = Array.from(r.querySelectorAll<HTMLElement>('td'));
              if (cells.length >= 2) {
                const table = r.closest('table');
                const headers = table ? Array.from(table.querySelectorAll<HTMLElement>('th, thead td')) : [];
                const apIdx = headers.findIndex((h) => /当前待办人|待办人|状态/.test(h.innerText || ''));
                if (apIdx >= 0 && cells[apIdx]) {
                  approver = (cells[apIdx].innerText || cells[apIdx].getAttribute('title') || '').trim();
                } else {
                  for (const c of cells.slice(1)) {
                    const ct = (c.innerText || '').trim();
                    const isTitleCell = matchKeys.some((k) =>
                      `${ct} ${c.getAttribute('title') || ''}`.normalize('NFKC').replace(/\s+/g, '').includes(k)
                    );
                    if (ct && ct.length <= 24 && !isTitleCell && !/^\d{4}-\d{2}-\d{2}/.test(ct) && !/打印表单|查看详情/.test(ct)) {
                      approver = ct;
                      break;
                    }
                  }
                }
              }
              if (!approver && finished) approver = '已结束';
              if (!approver && rejected) approver = '已驳回';
              if (!approver && withdrawn) approver = '已撤回';

              const dateMatch = fullTxt.match(/(20\d{2}-\d{2}-\d{2})/);
              const exactFullTitleHit = Boolean(fullKey && compactTxt.includes(fullKey));
              const bestKeyLen = hitKeys.reduce((m, k) => Math.max(m, k.length), 0);

              matched.push({
                fullTxt,
                compactTxt,
                finished,
                rejected,
                withdrawn,
                approver,
                affairId,
                summaryId,
                dateStr: dateMatch?.[1] || '',
                exactFullTitleHit,
                bestKeyLen,
              });
            }

            return { totalRows: rows.length, loadingNow, matched };
          },
          { matchKeys: keys, fullKey: fullTitleKey, sentOpened: sentListOpened }
        )
        .catch(() => ({ totalRows: 0, loadingNow: true, matched: [] as RowCandidate[] }));

      totalDataRows += part.totalRows;
      if (part.loadingNow) hasLoading = true;
      candidates.push(...part.matched);
    }

    return { totalDataRows, hasLoading, candidates };
  };

  const selectBestRow = (
    allCandidates: RowCandidate[]
  ): {
    row?: RowCandidate;
    ambiguous?: boolean;
    conflictingIdRejected?: boolean;
  } => {
    // 1. 已知 summaryId（流程实例主键）：最高优先级且强拒绝冲突 summaryId！
    if (preferredSummaryId) {
      const exactSum = allCandidates.filter((c) => c.summaryId === preferredSummaryId);
      if (exactSum.length === 1) return { row: exactSum[0] };
      if (exactSum.length > 1) return { row: exactSum[0] };
      const titleHits = allCandidates.filter((c) => c.bestKeyLen > 0);
      if (titleHits.length > 0 && titleHits.every((c) => c.summaryId && c.summaryId !== preferredSummaryId)) {
        return { conflictingIdRejected: true };
      }
    }

    // 2. 已知 affairId：优先精确命中；若严格模式或所有标题命中行均带不同 affairId 且无同 summaryId，则拒绝冲突行！
    if (preferredAffairId) {
      const exactAff = allCandidates.filter((c) => c.affairId === preferredAffairId);
      if (exactAff.length === 1) return { row: exactAff[0] };
      if (exactAff.length > 1) return { row: exactAff[0] };
    }

    // 3. 过滤出标题确实命中的行，并剔除已知主键冲突行
    let pool = allCandidates.filter((c) => c.bestKeyLen > 0);
    if (pool.length === 0) return {};

    if (preferredSummaryId) {
      pool = pool.filter((c) => !c.summaryId || c.summaryId === preferredSummaryId);
      if (pool.length === 0) return { conflictingIdRejected: true };
    }
    if (preferredAffairId && strictIdMatch) {
      const nonConflicting = pool.filter((c) => !c.affairId || c.affairId === preferredAffairId);
      if (nonConflicting.length === 0) return { conflictingIdRejected: true };
      pool = nonConflicting;
    }

    if (pool.length === 1) return { row: pool[0] };

    // 4. 多行消歧：优先完整标题精确命中 → 发起人命中 → 发起日期不早于事项创建日-1天
    const exactTitlePool = pool.filter((c) => c.exactFullTitleHit);
    if (exactTitlePool.length === 1) return { row: exactTitlePool[0] };
    if (exactTitlePool.length > 1) pool = exactTitlePool;

    if (applicantHint) {
      const appPool = pool.filter((c) => c.fullTxt.includes(applicantHint));
      if (appPool.length === 1) return { row: appPool[0] };
      if (appPool.length > 1) pool = appPool;
    }

    if (minDateStr) {
      const datePool = pool.filter((c) => c.dateStr && c.dateStr >= minDateStr);
      if (datePool.length === 1) return { row: datePool[0] };
      if (datePool.length > 1) pool = datePool;
    }

    // 若经过全部字段交叉核对仍存在多条带不同 ID 或不可区分的同名记录，严禁盲取首行，返回 ambiguous 待人工核实！
    const distinctIds = new Set(pool.map((c) => c.summaryId || c.affairId || c.fullTxt));
    if (distinctIds.size > 1) {
      return { ambiguous: true };
    }
    return { row: pool[0] };
  };

  // 数据行在遮罩下可能仍是上次查询结果。等遮罩消失后，连续两次采集到相同的行和节点才采信。
  const waitMs = options?.waitForRowsMs ?? (sentListOpened ? 10000 : 1200);
  const deadline = Date.now() + waitMs;
  let previous = '';
  let loadingIncomplete = false;
  let finalPick: ReturnType<typeof selectBestRow> = {};
  while (!oaMain.isClosed()) {
    const snap = await scanOnce();
    const pick = selectBestRow(snap.candidates);
    const signature = snap.hasLoading ? '' : JSON.stringify(pick);
    if (signature && signature === previous && (pick.row || pick.ambiguous || pick.conflictingIdRejected)) {
      finalPick = pick;
      break;
    }
    if (Date.now() >= deadline) {
      // 遮罩、未稳定的目标行或空白列表不能作为未发送证据。
      loadingIncomplete = !signature || signature !== previous || !snap.totalDataRows;
      break;
    }
    previous = signature;
    await safeSleep(300);
  }

  if (finalPick.row) {
    const r = finalPick.row;
    return {
      found: true,
      finished: r.finished,
      rejected: r.rejected,
      withdrawn: r.withdrawn,
      currentApprover: r.approver,
      affairId: r.affairId || undefined,
      summaryId: r.summaryId || undefined,
      matchedRowText: r.fullTxt.slice(0, 180),
      sentListOpened,
    };
  }

  return {
    found: false,
    finished: false,
    ambiguous: finalPick.ambiguous,
    conflictingIdRejected: finalPick.conflictingIdRejected,
    currentApprover: '',
    sentListOpened: sentListOpened && !oaMain.isClosed(),
    loadingIncomplete,
  };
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

async function matchesOaTodoIds(popup: Page, latestSummaryId?: string, latestAffairId?: string): Promise<boolean> {
  if (popup.isClosed()) return false;
  const url = popup.url() || '';
  const popSum = url.match(/[?&]summaryId=([-\d]+)/i)?.[1] || '';
  const popAff = url.match(/[?&]affairId=([-\d]+)/i)?.[1] || '';
  let domSum = popSum;
  if (!domSum) {
    for (const f of popup.frames().filter((fr) => !fr.isDetached())) {
      const fUrl = f.url() || '';
      const fSum = fUrl.match(/[?&]summaryId=([-\d]+)/i)?.[1] || '';
      if (fSum) {
        domSum = fSum;
        break;
      }
      const fromDom = await f
        .evaluate(() => {
          const el = document.querySelector<HTMLElement>('[data-summary-id], input[name="summaryId"], input[id="summaryId"]');
          return (
            el?.getAttribute('data-summary-id') ||
            (el instanceof HTMLInputElement ? el.value : '') ||
            ''
          ).trim();
        })
        .catch(() => '');
      if (fromDom) {
        domSum = fromDom;
        break;
      }
    }
  }
  if (latestSummaryId && !domSum && (!latestAffairId || popAff !== latestAffairId)) return false;
  if (latestAffairId && !popAff && !(latestSummaryId && domSum === latestSummaryId)) return false;
  if (latestSummaryId && domSum && domSum !== latestSummaryId) {
    return false;
  }
  if (latestAffairId && popAff && popAff !== latestAffairId) {
    // 若无同一流程 summaryId 证明该新节点确属本流程，拒绝直接接管预打开的异号待办窗！
    if (!latestSummaryId || domSum !== latestSummaryId) {
      return false;
    }
  }
  return true;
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
  summaryId?: string;
  stageNote?: string;
  message: string;
}> {
  if (!todoPopup || todoPopup.isClosed()) {
    return { handled: false, message: '回流待办弹窗已关闭' };
  }

  await todoPopup.bringToFront().catch(() => {});
  await safeSleep(500);

  if (!(await matchesOaTodoIds(todoPopup, ctx.caseData.oaSummaryId, ctx.caseData.oaAffairId))) {
    return { handled: false, message: '待办流程或节点不符，已拦截跨单操作' };
  }
  ctx.db.requireCurrentCase(ctx.caseData);
  const popupUrl = todoPopup.url();
  const urlAffairMatch = popupUrl.match(/[?&]affairId=([-\d]+)/i);
  const urlSummaryMatch = popupUrl.match(/[?&]summaryId=([-\d]+)/i);
  const affairId = urlAffairMatch?.[1] || ctx.caseData.oaAffairId;
  const summaryId = urlSummaryMatch?.[1] || ctx.caseData.oaSummaryId;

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
        requireValidator: true,
        verifySuccess: async (p) => {
          if (p.isClosed()) return true;
          if (await detectPageValidationError(p)) return false;
          const bodyTxt = await p.evaluate(() => document.body?.innerText || '').catch(() => '');
          return /提交成功|加签成功|已发送/.test(bodyTxt);
        },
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
        summaryId,
        message: `已自动打开回流待办，但「加签」未完全自动完成（${addSignErrDetail}）。请在打开的 OA 窗口中完成加签并点击「提交」。`,
      };
    }

    // 加签配置确定后（流程图中已插入加签人与回流发起者节点），点击右侧蓝色「提交」并核验提交结果（严禁忽略提交或选人失败！）
    let addSubmitOk = todoPopup.isClosed();
    let addSubmitErr = '';
    if (!todoPopup.isClosed()) {
      const submitAddRes = await actAndVerifyOrRescue(ctx, todoPopup, ['提交', '发 送', '发送'], {
        system: 'oa',
        intentKey: 'oa.todo_submit',
        intentLabel: '致远 OA 待办弹窗点击「提交」',
        goalDescription: '点击当前致远 OA 回流待办窗口右侧的蓝色「提交」按钮，将已加签流程正式发出。',
        expectCloseOnSuccess: true,
        isWriteAction: true,
        clickOptions: { interactiveOnly: true },
        verify: async (p) => {
          if (p.isClosed()) return true;
          if (await detectPageValidationError(p)) return false;
          const bRes = await ctx.agent.handleSeeyonBranchOrPersonDialog(p, flow, addSignNames, false).catch(() => null);
          if (bRes?.dialogFound) {
            if (!bRes.resolved) {
              addSubmitErr = bRes.detail || '加签提交后分支选人弹窗未完成确认';
              return false;
            }
            return true;
          }
          const txt = await p.evaluate(() => document.body?.innerText || '').catch(() => '');
          return /提交成功|发送成功|已提交|已发给/.test(txt);
        },
        postClickWaitMs: 700,
      });
      addSubmitOk = submitAddRes.ok || todoPopup.isClosed();
      if (!addSubmitOk) {
        addSubmitErr = addSubmitErr || submitAddRes.reason || '加签后点击提交未能核验成功';
      }
    }

    if (!addSubmitOk) {
      return {
        handled: false,
        needsManual: true,
        affairId,
        summaryId,
        message: `已完成加签人员配置，但最终「提交」未通过结果核验（${addSubmitErr}）。请在打开的 OA 窗口中确认提交。`,
      };
    }

    const modeLabel = addRes.mode === 'serial' ? '串发·流程回到我' : '并发';
    const approverStr = (addSignPicked.length > 0 ? addSignPicked : addSignNames).join('、');
    return {
      handled: true,
      addSignDone: true,
      affairId,
      summaryId,
      currentApprover: approverStr,
      stageNote: `已自动加签给 ${approverStr}（${modeLabel}）并提交，等待处理后回流`,
      message: `在「我的工作 → 待办工作」检测到流程回流，已自动完成加签（${modeLabel}：${approverStr}）并提交！`,
    };
  }

  // 分支 B：无需加签（或已完成加签二次回流）→ 直接点击右侧蓝色「提交」，自动勾选「会签岗 / 分管校领导 / 院长 / 书记 / 空节点」推送！
  const clickedPushSubmit = await ctx.agent.clickByTexts(todoPopup, ['提交', '同意', '发送'], { interactiveOnly: true }).catch(() => false);
  if (!clickedPushSubmit && !todoPopup.isClosed()) {
    const rescueSub = await ctx.agent.rescueOrReplayUi({
      page: todoPopup,
      system: 'oa',
      intentKey: 'oa.todo_submit',
      intentLabel: '致远 OA 待办弹窗点击「提交」',
      goalDescription: '点击当前致远 OA 回流待办窗口右侧的蓝色「提交」按钮，触发下一审批节点分支选择或直接完成当前空节点推进。',
      failureContext: '未在待办处理窗中找到「提交」按钮',
      expectCloseOnSuccess: true,
      requireValidator: true,
      verifySuccess: async (p) => {
        if (p.isClosed()) return true;
        if (await detectPageValidationError(p)) return false;
        const txt = await p.evaluate(() => document.body?.innerText || '').catch(() => '');
        return /选择节点执行人|分支和人员选项|空节点|提交成功|已提交/.test(txt);
      },
      onLog: makeVisualLogger(ctx),
    });
    if (!rescueSub.ok && !todoPopup.isClosed()) {
      return {
        handled: false,
        needsManual: true,
        affairId,
        summaryId,
        message: `已打开回流待办弹窗，但未能定位并点击「提交」按钮（${rescueSub.reason || '请手动点击提交'}）。`,
      };
    }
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
      summaryId,
      currentApprover: undefined,
      stageNote: '已推进，待同步「已发事项」最新审批状态',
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
        summaryId,
        currentApprover: undefined,
        stageNote: `已自动${skipSummary}，待同步后续节点或办结状态`,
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
      summaryId,
      currentApprover: lastNode && lastNode.pickedNames.length > 0 ? lastNode.pickedNames.join('、') : undefined,
      stageNote: `已自动推送至下一环节（${actualPickedLabel}）`,
      message: `在「我的工作 → 待办工作」检测到流程已回流给您，机器人已按预设领导自动勾选并推送至下一节点（${actualPickedLabel}）！`,
    };
  }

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
      requireValidator: true,
      verifySuccess: async (p) => p.isClosed(),
      onLog: makeVisualLogger(ctx),
    });
    if (rescue.ok || todoPopup.isClosed()) {
      return {
        handled: true,
        handledEmptyNode: true,
        addSignDone: ctx.caseData.oaAddSignDone || alreadySignedByAddSigners,
        affairId,
        summaryId,
        currentApprover: undefined,
        stageNote: `已通过${rescue.via === 'learned_experience' ? '站点经验库' : '视觉读屏自愈'}自动完成节点推送，待同步最新进度`,
        message: `机器人已自动完成下一审批节点推送${rescue.learnedAction ? '，并将正确操作方式沉淀至「站点经验库」' : ''}！`,
      };
    }
    return {
      handled: false,
      needsManual: true,
      affairId,
      summaryId,
      message: `${branchRes.detail || '未能自动完成节点人员选择'}${rescue.reason ? `（${rescue.reason}）` : ''}。请在浏览器弹窗中确认并提交。`,
    };
  }

  return {
    handled: false,
    needsManual: branchRes.dialogFound && !branchRes.resolved,
    affairId,
    summaryId,
    message:
      branchRes.detail ||
      '已自动打开「我的工作 → 待办工作」回流窗口，但未能自动匹配下一节点人员，请在浏览器弹窗中确认并提交。',
  };
}

/**
 * 环节一：办公协同审批（致远 OA《校内请示报告文件传阅单》）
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
  const strongKeys = buildStrongOaIdentityKeys(ctx.caseData);
  const rejectConflicts: Record<string, string> = {};
  if (ctx.caseData.oaSummaryId) rejectConflicts.summaryId = ctx.caseData.oaSummaryId;

  // 第 0 步：先检查是否已存在归属本单的打开中「回流待办处理弹窗」（强绑定本单标题与主键，严防误碰乙单弹窗！）
  if (!options?.forceRecreateNew && strongKeys.length > 0) {
    const openTodoPopup = await ctx.session.findBestWindow({
      urlPatterns: ['openFrom=listPending', 'method=summary', 'todoDeal'],
      requireUrlPatternMatch: true,
      excludeUrlPatterns: ['newColl', 'templateNewColl', 'printForm.jsp', 'seeyon/main.do'],
      mustMatchAnyContentKeywords: strongKeys,
      rejectConflictingUrlParams: Object.keys(rejectConflicts).length > 0 ? rejectConflicts : undefined,
      contentKeywords: matchKeys.slice(0, 4),
    });
    if (openTodoPopup && !openTodoPopup.isClosed()) {
      if (!(await matchesOaTodoIds(openTodoPopup, ctx.caseData.oaSummaryId, ctx.caseData.oaAffairId))) {
        return { outcome: 'error', message: '待办流程或节点不符，已拦截跨单操作' };
      }
      const todoRes = await handleReturnedOaTodoPopup(ctx, openTodoPopup);
      if (todoRes.handled) {
        const nextApprover = todoRes.currentApprover || '';
        return {
          outcome: 'submitted_awaiting_approval',
          message: todoRes.message,
          updatedCase: {
            oaSentConfirmed: true,
            oaAddSignDone: todoRes.addSignDone ?? ctx.caseData.oaAddSignDone,
            oaSummaryId: todoRes.summaryId || ctx.caseData.oaSummaryId,
            oaAffairId: todoRes.affairId || ctx.caseData.oaAffairId,
            oaCurrentApprover: nextApprover,
            oaApprovalState: nextApprover ? 'in_progress' : 'pending_sync',
            oaFlowStageNote: todoRes.stageNote || (nextApprover ? undefined : '已推进，待同步'),
            stageVerification: nextApprover
              ? buildVerificationPatch(ctx.caseData.stageVerification, 'oa', `已推进回流节点，当前待办：${nextApprover}`, {
                  businessKey: todoRes.summaryId || todoRes.affairId,
                  actionType: 'submit',
                  attemptId: ctx.attemptId,
                  evidenceSource: 'oa_todo_popup',
                })
              : invalidateVerificationPatch(ctx.caseData.stageVerification, 'oa', '已推进，待同步「已发事项」最新待办人', {
                  businessKey: todoRes.summaryId || todoRes.affairId,
                  actionType: 'submit',
                  attemptId: ctx.attemptId,
                }),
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
            oaSummaryId: todoRes.summaryId || ctx.caseData.oaSummaryId,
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
            {
              urlPatterns: ['collaboration.do', 'method=summary', 'openFrom=listPending'],
              mustMatchAnyContentKeywords: strongKeys,
              rejectConflictingUrlParams: Object.keys(rejectConflicts).length > 0 ? rejectConflicts : undefined,
              contentKeywords: ['提交', '加签', '处理', '校内请示报告'],
            },
            7000,
            {
              allowFallbackToSource: false,
              allowGlobalReuse: false,
              rowScopeIdHint: ctx.caseData.oaSummaryId || ctx.caseData.oaAffairId,
              rowScopeKeys: strongKeys,
            }
          );
          if (todoPopup && todoPopup !== oaMainPage && !todoPopup.isClosed()) {
            const todoRes = await handleReturnedOaTodoPopup(ctx, todoPopup);
            if (todoRes.handled) {
              const nextApprover = todoRes.currentApprover || '';
              return {
                outcome: 'submitted_awaiting_approval',
                message: todoRes.message,
                updatedCase: {
                  oaSentConfirmed: true,
                  oaAddSignDone: todoRes.addSignDone ?? ctx.caseData.oaAddSignDone,
                  oaSummaryId: todoRes.summaryId || ctx.caseData.oaSummaryId,
                  oaAffairId: todoRes.affairId || ctx.caseData.oaAffairId,
                  oaCurrentApprover: nextApprover,
                  oaApprovalState: nextApprover ? 'in_progress' : 'pending_sync',
                  oaFlowStageNote: todoRes.stageNote || (nextApprover ? undefined : '已推进，待同步'),
                  stageVerification: nextApprover
                    ? buildVerificationPatch(ctx.caseData.stageVerification, 'oa', `已推进回流节点，当前待办：${nextApprover}`, {
                        businessKey: todoRes.summaryId || todoRes.affairId,
                        actionType: 'submit',
                        attemptId: ctx.attemptId,
                        evidenceSource: 'oa_todo_popup',
                      })
                    : invalidateVerificationPatch(ctx.caseData.stageVerification, 'oa', '已推进，待同步「已发事项」最新待办人', {
                        businessKey: todoRes.summaryId || todoRes.affairId,
                        actionType: 'submit',
                        attemptId: ctx.attemptId,
                      }),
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
                  oaSummaryId: todoRes.summaryId || ctx.caseData.oaSummaryId,
                  oaAffairId: todoRes.affairId || ctx.caseData.oaAffairId,
                },
              };
            }
          }
        }

        const sentCheck = await inspectOaSentList(ctx, oaMainPage, matchKeys);
        if (sentCheck.ambiguous) {
          return {
            outcome: 'error',
            message: '致远 OA「已发事项」中存在多条同名且无法自动区分的记录，为防止串单或重复建单已暂停，请先在浏览器核实具体流程编号。',
          };
        }
        if (sentCheck.found) {
          if (sentCheck.finished) {
            ctx.log('success', 'script', '断点防重发检测：在「已发事项」发现本请示已审批结束，执行只读归档 PDF 导出！');
            const exportRes = await reexportOaPdfReadOnly(ctx);
            if (exportRes.approved) {
              return {
                outcome: 'completed',
                message: exportRes.message,
                updatedCase: {
                  oaSentConfirmed: true,
                  oaSummaryId: sentCheck.summaryId || ctx.caseData.oaSummaryId,
                  oaAffairId: sentCheck.affairId || ctx.caseData.oaAffairId,
                  oaApprovalState: 'finished',
                  oaArchiveState: 'archived',
                  oaArchiveError: undefined,
                  oaCurrentApprover: '已结束',
                  lastPollAt: new Date().toISOString(),
                  lastPollSummary: exportRes.message,
                  stageVerification: exportRes.verifiedSummary
                    ? buildVerificationPatch(ctx.caseData.stageVerification, 'oa', exportRes.verifiedSummary, {
                        businessKey: sentCheck.summaryId || sentCheck.affairId,
                        actionType: 'reexport',
                        attemptId: ctx.attemptId,
                        evidenceSource: 'oa_pdf_quality_gate',
                        archiveVersion: exportRes.attachment?.archiveVersion,
                      })
                    : ctx.caseData.stageVerification,
                },
              };
            }
            return {
              outcome: 'error',
              message: exportRes.message,
              screenshotPath: exportRes.screenshotPath,
              updatedCase: {
                oaSentConfirmed: true,
                oaSummaryId: sentCheck.summaryId || ctx.caseData.oaSummaryId,
                oaAffairId: sentCheck.affairId || ctx.caseData.oaAffairId,
                oaApprovalState: 'finished',
                oaArchiveState: 'failed',
                oaArchiveError: exportRes.message,
                oaCurrentApprover: '已结束',
                oaFlowStageNote: '已结束，归档失败（可点击「重抓 PDF」）',
                lastPollAt: new Date().toISOString(),
                lastPollSummary: exportRes.message,
              },
            };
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
              oaSummaryId: sentCheck.summaryId || ctx.caseData.oaSummaryId,
              oaAffairId: sentCheck.affairId || ctx.caseData.oaAffairId,
              oaApprovalState: sentCheck.rejected
                ? 'rejected'
                : sentCheck.withdrawn
                  ? 'withdrawn'
                  : sentCheck.currentApprover
                    ? 'in_progress'
                    : 'pending_sync',
              oaCurrentApprover: sentCheck.currentApprover || '',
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
  patchDuringRun(ctx, (latest) => ({
    pendingSubmit: {
      ...latest.pendingSubmit,
      oa: {
        attemptId: ctx.attemptId || 'oa_' + Date.now(),
        caseVersion: latest.version,
        businessKey: latest.oaSummaryId || titleVal,
        submittedAt: new Date().toISOString(),
        reason: 'OA 发送待确认，请只读查证',
      },
    },
  }));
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

  // 若致远弹窗已自动关闭或停留在单页 OA，立即回查「已发事项」确认本单真实待办人、summaryId 与 affairId
  let detectedApprover = '';
  let detectedAffairId: string | undefined;
  let detectedSummaryId: string | undefined;
  let confirmedInSent = false;
  const popupClosedAfterSend = formPage.isClosed();
  const mainWin =
    (await ctx.session.findBestWindow({
      urlPatterns: ['seeyon/main.do', '/oa'],
      contentKeywords: ['协同工作', '我的工作', '已发事项', '致远OA'],
      excludeUrlPatterns: ['newColl', 'printForm.jsp', 'method=summary', 'method=detail'],
    })) || oaMainPage;
  if (mainWin && !mainWin.isClosed()) {
    if (popupClosedAfterSend) await mainWin.bringToFront().catch(() => {});
    const sentInfo = await inspectOaSentList(
      ctx,
      mainWin,
      buildOaMatchKeys({ ...ctx.caseData, oaTitle: titleVal }),
      { allowVisualRescue: false, waitForRowsMs: 1800 }
    ).catch((): OaSentListInspectResult => ({
      found: false,
      finished: false,
      currentApprover: '',
      sentListOpened: false,
    }));
    if (sentInfo.found) confirmedInSent = true;
    if (sentInfo.currentApprover) detectedApprover = sentInfo.currentApprover;
    if (sentInfo.affairId) detectedAffairId = sentInfo.affairId;
    if (sentInfo.summaryId) detectedSummaryId = sentInfo.summaryId;
  }

  const afterShot = !formPage.isClosed()
    ? await captureScreenshot(ctx, formPage, 'oa', 'oa_submitted')
    : undefined;
  const approverNote = detectedApprover ? `（当前待办人：${detectedApprover}）` : '';
  const oaVerifySummary = detectedApprover
    ? `已核验：致远 OA「已发事项」确认发出，当前待办人 ${detectedApprover}`
    : confirmedInSent
      ? '已核验：致远 OA「已发事项」已出现本请示记录'
      : popupClosedAfterSend
        ? '已发送（弹窗关闭），待同步「已发事项」确认待办人'
        : '已发送致远 OA 传阅单，待同步「已发事项」核验';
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
      pendingSubmit: confirmedInSent ? { ...ctx.caseData.pendingSubmit, oa: undefined } : ctx.caseData.pendingSubmit,
      oaSentConfirmed: confirmedInSent || popupClosedAfterSend,
      oaAddSignDone: false,
      oaSummaryId: detectedSummaryId || ctx.caseData.oaSummaryId,
      oaAffairId: detectedAffairId || ctx.caseData.oaAffairId,
      oaApprovalState: detectedApprover ? 'in_progress' : confirmedInSent ? 'in_progress' : 'pending_sync',
      oaArchiveState: ctx.caseData.oaArchiveState || 'none',
      oaCurrentApprover: detectedApprover || '',
      oaFlowStageNote: detectedApprover
        ? `已发送，当前待办人：${detectedApprover}`
        : '已发送，待同步「已发事项」最新待办人',
      lastPollAt: new Date().toISOString(),
      lastPollSummary: detectedApprover ? `已发送，当前待办人：${detectedApprover}` : '已发送，待同步当前待办人',
      stageVerification:
        confirmedInSent || detectedApprover
          ? buildVerificationPatch(ctx.caseData.stageVerification, 'oa', oaVerifySummary, {
              businessKey: detectedSummaryId || detectedAffairId,
              actionType: 'submit',
              attemptId: ctx.attemptId,
              afterValue: detectedApprover || '已发事项已出现',
              evidenceSource: 'oa_sent_list',
            })
          : invalidateVerificationPatch(ctx.caseData.stageVerification, 'oa', oaVerifySummary, {
              businessKey: detectedSummaryId || detectedAffairId,
              actionType: 'submit',
              attemptId: ctx.attemptId,
            }),
      applicantName: sysName || ctx.caseData.applicantName,
      applicantDept: sysDept || ctx.caseData.applicantDept,
      oaDate: sysDate || ctx.caseData.oaDate,
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}

/**
 * 从请示正文提取最具区分度的短片段，用于核验导出的 OA 归档 PDF 确实包含本单正文而非空框/错单
 */
function buildOaBodySnippets(caseData: CaseData): string[] {
  const raw = (caseData.oaBody || '').normalize('NFKC').replace(/\s+/g, '');
  if (!raw || raw.length < 8) return [];
  const cleaned = raw.replace(/^各位领导[:：]?/, '').replace(/妥否[，,]?请批示[。.]?$/, '');
  const out: string[] = [];
  if (cleaned.length >= 8) {
    out.push(cleaned.slice(0, Math.min(14, cleaned.length)));
  }
  const mid = Math.floor(cleaned.length / 2);
  if (cleaned.length >= 20) {
    out.push(cleaned.slice(mid, Math.min(cleaned.length, mid + 12)));
  }
  return Array.from(new Set(out.filter((s) => s.length >= 6)));
}

/**
 * 在致远 OA「已发事项」已确认「已结束」后，严格按本单身份安全打开完结单并执行打印与 PDF 内容核验：
 * 1. 强身份绑定：绝不盲目复用无关已开打印窗口（D1 拦截）；只在「已发事项」命中本单行内点击打开详情/打印页；
 * 2. 无论新开、同页跳转还是复用，均强制检测并执行致远打印设置弹窗或 `printForm.jsp` 工具栏 3 项精确勾选（正文、原协同意见、处理人意见区）+ 清除额外勾选 + 回读核验 + 第二次「打印」触发校验或同源新窗 CDP 直出（D2/D3）；
 * 3. 经 `exportVerifiedPdf`（全页 + Unicode NFKC + 标题/正文/两类意见区核验 + 禁列表页/遮罩）通过后原子替换归档，失败时旧文件 SHA-256 100% 保持原样！
 */
export async function exportOaFinishedPdf(
  ctx: PlaybookContext,
  oaMain: Page,
  matchKeys: string[],
  affairId?: string,
  summaryId?: string,
  options?: { readOnly?: boolean }
): Promise<{
  ok: boolean;
  attachment?: AttachmentMeta;
  verifiedSummary?: string;
  screenshotPath?: string;
  reason?: string;
}> {
  const strongKeys = buildStrongOaIdentityKeys(ctx.caseData);
  const titleRequiredGroup = strongKeys.length > 0 ? strongKeys : matchKeys.slice(0, 3);
  const bodySnippets = buildOaBodySnippets(ctx.caseData);
  const expectedKeywords = Array.from(
    new Set([...titleRequiredGroup, ...matchKeys.slice(0, 4), '请示', '传阅单', '意见', '批示', '同意'])
  );

  const rejectConflicts: Record<string, string> = {};
  if (summaryId || ctx.caseData.oaSummaryId) rejectConflicts.summaryId = summaryId || ctx.caseData.oaSummaryId!;
  if (affairId || ctx.caseData.oaAffairId) rejectConflicts.affairId = affairId || ctx.caseData.oaAffairId!;
  const conflictParamArg = Object.keys(rejectConflicts).length > 0 ? rejectConflicts : undefined;

  const title = ctx.caseData.oaTitle || ctx.caseData.projectName;
  const targetRowIdHint = summaryId || affairId || ctx.caseData.oaSummaryId || ctx.caseData.oaAffairId || '';
  // 只有本次从已发详情触发的同源新窗，才可在 URL 没有单号时直接使用 CDP。
  const isUnnumberedForm = (page: Page) => {
    const url = new URL(page.url());
    return /\/seeyon\/common\/print\/printForm\.jsp$/i.test(url.pathname) &&
      !/[?&#](?:affairId|summaryId)=/i.test(url.href);
  };
  let freshForm: { parent: Page; parentUrl: string; popup: Page; url: string } | undefined;

  let detailPage: Page | null = null;
  let printPage: Page | null = null;
  let usedToolbar9Mode = false;
  let confirmedLegacyModal = false;
  let checkedPrintLabels: string[] = [];

  // 1. 仅当已打开的 print 窗口严格命中本单完整标题、无主键冲突且（已知单号时）命中本单主键时才允许复用（彻底杜绝 P0-02 把无编号乙单打印页当甲单归档！）
  const existingPrintPage = await ctx.session.findBestWindow({
    urlPatterns: ['printForm.jsp', 'oa-print', 'print'],
    requireUrlPatternMatch: true,
    mustMatchAnyContentKeywords: titleRequiredGroup,
    rejectConflictingUrlParams: conflictParamArg,
    requireUrlOrDomIdMatch: conflictParamArg,
    excludeContentPatterns: [/我的采购项目.*发起采购申请/, /已发事项.*当前待办人.*发起时间/],
    contentKeywords: ['校内请示报告文件传阅单', '请示', ...titleRequiredGroup],
  });
  if (existingPrintPage && !existingPrintPage.isClosed() && !isUnnumberedForm(existingPrintPage)) {
    printPage = existingPrintPage;
  }

  // 2. 否则严格在「已发事项」命中本单完整标题/主键的数据行内点击「打印表单 / 查看详情 / 本单标题」打开本单窗口（严禁复用全局旧窗！）
  if (!printPage) {
    // 已发事项会为正文标题加上表单名前缀，按完整链接文字或 title 精确匹配。
    const sentTitles = titleRequiredGroup.map((title) => `请示报告文件传阅单-${title}`);
    const opened = await ctx.session.clickAndCaptureTargetWindow(
      oaMain,
      ['打印表单', '查看详情', ...sentTitles, ...titleRequiredGroup, ...matchKeys],
      {
        urlPatterns: ['printForm.jsp', 'oa-print', 'collaboration.do', 'method=summary', 'method=detail'],
        rejectConflictingUrlParams: conflictParamArg,
        contentKeywords: ['请示', ...titleRequiredGroup],
      },
      7500,
      {
        allowFallbackToSource: false,
        allowGlobalReuse: false,
        readOnly: true,
        rowScopeIdHint: targetRowIdHint || undefined,
        rowScopeAffairId: rejectConflicts.affairId,
        rowScopeKeys: titleRequiredGroup,
      }
    );

    if (opened && !opened.isClosed()) {
      if (/print/i.test(opened.url())) {
        printPage = opened;
      } else {
        detailPage = opened;
      }
    }
  }

  // 3. 若先打开了详情页，先等详情页 loading 遮罩彻底消失并确认详情页无主键冲突，再执行第一次「打印」并处理「打印设置」弹窗！
  if (!printPage && detailPage && !detailPage.isClosed()) {
    await detailPage.bringToFront().catch(() => {});
    const detailReady = await ctx.session.waitForPageReadyForPdf(detailPage, {
      expectedKeywords: [...titleRequiredGroup, '校内请示报告', '请示'],
      minTextLength: 8,
      timeoutMs: 14000,
    });
    if (!detailReady.ready && detailReady.hasLoadingMask) {
      ctx.log('warn', 'script', `致远 OA 详情页加载较慢（${detailReady.reason}），继续等待遮罩消散后再触发打印...`);
      const retry = await ctx.session.waitForPageReadyForPdf(detailPage, {
        expectedKeywords: titleRequiredGroup, minTextLength: 8, timeoutMs: 2000,
      });
      if (retry.hasLoadingMask) return { ok: false, reason: '详情页仍在加载，已停止打印' };
    }

    // 复核详情页无主键冲突（且后续在打印页与 PDF 文本层继续强制要求命中本单高区分度标题！）
    if (conflictParamArg) {
      const detailIdCheck = await ctx.session.matchesWindowCriteria(detailPage, {
        urlPatterns: ['collaboration.do', 'method=detail', 'method=summary', 'seeyon'],
        rejectConflictingUrlParams: conflictParamArg,
        contentKeywords: ['请示', '传阅单', ...titleRequiredGroup],
      });
      if (!detailIdCheck.matched) {
        const errShot = await captureScreenshot(ctx, detailPage, 'oa', 'oa_wrong_detail_window');
        return {
          ok: false,
          screenshotPath: errShot,
          reason: `打开的致远 OA 详情页与本单编号冲突（疑似点到其他事项），已拦截导出！`,
        };
      }
    }

    if (!/print/i.test(detailPage.url())) {
      const parentUrl = detailPage.url();
      const beforeClick = new Set(detailPage.context().pages());
      const popupPromise = detailPage.waitForEvent('popup', { timeout: 4500 }).catch(() => null);
      const clickedPrint = await ctx.agent.clickOaDetailPrint(detailPage);

      if (clickedPrint) {
        await safeSleep(800);
        // 优先检查详情页内是否弹出「打印设置（表单/正文/处理意见 → 确定）」小窗口
        const printSetRes = await ctx.agent.handleSeeyonPrintSettingsDialog(detailPage, {
          expectedTitleKeys: titleRequiredGroup,
          waitForToolbarMs: 1500,
        });
        if (printSetRes.found) {
          if (!printSetRes.confirmed) {
            const errShot = await captureScreenshot(ctx, detailPage, 'oa', 'oa_print_settings_failed');
            return {
              ok: false,
              screenshotPath: errShot,
              reason: printSetRes.reason || '致远 OA「打印设置」选项回读核验未通过，已停止打印',
            };
          }
          checkedPrintLabels = printSetRes.checkedLabels;
          if (printSetRes.mode === 'toolbar_9') usedToolbar9Mode = true;
          confirmedLegacyModal = printSetRes.mode === 'settings_modal' && !!printSetRes.verifiedExactSet;
          ctx.log(
            'info',
            'script',
            `已精确勾选并确认致远 OA 打印设置（${printSetRes.checkedLabels.join('、')}）`
          );
          if (printSetRes.printPage && !printSetRes.printPage.isClosed()) {
            printPage = printSetRes.printPage;
          }
        }

        if (!printPage) {
          const pop = await popupPromise;
          if (pop && !pop.isClosed()) {
            await pop.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
            printPage = pop;
            const parent = new URL(parentUrl);
            const id = parent.searchParams.get('affairId') || '';
            if (isUnnumberedForm(pop) && !beforeClick.has(pop) && (await pop.opener()) === detailPage &&
                parent.origin === new URL(pop.url()).origin && /^https?:$/.test(parent.protocol) &&
                /\/collaboration\/collaboration\.do$/i.test(parent.pathname) &&
                parent.searchParams.get('method') === 'summary' && parent.searchParams.get('openFrom') === 'listSent' &&
                /^-?\d+$/.test(id) && parent.searchParams.getAll('affairId').length === 1 &&
                (id === rejectConflicts.affairId ||
                  (!rejectConflicts.affairId && (await ctx.session.matchesWindowCriteria(detailPage, {
                    mustMatchAnyContentKeywords: [title], rejectConflictingUrlParams: conflictParamArg,
                  })).matched))) {
              freshForm = { parent: detailPage, parentUrl, popup: pop, url: pop.url() };
            }
          }
        }
      }

      // 若常规点击未能打开打印预览页，仅在非只读模式下才唤醒通义千问视觉读屏自愈（P0-01：只读重抓严禁通用回放或模型介入！）
      if (!options?.readOnly && !printPage && !detailPage.isClosed() && (/seeyon|collaboration\.do/i.test(detailPage.url()) || !clickedPrint)) {
        const beforeSet = new Set(detailPage.context().pages());
        const rescuePrint = await ctx.agent.rescueOrReplayUi({
          page: detailPage,
          system: 'oa',
          intentKey: 'oa.open_print_form',
          intentLabel: '致远 OA 完结单点击「打印」并确认「打印设置」',
          goalDescription:
            '在当前致远 OA 已审批完结的请示详情页，点击工具栏上的「打印」或「打印表单」图标/按钮；若弹出「打印设置」小窗口，确保精准勾选三项并点击「确定」，以打开最终的打印预览页。',
          failureContext: clickedPrint
            ? '常规脚本点击打印后未打开打印预览页（可能打印按钮位于折叠菜单或「打印设置」弹窗未点确定）'
            : '常规脚本未能在致远 OA 完结详情页定位「打印 / 打印表单」按钮',
          verifySuccess: async (p) => {
            if (p.isClosed()) return false;
            const newWin = p.context().pages().find((w) => !w.isClosed() && !beforeSet.has(w));
            if (newWin) {
              const idCheck = await ctx.session.matchesWindowCriteria(newWin, {
                mustMatchAnyContentKeywords: titleRequiredGroup,
                rejectConflictingUrlParams: conflictParamArg,
              });
              if (idCheck.matched) {
                printPage = newWin;
                return true;
              }
            }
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
              mustMatchAnyContentKeywords: titleRequiredGroup,
              rejectConflictingUrlParams: conflictParamArg,
            }));
        }
      }

      // 若是致远多页详情页仍未打开独立打印页且未检测到工具栏，不再把带侧栏/审批栏的普通详情页冒充打印归档单
      if (!printPage && !/seeyon|collaboration\.do/i.test(detailPage.url())) {
        printPage = detailPage;
      }
    } else if (/print/i.test(detailPage.url())) {
      printPage = detailPage;
    }
  }

  if (!printPage || printPage.isClosed()) {
    return {
      ok: false,
      reason: '未能打开归属本单的致远 OA 审批完结打印预览窗口（已阻止复用无关窗口或回退到列表页），请查看浏览器现场或点击「重抓 PDF」',
    };
  }

  await printPage.bringToFront().catch(() => {});

  // 4. 等待预览稳定。无编号的现场打印页禁止由旧窗口、其他页或视觉回放接管。
  if (isUnnumberedForm(printPage) && !freshForm) {
    return { ok: false, reason: '无编号打印页未由本单已发详情同源打开，已停止归档' };
  }
  const preReady = await ctx.session.waitForPageReadyForPdf(printPage, {
    expectedKeywords: titleRequiredGroup,
    minTextLength: 8,
    timeoutMs: 14000,
  });
  if (!preReady.ready && preReady.hasLoadingMask) {
    const errShot = await captureScreenshot(ctx, printPage, 'oa', 'oa_print_mask_stuck');
    return {
      ok: false,
      screenshotPath: errShot,
      reason: `致远 OA 打印预览页导出前拦截：${preReady.reason}`,
    };
  }

  // 强制复核打印页归属本单（绝不允许把乙单内容导出到甲单目录！）
  const printIdentity = await ctx.session.matchesWindowCriteria(printPage, {
    mustMatchAnyContentKeywords: titleRequiredGroup,
    rejectConflictingUrlParams: conflictParamArg,
    excludeContentPatterns: [/已发事项.*当前待办人.*发起时间/],
  });
  if (!printIdentity.matched) {
    const errShot = await captureScreenshot(ctx, printPage, 'oa', 'oa_print_wrong_doc');
    return {
      ok: false,
      screenshotPath: errShot,
      reason: '致远 OA 打印预览页正文未匹配本单标题或主键冲突（疑似错单或列表页），已拦截归档！',
    };
  }

  // 无论之前是否经过详情页弹窗，都在打印页检查一次是否有现场截图的 `printForm.jsp` 9项工具栏（支持延迟出现的工具栏！）
  if (freshForm) {
    const exact = await ctx.agent.handleSeeyonPrintSettingsDialog(printPage, {
      verifyNineOnly: true, waitForToolbarMs: 2400,
    });
    if (!exact.verifiedExactSet) return { ok: false, reason: exact.reason || '未能确认九项打印工具栏' };
    checkedPrintLabels = exact.checkedLabels;
    usedToolbar9Mode = true;
  } else if (!usedToolbar9Mode) {
    const toolbarWaitMs = /printForm/i.test(printPage.url()) ? 2400 : 800;
    const toolbarRes = await ctx.agent.handleSeeyonPrintSettingsDialog(printPage, {
      expectedTitleKeys: titleRequiredGroup,
      waitForToolbarMs: toolbarWaitMs,
    });
    if (toolbarRes.found) {
      if (!toolbarRes.confirmed || !toolbarRes.verifiedExactSet) {
        const errShot = await captureScreenshot(ctx, printPage, 'oa', 'oa_print_toolbar_failed');
        return {
          ok: false,
          screenshotPath: errShot,
          reason: toolbarRes.reason || '致远 OA 打印工具栏三项精确勾选或第二次「打印」未通过核验，已中止归档',
        };
      }
      checkedPrintLabels = toolbarRes.checkedLabels;
      if (toolbarRes.mode === 'toolbar_9') usedToolbar9Mode = true;
      if (toolbarRes.mode === 'settings_modal') confirmedLegacyModal = true;
      ctx.log(
        'info',
        'script',
        `已完成致远 OA 打印工具栏精确勾选（${toolbarRes.checkedLabels.join('、')}）并触发第二次「打印」`
      );
      if (toolbarRes.printPage && toolbarRes.printPage !== printPage && !toolbarRes.printPage.isClosed()) {
        const prev = printPage;
        printPage = toolbarRes.printPage;
        if (prev !== oaMain && prev !== detailPage) await prev.close().catch(() => {});
      }
    }
  }

  // 5. 核心 PDF 质量门禁：全页提取 + Unicode NFKC 规范化 + 标题/正文/意见区强分组校验 + 禁列表页/遮罩
  if (!freshForm && isUnnumberedForm(printPage)) {
    return { ok: false, reason: '最终无编号打印窗口来源不明，已拦截归档' };
  }
  if (!usedToolbar9Mode && !confirmedLegacyModal) {
    return { ok: false, reason: '未识别或未确认打印工具栏及打印设置，已暂停归档' };
  }
  const finalIdentity = await ctx.session.matchesWindowCriteria(printPage, {
    mustMatchAnyContentKeywords: [title],
    rejectConflictingUrlParams: conflictParamArg,
  });
  if (!finalIdentity.matched) return { ok: false, reason: '最终打印窗口与本单标题或编号不符' };

  const requiredKeywordGroups: string[][] = [[title]];
  if (bodySnippets.length > 0) requiredKeywordGroups.push(bodySnippets);
  if (usedToolbar9Mode) {
    // 打印选项本身含有意见区标签，禁止将其当成意见正文。
    for (const frame of printPage.frames()) {
      await frame.addStyleTag({ content: '@media print { .print_toolbar,.print-toolbar,#printToolbar,#print_bar,.toolbar,.print-bar,.print_head,.print-header,[class*="printToolbar"],[id*="printTool"],label:has(input[type="checkbox"]) { display:none!important } }' });
    }
    requiredKeywordGroups.push(['原协同意见', '协同意见', '原意见']);
    requiredKeywordGroups.push(['处理人意见区', '处理人意见', '处理意见', '审批意见', '领导批示']);
  } else {
    requiredKeywordGroups.push(['领导批示', '处理意见', '审批意见', '会签意见']);
  }

  const verifyFreshForm = async () => {
    if (!freshForm) return false;
    const { parent, popup, parentUrl, url } = freshForm;
    if (parent.isClosed() || parent.url() !== parentUrl || popup.url() !== url ||
        (await popup.opener()) !== parent || !(await ctx.session.matchesWindowCriteria(popup, {
          mustMatchAnyContentKeywords: [title], rejectConflictingUrlParams: conflictParamArg,
        })).matched) return false;
    // 不使用浏览器标题、隐藏字段或其他窗口拼接身份。PDF 还必须再次通过全文质检。
    const visible = (await Promise.all(popup.frames().map(async frame =>
      await ctx.agent.isFrameVisuallyHidden(frame) ? '' : frame.evaluate(() => document.body.innerText).catch(() => '')
    ))).map(normalizePdfMatchText);
    if (!title.trim() || !visible.some((text) => text.includes(normalizePdfMatchText(title))) ||
        (bodySnippets.length && !bodySnippets.some((key) => visible.some((text) => text.includes(normalizePdfMatchText(key)))))) return false;
    const check = await ctx.agent.handleSeeyonPrintSettingsDialog(popup, { verifyNineOnly: true });
    return !!check.verifiedExactSet && popup.url() === url && parent.url() === parentUrl;
  };
  const exportRes = await ctx.session.exportVerifiedPdf(printPage, {
    beforePrint: freshForm ? verifyFreshForm : undefined,
    expectedKeywords,
    requiredKeywordGroups,
    forbiddenPatterns: [/已发事项.*当前待办人.*发起时间/, /我的采购项目.*发起采购申请/],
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
      reason: exportRes.validation.reason || '导出的 OA 审批单 PDF 内容校验未通过（疑似仍在加载遮罩、错单或缺意见区）',
    };
  }

  if (printPage !== oaMain) await printPage.close().catch(() => {});
  if (detailPage && detailPage !== oaMain && detailPage !== printPage && !detailPage.isClosed()) {
    await detailPage.close().catch(() => {});
  }

  const idTag = summaryId ? `流程:${summaryId}` : affairId ? `ID:${affairId}` : '';
  const optsTag = checkedPrintLabels.length > 0 ? `，打印项[${checkedPrintLabels.join('/')}]` : '';
  const verifiedSummary = `已核验：致远 OA「已发事项」已结束${idTag ? `（${idTag}）` : ''}${optsTag}，归档 PDF 全页 NFKC 正文质检通过（${exportRes.validation.pageCount}页，提取 ${exportRes.validation.textLength} 字）`;
  const attachment = await ctx.archive.saveBufferToArchive(ctx.caseData, 'oa_approval_pdf', exportRes.buffer, {
    guardCaseVersion: true,
    replaceExistingOfKind: true,
    note: verifiedSummary,
  });

  return {
    ok: true,
    attachment,
    verifiedSummary,
  };
}

export interface OaPollResult {
  approved: boolean;
  routedNextNode?: boolean;
  addSignDone?: boolean;
  needsManual?: boolean;
  pdfExportFailed?: boolean;
  foundInSent?: boolean;
  /** 查询入口不可达或未能打开目标列表（禁止把 lookupFailed 误当作 not_sent 放行补发！P0-01） */
  lookupFailed?: boolean;
  ambiguous?: boolean;
  rejected?: boolean;
  withdrawn?: boolean;
  /** 当回流推进后尚未查到新待办人时显式置 true，要求协调器清除数据库中残留的旧会签人 */
  clearCurrentApprover?: boolean;
  oaApprovalState?: OaApprovalLifecycleState;
  oaArchiveState?: 'none' | 'archived' | 'failed';
  currentApprover?: string;
  affairId?: string;
  summaryId?: string;
  stageNote?: string;
  verifiedSummary?: string;
  screenshotPath?: string;
  attachment?: AttachmentMeta;
  message: string;
}

async function openOrReuseOaMainWindow(ctx: PlaybookContext): Promise<{ ok: boolean; page?: Page; message?: string }> {
  let oaMain = await ctx.session.findBestWindow({
    urlPatterns: ['seeyon/main.do', '/oa'],
    contentKeywords: ['协同工作', '已发事项', '我的工作', '待办工作', '致远OA'],
    excludeUrlPatterns: ['newColl', 'printForm.jsp', 'method=detail', 'method=summary', 'openFrom=listPending'],
  });
  if (!oaMain || oaMain.isClosed() || (await ctx.session.isPageSessionExpired(oaMain))) {
    const reopen = await ctx.session.openSystem('oa');
    if (!reopen.ok || !reopen.page) {
      return { ok: false, message: reopen.message || '未能重连致远 OA 窗口（如需扫码/校验码请先登录）' };
    }
    oaMain = reopen.page;
  }
  await oaMain.bringToFront().catch(() => {});
  return { ok: true, page: oaMain };
}

/**
 * 100% 只读核验致远 OA「已发事项」进度（P0-01 严禁回放任何候选写动作/视觉写入）：
 * 严禁打开待办弹窗、严禁点击任何提交/同意/加签按钮、严禁新建模板、严禁在未打开已发列表时误报 not_sent！
 */
export async function verifyOaStatusReadOnly(ctx: PlaybookContext): Promise<OaPollResult> {
  const matchKeys = buildOaMatchKeys(ctx.caseData);
  const mainRes = await openOrReuseOaMainWindow(ctx);
  if (!mainRes.ok || !mainRes.page) {
    return {
      approved: false,
      foundInSent: false,
      lookupFailed: true,
      oaApprovalState: 'unknown',
      message: mainRes.message || '查单失败：未能连接致远 OA',
    };
  }
  const oaMain = mainRes.page;
  const sentInfo = await inspectOaSentList(ctx, oaMain, matchKeys, {
    affairId: ctx.caseData.oaAffairId,
    summaryId: ctx.caseData.oaSummaryId,
    strictIdMatch: Boolean(ctx.caseData.oaSummaryId || ctx.caseData.oaAffairId),
    allowVisualRescue: false,
    readOnly: true,
  });

  if (sentInfo.conflictingIdRejected) {
    return {
      approved: false,
      foundInSent: false,
      oaApprovalState: 'unknown',
      message: '致远 OA「已发事项」中仅发现编号冲突的同名记录，已按主键防串单规则拒绝匹配，请人工核实。',
    };
  }
  if (sentInfo.ambiguous) {
    return {
      approved: false,
      foundInSent: false,
      ambiguous: true,
      oaApprovalState: 'unknown',
      message: '致远 OA「已发事项」中存在多条无法区分的同名记录，已暂停自动判定，请人工核实流程编号。',
    };
  }
  if (!sentInfo.found) {
    if (sentInfo.sentListOpened && ctx.caseData.oaSentConfirmed) {
      return {
        approved: false, foundInSent: false, clearCurrentApprover: true, oaApprovalState: 'pending_sync',
        stageNote: '已发送，待同步当前节点',
        message: '已发事项尚未同步本单，已清除旧待办人，请稍后重新查证。',
      };
    }
    if (!sentInfo.sentListOpened || sentInfo.loadingIncomplete) {
      return {
        approved: false,
        foundInSent: false,
        lookupFailed: true,
        oaApprovalState: 'unknown',
        message: '查单失败：未能自动进入致远 OA「协同工作 → 已发事项」核验列表，无法确认来源系统状态（严禁据此补发）。',
      };
    }
    return {
      approved: false,
      foundInSent: false,
      oaApprovalState: 'not_sent',
      message: '只读核验完成：致远 OA「已发事项」中未查到本事项记录（确认未发出后可由您决定是否补发）。',
    };
  }
  if (sentInfo.rejected) {
    return {
      approved: false,
      foundInSent: true,
      rejected: true,
      oaApprovalState: 'rejected',
      affairId: sentInfo.affairId,
      summaryId: sentInfo.summaryId,
      currentApprover: sentInfo.currentApprover || '已驳回',
      stageNote: '来源 OA 系统已驳回/终止',
      message: `只读核验：致远 OA「已发事项」显示本请示已驳回/终止（${sentInfo.currentApprover || '已驳回'}）。`,
    };
  }
  if (sentInfo.withdrawn) {
    return {
      approved: false,
      foundInSent: true,
      withdrawn: true,
      oaApprovalState: 'withdrawn',
      affairId: sentInfo.affairId,
      summaryId: sentInfo.summaryId,
      currentApprover: sentInfo.currentApprover || '已撤回',
      stageNote: '来源 OA 系统已撤回',
      message: '只读核验：致远 OA「已发事项」显示本请示已撤回。',
    };
  }
  if (sentInfo.finished) {
    return {
      approved: false,
      foundInSent: true,
      oaApprovalState: 'finished',
      affairId: sentInfo.affairId,
      summaryId: sentInfo.summaryId,
      currentApprover: '已结束',
      stageNote: '来源 OA 已结束（可点击「重抓 PDF」执行只读归档）',
      verifiedSummary: `只读核验：致远 OA「已发事项」已结束${sentInfo.summaryId || sentInfo.affairId ? `（ID:${sentInfo.summaryId || sentInfo.affairId}）` : ''}`,
      message: '只读核验：致远 OA「已发事项」已显示「已结束」（未触发任何写操作）。',
    };
  }
  return {
    approved: false,
    foundInSent: true,
    oaApprovalState: sentInfo.currentApprover ? 'in_progress' : 'pending_sync',
    affairId: sentInfo.affairId,
    summaryId: sentInfo.summaryId,
    currentApprover: sentInfo.currentApprover || undefined,
    clearCurrentApprover: !sentInfo.currentApprover,
    stageNote: sentInfo.currentApprover ? `只读核验当前待办：${sentInfo.currentApprover}` : '已发出，待同步待办人',
    verifiedSummary: sentInfo.currentApprover
      ? `只读核验：致远 OA「已发事项」当前待办人 ${sentInfo.currentApprover}`
      : undefined,
    message: sentInfo.currentApprover
      ? `只读核验：致远 OA 审批中，当前待办人：${sentInfo.currentApprover}`
      : '只读核验：致远 OA 已发出，正在审批流转中。',
  };
}

/**
 * 100% 只读重抓致远 OA 已完结审批单 PDF（彻底隔离重抓与待办提交，且严禁在只读路径触发视觉写回放！）：
 * 严禁扫描或点击任何待办弹窗（method=summary / openFrom=listPending），严禁执行提交/同意/加签操作！
 */
export async function reexportOaPdfReadOnly(ctx: PlaybookContext): Promise<OaPollResult> {
  const matchKeys = buildOaMatchKeys(ctx.caseData);
  const mainRes = await openOrReuseOaMainWindow(ctx);
  if (!mainRes.ok || !mainRes.page) {
    return {
      approved: false,
      lookupFailed: true,
      oaArchiveState: 'failed',
      message: mainRes.message || '未能连接致远 OA 窗口，无法重抓归档 PDF',
    };
  }
  const oaMain = mainRes.page;
  const sentInfo = await inspectOaSentList(ctx, oaMain, matchKeys, {
    affairId: ctx.caseData.oaAffairId,
    summaryId: ctx.caseData.oaSummaryId,
    strictIdMatch: Boolean(ctx.caseData.oaSummaryId || ctx.caseData.oaAffairId),
    allowVisualRescue: false,
    readOnly: true,
  });

  if (sentInfo.conflictingIdRejected) {
    return {
      approved: false,
      foundInSent: false,
      oaArchiveState: 'failed',
      message: '重抓拦截：致远 OA「已发事项」中未找到与本单编号一致的记录（仅存在冲突编号记录），已阻止跨单重抓，原有单号与归档文件保持不变。',
    };
  }
  if (sentInfo.ambiguous) {
    return {
      approved: false,
      foundInSent: false,
      ambiguous: true,
      oaArchiveState: 'failed',
      message: '重抓拦截：致远 OA「已发事项」存在多条不可区分的同名记录，已暂停重抓防归档错单。',
    };
  }
  if (!sentInfo.found || !sentInfo.finished) {
    return {
      approved: false,
      foundInSent: sentInfo.found,
      lookupFailed: !sentInfo.found && (!sentInfo.sentListOpened || sentInfo.loadingIncomplete),
      oaApprovalState: sentInfo.found
        ? sentInfo.rejected
          ? 'rejected'
          : sentInfo.withdrawn
            ? 'withdrawn'
            : 'in_progress'
        : 'unknown',
      oaArchiveState: ctx.caseData.oaArchiveState || 'none',
      currentApprover: sentInfo.currentApprover || undefined,
      message: sentInfo.found
        ? `只读重抓中止：致远 OA「已发事项」显示该单尚未结束（当前状态：${sentInfo.currentApprover || '审批中'}），不会触发任何待办提交。`
        : '只读重抓中止：未在致远 OA「已发事项」中找到本单的已结束记录（未触碰任何待办窗口，原单号与归档文件保持不变）。',
    };
  }

  const verifiedAffairId = sentInfo.affairId || ctx.caseData.oaAffairId;
  const verifiedSummaryId = sentInfo.summaryId || ctx.caseData.oaSummaryId;
  const exp = await exportOaFinishedPdf(ctx, oaMain, matchKeys, verifiedAffairId, verifiedSummaryId, { readOnly: true });
  if (!exp.ok || !exp.attachment) {
    return {
      approved: false,
      pdfExportFailed: true,
      foundInSent: true,
      oaApprovalState: 'finished',
      oaArchiveState: 'failed',
      affairId: verifiedAffairId,
      summaryId: verifiedSummaryId,
      currentApprover: '已结束',
      stageNote: '已结束，归档失败（已保留旧归档文件不变）',
      screenshotPath: exp.screenshotPath,
      message: `致远 OA 已结束，但重抓归档 PDF 未通过质检（${exp.reason}），已拦截坏文件且保留原有文件不变！`,
    };
  }

  return {
    approved: true,
    foundInSent: true,
    oaApprovalState: 'finished',
    oaArchiveState: 'archived',
    affairId: verifiedAffairId,
    summaryId: verifiedSummaryId,
    currentApprover: '已结束',
    stageNote: '已结束，归档 PDF 已通过全页正文质检',
    verifiedSummary: exp.verifiedSummary,
    attachment: exp.attachment,
    message: `致远 OA 只读重抓归档成功：${exp.attachment.fileName}（${exp.attachment.pageCount}页，v${exp.attachment.archiveVersion || 1}）`,
  };
}

/**
 * 巡检与断点中继致远 OA 审批状态（v1.3.0 身份强绑定 + 审批/归档状态分离 + 清除旧会签人版）：
 * - 当 `options.readOnly === true` 时仅执行只读核验与归档，绝不触碰任何待办提交；
 * - 处理回流弹窗与待办列表时严格校验本单完整标题与唯一主键（summaryId/affairId），严禁同简称跨单误提交或篡改 affairId；
 * - 回流推进后若「已发事项」暂未查到新行，显式设置 `clearCurrentApprover: true` 清除数据库中的旧会签人，显示「已推进，待同步」；
 * - 「已结束」但 PDF 失败时显式返回 `oaApprovalState: 'finished', oaArchiveState: 'failed'`，不标完成也不退回等待审批。
 */
export async function pollOaApprovalAndExport(
  ctx: PlaybookContext,
  options?: { readOnly?: boolean }
): Promise<OaPollResult> {
  if (options?.readOnly) {
    const ro = await verifyOaStatusReadOnly(ctx);
    if (ro.oaApprovalState === 'finished') {
      return reexportOaPdfReadOnly(ctx);
    }
    return ro;
  }

  const matchKeys = buildOaMatchKeys(ctx.caseData);
  const strongKeys = buildStrongOaIdentityKeys(ctx.caseData);
  const todoKeys = strongKeys.length > 0 ? strongKeys : matchKeys;
  const rejectConflicts: Record<string, string> = {};
  if (ctx.caseData.oaSummaryId) rejectConflicts.summaryId = ctx.caseData.oaSummaryId;
  const conflictParamArg = Object.keys(rejectConflicts).length > 0 ? rejectConflicts : undefined;

  let anyRouted = false;
  let latestAddSignDone = Boolean(ctx.caseData.oaAddSignDone);
  let latestAffairId = ctx.caseData.oaAffairId;
  let latestSummaryId = ctx.caseData.oaSummaryId;
  let latestApprover: string | undefined;
  const routedNotes: string[] = [];
  const seenTodoNodeFingerprints = new Set<string>();

  const buildTodoNodeFingerprint = async (p: Page): Promise<string> => {
    const url = p.url() || '';
    const aff = url.match(/[?&]affairId=([-\d]+)/i)?.[1] || '';
    const sum = url.match(/[?&]summaryId=([-\d]+)/i)?.[1] || '';
    const digest = await p
      .evaluate(() => (document.body?.textContent || '').normalize('NFKC').replace(/\s+/g, '').slice(0, 800))
      .catch(() => '');
    return `${sum}|${aff}|${digest}`;
  };

  // 0. 仅检测严格归属本单（完整标题强匹配 + 流程号/节点号无冲突）的打开中回流待办弹窗
  if (strongKeys.length > 0) {
    const openTodoPopup = await ctx.session.findBestWindow({
      urlPatterns: ['openFrom=listPending', 'method=summary', 'todoDeal'],
      requireUrlPatternMatch: true,
      excludeUrlPatterns: ['newColl', 'templateNewColl', 'printForm.jsp', 'seeyon/main.do'],
      mustMatchAnyContentKeywords: strongKeys,
      rejectConflictingUrlParams: conflictParamArg,
      contentKeywords: strongKeys.slice(0, 4),
    });
    if (openTodoPopup && !openTodoPopup.isClosed() && (await matchesOaTodoIds(openTodoPopup, latestSummaryId, latestAffairId))) {
      const fp = await buildTodoNodeFingerprint(openTodoPopup);
      if (fp) seenTodoNodeFingerprints.add(fp);
      const todoRes = await handleReturnedOaTodoPopup(ctx, openTodoPopup);
      if ((todoRes.handled || todoRes.needsManual) && todoRes.affairId) latestAffairId = todoRes.affairId;
      if ((todoRes.handled || todoRes.needsManual) && todoRes.summaryId) latestSummaryId = todoRes.summaryId;
      if (todoRes.addSignDone) latestAddSignDone = true;
      if (todoRes.needsManual) {
        return {
          approved: false,
          routedNextNode: false,
          addSignDone: latestAddSignDone,
          needsManual: true,
          foundInSent: true,
          oaApprovalState: 'in_progress',
          currentApprover: todoRes.currentApprover,
          affairId: latestAffairId,
          summaryId: latestSummaryId,
          stageNote: todoRes.stageNote,
          message: todoRes.message,
        };
      }
      if (todoRes.handled) {
        anyRouted = true;
        latestApprover = todoRes.handledEmptyNode ? undefined : todoRes.currentApprover;
        if (todoRes.stageNote) routedNotes.push(todoRes.stageNote);
        ctx.log('success', 'script', todoRes.message);
        await safeSleep(900);
      }
    }
  }

  // 1. 复用或重连 OA 主窗口
  const mainRes = await openOrReuseOaMainWindow(ctx);
  if (!mainRes.ok || !mainRes.page) {
    return {
      approved: false,
      routedNextNode: anyRouted,
      lookupFailed: !anyRouted,
      clearCurrentApprover: anyRouted && !latestApprover,
      oaApprovalState: anyRouted ? 'pending_sync' : 'unknown',
      message: mainRes.message || '未能重连致远 OA 窗口（如需扫码/校验码请先登录）',
    };
  }
  const oaMain = mainRes.page;

  // 1.5 若当前已在「已发事项」且未发生本轮待办处理，先快扫一次是否已「已结束」
  if (!anyRouted && (await isOaSentListVisible(oaMain))) {
    const quickSent = await inspectOaSentList(ctx, oaMain, matchKeys, {
      affairId: latestAffairId,
      summaryId: latestSummaryId,
      allowVisualRescue: false,
    });
    if (quickSent.finished) {
      if (quickSent.affairId) latestAffairId = quickSent.affairId;
      if (quickSent.summaryId) latestSummaryId = quickSent.summaryId;
      const exp = await exportOaFinishedPdf(ctx, oaMain, matchKeys, latestAffairId, latestSummaryId);
      if (!exp.ok || !exp.attachment) {
        return {
          approved: false,
          pdfExportFailed: true,
          foundInSent: true,
          oaApprovalState: 'finished',
          oaArchiveState: 'failed',
          affairId: latestAffairId,
          summaryId: latestSummaryId,
          currentApprover: '已结束',
          stageNote: '已结束，归档失败（可点击「重抓 PDF」重导）',
          screenshotPath: exp.screenshotPath,
          message: `致远 OA「已发事项」已显示「已结束」，但归档 PDF 未通过正文质检（${exp.reason}），已标记为「已结束，归档失败」且不推进后续环节！`,
        };
      }
      return {
        approved: true,
        foundInSent: true,
        oaApprovalState: 'finished',
        oaArchiveState: 'archived',
        affairId: latestAffairId,
        summaryId: latestSummaryId,
        currentApprover: '已结束',
        stageNote: '已结束，归档 PDF 已通过全页正文质检',
        verifiedSummary: exp.verifiedSummary,
        attachment: exp.attachment,
        message: `致远 OA 已审批完结并通过 PDF 正文质检，静默导出归档：${exp.attachment.fileName}（${exp.attachment.pageCount}页）`,
      };
    }
  }

  // 2. 自动扫描并连续处理 OA 首页「我的工作 → 待办工作」回流条目（支持连续空节点自动连过；严格完整标题+ID 绑定防串单！）
  let reachedEmptyChainCap = false;
  for (let chainRound = 0; chainRound < 5; chainRound++) {
    if (/seeyon/i.test(oaMain.url() || '')) {
      const homeUrl = ctx.session.getSystemHomeUrl('oa') || oaMain.url();
      await oaMain.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await safeSleep(750);
    }
    await ensureOaMainOnHome(ctx, oaMain);
    let returnedToInitiator = await hasMatchingTodoInOaMain(oaMain, todoKeys);

    if (!returnedToInitiator) {
      const clickedTodoTab = await ctx.agent.clickByTexts(oaMain, ['待办工作', '待办事项'], { exactOnly: true }).catch(() => false);
      if (clickedTodoTab) {
        await safeSleep(800);
        returnedToInitiator = await hasMatchingTodoInOaMain(oaMain, todoKeys);
      }
    }

    if (!returnedToInitiator) break;

    const todoPopup = await ctx.session.clickAndCaptureTargetWindow(
      oaMain,
      todoKeys,
      {
        urlPatterns: ['collaboration.do', 'method=summary', 'openFrom=listPending', 'todoDeal'],
        rejectConflictingUrlParams: conflictParamArg,
        contentKeywords: ['提交', '加签', '处理', '校内请示报告', ...todoKeys],
      },
      7500,
      {
        allowFallbackToSource: false,
        allowGlobalReuse: false,
        rowScopeIdHint: latestSummaryId || latestAffairId || undefined,
        rowScopeKeys: todoKeys,
      }
    );
    if (!todoPopup || todoPopup === oaMain || todoPopup.isClosed()) {
      break;
    }

    const nodeFingerprint = await buildTodoNodeFingerprint(todoPopup);
    if (nodeFingerprint && seenTodoNodeFingerprints.has(nodeFingerprint)) {
      ctx.log('warn', 'script', '检测到回流待办节点内容与编号均未发生变化，停止继续提交并转入只读查单防重复提交');
      await todoPopup.close().catch(() => {});
      break;
    }
    if (nodeFingerprint) seenTodoNodeFingerprints.add(nodeFingerprint);

    const todoRes = await handleReturnedOaTodoPopup(ctx, todoPopup);
    if ((todoRes.handled || todoRes.needsManual) && todoRes.affairId) latestAffairId = todoRes.affairId;
    if ((todoRes.handled || todoRes.needsManual) && todoRes.summaryId) latestSummaryId = todoRes.summaryId;
    if (todoRes.addSignDone) latestAddSignDone = true;

    if (todoRes.needsManual) {
      return {
        approved: false,
        routedNextNode: anyRouted,
        addSignDone: latestAddSignDone,
        needsManual: true,
        foundInSent: true,
        oaApprovalState: 'in_progress',
        currentApprover: todoRes.currentApprover,
        clearCurrentApprover: anyRouted && !todoRes.currentApprover,
        affairId: latestAffairId,
        summaryId: latestSummaryId,
        stageNote: todoRes.stageNote,
        message: todoRes.message,
      };
    }

    if (!todoRes.handled) break;

    anyRouted = true;
    if (todoRes.stageNote) routedNotes.push(todoRes.stageNote);
    if (todoRes.currentApprover) latestApprover = todoRes.currentApprover;
    ctx.log('success', 'script', todoRes.message);

    if (todoRes.handledEmptyNode) {
      latestApprover = undefined;
      if (chainRound === 4) {
        reachedEmptyChainCap = true;
      }
      await safeSleep(1100);
      continue;
    }

    await safeSleep(900);
    break;
  }

  // 3. 无论本轮是否处理过回流待办，均强制巡检「协同工作 → 已发事项」（带稳定行等待）读取真实「当前待办人」与「已结束」状态！
  const sentInfo = await inspectOaSentList(ctx, oaMain, matchKeys, {
    affairId: latestAffairId,
    summaryId: latestSummaryId,
    allowVisualRescue: true,
  });
  if (sentInfo.affairId) latestAffairId = sentInfo.affairId;
  if (sentInfo.summaryId) latestSummaryId = sentInfo.summaryId;

  if (sentInfo.ambiguous) {
    return {
      approved: false,
      routedNextNode: anyRouted,
      addSignDone: latestAddSignDone,
      ambiguous: true,
      clearCurrentApprover: anyRouted,
      oaApprovalState: 'unknown',
      affairId: latestAffairId,
      summaryId: latestSummaryId,
      stageNote: '「已发事项」存在多条同名记录无法区分，待人工核实',
      message: '致远 OA「已发事项」存在多条无法区分的同名记录，为防串单已暂停状态更新，请人工核实。',
    };
  }

  if (sentInfo.rejected) {
    return {
      approved: false,
      routedNextNode: anyRouted,
      addSignDone: latestAddSignDone,
      foundInSent: true,
      rejected: true,
      oaApprovalState: 'rejected',
      affairId: latestAffairId,
      summaryId: latestSummaryId,
      currentApprover: sentInfo.currentApprover || '已驳回',
      stageNote: 'OA 审批已驳回/终止',
      message: `致远 OA「已发事项」显示该请示已被驳回/终止（${sentInfo.currentApprover || '已驳回'}）！`,
    };
  }

  if (sentInfo.withdrawn) {
    return {
      approved: false,
      routedNextNode: anyRouted,
      addSignDone: latestAddSignDone,
      foundInSent: true,
      withdrawn: true,
      oaApprovalState: 'withdrawn',
      affairId: latestAffairId,
      summaryId: latestSummaryId,
      currentApprover: sentInfo.currentApprover || '已撤回',
      stageNote: 'OA 审批已撤回',
      message: '致远 OA「已发事项」显示该请示已撤回。',
    };
  }

  if (!sentInfo.finished) {
    const liveApprover = sentInfo.currentApprover || latestApprover || undefined;
    // 关键修复（O1）：若本轮已成功推进回流节点，但「已发事项」尚未查到最新待办人，必须显式清空旧待办人，绝不让旧会签人残留！
    const shouldClearOldApprover = !liveApprover;
    const lastRouteNote = routedNotes.length > 0 ? routedNotes[routedNotes.length - 1] : '';
    const stageNote = sentInfo.found && sentInfo.currentApprover
      ? anyRouted
        ? `${lastRouteNote}；已核验当前待办：${sentInfo.currentApprover}`
        : `已核验 OA「已发事项」实时待办人：${sentInfo.currentApprover}`
      : shouldClearOldApprover
        ? reachedEmptyChainCap
          ? '已连续推进 5 个空节点，待下轮继续同步'
          : anyRouted ? '已推进，待同步（等待「已发事项」刷新最新节点）' : '已发事项待同步当前节点'
        : !sentInfo.sentListOpened && /seeyon/i.test(oaMain.url() || '')
          ? '本轮未能切入「协同工作 → 已发事项」刷新列表，建议核对 OA 窗口或使用视觉示范教学'
          : lastRouteNote || undefined;

    return {
      approved: false,
      routedNextNode: anyRouted,
      addSignDone: latestAddSignDone,
      foundInSent: sentInfo.found || anyRouted,
      clearCurrentApprover: shouldClearOldApprover,
      oaApprovalState: liveApprover ? 'in_progress' : 'pending_sync',
      affairId: latestAffairId,
      summaryId: latestSummaryId,
      currentApprover: liveApprover,
      stageNote,
      verifiedSummary:
        sentInfo.found && sentInfo.currentApprover
          ? `已核验：致远 OA「已发事项」当前待办人 ${sentInfo.currentApprover}`
          : undefined,
      message: liveApprover
        ? anyRouted
          ? `已自动完成回流节点推进（共 ${routedNotes.length} 步），实时核验当前待办人：${liveApprover}`
          : `致远 OA 审批中（已核验「已发事项」），当前待办人：${liveApprover}`
        : anyRouted
          ? reachedEmptyChainCap
            ? `已连续自动推进 ${routedNotes.length} 个空节点（达单轮上限），已保存断点，待同步下一节点`
            : `已推进 ${routedNotes.length} 个回流节点，待同步下一节点`
          : sentInfo.found
            ? '致远 OA 已发出，尚在领导审批中'
            : !sentInfo.sentListOpened && /seeyon/i.test(oaMain.url() || '')
              ? '未能自动进入致远 OA「协同工作 → 已发事项」核对最新进度（请检查 OA 窗口或点击查看浏览器现场）'
              : '致远 OA 尚在领导审批中（当前待办人尚未显示「已结束」）',
    };
  }

  // 4. 「已发事项」已确认「已结束」→ 打开本单完结页、执行两次打印精确勾选与全页 NFKC PDF 质检后原子归档！
  const exp = await exportOaFinishedPdf(ctx, oaMain, matchKeys, latestAffairId, latestSummaryId);
  if (!exp.ok || !exp.attachment) {
    return {
      approved: false,
      routedNextNode: anyRouted,
      addSignDone: latestAddSignDone,
      pdfExportFailed: true,
      foundInSent: true,
      oaApprovalState: 'finished',
      oaArchiveState: 'failed',
      affairId: latestAffairId,
      summaryId: latestSummaryId,
      currentApprover: '已结束',
      stageNote: '已结束，归档失败（可点击「重抓 PDF」重导）',
      screenshotPath: exp.screenshotPath,
      message: `致远 OA 审批已结束，但自动导出的归档 PDF 未通过正文质检（${exp.reason}），已标记为「已结束，归档失败」且保留原归档不变！`,
    };
  }

  return {
    approved: true,
    routedNextNode: anyRouted,
    addSignDone: latestAddSignDone,
    foundInSent: true,
    oaApprovalState: 'finished',
    oaArchiveState: 'archived',
    affairId: latestAffairId,
    summaryId: latestSummaryId,
    currentApprover: '已结束',
    stageNote: '已结束，归档 PDF 已通过全页正文质检',
    verifiedSummary: exp.verifiedSummary,
    attachment: exp.attachment,
    message: `致远 OA 已审批完结并通过 PDF 正文质检，静默导出归档：${exp.attachment.fileName}（${exp.attachment.pageCount}页）`,
  };
}

// 只在同一框架的唯一申请容器内填报。保留元素句柄，切页或表单被替换时不回退到整页查询。
async function locateProcurementForm(page: Page) {
  if (page.isClosed()) return null;
  let found: { frame: Frame; root: ElementHandle<HTMLElement> } | null = null;
  for (const frame of page.frames().filter((f) => !f.isDetached())) {
    const handle = await frame
      .evaluateHandle(() => {
        const isVis = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
        };
        const isInsideSearchOrFilter = (ctrl: HTMLElement): boolean => {
          const inp = ctrl as HTMLInputElement;
          if (ctrl.tagName === 'INPUT' && (inp.type || '').toLowerCase() === 'search') return true;
          const meta = `${inp.placeholder || ''} ${inp.name || ''} ${inp.id || ''} ${inp.getAttribute('aria-label') || ''}`;
          if (/搜索|查询|关键字|关键词|检索|筛选|search|filter|query/i.test(meta)) return true;
          let parent: HTMLElement | null = ctrl.parentElement;
          for (let depth = 0; depth < 5 && parent && parent !== document.body; depth++) {
            const pCls = `${typeof parent.className === 'string' ? parent.className : ''} ${parent.id || ''}`;
            const pTxt = (parent.innerText || '').slice(0, 260);
            const btns = Array.from(
              parent.querySelectorAll<HTMLElement>('button, input[type="button"], input[type="submit"], a.btn, .el-button')
            ).map((b) => (b.innerText || (b as HTMLInputElement).value || '').replace(/\s+/g, ''));
            const hasQueryBtn = btns.some((t) => /^(查询|搜索|检索|筛选|重置|清空|清空条件)$/.test(t));
            const hasSubmitBtn = btns.some((t) =>
              /^(提交申请|确认提交|正式提交|保存并提交|下一步|最终发起采购)$/.test(t)
            );
            if (hasQueryBtn && !hasSubmitBtn) return true;
            if (/\b(search|filter|query)[-_]?(bar|box|form|panel|area|toolbar|header)\b/i.test(pCls) && !hasSubmitBtn) {
              return true;
            }
            if (/高级搜索|搜索条件|清空条件|保存条件/.test(pTxt) && !hasSubmitBtn) return true;
            parent = parent.parentElement;
          }
          return false;
        };

        const bodyTxt = document.body?.innerText || '';
        const hasListChrome =
          /我的采购项目/.test(bodyTxt) && (/发起采购申请/.test(bodyTxt) || /审核状态/.test(bodyTxt));

        // 严格剔除查询筛选栏和历史数据表内部控件，仅统计真正业务填报表单里的可编辑控件
        const allControls = Array.from(
          document.querySelectorAll<HTMLElement>(
            'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="search"]), textarea, select'
          )
        ).filter((el) => {
          if (!isVis(el) || (el as HTMLInputElement).disabled || (el as HTMLInputElement).readOnly) return false;
          if (el.closest('thead, .el-table__header, .ant-table-thead')) return false;
          if (isInsideSearchOrFilter(el)) return false;
          return true;
        });

        // 统计非表头区域内的表单业务字段标签（绝不把历史列表表头 th 中的「项目名称 / 采购方式」当成填报表单！）
        const getControlLabel = (ctrl: HTMLElement): string => {
          const parts: string[] = [];
          if (ctrl.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(ctrl.id)}"]`);
            if (lbl?.textContent) parts.push(lbl.textContent);
          }
          const tdPrev = ctrl.closest('td')?.previousElementSibling;
          if (tdPrev?.textContent && !tdPrev.querySelector('input,select,textarea')) parts.push(tdPrev.textContent);
          const item = ctrl.closest('.el-form-item, .ant-form-item, .form-group, .field-row, tr');
          if (item) {
            const lblEl = item.querySelector('label, th, .label, .el-form-item__label, .ant-form-item-label');
            if (lblEl?.textContent) parts.push(lblEl.textContent);
          }
          parts.push(ctrl.getAttribute('aria-label') || '', ctrl.getAttribute('placeholder') || '');
          return parts.join(' ').replace(/\s+/g, '');
        };

        const roots = new Set<HTMLElement>();
        for (const field of allControls) {
          if (!/经费来源|申购理由|项目用途|供应商/.test(getControlLabel(field))) continue;
          const root = field.closest<HTMLElement>('form, [role="form"], .el-form, .ant-form, [role="dialog"]')
            || field.closest('table')?.parentElement || document.body;
          const fields = allControls.filter((c) => root.contains(c));
          const names = fields.filter((c) => /项目名称|采购内容的简写/.test(getControlLabel(c)));
          if (names.length !== 1) continue;
          const coreHits = fields.filter((c) => /经费来源|申购理由|项目用途|供应商/.test(getControlLabel(c)));
          if (coreHits.length < 2 || (hasListChrome && root === document.body)) continue;
          const hasAction = Array.from(root.querySelectorAll<HTMLElement>(
            'button, input[type="button"], input[type="submit"], a.btn, .el-button'
          )).some((b) => isVis(b) && !b.matches(':disabled') &&
            /^(提交申请|确认提交|下一步|最终发起采购|提交审批|提交)$/.test((b.innerText || (b as HTMLInputElement).value || '').replace(/\s+/g, '')));
          if (hasAction) roots.add(root);
        }
        if (roots.size > 1) throw new Error('存在多个可填报的采购申请表');
        return Array.from(roots)[0] || null;
      });
    const root = handle.asElement() as ElementHandle<HTMLElement> | null;
    if (!root) {
      await handle.dispose();
      continue;
    }
    if (found) {
      await root.dispose();
      await found.root.dispose();
      return null;
    }
    found = { frame, root };
  }
  return found;
}

async function isProcurementApplyFormPage(page: Page): Promise<boolean> {
  const scope = await locateProcurementForm(page);
  if (!scope) return false;
  await scope.root.dispose();
  return true;
}

/**
 * 处理点击「发起采购申请」后弹出的入口/类型选择弹窗（如「1万以下直购备案 / 货物类 / 服务类」）：
 * 当弹窗同时存在「预算档位」与「采购类别」两组选项时，必须双双回读确认已选中后才点确定！
 */
async function handleProcurementEntryChooserDialog(
  ctx: PlaybookContext,
  page: Page
): Promise<{ found: boolean; acted: boolean; targetPage?: Page; reason?: string }> {
  if (page.isClosed()) return { found: false, acted: false };

  const tierChoices =
    ctx.plan.budgetTier === 'under_10k'
      ? [ctx.plan.procurementEntryLabel, '1万以下直购备案', '一万以下直购备案', '1万元以下直购', '直购备案', '零星直购']
      : [ctx.plan.procurementEntryLabel, '分散采购', '自行采购', '校内采购', '竞价采购'];
  const kindChoices =
    ctx.plan.branch === 'pure_service' ? ['服务类', '服务采购', '服务'] : ['货物类', '货物采购', '货物'];

  let foundAny = false;
  let actedAny = false;
  let lastReason: string | undefined;

  for (let round = 0; round < 2; round++) {
    if (page.isClosed()) break;
    if (await isProcurementApplyFormPage(page)) {
      return { found: foundAny, acted: actedAny, targetPage: page };
    }

    const prePages = new Set(page.context().pages());
    const popupPromise = page.context().waitForEvent('page', { timeout: 3000 }).catch(() => null);

    let stepResult: { found: boolean; clicked: boolean; reason?: string } = { found: false, clicked: false };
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

            const modalText = chooserModal.innerText || '';
            const hasTierGroup = /直购备案|分散采购|自行采购|零星直购|校内采购|竞价采购/.test(modalText);
            const hasKindGroup = /货物类|服务类|工程类|货物采购|服务采购/.test(modalText);

            const clickables = Array.from(
              chooserModal.querySelectorAll<HTMLElement>(
                'button, a, label, input[type="radio"], input[type="checkbox"], [role="button"], [role="radio"], .el-radio, .el-button, .card, .item, li, span, div'
              )
            ).filter((el) => {
              if (!isVis(el) || (el as HTMLButtonElement).disabled) return false;
              const rect = el.getBoundingClientRect();
              if (rect.height > 140 || el.children.length > 6) return false;
              if (
                (el.tagName === 'DIV' || el.tagName === 'LI') &&
                el.querySelectorAll('label, input, button, a, .el-radio, [role="radio"]').length >= 1
              ) {
                return false;
              }
              return true;
            });

            const isSelected = (el: HTMLElement): boolean => {
              const inp =
                el instanceof HTMLInputElement
                  ? el
                  : el.querySelector<HTMLInputElement>('input[type="radio"], input[type="checkbox"]');
              if (inp) return inp.checked;
              return (
                el.getAttribute('aria-checked') === 'true' ||
                el.classList.contains('is-checked') ||
                el.classList.contains('active') ||
                el.classList.contains('selected')
              );
            };

            const activateOption = (el: HTMLElement): boolean => {
              const innerInp =
                el instanceof HTMLInputElement
                  ? el
                  : el.querySelector<HTMLInputElement>('input[type="radio"], input[type="checkbox"]');
              if (innerInp && !innerInp.disabled) {
                if (!innerInp.checked) innerInp.click();
                return innerInp.checked;
              }
              el.click();
              return true;
            };

            const tryPickAndVerify = (words: string[]): boolean => {
              for (const w of words) {
                const clean = w.replace(/\s+/g, '');
                if (!clean) continue;
                const exacts = clickables.filter((el) => (el.innerText || '').replace(/\s+/g, '') === clean);
                if (exacts.length > 0) {
                  exacts.sort((a, b) => a.children.length - b.children.length);
                  const ok = activateOption(exacts[0]);
                  if (ok && (isSelected(exacts[0]) || !exacts[0].querySelector('input'))) return true;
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
                  const ok = activateOption(fuzzies[0]);
                  if (ok && (isSelected(fuzzies[0]) || !fuzzies[0].querySelector('input'))) return true;
                }
              }
              return false;
            };

            const pickedTier = hasTierGroup ? tryPickAndVerify(tierWords) : true;
            const pickedKind = hasKindGroup ? tryPickAndVerify(kindWords) : true;

            // 若弹窗同时要求选档位和类别，必须两项全部选中回读通过后才能点「确定」！
            if ((hasTierGroup && !pickedTier) || (hasKindGroup && !pickedKind)) {
              return {
                found: true,
                clicked: false,
                reason: `入口选择弹窗未能同时选中预期档位/类别（档位:${pickedTier ? '已选' : '未选'}，类别:${pickedKind ? '已选' : '未选'}）`,
              };
            }

            let clickedConfirm = false;
            if (hasTierGroup || hasKindGroup) {
              const confirmBtn = clickables.find((el) =>
                /^(确定|确认|下一步|开始填报|立即发起|发起申请)$/.test((el.innerText || '').replace(/\s+/g, ''))
              );
              if (confirmBtn) {
                confirmBtn.click();
                clickedConfirm = true;
              }
            }
            return { found: true, clicked: clickedConfirm || (!hasTierGroup && !hasKindGroup) };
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
    if (stepResult.reason) lastReason = stepResult.reason;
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

  return { found: foundAny, acted: actedAny, targetPage: page, reason: lastReason };
}

interface ProcurementListScanRow {
  rowTxt: string;
  compactTxt: string;
  trackingNo: string;
  status: ProcurementLifecycleState;
  rawStatusLabel: string;
  exactFullNameHit: boolean;
}

function classifyProcurementRowStatus(text: string): { status: ProcurementLifecycleState; label: string } {
  if (/已驳回|被驳回|审核不通过|审批不通过|退回修改|已退回/.test(text)) {
    const m = text.match(/(已驳回|被驳回|审核不通过|审批不通过|退回修改|已退回)/);
    return { status: 'rejected', label: m?.[1] || '已驳回' };
  }
  if (/已撤回|已取消|已作废/.test(text)) {
    const m = text.match(/(已撤回|已取消|已作废)/);
    return { status: 'withdrawn', label: m?.[1] || '已撤回' };
  }
  if (/审批通过|已通过|审核通过|审核完成|待验收|已批准|已成交/.test(text)) {
    const m = text.match(/(审批通过|已通过|审核通过|审核完成|待验收|已批准|已成交)/);
    return { status: 'approved', label: m?.[1] || '审批通过' };
  }
  if (/审核中|审批中|待审核|待审批|领导审批中/.test(text)) {
    const m = text.match(/(审核中|审批中|待审核|待审批|领导审批中)/);
    return { status: 'in_review', label: m?.[1] || '审核中' };
  }
  if (/准备中|待提交/.test(text)) {
    const m = text.match(/(准备中|待提交)/);
    return { status: 'preparing', label: m?.[1] || '准备中' };
  }
  if (/草稿/.test(text)) {
    return { status: 'draft', label: '草稿' };
  }
  return { status: 'unknown', label: '' };
}

/**
 * 在当前采购系统页面跨全部活动 frame 扫描数据行，按「已知追踪号优先 + 拒冲突号 → 完整项目名唯一匹配」定位本单
 */
async function scanProcurementListRows(
  page: Page,
  projectName: string,
  shortName: string,
  knownTrackingNo: string
): Promise<{
  matchedRow?: ProcurementListScanRow;
  ambiguous?: boolean;
  conflictingTrackingNoRejected?: boolean;
  allRows: ProcurementListScanRow[];
}> {
  const fullNameNorm = (projectName || '').normalize('NFKC').replace(/\s+/g, '');
  const shortNameNorm = (shortName || '').normalize('NFKC').replace(/\s+/g, '');
  const trackHint = (knownTrackingNo || '').trim();

  const rawRows: Array<{ rowTxt: string; compactTxt: string; trackingNo: string }> = [];
  for (const frame of page.frames().filter((f) => !f.isDetached())) {
    const part = await frame
      .evaluate(() => {
        const isVis = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
        };
        const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .el-table__row, .ant-table-row, .list-row')).filter(
          (r) => !r.closest('thead') && !(r.querySelectorAll('th').length > 0 && r.querySelectorAll('td').length === 0) && isVis(r)
        );
        return rows
          .map((r) => {
            const rowTxt = (r.innerText || r.textContent || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
            const compactTxt = rowTxt.replace(/\s+/g, '');
            const cells = Array.from(r.querySelectorAll<HTMLElement>('td, .cell'))
              .filter((c) => !c.querySelector('td, .cell'))
              .map((c) => (c.innerText || c.textContent || '').normalize('NFKC').replace(/\s+/g, ' ').trim());

            // 按结构化编号列提取行主追踪号（P0-02：严禁被其他行备注列如「参考原单202609000001」抢占！）
            let primaryTrackingNo = '';
            let hasHeaders = false;
            const table = r.closest('table');
            if (table && cells.length > 0) {
              const headers = Array.from(table.querySelectorAll<HTMLElement>('thead th, thead td, tr:first-child th')).map(
                (h) => (h.innerText || h.textContent || '').normalize('NFKC').replace(/\s+/g, '')
              );
              hasHeaders = headers.length > 0;
              const idColIdx = headers.includes('追踪号') ? headers.indexOf('追踪号')
                : headers.findIndex((h) => /^(?:申请编号|采购申请编号|项目编号|业务编号|流水号|单号|编号)$/.test(h));
              if (idColIdx >= 0 && cells[idColIdx]) {
                const m = cells[idColIdx].match(/\b(20\d{10})\b/);
                if (m?.[1]) primaryTrackingNo = m[1];
              }
            }
            if (!hasHeaders && !primaryTrackingNo && cells.length > 0) {
              for (const cellTxt of cells) {
                const standalone = cellTxt.match(
                  /^(?:(?:追踪号|申请编号|项目编号|业务编号|流水号|编号|单号)[:：]?\s*)?(20\d{10})$/
                );
                if (standalone?.[1]) {
                  primaryTrackingNo = standalone[1];
                  break;
                }
              }
            }
            if (!hasHeaders && !primaryTrackingNo) {
              if (cells.length > 0) {
                for (const cellTxt of cells) {
                  if (/备注|说明|参考|原单|关联/.test(cellTxt)) continue;
                  const m = cellTxt.match(/\b(20\d{10})\b/);
                  if (m?.[1]) {
                    primaryTrackingNo = m[1];
                    break;
                  }
                }
              } else {
                const trackMatch = rowTxt.match(/\b(20\d{10})\b/);
                primaryTrackingNo = trackMatch?.[1] || '';
              }
            }

            return { rowTxt, compactTxt, trackingNo: primaryTrackingNo };
          })
          .filter((x) => x.compactTxt.length > 0 && x.compactTxt.length <= 900);
      })
      .catch(() => []);
    rawRows.push(...part);
  }

  const allRows: ProcurementListScanRow[] = rawRows.map((r) => {
    const cls = classifyProcurementRowStatus(r.rowTxt);
    return {
      rowTxt: r.rowTxt,
      compactTxt: r.compactTxt,
      trackingNo: r.trackingNo,
      status: cls.status,
      rawStatusLabel: cls.label,
      exactFullNameHit: Boolean(fullNameNorm && r.compactTxt.includes(fullNameNorm)),
    };
  });

  // 1. 已知追踪号：最高优先级，仅按结构化主追踪号列精确匹配，严格拒绝备注列提及或其他追踪号行（P0-02）
  if (trackHint) {
    const exactTrack = allRows.filter((r) => r.trackingNo === trackHint);
    if (exactTrack.length === 1) {
      return { matchedRow: exactTrack[0], allRows };
    }
    if (exactTrack.length > 1) return { ambiguous: true, allRows };
    const nameHits = allRows.filter(
      (r) =>
        (fullNameNorm && r.compactTxt.includes(fullNameNorm)) ||
        (!fullNameNorm && shortNameNorm && shortNameNorm.length >= 4 && r.compactTxt.includes(shortNameNorm))
    );
    if (nameHits.length > 0 && nameHits.every((r) => r.trackingNo && r.trackingNo !== trackHint)) {
      return { conflictingTrackingNoRejected: true, allRows };
    }
    return { allRows };
  }

  // 2. 未知追踪号时：优先要求完整项目名称匹配（严禁在已有项目全称时退回简称误撞同简称异项目！）；仅在全称缺失时才允许短名且要求唯一
  let candidates = fullNameNorm ? allRows.filter((r) => r.compactTxt.includes(fullNameNorm)) : [];
  if (candidates.length === 0 && !fullNameNorm && shortNameNorm && shortNameNorm.length >= 4) {
    candidates = allRows.filter((r) => r.compactTxt.includes(shortNameNorm));
  }
  if (candidates.length === 0) return { allRows };
  if (candidates.length === 1) return { matchedRow: candidates[0], allRows };

  const distinctTracks = new Set(candidates.map((c) => c.trackingNo || c.compactTxt));
  if (distinctTracks.size > 1) {
    return { ambiguous: true, allRows };
  }
  return { matchedRow: candidates[0], allRows };
}

/**
 * 环节二：采购管理系统（v1.3.0 容器隔离 + 提交前后基线比对 + 状态细分版）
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

  // ==================== 闸门一：准入核验（严格容器隔离，绝不在「我的采购项目」筛选栏误填！）====================
  let inApplyForm = await isProcurementApplyFormPage(page);

  if (!inApplyForm) {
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

      const chooserRes = await handleProcurementEntryChooserDialog(ctx, page);
      if (chooserRes.reason) warnings.push(chooserRes.reason);
      if (chooserRes.targetPage && !chooserRes.targetPage.isClosed()) {
        page = chooserRes.targetPage;
      }
      await safeSleep(500);
      inApplyForm = await isProcurementApplyFormPage(page);
    }

    if (!inApplyForm && !page.isClosed()) {
      const categoryLabel = ctx.plan.branch === 'pure_service' ? '服务类' : '货物类';
      const beforeRescuePages = new Set(page.context().pages());
      const rescueEntry = await ctx.agent.rescueOrReplayUi({
        page,
        system: 'procurement',
        intentKey: 'procurement.open_apply_form',
        intentLabel: '采购系统点击「发起采购申请」并选择入口进入填报表单',
        goalDescription: `在采购管理系统中点击蓝色的「发起采购申请」按钮（若在首页先点左侧「我的采购项目」）；若弹出入口/类型选择弹窗，请选择「${ctx.plan.procurementEntryLabel}」和「${categoryLabel}」并点确定，直到真正打开包含「项目名称、经费来源、申购理由、供应商」等字段的新建采购申请填报表单页（严禁停留在「我的采购项目」列表页，严禁在列表筛选框输入项目名称！）。`,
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

  if (!inApplyForm) {
    const errShot = await captureScreenshot(ctx, page, 'procurement', 'proc_form_entry_failed');
    return {
      outcome: 'error',
      message: `未能进入采购管理系统「${ctx.plan.procurementEntryLabel}」新建申请填报表单（当前可能仍停留在「我的采购项目」列表页或入口选择弹窗）。为防止误填列表筛选栏，已中止执行并保持零写入。`,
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

  const form = await locateProcurementForm(page);
  if (!form) return { outcome: 'error', message: '采购表单已变化或无法唯一定位，请核对后重试。' };
  try {
    return await fillAndSubmitProcurement(ctx, page, form, { excelRes, fillLogs, warnings, forceSubmitNow });
  } finally {
    await form.root.dispose().catch(() => {});
  }
}

async function fillAndSubmitProcurement(
  ctx: PlaybookContext,
  page: Page,
  form: NonNullable<Awaited<ReturnType<typeof locateProcurementForm>>>,
  { excelRes, fillLogs, warnings, forceSubmitNow }: {
    excelRes: Awaited<ReturnType<ArchiveManager['generateAndArchiveProcurementExcel']>>;
    fillLogs: FieldFillLog[];
    warnings: string[];
    forceSubmitNow: boolean;
  }
): Promise<PlaybookStageResult> {
  const formAgent = ctx.agent.withinForm(form.frame, form.root);

  // 反向采集系统自动带出的申购单位和联系人（含电话）
  const sysDept = await formAgent.readByLabels(page, ['申购单位']);
  const sysContact = await formAgent.readByLabels(page, ['联系人'], { excludeKeywords: ['供应商'] });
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

  // ==================== 闸门二：表单填报与明细导入真实核验 ====================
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

  let realFormFieldFilledCount = 0;
  for (const [label, candidates, val, opts] of step2Pairs) {
    if (!val) continue;
    const res = await formAgent.fillByLabels(page, candidates, val, opts);
    if (res.ok) realFormFieldFilledCount++;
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
    const attUp = await formAgent.uploadFiles(page, procAttachments.map((a) => a.localPath), '附件');
    if (!attUp.ok) {
      warnings.push(`采购佐证附件上传未成功（${attUp.reason || '请于表单核对上传区域'}）`);
    }
  }

  // Step 3：切入采购明细并导入 7 列 Excel，并检查是否存在导入解析失败提示
  const hasExcelImportNow = async (_page: Page) => form.root.evaluate((root) =>
    Boolean(root.querySelector('input[type="file"]')) || /批量导入|导入明细|导入Excel|下载模板/.test(root.innerText)
  ).catch(() => false);

  if (!(await hasExcelImportNow(page))) {
    const nextStepRes = await actAndVerifyOrRescue({ ...ctx, agent: formAgent }, page, ['下一步', '采购明细'], {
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

  const upExcel = await formAgent.uploadFiles(page, [excelRes.attachment.localPath], '导入');
  let excelParseErr = '';
  if (upExcel.ok) {
    await safeSleep(300);
    excelParseErr = await form.root
      .evaluate((root) => {
        const txt = root.innerText || '';
        const m = txt.match(/(导入失败[^\n]{0,40}|解析失败[^\n]{0,40}|明细为空[^\n]{0,20}|格式不正确[^\n]{0,30})/);
        return m ? m[1].trim() : '';
      })
      .catch(() => '');
  }
  const excelEffectiveOk = upExcel.ok && !excelParseErr;
  fillLogs.push({
    label: 'Step3 批量导入7列Excel',
    value: excelRes.attachment.fileName,
    status: excelEffectiveOk ? 'filled' : 'failed',
    confidence: 'high',
    track: 'script',
    reason: excelParseErr || upExcel.reason,
  });
  if (!excelEffectiveOk) {
    warnings.push(`采购明细 7 列 Excel 导入未通过核验（${excelParseErr || upExcel.reason || '请核对明细页导入按钮'}）`);
  }

  // Step 4：常用经费卡快捷预填（按校内规则：严禁填报/采集 *本次使用）
  if (ctx.caseData.fundingCardId) {
    const card = ctx.memory.fundingCards.find((c) => c.id === ctx.caseData.fundingCardId);
    if (card) {
      await formAgent.fillByLabels(page, ['经费账号'], card.accountNo);
      await formAgent.fillByLabels(page, ['经费名称'], card.fundName);
      await formAgent.fillByLabels(page, ['经费主管部门'], card.department);
      await formAgent.fillByLabels(page, ['经费负责人'], card.owner, { excludeKeywords: ['电话'] });
    }
  }

  // Step 5：相关人员（如部门副职）
  const reviewer = ctx.caseData.reviewerName || ctx.memory.reviewers[0] || '';
  if (reviewer) {
    const rRev = await formAgent.fillByLabels(page, ['相关人员', '部门副职', '审核人'], reviewer);
    fillLogs.push({ label: '相关人员', value: reviewer, status: rRev.ok ? 'filled' : 'skipped', confidence: 'high', track: 'script', reason: rRev.reason });
  }

  // Track 2 AI 自感知补位
  const aiRes = await formAgent.fillRemainingFieldsWithAiAndExperience({
    page,
    system: 'procurement',
    stage: 'procurement',
    caseData: ctx.caseData,
    memoryProfile: ctx.memory,
    learnedRules: ctx.learnedRules,
  });
  fillLogs.push(...aiRes.logs);

  const shot = await captureScreenshot(ctx, page, 'procurement', 'proc_filled');

  // 严格统计真实业务表单写入项（不含 Excel/审核人/AI 跳过日志）
  const currentName = await formAgent.readByLabels(page, ['项目名称', '采购内容的简写']);
  const currentFund = await formAgent.readByLabels(page, ['经费来源']);
  if (realFormFieldFilledCount < 2 || currentName !== ctx.caseData.projectName.trim() ||
      (ctx.caseData.fundingSource && currentFund !== ctx.caseData.fundingSource.trim()) || !excelEffectiveOk) {
    return {
      outcome: 'error',
      message: `采购申请核心业务表单真实填报项不足（仅成功写入 ${realFormFieldFilledCount} 项，疑似停留在列表页或控件结构变化）。已阻断提交并避免误标状态。`,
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
        description: `已按「${ctx.plan.procurementEntryLabel}」自动填完采购信息（核心表单成功填入 ${realFormFieldFilledCount} 项）并导入 ${ctx.caseData.items.length} 条明细。`,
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

  // ==================== 闸门三：提交前基线留存 + 本次送审回执/新追踪号强核验（彻底根治 P1 旧行/准备中/孤立提示/草稿误判！）====================
  const fullProjNorm = (ctx.caseData.projectName || '').normalize('NFKC').replace(/\s+/g, '');

  const captureProcurementBaseline = async (targetPage: Page) => {
    const trackingSet = new Set<string>();
    const rowSet = new Set<string>();
    for (const f of targetPage.frames().filter((fr) => !fr.isDetached())) {
      const part = await f
        .evaluate(() => {
          const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .el-table__row, .ant-table-row, .list-row')).filter(
            (r) => !r.closest('thead')
          );
          const rowTexts = rows.map((r) => (r.innerText || '').normalize('NFKC').replace(/\s+/g, ' ').trim()).filter(Boolean);
          const bodyNos = [...(document.body?.innerText || '').matchAll(/\b(20\d{10})\b/g)].map((m) => m[1]);
          return { rowTexts, bodyNos };
        })
        .catch(() => ({ rowTexts: [] as string[], bodyNos: [] as string[] }));
      part.rowTexts.forEach((rt) => rowSet.add(rt));
      part.bodyNos.forEach((no) => trackingSet.add(no));
    }
    return {
      url: targetPage.url(),
      trackingNos: trackingSet,
      rowTexts: rowSet,
    };
  };

  const baseline = await captureProcurementBaseline(page);
  const netObs = attachWriteResponseObserver(page, { frame: form.frame, projectName: fullProjNorm });
  let verifiedEvidence = '';
  let detectedTrackingNo = '';
  let detectedProcStatus: ProcurementLifecycleState = 'unknown';

  const verifyProcurementSubmitted = async (targetPage: Page): Promise<boolean> => {
    if (targetPage.isClosed() || form.frame.isDetached() || !fullProjNorm ||
        netObs.failedWriteResponses.length || (await detectPageValidationError(targetPage))) return false;
    const accepted = netObs.okWriteResponses.filter((r) =>
      r.status !== 202 && !/draft|草稿|search|query|upload|import/i.test(r.url));
    if (!accepted.length) return false;
    const rows = await form.frame.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('tr, .el-table__row, .ant-table-row, .list-row'))
        .filter((r) => !r.closest('thead') && r.getClientRects().length > 0)
        .map((r) => r.innerText.normalize('NFKC').replace(/\s+/g, ' ').trim()));
    const matches = rows.filter((row) => !baseline.rowTexts.has(row) &&
      row.replace(/\s+/g, '').includes(fullProjNorm) && !/草稿|准备中|待提交|驳回|撤回|取消/.test(row));
    if (matches.length !== 1) return false;
    const numbers = matches[0].match(/\b20\d{10}\b/g) || [];
    if (numbers.length !== 1 || baseline.trackingNos.has(numbers[0])) return false;
    const cls = classifyProcurementRowStatus(matches[0]);
    if (cls.status !== 'in_review' && cls.status !== 'approved') return false;
    const track = numbers[0];
    if (!accepted.some((r) => {
      const ids = r.bodySnippet.match(/\b20\d{10}\b/g) || [];
      if (ids.length) return ids.length === 1 && ids[0] === track;
      return r.matchesProject && /submit|commit|apply|送审|提交/i.test(r.url);
    })) return false;
    detectedTrackingNo = track;
    detectedProcStatus = cls.status;
    verifiedEvidence = '已核验本次采购提交回执及新增追踪号 ' + track + '（' + cls.label + '）';
    return true;
  };

  // 提交前先行落盘未决提交意图（P0-03 幂等保护：若服务端返回 HTTP 202/超时未回执或进程崩溃，严禁下次重试再次 POST 相同采购申请！）
  const pendingAttemptId = ctx.attemptId || `proc_${Date.now()}`;
  const preSubmitPendingRecord: PendingSubmitRecord = {
    attemptId: pendingAttemptId,
    caseVersion: ctx.db.requireCurrentCase(ctx.caseData).version,
    submittedAt: new Date().toISOString(),
    businessKey: ctx.caseData.procurementTrackingNo || ctx.caseData.projectName,
    reason: '已触发采购申请提交，等待来源系统确认回执',
  };
  const preSubmitUrl = page.url();
  patchDuringRun(ctx, (latest) => ({
    pendingSubmit: { ...(latest.pendingSubmit || {}), procurement: preSubmitPendingRecord },
    checkpoint: {
      stage: 'procurement',
      subStep: 'pending_submit_verify',
      lastUrl: preSubmitUrl,
      portalSystem: 'procurement',
      retryCount: latest.checkpoint?.retryCount || 1,
      updatedAt: new Date().toISOString(),
    },
  }));

  let submitRes: {
    ok: boolean;
    via: string;
    writeRequestSent?: boolean;
    writeRejected?: boolean;
    httpStatus?: number;
    reason?: string;
  };
  try {
    submitRes = await actAndVerifyOrRescue({ ...ctx, agent: formAgent }, page, ['提交申请', '确认提交', '提交'], {
      system: 'procurement',
      intentKey: 'procurement.submit',
      intentLabel: '采购管理系统提交采购申请',
      goalDescription:
        '点击当前采购申请表单底部/顶部的「提交申请 / 确认提交 / 提交」按钮完成提交（如弹出二次确认对话框请一并点击「确定」），直到服务端受理并出现本项目带新追踪号和明确送审状态的记录。',
      isWriteAction: true,
      clickOptions: { interactiveOnly: true, exactOnly: true },
      verify: verifyProcurementSubmitted,
      postClickWaitMs: 650,
    });
  } finally {
    netObs.dispose();
  }

  const clearProcPending = (base?: CaseData['pendingSubmit']): CaseData['pendingSubmit'] => {
    const next = { ...(base || {}) };
    delete next.procurement;
    return next;
  };

  if (!submitRes.ok || !detectedTrackingNo || !verifiedEvidence) {
    const errText = await detectPageValidationError(page);
    const errShot = await captureScreenshot(ctx, page, 'procurement', 'proc_submit_unverified');
    const writePendingUnconfirmed = (submitRes.writeRequestSent || netObs.anyWriteRequested) && !submitRes.writeRejected;

    if (writePendingUnconfirmed) {
      // HTTP 202 或无明确拒收响应：保留未决提交记录，下次普通推进必须走只读查证，绝不发出第 2 次 POST！
      const unconfirmedRecord: PendingSubmitRecord = {
        ...preSubmitPendingRecord,
        httpStatus: submitRes.httpStatus,
        reason:
          submitRes.reason ||
          `采购提交请求已发出${submitRes.httpStatus ? `（HTTP ${submitRes.httpStatus}）` : ''}，尚未收到来源系统明确业务回执`,
      };
      patchDuringRun(ctx, (latest) => ({
        pendingSubmit: { ...(latest.pendingSubmit || {}), procurement: unconfirmedRecord },
        procurementStatus: 'unknown',
      }));
      const unconfirmedMsg = `采购申请已发出提交请求${submitRes.httpStatus ? `（HTTP ${submitRes.httpStatus}）` : ''}，但尚未收到明确业务回执，已标记为「待确认态」并锁定防重（禁止再次点击提交，下次推进将先只读查证来源系统）。${submitRes.reason ? `（${submitRes.reason}）` : ''}`;
      return {
        outcome: 'error',
        message: unconfirmedMsg,
        updatedCase: {
          procurementStatus: 'unknown',
          pendingSubmit: { ...(ctx.caseData.pendingSubmit || {}), procurement: unconfirmedRecord },
          checkpoint: {
            stage: 'procurement',
            subStep: 'pending_submit_verify',
            lastUrl: page.isClosed() ? undefined : page.url(),
            portalSystem: 'procurement',
            retryCount: ctx.caseData.checkpoint?.retryCount || 1,
            updatedAt: new Date().toISOString(),
          },
          stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'procurement', unconfirmedMsg, {
            actionType: 'submit',
            attemptId: pendingAttemptId,
            evidenceSource: 'procurement_submit_pending_confirm',
          }),
        },
        fillLogs,
        screenshotPath: errShot,
      };
    }

    // 没有写请求或明确拒收才允许重试。
    const clearedPending = clearProcPending(ctx.caseData.pendingSubmit);
    patchDuringRun(ctx, (latest) => ({
      pendingSubmit: clearProcPending(latest.pendingSubmit),
    }));
    const failMsg = `采购申请未能通过本次送审结果核验${errText ? `（页面提示：${errText}）` : ''}：未同时核验到本次受理回执、本单新追踪号和明确的送审状态（已排除历史同名旧行、草稿及准备中状态），因此**未将状态标为等领导审批**。${submitRes.reason ? `（${submitRes.reason}）` : ''}`;
    return {
      outcome: 'error',
      message: failMsg,
      updatedCase: {
        pendingSubmit: clearedPending,
        stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'procurement', failMsg, {
          actionType: 'submit',
          attemptId: pendingAttemptId,
          evidenceSource: 'procurement_submit_unverified',
        }),
      },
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
  const finalVerifyNote = verifiedEvidence;
  ctx.log('success', 'script', `采购申请已提交并核验通过：${finalVerifyNote}`, afterShot);

  return {
    outcome: 'submitted_awaiting_approval',
    message: `采购申请已提交并核验通过${detectedTrackingNo ? `（追踪号 ${detectedTrackingNo}）` : ''}，后台将定时巡检审批并静默导出《采购申请表.pdf》。`,
    updatedCase: {
      procurementTrackingNo: detectedTrackingNo,
      procurementSubmitDate: formatBeijingDate(),
      procurementStatus: detectedProcStatus,
      procurementArchiveState: ctx.caseData.procurementArchiveState || 'none',
      pendingSubmit: clearProcPending(ctx.caseData.pendingSubmit),
      lastPollAt: new Date().toISOString(),
      lastPollSummary: finalVerifyNote,
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'procurement', finalVerifyNote, {
        businessKey: detectedTrackingNo,
        actionType: 'submit',
        attemptId: ctx.attemptId,
        beforeValue: `基线追踪号 ${baseline.trackingNos.size} 个`,
        afterValue: detectedTrackingNo ? `新增追踪号 ${detectedTrackingNo} (${detectedProcStatus})` : detectedProcStatus,
        evidenceSource: 'procurement_submit_receipt',
      }),
      applicantName,
      applicantPhone,
      applicantDept: sysDept || ctx.caseData.applicantDept,
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}

export interface ProcurementPollResult {
  approved: boolean;
  /** 仅本轮主动查询主列表及草稿箱均明确为空时置位。 */
  confirmedEmpty?: boolean;
  pdfExportFailed?: boolean;
  /** 查单入口失败或未能读取采购列表（P0-01：查单失败时必须中止，严禁落入补发流程！） */
  lookupFailed?: boolean;
  rejected?: boolean;
  withdrawn?: boolean;
  ambiguous?: boolean;
  procurementStatus?: ProcurementLifecycleState;
  procurementArchiveState?: 'none' | 'archived' | 'failed';
  trackingNo?: string;
  verifiedSummary?: string;
  screenshotPath?: string;
  attachment?: AttachmentMeta;
  message: string;
}

/** 真实门户与旧版独立列表共用查询结果，核验和巡检不能各自从别的标签取行。 */
async function lookupProcurement(ctx: PlaybookContext, page: Page): Promise<{
  scan: Awaited<ReturnType<typeof scanProcurementListRows>>; frame?: Frame;
} | { result: ProcurementPollResult }> {
  const c = ctx.caseData;
  const track = c.procurementTrackingNo?.trim();
  const name = c.projectName.normalize('NFKC').replace(/\s+/g, '');
  const failed = (message: string): { result: ProcurementPollResult } => ({
    result: { approved: false, lookupFailed: true, procurementStatus: 'unknown', message },
  });
  try {
    const list = await queryMyProjects(page, ctx.agent, track || c.projectName.trim());
    if (!list) return { scan: await scanProcurementListRows(page, c.projectName, c.shortName, track) };
    if (list.empty) {
      if (track || c.pendingSubmit?.procurement || c.procurementStatus === 'approved' ||
          c.procurementArchiveState === 'archived' || ['done', 'skipped'].includes(c.stageStatus.procurement)) {
        return failed('查询为空，但本单有追踪号、未决提交或既有完成记录，请人工复核，禁止补发。');
      }
      return { result: {
        approved: false, procurementStatus: 'not_submitted', confirmedEmpty: true,
        message: '只读核验已确认全部项目和草稿箱均无本单，采购未发起，已转待执行。',
      } };
    }
    const matches = list.rows.filter(row => track ? row.trackingNo === track :
      name && row.name.normalize('NFKC').replace(/\s+/g, '') === name);
    if (matches.length !== 1) return failed('项目查询结果不为空，但无法唯一匹配本单，禁止补发。');
    const row = matches[0];
    if (row.trackingNo && !/^20\d{10}$/.test(row.trackingNo)) return failed('采购行追踪号格式异常');
    const state = classifyProcurementRowStatus(list.draft ? '草稿' : row.status);
    const matchedRow: ProcurementListScanRow = {
      rowTxt: row.name, compactTxt: row.name.normalize('NFKC').replace(/\s+/g, ''),
      status: state.status, rawStatusLabel: state.label, trackingNo: row.trackingNo,
      exactFullNameHit: row.name.normalize('NFKC').replace(/\s+/g, '') === name,
    };
    return { scan: { matchedRow, allRows: [matchedRow] }, frame: list.frame };
  } catch (error) {
    return failed(`只读核验未完成：${error instanceof Error ? error.message : String(error)}。禁止据此补发。`);
  }
}

/**
 * 100% 只读核验采购管理系统「我的采购项目」真实审批状态（不提交、不新建、不误撞同名旧行；入口不可达明确标 lookupFailed）
 */
export async function verifyProcurementStatusReadOnly(ctx: PlaybookContext): Promise<ProcurementPollResult> {
  const openRes = await ctx.session.openSystem('procurement');
  if (!openRes.ok || !openRes.page) {
    return {
      approved: false,
      lookupFailed: true,
      procurementStatus: 'unknown',
      message: openRes.message || '查单失败：采购管理系统入口不可用',
    };
  }
  const page = openRes.page;
  await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});

  const lookup = await lookupProcurement(ctx, page);
  if ('result' in lookup) return lookup.result;
  const { scan } = lookup;
  if (scan.conflictingTrackingNoRejected) {
    return {
      approved: false,
      procurementStatus: 'unknown',
      message: `采购列表只读核验拦截：未找到追踪号 ${ctx.caseData.procurementTrackingNo} 对应行（仅检测到其他追踪号的同名/同前缀记录），已拒绝串单匹配！`,
    };
  }
  if (scan.ambiguous) {
    return {
      approved: false,
      ambiguous: true,
      procurementStatus: 'unknown',
      message: '采购列表存在多条不同追踪号的同名记录，无法自动唯一区分，请核对业务追踪号。',
    };
  }
  if (!scan.matchedRow) {
    // 入口打开不等于查询完成。要求可识别的列表及已加载的数据或明确的空态。
    let listReady = false;
    for (const frame of page.frames()) {
      listReady = await frame.evaluate(() => {
        const text = document.body?.innerText || '';
        if (/加载中|加载失败|查询失败|请刷新|请登录/.test(text) || !/我的采购项目/.test(text)) return false;
        return /暂无数据|暂无记录|未查询到|未查到|共\s*0\s*条/.test(text) ||
          Array.from(document.querySelectorAll<HTMLElement>('tr, .el-table__row, .ant-table-row'))
            .some((r) => r.getClientRects().length > 0 && /\b20\d{10}\b/.test(r.innerText));
      }).catch(() => false);
      if (listReady) break;
    }
    if (!listReady) {
      return { approved: false, lookupFailed: true, procurementStatus: 'unknown',
        message: '未确认「我的采购项目」列表已加载，禁止据此补发。' };
    }
    return {
      approved: false,
      procurementStatus: ctx.caseData.procurementTrackingNo ? 'unknown' : 'not_submitted',
      message: '只读核验：在「我的采购项目」列表中未查到本项目记录（若确认尚未发起，可由您确认后再发起）。',
    };
  }

  const row = scan.matchedRow;
  if (row.status === 'unknown') {
    return { approved: false, lookupFailed: true, procurementStatus: 'unknown', message: '无法确认采购单状态，请重新查证。' };
  }
  const resolvedTrack = row.trackingNo || ctx.caseData.procurementTrackingNo || undefined;
  if (!resolvedTrack && (row.status === 'in_review' || row.status === 'approved')) {
    return { approved: false, lookupFailed: true, procurementStatus: 'unknown', message: '送审记录缺少追踪号，请核实本单。' };
  }

  if (row.status === 'rejected') {
    return {
      approved: false,
      rejected: true,
      procurementStatus: 'rejected',
      trackingNo: resolvedTrack,
      message: `采购申请已被驳回（状态：${row.rawStatusLabel}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}），请修改后重新提交。`,
    };
  }
  if (row.status === 'withdrawn') {
    return {
      approved: false,
      withdrawn: true,
      procurementStatus: 'withdrawn',
      trackingNo: resolvedTrack,
      message: `采购申请已撤回/作废（状态：${row.rawStatusLabel}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}）。`,
    };
  }
  if (row.status === 'draft' || row.status === 'preparing') {
    return {
      approved: false,
      procurementStatus: row.status,
      trackingNo: resolvedTrack,
      message: `采购申请尚未送审（当前状态：${row.rawStatusLabel}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}），不属于审批中状态。`,
    };
  }
  if (row.status === 'approved') {
    return {
      approved: false,
      procurementStatus: 'approved',
      trackingNo: resolvedTrack,
      verifiedSummary: `只读核验：采购审批已通过${resolvedTrack ? `（追踪号 ${resolvedTrack}）` : ''}`,
      message: `只读核验：采购申请已审批通过${resolvedTrack ? `（追踪号 ${resolvedTrack}）` : ''}。`,
    };
  }
  return {
    approved: false,
    procurementStatus: 'in_review',
    trackingNo: resolvedTrack,
    verifiedSummary: `只读核验：采购审批中（${row.rawStatusLabel || '审核中'}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}）`,
    message: `采购申请审批中（当前列表状态：${row.rawStatusLabel || '审核中'}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}）`,
  };
}

/**
 * 100% 只读巡检采购状态并仅对严格匹配的本单已通过行执行行内打印导出（P0-01 只读禁写 + P0-02 跨单隔离！）
 */
export async function pollProcurementApprovalAndExport(
  ctx: PlaybookContext,
  options?: { readOnly?: boolean }
): Promise<ProcurementPollResult> {
  const openRes = await ctx.session.openSystem('procurement');
  if (!openRes.ok || !openRes.page) {
    return {
      approved: false,
      lookupFailed: true,
      procurementStatus: 'unknown',
      message: openRes.message || '查单失败：采购管理系统入口不可用',
    };
  }
  const page = openRes.page;
  await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});

  const fullProjName = (ctx.caseData.projectName || '').normalize('NFKC').trim();
  const trackHint = (ctx.caseData.procurementTrackingNo || '').trim();

  const lookup = await lookupProcurement(ctx, page);
  if ('result' in lookup) return lookup.result;
  const { scan } = lookup;

  if (scan.conflictingTrackingNoRejected) {
    return {
      approved: false,
      procurementStatus: 'unknown',
      message: `采购巡检拦截：未找到追踪号 ${trackHint} 对应行（列表仅存在其他追踪号的记录），已阻止采用错单追踪号与错单归档！`,
    };
  }
  if (scan.ambiguous) {
    return {
      approved: false,
      ambiguous: true,
      procurementStatus: 'unknown',
      message: '在「我的采购项目」中检测到多条无法区分的同名记录，已暂停自动推进并等待人工核实。',
    };
  }
  if (!scan.matchedRow) {
    return {
      approved: false,
      procurementStatus: trackHint ? 'unknown' : 'not_submitted',
      message: '在「我的采购项目」列表中尚未查到本项目记录（请先只读核验确认是否已发起）。',
    };
  }

  const info = scan.matchedRow;
  const resolvedTrack = info.trackingNo || trackHint || undefined;
  if (info.status === 'unknown' || (!resolvedTrack && (info.status === 'in_review' || info.status === 'approved'))) {
    return { approved: false, lookupFailed: true, procurementStatus: 'unknown', message: '缺少明确的采购状态或追踪号，请核实本单。' };
  }

  if (info.status === 'rejected') {
    return {
      approved: false,
      rejected: true,
      procurementStatus: 'rejected',
      trackingNo: resolvedTrack,
      message: `采购申请已被驳回（当前状态：${info.rawStatusLabel}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}），不再处于等待领导审批状态。`,
    };
  }
  if (info.status === 'withdrawn') {
    return {
      approved: false,
      withdrawn: true,
      procurementStatus: 'withdrawn',
      trackingNo: resolvedTrack,
      message: `采购申请已撤回/作废（当前状态：${info.rawStatusLabel}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}）。`,
    };
  }
  if (info.status === 'draft' || info.status === 'preparing') {
    return {
      approved: false,
      procurementStatus: info.status,
      trackingNo: resolvedTrack,
      message: `采购记录当前为「${info.rawStatusLabel}」（未送审状态${resolvedTrack ? `，编号 ${resolvedTrack}` : ''}），尚未进入审批流。`,
    };
  }
  if (info.status !== 'approved') {
    return {
      approved: false,
      procurementStatus: 'in_review',
      trackingNo: resolvedTrack,
      message: `采购申请审批中（当前列表状态：${info.rawStatusLabel || '审核中'}${resolvedTrack ? `，追踪号 ${resolvedTrack}` : ''}）`,
    };
  }

  // 严格限定在命中本单的行内点击「打印申请表 / 打印采购申请表 / 打印单据 / 打印」，严禁无条件回退到列表页或无关全局窗口！
  const rowScopeKeys = fullProjName
    ? [fullProjName]
    : ctx.caseData.shortName && ctx.caseData.shortName.length >= 4
      ? [ctx.caseData.shortName.normalize('NFKC').trim()]
      : [];
  let printPage = await ctx.session.clickAndCaptureTargetWindow(
    page,
    ['打印申请表', '打印采购申请表', '打印单据', '打印'],
    {
      urlPatterns: ['print', 'apply', 'form'],
      mustMatchAnyContentKeywords: [resolvedTrack || '', ...rowScopeKeys].filter(Boolean),
      excludeContentPatterns: [/我的采购项目.*发起采购申请/],
      contentKeywords: ['采购申请表', '申请表', ...rowScopeKeys],
    },
    4500,
    {
      allowFallbackToSource: false,
      allowGlobalReuse: false,
      readOnly: true,
      sourceFrame: lookup.frame,
      trackingNo: resolvedTrack,
      rowScopeIdHint: resolvedTrack,
      rowScopeKeys,
    }
  );

  if (!options?.readOnly && !printPage && !page.isClosed()) {
    const prePages = new Set(page.context().pages());
    const rescuePrint = await ctx.agent.rescueOrReplayUi({
      page,
      system: 'procurement',
      intentKey: 'procurement.print_form',
      intentLabel: '采购系统打开打印《采购申请表》',
      goalDescription: `在采购管理系统严格找到项目「${ctx.caseData.projectName}」${resolvedTrack ? `（追踪号 ${resolvedTrack}）` : ''}对应的已审批通过行，点击该行内的「打印申请表 / 打印单据 / 打印」按钮打开可打印申请表视图。`,
      failureContext: '常规脚本未能在命中行内打开《采购申请表》打印视图',
      verifySuccess: async (p) => {
        const newTab = p.context().pages().find((w) => !w.isClosed() && !prePages.has(w));
        if (newTab) {
          const check = await ctx.session.matchesWindowCriteria(newTab, {
            mustMatchAnyContentKeywords: [resolvedTrack || '', ...rowScopeKeys].filter(Boolean),
            excludeContentPatterns: [/我的采购项目.*发起采购申请/],
          });
          if (check.matched) {
            printPage = newTab;
            return true;
          }
        }
        return /print/i.test(p.url());
      },
      onLog: makeVisualLogger(ctx),
    });
    if (rescuePrint.ok && !printPage && /print/i.test(page.url())) {
      printPage = page;
    }
  }

  if (!printPage || printPage.isClosed()) {
    const errShot = await captureScreenshot(ctx, page, 'procurement', 'proc_print_open_failed');
    return {
      approved: false,
      pdfExportFailed: true,
      procurementStatus: 'approved',
      procurementArchiveState: 'failed',
      trackingNo: resolvedTrack,
      screenshotPath: errShot,
      message: `采购审批已通过${resolvedTrack ? `（追踪号 ${resolvedTrack}）` : ''}，但未能打开归属本单的《采购申请表》打印页（已禁止把「我的采购项目」列表页存成申请表），请点击「重抓 PDF」！`,
    };
  }

  const requiredKeywordGroups: string[][] = rowScopeKeys.length > 0 ? [rowScopeKeys] : [];
  requiredKeywordGroups.push(['采购申请表', '采购申请', '申请表']);
  if (resolvedTrack) requiredKeywordGroups.push([resolvedTrack]);
  const exportRes = await ctx.session.exportVerifiedPdf(printPage, {
    expectedKeywords: [fullProjName || ctx.caseData.shortName, '采购', '申请表'].filter(Boolean),
    requiredKeywordGroups,
    forbiddenPatterns: [/我的采购项目.*发起采购申请/, /抱歉，没有找到相关的数据/],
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
      procurementStatus: 'approved',
      procurementArchiveState: 'failed',
      trackingNo: resolvedTrack,
      screenshotPath: errShot,
      message: `采购审批已通过，但导出的《采购申请表.pdf》未通过正文质检（${exportRes.validation.reason}），已拦截坏文件归档`,
    };
  }

  // 已知追踪号时要求唯一匹配，不能接受只有同名标题的历史申请表。
  if (resolvedTrack) {
    const fullPdf = await extractPdfText(exportRes.buffer).catch(() => ({ ok: false, pageCount: 0, text: '' }));
    const pdfSample = (fullPdf.text || exportRes.validation.textPreview || '').normalize('NFKC').replace(/(?<=\d)\s+(?=\d)/g, '');
    const pdfTracks = Array.from(new Set([...pdfSample.matchAll(/\b(20\d{10})\b/g)].map((m) => m[1])));
    if (pdfTracks.length !== 1 || pdfTracks[0] !== resolvedTrack) {
      const errShot = await captureScreenshot(ctx, printPage, 'procurement', 'proc_pdf_wrong_track');
      if (printPage !== page) await printPage.close().catch(() => {});
      return {
        approved: false,
        pdfExportFailed: true,
        procurementStatus: 'approved',
        procurementArchiveState: 'failed',
        trackingNo: resolvedTrack,
        screenshotPath: errShot,
        message: `采购审批单 PDF 追踪号冲突：期望 ${resolvedTrack}，实际出现 ${pdfTracks.join('、')}，已拦截错单归档`,
      };
    }
  }

  if (printPage !== page) await printPage.close().catch(() => {});

  const verifiedSummary = `已核验：采购审批已通过${resolvedTrack ? `（追踪号 ${resolvedTrack}）` : ''}，《采购申请表.pdf》正文质检通过（${exportRes.validation.pageCount}页/${exportRes.validation.textLength}字）`;
  const attachment = await ctx.archive.saveBufferToArchive(ctx.caseData, 'procurement_application_pdf', exportRes.buffer, {
    guardCaseVersion: true,
    replaceExistingOfKind: true,
    note: verifiedSummary,
  });
  return {
    approved: true,
    procurementStatus: 'approved',
    procurementArchiveState: 'archived',
    trackingNo: resolvedTrack,
    verifiedSummary,
    attachment,
    message: `采购审批已通过并通过 PDF 正文质检，静默导出归档：${attachment.fileName}`,
  };
}

export async function reexportProcurementPdfReadOnly(ctx: PlaybookContext): Promise<ProcurementPollResult> {
  return pollProcurementApprovalAndExport(ctx, { readOnly: true });
}

/**
 * 环节四：资产入库（普诺迪《资产综合管理系统 V2.36》，v1.3.0 严核验 + 按明细断点续跑 + 分单归档版）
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

  const collectAssetPageState = async (p: Page): Promise<{ text: string; entryNos: string[] }> => {
    if (p.isClosed()) return { text: '', entryNos: [] };
    const texts: string[] = [];
    const nos = new Set<string>();
    for (const f of p.frames().filter((fr) => !fr.isDetached())) {
      const t = await f.evaluate(() => (document.body?.innerText || '').normalize('NFKC')).catch(() => '');
      if (t) {
        texts.push(t);
        for (const m of t.matchAll(/\b((?:DJ|DD|CR)\d{8,12})\b/g)) {
          nos.add(m[1]);
        }
      }
    }
    return { text: texts.join('\n'), entryNos: Array.from(nos) };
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

  const completedItems: AssetCompletedItemRecord[] = [...(ctx.caseData.assetCompletedItems || [])];
  const entryNos = new Set<string>([
    ...ctx.caseData.assetEntryNos,
    ...completedItems.map((x) => x.entryNo).filter((n): n is string => Boolean(n && /^(?:DJ|DD|CR)\d{8,12}$/.test(n))),
  ]);

  const persistAssetCheckpoint = (rec: AssetCompletedItemRecord) => {
    const existingIdx = completedItems.findIndex((x) => x.itemKey === rec.itemKey);
    if (existingIdx >= 0) completedItems[existingIdx] = rec;
    else completedItems.push(rec);
    if (rec.entryNo) entryNos.add(rec.entryNo);
    patchDuringRun(ctx, (latest) => {
      const mergedNos = Array.from(new Set([...(latest.assetEntryNos || []), ...Array.from(entryNos)]));
      const existingDone = latest.assetCompletedItems || [];
      const mergedDone = existingDone.some((d) => d.itemKey === rec.itemKey)
        ? existingDone.map((d) => (d.itemKey === rec.itemKey ? rec : d))
        : [...existingDone, rec];
      return {
        assetEntryNos: mergedNos,
        assetCompletedItems: mergedDone,
      };
    });
  };

  let lastArchiveVersion: number | undefined;
  for (let idx = 0; idx < allGoods.length; idx++) {
    const { item, bucket } = allGoods[idx];
    const itemKey = item.id || `${bucket}_${idx + 1}_${item.name}`;

    const existingRec = completedItems.find((x) => x.itemKey === itemKey);
    // 断点防重复提交（P0-07）：
    // 1) 已完成入库且已归档（archived !== false）：完全跳过；
    // 2) 已获真实入库单号但 PDF 归档失败（archived === false）：严禁重复填报与再次提交入库，直接进入凭证 PDF 重抓归档！
    if (existingRec && (
      !/^(?:DJ|DD|CR)\d{8,12}$/.test(existingRec.entryNo) ||
      existingRec.itemName !== item.name || existingRec.bucket !== bucket ||
      existingRec.amount !== Math.round(item.unitPrice * item.quantity * 100) / 100 ||
      (existingRec.archived !== false && !attachments.some((a) =>
        a.id === existingRec.attachmentId && a.itemKey === itemKey && a.status === 'ready' && a.fileName.includes(existingRec.entryNo)))
    )) {
      return { outcome: 'error', message: '旧资产断点缺少匹配的单号、明细或凭证，请先核对，已禁止自动重提。' };
    }
    if (existingRec && existingRec.archived !== false) {
      ctx.log('info', 'script', `资产明细「${item.name}」已在前序断点完成入库与归档，自动跳过防重复提交`);
      continue;
    }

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

    const subtotal = Math.round(item.unitPrice * item.quantity * 100) / 100;
    let thisItemEntryNo = '';

    if (existingRec && existingRec.archived === false && /^(?:DJ|DD|CR)\d{8,12}$/.test(existingRec.entryNo)) {
      thisItemEntryNo = existingRec.entryNo;
      ctx.log(
        'info',
        'script',
        `资产明细「${item.name}」（入库单号 ${thisItemEntryNo}）业务入库已成功，本次重试仅重抓入库单 PDF 凭证，严禁重复提交入库！`
      );
    } else {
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
            updatedCase: {
              assetEntryNos: Array.from(entryNos),
              assetCompletedItems: completedItems,
            },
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
          updatedCase: {
            assetEntryNos: Array.from(entryNos),
            assetCompletedItems: completedItems,
          },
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
          updatedCase: {
            assetEntryNos: Array.from(entryNos),
            assetCompletedItems: completedItems,
          },
          fillLogs,
          screenshotPath: shot,
        };
      }

      // 闸门三：必须显式获得提交许可（L3 未确认时必须返回确认卡，严禁跳过提交却继续归档并返回完成！修复 A1）
      const canSilentAsset =
        forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'asset', ctx.plan, fillLogs, [], { minFilledCount: 2 });
      if (!canSilentAsset) {
        const confirmShot = await captureScreenshot(ctx, page, 'asset', 'asset_confirm');
        return {
          outcome: 'needs_submit_confirm',
          message: `资产「${item.name}」（第 ${idx + 1}/${allGoods.length} 项）登记表已填好，请核对后确认提交入库`,
          updatedCase: {
            assetEntryNos: Array.from(entryNos),
            assetCompletedItems: completedItems,
          },
          fillLogs,
          screenshotPath: confirmShot,
          pendingInteraction: {
            id: `sub_asset_${Date.now()}`,
            caseId: ctx.caseData.id,
            kind: 'submit_confirm',
            stage: 'asset',
            title: `核对普诺迪资产入库并提交（${item.name}）`,
            description: `当前提交策略为 ${ctx.submitPolicy}，核对信息无误后请点击「确认提交」完成本次入库（已完成 ${completedItems.filter((x) => x.archived !== false).length}/${allGoods.length} 项）。`,
            submitSummary: {
              stageLabel: `环节四：普诺迪资产入库（${tabName}）`,
              riskLevel: ctx.submitPolicy,
              keyFields: [
                { label: '资产分类', value: tabName, confidence: 'high' },
                { label: '资产名称', value: item.name, confidence: 'high' },
                { label: '数量与金额', value: `${item.quantity} ${item.unit || '件'} · ¥${subtotal.toFixed(2)}`, confidence: 'high' },
                { label: '发票号码', value: inv?.invoiceNumber || '未填', confidence: inv?.invoiceNumber ? 'high' : 'medium' },
              ],
              attachments: [invoiceAtt?.fileName, signedAccAtt?.fileName].filter((s): s is string => Boolean(s)),
              screenshotPath: confirmShot,
            },
            createdAt: new Date().toISOString(),
          },
        };
      }

      // 提交前快照与写请求监听（P0-07：严格要求本次提交生成真实新入库单号 DJ/DD/CR...，绝不凭“保存成功”草稿判完成，绝不合成占位编号！）
      const beforeState = await collectAssetPageState(page);
      const beforeNoSet = new Set(beforeState.entryNos);
      const assetNetObs = attachWriteResponseObserver(page);
      let submitAssetRes: { ok: boolean; reason?: string };
      try {
        submitAssetRes = await actAndVerifyOrRescue(ctx, page, ['提交入库', '提交审核', '保存并提交', '提交'], {
          system: 'asset',
          intentKey: 'asset.submit',
          intentLabel: '普诺迪资产提交入库',
          goalDescription: '点击普诺迪资产登记页的「提交入库 / 提交审核 / 保存并提交」按钮完成当前物资入库。',
          clickOptions: { interactiveOnly: true },
          isWriteAction: true,
          verify: async (p) => {
            if (p.isClosed()) return false;
            if (await detectPageValidationError(p)) return false;
            if (
              assetNetObs.anyWriteRequested &&
              assetNetObs.okWriteResponses.length === 0 &&
              assetNetObs.failedWriteResponses.length === 0
            ) {
              await safeSleep(250);
            }
            if (assetNetObs.failedWriteResponses.length > 0 ||
                !assetNetObs.okWriteResponses.some((r) => r.status !== 202 && !/draft|草稿/i.test(r.url))) return false;
            const afterState = await collectAssetPageState(p);
            const newNos = afterState.entryNos.filter((n) => !beforeNoSet.has(n) && !entryNos.has(n));
            return newNos.length === 1 && /入库单号|入库成功/.test(afterState.text);
          },
        });
      } finally {
        assetNetObs.dispose();
      }

      if (!submitAssetRes.ok) {
        const errShot = await captureScreenshot(ctx, page, 'asset', 'asset_submit_failed');
        const failMsg = `普诺迪资产「${item.name}」未能通过提交入库核验（${submitAssetRes.reason || '未检测到真实新生成的资产入库单号，草稿保存不得判完成'}），未将资产入库标为已完成。`;
        return {
          outcome: 'error',
          message: failMsg,
          updatedCase: {
            assetEntryNos: Array.from(entryNos),
            assetCompletedItems: completedItems,
            stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'asset', failMsg, {
              actionType: 'submit',
              attemptId: ctx.attemptId,
              evidenceSource: 'asset_entry_receipt_missing',
            }),
          },
          fillLogs,
          screenshotPath: errShot,
          teachContext: {
            system: 'asset',
            intentKey: 'asset.submit',
            intentLabel: '普诺迪资产提交入库',
          },
        };
      }
      await safeSleep(350);

      const postState = await collectAssetPageState(page);
      const newItemNos = postState.entryNos.filter((n) => !beforeNoSet.has(n) && !entryNos.has(n));
      thisItemEntryNo = newItemNos.length === 1 ? newItemNos[0] : '';
      if (!thisItemEntryNo || !/^(?:DJ|DD|CR)\d{8,12}$/.test(thisItemEntryNo)) {
        const errShot = await captureScreenshot(ctx, page, 'asset', 'asset_entryno_missing');
        const missingNoMsg = `普诺迪资产「${item.name}」提交后未能采集到真实业务入库单号（DJ/DD/CR...），严禁以合成占位编号冒充凭证，已中止归档。`;
        return {
          outcome: 'error',
          message: missingNoMsg,
          updatedCase: {
            assetEntryNos: Array.from(entryNos),
            assetCompletedItems: completedItems,
            stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'asset', missingNoMsg, {
              actionType: 'submit',
              attemptId: ctx.attemptId,
              evidenceSource: 'asset_entryno_missing',
            }),
          },
          fillLogs,
          screenshotPath: errShot,
        };
      }

      // 断点一（独立落盘业务提交成功）：在导出 PDF 前即先落盘真实单号与 archived=false，
      // 即使后续 PDF 导出失败，重试也绝不会再次提交同一件资产入库！（P0-07）
      const submittedRecord: AssetCompletedItemRecord = {
        itemKey,
        itemName: item.name,
        bucket,
        entryNo: thisItemEntryNo,
        amount: subtotal,
        archived: false,
        verifiedAt: new Date().toISOString(),
      };
      persistAssetCheckpoint(submittedRecord);
    }

    // 断点二（凭证 PDF 质检与归档）：失败时保留已入库真实单号及 archived=false 断点，重试仅补抓 PDF！
    const expectedKws = [thisItemEntryNo, item.name.slice(0, 4), '入库', '资产', '低值', '易耗', '登记'].filter(Boolean);
    const exportAssetPdf = await ctx.session.exportVerifiedPdf(page, {
      expectedKeywords: expectedKws,
      requiredKeywordGroups: [[thisItemEntryNo], [item.name]],
      minTextLength: 10,
      docLabel: `《${tabName}入库单.pdf》`,
      waitTimeoutMs: 10000,
    });
    const receipt = exportAssetPdf.ok && exportAssetPdf.buffer
      ? normalizePdfMatchText((await extractPdfText(exportAssetPdf.buffer)).text)
      : '';
    const amount = receipt.match(/(?:金额|合计)(?:\(元\))?[:¥￥]*([\d,]+(?:\.\d+)?)/)?.[1];
    const quantity = receipt.match(/(?:台件|数量|批量)[:：]?(\d+(?:\.\d+)?)/)?.[1];
    const matchesItem = receipt.includes(normalizePdfMatchText(item.name)) &&
      Number(amount?.replace(/,/g, '')) === subtotal && Number(quantity) === item.quantity;
    if (!exportAssetPdf.ok || !exportAssetPdf.buffer || !matchesItem) {
      const errShot = await captureScreenshot(ctx, page, 'asset', 'asset_pdf_invalid');
      const archiveFailReason = exportAssetPdf.validation.reason || '入库单 PDF 物资、数量或金额与本条明细不符';
      const curRec = completedItems.find((x) => x.itemKey === itemKey);
      if (curRec) {
        persistAssetCheckpoint({
          ...curRec,
          archived: false,
          archiveError: archiveFailReason,
        });
      }
      const errMsg = `资产「${item.name}」已获真实入库单号 ${thisItemEntryNo}（已独立落盘防重），但入库单 PDF 凭证归档失败（${archiveFailReason}）；重试将仅重新抓取 PDF 凭证，不会重复提交入库。`;
      return {
        outcome: 'error',
        message: errMsg,
        updatedCase: {
          assetEntryNos: Array.from(entryNos),
          assetCompletedItems: completedItems,
          stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'asset', errMsg, {
            businessKey: thisItemEntryNo,
            actionType: 'submit',
            attemptId: ctx.attemptId,
            evidenceSource: 'asset_pdf_export_gate',
          }),
        },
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
    const savedAtt = await ctx.archive.saveBufferToArchive(ctx.caseData, kind, exportAssetPdf.buffer, {
      guardCaseVersion: true,
      replaceExistingOfKind: false,
      itemKey,
      assetEntryNo: thisItemEntryNo,
      itemIndex: idx + 1,
      note: `普诺迪资产入库核验通过（${item.name} / ${thisItemEntryNo}，${exportAssetPdf.validation.pageCount}页/${exportAssetPdf.validation.textLength}字）`,
    });
    lastArchiveVersion = savedAtt.archiveVersion;

    const doneRecord: AssetCompletedItemRecord = {
      itemKey,
      itemName: item.name,
      bucket,
      entryNo: thisItemEntryNo,
      amount: subtotal,
      archived: true,
      attachmentId: savedAtt.id,
      verifiedAt: completedItems.find((x) => x.itemKey === itemKey)?.verifiedAt || new Date().toISOString(),
      archivedAt: new Date().toISOString(),
    };
    persistAssetCheckpoint(doneRecord);
  }

  const shot = await captureScreenshot(ctx, page, 'asset', 'asset_done');
  const assetVerify = `已核验：完成 ${allGoods.length} 条资产入库（单号 ${Array.from(entryNos).join('、')}），各条入库单 PDF 正文质检通过并分单归档`;
  ctx.log('success', 'script', assetVerify, shot);
  return {
    outcome: 'completed',
    message: `已完成 ${allGoods.length} 条物资的普诺迪资产入库并通过入库单 PDF 质检归档。`,
    updatedCase: {
      assetEntryNos: Array.from(entryNos),
      assetCompletedItems: completedItems,
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'asset', assetVerify, {
        businessKey: Array.from(entryNos).join(','),
        actionType: 'submit',
        attemptId: ctx.attemptId,
        afterValue: `已完成 ${allGoods.length} 条入库`,
        evidenceSource: 'asset_entry_receipt',
        archiveVersion: lastArchiveVersion,
      }),
    },
    fillLogs,
    screenshotPath: shot,
  };
}

/**
 * 环节三：采购验收入库（v1.3.0 提交前后差分核验 + 严禁归档录入页版）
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
          const hasInputs = document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea').length >= 1;
          return hasInputs && /验收时间|验收日期|验收报告|采购验收入库/.test(txt);
        })
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  };

  const readAcceptanceText = async (p: Page) => {
    const texts = await Promise.all(p.frames().map((f) =>
      f.evaluate(() => document.body?.innerText || '').catch(() => '')));
    return texts.join('\n').normalize('NFKC');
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
    // 校验本次验收回执与申请编号，通知书链接本身不证明已受理。
    const beforeAcc = await readAcceptanceText(page);
    const accNetObs = attachWriteResponseObserver(page);
    let submitAccRes: { ok: boolean; reason?: string };
    try {
      submitAccRes = await actAndVerifyOrRescue(ctx, page, ['提交验收', '确认提交', '提交'], {
        system: 'acceptance',
        intentKey: 'acceptance.submit',
        intentLabel: '采购系统提交验收入库',
        goalDescription: '点击当前采购验收入库表单的「提交验收 / 确认提交 / 提交」按钮完成验收提交。',
        clickOptions: { interactiveOnly: true },
        isWriteAction: true,
        verify: async (p) => {
          if (p.isClosed() || await detectPageValidationError(p)) return false;
          if (accNetObs.failedWriteResponses.length ||
              !accNetObs.okWriteResponses.some((r) => r.status !== 202 && !/draft/i.test(r.url))) return false;
          const text = await readAcceptanceText(p);
          const key = ctx.caseData.procurementTrackingNo || ctx.caseData.projectName;
          return Boolean(key && text.split('\n').some((line) =>
            line.includes(key) && !beforeAcc.includes(line) &&
            /验收成功|已验收|验收已办结|验收已完成/.test(line)));
        },
      });
    } finally {
      accNetObs.dispose();
    }

    if (!submitAccRes.ok) {
      const errShot = await captureScreenshot(ctx, page, 'acceptance', 'acc_submit_failed');
      const failMsg = `采购验收入库未能通过提交结果核验（${submitAccRes.reason || '未检测到真实验收提交回执或新生成的办结状态'}），未标为已完成。`;
      return {
        outcome: 'error',
        message: failMsg,
        updatedCase: {
          stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'acceptance', failMsg, {
            actionType: 'submit',
            attemptId: ctx.attemptId,
            evidenceSource: 'acceptance_submit_unverified',
          }),
        },
        fillLogs,
        screenshotPath: errShot,
        teachContext: {
          system: 'acceptance',
          intentKey: 'acceptance.submit',
          intentLabel: '采购系统提交验收入库',
        },
      };
    }
    await safeSleep(350);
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

  // 静默导出《办结通知书.pdf》（P0-07：严格核对本项目全称与追踪号归属，严禁归档验收录入页或其他项目的通知书！）
  const prePages = new Set(page.context().pages());
  const prePrintUrl = stripUrlHash(page.url());
  const popupPromise = page.waitForEvent('popup', { timeout: 3500 }).catch(() => null);
  const printNoticeRes = await actAndVerifyOrRescue(ctx, page, ['打印办结通知书', '打印单据', '办结通知书'], {
    system: 'acceptance',
    intentKey: 'acceptance.print_notice',
    intentLabel: '采购验收打开打印《办结通知书》',
    goalDescription: '点击当前页面的「打印办结通知书 / 打印单据 / 办结通知书」按钮打开办结通知书打印页。',
    clickOptions: { interactiveOnly: true },
    verify: async (p) => {
      if (p.context().pages().some((w) => !w.isClosed() && !prePages.has(w))) return true;
      if (stripUrlHash(p.url()) !== prePrintUrl && /notice|print/i.test(p.url())) return true;
      return false;
    },
  });

  const newTab = await popupPromise;

  const sameTabNavigated =
    !newTab &&
    !page.isClosed() &&
    stripUrlHash(page.url()) !== prePrintUrl &&
    /notice|print/i.test(page.url()) &&
    !(await isAcceptanceFormVisible(page));
  const printPage = newTab || (sameTabNavigated ? page : null);

  if (!printNoticeRes.ok || !printPage) {
    const errShot = await captureScreenshot(ctx, page, 'acceptance', 'acc_notice_open_failed');
    const errMsg = '采购验收虽已提交，但未能打开《办结通知书》打印视图（已禁止将验收录入页存成办结通知书），请核对后重试。';
    return {
      outcome: 'error',
      message: errMsg,
      updatedCase: {
        stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'acceptance', errMsg, {
          actionType: 'submit',
          attemptId: ctx.attemptId,
          evidenceSource: 'acceptance_notice_open_failed',
        }),
      },
      fillLogs,
      screenshotPath: errShot,
      teachContext: {
        system: 'acceptance',
        intentKey: 'acceptance.print_notice',
        intentLabel: '采购验收打开打印《办结通知书》',
      },
    };
  }

  const accFullProj = (ctx.caseData.projectName || '').normalize('NFKC').trim();
  const accTrack = (ctx.caseData.procurementTrackingNo || '').trim();
  const accIdentityGroup = [
    ...(accFullProj ? [accFullProj] : []),
    ...(!accFullProj && ctx.caseData.shortName ? [ctx.caseData.shortName.normalize('NFKC').trim()] : []),
  ].filter(Boolean);
  const accRequiredGroups: string[][] = [['办结', '通知书']];
  if (accIdentityGroup.length > 0) accRequiredGroups.push(accIdentityGroup);
  if (accTrack) accRequiredGroups.push([accTrack]);

  const exportNotice = await ctx.session.exportVerifiedPdf(printPage, {
    expectedKeywords: ['办结', '通知书', '验收', ...accIdentityGroup],
    requiredKeywordGroups: accRequiredGroups,
    forbiddenPatterns: [/提交验收|请输入验收时间|选择验收报告/],
    minTextLength: 8,
    docLabel: '《办结通知书.pdf》',
    waitTimeoutMs: 10000,
  });

  if (!exportNotice.ok || !exportNotice.buffer) {
    const errShot = await captureScreenshot(ctx, printPage, 'acceptance', 'acc_notice_invalid');
    if (printPage !== page) await printPage.close().catch(() => {});
    const errMsg = `采购验收《办结通知书.pdf》未通过本项目归属与正文质检（${exportNotice.validation.reason}），已拦截错单或坏文件归档。`;
    return {
      outcome: 'error',
      message: errMsg,
      updatedCase: {
        stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'acceptance', errMsg, {
          actionType: 'submit',
          attemptId: ctx.attemptId,
          evidenceSource: 'acceptance_notice_pdf_gate',
        }),
      },
      fillLogs,
      screenshotPath: errShot,
    };
  }

  if (accTrack) {
    const fullNotice = await extractPdfText(exportNotice.buffer).catch(() => ({ ok: false, pageCount: 0, text: '' }));
    const noticeSample = (fullNotice.text || exportNotice.validation.textPreview || '').normalize('NFKC').replace(/(?<=\d)\s+(?=\d)/g, '');
    const noticeTracks = Array.from(new Set([...noticeSample.matchAll(/\b(20\d{10})\b/g)].map((m) => m[1])));
    if (noticeTracks.length !== 1 || noticeTracks[0] !== accTrack) {
      const errShot = await captureScreenshot(ctx, printPage, 'acceptance', 'acc_notice_wrong_track');
      if (printPage !== page) await printPage.close().catch(() => {});
      const errMsg = `《办结通知书.pdf》追踪号冲突：期望 ${accTrack}，实际为 ${noticeTracks.join('、')}，已拦截错单归档。`;
      return {
        outcome: 'error',
        message: errMsg,
        updatedCase: {
          stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'acceptance', errMsg, {
            actionType: 'submit',
            attemptId: ctx.attemptId,
            evidenceSource: 'acceptance_notice_wrong_track',
          }),
        },
        fillLogs,
        screenshotPath: errShot,
      };
    }
  }

  if (printPage !== page) await printPage.close().catch(() => {});

  const accVerify = `已核验：采购验收提交通过，《办结通知书.pdf》本项目归属与正文质检通过（${exportNotice.validation.pageCount}页/${exportNotice.validation.textLength}字）`;
  const noticeAtt = await ctx.archive.saveBufferToArchive(ctx.caseData, 'completion_notice_pdf', exportNotice.buffer, {
    guardCaseVersion: true,
    replaceExistingOfKind: true,
    note: accVerify,
  });
  ctx.log('success', 'script', `采购验收完成并核验通过，归档：${noticeAtt.fileName}`, shot);

  return {
    outcome: 'completed',
    message: `采购验收已完成并通过质检，静默导出《${noticeAtt.fileName}》。`,
    updatedCase: {
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'acceptance', accVerify, {
        businessKey: ctx.caseData.procurementTrackingNo || ctx.caseData.shortName,
        actionType: 'submit',
        attemptId: ctx.attemptId,
        afterValue: '已验收并归档办结通知书',
        evidenceSource: 'acceptance_notice_pdf',
        archiveVersion: noticeAtt.archiveVersion,
      }),
    },
    fillLogs,
    screenshotPath: shot,
  };
}

/**
 * 环节五：财务报销（神州浩天《网上自助报账平台》，v1.3.0 查验/上传/正式提交回执全核验版）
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

  const readFinancePageState = async (p: Page): Promise<{ text: string; url: string; bizNos: string[] }> => {
    if (p.isClosed()) return { text: '', url: '', bizNos: [] };
    const texts: string[] = [];
    const nos = new Set<string>();
    for (const f of p.frames().filter((fr) => !fr.isDetached())) {
      const t = await f.evaluate(() => (document.body?.innerText || '').normalize('NFKC')).catch(() => '');
      if (t) {
        texts.push(t);
        for (const m of t.matchAll(/\b(YB\d{10,16})\b/g)) {
          nos.add(m[1]);
        }
      }
    }
    return { text: texts.join('\n'), url: p.url(), bizNos: Array.from(nos) };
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
  const initialFinState = await readFinancePageState(page);
  const bizNo = initialFinState.bizNos[0] || ctx.caseData.financeBizNo;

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
  const invoices = ctx.caseData.invoices;
  const invoiceBound = (text: string, no: string) => Boolean(no) && text.split('\n').some((line) =>
    line.match(/\d{8,}/g)?.includes(no) && /查验通过|验真成功|查验成功/.test(line) && /已绑定|绑定成功/.test(line));
  let invoiceUploadFailed = false;
  for (const inv of invoices) {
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

    const source = inv.attachmentId ? attachments.find((a) => a.id === inv.attachmentId && a.kind === 'invoice_original')
      : invoices.length === 1 ? invoiceAtt : undefined;
    if (source && !(await ctx.agent.uploadFiles(page, [source.localPath], '发票')).ok) invoiceUploadFailed = true;

    // 若页面存在可交互的「发票查验 / 查验并绑定」按钮则点击查验，并核实查验/绑定回执！
    const hasVerifyBtn = await page
      .evaluate(() => {
        const isVis = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
        };
        return Array.from(
          document.querySelectorAll<HTMLElement>('button, a, input[type="button"], input[type="submit"], [role="button"]')
        ).some((el) => {
          if (!isVis(el)) return false;
          const t = (el.innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, '');
          return /发票查验|查验并绑定|查验/.test(t);
        });
      })
      .catch(() => false);
    if (hasVerifyBtn && !invoiceBound((await readFinancePageState(page)).text, inv.invoiceNumber)) {
      const invNetObs = attachWriteResponseObserver(page);
      let invRes: { ok: boolean; reason?: string };
      try {
        invRes = await actAndVerifyOrRescue(ctx, page, ['发票查验', '查验并绑定', '查验', '绑定'], {
          system: 'finance',
          intentKey: 'finance.verify_invoice',
          intentLabel: '神州浩天发票查验与绑定',
          goalDescription: '点击当前神州浩天报账页的「发票查验 / 查验并绑定 / 查验」按钮完成电子发票核验绑定。',
          clickOptions: { interactiveOnly: true },
          isWriteAction: true,
          verify: async (p) => {
            if (p.isClosed()) return false;
            if (await detectPageValidationError(p)) return false;
            if (
              invNetObs.anyWriteRequested &&
              invNetObs.okWriteResponses.length === 0 &&
              invNetObs.failedWriteResponses.length === 0
            ) {
              await safeSleep(250);
            }
            if (invNetObs.failedWriteResponses.length > 0) return false;
            return invoiceBound((await readFinancePageState(p)).text, inv.invoiceNumber);
          },
        });
      } finally {
        invNetObs.dispose();
      }
      fillLogs.push({
        label: '发票查验与绑定',
        value: invRes.ok ? '已查验/绑定' : '未通过核验',
        status: invRes.ok ? 'filled' : 'failed',
        confidence: 'high',
        track: 'script',
        reason: invRes.reason,
      });
      if (!invRes.ok) {
        warnings.push(`电子发票查验/绑定未通过结果核验（${invRes.reason || '未检测到查验成功回执'}），请在网报页复核！`);
      }
      await safeSleep(300);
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
  let uploaded = step4Files.length === 0;
  if (step4Files.length > 0) {
    const rUp = await ctx.agent.uploadFiles(page, step4Files.map((a) => a.localPath), '附件');
    fillLogs.push({
      label: `Step4 佐证附件（${step4Files.length}份）`,
      value: step4Files.map((a) => a.fileName).join('、'),
      status: rUp.ok ? 'filled' : 'failed',
      confidence: 'high',
      track: 'script',
      reason: rUp.reason,
    });
    if (rUp.ok) {
      for (let attempt = 0; attempt < 6; attempt++) {
        const { text } = await readFinancePageState(page);
        uploaded = step4Files.every((file) => text.split('\n').some((line) =>
          /已上传|上传成功/.test(line) && line.includes(file.fileName.normalize('NFKC'))));
        if (uploaded) break;
        await safeSleep(250);
      }
    }
    if (!uploaded) {
      warnings.push(`Step 4 佐证附件上传失败（${rUp.reason || '未核实已上传附件清单'}），请核对附件清单！`);
    }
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
  const inv = invoices[0];
  const invoiceTotal = invoices.reduce((sum, row) => sum + row.totalAmount, 0);
  if (inv && itemsTotal > 0 && Math.abs(invoiceTotal - itemsTotal) > 0.01) {
    warnings.push(`电子发票金额（¥${invoiceTotal.toFixed(2)}）与采购明细总额（¥${itemsTotal.toFixed(2)}）存在差异，请仔细核对！`);
  }

  // 财务报销默认走 L3 高风险确认闸门（L3 确认只授权点击提交，绝不替代提交后的真实回执核验！）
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

  // 闸门三：财务最终提交 + 真实回执核验（P0-07：严禁凭 URL 片段 #hash 变化、零 POST 跳转或无写请求关窗判 done/verified=true！）
  const beforeSubmitFin = await readFinancePageState(page);
  if (invoiceUploadFailed || !uploaded || !invoices.length ||
      !invoices.every((row) => invoiceBound(beforeSubmitFin.text, row.invoiceNumber))) {
    const message = '无法确认逐票查验绑定或附件上传清单，已停止正式提交。';
    return {
      outcome: 'error', message, fillLogs,
      updatedCase: { stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'finance', message, {
        actionType: 'submit', attemptId: ctx.attemptId, evidenceSource: 'finance_prerequisites_unverified',
      }) },
    };
  }
  let receiptNo = '';
  const finNetObs = attachWriteResponseObserver(page);
  const finEvidenceSource = 'finance_submit_receipt';
  let submitFinRes: { ok: boolean; reason?: string };
  try {
    submitFinRes = await actAndVerifyOrRescue(ctx, page, ['正式提交', '提交审批', '提交报销', '提交'], {
      system: 'finance',
      intentKey: 'finance.submit',
      intentLabel: '神州浩天报账正式提交',
      goalDescription: '用户已完成 L3 财务核对确认，请点击神州浩天报账页面的「正式提交 / 提交审批 / 提交报销」按钮完成最终提交（如有二次确认弹窗请点确定）。',
      clickOptions: { interactiveOnly: true },
      isWriteAction: true,
      expectCloseOnSuccess: true,
      verify: async (p) => {
        if (finNetObs.failedWriteResponses.length || (!p.isClosed() && await detectPageValidationError(p))) return false;
        // 必须是本单正式提交的回执。保存草稿、HTTP 202、仅有编号或关窗均不能证明受理。
        const expected = ctx.caseData.financeBizNo || bizNo;
        const matchReceipt = (value: string) => {
          const numbers = value.match(/\bYB\d{10,16}\b/g) || [];
          if (numbers.length !== 1 || (expected && !numbers.includes(expected))) return false;
          if (!/正式提交成功|报销单已提交|报销申请已受理|已提交审批|待财务审核|已送审/.test(value)) return false;
          receiptNo = numbers[0];
          return true;
        };
        const responses = finNetObs.okWriteResponses.filter((r) => r.status !== 202 && !/draft|草稿/i.test(r.url));
        if (responses.some((r) => matchReceipt(r.bodySnippet))) return true;
        if (p.isClosed() || !responses.length) return false;
        const after = await readFinancePageState(p);
        return after.text.split('\n').some((line) => !beforeSubmitFin.text.includes(line) && matchReceipt(line));
      },
    });
  } finally {
    finNetObs.dispose();
  }

  if (!submitFinRes.ok) {
    const errMsg = await detectPageValidationError(page);
    const errShot = await captureScreenshot(ctx, page, 'finance', 'finance_submit_failed');
    const failMsg = `神州浩天财务报销未能通过正式提交回执核验${errMsg ? `（页面提示：${errMsg}）` : ''}（${submitFinRes.reason || '未检测到与本单编号匹配的正式提交回执'}），未标为已提交。`;
    return {
      outcome: 'error',
      message: failMsg,
      updatedCase: {
        financeBizNo: bizNo,
        stageVerification: invalidateVerificationPatch(ctx.caseData.stageVerification, 'finance', failMsg, {
          businessKey: bizNo || undefined,
          actionType: 'submit',
          attemptId: ctx.attemptId,
          evidenceSource: 'finance_submit_unverified',
        }),
      },
      fillLogs,
      screenshotPath: errShot,
      teachContext: {
        system: 'finance',
        intentKey: 'finance.submit',
        intentLabel: '神州浩天报账正式提交',
      },
    };
  }

  await safeSleep(400);
  const finalBizNo = receiptNo;
  const afterShot = await captureScreenshot(ctx, page, 'finance', 'finance_submitted');
  const finVerify = `已核验：神州浩天「${ctx.plan.financeEntry}」已正式提交（证据：${finEvidenceSource}${finalBizNo ? `，编号 ${finalBizNo}` : ''}），等待财务审核`;
  ctx.log('success', 'script', finVerify, afterShot);

  return {
    outcome: 'completed',
    message: `神州浩天「${ctx.plan.financeEntry}」已正式提交并核验回执（${finalBizNo || '待财务审核'}），等待财务部门审核！`,
    updatedCase: {
      financeBizNo: finalBizNo,
      stageVerification: buildVerificationPatch(ctx.caseData.stageVerification, 'finance', finVerify, {
        businessKey: finalBizNo || ctx.caseData.shortName,
        actionType: 'submit',
        attemptId: ctx.attemptId,
        afterValue: '已正式提交，待财务审核',
        evidenceSource: finEvidenceSource,
      }),
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}

