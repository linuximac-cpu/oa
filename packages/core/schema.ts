export type WorkflowStageId = 'oa' | 'procurement' | 'asset' | 'acceptance' | 'finance';

export type StageState = 'pending' | 'in_progress' | 'done' | 'skipped';

export type StageRunState =
  | 'pending'
  | 'running'
  | 'awaiting_input'
  | 'awaiting_rule_confirm'
  | 'awaiting_submit_confirm'
  | 'awaiting_approval'
  | 'awaiting_offline_files'
  | 'done'
  | 'skipped'
  | 'error';

export type BudgetTier = 'under_10k' | '10k_to_50k' | '50k_to_100k' | 'over_100k';

export type ItemKind = 'goods' | 'service';

export type GoodsSubType = 'equipment' | 'furniture' | 'book' | 'software' | 'general';

export type AssetBucket = 'fixed' | 'low_value' | 'consumable' | 'none';

export type AssetTabType = '设备' | '家具' | '软件' | '图书和档案' | '无形资产' | '低值耐用品' | '易耗品';

export type AutonomyLevel = 'L1_silent' | 'L2_conditional' | 'L3_confirm';

export type WorkflowBranchType =
  | 'pure_service'
  | 'goods_no_fixed'
  | 'mixed_no_fixed'
  | 'has_fixed_asset';

export type AttachmentKind =
  | 'oa_approval_pdf'
  | 'budget_or_minutes'
  | 'procurement_excel'
  | 'procurement_application_pdf'
  | 'procurement_approval_form_pdf'
  | 'quote_file'
  | 'contract_pdf'
  | 'fast_acceptance_draft'
  | 'fast_acceptance_signed_pdf'
  | 'invoice_original'
  | 'physical_photo'
  | 'asset_fixed_pdf'
  | 'asset_low_value_pdf'
  | 'asset_consumable_pdf'
  | 'completion_notice_pdf'
  | 'other';

export type AttachmentStatus = 'draft' | 'awaiting_sign' | 'signed' | 'ready' | 'uploaded';

export const ALLOWED_UNITS: readonly string[] = [
  '项', '台', '瓶', '套', '件', '组', '个', '张', '打', '卷',
  '袋', '把', '包', '本', '尺', '寸', '斗', '堵', '吨', '朵',
  '方', '根', '公斤', '罐', '盒', '架', '斤', '颗', '口', '辆',
  '枚', '面', '匹', '片', '升', '丝', '条', '月', '丈', '支',
  '只', '年', '箱', '桶', '萝', '令', '双', '米', '克', '千克',
  '平方米', '提', '粒', '盘', '批', '人', '次', '块', '幅', '付', '对',
];

export interface ProcurementItem {
  id: string;
  name: string;
  itemKind: ItemKind;
  goodsSubType: GoodsSubType;
  unitPrice: number;
  quantity: number;
  brand: string;
  spec: string;
  techParams: string;
  unit: string;
  acceptanceResult: string;
  assetBucketOverride?: AssetBucket;
}

export interface InvoiceRecord {
  id: string;
  invoiceNumber: string;
  invoiceCode?: string;
  issueDate: string; // YYYY-MM-DD
  sellerName: string;
  sellerTaxId?: string;
  sellerBankName?: string;
  sellerBankAccount?: string;
  sellerBankRegion?: string;
  sellerAddressPhone?: string;
  totalAmount: number;
  taxAmount?: number;
  amountWithoutTax?: number;
  attachmentId?: string;
}

export interface AttachmentMeta {
  id: string;
  caseId: string;
  kind: AttachmentKind;
  fileName: string;
  localPath: string;
  mimeType: string;
  size: number;
  pageCount: number; // PDF 页数；非 PDF 为 0
  status: AttachmentStatus;
  uploadToFinanceStep4: boolean;
  includeInDocCount: boolean;
  stageOrigin: WorkflowStageId | 'pre';
  createdAt: string;
  updatedAt: string;
  note?: string;
  /** 归档版本号（每次经质检替换自增） */
  archiveVersion?: number;
  /** 归档文件 SHA-256 校验值（失败拦截时用于验证旧文件未被篡改） */
  sha256?: string;
  /** 同类多明细区分键（如多条资产各自入库单号或明细 ID，避免同类互相覆盖） */
  itemKey?: string;
}

export type SharedFieldKey =
  | 'projectName'
  | 'fundingSource'
  | 'applyReason'
  | 'projectUsage'
  | 'applicantName'
  | 'applicantPhone'
  | 'applicantDept'
  | 'supplierName'
  | 'supplierContact'
  | 'supplierPhone'
  | 'supplierAddress'
  | 'reviewerName'
  | 'procurementTrackingNo'
  | 'deliveryDate'
  | 'acceptanceDate'
  | 'acceptanceSummary'
  | 'totalAmount'
  | 'invoiceNumber'
  | 'invoiceDate'
  | 'invoiceSeller'
  | 'invoiceAmount'
  | 'warrantyDate'
  | 'docPageCount';

export interface CaseCheckpoint {
  stage: WorkflowStageId;
  subStep: string;
  lastUrl?: string;
  portalSystem?: 'oa' | 'procurement' | 'asset' | 'finance';
  retryCount: number;
  updatedAt: string;
}

export interface MissingFieldQuestion {
  fieldKey: string;
  label: string;
  question: string;
  options?: string[];
  defaultValue?: string;
  required: boolean;
  /** 是否允许并列多选（如多位会签岗领导、多位分管校领导） */
  allowMultiple?: boolean;
  stage?: WorkflowStageId;
}

export interface ExtraAttachmentRequirement {
  name: string;
  kind?: AttachmentKind;
  stage: WorkflowStageId;
  uploadToFinanceStep4: boolean;
  includeInDocCount: boolean;
  note?: string;
}

export interface RuleConditions {
  minAmount?: number;
  maxAmount?: number;
  budgetTiers?: BudgetTier[];
  branches?: WorkflowBranchType[];
  isOwnDeptFunding?: boolean;
  itemKinds?: ItemKind[];
  keywords?: string[];
  stage?: WorkflowStageId;
}

export interface RuleEffects {
  requireOa?: boolean;
  requireFastAcceptanceDoc?: boolean;
  requireContract?: boolean;
  extraRequiredAttachments?: ExtraAttachmentRequirement[];
  overrideProcurementEntry?: string;
  overrideFinanceEntry?: '日常报销' | '资产报销';
  defaultFieldValues?: Record<string, string>;
  extraHints?: string[];
  forceConfirmStages?: WorkflowStageId[];
}

/**
 * 可自学习与持久化的校内扩展业务规则（例如：1万~5万、5万~10万、10万以上、特定业务审批要求）
 */
export interface LearnedBusinessRule {
  id: string;
  name: string;
  category: 'routing' | 'document' | 'field_mapping' | 'approval' | 'validation' | 'custom';
  enabled: boolean;
  priority: number;
  conditions: RuleConditions;
  effects: RuleEffects;
  /** 自然语言规则描述，同步注入通义千问 Prompt 辅助填报与页面判断 */
  naturalLanguageRule: string;
  source: 'user_confirmed_proposal' | 'user_manual' | 'imported';
  createdFromCaseId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuleGap {
  id: string;
  gapType: 'budget_tier_uncovered' | 'unknown_stage_rule' | 'special_category';
  budgetTier: BudgetTier;
  totalAmount: number;
  title: string;
  description: string;
  suggestedRuleName: string;
  suggestedConditions: RuleConditions;
  suggestedEffects: RuleEffects;
  suggestedNaturalLanguage: string;
  questions: MissingFieldQuestion[];
}

export const ASSET_BUCKET_LABELS: Record<AssetBucket, string> = {
  fixed: '固定资产',
  low_value: '低值耐用品',
  consumable: '易耗品',
  none: '不入资产（服务类）',
};

export const SCHOOL_VICE_PRESIDENTS: readonly string[] = [
  '张兰英',
  '刘春兰',
  '陈伟',
  '饶绪黎',
  '包良烨',
  '纪浩鹏',
];

/**
 * 将顿号/逗号/分号/换行分隔或数组形式的人员名单解析为去重姓名数组
 */
export function parsePersonNameList(raw?: string | string[]): string[] {
  if (!raw) return [];
  const pieces = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const piece of pieces) {
    for (const part of String(piece || '').split(/[、,，;；\r\n]+/)) {
      const name = part.trim();
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

/**
 * 致远 OA《校内请示报告文件传阅单》多节点、多人并列审批人员配置
 * 流程顺序：发起者 → 部门主管(副职)[多人]/空节点 → 部门主管(正职)[多人] → 发起者[选会签] → 会签岗[多人]/空节点 →
 * 发起者[选分管校领导] → 分管校领导[可并列多人]/空节点 → 发起者[选是否报院长] → 党委副书记、院长/空节点 →
 * 发起者[选是否报书记] → 党委书记/空节点 → 发起者 → END
 */
export interface OaApprovalFlowConfig {
  deputyLeaderNames?: string[];
  deputyLeaderName: string;
  skipDeputyLeader: boolean;
  deptHeadNames?: string[];
  deptHeadName: string;
  /** 流程回流到发起人时需先「加签」的人员（可选；1人自动选「串发+流程回到我」，多人自动选「并发」） */
  addSignNames?: string[];
  addSignName?: string;
  countersignNames?: string[];
  countersignName: string;
  skipCountersign: boolean;
  vicePresidentNames?: string[];
  vicePresidentName: string;
  needPresidentApproval: boolean;
  presidentNames?: string[];
  needSecretaryApproval: boolean;
  secretaryNames?: string[];
}

export function normalizeOaFlow(partial?: Partial<OaApprovalFlowConfig>): OaApprovalFlowConfig {
  const deputyLeaderNames =
    partial?.deputyLeaderNames !== undefined
      ? parsePersonNameList(partial.deputyLeaderNames)
      : parsePersonNameList(partial?.deputyLeaderName);
  const deptHeadNames =
    partial?.deptHeadNames !== undefined
      ? parsePersonNameList(partial.deptHeadNames)
      : parsePersonNameList(partial?.deptHeadName);
  const addSignNames =
    partial?.addSignNames !== undefined
      ? parsePersonNameList(partial.addSignNames)
      : parsePersonNameList(partial?.addSignName);
  const countersignNames =
    partial?.countersignNames !== undefined
      ? parsePersonNameList(partial.countersignNames)
      : parsePersonNameList(partial?.countersignName);
  const vicePresidentNames =
    partial?.vicePresidentNames !== undefined
      ? parsePersonNameList(partial.vicePresidentNames)
      : parsePersonNameList(partial?.vicePresidentName);
  const presidentNames = parsePersonNameList(partial?.presidentNames);
  const secretaryNames = parsePersonNameList(partial?.secretaryNames);

  return {
    deputyLeaderNames,
    deputyLeaderName: deputyLeaderNames.join('、'),
    skipDeputyLeader: Boolean(partial?.skipDeputyLeader),
    deptHeadNames,
    deptHeadName: deptHeadNames.join('、'),
    addSignNames,
    addSignName: addSignNames.join('、'),
    countersignNames,
    countersignName: countersignNames.join('、'),
    skipCountersign: Boolean(partial?.skipCountersign),
    vicePresidentNames,
    vicePresidentName: vicePresidentNames.join('、'),
    needPresidentApproval: Boolean(partial?.needPresidentApproval),
    presidentNames,
    needSecretaryApproval: Boolean(partial?.needSecretaryApproval),
    secretaryNames,
  };
}

export function createDefaultOaFlow(partial?: Partial<OaApprovalFlowConfig>): OaApprovalFlowConfig {
  return normalizeOaFlow(partial);
}

export interface PendingInteraction {
  id: string;
  caseId: string;
  kind:
    | 'missing_field'
    | 'rule_proposal'
    | 'submit_confirm'
    | 'offline_files'
    | 'captcha_or_takeover'
    | 'oa_manual_approver'
    | 'stage_error';
  stage: WorkflowStageId | 'intake';
  title: string;
  description: string;
  questions?: MissingFieldQuestion[];
  ruleGap?: RuleGap;
  submitSummary?: {
    stageLabel: string;
    riskLevel: AutonomyLevel;
    keyFields: { label: string; value: string; confidence?: 'high' | 'medium' | 'low'; multiline?: boolean }[];
    /** 致远 OA 专用：可查看全文并在线微调的标题、正文与多人审批人员 */
    oaFullTitle?: string;
    oaFullBody?: string;
    oaFlow?: OaApprovalFlowConfig;
    attachments: string[];
    /** 带本地路径与体积的附件核对清单，支持提交前直接打开核验文件内容 */
    attachmentItems?: {
      id?: string;
      fileName: string;
      localPath: string;
      sizeBytes?: number;
      note?: string;
    }[];
    screenshotPath?: string;
    warnings?: string[];
  };
  offlineFilesRequest?: {
    needFastAcceptanceSigned: boolean;
    fastAcceptanceDraftPath?: string;
    needInvoice: boolean;
    needPhysicalPhoto: boolean;
    extraAttachmentNames?: string[];
  };
  stageErrorInfo?: {
    stageLabel: string;
    reason: string;
    solutions: string[];
    recommendedAction: 'open_settings_sso' | 'open_settings_llm' | 'open_browser' | 'retry';
    targetUrl?: string;
    screenshotPath?: string;
    /** 若提供，允许用户点击「我来示范点一次」直接录制并沉淀到站点交互经验库 */
    teachContext?: {
      system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
      intentKey: string;
      intentLabel: string;
    };
  };
  createdAt: string;
}

export interface LearnedFieldMapping {
  id: string;
  system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
  pageSignature: string;
  labelText: string;
  selectorHint?: string;
  valueSource: SharedFieldKey | 'fixed' | 'memory';
  fixedValue?: string;
  memoryKey?: string;
  confidence: 'high' | 'medium';
  hitCount: number;
  updatedAt: string;
}

export type UiActionType = 'click' | 'fill' | 'select' | 'check' | 'press_key';

export interface LearnedUiAnchor {
  tagName?: string;
  textExact?: string;
  textContains?: string;
  role?: string;
  idHint?: string;
  nameAttr?: string;
  classHint?: string;
  placeholder?: string;
  titleAttr?: string;
  ariaLabel?: string;
  /** 所在 frame URL 的路径片段（兼容 WebVPN 动态前缀） */
  frameUrlHint?: string;
  /** 近似归一化坐标（0..1），在同类多按钮消歧时作次级加权 */
  normX?: number;
  normY?: number;
}

export interface LearnedUiStep {
  action: UiActionType;
  /** 人类可读的操作说明（如「点击左侧搜索放大镜」「勾选人员」「点击顶层确定」） */
  purpose: string;
  anchor: LearnedUiAnchor;
  /** 填写/按键的值模板，支持 {{person_0}} / {{title}} 等占位变量，或固定值 */
  valueTemplate?: string;
}

/**
 * 站点交互动作经验（由通义千问 qwen-vl-max 视觉自愈成功或用户示范一次自动沉淀，
 * 并可覆盖修正错误的脚本预判，下次同页面 0 Token 秒级回放！）
 */
export interface LearnedUiAction {
  id: string;
  system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
  /** 标准化意图键，如 'oa.branch_and_person_select' | 'oa.addsign_flow' | 'procurement.submit' */
  intentKey: string;
  /** 中文意图名称，展示在站点经验库中 */
  intentLabel: string;
  /** 目标页面签名（hostname + pathname） */
  pageSignature: string;
  /** 经过验证成功的原子交互步骤序列 */
  steps: LearnedUiStep[];
  /** 回放成功校验线索（若回放后未达成则自动记失效并重新唤醒视觉 AI 纠偏） */
  verifyHint?: {
    expectTextGone?: string[];
    expectTextPresent?: string[];
    expectPageClosed?: boolean;
  };
  source: 'qwen_vl_rescue' | 'user_teach' | 'imported';
  /** 经验核验状态：人工示范默认以 candidate 候选状态保存，经真实业务验证通过后升级为 verified */
  verificationState?: 'verified' | 'candidate';
  /** 最近一次视觉自愈或人工纠偏的修正原因说明 */
  lastCorrectionNote?: string;
  hitCount: number;
  failCount: number;
  enabled: boolean;
  updatedAt: string;
}

export type OaApprovalLifecycleState =
  | 'not_sent'
  | 'pending_sync'
  | 'in_progress'
  | 'finished'
  | 'rejected'
  | 'withdrawn'
  | 'unknown';

export type ProcurementLifecycleState =
  | 'not_submitted'
  | 'draft'
  | 'preparing'
  | 'in_review'
  | 'approved'
  | 'rejected'
  | 'withdrawn'
  | 'unknown';

export type StageArchiveState = 'none' | 'archived' | 'failed';

export interface StageVerificationHistoryItem {
  verified: boolean;
  summary: string;
  verifiedAt: string;
  businessKey?: string;
  actionType?: string;
  attemptId?: string;
  evidenceSource?: string;
  failureReason?: string;
}

export interface StageVerificationRecord {
  verified: boolean;
  summary: string;
  verifiedAt: string;
  /** 客观业务主键（如 OA summaryId/affairId、采购追踪号、资产入库单号、财务单号） */
  businessKey?: string;
  /** 动作类型 */
  actionType?: 'submit' | 'poll' | 'reexport' | 'readonly_verify' | 'manual_confirm';
  /** 本次执行尝试编号（便于关联日志与防重） */
  attemptId?: string;
  /** 提交/操作前快照说明 */
  beforeValue?: string;
  /** 提交/操作后实测结果说明 */
  afterValue?: string;
  /** 客观证据来源（如 oa_sent_list / procurement_receipt / pdf_content_gate） */
  evidenceSource?: string;
  /** 归档版本号 */
  archiveVersion?: number;
  /** 核验失败或作废原因 */
  failureReason?: string;
  /** 历史核验轨迹（作废旧标志时保留历史不丢失） */
  history?: StageVerificationHistoryItem[];
}

export interface AssetCompletedItemRecord {
  itemKey: string;
  itemName: string;
  bucket: AssetBucket;
  entryNo: string;
  amount: number;
  /** 凭证归档状态：false 表示业务提交已获真实单号但 PDF 尚未归档（重试只重抓 PDF，严禁重复提交入库） */
  archived?: boolean;
  archiveError?: string;
  attachmentId?: string;
  verifiedAt: string;
  archivedAt?: string;
}

export interface PendingSubmitRecord {
  caseVersion?: number;
  attemptId: string;
  submittedAt: string;
  businessKey?: string;
  httpStatus?: number;
  reason: string;
}

export interface CaseData {
  id: string;
  /** 乐观锁版本号（每次落盘自增，防止并发旧快照覆盖新版本） */
  version?: number;
  createdAt: string;
  updatedAt: string;
  /** 用户原始一句话需求描述 */
  rawUserRequest: string;
  /** 前置分支：经费支出部门是否为本部门（true=默认直进采购，false=先走致远OA；可被1万以上规则覆盖） */
  isOwnDeptFunding: boolean;
  /** 预算档位（自动由金额计算，触发 >=1万 动态规则检测） */
  budgetTier: BudgetTier;
  projectName: string;
  shortName: string;
  fundingSource: string;
  fundingCardId?: string;
  applyReason: string;
  projectUsage: string; // 如 教学 / 科研 / 行政
  needSecretaryApproval: 'yes' | 'no' | '';
  applicantName: string;
  applicantPhone: string;
  applicantDept: string;
  oaTitle: string;
  oaBody: string;
  oaDate: string;
  oaTrackingId?: string;
  /** 致远 OA 多节点审批流人员配置（部门副职/部门主管单人，加签/会签/分管校领导支持并列多人） */
  oaFlow?: OaApprovalFlowConfig;
  /** 致远 OA 是否已确认在系统中真实发出（防重启或续跑时重复新建同一请示模板） */
  oaSentConfirmed?: boolean;
  /** 致远 OA 预设加签人员是否已完成加签提交（避免二次回流时重复加签） */
  oaAddSignDone?: boolean;
  /** 致远 OA 流程实例 summaryId（跨节点恒定主键，用于与单节点 affairId 区分防串单） */
  oaSummaryId?: string;
  /** 致远 OA 事项 affairId（打开待办/已发详情时采集，便于精准断点中继） */
  oaAffairId?: string;
  /** 致远 OA 来源审批状态（与归档结果分离记录） */
  oaApprovalState?: OaApprovalLifecycleState;
  /** 致远 OA 审批单归档状态（已办结但 PDF 质检失败时标为 failed，绝不伪装完成或退回等审批） */
  oaArchiveState?: StageArchiveState;
  /** 致远 OA 归档失败原因 */
  oaArchiveError?: string;
  /** 当前 OA 审批环节节点说明（如「已加签给李晋（串发·流程回到我），等待回流」） */
  oaFlowStageNote?: string;
  /** 后台/手动巡检实时采集的当前待办人姓名（如「侯阳青」「林风人」「李晋」「已结束」；回流待同步时清空） */
  oaCurrentApprover?: string;
  lastPollAt?: string;
  lastPollSummary?: string;
  supplierName: string;
  supplierContact: string;
  supplierPhone: string;
  supplierAddress: string;
  reviewerName: string;
  procurementTrackingNo: string;
  procurementSubmitDate: string;
  /** 采购来源系统真实状态（明确区分草稿/准备中/驳回/撤回/审核中/通过） */
  procurementStatus?: ProcurementLifecycleState;
  /** 采购申请表归档状态 */
  procurementArchiveState?: StageArchiveState;
  /** 采购归档失败原因 */
  procurementArchiveError?: string;
  deliveryDate: string;
  acceptanceDate: string;
  acceptanceSummary: string;
  financeBizNo: string;
  financeExpenseRow: string; // 默认：委托业务费
  assetEntryNos: string[];
  /** 资产明细业务提交与归档断点记录（支持“已入库未归档”独立重抓，多条物资中途失败重跑绝不重复提交前序条目） */
  assetCompletedItems?: AssetCompletedItemRecord[];
  /** 已发出外部写请求但尚未收到明确业务回执的未决提交记录（强制先只读查证，严禁再次触发相同 POST！） */
  pendingSubmit?: Partial<Record<WorkflowStageId, PendingSubmitRecord>>;
  items: ProcurementItem[];
  invoices: InvoiceRecord[];
  /** 扩展动态字段（由新规则或 AI 询问后采集的 1 万以上特有字段） */
  extraFields: Record<string, string>;
  stageStatus: Record<WorkflowStageId, StageRunState>;
  /** 各环节客观核验依据（含业务键、动作类型、尝试号、证据来源与历史轨迹） */
  stageVerification?: Partial<Record<WorkflowStageId, StageVerificationRecord>>;
  checkpoint?: CaseCheckpoint;
  pendingInteraction?: PendingInteraction | null;
  archiveDirPath?: string;
}

export interface SupplierPreset {
  id: string;
  name: string;
  contact: string;
  phone: string;
  address?: string;
  bankName?: string;
  bankAccount?: string;
  bankRegion?: string;
}

export interface FundingCardPreset {
  id: string;
  accountNo: string;
  fundName: string;
  department: string;
  owner: string;
  isOwnDept: boolean;
}

export interface AssetPrefsPreset {
  useDept: string;
  eduCategoryCode: string;
  fundSubject: string;
  useDirection: string;
  userName: string;
  storageLocation: string;
}

export interface OaPersonHistory {
  deputyLeaders: string[];
  deptHeads: string[];
  addSigners: string[];
  countersigners: string[];
  vicePresidents: string[];
  presidents: string[];
  secretaries: string[];
}

export interface UserMemoryProfile {
  employeeNo: string;
  applicantName: string;
  applicantPhone: string;
  applicantDept: string;
  suppliers: SupplierPreset[];
  fundingCards: FundingCardPreset[];
  reviewers: string[];
  defaultOaFlow?: OaApprovalFlowConfig;
  /** 按岗位分类的历史常用人员库（供各环节点击蓝色历史标签一键选填） */
  oaHistory?: OaPersonHistory;
  /** 历史常用经费名称与供应商名称（供发起页及后续表单一键点击选填） */
  fundingSourcesHistory?: string[];
  supplierNamesHistory?: string[];
  assetPrefs: AssetPrefsPreset;
  buyerNameKeyword: string;
}

export type LlmProviderId = 'qwen' | 'deepseek' | 'zhipu' | 'doubao' | 'kimi' | 'custom';

export interface LlmProviderConfig {
  provider: LlmProviderId;
  baseUrl: string;
  textModel: string;
  visionModel: string;
  temperature: number;
  hasApiKey?: boolean;
}

export interface PortalSystemEntry {
  system: 'oa' | 'procurement' | 'asset' | 'finance';
  displayName: string;
  iconAliases: string[];
  directUrlHint?: string;
}

export interface StageSubmitPolicy {
  oa: AutonomyLevel;
  procurement: AutonomyLevel;
  asset: AutonomyLevel;
  acceptance: AutonomyLevel;
  finance: AutonomyLevel;
}

export interface AppSettings {
  ssoLoginUrl: string;
  ssoUsername: string;
  hasSsoPassword?: boolean;
  archiveRootDir: string;
  keepAliveMinutes: number;
  pollApprovalMinutes: number;
  /** 是否启用后台不间断自动巡检审批进度与回流待办（默认 true） */
  autoPollEnabled?: boolean;
  /** 脚本受阻或页面结构变化时是否自动唤醒通义千问视觉读屏自愈并沉淀站点经验库（默认 true） */
  visualRescueEnabled?: boolean;
  /** false = 可视浏览器窗口（推荐观察/接管），true = 静默无头运行 */
  headlessMode: boolean;
  chromeExecutablePath: string;
  llm: LlmProviderConfig;
  stageSubmitPolicy: StageSubmitPolicy;
  portalSystems: PortalSystemEntry[];
}

export interface ExecutionLogEntry {
  id: string;
  caseId: string;
  stage: WorkflowStageId | 'intake' | 'session';
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  track: 'rule' | 'script' | 'ai' | 'user' | 'session';
  message: string;
  screenshotPath?: string;
}

export const LLM_PROVIDER_PRESETS: Record<
  LlmProviderId,
  { label: string; baseUrl: string; textModel: string; visionModel: string; hint: string }
> = {
  qwen: {
    label: '阿里云通义千问（推荐默认）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    textModel: 'qwen-plus',
    visionModel: 'qwen-vl-max',
    hint: '阿里云百炼 DashScope OpenAI 兼容模式，文本与报价单/发票视觉理解均衡稳定',
  },
  deepseek: {
    label: 'DeepSeek 深度求索',
    baseUrl: 'https://api.deepseek.com/v1',
    textModel: 'deepseek-chat',
    visionModel: 'deepseek-chat',
    hint: '纯文本表单理解性价比极高（图片识别建议搭配通义千问 VL）',
  },
  zhipu: {
    label: '智谱清言 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    textModel: 'glm-4-plus',
    visionModel: 'glm-4v-plus',
    hint: '智谱开放平台，支持长文本与多模态视觉识别',
  },
  doubao: {
    label: '火山引擎豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    textModel: 'doubao-1-5-pro-32k-250115',
    visionModel: 'doubao-1-5-vision-pro-32k-250115',
    hint: '填写火山方舟推理接入点 ID 或标准模型名',
  },
  kimi: {
    label: '月之暗面 Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    textModel: 'moonshot-v1-32k',
    visionModel: 'moonshot-v1-32k-vision-preview',
    hint: '长上下文报价单与合同文件解析表现优秀',
  },
  custom: {
    label: '自定义 OpenAI 兼容接口（含校内/本地 Ollama）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    textModel: 'qwen2.5:14b',
    visionModel: 'qwen2.5vl:7b',
    hint: '支持任意 OpenAI 兼容代理或局域网私有大模型',
  },
};

export function createDefaultSettings(archiveRootDir = ''): AppSettings {
  return {
    ssoLoginUrl: 'https://sso.fvti.cn/login',
    ssoUsername: '',
    hasSsoPassword: false,
    archiveRootDir,
    keepAliveMinutes: 8,
    pollApprovalMinutes: 1,
    autoPollEnabled: true,
    visualRescueEnabled: true,
    headlessMode: false,
    chromeExecutablePath: '',
    llm: {
      provider: 'qwen',
      baseUrl: LLM_PROVIDER_PRESETS.qwen.baseUrl,
      textModel: LLM_PROVIDER_PRESETS.qwen.textModel,
      visionModel: LLM_PROVIDER_PRESETS.qwen.visionModel,
      temperature: 0.1,
      hasApiKey: false,
    },
    stageSubmitPolicy: {
      oa: 'L3_confirm',
      procurement: 'L2_conditional',
      asset: 'L1_silent',
      acceptance: 'L2_conditional',
      finance: 'L3_confirm',
    },
    portalSystems: [
      {
        system: 'oa',
        displayName: '办公协同（致远OA）',
        iconAliases: ['办公系统', '协同办公', '致远OA', 'OA系统', '办公协同', 'OA'],
        directUrlHint: 'seeyon',
      },
      {
        system: 'procurement',
        displayName: '采购管理系统',
        iconAliases: ['采购管理', '采购系统', '招标采购', '采招系统', '政府采购'],
        directUrlHint: 'purchase',
      },
      {
        system: 'asset',
        displayName: '资产综合管理系统（普诺迪）',
        iconAliases: ['资产管理', '资产系统', '固定资产', '资产综合管理', '国有资产'],
        directUrlHint: 'asset',
      },
      {
        system: 'finance',
        displayName: '网上报账平台（神州浩天）',
        iconAliases: ['网上报账', '财务报销', '财务系统', '自助报账', '财务平台', '财务处'],
        directUrlHint: 'finance',
      },
    ],
  };
}

export function createDefaultOaHistory(): OaPersonHistory {
  return {
    deputyLeaders: [],
    deptHeads: [],
    addSigners: [],
    countersigners: [],
    vicePresidents: [],
    presidents: [],
    secretaries: [],
  };
}

export function createDefaultMemoryProfile(): UserMemoryProfile {
  return {
    employeeNo: '',
    applicantName: '',
    applicantPhone: '',
    applicantDept: '信息工程学院',
    suppliers: [],
    fundingCards: [],
    reviewers: [],
    defaultOaFlow: createDefaultOaFlow(),
    oaHistory: createDefaultOaHistory(),
    fundingSourcesHistory: [],
    supplierNamesHistory: [],
    assetPrefs: {
      useDept: '信息工程学院',
      eduCategoryCode: '',
      fundSubject: '教学',
      useDirection: '教学',
      userName: '',
      storageLocation: '',
    },
    buyerNameKeyword: '福州职业技术',
  };
}

export function createEmptyCase(partial?: Partial<CaseData>): CaseData {
  const now = new Date().toISOString();
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  return {
    id: `case_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    version: 1,
    createdAt: now,
    updatedAt: now,
    rawUserRequest: '',
    isOwnDeptFunding: true,
    budgetTier: 'under_10k',
    projectName: '',
    shortName: '',
    fundingSource: '',
    applyReason: '',
    projectUsage: '教学',
    needSecretaryApproval: '',
    applicantName: '',
    applicantPhone: '',
    applicantDept: '',
    oaTitle: '',
    oaBody: '',
    oaDate: today,
    oaFlow: createDefaultOaFlow(),
    supplierName: '',
    supplierContact: '',
    supplierPhone: '',
    supplierAddress: '',
    reviewerName: '',
    procurementTrackingNo: '',
    procurementSubmitDate: '',
    deliveryDate: today,
    acceptanceDate: today,
    acceptanceSummary: '按要求完成供货及服务，经查验符合要求，验收合格。',
    financeBizNo: '',
    financeExpenseRow: '委托业务费',
    assetEntryNos: [],
    items: [],
    invoices: [],
    extraFields: {},
    stageStatus: {
      oa: 'skipped',
      procurement: 'pending',
      asset: 'pending',
      acceptance: 'pending',
      finance: 'pending',
    },
    pendingInteraction: null,
    ...partial,
  };
}
