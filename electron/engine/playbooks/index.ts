import { Page } from 'playwright-core';
import {
  AttachmentMeta,
  AutonomyLevel,
  calcFinanceDocPageCount,
  calcWarrantyDate,
  CaseData,
  EnhancedWorkflowPlan,
  getEffectiveTotalAmount,
  LearnedBusinessRule,
  MissingFieldQuestion,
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

async function captureScreenshot(ctx: PlaybookContext, page: Page, stage: WorkflowStageId, label: string): Promise<string | undefined> {
  const buf = await page.screenshot({ type: 'png', fullPage: false }).catch(() => null);
  if (!buf) return undefined;
  return ctx.archive.saveStepScreenshot(ctx.caseData, stage, label, buf);
}

/**
 * 环节一：办公协同审批（致远 OA）
 */
export async function runOaPlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  const openRes = await ctx.session.openSystem('oa');
  if (!openRes.ok || !openRes.page) {
    return {
      outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error',
      message: openRes.message,
    };
  }
  const page = openRes.page;
  const fillLogs: FieldFillLog[] = [];
  const warnings: string[] = [];

  // 点击新建请示/新建协同入口（若当前处于 OA 首页）
  await ctx.agent.clickByTexts(page, ['新建事项', '新建请示', '发起请示', '新建协同']).catch(() => false);
  await page.waitForTimeout(400);

  // 反向自采集系统自动带出的拟稿人/拟稿部门/日期
  const sysName = await ctx.agent.readByLabels(page, ['拟稿人', '发起人']);
  const sysDept = await ctx.agent.readByLabels(page, ['拟稿部门', '发起部门']);
  const sysDate = await ctx.agent.readByLabels(page, ['日期']);
  if (sysName || sysDept) {
    ctx.db.enrichMemoryFromCollected({ applicantName: sysName, applicantDept: sysDept });
  }

  const titleVal = ctx.caseData.oaTitle || `${sysDept || ctx.memory.applicantDept || '信息工程学院'}关于${ctx.caseData.projectName}的请示报告`;
  const bodyVal =
    ctx.caseData.oaBody ||
    `各位领导：\n因工作需要，拟开展「${ctx.caseData.projectName}」（${ctx.caseData.applyReason}）。\n本次采购预算为${getEffectiveTotalAmount(ctx.caseData).toFixed(2)}元，拟从${ctx.caseData.fundingSource || '专项经费'}中列支。\n妥否，请批示。`;

  const rTitle = await ctx.agent.fillByLabels(page, ['文件标题', '标题'], titleVal);
  fillLogs.push({ label: '文件标题', value: titleVal, status: rTitle.ok ? 'filled' : 'failed', confidence: 'high', track: 'script', reason: rTitle.reason });

  const rBody = await ctx.agent.fillByLabels(page, ['正文', '内容', '请示内容'], bodyVal);
  fillLogs.push({ label: '正文', value: bodyVal.slice(0, 50), status: rBody.ok ? 'filled' : 'failed', confidence: 'high', track: 'script', reason: rBody.reason });

  // 上传前置附件（如有预算明细/上级纪要）
  const preAttachments = ctx.db
    .listAttachments(ctx.caseData.id)
    .filter((a) => a.kind === 'budget_or_minutes' || a.kind === 'quote_file')
    .map((a) => a.localPath);
  if (preAttachments.length > 0) {
    await ctx.agent.uploadFiles(page, preAttachments, '附件');
  }

  // Track 2 自感知补位
  const aiRes = await ctx.agent.fillRemainingFieldsWithAiAndExperience({
    page,
    system: 'oa',
    stage: 'oa',
    caseData: ctx.caseData,
    memoryProfile: ctx.memory,
    learnedRules: ctx.learnedRules,
  });
  fillLogs.push(...aiRes.logs);

  const shot = await captureScreenshot(ctx, page, 'oa', 'oa_filled');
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

  const canSilent = forceSubmitNow || shouldSilentSubmit(ctx.submitPolicy, 'oa', ctx.plan, fillLogs, warnings);
  if (!canSilent) {
    return {
      outcome: 'needs_submit_confirm',
      message: '致远 OA 请示单已自动填好，请核对后一键提交',
      updatedCase: {
        oaTitle: titleVal,
        oaBody: bodyVal,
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
        title: '核对致远 OA 请示审批单',
        description: '以下内容已自动填入致远 OA，确认无误后机器人将为您提交审批。',
        submitSummary: {
          stageLabel: '环节一：致远 OA 请示审批',
          riskLevel: ctx.submitPolicy,
          keyFields: [
            { label: '文件标题', value: titleVal, confidence: 'high' },
            { label: '预算总额', value: `¥${getEffectiveTotalAmount(ctx.caseData).toFixed(2)}`, confidence: 'high' },
            { label: '经费来源', value: ctx.caseData.fundingSource || '待补充', confidence: ctx.caseData.fundingSource ? 'high' : 'medium' },
            { label: '请示正文摘要', value: bodyVal.slice(0, 100), confidence: 'high' },
          ],
          attachments: preAttachments.map((p) => p.split(/[\\/]/).pop() || p),
          screenshotPath: shot,
          warnings,
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  const submitted = await ctx.agent.clickByTexts(page, ['发送', '提交审批', '提交', '发起']);
  await page.waitForTimeout(600);
  const afterShot = await captureScreenshot(ctx, page, 'oa', 'oa_submitted');
  ctx.log('success', 'script', `致远 OA 请示单已${submitted ? '静默提交' : '准备就绪'}，进入后台审批巡检`, afterShot);

  return {
    outcome: 'submitted_awaiting_approval',
    message: '致远 OA 请示审批已发起，后台将自动巡检审批进度，完结后静默导出 PDF 归档。',
    updatedCase: {
      oaTitle: titleVal,
      oaBody: bodyVal,
      applicantName: sysName || ctx.caseData.applicantName,
      applicantDept: sysDept || ctx.caseData.applicantDept,
      oaDate: sysDate || ctx.caseData.oaDate,
    },
    fillLogs,
    screenshotPath: afterShot,
  };
}

/**
 * 巡检致远 OA 审批状态并在完结后静默导出《请示审批单.pdf》
 */
export async function pollOaApprovalAndExport(ctx: PlaybookContext): Promise<{ approved: boolean; attachment?: AttachmentMeta; message: string }> {
  const openRes = await ctx.session.openSystem('oa');
  if (!openRes.ok || !openRes.page) {
    return { approved: false, message: openRes.message };
  }
  const page = openRes.page;
  const approved = await page
    .evaluate((titleKey: string) => {
      const rows = Array.from(document.querySelectorAll('tr, .oa-item, .list-row'));
      const hit = rows.find((r) => (r.textContent || '').includes(titleKey));
      if (!hit) return /已办结|已通过|审批完结|已结束/.test(document.body?.innerText || '');
      return /已办结|已通过|审批完结|已结束/.test(hit.textContent || '');
    }, (ctx.caseData.oaTitle || ctx.caseData.projectName).slice(0, 10))
    .catch(() => false);

  if (!approved) {
    return { approved: false, message: '致远 OA 尚在领导审批中' };
  }

  // 打开打印弹窗（兼容 window.open 独立弹窗或当前页打印视图）并静默 CDP 导 PDF
  const popupPromise = page.context().waitForEvent('page', { timeout: 3000 }).catch(() => null);
  await ctx.agent.clickByTexts(page, ['打印', '打印表单', '查看详情']);
  const printPage = (await popupPromise) || page;
  await printPage.waitForLoadState('domcontentloaded').catch(() => {});
  const pdfBuf = await ctx.session.printPageToPdf(printPage);
  if (printPage !== page) await printPage.close().catch(() => {});

  const attachment = await ctx.archive.saveBufferToArchive(ctx.caseData, 'oa_approval_pdf', pdfBuf, {
    replaceExistingOfKind: true,
    note: '致远 OA 审批完结后由机器人通过 CDP 静默导出并归档',
  });
  return { approved: true, attachment, message: `致远 OA 已审批完结，静默导出归档：${attachment.fileName}（${attachment.pageCount}页）` };
}

/**
 * 环节二：采购管理系统（5 步向导，支持 1 万以下直购及已沉淀的 1 万以上扩展入口）
 */
export async function runProcurementPlaybook(ctx: PlaybookContext, forceSubmitNow = false): Promise<PlaybookStageResult> {
  const openRes = await ctx.session.openSystem('procurement');
  if (!openRes.ok || !openRes.page) {
    return {
      outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error',
      message: openRes.message,
    };
  }
  const page = openRes.page;
  const fillLogs: FieldFillLog[] = [];
  const warnings: string[] = [];

  // 自动生成 7 列采购批量导入 Excel
  const excelRes = await ctx.archive.generateAndArchiveProcurementExcel(ctx.caseData);
  if (excelRes.hasErrors) {
    warnings.push(...excelRes.issues.filter((i) => i.severity === 'error').map((i) => i.message));
  }

  // Step 1：按规划的采购入口进入（支持 1万以下直购备案 或 新规则沉淀的 1万以上入口）
  await ctx.agent.clickByTexts(page, [ctx.plan.procurementEntryLabel, '发起采购', '新建采购', '直购备案']).catch(() => false);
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
      procurementSubmitDate: new Date().toISOString().slice(0, 10),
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

  const openRes = await ctx.session.openSystem('asset');
  if (!openRes.ok || !openRes.page) {
    return { outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error', message: openRes.message };
  }
  const page = openRes.page;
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
  const openRes = await ctx.session.openSystem('procurement');
  if (!openRes.ok || !openRes.page) {
    return { outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error', message: openRes.message };
  }
  const page = openRes.page;
  const fillLogs: FieldFillLog[] = [];

  await ctx.agent.clickByTexts(page, ['采购验收入库', '验收入库', '发起验收', '快速验收']).catch(() => false);
  await page.waitForTimeout(300);

  const accDate = ctx.caseData.acceptanceDate || new Date().toISOString().slice(0, 10);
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

  const openRes = await ctx.session.openSystem('finance');
  if (!openRes.ok || !openRes.page) {
    return { outcome: openRes.needsCaptcha ? 'needs_captcha' : 'error', message: openRes.message };
  }
  const page = openRes.page;
  const fillLogs: FieldFillLog[] = [];
  const warnings: string[] = [];

  // 自动按分支进入「资产报销」或「日常报销」
  await ctx.agent.clickByTexts(page, [ctx.plan.financeEntry, '我要报销', '新建报销']).catch(() => false);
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
