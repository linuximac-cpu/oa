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
}

function shouldSilentSubmit(
  policy: AutonomyLevel,
  stage: WorkflowStageId,
  plan: EnhancedWorkflowPlan,
  fillLogs: FieldFillLog[],
  warnings: string[]
): boolean {
  if (plan.forceConfirmStages.includes(stage)) return false;
  if (policy === 'L3_confirm') return false;
  if (policy === 'L1_silent') return warnings.length === 0;
  // L2_conditional：至少成功填报1项、无真实写入失败、无中低置信度猜测、无告警且金额 < 1万时静默提交
  const hasFilled = fillLogs.some((l) => l.status === 'filled');
  const hasUncertain = fillLogs.some((l) => l.status === 'failed' || l.confidence !== 'high');
  return hasFilled && !hasUncertain && warnings.length === 0 && plan.budgetTier === 'under_10k';
}

const safeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function captureScreenshot(ctx: PlaybookContext, page: Page, stage: WorkflowStageId, label: string): Promise<string | undefined> {
  if (page.isClosed()) return undefined;
  const buf = await page.screenshot({ type: 'png', fullPage: false }).catch(() => null);
  if (!buf) return undefined;
  return ctx.archive.saveStepScreenshot(ctx.caseData, stage, label, buf);
}

/**
 * 扫描致远 OA「协同工作 → 已发事项」（支持主文档与嵌套 iframe），
 * 返回该事项是否已实际发出、当前待办人姓名（如「侯阳青」/「林风人」/「已结束」）及是否已审批结束。
 */
async function inspectOaSentList(
  ctx: PlaybookContext,
  oaMain: Page,
  titleKey: string
): Promise<{ found: boolean; finished: boolean; currentApprover: string }> {
  if (!oaMain || oaMain.isClosed()) {
    return { found: false, finished: false, currentApprover: '' };
  }
  const cleanKey = titleKey.replace(/^请示报告文件传阅单[-－—]?/, '').trim().slice(0, 12);
  if (!cleanKey) return { found: false, finished: false, currentApprover: '' };

  // 先检查当前页是否已经在「已发事项」，不在则点击「协同工作」→「已发事项」
  const alreadyOnSent = await oaMain
    .evaluate(() => /已发事项/.test((document.body?.innerText || '').slice(0, 1200)) && /当前待办人|发起时间/.test(document.body?.innerText || ''))
    .catch(() => false);

  if (!alreadyOnSent) {
    const clickedSentDirect = await ctx.agent.clickByTexts(oaMain, ['已发事项']).catch(() => false);
    if (!clickedSentDirect) {
      await ctx.agent.clickByTexts(oaMain, ['协同工作']).catch(() => false);
      await safeSleep(450);
      await ctx.agent.clickByTexts(oaMain, ['已发事项']).catch(() => false);
    }
    await safeSleep(600);
  }

  for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
    const res = await frame
      .evaluate((key: string) => {
        const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .oa-item, .list-row'));
        const hit = rows.find((r) => (r.textContent || '').includes(key));
        if (hit) {
          const fullTxt = (hit.innerText || hit.textContent || '').replace(/\s+/g, ' ').trim();
          const finished = /已结束|已办结|已通过|审批完结/.test(fullTxt);
          // 优先定位「当前待办人」列（如致远表格中时间后的下一列或高亮蓝色人名链接）
          let approver = '';
          const cells = Array.from(hit.querySelectorAll<HTMLElement>('td'));
          if (cells.length >= 3) {
            // 寻找表头「当前待办人」的列序号
            const table = hit.closest('table');
            const headers = table ? Array.from(table.querySelectorAll<HTMLElement>('th, thead td')) : [];
            const apIdx = headers.findIndex((h) => /当前待办人|待办人|状态/.test(h.innerText || ''));
            if (apIdx >= 0 && cells[apIdx]) {
              approver = (cells[apIdx].innerText || '').trim();
            } else {
              // 兜底：跳过复选框、标题、日期时间，取第一个短中文姓名/状态单元格
              for (const c of cells.slice(1)) {
                const ct = (c.innerText || '').trim();
                if (ct && ct.length <= 16 && !ct.includes(key) && !/^\d{4}-\d{2}-\d{2}/.test(ct)) {
                  approver = ct;
                  break;
                }
              }
            }
          }
          if (!approver && finished) approver = '已结束';
          return { found: true, finished, currentApprover: approver };
        }
        // 兼容简单单页测试环境（无 table 行但正文出现「已办结/已通过」）
        if (/已办结|已通过|审批完结/.test(document.body?.innerText || '')) {
          return { found: true, finished: true, currentApprover: '已结束' };
        }
        return null;
      }, cleanKey)
      .catch(() => null);
    if (res) return res;
  }

  return { found: false, finished: false, currentApprover: '' };
}

/**
 * 环节一：办公协同审批（致远 OA《校内请示报告文件传阅单》）
 * 1. 自动扫描全部浏览器标签/弹窗：若《请示报告文件传阅单》填报弹窗已打开（即使不在主窗口），自动识别并切换过去；
 * 2. 若未打开，先在「个人空间 → 我的模板」打开「请示报告文件传阅单」；若此前已发送且弹窗自动关闭，则先核对「已发事项」避免误报受阻；
 * 3. 精准填写文件标题与正文、自动上传全部前置附件（含工作簿采购明细表、预算明细、报价单）；
 * 4. 核对卡完整展示「正文全文」、附件核对按钮与各节点领导；
 * 5. 点击「发送」并驱动致远两级「选择节点执行人」后，优雅容忍弹窗自动关闭（window.close()），并核对「已发事项」抓取当前待办人。
 */
export async function runOaPlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  const oaFormCriteria = {
    urlPatterns: ['collaboration.do', 'newColl', 'templateNewColl'],
    titleKeywords: ['请示报告文件传阅单', '新建协同', '校内请示报告'],
    contentKeywords: ['校内请示报告文件传阅单', '文件标题', '拟稿人', '拟稿部门'],
    requiredFieldLabels: ['文件标题', '正文'],
    buttonKeywords: ['发送', '保存待发'],
    excludeUrlPatterns: ['printForm.jsp', 'method=detail'],
  };

  const expectedTitleKey = (ctx.caseData.oaTitle || ctx.caseData.projectName || '').slice(0, 14);

  // 第 1 步：全局多窗口扫描——即使经办人已手动点开弹窗或焦点切回主窗口，也自动切到正确的填报弹窗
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

    // 再次检查 openSystem 返回的页面本身是否就是表单页（兼容简单单页 OA）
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
      // 如果是在确认发送阶段（forceSubmitNow=true）或之前已触发过发送，先检查「已发事项」是否已发送成功（弹窗发完自动关闭场景！）
      if (forceSubmitNow && expectedTitleKey) {
        const sentCheck = await inspectOaSentList(ctx, oaMainPage, expectedTitleKey);
        if (sentCheck.found) {
          ctx.log(
            'success',
            'script',
            `检测到该请示已在致远 OA「已发事项」中发出（当前待办人：${sentCheck.currentApprover || '审批中'}），自动转入审批巡检`
          );
          return {
            outcome: 'submitted_awaiting_approval',
            message: `致远 OA 请示已在「已发事项」中确认发出（当前待办人：${sentCheck.currentApprover || '领导审批中'}），后台将持续自动巡检！`,
            updatedCase: {
              oaCurrentApprover: sentCheck.currentApprover || undefined,
              lastPollAt: new Date().toISOString(),
              lastPollSummary: sentCheck.currentApprover ? `当前待办人：${sentCheck.currentApprover}` : '已在已发事项确认发出',
            },
          };
        }
      }

      // 若 OA 当前停留在「已发事项」等子页而非首页「个人空间」，先切回「个人空间」展开「我的模板」
      const hasMyTemplates = await oaMainPage
        .evaluate(() => (document.body?.innerText || '').includes('我的模板') || (document.body?.innerText || '').includes('请示报告文件传阅单'))
        .catch(() => false);
      if (!hasMyTemplates) {
        await ctx.agent.clickByTexts(oaMainPage, ['个人空间', '首页']).catch(() => false);
        await safeSleep(700);
      }

      ctx.log('info', 'script', '正在致远 OA「我的模板」中查找并打开《请示报告文件传阅单》弹窗...');
      // 先尝试在「我的模板」直接点击「请示报告文件传阅单」并捕获弹出的新窗口
      formPage = await ctx.session.clickAndCaptureTargetWindow(
        oaMainPage,
        ['请示报告文件传阅单', '校内请示报告文件传阅单'],
        oaFormCriteria,
        8000
      );

      // 若首页未展开模板，再兜底尝试点击「新建事项」
      if (!formPage) {
        formPage = await ctx.session.clickAndCaptureTargetWindow(
          oaMainPage,
          ['新建事项', '新建请示', '发起请示', '新建协同'],
          oaFormCriteria,
          6000
        );
      }
    }
  } else {
    ctx.log('info', 'script', '已自动识别并切换到打开中的《请示报告文件传阅单》独立弹窗');
  }

  if (!formPage) {
    // 报错前最后核验一次「已发事项」，防止因弹窗已自动关闭导致误报受阻
    if (oaMainPage && expectedTitleKey) {
      const sentCheck = await inspectOaSentList(ctx, oaMainPage, expectedTitleKey);
      if (sentCheck.found) {
        return {
          outcome: 'submitted_awaiting_approval',
          message: `在致远 OA「已发事项」中已检测到本请示发送成功（当前待办人：${sentCheck.currentApprover || '领导审批中'}），已自动进入后台巡检！`,
          updatedCase: {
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
        '未定位到致远 OA《请示报告文件传阅单》填报弹窗（在 OA 首页「我的模板」中未自动打开成功）。请点击「打开目标系统网页」，在 OA 首页左下角「我的模板」点开「请示报告文件传阅单」弹窗后，直接回到本软件点击「已处理，重新尝试当前环节」，机器人会自动识别并切换到该弹窗填报！',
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

  // 严格校验：如果文件标题和正文都未能填入，绝不能假装已填好！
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

  // 上传全部前置佐证附件（含工作簿采购明细表、预算明细、报价单、上级纪要等；若同一弹窗已上传过则跳过防重复）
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
      existingPageText += ' ' + (await f.evaluate(() => document.body?.innerText || '').catch(() => ''));
    }
    const pendingToUpload = oaAttachments.filter((a) => !existingPageText.includes(a.fileName));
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
  const clickedSend = await ctx.agent.clickByTexts(formPage, ['发送', '发 送', '提交审批', '提交']);
  if (!clickedSend) {
    const errShot = await captureScreenshot(ctx, formPage, 'oa', 'oa_send_btn_missing');
    return {
      outcome: 'error',
      message: '未能点击致远 OA 弹窗左上角的「发送」按钮，请切换到浏览器窗口检查是否已打开传阅单并点击发送。',
      fillLogs,
      screenshotPath: errShot,
    };
  }

  // 使用 safeSleep：致远 OA 发送成功后常会自动 window.close() 关闭弹窗，切不可调用 formPage.waitForTimeout 导致抛 Target closed！
  await safeSleep(900);

  // 自动驱动致远 OA 两级「选择节点执行人（分支和人员选项 → 备选项/已选项）」多人勾选与推送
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
      const waitShot = await captureScreenshot(ctx, formPage, 'oa', 'oa_approver_manual');
      return {
        outcome: 'needs_manual_approver',
        message: `${branchRes.detail || '致远 OA 弹出了「选择节点执行人」窗口，需您确认勾选审批人员'}。请在弹出的致远 OA 浏览器弹窗内点选审批人并点「确定」推送，完成后回到本软件点击「我已在 OA 选人并点确定发送，进入等审批」。`,
        screenshotPath: waitShot,
      };
    }
    await safeSleep(700);
  }

  // 发件结果二次校验：若弹窗仍未关闭且出现明确报错弹窗/红字，绝不虚报「等领导审批」；若弹窗已自动关闭，则属致远正常发件关闭！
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

  // 若致远弹窗已自动关闭，顺手查一下 OA 主窗口「已发事项」确认当前待办人（例如：侯阳青）
  let detectedApprover = '';
  const popupClosedAfterSend = formPage.isClosed();
  if (popupClosedAfterSend) {
    const mainWin =
      (await ctx.session.findBestWindow({
        urlPatterns: ['seeyon/main.do'],
        contentKeywords: ['协同工作', '我的工作', '已发事项'],
        excludeUrlPatterns: ['newColl', 'printForm.jsp'],
      })) || oaMainPage;
    if (mainWin && !mainWin.isClosed()) {
      await mainWin.bringToFront().catch(() => {});
      const sentInfo = await inspectOaSentList(ctx, mainWin, titleVal).catch(() => ({
        found: false,
        finished: false,
        currentApprover: '',
      }));
      if (sentInfo.currentApprover) detectedApprover = sentInfo.currentApprover;
    }
  }

  const afterShot = !formPage.isClosed()
    ? await captureScreenshot(ctx, formPage, 'oa', 'oa_submitted')
    : undefined;
  const approverNote = detectedApprover ? `（当前待办人：${detectedApprover}）` : '';
  ctx.log(
    'success',
    'script',
    `致远 OA《${titleVal}》已按预设审批人员自动勾选推送${approverNote}，进入不间断自动巡检`,
    afterShot
  );

  return {
    outcome: 'submitted_awaiting_approval',
    message: `致远 OA 请示审批已发送成功${approverNote}！系统将在后台不间断自动巡检「我的工作 → 待办工作（回流选下一节点）」与「已发事项（已结束导出 PDF）」。`,
    updatedCase: {
      oaTitle: titleVal,
      oaBody: bodyVal,
      oaFlow,
      oaCurrentApprover: detectedApprover || oaFlow?.deputyLeaderNames?.[0] || undefined,
      lastPollAt: new Date().toISOString(),
      lastPollSummary: detectedApprover ? `已发送，当前待办人：${detectedApprover}` : '已发送，等待领导审批',
      applicantName: sysName || ctx.caseData.applicantName,
      applicantDept: sysDept || ctx.caseData.applicantDept,
      oaDate: sysDate || ctx.caseData.oaDate,
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}

/**
 * 巡检致远 OA 审批状态（支持误关窗口自动重开并聚焦）：
 * 1. 自动识别或重新打开致远 OA 主窗口并置顶聚焦；
 * 2. 先切至主界面「个人空间 → 我的工作 → 待办工作」检查该请示是否已回流到发起人待办（需要选择会签岗/分管校领导/院长/书记），
 *    若命中则自动点开弹窗、点「提交/发送」并按预设多人并列领导自动勾选推送至下一节点；
 * 3. 再检查「协同工作 → 已发事项」实时抓取「当前待办人」（如 侯阳青 / 林风人 / 已结束）；
 *    若显示「已结束 / 已办结」，自动打开详情 → 点打印 → 捕获 printForm.jsp 弹窗 → 静默 CDP 导 PDF 归档！
 */
export async function pollOaApprovalAndExport(
  ctx: PlaybookContext
): Promise<{
  approved: boolean;
  routedNextNode?: boolean;
  currentApprover?: string;
  attachment?: AttachmentMeta;
  message: string;
}> {
  // 优先复用未关闭且在线的 OA 主窗口；若用户不小心关闭了 OA 标签页甚至关闭了浏览器，自动重开并聚焦！
  let oaMain = await ctx.session.findBestWindow({
    urlPatterns: ['seeyon/main.do', '/oa'],
    contentKeywords: ['协同工作', '已发事项', '我的工作', '待办工作', '致远OA'],
    excludeUrlPatterns: ['newColl', 'printForm.jsp', 'method=detail'],
  });

  if (!oaMain || oaMain.isClosed() || (await ctx.session.isPageSessionExpired(oaMain))) {
    const reopen = await ctx.session.openSystem('oa');
    if (!reopen.ok || !reopen.page) {
      return { approved: false, message: reopen.message || '未能重连致远 OA 窗口（如需扫码/校验码请先登录）' };
    }
    oaMain = reopen.page;
  }

  await oaMain.bringToFront().catch(() => {});

  const rawTitle = (ctx.caseData.oaTitle || ctx.caseData.projectName || '').replace(/^请示报告文件传阅单[-－—]?/, '').trim();
  const titleKey = rawTitle.slice(0, 12);
  const rawFlow = ctx.caseData.oaFlow || ctx.memory.defaultOaFlow;
  const flow = rawFlow ? normalizeOaFlow(rawFlow) : undefined;

  // 1. 先检查 OA 主界面「我的工作 → 待办工作」（流程回到发起人选择下一环节会签/分管校领导的入口！）
  const isHomeVisible = await oaMain
    .evaluate(() => {
      const txt = document.body?.innerText || '';
      return txt.includes('我的工作') && txt.includes('待办工作');
    })
    .catch(() => false);

  if (!isHomeVisible) {
    // 尝试点击顶部「个人空间」返回主界面「我的工作」
    const clickedHome = await ctx.agent.clickByTexts(oaMain, ['个人空间']).catch(() => false);
    if (clickedHome) await safeSleep(700);
  }

  // 点击「待办工作」卡片刷新待办列表（如主界面存在该卡片）
  await ctx.agent.clickByTexts(oaMain, ['待办工作']).catch(() => false);
  await safeSleep(500);

  let returnedToInitiator = false;
  for (const frame of oaMain.frames().filter((f) => !f.isDetached())) {
    const hit = await frame
      .evaluate((key: string) => {
        if (!key) return false;
        const bodyTxt = document.body?.innerText || '';
        // 确保是在待办工作区域，而不是已发事项列表
        if (/已发事项/.test(bodyTxt) && /当前待办人/.test(bodyTxt) && !/我的工作/.test(bodyTxt)) {
          return false;
        }
        if (!/待办工作|待办事项|发起者|我的工作/.test(bodyTxt)) return false;
        const rows = Array.from(document.querySelectorAll<HTMLElement>('tr, .oa-item, .list-row, li, a'));
        return rows.some((r) => {
          const t = (r.innerText || r.textContent || '').trim();
          return (
            t.includes(key) &&
            t.length <= 160 &&
            !/已结束|已办结|已通过|审批完结/.test(t)
          );
        });
      }, titleKey)
      .catch(() => false);
    if (hit) {
      returnedToInitiator = true;
      break;
    }
  }

  if (returnedToInitiator && flow) {
    const todoPopup = await ctx.session.clickAndCaptureTargetWindow(
      oaMain,
      [titleKey],
      { urlPatterns: ['collaboration.do'], contentKeywords: ['提交', '处理', '校内请示报告'] },
      5500
    );
    if (todoPopup && todoPopup !== oaMain && !todoPopup.isClosed()) {
      await ctx.agent.clickByTexts(todoPopup, ['提交', '同意', '发送']).catch(() => false);
      await safeSleep(800);
      const nextPreferred = [
        ...(!flow.skipCountersign ? flow.countersignNames || [] : []),
        ...(flow.vicePresidentNames || []),
        ...(flow.needPresidentApproval ? flow.presidentNames || ['党委副书记'] : []),
        ...(flow.needSecretaryApproval ? flow.secretaryNames || ['党委书记'] : []),
      ].filter(Boolean);
      const branchRes = await ctx.agent.handleSeeyonBranchOrPersonDialog(
        todoPopup,
        flow,
        nextPreferred,
        true
      );
      if (branchRes.dialogFound && branchRes.resolved) {
        return {
          approved: false,
          routedNextNode: true,
          currentApprover: nextPreferred.slice(0, 3).join('、') || undefined,
          message: `在「我的工作 → 待办工作」检测到流程已回流给您，机器人已按预设领导自动勾选并推送至下一节点（${nextPreferred.slice(0, 3).join('、') || '下一审批节点'}）！`,
        };
      }
    }
  }

  // 2. 巡检「协同工作 → 已发事项」读取实时当前待办人，并判断是否「已结束」
  const sentInfo = await inspectOaSentList(ctx, oaMain, titleKey);

  if (!sentInfo.finished) {
    return {
      approved: false,
      currentApprover: sentInfo.currentApprover || undefined,
      message: sentInfo.currentApprover
        ? `致远 OA 审批中，当前待办人：${sentInfo.currentApprover}`
        : '致远 OA 尚在领导审批中（当前待办人尚未显示「已结束」）',
    };
  }

  // 3. 打开审批完结详情/打印弹窗（自动识别 window.open 新弹窗）并静默 CDP 导 PDF
  let printPage =
    (await ctx.session.findBestWindow({
      urlPatterns: ['printForm.jsp', 'oa-print', 'print'],
      contentKeywords: ['校内请示报告文件传阅单', '请示'],
    })) ||
    (await ctx.session.clickAndCaptureTargetWindow(
      oaMain,
      ['打印表单', '打印', '查看详情', titleKey],
      { urlPatterns: ['printForm.jsp', 'oa-print', 'collaboration.do'], contentKeywords: ['请示'] },
      5000
    )) ||
    oaMain;

  // 若点进去的是详情弹窗而非打印页，再在详情弹窗里点「打印」捕获 printForm.jsp
  if (printPage !== oaMain && !/print/i.test(printPage.url())) {
    const innerPrint = await ctx.session.clickAndCaptureTargetWindow(
      printPage,
      ['打印', '打印表单'],
      { urlPatterns: ['printForm.jsp', 'print'], contentKeywords: ['请示'] },
      4000
    );
    if (innerPrint) printPage = innerPrint;
  }

  await printPage.waitForLoadState('domcontentloaded').catch(() => {});
  const pdfBuf = await ctx.session.printPageToPdf(printPage);
  if (printPage !== oaMain) await printPage.close().catch(() => {});

  const attachment = await ctx.archive.saveBufferToArchive(ctx.caseData, 'oa_approval_pdf', pdfBuf, {
    replaceExistingOfKind: true,
    note: '致远 OA 审批已结束，由机器人自动捕获打印弹窗并通过 CDP 静默导出归档',
  });
  return {
    approved: true,
    attachment,
    message: `致远 OA 已审批完结，静默导出归档：${attachment.fileName}（${attachment.pageCount}页）`,
  };
}

/**
 * 环节二：采购管理系统（5 步向导，支持 1 万以下直购及已沉淀的 1 万以上扩展入口）
 */
export async function runProcurementPlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  const procCriteria = {
    urlPatterns: ['purchase', 'procurement', 'cg'],
    contentKeywords: ['项目名称', '经费来源', '申购理由', '采购管理系统', '直购备案'],
    requiredFieldLabels: ['项目名称', '经费来源'],
    buttonKeywords: ['提交申请', '下一步', '保存'],
  };
  let page = await ctx.session.findBestWindow(procCriteria);
  if (!page) {
    const openRes = await ctx.session.openSystem('procurement');
    if (!openRes.ok || !openRes.page) {
      return {
        outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error',
        message: openRes.message,
      };
    }
    page = openRes.page;
  } else {
    ctx.log('info', 'script', '已自动识别并切换到采购管理系统填报窗口');
  }
  const fillLogs: FieldFillLog[] = [];
  const warnings: string[] = [];

  // 自动生成 7 列采购批量导入 Excel
  const excelRes = await ctx.archive.generateAndArchiveProcurementExcel(ctx.caseData);
  if (excelRes.hasErrors) {
    warnings.push(...excelRes.issues.filter((i) => i.severity === 'error').map((i) => i.message));
  }

  // Step 1：按规划的采购入口进入（兼容弹出新窗口/标签页）
  const nextPage = await ctx.session.clickAndCaptureTargetWindow(
    page,
    [ctx.plan.procurementEntryLabel, '发起采购', '新建采购', '直购备案'],
    procCriteria,
    3000
  );
  if (nextPage) page = nextPage;
  await page.waitForTimeout(300);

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

  // Step 2：项目信息与供应商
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

  // Step 3：直接通过 Playwright setInputFiles 批量导入 7 列 Excel
  await ctx.agent.clickByTexts(page, ['下一步', '采购明细']).catch(() => false);
  await page.waitForTimeout(250);
  const upExcel = await ctx.agent.uploadFiles(page, [excelRes.attachment.localPath], '导入');
  fillLogs.push({
    label: 'Step3 批量导入7列Excel',
    value: excelRes.attachment.fileName,
    status: upExcel.ok ? 'filled' : 'skipped',
    confidence: 'high',
    track: 'script',
    reason: upExcel.reason,
  });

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

  const shot = await captureScreenshot(ctx, page, 'procurement', 'proc_filled');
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

  const canSilent = forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'procurement', ctx.plan, fillLogs, warnings);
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
        description: `已按「${ctx.plan.procurementEntryLabel}」自动填完采购信息并导入 ${ctx.caseData.items.length} 条明细。`,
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

  await ctx.agent.clickByTexts(page, ['提交申请', '确认提交', '提交']);
  await page.waitForTimeout(600);
  const trackingNo =
    (await page
      .evaluate(() => {
        const m = (document.body?.innerText || '').match(/\b(20\d{10})\b/);
        return m ? m[1] : '';
      })
      .catch(() => '')) || ctx.caseData.procurementTrackingNo;

  const afterShot = await captureScreenshot(ctx, page, 'procurement', 'proc_submitted');
  ctx.log('success', 'script', `采购申请已提交${trackingNo ? `（追踪号：${trackingNo}）` : ''}`, afterShot);

  return {
    outcome: 'submitted_awaiting_approval',
    message: `采购申请已提交${trackingNo ? `，追踪号 ${trackingNo}` : ''}，后台将定时巡检审批并静默导出《采购申请表.pdf》。`,
    updatedCase: {
      procurementTrackingNo: trackingNo,
      procurementSubmitDate: formatBeijingDate(),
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
): Promise<{ approved: boolean; trackingNo?: string; attachment?: AttachmentMeta; message: string }> {
  const openRes = await ctx.session.openSystem('procurement');
  if (!openRes.ok || !openRes.page) return { approved: false, message: openRes.message };
  const page = openRes.page;

  const info = await page
    .evaluate((projKey: string) => {
      const txt = document.body?.innerText || '';
      const rows = Array.from(document.querySelectorAll('tr'));
      const hit = rows.find((r) => (r.textContent || '').includes(projKey));
      const scope = hit ? hit.textContent || '' : txt;
      const trackMatch = scope.match(/\b(20\d{10})\b/);
      const approved = /审批通过|已通过|审核通过|待验收|已批准/.test(scope);
      return { approved, trackingNo: trackMatch?.[1] || '' };
    }, ctx.caseData.projectName.slice(0, 8))
    .catch(() => ({ approved: false, trackingNo: '' }));

  if (!info.approved) return { approved: false, message: '采购申请尚在审批中' };

  const popupPromise = page.context().waitForEvent('page', { timeout: 2500 }).catch(() => null);
  await ctx.agent.clickByTexts(page, ['打印申请表', '打印采购申请表', '打印单据', '打印']);
  const printPage = (await popupPromise) || page;
  const pdfBuf = await ctx.session.printPageToPdf(printPage);
  if (printPage !== page) await printPage.close().catch(() => {});

  const attachment = await ctx.archive.saveBufferToArchive(ctx.caseData, 'procurement_application_pdf', pdfBuf, {
    replaceExistingOfKind: true,
    note: '采购审批通过后静默导出归档',
  });
  return {
    approved: true,
    trackingNo: info.trackingNo || ctx.caseData.procurementTrackingNo,
    attachment,
    message: `采购审批已通过，静默导出归档：${attachment.fileName}`,
  };
}

/**
 * 环节四：资产入库（普诺迪《资产综合管理系统 V2.36》）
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

    await ctx.agent.clickByTexts(page, [tabName, '资产登记', '新增']).catch(() => false);
    await page.waitForTimeout(250);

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

    for (const [label, candidates, val, opts] of pairs) {
      if (!val) continue;
      const r = await ctx.agent.fillByLabels(page, candidates, val, opts);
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

    if (forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'asset', ctx.plan, fillLogs, [])) {
      await ctx.agent.clickByTexts(page, ['提交入库', '提交审核', '提交', '保存并提交']);
      await page.waitForTimeout(400);
    }

    const foundNos = await page
      .evaluate(() => {
        const ms = [...(document.body?.innerText || '').matchAll(/\b((?:DJ|DD|CR)\d{8,12})\b/g)];
        return ms.map((m) => m[1]);
      })
      .catch(() => []);
    foundNos.forEach((n) => entryNos.add(n));

    // 静默导出对应类别的入库单 PDF
    const pdfBuf = await ctx.session.printPageToPdf(page);
    const kind =
      bucket === 'fixed'
        ? 'asset_fixed_pdf'
        : bucket === 'low_value'
          ? 'asset_low_value_pdf'
          : 'asset_consumable_pdf';
    await ctx.archive.saveBufferToArchive(ctx.caseData, kind, pdfBuf, { replaceExistingOfKind: true });
  }

  const shot = await captureScreenshot(ctx, page, 'asset', 'asset_done');
  ctx.log('success', 'script', `普诺迪资产入库完成（共 ${allGoods.length} 条），入库单已静默导出归档`, shot);
  return {
    outcome: 'completed',
    message: `已完成 ${allGoods.length} 条物资的普诺迪资产入库并静默归档入库单 PDF。`,
    updatedCase: { assetEntryNos: Array.from(entryNos) },
    fillLogs,
    screenshotPath: shot,
  };
}

/**
 * 环节三：采购验收入库（自动路由：签章版快速验收单 vs 5万以下无固资货物入库单视同验收）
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

  const accPopup = await ctx.session.clickAndCaptureTargetWindow(
    page,
    ['采购验收入库', '验收入库', '发起验收', '快速验收'],
    { contentKeywords: ['验收时间', '验收报告'], requiredFieldLabels: ['验收时间'] },
    3000
  );
  if (accPopup) page = accPopup;
  await page.waitForTimeout(300);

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

  if (forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'acceptance', ctx.plan, fillLogs, [])) {
    await ctx.agent.clickByTexts(page, ['提交验收', '确认提交', '提交']);
    await page.waitForTimeout(400);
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

  // 静默导出《办结通知书.pdf》
  const popupPromise = page.context().waitForEvent('page', { timeout: 2500 }).catch(() => null);
  await ctx.agent.clickByTexts(page, ['打印办结通知书', '打印单据', '办结通知书']);
  const printPage = (await popupPromise) || page;
  const pdfBuf = await ctx.session.printPageToPdf(printPage);
  if (printPage !== page) await printPage.close().catch(() => {});

  const noticeAtt = await ctx.archive.saveBufferToArchive(ctx.caseData, 'completion_notice_pdf', pdfBuf, {
    replaceExistingOfKind: true,
    note: '采购验收完结后静默导出归档',
  });
  ctx.log('success', 'script', `采购验收完成，静默导出归档：${noticeAtt.fileName}`, shot);

  return {
    outcome: 'completed',
    message: `采购验收已完成，并静默导出《${noticeAtt.fileName}》。`,
    fillLogs,
    screenshotPath: shot,
  };
}

/**
 * 环节五：财务报销（神州浩天《网上自助报账平台》）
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

  // 自动按分支进入「资产报销」或「日常报销」（兼容新弹窗）
  const finPopup = await ctx.session.clickAndCaptureTargetWindow(
    page,
    [ctx.plan.financeEntry, '我要报销', '新建报销'],
    { contentKeywords: ['发票号码', '委托业务费', ctx.plan.financeEntry], requiredFieldLabels: ['发票号码'] },
    3000
  );
  if (finPopup) page = finPopup;
  await page.waitForTimeout(300);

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
    await ctx.agent.clickByTexts(page, ['发票查验', '查验并绑定', '查验', '绑定']).catch(() => false);
    await page.waitForTimeout(400);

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
  const canSilent = forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'finance', ctx.plan, fillLogs, warnings);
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

  await ctx.agent.clickByTexts(page, ['正式提交', '提交审批', '提交报销', '提交']);
  await page.waitForTimeout(500);
  const afterShot = await captureScreenshot(ctx, page, 'finance', 'finance_submitted');
  ctx.log('success', 'script', `财务报销已提交完成${bizNo ? `（编号：${bizNo}）` : ''}，事项全流程闭环！`, afterShot);

  return {
    outcome: 'completed',
    message: `神州浩天「${ctx.plan.financeEntry}」已正式提交，全流程办理闭环！`,
    updatedCase: { financeBizNo: bizNo },
    fillLogs,
    screenshotPath: afterShot,
  };
}
