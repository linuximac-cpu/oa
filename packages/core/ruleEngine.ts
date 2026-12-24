import {
  BudgetTier,
  CaseData,
  ExtraAttachmentRequirement,
  LearnedBusinessRule,
  MissingFieldQuestion,
  RuleConditions,
  RuleEffects,
  RuleGap,
  WorkflowStageId,
} from './schema';
import { BUDGET_TIER_LABELS, computeWorkflowPlan, WorkflowPlan } from './workflow';

export interface EnhancedWorkflowPlan extends WorkflowPlan {
  appliedRules: { id: string; name: string; naturalLanguageRule: string }[];
  extraRequiredAttachments: ExtraAttachmentRequirement[];
  forceConfirmStages: WorkflowStageId[];
  defaultFieldValues: Record<string, string>;
  ruleGaps: RuleGap[];
}

export interface RuleConfirmationInput {
  gap: RuleGap;
  ruleName?: string;
  requireOa?: boolean;
  requireContract?: boolean;
  requireFastAcceptanceDoc?: boolean;
  procurementEntryLabel?: string;
  extraAttachmentNames?: string[];
  forceConfirmStages?: WorkflowStageId[];
  userNotes?: string;
  saveToRuleBook: boolean;
  caseId?: string;
}

/**
 * 判定一条动态业务规则是否命中当前事项
 */
export function matchesRuleConditions(
  rule: LearnedBusinessRule,
  caseData: CaseData,
  basePlan: WorkflowPlan
): boolean {
  if (!rule.enabled) return false;
  const c = rule.conditions;

  if (c.minAmount !== undefined && basePlan.totalAmount < c.minAmount) return false;
  if (c.maxAmount !== undefined && basePlan.totalAmount >= c.maxAmount) return false;

  if (c.budgetTiers && c.budgetTiers.length > 0 && !c.budgetTiers.includes(basePlan.budgetTier)) {
    return false;
  }

  if (c.branches && c.branches.length > 0 && !c.branches.includes(basePlan.branch)) {
    return false;
  }

  if (c.isOwnDeptFunding !== undefined && caseData.isOwnDeptFunding !== c.isOwnDeptFunding) {
    return false;
  }

  if (c.itemKinds && c.itemKinds.length > 0) {
    const caseKinds = new Set(caseData.items.map((it) => it.itemKind));
    const hasMatch = c.itemKinds.some((k) => caseKinds.has(k));
    if (!hasMatch) return false;
  }

  if (c.keywords && c.keywords.length > 0) {
    const corpus = `${caseData.projectName} ${caseData.rawUserRequest} ${caseData.applyReason} ${caseData.items
      .map((i) => i.name)
      .join(' ')}`;
    const hasKw = c.keywords.some((kw) => kw.trim() && corpus.includes(kw.trim()));
    if (!hasKw) return false;
  }

  return true;
}

/**
 * 综合「内置校内规则」+「用户确认沉淀的动态业务规则」推演完整执行路线，
 * 并自动检测尚未沉淀规则的 1 万以上等新场景缺口（RuleGap）。
 */
export function evaluateWorkflowWithRules(
  caseData: CaseData,
  learnedRules: LearnedBusinessRule[]
): EnhancedWorkflowPlan {
  const basePlan = computeWorkflowPlan(caseData);
  const sortedRules = [...learnedRules]
    .filter((r) => r.enabled)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  let needOa = basePlan.needOa;
  let needFastAcceptanceDoc = basePlan.needFastAcceptanceDoc;
  let needContract = basePlan.needContract;
  let procurementEntryLabel = basePlan.procurementEntryLabel;
  let financeEntry = basePlan.financeEntry;
  const orderedStages: WorkflowStageId[] = [...basePlan.orderedStages];
  const skippedStages: WorkflowStageId[] = [...basePlan.skippedStages];
  const hints: string[] = [...basePlan.hints];
  const extraRequiredAttachments: ExtraAttachmentRequirement[] = [];
  const forceConfirmStages = new Set<WorkflowStageId>();
  const defaultFieldValues: Record<string, string> = {};
  const appliedRules: EnhancedWorkflowPlan['appliedRules'] = [];

  for (const rule of sortedRules) {
    if (!matchesRuleConditions(rule, caseData, basePlan)) continue;
    appliedRules.push({
      id: rule.id,
      name: rule.name,
      naturalLanguageRule: rule.naturalLanguageRule,
    });

    const eff = rule.effects;
    if (eff.requireOa === true && !needOa) {
      needOa = true;
      const skipIdx = skippedStages.indexOf('oa');
      if (skipIdx >= 0) skippedStages.splice(skipIdx, 1);
      if (!orderedStages.includes('oa')) orderedStages.unshift('oa');
      hints.push(`【已沉淀规则：${rule.name}】须前置走致远 OA 审批。`);
    } else if (eff.requireOa === false && needOa) {
      needOa = false;
      const ordIdx = orderedStages.indexOf('oa');
      if (ordIdx >= 0) orderedStages.splice(ordIdx, 1);
      if (!skippedStages.includes('oa')) skippedStages.push('oa');
      hints.push(`【已沉淀规则：${rule.name}】本场景跳过致远 OA 环节。`);
    }

    if (eff.requireFastAcceptanceDoc !== undefined) {
      needFastAcceptanceDoc = eff.requireFastAcceptanceDoc;
    }
    if (eff.requireContract !== undefined) {
      needContract = eff.requireContract;
    }
    if (eff.overrideProcurementEntry) {
      procurementEntryLabel = eff.overrideProcurementEntry;
    }
    if (eff.overrideFinanceEntry) {
      financeEntry = eff.overrideFinanceEntry;
    }
    if (eff.extraRequiredAttachments && eff.extraRequiredAttachments.length > 0) {
      for (const att of eff.extraRequiredAttachments) {
        if (!extraRequiredAttachments.some((x) => x.name === att.name && x.stage === att.stage)) {
          extraRequiredAttachments.push(att);
        }
      }
    }
    if (eff.forceConfirmStages) {
      eff.forceConfirmStages.forEach((s) => forceConfirmStages.add(s));
    }
    if (eff.defaultFieldValues) {
      Object.assign(defaultFieldValues, eff.defaultFieldValues);
    }
    if (eff.extraHints && eff.extraHints.length > 0) {
      hints.push(...eff.extraHints.map((h) => `【规则：${rule.name}】${h}`));
    }
  }

  // 检测规则缺口：当金额 >= 10,000 元（非 under_10k），且尚无命中该预算档位的已沉淀规则时，自动提出询问/确认草案
  const ruleGaps: RuleGap[] = [];
  if (basePlan.budgetTier !== 'under_10k') {
    const hasTierRule = sortedRules.some(
      (r) =>
        matchesRuleConditions(r, caseData, basePlan) &&
        ((r.conditions.budgetTiers && r.conditions.budgetTiers.includes(basePlan.budgetTier)) ||
          (r.conditions.minAmount !== undefined && r.conditions.minAmount >= 10000))
    );
    if (!hasTierRule) {
      ruleGaps.push(buildRuleGapForBudgetTier(basePlan.budgetTier, basePlan.totalAmount, caseData));
    }
  }

  return {
    ...basePlan,
    needOa,
    needFastAcceptanceDoc,
    needContract,
    procurementEntryLabel,
    financeEntry,
    orderedStages,
    skippedStages,
    hints,
    appliedRules,
    extraRequiredAttachments,
    forceConfirmStages: Array.from(forceConfirmStages),
    defaultFieldValues,
    ruleGaps,
  };
}

/**
 * 为尚未记录规则的 1万以上档位构造「系统自我判断草案 + 确认问题」，
 * 经用户确认后自动编译入库，下次同档位项目直接全自动应用。
 */
export function buildRuleGapForBudgetTier(
  tier: BudgetTier,
  totalAmount: number,
  caseData: CaseData
): RuleGap {
  const tierLabel = BUDGET_TIER_LABELS[tier];
  const isOver50k = tier === '50k_to_100k' || tier === 'over_100k';
  const defaultExtraAttachments: ExtraAttachmentRequirement[] =
    tier === '10k_to_50k'
      ? [
          {
            name: '采购文件审批表',
            kind: 'procurement_approval_form_pdf',
            stage: 'procurement',
            uploadToFinanceStep4: true,
            includeInDocCount: true,
            note: '1万元以上项目常见附件，请确认是否必传',
          },
          {
            name: '三家供应商比价单/报价单',
            kind: 'quote_file',
            stage: 'procurement',
            uploadToFinanceStep4: true,
            includeInDocCount: true,
            note: '货比三家佐证材料',
          },
        ]
      : [
          {
            name: '采购文件审批表',
            kind: 'procurement_approval_form_pdf',
            stage: 'procurement',
            uploadToFinanceStep4: true,
            includeInDocCount: true,
          },
          {
            name: '正式采购合同',
            kind: 'contract_pdf',
            stage: 'procurement',
            uploadToFinanceStep4: true,
            includeInDocCount: true,
            note: '5万元及以上项目一般须签订正式合同并在资产系统选「是否有合同=是」',
          },
          {
            name: '招标/评审会议纪要',
            kind: 'budget_or_minutes',
            stage: 'procurement',
            uploadToFinanceStep4: true,
            includeInDocCount: true,
          },
        ];

  const suggestedEntry =
    tier === '10k_to_50k'
      ? '1万-5万采购备案/询价入口'
      : tier === '50k_to_100k'
        ? '5万-10万校内招标/竞磋入口'
        : '10万以上政府采购/公开招标入口';

  const suggestedConditions: RuleConditions = {
    budgetTiers: [tier],
    minAmount: tier === '10k_to_50k' ? 10000 : tier === '50k_to_100k' ? 50000 : 100000,
    ...(tier === '10k_to_50k' ? { maxAmount: 50000 } : tier === '50k_to_100k' ? { maxAmount: 100000 } : {}),
  };

  const suggestedEffects: RuleEffects = {
    requireOa: !caseData.isOwnDeptFunding || isOver50k,
    requireContract: isOver50k,
    requireFastAcceptanceDoc: isOver50k ? true : undefined,
    overrideProcurementEntry: suggestedEntry,
    extraRequiredAttachments: defaultExtraAttachments,
    forceConfirmStages: ['procurement', 'finance'],
    extraHints: [
      `预算 ${totalAmount.toFixed(2)} 元属于「${tierLabel}」区间，按确认后的规则执行。`,
    ],
  };

  const questions: MissingFieldQuestion[] = [
    {
      fieldKey: 'requireOa',
      label: '是否必须先走致远 OA 请示审批？',
      question: `该项目属于「${tierLabel}」，即使使用本部门经费，是否必须先走致远 OA 请示审批？`,
      options: ['必须先走致远 OA', '仅非本部门经费才走 OA（沿用常规规则）'],
      defaultValue: isOver50k ? '必须先走致远 OA' : '仅非本部门经费才走 OA（沿用常规规则）',
      required: true,
      stage: 'oa',
    },
    {
      fieldKey: 'procurementEntryLabel',
      label: '采购管理系统对应入口名称',
      question: `在采购管理系统 Step 1 中，${tierLabel} 应点选哪个入口名称？`,
      options:
        tier === '10k_to_50k'
          ? ['1万-5万询价采购', '1万-5万部门自行采购', '1万-5万网上超市/竞价']
          : ['5万以上校内公开招标', '竞争性磋商/谈判', '政府采购委托代理'],
      defaultValue: suggestedEntry,
      required: true,
      stage: 'procurement',
    },
    {
      fieldKey: 'extraAttachmentNames',
      label: '额外需要准备并上传的附件（逗号分隔）',
      question: `除常规单据外，${tierLabel} 项目还需要补充哪些必传材料？`,
      defaultValue: defaultExtraAttachments.map((a) => a.name).join('、'),
      required: false,
      stage: 'procurement',
    },
    {
      fieldKey: 'requireContract',
      label: '是否需要签订正式合同？',
      question: `该项目是否需要签订正式合同（决定资产系统「*是否有合同」填是/否）？`,
      options: ['否（无正式合同）', '是（须上传正式合同）'],
      defaultValue: isOver50k ? '是（须上传正式合同）' : '否（无正式合同）',
      required: true,
      stage: 'asset',
    },
    {
      fieldKey: 'userNotes',
      label: '其他补充规则说明（可选，AI 将一并记住并执行）',
      question: '是否有其他注意事项（如必须校领导/书记审批、需组织专家验收等）？',
      defaultValue: '',
      required: false,
    },
  ];

  return {
    id: `gap_${tier}_${Date.now()}`,
    gapType: 'budget_tier_uncovered',
    budgetTier: tier,
    totalAmount,
    title: `发现新金额档位：${tierLabel}（当前金额 ¥${totalAmount.toFixed(2)}）`,
    description: `当前校内规则库已完整覆盖「1万元以下」流程，但尚未记录「${tierLabel}」的单位具体要求。系统已为您生成初步判断草案，请确认或微调——确认后可自动永久记入校内业务规则库，以后遇到同类项目自动照办！`,
    suggestedRuleName: `${tierLabel}采购全流程规则`,
    suggestedConditions,
    suggestedEffects,
    suggestedNaturalLanguage: `${tierLabel}采购项目：采购系统走「${suggestedEntry}」，需补充附件：${defaultExtraAttachments
      .map((a) => a.name)
      .join('、')}，${isOver50k ? '必须签合同且先走OA' : '按确认要求决定是否走OA与签合同'}。`,
    questions,
  };
}

/**
 * 将用户确认的规则草案编译为结构化 LearnedBusinessRule 存入规则库
 */
export function compileRuleFromUserConfirmation(input: RuleConfirmationInput): LearnedBusinessRule {
  const now = new Date().toISOString();
  const extraAttachments: ExtraAttachmentRequirement[] = (input.extraAttachmentNames || [])
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => ({
      name,
      kind: name.includes('合同')
        ? 'contract_pdf'
        : name.includes('审批表')
          ? 'procurement_approval_form_pdf'
          : name.includes('报价') || name.includes('比价')
            ? 'quote_file'
            : 'other',
      stage: 'procurement',
      uploadToFinanceStep4: true,
      includeInDocCount: true,
    }));

  const entryLabel =
    input.procurementEntryLabel?.trim() ||
    input.gap.suggestedEffects.overrideProcurementEntry ||
    BUDGET_TIER_LABELS[input.gap.budgetTier];

  const effects: RuleEffects = {
    ...(input.requireOa !== undefined ? { requireOa: input.requireOa } : {}),
    ...(input.requireContract !== undefined ? { requireContract: input.requireContract } : {}),
    ...(input.requireFastAcceptanceDoc !== undefined
      ? { requireFastAcceptanceDoc: input.requireFastAcceptanceDoc }
      : {}),
    overrideProcurementEntry: entryLabel,
    extraRequiredAttachments: extraAttachments,
    forceConfirmStages: input.forceConfirmStages ?? ['procurement', 'finance'],
    extraHints: [
      ...(input.userNotes?.trim() ? [input.userNotes.trim()] : []),
      ...(extraAttachments.length > 0
        ? [`本档位额外必传材料：${extraAttachments.map((a) => a.name).join('、')}`]
        : []),
    ],
  };

  const parts: string[] = [
    `适用区间：${BUDGET_TIER_LABELS[input.gap.budgetTier]}`,
    `采购系统入口：「${entryLabel}」`,
  ];
  if (input.requireOa === true) parts.push('无论是否本部门经费，均须先走致远OA请示审批');
  if (input.requireContract === true) parts.push('须签订正式合同（资产入库「*是否有合同」选是）');
  if (extraAttachments.length > 0) {
    parts.push(`额外必传材料：${extraAttachments.map((a) => a.name).join('、')}`);
  }
  if (input.userNotes?.trim()) parts.push(`补充说明：${input.userNotes.trim()}`);

  return {
    id: `rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: input.ruleName?.trim() || input.gap.suggestedRuleName,
    category: 'routing',
    enabled: true,
    priority: 100,
    conditions: input.gap.suggestedConditions,
    effects,
    naturalLanguageRule: parts.join('；') + '。',
    source: 'user_confirmed_proposal',
    createdFromCaseId: input.caseId,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 将「内置规则 + 用户沉淀规则」拼装为简洁、高密度的中文规则上下文注入通义千问 Prompt
 */
export function formatRulesForLlmPrompt(learnedRules: LearnedBusinessRule[], caseData?: CaseData): string {
  const builtin = [
    '【内置校内基础业务规则（福州职业技术学院）】',
    '1. 经费分支：经费支出部门为非本部门时须先走致远OA《校内请示报告文件传阅单》审批；本部门经费默认跳过OA（除非命中≥1万元扩展规则）。',
    '2. 采购61个标准单位白名单：项、台、瓶、套、件、组、个、张、打、卷、袋、把、包、本、尺、寸、斗、堵、吨、朵、方、根、公斤、罐、盒、架、斤、颗、口、辆、枚、面、匹、片、升、丝、条、月、丈、支、只、年、箱、桶、萝、令、双、米、克、千克、平方米、提、粒、盘、批、人、次、块、幅、付、对。空品牌/规格/参数必须补斜杠 /。',
    '3. 资产分流（普诺迪）：纯服务不入资产；固定资产为一般设备≥1000元、家具≥500元、图书不限金额、软件/无形资产≥1000元；200~1000元(家具<500)为低值耐用品；<200元为易耗品。5万元以下无合同，保修期=开票日+1年，不填销售商/电话，发票图片直接传电子发票PDF。',
    '4. 验收与报销路由：纯服务/货+服混合/含固资须签章纸质《快速验收单》；5万以下全货物无固资可用入库单PDF视同验收单。含固定资产进神州浩天「资产报销」且须实物照；不含固资进「日常报销」且无需实物照。',
    '5. 财务报销约束：单据数=所有计入报销的PDF总页数之和；Step 4附件区文件名须≤50汉字(100字符)且不重复上传电子发票；输入20位数电票号后等待「*价税合计」动态出现再填，严禁写入「校验码」。',
  ];

  const enabled = learnedRules.filter((r) => r.enabled);
  if (enabled.length > 0) {
    builtin.push('', '【单位已沉淀的动态扩展规则（用户已确认，必须严格遵守）】');
    enabled.forEach((r, idx) => {
      const matchedMark =
        caseData && matchesRuleConditions(r, caseData, computeWorkflowPlan(caseData))
          ? ' [当前事项命中]'
          : '';
      builtin.push(`${idx + 1}. ${r.name}${matchedMark}：${r.naturalLanguageRule}`);
    });
  }

  return builtin.join('\n');
}
