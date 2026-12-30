import fs from 'node:fs';
import path from 'node:path';
import {
  AssetBucket,
  CaseData,
  compileRuleFromUserConfirmation,
  createEmptyCase,
  detectSensitiveCredentialFile,
  EnhancedWorkflowPlan,
  evaluateWorkflowWithRules,
  GoodsSubType,
  inferBudgetTier,
  ItemKind,
  LearnedBusinessRule,
  normalizeOaFlow,
  OaApprovalFlowConfig,
  parseCsvText,
  parsePersonNameList,
  parseXlsxBuffer,
  PendingInteraction,
  ProcurementItem,
  RuleConfirmationInput,
  SCHOOL_VICE_PRESIDENTS,
  STAGE_LABELS,
  WorkflowStageId,
} from '../../packages/core';
import { IntakeParseInput, IntakeParseResult, PolishRequestResult, QwenClient } from '../llm/qwenClient';
import { ArchiveManager } from '../store/archiveManager';
import { LocalDb } from '../store/localDb';
import { PageAgent } from './pageAgent';
import {
  buildVerificationPatch,
  invalidateVerificationPatch,
  OaPollResult,
  PlaybookContext,
  PlaybookStageResult,
  pollOaApprovalAndExport,
  pollProcurementApprovalAndExport,
  ProcurementPollResult,
  reexportOaPdfReadOnly,
  reexportProcurementPdfReadOnly,
  runAcceptancePlaybook,
  runAssetPlaybook,
  runFinancePlaybook,
  runOaPlaybook,
  runProcurementPlaybook,
  verifyOaStatusReadOnly,
  verifyProcurementStatusReadOnly,
} from './playbooks';
import { SessionManager } from './sessionManager';

export interface OrchestratorEvent {
  type: 'case_updated' | 'log' | 'session_status' | 'notification';
  caseId?: string;
  message?: string;
}

function buildStageErrorInteraction(
  caseId: string,
  stage: WorkflowStageId,
  message: string,
  ssoLoginUrl: string,
  screenshotPath?: string,
  teachContext?: {
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    intentLabel: string;
  }
): PendingInteraction {
  const stageLabel = STAGE_LABELS[stage];
  const isLoginIssue = /登录|认证|密码|工号|账号|校验码|门户|图标|WebVPN/i.test(message);
  const isLlmIssue = /大模型|API\s*Key|401|通义千问/i.test(message);
  const isBrowserMissing = /Chrome|Edge|浏览器/i.test(message);

  let recommendedAction: 'open_settings_sso' | 'open_settings_llm' | 'open_browser' | 'retry' = 'open_browser';
  let solutions: string[];

  if (isLlmIssue) {
    recommendedAction = 'open_settings_llm';
    solutions = [
      '前往「一次配置 → 2. 智能理解大模型」，核对阿里云百炼 API Key（须为 sk- 开头且在华北2北京地域创建）',
      '点击「保存全部配置」后点「测试通义千问连接」确认返回成功',
      '回到本事项点击「重新尝试当前环节」继续自动办理',
    ];
  } else if (isBrowserMissing) {
    recommendedAction = 'open_settings_sso';
    solutions = [
      '确认电脑已安装 Google Chrome 或 Microsoft Edge 浏览器',
      '或前往「一次配置」检查浏览器路径配置后重试',
    ];
  } else if (isLoginIssue) {
    recommendedAction = 'open_settings_sso';
    solutions = [
      '先点击下方「前往一次配置」确认统一认证网址（https://sso.fvti.cn/login）、学号/工号与密码无误',
      '或直接点击「打开浏览器现场」，在弹出的 Chrome 窗口中输入图形校验码或使用「企业微信扫码」登录进入信息门户',
      '进入信息门户（或核对门户系统图标名称）后，点击「重新尝试当前环节」即可自动续跑',
    ];
  } else {
    recommendedAction = 'open_browser';
    solutions = [
      '点击下方「打开浏览器现场」查看目标校内系统当前停留在哪一步、是否有表单校验提示或弹窗',
      '也可点击「我来示范点一次（教会机器人）」，在网页亲手点一下正确按钮并沉淀进站点经验库，以后同场景自动照办',
      '处理完成后点击「重新尝试当前环节」即可继续推进',
    ];
  }

  return {
    id: `err_${stage}_${Date.now()}`,
    caseId,
    kind: 'stage_error',
    stage,
    title: `${stageLabel} 受阻，按以下指引可快速解决`,
    description: message,
    stageErrorInfo: {
      stageLabel,
      reason: message,
      solutions,
      recommendedAction,
      targetUrl: isLoginIssue ? ssoLoginUrl : undefined,
      screenshotPath,
      teachContext:
        teachContext ||
        (!isLoginIssue && !isLlmIssue && !isBrowserMissing
          ? {
              system: stage,
              intentKey: `${stage}.manual_rescue`,
              intentLabel: `${stageLabel} 受阻步骤示范`,
            }
          : undefined),
    },
    createdAt: new Date().toISOString(),
  };
}

/**
 * 全流程状态机协调器（WorkflowOrchestrator）：
 * 串联「工作簿/图片预解析 → AI需求润色与拆解 → 规则缺口/1万以上新规则自学习 → 明细类型与资产分类实时调整 →
 * 五环节自动执行与断点续跑 → 分级静默提交 → 受阻诊断指引 → 审批定时巡检」。
 */
export class WorkflowOrchestrator {
  private pollTimer: NodeJS.Timeout | null = null;
  private startupPollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  /** 共享事项互斥锁（advanceCase / pollAllWaitingApprovals / reexportStagePdf / verifyCaseStageReadOnly 共用） */
  private caseLocks = new Map<string, { op: string; attemptId: string; startedAt: string }>();
  /** 单浏览器上下文串行队列，防止两事项并发执行互相切窗干扰 */
  private browserQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: LocalDb,
    private readonly archive: ArchiveManager,
    private readonly qwen: QwenClient,
    private readonly session: SessionManager,
    private readonly agent: PageAgent,
    private readonly onEvent?: (evt: OrchestratorEvent) => void
  ) {}

  private newAttemptId(prefix: string): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  }

  private acquireCaseLock(caseId: string, op: string, attemptId: string): boolean {
    if (this.caseLocks.has(caseId)) return false;
    this.caseLocks.set(caseId, { op, attemptId, startedAt: new Date().toISOString() });
    return true;
  }

  private releaseCaseLock(caseId: string, attemptId: string): void {
    const cur = this.caseLocks.get(caseId);
    if (cur && cur.attemptId === attemptId) {
      this.caseLocks.delete(caseId);
    }
  }

  private async withBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.browserQueue;
    this.browserQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private emit(evt: OrchestratorEvent): void {
    this.onEvent?.(evt);
  }

  private clearPendingSubmitField(
    existing: CaseData['pendingSubmit'] | undefined,
    stage: WorkflowStageId
  ): CaseData['pendingSubmit'] | undefined {
    if (!existing || !existing[stage]) return existing;
    const next = { ...existing };
    delete next[stage];
    return next;
  }

  /**
   * 后台巡检、手动推进、只读核验、重抓 PDF 共用的 OA 状态更新器（彻底消除多分支口径不一致、旧会签人残留与已结束/归档混同！）
   */
  private buildOaPollCasePatch(
    latest: CaseData,
    res: OaPollResult,
    actionType: 'poll' | 'readonly_verify' | 'reexport',
    attemptId: string
  ): Partial<CaseData> {
    const nowIso = new Date().toISOString();
    const bizKey = res.summaryId || res.affairId || latest.oaSummaryId || latest.oaAffairId || latest.shortName;
    const patch: Partial<CaseData> = {
      lastPollAt: nowIso,
      lastPollSummary: res.message,
    };

    if (res.foundInSent || res.routedNextNode || res.approved) {
      patch.oaSentConfirmed = true;
      if (latest.pendingSubmit?.oa) {
        patch.pendingSubmit = this.clearPendingSubmitField(latest.pendingSubmit, 'oa');
      }
    }
    if (res.addSignDone) patch.oaAddSignDone = true;
    if (res.affairId) patch.oaAffairId = res.affairId;
    if (res.summaryId) patch.oaSummaryId = res.summaryId;
    if (res.oaApprovalState) patch.oaApprovalState = res.oaApprovalState;
    if (res.oaArchiveState) patch.oaArchiveState = res.oaArchiveState;
    if (res.stageNote !== undefined) patch.oaFlowStageNote = res.stageNote;

    if (res.lookupFailed) {
      patch.oaCurrentApprover = '';
      patch.oaApprovalState = 'unknown';
      patch.stageVerification = invalidateVerificationPatch(latest.stageVerification, 'oa', res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.oaCurrentApprover || undefined,
        afterValue: '查单失败(状态不明)',
        evidenceSource: 'oa_lookup_failed',
      });
      return patch;
    }

    if (res.approved) {
      patch.oaApprovalState = 'finished';
      patch.oaArchiveState = 'archived';
      patch.oaArchiveError = undefined;
      patch.oaCurrentApprover = '已结束';
      patch.stageVerification = buildVerificationPatch(latest.stageVerification, 'oa', res.verifiedSummary || res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.oaCurrentApprover || undefined,
        afterValue: '已结束且归档通过',
        evidenceSource: 'oa_sent_list_and_pdf',
        archiveVersion: res.attachment?.archiveVersion,
      });
    } else if (res.pdfExportFailed) {
      patch.oaApprovalState = 'finished';
      patch.oaArchiveState = 'failed';
      patch.oaArchiveError = res.message;
      patch.oaCurrentApprover = '已结束';
      patch.oaFlowStageNote = res.stageNote || '已结束，归档失败（点击「重抓 PDF」仅重新导出，不重复发起）';
      patch.stageVerification = invalidateVerificationPatch(latest.stageVerification, 'oa', res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.oaCurrentApprover || undefined,
        afterValue: '已结束但归档失败',
        evidenceSource: 'oa_pdf_export_gate',
      });
    } else if (res.rejected || res.withdrawn) {
      patch.oaApprovalState = res.rejected ? 'rejected' : 'withdrawn';
      if (latest.pendingSubmit?.oa) {
        patch.pendingSubmit = this.clearPendingSubmitField(latest.pendingSubmit, 'oa');
      }
      if (res.currentApprover !== undefined) patch.oaCurrentApprover = res.currentApprover;
      patch.stageVerification = invalidateVerificationPatch(latest.stageVerification, 'oa', res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.oaCurrentApprover || undefined,
        afterValue: res.rejected ? '已驳回' : '已撤回',
        evidenceSource: 'oa_sent_list',
      });
    } else if (res.clearCurrentApprover) {
      // 关键修复（O1）：回流提交后若已发列表暂未查到新行，强制清空旧会签人并作废过期已核验标记！
      patch.oaCurrentApprover = '';
      patch.oaApprovalState = res.oaApprovalState || 'pending_sync';
      patch.oaFlowStageNote = res.stageNote || '已推进，待同步新节点';
      patch.stageVerification = invalidateVerificationPatch(
        latest.stageVerification,
        'oa',
        res.stageNote || '已推进，待同步新待办人',
        {
          businessKey: bizKey,
          actionType,
          attemptId,
          beforeValue: latest.oaCurrentApprover || undefined,
          afterValue: '已推进，待同步',
          evidenceSource: 'oa_returned_todo_routed',
        }
      );
    } else {
      if (res.currentApprover !== undefined) patch.oaCurrentApprover = res.currentApprover;
      if (res.verifiedSummary) {
        patch.stageVerification = buildVerificationPatch(latest.stageVerification, 'oa', res.verifiedSummary, {
          businessKey: bizKey,
          actionType,
          attemptId,
          beforeValue: latest.oaCurrentApprover || undefined,
          afterValue: res.currentApprover || res.oaApprovalState,
          evidenceSource: 'oa_sent_list',
        });
      }
    }

    return patch;
  }

  /**
   * 后台巡检、手动推进、只读核验、重抓 PDF 共用的采购状态更新器（区分查单失败/草稿/准备中/驳回/撤回/审核中/通过/归档失败！）
   */
  private buildProcurementPollCasePatch(
    latest: CaseData,
    res: ProcurementPollResult,
    actionType: 'poll' | 'readonly_verify' | 'reexport',
    attemptId: string
  ): Partial<CaseData> {
    const nowIso = new Date().toISOString();
    const bizKey = res.trackingNo || latest.procurementTrackingNo || latest.shortName;
    const patch: Partial<CaseData> = {
      lastPollAt: nowIso,
      lastPollSummary: res.message,
    };

    if (res.trackingNo) patch.procurementTrackingNo = res.trackingNo;
    if (res.procurementStatus) patch.procurementStatus = res.procurementStatus;
    if (res.procurementArchiveState) patch.procurementArchiveState = res.procurementArchiveState;
    if (res.confirmedEmpty && latest.stageStatus.procurement === 'awaiting_approval') {
      patch.stageStatus = { ...latest.stageStatus, procurement: 'pending' };
    }

    if (res.lookupFailed) {
      patch.procurementStatus = 'unknown';
      patch.stageVerification = invalidateVerificationPatch(latest.stageVerification, 'procurement', res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.procurementStatus,
        afterValue: '查单失败(状态不明)',
        evidenceSource: 'procurement_lookup_failed',
      });
      return patch;
    }

    if (
      latest.pendingSubmit?.procurement &&
      (res.approved ||
        res.procurementStatus === 'in_review' ||
        res.procurementStatus === 'approved' ||
        res.rejected ||
        res.withdrawn)
    ) {
      patch.pendingSubmit = this.clearPendingSubmitField(latest.pendingSubmit, 'procurement');
    }

    if (res.approved) {
      patch.procurementStatus = 'approved';
      patch.procurementArchiveState = 'archived';
      patch.procurementArchiveError = undefined;
      patch.stageVerification = buildVerificationPatch(latest.stageVerification, 'procurement', res.verifiedSummary || res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.procurementStatus,
        afterValue: '已审批通过并归档',
        evidenceSource: 'procurement_list_and_pdf',
        archiveVersion: res.attachment?.archiveVersion,
      });
    } else if (res.pdfExportFailed) {
      patch.procurementStatus = 'approved';
      patch.procurementArchiveState = 'failed';
      patch.procurementArchiveError = res.message;
      patch.stageVerification = invalidateVerificationPatch(latest.stageVerification, 'procurement', res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.procurementStatus,
        afterValue: '已通过但归档失败',
        evidenceSource: 'procurement_pdf_export_gate',
      });
    } else if (
      res.confirmedEmpty ||
      res.rejected ||
      res.withdrawn ||
      res.procurementStatus === 'draft' ||
      res.procurementStatus === 'preparing'
    ) {
      patch.stageVerification = invalidateVerificationPatch(latest.stageVerification, 'procurement', res.message, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.procurementStatus,
        afterValue: res.procurementStatus || (res.rejected ? 'rejected' : 'withdrawn'),
        evidenceSource: 'procurement_list',
      });
    } else if (res.verifiedSummary) {
      patch.stageVerification = buildVerificationPatch(latest.stageVerification, 'procurement', res.verifiedSummary, {
        businessKey: bizKey,
        actionType,
        attemptId,
        beforeValue: latest.procurementStatus,
        afterValue: res.procurementStatus || 'in_review',
        evidenceSource: 'procurement_list',
      });
    }

    return patch;
  }

  startApprovalPolling(runInitialSoon = false): void {
    this.stopApprovalPolling();
    const settings = this.db.getSettings();
    if (settings.autoPollEnabled === false) return;

    const triggerPollIfWaiting = () => {
      if (this.isPolling) return;
      const hasWaiting = this.db
        .listCases()
        .some((c) => c.stageStatus.oa === 'awaiting_approval' || c.stageStatus.procurement === 'awaiting_approval');
      if (!hasWaiting) return;
      void this.pollAllWaitingApprovals();
    };

    const ms = Math.max(0.5, settings.pollApprovalMinutes || 1) * 60 * 1000;
    this.pollTimer = setInterval(triggerPollIfWaiting, ms);
    this.pollTimer.unref?.();

    // 软件关闭后用户手动重开时，延迟数秒自动发起一次断点中继巡检（无需傻等下一轮定时器）
    if (runInitialSoon) {
      this.startupPollTimer = setTimeout(() => {
        this.startupPollTimer = null;
        triggerPollIfWaiting();
      }, 6000);
      this.startupPollTimer.unref?.();
    }
  }

  stopApprovalPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.startupPollTimer) {
      clearTimeout(this.startupPollTimer);
      this.startupPollTimer = null;
    }
  }

  getCasePlan(caseData: CaseData): EnhancedWorkflowPlan {
    return evaluateWorkflowWithRules(caseData, this.db.listLearnedRules());
  }

  /**
   * 从上传的附件中预先提取工作簿采购明细（确保多物品 100% 分项保留，不被大模型合并或丢失）
   */
  private async extractSpreadsheetItemsFromPaths(filePaths: string[]): Promise<{
    items: ProcurementItem[];
    summaryText: string;
  }> {
    const collected: ProcurementItem[] = [];
    const summaries: string[] = [];

    for (const fp of filePaths) {
      if (!fp || !fs.existsSync(fp)) continue;
      const ext = path.extname(fp).toLowerCase();
      if (ext !== '.xlsx' && ext !== '.csv') continue;
      try {
        const raw = fs.readFileSync(fp);
        const res =
          ext === '.xlsx'
            ? await parseXlsxBuffer(Uint8Array.from(raw).buffer)
            : parseCsvText(raw.toString('utf8'));
        if (res.isProcurementList && res.items.length > 0) {
          collected.push(...res.items);
          summaries.push(res.summaryText);
        }
      } catch {
        // ignore unreadable workbook and fall back to LLM / text parsing
      }
    }

    return { items: collected, summaryText: summaries.join('\n') };
  }

  /**
   * 入口辅助：使用大模型提炼润色项目名称、OA 请示标题与正文
   */
  async polishIntakeDraft(input: {
    userRequest: string;
    itemsRawText?: string;
    fundingChannelText?: string;
    attachmentPaths?: string[];
  }): Promise<PolishRequestResult> {
    const sheet = await this.extractSpreadsheetItemsFromPaths(input.attachmentPaths || []);
    const combinedSummary = [sheet.summaryText, input.itemsRawText?.trim()].filter(Boolean).join('\n');
    return this.qwen.polishRequestAndDraft({
      userRequest: input.userRequest,
      itemsSummary: combinedSummary || undefined,
      fundingChannelText: input.fundingChannelText,
      memoryProfile: this.db.getMemoryProfile(),
    });
  }

  /**
   * 入口：新人一句话 + 采购明细/工作簿/图片 + 资金渠道 → 生成结构化事项与路线图，
   * 自动分项读取工作簿物品、按事项名称规范改名归档附件，若命中 >=1万 等未覆盖规则缺口自动弹出《新业务规则确认卡》。
   */
  async createCaseFromIntake(
    input: Omit<IntakeParseInput, 'memoryProfile' | 'learnedRules' | 'preParsedItems' | 'preParsedSummary'> & {
      fundingCardId?: string;
      attachmentPaths?: string[];
      polishedProjectName?: string;
      polishedShortName?: string;
      polishedOaTitle?: string;
      polishedOaBody?: string;
      polishedApplyReason?: string;
      oaFlow?: import('../../packages/core').OaApprovalFlowConfig;
    }
  ): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan; intake: IntakeParseResult }> {
    const memory = this.db.getMemoryProfile();
    const learnedRules = this.db.listLearnedRules();

    // 0. 强制安全体检：在建档前先逐一扫描全部待上传附件/图片，严禁导入包含 API Key / 私钥的敏感文件！
    const allPreFiles = [...(input.attachmentPaths || []), ...(input.imagePaths || [])];
    for (const fp of allPreFiles) {
      if (!fp || !fs.existsSync(fp)) continue;
      const rawBuf = fs.readFileSync(fp);
      const sec = detectSensitiveCredentialFile(path.basename(fp), rawBuf);
      if (sec.blocked) {
        throw new Error(sec.reason || `安全拦截：禁止导入含敏感密钥的文件「${path.basename(fp)}」`);
      }
    }

    // 1. 先解析上传的 .xlsx / .csv 工作簿，拿到精确的逐行物品列表
    const preParsed = await this.extractSpreadsheetItemsFromPaths(input.attachmentPaths || []);

    const baseOaFlow = normalizeOaFlow(memory.defaultOaFlow);
    const mergedOaFlow = input.oaFlow ? normalizeOaFlow(input.oaFlow) : baseOaFlow;

    const intake = await this.qwen.parseIntakeRequest({
      ...input,
      oaFlow: mergedOaFlow,
      preParsedItems: preParsed.items.length > 0 ? preParsed.items : undefined,
      preParsedSummary: preParsed.summaryText || undefined,
      memoryProfile: memory,
      learnedRules,
    });

    const projectName = input.polishedProjectName?.trim() || intake.projectName;
    const shortName =
      input.polishedShortName?.trim() ||
      (input.polishedProjectName?.trim() ? input.polishedProjectName.trim().slice(0, 14) : '') ||
      intake.shortName ||
      projectName.slice(0, 14);
    const oaTitle = input.polishedOaTitle?.trim() || intake.oaTitle;
    const oaBody = input.polishedOaBody?.trim() || intake.oaBody;
    const applyReason = input.polishedApplyReason?.trim() || intake.applyReason;

    // 沉淀按岗位分类的历史常用人员、经费名称和供应商（供后续各表单一键点击蓝色历史标签选填）
    this.db.recordOaFlowHistory(mergedOaFlow, {
      fundingSource: intake.fundingSource || input.fundingChannelText,
      supplierName: intake.supplierName || input.supplierText,
    });

    // 检查是否已在发起页预填了 OA 领导，过滤冗余单人审批人提问；对确实保留的领导/会签/校领导问题强制支持并列多选！
    const hasConfiguredOaApprovers = Boolean(
      mergedOaFlow.deputyLeaderName ||
        mergedOaFlow.deptHeadName ||
        (mergedOaFlow.countersignNames?.length || 0) > 0 ||
        (mergedOaFlow.vicePresidentNames?.length || 0) > 0
    );
    const normalizedQuestions = (intake.missingQuestions || [])
      .filter((q) => {
        const isOaApproverQ = /OA审批人|审批人姓名|主签人|reviewerName/i.test(`${q.fieldKey} ${q.label} ${q.question}`);
        if (isOaApproverQ && hasConfiguredOaApprovers) return false;
        return true;
      })
      .map((q) => {
        const isLeaderQ = /审批|领导|会签|审核|reviewer|approver|leader/i.test(`${q.fieldKey} ${q.label} ${q.question}`);
        if (!isLeaderQ) return q;
        const memHist = this.db.getMemoryProfile().oaHistory;
        const mergedOpts = Array.from(
          new Set([
            ...(q.options || []),
            ...(memHist?.countersigners || []),
            ...SCHOOL_VICE_PRESIDENTS,
            ...(memHist?.deputyLeaders || []),
            ...(memHist?.deptHeads || []),
          ])
        ).filter(Boolean);
        return {
          ...q,
          allowMultiple: true,
          options: mergedOpts,
        };
      });

    const total = intake.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
    const created = createEmptyCase({
      rawUserRequest: input.userRequest,
      projectName,
      shortName,
      isOwnDeptFunding: intake.isOwnDeptFunding,
      fundingSource: intake.fundingSource,
      fundingCardId: input.fundingCardId,
      applyReason,
      projectUsage: intake.projectUsage,
      applicantName: memory.applicantName,
      applicantPhone: memory.applicantPhone,
      applicantDept: memory.applicantDept,
      oaTitle,
      oaBody,
      oaFlow: mergedOaFlow,
      supplierName: intake.supplierName,
      supplierContact: intake.supplierContact,
      supplierPhone: intake.supplierPhone,
      reviewerName: mergedOaFlow.deputyLeaderNames?.[0] || memory.reviewers[0] || '',
      items: intake.items,
      budgetTier: inferBudgetTier(total),
    });

    const plan = evaluateWorkflowWithRules(created, learnedRules);
    this.syncStageSkeleton(created, plan);

    if (plan.ruleGaps.length > 0) {
      const gap = plan.ruleGaps[0];
      if (intake.aiRuleAdvice) {
        gap.description = `${gap.description}\n\n通义千问建议：${intake.aiRuleAdvice}`;
      }
      created.pendingInteraction = {
        id: `rule_gap_${Date.now()}`,
        caseId: created.id,
        kind: 'rule_proposal',
        stage: 'intake',
        title: gap.title,
        description: gap.description,
        ruleGap: gap,
        questions: gap.questions,
        createdAt: new Date().toISOString(),
      };
    } else if (normalizedQuestions.some((q) => q.required)) {
      created.pendingInteraction = {
        id: `intake_q_${Date.now()}`,
        caseId: created.id,
        kind: 'missing_field',
        stage: 'intake',
        title: '有几项关键信息确认后即可全自动办理',
        description: intake.aiSummary,
        questions: normalizedQuestions,
        createdAt: new Date().toISOString(),
      };
    }

    const saved = this.db.upsertCase(created);
    this.archive.ensureCaseArchiveDir(saved);

    // 2. 自动识别并按事项名称规范改名归档全部前置文件（工作簿、报价截图、发票、纪要等）
    for (const filePath of allPreFiles) {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const imp = await this.archive.importExternalFile(saved, filePath);
      this.db.appendLog({
        caseId: saved.id,
        stage: 'intake',
        level: 'info',
        track: 'rule',
        message: `附件已自动识别为「${imp.detectedCategoryLabel}」，并按事项名规范归档为：${imp.attachment.fileName}`,
      });
    }

    this.db.appendLog({
      caseId: saved.id,
      stage: 'intake',
      level: 'success',
      track: intake.usedLlm ? 'ai' : 'rule',
      message: `${intake.aiSummary}${preParsed.items.length > 0 ? `（工作簿精确拆解 ${preParsed.items.length} 项）` : ''}；自动判定路线：${plan.branchLabel}`,
    });

    const finalCase = this.db.getCase(saved.id) || saved;
    this.emit({ type: 'case_updated', caseId: finalCase.id });
    return { caseData: finalCase, plan, intake };
  }

  /**
   * 支持从「我的事项」返回上一层修改已有事项的基本信息、请示标题/正文、经费归属、OA 多人审批配置及追加附件
   */
  async updateCaseBasics(
    caseId: string,
    patch: {
      userRequest?: string;
      projectName?: string;
      shortName?: string;
      oaTitle?: string;
      oaBody?: string;
      applyReason?: string;
      fundingChannelText?: string;
      isOwnDeptFunding?: boolean;
      fundingCardId?: string;
      supplierText?: string;
      oaFlow?: OaApprovalFlowConfig;
      newAttachmentPaths?: string[];
      newImagePaths?: string[];
    }
  ): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan }> {
    const existing = this.db.getCase(caseId);
    if (!existing) throw new Error(`未找到事项：${caseId}`);

    const newFiles = [...(patch.newAttachmentPaths || []), ...(patch.newImagePaths || [])];
    for (const fp of newFiles) {
      if (!fp || !fs.existsSync(fp)) continue;
      const sec = detectSensitiveCredentialFile(path.basename(fp), fs.readFileSync(fp));
      if (sec.blocked) {
        throw new Error(sec.reason || `安全拦截：禁止导入敏感密钥文件「${path.basename(fp)}」`);
      }
    }

    const saved = this.db.patchCase(caseId, (current) => {
      const nextPatch: Partial<CaseData> = {};
      if (patch.userRequest !== undefined) nextPatch.rawUserRequest = patch.userRequest;
      if (patch.projectName !== undefined && patch.projectName.trim()) {
        nextPatch.projectName = patch.projectName.trim();
      }
      if (patch.shortName !== undefined && patch.shortName.trim()) {
        nextPatch.shortName = patch.shortName.trim();
      } else if (patch.projectName?.trim() && !current.shortName) {
        nextPatch.shortName = patch.projectName.trim().slice(0, 14);
      }
      if (patch.oaTitle !== undefined) nextPatch.oaTitle = patch.oaTitle;
      if (patch.oaBody !== undefined) nextPatch.oaBody = patch.oaBody;
      if (patch.applyReason !== undefined) nextPatch.applyReason = patch.applyReason;
      if (patch.fundingChannelText !== undefined) nextPatch.fundingSource = patch.fundingChannelText;
      if (patch.isOwnDeptFunding !== undefined) nextPatch.isOwnDeptFunding = patch.isOwnDeptFunding;
      if (patch.fundingCardId !== undefined) nextPatch.fundingCardId = patch.fundingCardId || undefined;
      if (patch.supplierText !== undefined) nextPatch.supplierName = patch.supplierText;
      if (patch.oaFlow) {
        const normalized = normalizeOaFlow(patch.oaFlow);
        nextPatch.oaFlow = normalized;
        nextPatch.reviewerName = normalized.deputyLeaderNames?.[0] || current.reviewerName;
        this.db.recordOaFlowHistory(normalized, {
          fundingSource: nextPatch.fundingSource ?? current.fundingSource,
          supplierName: nextPatch.supplierName ?? current.supplierName,
        });
      } else if (patch.fundingChannelText || patch.supplierText) {
        this.db.recordOaFlowHistory(undefined, {
          fundingSource: nextPatch.fundingSource ?? current.fundingSource,
          supplierName: nextPatch.supplierName ?? current.supplierName,
        });
      }

      const merged: CaseData = { ...current, ...nextPatch };
      const total = merged.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
      merged.budgetTier = inferBudgetTier(total);
      const plan = this.getCasePlan(merged);
      this.syncStageSkeleton(merged, plan);
      return {
        ...nextPatch,
        budgetTier: merged.budgetTier,
        stageStatus: merged.stageStatus,
      };
    });

    for (const fp of newFiles) {
      if (!fp || !fs.existsSync(fp)) continue;
      const latestForImport = this.db.getCase(caseId) || saved;
      const imp = await this.archive.importExternalFile(latestForImport, fp);
      if (imp.parsedItems && imp.parsedItems.length > 0) {
        this.db.patchCase(caseId, () => {
          const newTotal = imp.parsedItems!.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
          return {
            items: imp.parsedItems,
            budgetTier: inferBudgetTier(newTotal),
          };
        });
      }
      this.db.appendLog({
        caseId,
        stage: 'intake',
        level: 'info',
        track: 'user',
        message: `编辑事项时追加附件「${imp.attachment.fileName}」（${imp.detectedCategoryLabel}）`,
      });
    }

    let finalPlan!: EnhancedWorkflowPlan;
    const persisted = this.db.patchCase(caseId, (latest) => {
      finalPlan = this.getCasePlan(latest);
      const nextStatus = { ...latest.stageStatus };
      const copy: CaseData = { ...latest, stageStatus: nextStatus };
      this.syncStageSkeleton(copy, finalPlan);
      return { stageStatus: copy.stageStatus };
    });

    this.db.appendLog({
      caseId,
      stage: 'intake',
      level: 'info',
      track: 'user',
      message: `已保存对事项「${persisted.projectName}」的信息与审批人修改`,
    });
    this.emit({ type: 'case_updated', caseId });
    return { caseData: persisted, plan: finalPlan };
  }

  markStageAwaitingApproval(caseId: string, stage: WorkflowStageId): CaseData {
    const saved = this.db.patchCase(caseId, (current) => ({
      stageStatus: { ...current.stageStatus, [stage]: 'awaiting_approval' },
      ...(stage === 'oa' ? { oaSentConfirmed: true, oaApprovalState: 'in_progress' as const } : {}),
      ...(stage === 'procurement' ? { procurementStatus: 'in_review' as const } : {}),
      pendingInteraction: null,
    }));
    this.db.appendLog({
      caseId,
      stage,
      level: 'success',
      track: 'user',
      message: `经办人确认已在浏览器完成选人并发送，${STAGE_LABELS[stage]} 进入审批巡检`,
    });
    this.emit({ type: 'case_updated', caseId });
    return saved;
  }

  /**
   * 允许经办人在事项看板中实时修改任意明细的「项目类型（设备/家具/图书/软件/常规货物/服务）」
   * 或手动覆写「资产分类（固定资产/低值耐用品/易耗品/不入资产/按金额自动）」，并立即重算办理路线！
   */
  updateCaseItem(
    caseId: string,
    itemId: string,
    patch: {
      itemKind?: ItemKind;
      goodsSubType?: GoodsSubType;
      assetBucketOverride?: AssetBucket | 'auto';
      unitPrice?: number;
      quantity?: number;
      unit?: string;
    }
  ): { caseData: CaseData; plan: EnhancedWorkflowPlan } {
    let computedPlan!: EnhancedWorkflowPlan;
    const saved = this.db.patchCase(caseId, (current) => {
      const nextItems = current.items.map((it) => {
        if (it.id !== itemId) return it;
        const next: ProcurementItem = { ...it };
        if (patch.itemKind !== undefined) next.itemKind = patch.itemKind;
        if (patch.goodsSubType !== undefined) next.goodsSubType = patch.goodsSubType;
        if (patch.unitPrice !== undefined && Number.isFinite(patch.unitPrice)) next.unitPrice = patch.unitPrice;
        if (patch.quantity !== undefined && Number.isFinite(patch.quantity)) next.quantity = patch.quantity;
        if (patch.unit !== undefined) next.unit = patch.unit;
        if (patch.assetBucketOverride === 'auto') {
          delete next.assetBucketOverride;
        } else if (patch.assetBucketOverride !== undefined) {
          next.assetBucketOverride = patch.assetBucketOverride;
        }
        return next;
      });
      const total = nextItems.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
      const nextTier = inferBudgetTier(total);
      const nextStatus = { ...current.stageStatus };
      const preview: CaseData = { ...current, items: nextItems, budgetTier: nextTier, stageStatus: nextStatus };
      computedPlan = this.getCasePlan(preview);
      this.syncStageSkeleton(preview, computedPlan);
      return {
        items: nextItems,
        budgetTier: nextTier,
        stageStatus: preview.stageStatus,
      };
    });

    this.db.appendLog({
      caseId,
      stage: 'intake',
      level: 'info',
      track: 'user',
      message: `已调整采购明细分类，重新判定全流程路线：${computedPlan.branchLabel}（财务入口：${computedPlan.financeEntry}）`,
    });
    this.emit({ type: 'case_updated', caseId });
    return { caseData: saved, plan: computedPlan };
  }

  private syncStageSkeleton(caseData: CaseData, plan: EnhancedWorkflowPlan): void {
    const allStages: WorkflowStageId[] = ['oa', 'procurement', 'asset', 'acceptance', 'finance'];
    for (const s of allStages) {
      if (plan.skippedStages.includes(s)) {
        caseData.stageStatus[s] = 'skipped';
      } else if (caseData.stageStatus[s] === 'skipped') {
        caseData.stageStatus[s] = 'pending';
      }
    }
  }

  resolveRuleProposal(
    caseId: string,
    confirmation: RuleConfirmationInput
  ): { caseData: CaseData; plan: EnhancedWorkflowPlan; savedRule?: LearnedBusinessRule } {
    if (!this.db.getCase(caseId)) throw new Error(`未找到事项：${caseId}`);

    let savedRule: LearnedBusinessRule | undefined;
    const compiled = compileRuleFromUserConfirmation({ ...confirmation, caseId });
    if (confirmation.saveToRuleBook) {
      savedRule = this.db.upsertLearnedRule(compiled);
      this.db.appendLog({
        caseId,
        stage: 'intake',
        level: 'success',
        track: 'user',
        message: `已将新确认的业务规则「${savedRule.name}」永久记入校内规则库，今后同类项目将自动照办`,
      });
    } else {
      this.db.appendLog({
        caseId,
        stage: 'intake',
        level: 'info',
        track: 'user',
        message: `已按本次临时确认的「${compiled.name}」更新当前事项流程（未写入全局规则库）`,
      });
    }

    const effectiveRules = confirmation.saveToRuleBook
      ? this.db.listLearnedRules()
      : [...this.db.listLearnedRules(), compiled];

    let plan!: EnhancedWorkflowPlan;
    const updated = this.db.patchCase(caseId, (current) => {
      const nextStatus = { ...current.stageStatus };
      const preview: CaseData = { ...current, stageStatus: nextStatus };
      plan = evaluateWorkflowWithRules(preview, effectiveRules);
      this.syncStageSkeleton(preview, plan);
      return {
        pendingInteraction: null,
        stageStatus: preview.stageStatus,
      };
    });
    this.emit({ type: 'case_updated', caseId });
    return { caseData: updated, plan, savedRule };
  }

  resolveMissingFields(caseId: string, answers: Record<string, string>): CaseData {
    if (!this.db.getCase(caseId)) throw new Error(`未找到事项：${caseId}`);

    const knownKeys = new Set([
      'projectName',
      'shortName',
      'fundingSource',
      'applyReason',
      'projectUsage',
      'applicantName',
      'applicantPhone',
      'applicantDept',
      'supplierName',
      'supplierContact',
      'supplierPhone',
      'supplierAddress',
      'reviewerName',
      'deliveryDate',
      'acceptanceDate',
      'acceptanceSummary',
    ]);

    const saved = this.db.patchCase(caseId, (current) => {
      const nextPatch: Partial<CaseData> = {
        extraFields: { ...current.extraFields },
        pendingInteraction: null,
      };
      let nextOaFlow = current.oaFlow;

      for (const [k, rawV] of Object.entries(answers)) {
        const v = (rawV || '').trim();
        if (!v) continue;
        if (knownKeys.has(k)) {
          (nextPatch as unknown as Record<string, unknown>)[k] = v;
        } else {
          nextPatch.extraFields![k] = v;
        }
        // 若回答的是并列审批人/分管校领导/会签岗领导，自动拆解并同步进 oaFlow
        if (/reviewer|approver|leader|审批|会签|领导/i.test(k)) {
          const names = parsePersonNameList(v);
          if (names.length > 0) {
            const flow = normalizeOaFlow(nextOaFlow);
            const vps = names.filter((n) => SCHOOL_VICE_PRESIDENTS.includes(n));
            const others = names.filter((n) => !SCHOOL_VICE_PRESIDENTS.includes(n));
            if (vps.length > 0) {
              flow.vicePresidentNames = Array.from(new Set([...(flow.vicePresidentNames || []), ...vps]));
            }
            if (others.length > 0) {
              flow.countersignNames = Array.from(new Set([...(flow.countersignNames || []), ...others]));
              flow.skipCountersign = false;
            }
            nextOaFlow = normalizeOaFlow(flow);
            nextPatch.oaFlow = nextOaFlow;
            this.db.recordOaFlowHistory(nextOaFlow);
          }
        }
      }

      return nextPatch;
    });

    this.db.enrichMemoryFromCollected({
      applicantName: answers.applicantName,
      applicantPhone: answers.applicantPhone,
      applicantDept: answers.applicantDept,
      reviewerName: answers.reviewerName,
      supplier: answers.supplierName
        ? {
            name: answers.supplierName,
            contact: answers.supplierContact,
            phone: answers.supplierPhone,
          }
        : undefined,
    });

    this.db.appendLog({
      caseId,
      stage: saved.checkpoint?.stage || 'intake',
      level: 'info',
      track: 'user',
      message: `已补充确认 ${Object.keys(answers).length} 项信息`,
    });
    this.emit({ type: 'case_updated', caseId });
    return saved;
  }

  async advanceCase(
    caseId: string,
    options?: {
      forceSubmitCurrentStage?: boolean;
      targetStage?: WorkflowStageId;
      /** 仅在用户执行只读核验并明确确认来源系统未发单后，才允许重新发起补发 */
      confirmRecreateAfterVerify?: boolean;
      oaSubmitEdits?: {
        oaTitle?: string;
        oaBody?: string;
        oaFlow?: import('../../packages/core').OaApprovalFlowConfig;
      };
    }
  ): Promise<{
    caseData: CaseData;
    result: PlaybookStageResult;
  }> {
    const attemptId = this.newAttemptId('adv');
    if (!this.acquireCaseLock(caseId, 'advance', attemptId)) {
      throw new Error('该事项正在自动执行或巡检中，请稍候再试');
    }

    try {
      let current = this.db.getCase(caseId);
      if (!current) throw new Error(`未找到事项：${caseId}`);

      // 若用户在 OA 核对卡上微调了标题、正文全文或各级审批人员，先原子落盘再执行填报与发送
      if (options?.oaSubmitEdits) {
        current = this.db.patchCase(caseId, () => {
          const p: Partial<CaseData> = {};
          if (options.oaSubmitEdits!.oaTitle !== undefined) p.oaTitle = options.oaSubmitEdits!.oaTitle;
          if (options.oaSubmitEdits!.oaBody !== undefined) p.oaBody = options.oaSubmitEdits!.oaBody;
          if (options.oaSubmitEdits!.oaFlow) {
            const normalized = normalizeOaFlow(options.oaSubmitEdits!.oaFlow);
            p.oaFlow = normalized;
            this.db.recordOaFlowHistory(normalized);
          }
          return p;
        });
      }

      const plan = this.getCasePlan(current);
      if (current.pendingInteraction?.kind === 'rule_proposal') {
        throw new Error('请先确认当前事项的新业务规则草案，系统记录规则后再继续执行。');
      }

      const nextStage =
        options?.targetStage ||
        plan.orderedStages.find(
          (s) => current!.stageStatus[s] !== 'done' && current!.stageStatus[s] !== 'skipped'
        );

      if (!nextStage) {
        return {
          caseData: current,
          result: { outcome: 'completed', message: '该事项全部环节均已完成！' },
        };
      }

      // 前置归档材料未齐门禁（修复 O4：OA/采购归档 PDF 失败时禁止推进依赖它的下游环节！）
      const targetIdx = plan.orderedStages.indexOf(nextStage);
      if (targetIdx > 0) {
        for (const prevS of plan.orderedStages.slice(0, targetIdx)) {
          if (current.stageStatus[prevS] === 'skipped') continue;
          if (prevS === 'oa' && current.oaArchiveState === 'failed' && current.stageStatus.oa !== 'done') {
            return {
              caseData: current,
              result: {
                outcome: 'error',
                message: '前置环节「致远 OA 请示」虽已结束但归档 PDF 失败，材料未齐，已阻止推进下游环节；请先点击 OA「重抓 PDF ↻」。',
              },
            };
          }
          if (
            prevS === 'procurement' &&
            current.procurementArchiveState === 'failed' &&
            current.stageStatus.procurement !== 'done'
          ) {
            return {
              caseData: current,
              result: {
                outcome: 'error',
                message: '前置环节「采购申请」虽已通过但归档 PDF 失败，材料未齐，已阻止推进下游环节；请先点击采购「重抓 PDF ↻」。',
              },
            };
          }
        }
      }

      return await this.withBrowserLock(async () => {
        const freshBefore = this.db.getCase(caseId);
        if (!freshBefore) throw new Error(`未找到事项：${caseId}`);
        if (freshBefore.version !== current.version) {
          return {
            caseData: freshBefore,
            result: { outcome: 'error', message: '排队期间事项已更新，已取消旧计划，请按最新状态重新推进。' },
          };
        }
        const prevStageStatus = freshBefore.stageStatus[nextStage];

        const runningCase = this.db.patchCase(caseId, (latest) => {
          const nextStatus = { ...latest.stageStatus };
          const preview: CaseData = { ...latest, stageStatus: nextStatus };
          this.syncStageSkeleton(preview, plan);
          preview.stageStatus[nextStage] = 'running';
          return {
            stageStatus: preview.stageStatus,
            pendingInteraction: null,
            checkpoint: {
              stage: nextStage,
              subStep: prevStageStatus === 'awaiting_approval' ? 'resume_poll' : 'started',
              retryCount: (latest.checkpoint?.retryCount || 0) + 1,
              updatedAt: new Date().toISOString(),
            },
          };
        }, { expectedVersion: freshBefore.version });
        this.emit({ type: 'case_updated', caseId });

        const settings = this.db.getSettings();
        const ctx: PlaybookContext = {
          db: this.db,
          archive: this.archive,
          session: this.session,
          agent: this.agent,
          caseData: runningCase,
          plan,
          memory: this.db.getMemoryProfile(),
          learnedRules: this.db.listLearnedRules(),
          submitPolicy: settings.stageSubmitPolicy[nextStage],
          attemptId,
          log: (level, track, message, screenshotPath) => {
            this.db.appendLog({ caseId, stage: nextStage, level, track, message, screenshotPath });
            this.emit({ type: 'log', caseId, message });
          },
        };

        const forceSubmit = Boolean(options?.forceSubmitCurrentStage);
        let res: PlaybookStageResult;
        try {
          // 【保护 1：OA 已结束但归档失败时重试只做只读重抓，绝不重新发起新请示！】
          if (
            nextStage === 'oa' &&
            runningCase.oaApprovalState === 'finished' &&
            runningCase.oaArchiveState === 'failed' &&
            !options?.confirmRecreateAfterVerify
          ) {
            const reexp = await reexportOaPdfReadOnly(ctx);
            const patch = this.buildOaPollCasePatch(runningCase, reexp, 'reexport', attemptId);
            if (reexp.approved) {
              res = { outcome: 'completed', message: reexp.message, updatedCase: patch };
            } else {
              res = {
                outcome: 'error',
                message: reexp.message,
                updatedCase: patch,
                screenshotPath: reexp.screenshotPath,
                teachContext: {
                  system: 'oa',
                  intentKey: 'oa.open_print_form',
                  intentLabel: '致远 OA 完结单打开打印预览页',
                },
              };
            }
          } else if (
            nextStage === 'procurement' &&
            runningCase.procurementStatus === 'approved' &&
            runningCase.procurementArchiveState === 'failed' &&
            !options?.confirmRecreateAfterVerify
          ) {
            const reexp = await reexportProcurementPdfReadOnly(ctx);
            const patch = this.buildProcurementPollCasePatch(runningCase, reexp, 'reexport', attemptId);
            if (reexp.approved) {
              res = { outcome: 'completed', message: reexp.message, updatedCase: patch };
            } else {
              res = {
                outcome: 'error',
                message: reexp.message,
                updatedCase: patch,
                screenshotPath: reexp.screenshotPath,
                teachContext: {
                  system: 'procurement',
                  intentKey: 'procurement.print_form',
                  intentLabel: '采购系统打开打印《采购申请表》',
                },
              };
            }
          } else if (
            nextStage === 'procurement' &&
            runningCase.pendingSubmit?.procurement
          ) {
            // 【保护 1.5（P0-03）：前次采购提交已发 POST（如 HTTP 202/超时未回执）处于待确认态，普通推进严禁再次 POST，必须转只读查证！】
            const pend = runningCase.pendingSubmit.procurement;
            const verifyRes = await verifyProcurementStatusReadOnly(ctx);
            const patch = this.buildProcurementPollCasePatch(runningCase, verifyRes, 'readonly_verify', attemptId);
            if (verifyRes.procurementStatus === 'in_review' || verifyRes.procurementStatus === 'approved') {
              res = {
                outcome: 'submitted_awaiting_approval',
                message: `已通过只读查证确认前次采购提交生效：${verifyRes.message}`,
                updatedCase: patch,
              };
            } else if (verifyRes.rejected || verifyRes.withdrawn) {
              res = {
                outcome: 'error',
                message: verifyRes.message,
                updatedCase: patch,
              };
            } else {
              // 来源系统尚未确认生成记录（或查单不可达）：保持 pendingSubmit 锁定，绝不发出第 2 次 POST！
              res = {
                outcome: 'error',
                message: `采购前次提交请求（尝试号 ${pend.attemptId}${pend.httpStatus ? `，HTTP ${pend.httpStatus}` : ''}）尚在待确认态，只读查证未明确确认回执（${verifyRes.message}）；已禁止再次提交防重，请等待来源系统明确回执后再核验。`,
                updatedCase: {
                  ...patch,
                  pendingSubmit: runningCase.pendingSubmit,
                  checkpoint: {
                    stage: 'procurement',
                    subStep: 'pending_submit_verify',
                    portalSystem: 'procurement',
                    retryCount: (runningCase.checkpoint?.retryCount || 0) + 1,
                    updatedAt: new Date().toISOString(),
                  },
                },
              };
            }
          } else if (
            nextStage === 'oa' &&
            runningCase.pendingSubmit?.oa
          ) {
            const pend = runningCase.pendingSubmit.oa;
            const verifyRes = await verifyOaStatusReadOnly(ctx);
            const patch = this.buildOaPollCasePatch(runningCase, verifyRes, 'readonly_verify', attemptId);
            if (verifyRes.foundInSent && !verifyRes.rejected && !verifyRes.withdrawn) {
              res = {
                outcome: 'submitted_awaiting_approval',
                message: `已通过只读查证确认前次致远 OA 提交生效：${verifyRes.message}`,
                updatedCase: patch,
              };
            } else if (verifyRes.rejected || verifyRes.withdrawn) {
              res = { outcome: 'error', message: verifyRes.message, updatedCase: patch };
            } else {
              res = {
                outcome: 'error',
                message: `致远 OA 前次发送请求（尝试号 ${pend.attemptId}）尚在待确认态，只读查证未明确确认回执（${verifyRes.message}）；已禁止重复发送，请等待来源系统明确回执后再核验。`,
                updatedCase: {
                  ...patch,
                  pendingSubmit: runningCase.pendingSubmit,
                },
              };
            }
          } else if (
            nextStage === 'oa' &&
            (prevStageStatus === 'awaiting_approval' || options?.confirmRecreateAfterVerify)
          ) {
            // 【保护 2：分离只读核验、断点中继与确认补发，查单失败或状态不明时严禁落入补发流程！（P0-01）】
            if (options?.targetStage && !options?.confirmRecreateAfterVerify) {
              const verifyRes = await verifyOaStatusReadOnly(ctx);
              const patch = this.buildOaPollCasePatch(runningCase, verifyRes, 'readonly_verify', attemptId);
              if (verifyRes.lookupFailed || verifyRes.rejected || verifyRes.withdrawn || verifyRes.ambiguous) {
                res = { outcome: 'error', message: verifyRes.message, updatedCase: patch };
              } else if (verifyRes.foundInSent) {
                res = {
                  outcome: 'submitted_awaiting_approval',
                  message: `${verifyRes.message}（来源系统已查到本单，已禁止重复发起）`,
                  updatedCase: patch,
                };
              } else {
                res = {
                  outcome: 'error',
                  message: `${verifyRes.message} 如确认需要重新补发，请点击「确认未发后补发」。`,
                  updatedCase: patch,
                };
              }
            } else if (options?.confirmRecreateAfterVerify) {
              // 即使勾选了确认补发，必须先只读查单成功且明确确认为 not_sent/rejected/withdrawn 才允许新建！查单失败/unknown/ambiguous 一律中止！
              const verifyRes = await verifyOaStatusReadOnly(ctx);
              const patch = this.buildOaPollCasePatch(runningCase, verifyRes, 'readonly_verify', attemptId);
              if (verifyRes.lookupFailed || verifyRes.ambiguous || verifyRes.oaApprovalState === 'unknown') {
                res = {
                  outcome: 'error',
                  message: `补发拦截：致远 OA 只读查单失败或状态不明（${verifyRes.message}），严禁落入补发流程！`,
                  updatedCase: patch,
                };
              } else if (verifyRes.foundInSent && !verifyRes.rejected && !verifyRes.withdrawn) {
                res = {
                  outcome: 'submitted_awaiting_approval',
                  message: `补发拦截：只读核验发现致远 OA 已存在本事项（${verifyRes.currentApprover || verifyRes.oaApprovalState || '在途'}），已阻止重复提交！`,
                  updatedCase: patch,
                };
              } else if (
                verifyRes.oaApprovalState === 'not_sent' ||
                verifyRes.rejected ||
                verifyRes.withdrawn
              ) {
                this.db.requireCurrentCase(runningCase);
                res = await runOaPlaybook(ctx, forceSubmit);
              } else {
                res = {
                  outcome: 'error',
                  message: `补发拦截：致远 OA 当前处于待同步状态（${verifyRes.oaApprovalState || 'unknown'}），未明确确认为未发/驳回/撤回，已阻止补发！`,
                  updatedCase: patch,
                };
              }
            } else {
              const pollRes = await pollOaApprovalAndExport(ctx);
              const patch = this.buildOaPollCasePatch(runningCase, pollRes, 'poll', attemptId);
              if (pollRes.approved) {
                res = { outcome: 'completed', message: pollRes.message, updatedCase: patch };
              } else if (pollRes.pdfExportFailed) {
                res = {
                  outcome: 'error',
                  message: pollRes.message,
                  updatedCase: patch,
                  screenshotPath: pollRes.screenshotPath,
                  teachContext: {
                    system: 'oa',
                    intentKey: 'oa.open_print_form',
                    intentLabel: '致远 OA 完结单打开打印预览页',
                  },
                };
              } else if (pollRes.rejected || pollRes.withdrawn || pollRes.ambiguous) {
                res = { outcome: 'error', message: pollRes.message, updatedCase: patch };
              } else if (pollRes.needsManual) {
                res = { outcome: 'needs_manual_approver', message: pollRes.message, updatedCase: patch };
              } else {
                res = { outcome: 'submitted_awaiting_approval', message: pollRes.message, updatedCase: patch };
              }
            }
          } else if (
            nextStage === 'procurement' &&
            (prevStageStatus === 'awaiting_approval' || options?.confirmRecreateAfterVerify)
          ) {
            if (options?.targetStage && !options?.confirmRecreateAfterVerify) {
              const verifyRes = await verifyProcurementStatusReadOnly(ctx);
              const patch = this.buildProcurementPollCasePatch(runningCase, verifyRes, 'readonly_verify', attemptId);
              if (verifyRes.confirmedEmpty) {
                res = { outcome: 'not_submitted', message: verifyRes.message, updatedCase: patch };
              } else if (
                verifyRes.lookupFailed ||
                verifyRes.rejected ||
                verifyRes.withdrawn ||
                verifyRes.ambiguous ||
                verifyRes.procurementStatus === 'draft' ||
                verifyRes.procurementStatus === 'preparing'
              ) {
                res = { outcome: 'error', message: verifyRes.message, updatedCase: patch };
              } else if (verifyRes.procurementStatus === 'in_review' || verifyRes.procurementStatus === 'approved') {
                res = {
                  outcome: 'submitted_awaiting_approval',
                  message: `${verifyRes.message}（来源系统已查到本单，已禁止重复发起）`,
                  updatedCase: patch,
                };
              } else {
                res = {
                  outcome: 'error',
                  message: `${verifyRes.message} 如确认需要重新补发，请点击「确认未发后补发」。`,
                  updatedCase: patch,
                };
              }
            } else if (options?.confirmRecreateAfterVerify) {
              // P0-01 强约束：采购查单失败/unknown/ambiguous 时必须直接中止，严禁落入补发流程！
              const verifyRes = await verifyProcurementStatusReadOnly(ctx);
              const patch = this.buildProcurementPollCasePatch(runningCase, verifyRes, 'readonly_verify', attemptId);
              if (
                verifyRes.lookupFailed ||
                verifyRes.ambiguous ||
                !verifyRes.procurementStatus ||
                verifyRes.procurementStatus === 'unknown'
              ) {
                res = {
                  outcome: 'error',
                  message: `补发拦截：采购只读查单失败或状态不明（${verifyRes.message}），严禁落入补发流程！`,
                  updatedCase: patch,
                };
              } else if (verifyRes.procurementStatus === 'in_review' || verifyRes.procurementStatus === 'approved') {
                res = {
                  outcome: 'submitted_awaiting_approval',
                  message: `补发拦截：只读核验发现采购系统已存在本单在途/通过记录${verifyRes.trackingNo ? `（追踪号 ${verifyRes.trackingNo}）` : ''}，已阻止重复发起！`,
                  updatedCase: patch,
                };
              } else if (
                verifyRes.procurementStatus === 'not_submitted' ||
                verifyRes.rejected ||
                verifyRes.withdrawn ||
                verifyRes.procurementStatus === 'draft' ||
                verifyRes.procurementStatus === 'preparing'
              ) {
                this.db.requireCurrentCase(runningCase);
                res = await runProcurementPlaybook(ctx, forceSubmit);
              } else {
                res = {
                  outcome: 'error',
                  message: `补发拦截：采购只读查单未返回可补发状态（${verifyRes.procurementStatus}），已中止补发！`,
                  updatedCase: patch,
                };
              }
            } else {
              const pollRes = await pollProcurementApprovalAndExport(ctx);
              const patch = this.buildProcurementPollCasePatch(runningCase, pollRes, 'poll', attemptId);
              if (pollRes.confirmedEmpty) {
                res = { outcome: 'not_submitted', message: pollRes.message, updatedCase: patch };
              } else if (pollRes.approved) {
                res = { outcome: 'completed', message: pollRes.message, updatedCase: patch };
              } else if (pollRes.pdfExportFailed) {
                res = {
                  outcome: 'error',
                  message: pollRes.message,
                  screenshotPath: pollRes.screenshotPath,
                  updatedCase: patch,
                  teachContext: {
                    system: 'procurement',
                    intentKey: 'procurement.print_form',
                    intentLabel: '采购系统打开打印《采购申请表》',
                  },
                };
              } else if (
                pollRes.rejected ||
                pollRes.withdrawn ||
                pollRes.ambiguous ||
                pollRes.procurementStatus === 'draft' ||
                pollRes.procurementStatus === 'preparing'
              ) {
                res = { outcome: 'error', message: pollRes.message, updatedCase: patch };
              } else {
                res = { outcome: 'submitted_awaiting_approval', message: pollRes.message, updatedCase: patch };
              }
            }
          } else if (nextStage === 'oa') {
            res = await runOaPlaybook(ctx, forceSubmit);
          } else if (nextStage === 'procurement') {
            res = await runProcurementPlaybook(ctx, forceSubmit);
          } else if (nextStage === 'asset') {
            res = await runAssetPlaybook(ctx, forceSubmit);
          } else if (nextStage === 'acceptance') {
            res = await runAcceptancePlaybook(ctx, forceSubmit);
          } else {
            res = await runFinancePlaybook(ctx, forceSubmit);
          }
        } catch (err) {
          res = {
            outcome: 'error',
            message: err instanceof Error ? err.message : String(err),
          };
        }

        const latestResult = this.db.getCase(caseId);
        if (!latestResult) throw new Error('办理期间事项已删除');
        if (this.db.hasExternalCaseDivergence(ctx.caseData, latestResult)) {
          return {
            caseData: latestResult,
            result: { outcome: 'error', message: '办理期间事项已更新，已丢弃过期结果，请先只读核验。' },
          };
        }
        const saved = this.db.patchCase(caseId, (latest) => {
          const patch: Partial<CaseData> = { ...(res.updatedCase || {}) };
          const nextStageStatus = { ...latest.stageStatus, ...(patch.stageStatus || {}) };

          if (res.outcome === 'completed') {
            nextStageStatus[nextStage] = 'done';
            patch.pendingInteraction = null;
          } else if (res.outcome === 'not_submitted') {
            nextStageStatus[nextStage] = 'pending';
          } else if (res.outcome === 'submitted_awaiting_approval') {
            nextStageStatus[nextStage] = 'awaiting_approval';
            patch.pendingInteraction = null;
          } else if (res.outcome === 'needs_submit_confirm') {
            nextStageStatus[nextStage] = 'awaiting_submit_confirm';
            patch.pendingInteraction = res.pendingInteraction || null;
          } else if (res.outcome === 'needs_input') {
            nextStageStatus[nextStage] = 'awaiting_input';
            patch.pendingInteraction = res.pendingInteraction || null;
          } else if (res.outcome === 'needs_offline_files') {
            nextStageStatus[nextStage] = 'awaiting_offline_files';
            patch.pendingInteraction = res.pendingInteraction || null;
          } else if (res.outcome === 'needs_manual_approver') {
            nextStageStatus[nextStage] = 'awaiting_input';
            patch.pendingInteraction = {
              id: `oa_pick_${Date.now()}`,
              caseId,
              kind: 'oa_manual_approver',
              stage: nextStage,
              title: '请在致远 OA 弹窗中确认加签/审批人员并点击确定',
              description: res.message,
              createdAt: new Date().toISOString(),
            };
          } else if (res.outcome === 'needs_captcha') {
            nextStageStatus[nextStage] = 'awaiting_input';
            patch.pendingInteraction = {
              id: `cap_${Date.now()}`,
              caseId,
              kind: 'captcha_or_takeover',
              stage: nextStage,
              title: '请在弹出的浏览器窗口输入校验码或企业微信扫码登录',
              description: res.message,
              createdAt: new Date().toISOString(),
            };
          } else {
            nextStageStatus[nextStage] = 'error';
            patch.pendingInteraction = buildStageErrorInteraction(
              caseId,
              nextStage,
              res.message,
              settings.ssoLoginUrl,
              res.screenshotPath,
              res.teachContext
            );
          }

          patch.stageStatus = nextStageStatus;
          return patch;
        }, { expectedVersion: latestResult.version });

        if (res.outcome === 'error') {
          this.db.appendLog({
            caseId,
            stage: nextStage,
            level: 'error',
            track: 'script',
            message: `${STAGE_LABELS[nextStage]} 执行受阻：${res.message}`,
            screenshotPath: res.screenshotPath,
          });
        }

        this.emit({ type: 'case_updated', caseId });
        return { caseData: saved, result: res };
      });
    } finally {
      this.releaseCaseLock(caseId, attemptId);
    }
  }

  async pollAllWaitingApprovals(): Promise<{ checked: number; advanced: string[]; summaries?: string[] }> {
    if (this.isPolling) {
      return { checked: 0, advanced: [], summaries: ['上一轮巡检仍在进行中'] };
    }
    this.isPolling = true;
    try {
      const cases = this.db.listCases();
      let checked = 0;
      const advanced: string[] = [];
      const summaries: string[] = [];

      for (const candidate of cases) {
        const waitingStage = (['oa', 'procurement'] as WorkflowStageId[]).find(
          (s) => candidate.stageStatus[s] === 'awaiting_approval'
        );
        if (!waitingStage) continue;

        const attemptId = this.newAttemptId('poll');
        if (!this.acquireCaseLock(candidate.id, 'poll', attemptId)) {
          summaries.push(`${candidate.shortName || candidate.projectName}：事项正被占用，本轮跳过`);
          continue;
        }

        try {
          await this.withBrowserLock(async () => {
            const fresh = this.db.getCase(candidate.id);
            if (!fresh || fresh.stageStatus[waitingStage] !== 'awaiting_approval') return;
            const baseCase = structuredClone(fresh);
            checked++;

            const plan = this.getCasePlan(fresh);
            const settings = this.db.getSettings();
            const ctx: PlaybookContext = {
              db: this.db,
              archive: this.archive,
              session: this.session,
              agent: this.agent,
              caseData: fresh,
              plan,
              memory: this.db.getMemoryProfile(),
              learnedRules: this.db.listLearnedRules(),
              submitPolicy: settings.stageSubmitPolicy[waitingStage],
              attemptId,
              log: (level, track, message, screenshotPath) => {
                this.db.appendLog({ caseId: fresh.id, stage: waitingStage, level, track, message, screenshotPath });
              },
            };

            const nowIso = new Date().toISOString();

            if (waitingStage === 'oa') {
              const res = await pollOaApprovalAndExport(ctx);
              const latestNow = this.db.getCase(fresh.id);
              if (!latestNow || this.db.hasExternalCaseDivergence(baseCase, latestNow)) {
                const msg = `巡检期间事项已更新（v${baseCase.version ?? 1} → v${latestNow?.version ?? '?'}），已丢弃过期巡检结果防止覆盖新版数据`;
                summaries.push(`${fresh.shortName || fresh.projectName}：${msg}`);
                this.db.appendLog({ caseId: fresh.id, stage: 'oa', level: 'warn', track: 'script', message: msg });
                return;
              }
              summaries.push(`${fresh.shortName || fresh.projectName}：${res.message}`);

              this.db.patchCase(
                fresh.id,
                (latest) => {
                  const patch = this.buildOaPollCasePatch(latest, res, 'poll', attemptId);
                  const nextStatus = { ...latest.stageStatus };
                  if (res.approved) {
                    nextStatus.oa = 'done';
                    patch.pendingInteraction = null;
                  } else if (res.pdfExportFailed) {
                    // 统一与手动推进口径（修复 O4）：OA 已结束但归档失败 => 置为 error（不保留 awaiting_approval 也不置 done！）
                    nextStatus.oa = 'error';
                    patch.pendingInteraction = buildStageErrorInteraction(
                      fresh.id,
                      'oa',
                      res.message,
                      settings.ssoLoginUrl,
                      res.screenshotPath,
                      {
                        system: 'oa',
                        intentKey: 'oa.open_print_form',
                        intentLabel: '致远 OA 完结单打开打印预览页',
                      }
                    );
                  } else if (res.rejected || res.withdrawn || res.ambiguous) {
                    nextStatus.oa = 'error';
                    patch.pendingInteraction = buildStageErrorInteraction(
                      fresh.id,
                      'oa',
                      res.message,
                      settings.ssoLoginUrl,
                      res.screenshotPath
                    );
                  } else if (res.needsManual) {
                    patch.pendingInteraction = {
                      id: `oa_poll_pick_${Date.now()}`,
                      caseId: fresh.id,
                      kind: 'oa_manual_approver',
                      stage: 'oa',
                      title: '回流待办需您确认加签/下一节点人员',
                      description: res.message,
                      createdAt: nowIso,
                    };
                  } else if (res.routedNextNode) {
                    patch.pendingInteraction = null;
                  }
                  patch.stageStatus = nextStatus;
                  return patch;
                },
                { expectedVersion: latestNow.version ?? 1 }
              );

              if (res.approved) {
                this.db.appendLog({ caseId: fresh.id, stage: 'oa', level: 'success', track: 'script', message: res.message });
                advanced.push(fresh.id);
                this.emit({ type: 'notification', caseId: fresh.id, message: res.message });
              } else if (res.pdfExportFailed || res.rejected || res.withdrawn || res.ambiguous) {
                this.db.appendLog({
                  caseId: fresh.id,
                  stage: 'oa',
                  level: 'error',
                  track: 'script',
                  message: res.message,
                  screenshotPath: res.screenshotPath,
                });
                this.emit({ type: 'notification', caseId: fresh.id, message: res.message });
              } else if (res.needsManual) {
                this.db.appendLog({ caseId: fresh.id, stage: 'oa', level: 'warn', track: 'script', message: res.message });
                this.emit({ type: 'notification', caseId: fresh.id, message: res.message });
              } else if (res.routedNextNode) {
                this.db.appendLog({ caseId: fresh.id, stage: 'oa', level: 'success', track: 'script', message: res.message });
                this.emit({ type: 'notification', caseId: fresh.id, message: res.message });
              }
              this.emit({ type: 'case_updated', caseId: fresh.id });
            } else if (waitingStage === 'procurement') {
              const res = await pollProcurementApprovalAndExport(ctx);
              const latestNow = this.db.getCase(fresh.id);
              if (!latestNow || this.db.hasExternalCaseDivergence(baseCase, latestNow)) {
                const msg = `巡检期间事项已更新（v${baseCase.version ?? 1} → v${latestNow?.version ?? '?'}），已丢弃过期巡检结果防止覆盖新版数据`;
                summaries.push(`${fresh.shortName || fresh.projectName}：${msg}`);
                this.db.appendLog({ caseId: fresh.id, stage: 'procurement', level: 'warn', track: 'script', message: msg });
                return;
              }
              summaries.push(`${fresh.shortName || fresh.projectName}：${res.message}`);

              this.db.patchCase(
                fresh.id,
                (latest) => {
                  const patch = this.buildProcurementPollCasePatch(latest, res, 'poll', attemptId);
                  const nextStatus = { ...latest.stageStatus, ...patch.stageStatus };
                  if (res.approved) {
                    nextStatus.procurement = 'done';
                    patch.pendingInteraction = null;
                  } else if (res.pdfExportFailed) {
                    nextStatus.procurement = 'error';
                    patch.pendingInteraction = buildStageErrorInteraction(
                      fresh.id,
                      'procurement',
                      res.message,
                      settings.ssoLoginUrl,
                      res.screenshotPath,
                      {
                        system: 'procurement',
                        intentKey: 'procurement.print_form',
                        intentLabel: '采购系统打开打印《采购申请表》',
                      }
                    );
                  } else if (
                    res.rejected ||
                    res.withdrawn ||
                    res.ambiguous ||
                    res.procurementStatus === 'draft' ||
                    res.procurementStatus === 'preparing'
                  ) {
                    nextStatus.procurement = 'error';
                    patch.pendingInteraction = buildStageErrorInteraction(
                      fresh.id,
                      'procurement',
                      res.message,
                      settings.ssoLoginUrl,
                      res.screenshotPath
                    );
                  }
                  patch.stageStatus = nextStatus;
                  return patch;
                },
                { expectedVersion: latestNow.version ?? 1 }
              );

              if (res.approved) {
                this.db.appendLog({
                  caseId: fresh.id,
                  stage: 'procurement',
                  level: 'success',
                  track: 'script',
                  message: res.message,
                });
                advanced.push(fresh.id);
                this.emit({ type: 'notification', caseId: fresh.id, message: res.message });
              } else if (
                res.pdfExportFailed ||
                res.rejected ||
                res.withdrawn ||
                res.ambiguous ||
                res.procurementStatus === 'draft' ||
                res.procurementStatus === 'preparing'
              ) {
                this.db.appendLog({
                  caseId: fresh.id,
                  stage: 'procurement',
                  level: 'error',
                  track: 'script',
                  message: res.message,
                  screenshotPath: res.screenshotPath,
                });
                this.emit({ type: 'notification', caseId: fresh.id, message: res.message });
              }
              this.emit({ type: 'case_updated', caseId: fresh.id });
            }
          });
        } catch (err) {
          // 单项异常绝不阻塞后续其他事项的巡检！（P0-03）
          const errMsg = err instanceof Error ? err.message : String(err);
          summaries.push(`${candidate.shortName || candidate.projectName}：巡检异常（${errMsg}）`);
          this.db.appendLog({
            caseId: candidate.id,
            stage: waitingStage,
            level: 'error',
            track: 'script',
            message: `后台巡检单项异常（不影响其余事项）：${errMsg}`,
          });
        } finally {
          this.releaseCaseLock(candidate.id, attemptId);
        }
      }

      return { checked, advanced, summaries };
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * 100% 只读核验 OA / 采购来源系统真实状态（P0-01 零写操作、查单失败返 ok:false；P0-03 严格按 baseVersion 条件回写防迟到查询覆盖新版字段！）
   */
  async verifyCaseStageReadOnly(
    caseId: string,
    stage: 'oa' | 'procurement'
  ): Promise<{ ok: boolean; found: boolean; state?: string; message: string; caseData?: CaseData }> {
    const attemptId = this.newAttemptId('verify');
    if (!this.acquireCaseLock(caseId, 'readonly_verify', attemptId)) {
      return { ok: false, found: false, message: '该事项正在执行或巡检中，请稍候再试' };
    }
    try {
      return await this.withBrowserLock(async () => {
        const current = this.db.getCase(caseId);
        if (!current) return { ok: false, found: false, message: '未找到该事项' };
        const baseCase = structuredClone(current);
        const baseVersion = current.version ?? 1;

        const plan = this.getCasePlan(current);
        const settings = this.db.getSettings();
        const ctx: PlaybookContext = {
          db: this.db,
          archive: this.archive,
          session: this.session,
          agent: this.agent,
          caseData: current,
          plan,
          memory: this.db.getMemoryProfile(),
          learnedRules: this.db.listLearnedRules(),
          submitPolicy: settings.stageSubmitPolicy[stage],
          attemptId,
          log: (level, track, message, screenshotPath) => {
            this.db.appendLog({ caseId, stage, level, track, message, screenshotPath });
            this.emit({ type: 'log', caseId, message });
          },
        };

        if (stage === 'oa') {
          const res = await verifyOaStatusReadOnly(ctx);
          const latestNow = this.db.getCase(caseId);
          if (!latestNow || this.db.hasExternalCaseDivergence(baseCase, latestNow) || (latestNow.version ?? 1) !== baseVersion) {
            const conflictMsg = `只读查单期间事项已更新（v${baseVersion} → v${latestNow?.version ?? '?'}），已丢弃过期查询结果防止覆盖新版业务字段，请重新核验`;
            this.db.appendLog({ caseId, stage: 'oa', level: 'warn', track: 'script', message: conflictMsg });
            return {
              ok: false,
              found: false,
              state: 'stale_discarded',
              message: conflictMsg,
              caseData: latestNow || current,
            };
          }
          const updated = this.db.patchCase(
            caseId,
            (latest) => {
              const patch = this.buildOaPollCasePatch(latest, res, 'readonly_verify', attemptId);
              if (latest.pendingSubmit?.oa && res.foundInSent && !res.rejected && !res.withdrawn) {
                patch.stageStatus = { ...latest.stageStatus, oa: 'awaiting_approval' };
                patch.pendingInteraction = null;
              }
              if (res.rejected || res.withdrawn) {
                patch.stageStatus = { ...latest.stageStatus, oa: 'error' };
              }
              return patch;
            },
            { expectedVersion: baseVersion }
          );
          this.db.appendLog({
            caseId,
            stage: 'oa',
            level: res.lookupFailed ? 'error' : res.foundInSent ? 'info' : 'warn',
            track: 'script',
            message: res.message,
          });
          this.emit({ type: 'case_updated', caseId });
          if (res.lookupFailed) {
            return {
              ok: false,
              found: false,
              state: 'unknown',
              message: res.message,
              caseData: updated,
            };
          }
          return {
            ok: true,
            found: Boolean(res.foundInSent),
            state: res.oaApprovalState,
            message: res.message,
            caseData: updated,
          };
        } else {
          const res = await verifyProcurementStatusReadOnly(ctx);
          const latestNow = this.db.getCase(caseId);
          if (!latestNow || this.db.hasExternalCaseDivergence(baseCase, latestNow) || (latestNow.version ?? 1) !== baseVersion) {
            const conflictMsg = `只读查单期间事项已更新（v${baseVersion} → v${latestNow?.version ?? '?'}），已丢弃过期查询结果防止覆盖新版追踪号或状态，请重新核验`;
            this.db.appendLog({ caseId, stage: 'procurement', level: 'warn', track: 'script', message: conflictMsg });
            return {
              ok: false,
              found: false,
              state: 'stale_discarded',
              message: conflictMsg,
              caseData: latestNow || current,
            };
          }
          const updated = this.db.patchCase(
            caseId,
            (latest) => {
              const patch = this.buildProcurementPollCasePatch(latest, res, 'readonly_verify', attemptId);
              if (res.procurementStatus === 'in_review' || res.procurementStatus === 'approved') {
                if (latest.stageStatus.procurement !== 'done' && latest.stageStatus.procurement !== 'skipped') {
                  patch.stageStatus = { ...latest.stageStatus, procurement: 'awaiting_approval' };
                  if (latest.pendingInteraction?.stage === 'procurement') patch.pendingInteraction = null;
                }
              } else if (
                res.rejected ||
                res.withdrawn ||
                res.procurementStatus === 'draft' ||
                res.procurementStatus === 'preparing'
              ) {
                patch.stageStatus = { ...latest.stageStatus, procurement: 'error' };
              }
              return patch;
            },
            { expectedVersion: baseVersion }
          );
          this.db.appendLog({
            caseId,
            stage: 'procurement',
            level: res.lookupFailed
              ? 'error'
              : res.procurementStatus && res.procurementStatus !== 'not_submitted'
                ? 'info'
                : 'warn',
            track: 'script',
            message: res.message,
          });
          this.emit({ type: 'case_updated', caseId });
          if (res.lookupFailed) {
            return {
              ok: false,
              found: false,
              state: 'unknown',
              message: res.message,
              caseData: updated,
            };
          }
          return {
            ok: true,
            found: Boolean(res.procurementStatus && res.procurementStatus !== 'not_submitted' && res.procurementStatus !== 'unknown'),
            state: res.procurementStatus,
            message: res.message,
            caseData: updated,
          };
        }
      });
    } catch (err) {
      return { ok: false, found: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      this.releaseCaseLock(caseId, attemptId);
    }
  }

  /**
   * 100% 只读重新抓取并经过正文质检导出 OA / 采购归档 PDF（彻底隔离重抓与待办提交，且防并发过期回写！）
   */
  async reexportStagePdf(
    caseId: string,
    stage: 'oa' | 'procurement'
  ): Promise<{ ok: boolean; message: string }> {
    const attemptId = this.newAttemptId('reexport');
    if (!this.acquireCaseLock(caseId, 'reexport', attemptId)) {
      return { ok: false, message: '该事项正在执行或巡检中，请稍候再试' };
    }
    try {
      return await this.withBrowserLock(async () => {
        const current = this.db.getCase(caseId);
        if (!current) return { ok: false, message: '未找到该事项' };
        const baseCase = structuredClone(current);

        const plan = this.getCasePlan(current);
        const settings = this.db.getSettings();
        const ctx: PlaybookContext = {
          db: this.db,
          archive: this.archive,
          session: this.session,
          agent: this.agent,
          caseData: current,
          plan,
          memory: this.db.getMemoryProfile(),
          learnedRules: this.db.listLearnedRules(),
          submitPolicy: settings.stageSubmitPolicy[stage],
          attemptId,
          log: (level, track, message, screenshotPath) => {
            this.db.appendLog({ caseId, stage, level, track, message, screenshotPath });
            this.emit({ type: 'log', caseId, message });
          },
        };

        if (stage === 'oa') {
          const res = await reexportOaPdfReadOnly(ctx);
          const latestNow = this.db.getCase(caseId);
          if (!latestNow || this.db.hasExternalCaseDivergence(baseCase, latestNow)) {
            const msg = `重抓期间事项已变更（v${baseCase.version ?? 1} → v${latestNow?.version ?? '?'}），已丢弃过期回写防止覆盖新版数据`;
            this.db.appendLog({ caseId, stage: 'oa', level: 'warn', track: 'script', message: msg });
            return { ok: false, message: msg };
          }
          this.db.patchCase(
            caseId,
            (latest) => {
              const patch = this.buildOaPollCasePatch(latest, res, 'reexport', attemptId);
              const nextStatus = { ...latest.stageStatus };
              if (res.approved) {
                nextStatus.oa = 'done';
                patch.pendingInteraction = null;
              } else if (res.pdfExportFailed && latest.stageStatus.oa !== 'done') {
                nextStatus.oa = 'error';
                patch.pendingInteraction = buildStageErrorInteraction(
                  caseId,
                  'oa',
                  res.message,
                  settings.ssoLoginUrl,
                  res.screenshotPath,
                  {
                    system: 'oa',
                    intentKey: 'oa.open_print_form',
                    intentLabel: '致远 OA 完结单打开打印预览页',
                  }
                );
              }
              patch.stageStatus = nextStatus;
              return patch;
            },
            { expectedVersion: latestNow.version ?? 1 }
          );
          this.db.appendLog({
            caseId,
            stage: 'oa',
            level: res.approved ? 'success' : 'warn',
            track: 'script',
            message: res.approved ? `只读重抓归档成功：${res.message}` : `只读重抓未完成：${res.message}`,
            screenshotPath: res.screenshotPath,
          });
          this.emit({ type: 'case_updated', caseId });
          return { ok: Boolean(res.approved), message: res.message };
        } else {
          const res = await reexportProcurementPdfReadOnly(ctx);
          const latestNow = this.db.getCase(caseId);
          if (!latestNow || this.db.hasExternalCaseDivergence(baseCase, latestNow)) {
            const msg = `重抓期间事项已变更（v${baseCase.version ?? 1} → v${latestNow?.version ?? '?'}），已丢弃过期回写防止覆盖新版数据`;
            this.db.appendLog({ caseId, stage: 'procurement', level: 'warn', track: 'script', message: msg });
            return { ok: false, message: msg };
          }
          this.db.patchCase(
            caseId,
            (latest) => {
              const patch = this.buildProcurementPollCasePatch(latest, res, 'reexport', attemptId);
              const nextStatus = { ...latest.stageStatus };
              if (res.approved) {
                nextStatus.procurement = 'done';
                patch.pendingInteraction = null;
              } else if (res.pdfExportFailed && latest.stageStatus.procurement !== 'done') {
                nextStatus.procurement = 'error';
                patch.pendingInteraction = buildStageErrorInteraction(
                  caseId,
                  'procurement',
                  res.message,
                  settings.ssoLoginUrl,
                  res.screenshotPath,
                  {
                    system: 'procurement',
                    intentKey: 'procurement.print_form',
                    intentLabel: '采购系统打开打印《采购申请表》',
                  }
                );
              }
              patch.stageStatus = nextStatus;
              return patch;
            },
            { expectedVersion: latestNow.version ?? 1 }
          );
          this.db.appendLog({
            caseId,
            stage: 'procurement',
            level: res.approved ? 'success' : 'warn',
            track: 'script',
            message: res.approved ? `只读重抓归档成功：${res.message}` : `只读重抓未完成：${res.message}`,
            screenshotPath: res.screenshotPath,
          });
          this.emit({ type: 'case_updated', caseId });
          return { ok: Boolean(res.approved), message: res.message };
        }
      });
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      this.releaseCaseLock(caseId, attemptId);
    }
  }

  /**
   * 人工示范一次（Teach-by-Demo）：聚焦当前目标系统浏览器窗口，录制用户点击的正确控件并沉淀进「站点交互经验库」
   */
  async teachUiAction(params: {
    caseId?: string;
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    intentLabel: string;
  }): Promise<{ ok: boolean; message: string }> {
    if (!this.session.getSessionSummary().browserOpen) {
      return { ok: false, message: '自动化浏览器尚未打开，请先打开目标系统网页后再点击「我来示范点一次」' };
    }
    const browserCtx = await this.session.ensureBrowser();
    const pages = browserCtx.pages().filter((p) => !p.isClosed() && !/\/(login|sso\/login)/i.test(p.url()));
    if (pages.length === 0) {
      return { ok: false, message: '未找到可用的校内业务网页窗口，请先打开对应页面后再示范' };
    }
    const hintMap: Record<typeof params.system, string> = {
      oa: 'seeyon',
      procurement: 'purchase',
      acceptance: 'purchase',
      asset: 'asset',
      finance: 'finance',
    };
    const hint = hintMap[params.system];
    const targetPage =
      [...pages].reverse().find((p) => p.url().toLowerCase().includes(hint)) || pages[pages.length - 1];

    const res = await this.agent.visualRescue.recordUserDemonstration({
      page: targetPage,
      system: params.system,
      intentKey: params.intentKey,
      intentLabel: params.intentLabel,
    });
    if (res.ok && params.caseId) {
      this.db.appendLog({
        caseId: params.caseId,
        stage: params.system,
        level: 'success',
        track: 'user',
        message: `🎯 ${res.message}`,
      });
      this.emit({ type: 'case_updated', caseId: params.caseId });
    }
    return { ok: res.ok, message: res.message };
  }
}
