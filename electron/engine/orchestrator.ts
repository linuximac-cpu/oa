import {
  CaseData,
  compileRuleFromUserConfirmation,
  createEmptyCase,
  EnhancedWorkflowPlan,
  evaluateWorkflowWithRules,
  inferBudgetTier,
  LearnedBusinessRule,
  PendingInteraction,
  RuleConfirmationInput,
  STAGE_LABELS,
  WorkflowStageId,
} from '../../packages/core';
import { IntakeParseInput, IntakeParseResult, QwenClient } from '../llm/qwenClient';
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

/**
 * 全流程状态机协调器（WorkflowOrchestrator）：
 * 串联「需求智能解析 → 规则缺口/1万以上新规则自学习 → 五环节自动执行与断点续跑 → 分级静默提交 → 审批定时巡检」。
 */
export class WorkflowOrchestrator {
  private pollTimer: NodeJS.Timeout | null = null;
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

  startApprovalPolling(): void {
    this.stopApprovalPolling();
    const settings = this.db.getSettings();
    const ms = Math.max(1, settings.pollApprovalMinutes || 20) * 60 * 1000;
    this.pollTimer = setInterval(() => {
      void this.pollAllWaitingApprovals();
    }, ms);
    this.pollTimer.unref?.();
  }

  stopApprovalPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getCasePlan(caseData: CaseData): EnhancedWorkflowPlan {
    return evaluateWorkflowWithRules(caseData, this.db.listLearnedRules());
  }

  /**
   * 入口：新人一句话 + 采购明细/图片 + 资金渠道 → 生成结构化事项与路线图，
   * 若命中 >=1万 等未覆盖规则缺口，自动弹出《新业务规则确认/学习卡》。
   */
  async createCaseFromIntake(input: Omit<IntakeParseInput, 'memoryProfile' | 'learnedRules'> & {
    fundingCardId?: string;
    attachmentPaths?: string[];
  }): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan; intake: IntakeParseResult }> {
    const memory = this.db.getMemoryProfile();
    const learnedRules = this.db.listLearnedRules();
    const intake = await this.qwen.parseIntakeRequest({
      ...input,
      memoryProfile: memory,
      learnedRules,
    });

    const total = intake.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
    const created = createEmptyCase({
      rawUserRequest: input.userRequest,
      projectName: intake.projectName,
      shortName: intake.shortName,
      isOwnDeptFunding: intake.isOwnDeptFunding,
      fundingSource: intake.fundingSource,
      fundingCardId: input.fundingCardId,
      applyReason: intake.applyReason,
      projectUsage: intake.projectUsage,
      applicantName: memory.applicantName,
      applicantPhone: memory.applicantPhone,
      applicantDept: memory.applicantDept,
      oaTitle: intake.oaTitle,
      oaBody: intake.oaBody,
      supplierName: intake.supplierName,
      supplierContact: intake.supplierContact,
      supplierPhone: intake.supplierPhone,
      reviewerName: memory.reviewers[0] || '',
      items: intake.items,
      budgetTier: inferBudgetTier(total),
    });

    const plan = evaluateWorkflowWithRules(created, learnedRules);
    this.syncStageSkeleton(created, plan);

    // 优先检测 1 万以上等未记录的校内规则缺口，推送给用户确认并沉淀入规则库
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
    } else if (intake.missingQuestions.some((q) => q.required)) {
      created.pendingInteraction = {
        id: `intake_q_${Date.now()}`,
        caseId: created.id,
        kind: 'missing_field',
        stage: 'intake',
        title: '有几项关键信息确认后即可全自动办理',
        description: intake.aiSummary,
        questions: intake.missingQuestions,
        createdAt: new Date().toISOString(),
      };
    }

    const saved = this.db.upsertCase(created);
    this.archive.ensureCaseArchiveDir(saved);

    // 自动导入用户在新建页拖入的报价单/发票/纪要等前置文件
    for (const filePath of input.attachmentPaths || []) {
      await this.archive.importExternalFile(saved, filePath).catch(() => {});
    }

    this.db.appendLog({
      caseId: saved.id,
      stage: 'intake',
      level: 'success',
      track: intake.usedLlm ? 'ai' : 'rule',
      message: `${intake.aiSummary}；自动判定路线：${plan.branchLabel}（预算档位：${plan.procurementEntryLabel}）`,
    });

    const finalCase = this.db.getCase(saved.id) || saved;
    this.emit({ type: 'case_updated', caseId: finalCase.id });
    return { caseData: finalCase, plan, intake };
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

  /**
   * 用户确认「1万以上新业务规则草案」：立即编译沉淀至校内业务规则库，重算当前事项路线图！
   */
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

    // 如果未写入全局规则库，也将临时规则应用到本次评估中
    const effectiveRules = confirmation.saveToRuleBook
      ? this.db.listLearnedRules()
      : [...this.db.listLearnedRules(), compiled];

    if (confirmation.requireOa === true && current.isOwnDeptFunding) {
      // 保留 isOwnDeptFunding 真实属性，由 rule.effects.requireOa 驱动 OA
    }
    const plan = evaluateWorkflowWithRules(current, effectiveRules);
    current.pendingInteraction = null;
    this.syncStageSkeleton(current, plan);
    const updated = this.db.upsertCase(current);
    this.emit({ type: 'case_updated', caseId });
    return { caseData: updated, plan, savedRule };
  }

  /**
   * 用户回答机器人的「缺项反问卡片」，自动更新事项并同步沉淀到个人常用记忆库
   */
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
    }

    // 同步沉淀常用信息到个人记忆库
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

  /**
   * 推进事项执行下一个待办环节（支持从断点自动续跑）
   */
  async advanceCase(caseId: string, options?: { forceSubmitCurrentStage?: boolean; targetStage?: WorkflowStageId }): Promise<{
    caseData: CaseData;
    result: PlaybookStageResult;
  }> {
    if (this.runningCases.has(caseId)) {
      throw new Error('该事项正在自动执行中，请稍候');
    }
    const current = this.db.getCase(caseId);
    if (!current) throw new Error(`未找到事项：${caseId}`);

    const plan = this.getCasePlan(current);
    this.syncStageSkeleton(current, plan);

    if (current.pendingInteraction?.kind === 'rule_proposal') {
      throw new Error('请先确认当前事项的新业务规则草案，系统记录规则后再继续执行。');
    }

    const nextStage =
      options?.targetStage ||
      plan.orderedStages.find(
        (s) =>
          current.stageStatus[s] !== 'done' &&
          current.stageStatus[s] !== 'skipped'
      );

    if (!nextStage) {
      return {
        caseData: current,
        result: { outcome: 'completed', message: '该事项全部环节均已完成！' },
      };
    }

    this.runningCases.add(caseId);
    try {
      current.stageStatus[nextStage] = 'running';
      current.pendingInteraction = null;
      current.checkpoint = {
        stage: nextStage,
        subStep: 'started',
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
      if (nextStage === 'oa') res = await runOaPlaybook(ctx, forceSubmit);
      else if (nextStage === 'procurement') res = await runProcurementPlaybook(ctx, forceSubmit);
      else if (nextStage === 'asset') res = await runAssetPlaybook(ctx, forceSubmit);
      else if (nextStage === 'acceptance') res = await runAcceptancePlaybook(ctx, forceSubmit);
      else res = await runFinancePlaybook(ctx, forceSubmit);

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
      } else if (res.outcome === 'needs_captcha') {
        latest.stageStatus[nextStage] = 'awaiting_input';
        latest.pendingInteraction = {
          id: `cap_${Date.now()}`,
          caseId,
          kind: 'captcha_or_takeover',
          stage: nextStage,
          title: '请在弹出的浏览器窗口完成登录/验证',
          description: res.message,
          createdAt: new Date().toISOString(),
        };
      } else {
        latest.stageStatus[nextStage] = 'error';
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

  /**
   * 后台定时巡检所有处于「等待领导审批」的事项，一旦批完自动导出 PDF 归档并置为完成
   */
  async pollAllWaitingApprovals(): Promise<{ checked: number; advanced: string[] }> {
    const cases = this.db.listCases();
    let checked = 0;
    const advanced: string[] = [];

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

      if (waitingStage === 'oa') {
        const res = await pollOaApprovalAndExport(ctx);
        if (res.approved) {
          c.stageStatus.oa = 'done';
          this.db.upsertCase(c);
          this.db.appendLog({ caseId: c.id, stage: 'oa', level: 'success', track: 'script', message: res.message });
          advanced.push(c.id);
          this.emit({ type: 'notification', caseId: c.id, message: res.message });
          this.emit({ type: 'case_updated', caseId: c.id });
        }
      } else if (waitingStage === 'procurement') {
        const res = await pollProcurementApprovalAndExport(ctx);
        if (res.approved) {
          c.stageStatus.procurement = 'done';
          if (res.trackingNo) c.procurementTrackingNo = res.trackingNo;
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
        }
      }
    }

    return { checked, advanced };
  }
}
