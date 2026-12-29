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
  PlaybookContext,
  PlaybookStageResult,
  pollOaApprovalAndExport,
  pollProcurementApprovalAndExport,
  runAcceptancePlaybook,
  runAssetPlaybook,
  runFinancePlaybook,
  runOaPlaybook,
  runProcurementPlaybook,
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
  private runningCases = new Set<string>();

  constructor(
    private readonly db: LocalDb,
    private readonly archive: ArchiveManager,
    private readonly qwen: QwenClient,
    private readonly session: SessionManager,
    private readonly agent: PageAgent,
    private readonly onEvent?: (evt: OrchestratorEvent) => void
  ) {}

  private emit(evt: OrchestratorEvent): void {
    this.onEvent?.(evt);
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
    const current = this.db.getCase(caseId);
    if (!current) throw new Error(`未找到事项：${caseId}`);

    const newFiles = [...(patch.newAttachmentPaths || []), ...(patch.newImagePaths || [])];
    for (const fp of newFiles) {
      if (!fp || !fs.existsSync(fp)) continue;
      const sec = detectSensitiveCredentialFile(path.basename(fp), fs.readFileSync(fp));
      if (sec.blocked) {
        throw new Error(sec.reason || `安全拦截：禁止导入敏感密钥文件「${path.basename(fp)}」`);
      }
    }

    if (patch.userRequest !== undefined) current.rawUserRequest = patch.userRequest;
    if (patch.projectName !== undefined && patch.projectName.trim()) {
      current.projectName = patch.projectName.trim();
    }
    if (patch.shortName !== undefined && patch.shortName.trim()) {
      current.shortName = patch.shortName.trim();
    } else if (patch.projectName?.trim() && !current.shortName) {
      current.shortName = patch.projectName.trim().slice(0, 14);
    }
    if (patch.oaTitle !== undefined) current.oaTitle = patch.oaTitle;
    if (patch.oaBody !== undefined) current.oaBody = patch.oaBody;
    if (patch.applyReason !== undefined) current.applyReason = patch.applyReason;
    if (patch.fundingChannelText !== undefined) current.fundingSource = patch.fundingChannelText;
    if (patch.isOwnDeptFunding !== undefined) current.isOwnDeptFunding = patch.isOwnDeptFunding;
    if (patch.fundingCardId !== undefined) current.fundingCardId = patch.fundingCardId || undefined;
    if (patch.supplierText !== undefined) current.supplierName = patch.supplierText;
    if (patch.oaFlow) {
      const normalized = normalizeOaFlow(patch.oaFlow);
      current.oaFlow = normalized;
      current.reviewerName = normalized.deputyLeaderNames?.[0] || current.reviewerName;
      this.db.recordOaFlowHistory(normalized, {
        fundingSource: current.fundingSource,
        supplierName: current.supplierName,
      });
    } else if (patch.fundingChannelText || patch.supplierText) {
      this.db.recordOaFlowHistory(undefined, {
        fundingSource: current.fundingSource,
        supplierName: current.supplierName,
      });
    }

    const total = current.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
    current.budgetTier = inferBudgetTier(total);

    const plan = this.getCasePlan(current);
    this.syncStageSkeleton(current, plan);
    const saved = this.db.upsertCase(current);

    for (const fp of newFiles) {
      if (!fp || !fs.existsSync(fp)) continue;
      const imp = await this.archive.importExternalFile(saved, fp);
      if (imp.parsedItems && imp.parsedItems.length > 0) {
        const refreshed = this.db.getCase(caseId) || saved;
        refreshed.items = imp.parsedItems;
        const newTotal = imp.parsedItems.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
        refreshed.budgetTier = inferBudgetTier(newTotal);
        this.db.upsertCase(refreshed);
      }
      this.db.appendLog({
        caseId,
        stage: 'intake',
        level: 'info',
        track: 'user',
        message: `编辑事项时追加附件「${imp.attachment.fileName}」（${imp.detectedCategoryLabel}）`,
      });
    }

    const finalCase = this.db.getCase(caseId) || saved;
    const finalPlan = this.getCasePlan(finalCase);
    this.syncStageSkeleton(finalCase, finalPlan);
    const persisted = this.db.upsertCase(finalCase);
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
    const current = this.db.getCase(caseId);
    if (!current) throw new Error(`未找到事项：${caseId}`);
    current.stageStatus[stage] = 'awaiting_approval';
    if (stage === 'oa') current.oaSentConfirmed = true;
    current.pendingInteraction = null;
    const saved = this.db.upsertCase(current);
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
    const current = this.db.getCase(caseId);
    if (!current) throw new Error(`未找到事项：${caseId}`);

    current.items = current.items.map((it) => {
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

    const total = current.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
    current.budgetTier = inferBudgetTier(total);
    const plan = this.getCasePlan(current);
    this.syncStageSkeleton(current, plan);

    const saved = this.db.upsertCase(current);
    this.db.appendLog({
      caseId,
      stage: 'intake',
      level: 'info',
      track: 'user',
      message: `已调整采购明细分类，重新判定全流程路线：${plan.branchLabel}（财务入口：${plan.financeEntry}）`,
    });
    this.emit({ type: 'case_updated', caseId });
    return { caseData: saved, plan };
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
    const current = this.db.getCase(caseId);
    if (!current) throw new Error(`未找到事项：${caseId}`);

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

    const plan = evaluateWorkflowWithRules(current, effectiveRules);
    current.pendingInteraction = null;
    this.syncStageSkeleton(current, plan);
    const updated = this.db.upsertCase(current);
    this.emit({ type: 'case_updated', caseId });
    return { caseData: updated, plan, savedRule };
  }

  resolveMissingFields(caseId: string, answers: Record<string, string>): CaseData {
    const current = this.db.getCase(caseId);
    if (!current) throw new Error(`未找到事项：${caseId}`);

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

    for (const [k, rawV] of Object.entries(answers)) {
      const v = (rawV || '').trim();
      if (!v) continue;
      if (knownKeys.has(k)) {
        (current as unknown as Record<string, unknown>)[k] = v;
      } else {
        current.extraFields[k] = v;
      }
      // 若回答的是并列审批人/分管校领导/会签岗领导，自动拆解并同步进 oaFlow
      if (/reviewer|approver|leader|审批|会签|领导/i.test(k)) {
        const names = parsePersonNameList(v);
        if (names.length > 0) {
          const flow = normalizeOaFlow(current.oaFlow);
          const vps = names.filter((n) => SCHOOL_VICE_PRESIDENTS.includes(n));
          const others = names.filter((n) => !SCHOOL_VICE_PRESIDENTS.includes(n));
          if (vps.length > 0) {
            flow.vicePresidentNames = Array.from(new Set([...(flow.vicePresidentNames || []), ...vps]));
          }
          if (others.length > 0) {
            flow.countersignNames = Array.from(new Set([...(flow.countersignNames || []), ...others]));
            flow.skipCountersign = false;
          }
          current.oaFlow = normalizeOaFlow(flow);
          this.db.recordOaFlowHistory(current.oaFlow);
        }
      }
    }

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

    current.pendingInteraction = null;
    const saved = this.db.upsertCase(current);
    this.db.appendLog({
      caseId,
      stage: current.checkpoint?.stage || 'intake',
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
    if (this.runningCases.has(caseId)) {
      throw new Error('该事项正在自动执行中，请稍候');
    }
    const current = this.db.getCase(caseId);
    if (!current) throw new Error(`未找到事项：${caseId}`);

    // 若用户在 OA 核对卡上微调了标题、正文全文或各级审批人员，先落盘再执行填报与发送
    if (options?.oaSubmitEdits) {
      if (options.oaSubmitEdits.oaTitle !== undefined) current.oaTitle = options.oaSubmitEdits.oaTitle;
      if (options.oaSubmitEdits.oaBody !== undefined) current.oaBody = options.oaSubmitEdits.oaBody;
      if (options.oaSubmitEdits.oaFlow) {
        const normalized = normalizeOaFlow(options.oaSubmitEdits.oaFlow);
        current.oaFlow = normalized;
        this.db.recordOaFlowHistory(normalized);
      }
      this.db.upsertCase(current);
    }

    const plan = this.getCasePlan(current);
    this.syncStageSkeleton(current, plan);

    if (current.pendingInteraction?.kind === 'rule_proposal') {
      throw new Error('请先确认当前事项的新业务规则草案，系统记录规则后再继续执行。');
    }

    const nextStage =
      options?.targetStage ||
      plan.orderedStages.find(
        (s) => current.stageStatus[s] !== 'done' && current.stageStatus[s] !== 'skipped'
      );

    if (!nextStage) {
      return {
        caseData: current,
        result: { outcome: 'completed', message: '该事项全部环节均已完成！' },
      };
    }

    this.runningCases.add(caseId);
    const prevStageStatus = current.stageStatus[nextStage];
    try {
      current.stageStatus[nextStage] = 'running';
      current.pendingInteraction = null;
      current.checkpoint = {
        stage: nextStage,
        subStep: prevStageStatus === 'awaiting_approval' ? 'resume_poll' : 'started',
        retryCount: (current.checkpoint?.retryCount || 0) + 1,
        updatedAt: new Date().toISOString(),
      };
      this.db.upsertCase(current);
      this.emit({ type: 'case_updated', caseId });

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
        submitPolicy: settings.stageSubmitPolicy[nextStage],
        log: (level, track, message, screenshotPath) => {
          this.db.appendLog({ caseId, stage: nextStage, level, track, message, screenshotPath });
          this.emit({ type: 'log', caseId, message });
        },
      };

      const forceSubmit = Boolean(options?.forceSubmitCurrentStage);
      let res: PlaybookStageResult;
      try {
        // 【防重复发起断点中继】：若 OA / 采购已处于等待审批中，点击「自动推进 / 断点续跑」直接巡检待办回流（加签/推会签/连过空节点）与已发进度，绝不重复新建模板！
        if (
          nextStage === 'oa' &&
          prevStageStatus === 'awaiting_approval' &&
          !options?.targetStage &&
          !forceSubmit
        ) {
          const pollRes = await pollOaApprovalAndExport(ctx);
          const nowIso = new Date().toISOString();
          const patch: Partial<CaseData> = {
            lastPollAt: nowIso,
            lastPollSummary: pollRes.message,
            ...(pollRes.foundInSent || pollRes.routedNextNode || pollRes.approved ? { oaSentConfirmed: true } : {}),
            ...(pollRes.addSignDone ? { oaAddSignDone: true } : {}),
            ...(pollRes.affairId ? { oaAffairId: pollRes.affairId } : {}),
            ...(pollRes.currentApprover ? { oaCurrentApprover: pollRes.currentApprover } : {}),
            ...(pollRes.stageNote ? { oaFlowStageNote: pollRes.stageNote } : {}),
            ...(pollRes.verifiedSummary
              ? {
                  stageVerification: {
                    ...(current.stageVerification || {}),
                    oa: { verified: true, summary: pollRes.verifiedSummary, verifiedAt: nowIso },
                  },
                }
              : {}),
          };
          if (pollRes.approved) {
            res = { outcome: 'completed', message: pollRes.message, updatedCase: { ...patch, oaCurrentApprover: '已结束' } };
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
          } else if (pollRes.needsManual) {
            res = { outcome: 'needs_manual_approver', message: pollRes.message, updatedCase: patch };
          } else {
            res = { outcome: 'submitted_awaiting_approval', message: pollRes.message, updatedCase: patch };
          }
        } else if (
          nextStage === 'procurement' &&
          prevStageStatus === 'awaiting_approval' &&
          !options?.targetStage &&
          !forceSubmit
        ) {
          const pollRes = await pollProcurementApprovalAndExport(ctx);
          const nowIso = new Date().toISOString();
          if (pollRes.approved) {
            res = {
              outcome: 'completed',
              message: pollRes.message,
              updatedCase: {
                lastPollAt: nowIso,
                lastPollSummary: pollRes.message,
                ...(pollRes.trackingNo ? { procurementTrackingNo: pollRes.trackingNo } : {}),
                ...(pollRes.verifiedSummary
                  ? {
                      stageVerification: {
                        ...(current.stageVerification || {}),
                        procurement: { verified: true, summary: pollRes.verifiedSummary, verifiedAt: nowIso },
                      },
                    }
                  : {}),
              },
            };
          } else if (pollRes.pdfExportFailed) {
            res = {
              outcome: 'error',
              message: pollRes.message,
              screenshotPath: pollRes.screenshotPath,
              updatedCase: {
                lastPollAt: nowIso,
                lastPollSummary: pollRes.message,
                ...(pollRes.trackingNo ? { procurementTrackingNo: pollRes.trackingNo } : {}),
              },
              teachContext: {
                system: 'procurement',
                intentKey: 'procurement.print_form',
                intentLabel: '采购系统打开打印《采购申请表》',
              },
            };
          } else {
            res = {
              outcome: 'submitted_awaiting_approval',
              message: pollRes.message,
              updatedCase: {
                lastPollAt: nowIso,
                lastPollSummary: pollRes.message,
                ...(pollRes.trackingNo ? { procurementTrackingNo: pollRes.trackingNo } : {}),
              },
            };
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

      const latest = this.db.getCase(caseId) || current;
      if (res.updatedCase) {
        Object.assign(latest, res.updatedCase);
      }

      if (res.outcome === 'completed') {
        latest.stageStatus[nextStage] = 'done';
        latest.pendingInteraction = null;
      } else if (res.outcome === 'submitted_awaiting_approval') {
        latest.stageStatus[nextStage] = 'awaiting_approval';
        latest.pendingInteraction = null;
      } else if (res.outcome === 'needs_submit_confirm') {
        latest.stageStatus[nextStage] = 'awaiting_submit_confirm';
        latest.pendingInteraction = res.pendingInteraction || null;
      } else if (res.outcome === 'needs_input') {
        latest.stageStatus[nextStage] = 'awaiting_input';
        latest.pendingInteraction = res.pendingInteraction || null;
      } else if (res.outcome === 'needs_offline_files') {
        latest.stageStatus[nextStage] = 'awaiting_offline_files';
        latest.pendingInteraction = res.pendingInteraction || null;
      } else if (res.outcome === 'needs_manual_approver') {
        latest.stageStatus[nextStage] = 'awaiting_input';
        latest.pendingInteraction = {
          id: `oa_pick_${Date.now()}`,
          caseId,
          kind: 'oa_manual_approver',
          stage: nextStage,
          title: '请在致远 OA 弹窗中确认加签/审批人员并点击确定',
          description: res.message,
          createdAt: new Date().toISOString(),
        };
      } else if (res.outcome === 'needs_captcha') {
        latest.stageStatus[nextStage] = 'awaiting_input';
        latest.pendingInteraction = {
          id: `cap_${Date.now()}`,
          caseId,
          kind: 'captcha_or_takeover',
          stage: nextStage,
          title: '请在弹出的浏览器窗口输入校验码或企业微信扫码登录',
          description: res.message,
          createdAt: new Date().toISOString(),
        };
      } else {
        latest.stageStatus[nextStage] = 'error';
        latest.pendingInteraction = buildStageErrorInteraction(
          caseId,
          nextStage,
          res.message,
          settings.ssoLoginUrl,
          res.screenshotPath,
          res.teachContext
        );
        this.db.appendLog({
          caseId,
          stage: nextStage,
          level: 'error',
          track: 'script',
          message: `${STAGE_LABELS[nextStage]} 执行受阻：${res.message}`,
          screenshotPath: res.screenshotPath,
        });
      }

      const saved = this.db.upsertCase(latest);
      this.emit({ type: 'case_updated', caseId });
      return { caseData: saved, result: res };
    } finally {
      this.runningCases.delete(caseId);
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

      for (const c of cases) {
        if (this.runningCases.has(c.id)) continue;
        const waitingStage = (['oa', 'procurement'] as WorkflowStageId[]).find(
          (s) => c.stageStatus[s] === 'awaiting_approval'
        );
        if (!waitingStage) continue;
        checked++;

        const plan = this.getCasePlan(c);
        const ctx: PlaybookContext = {
          db: this.db,
          archive: this.archive,
          session: this.session,
          agent: this.agent,
          caseData: c,
          plan,
          memory: this.db.getMemoryProfile(),
          learnedRules: this.db.listLearnedRules(),
          submitPolicy: this.db.getSettings().stageSubmitPolicy[waitingStage],
          log: (level, track, message, screenshotPath) => {
            this.db.appendLog({ caseId: c.id, stage: waitingStage, level, track, message, screenshotPath });
          },
        };

        const nowIso = new Date().toISOString();

        if (waitingStage === 'oa') {
          const res = await pollOaApprovalAndExport(ctx);
          c.lastPollAt = nowIso;
          c.lastPollSummary = res.message;
          if (res.foundInSent || res.routedNextNode || res.approved) c.oaSentConfirmed = true;
          if (res.addSignDone) c.oaAddSignDone = true;
          if (res.affairId) c.oaAffairId = res.affairId;
          if (res.currentApprover) c.oaCurrentApprover = res.currentApprover;
          if (res.stageNote) c.oaFlowStageNote = res.stageNote;
          if (res.verifiedSummary) {
            c.stageVerification = {
              ...(c.stageVerification || {}),
              oa: { verified: true, summary: res.verifiedSummary, verifiedAt: nowIso },
            };
          }
          summaries.push(`${c.shortName || c.projectName}：${res.message}`);

          if (res.approved) {
            c.stageStatus.oa = 'done';
            c.oaCurrentApprover = '已结束';
            c.pendingInteraction = null;
            this.db.upsertCase(c);
            this.db.appendLog({ caseId: c.id, stage: 'oa', level: 'success', track: 'script', message: res.message });
            advanced.push(c.id);
            this.emit({ type: 'notification', caseId: c.id, message: res.message });
            this.emit({ type: 'case_updated', caseId: c.id });
          } else if (res.pdfExportFailed) {
            c.pendingInteraction = buildStageErrorInteraction(
              c.id,
              'oa',
              res.message,
              this.db.getSettings().ssoLoginUrl,
              res.screenshotPath,
              {
                system: 'oa',
                intentKey: 'oa.open_print_form',
                intentLabel: '致远 OA 完结单打开打印预览页',
              }
            );
            this.db.upsertCase(c);
            this.db.appendLog({
              caseId: c.id,
              stage: 'oa',
              level: 'error',
              track: 'script',
              message: res.message,
              screenshotPath: res.screenshotPath,
            });
            this.emit({ type: 'notification', caseId: c.id, message: res.message });
            this.emit({ type: 'case_updated', caseId: c.id });
          } else if (res.needsManual) {
            c.pendingInteraction = {
              id: `oa_poll_pick_${Date.now()}`,
              caseId: c.id,
              kind: 'oa_manual_approver',
              stage: 'oa',
              title: '回流待办需您确认加签/下一节点人员',
              description: res.message,
              createdAt: nowIso,
            };
            this.db.upsertCase(c);
            this.db.appendLog({ caseId: c.id, stage: 'oa', level: 'warn', track: 'script', message: res.message });
            this.emit({ type: 'notification', caseId: c.id, message: res.message });
            this.emit({ type: 'case_updated', caseId: c.id });
          } else if (res.routedNextNode) {
            c.pendingInteraction = null;
            this.db.upsertCase(c);
            this.db.appendLog({ caseId: c.id, stage: 'oa', level: 'success', track: 'script', message: res.message });
            this.emit({ type: 'notification', caseId: c.id, message: res.message });
            this.emit({ type: 'case_updated', caseId: c.id });
          } else {
            this.db.upsertCase(c);
            this.emit({ type: 'case_updated', caseId: c.id });
          }
        } else if (waitingStage === 'procurement') {
          const res = await pollProcurementApprovalAndExport(ctx);
          c.lastPollAt = nowIso;
          c.lastPollSummary = res.message;
          if (res.trackingNo) c.procurementTrackingNo = res.trackingNo;
          if (res.verifiedSummary) {
            c.stageVerification = {
              ...(c.stageVerification || {}),
              procurement: { verified: true, summary: res.verifiedSummary, verifiedAt: nowIso },
            };
          }
          summaries.push(`${c.shortName || c.projectName}：${res.message}`);

          if (res.approved) {
            c.stageStatus.procurement = 'done';
            c.pendingInteraction = null;
            this.db.upsertCase(c);
            this.db.appendLog({
              caseId: c.id,
              stage: 'procurement',
              level: 'success',
              track: 'script',
              message: res.message,
            });
            advanced.push(c.id);
            this.emit({ type: 'notification', caseId: c.id, message: res.message });
            this.emit({ type: 'case_updated', caseId: c.id });
          } else if (res.pdfExportFailed) {
            c.pendingInteraction = buildStageErrorInteraction(
              c.id,
              'procurement',
              res.message,
              this.db.getSettings().ssoLoginUrl,
              res.screenshotPath,
              {
                system: 'procurement',
                intentKey: 'procurement.print_form',
                intentLabel: '采购系统打开打印《采购申请表》',
              }
            );
            this.db.upsertCase(c);
            this.db.appendLog({
              caseId: c.id,
              stage: 'procurement',
              level: 'error',
              track: 'script',
              message: res.message,
              screenshotPath: res.screenshotPath,
            });
            this.emit({ type: 'notification', caseId: c.id, message: res.message });
            this.emit({ type: 'case_updated', caseId: c.id });
          } else {
            this.db.upsertCase(c);
            this.emit({ type: 'case_updated', caseId: c.id });
          }
        }
      }

      return { checked, advanced, summaries };
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * 重新抓取并经过正文质检导出 OA / 采购归档 PDF（便于一键替换历史未加载完的灰屏 PDF）
   */
  async reexportStagePdf(
    caseId: string,
    stage: 'oa' | 'procurement'
  ): Promise<{ ok: boolean; message: string }> {
    if (this.runningCases.has(caseId)) {
      return { ok: false, message: '该事项正在执行中，请稍候再试' };
    }
    const current = this.db.getCase(caseId);
    if (!current) return { ok: false, message: '未找到该事项' };

    this.runningCases.add(caseId);
    try {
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
        log: (level, track, message, screenshotPath) => {
          this.db.appendLog({ caseId, stage, level, track, message, screenshotPath });
          this.emit({ type: 'log', caseId, message });
        },
      };

      const nowIso = new Date().toISOString();
      if (stage === 'oa') {
        const res = await pollOaApprovalAndExport(ctx);
        current.lastPollAt = nowIso;
        current.lastPollSummary = res.message;
        if (res.affairId) current.oaAffairId = res.affairId;
        if (res.approved) {
          current.stageStatus.oa = 'done';
          current.oaCurrentApprover = '已结束';
          current.pendingInteraction = null;
          if (res.verifiedSummary) {
            current.stageVerification = {
              ...(current.stageVerification || {}),
              oa: { verified: true, summary: res.verifiedSummary, verifiedAt: nowIso },
            };
          }
          this.db.upsertCase(current);
          this.db.appendLog({ caseId, stage: 'oa', level: 'success', track: 'script', message: `重新导出归档成功：${res.message}` });
          this.emit({ type: 'case_updated', caseId });
          return { ok: true, message: res.message };
        }
        this.db.upsertCase(current);
        this.emit({ type: 'case_updated', caseId });
        return { ok: false, message: res.message };
      } else {
        const res = await pollProcurementApprovalAndExport(ctx);
        current.lastPollAt = nowIso;
        current.lastPollSummary = res.message;
        if (res.trackingNo) current.procurementTrackingNo = res.trackingNo;
        if (res.approved) {
          current.stageStatus.procurement = 'done';
          current.pendingInteraction = null;
          if (res.verifiedSummary) {
            current.stageVerification = {
              ...(current.stageVerification || {}),
              procurement: { verified: true, summary: res.verifiedSummary, verifiedAt: nowIso },
            };
          }
          this.db.upsertCase(current);
          this.db.appendLog({ caseId, stage: 'procurement', level: 'success', track: 'script', message: `重新导出归档成功：${res.message}` });
          this.emit({ type: 'case_updated', caseId });
          return { ok: true, message: res.message };
        }
        this.db.upsertCase(current);
        this.emit({ type: 'case_updated', caseId });
        return { ok: false, message: res.message };
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      this.runningCases.delete(caseId);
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
