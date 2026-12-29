import {
  AppSettings,
  AssetBucket,
  AttachmentMeta,
  CaseData,
  EnhancedWorkflowPlan,
  ExecutionLogEntry,
  GoodsSubType,
  ItemKind,
  LearnedBusinessRule,
  LearnedFieldMapping,
  LearnedUiAction,
  RuleConfirmationInput,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../packages/core';

export interface CaseListSummary {
  caseData: CaseData;
  plan: EnhancedWorkflowPlan;
  attachmentsCount: number;
}

export interface CaseDetailResponse {
  caseData: CaseData;
  plan: EnhancedWorkflowPlan;
  attachments: AttachmentMeta[];
  logs: ExecutionLogEntry[];
}

export interface BootstrapResponse {
  settings: AppSettings;
  memoryProfile: UserMemoryProfile;
  cases: CaseListSummary[];
  learnedRules: LearnedBusinessRule[];
  learnedMappings: LearnedFieldMapping[];
  learnedUiActions: LearnedUiAction[];
  sessionSummary: {
    browserOpen: boolean;
    portalOnline: boolean;
    openSystems: string[];
    lastActivityAt: number;
  };
}

export interface PolishDraftResponse {
  usedLlm: boolean;
  projectName: string;
  shortName: string;
  oaTitle: string;
  oaBody: string;
  applyReason: string;
}

export interface OaDesktopBridge {
  getPathForFile(file: File): string;
  getBootstrap(): Promise<BootstrapResponse>;
  saveSettings(payload: {
    settingsPatch?: Partial<AppSettings>;
    ssoPassword?: string;
    llmApiKey?: string;
  }): Promise<AppSettings>;
  saveMemoryProfile(patch: Partial<UserMemoryProfile>): Promise<UserMemoryProfile>;
  removeMemoryHistoryItem(
    bucket:
      | 'deputyLeaders'
      | 'deptHeads'
      | 'addSigners'
      | 'countersigners'
      | 'vicePresidents'
      | 'presidents'
      | 'secretaries'
      | 'fundingSources'
      | 'supplierNames'
      | 'reviewers',
    value: string
  ): Promise<UserMemoryProfile>;
  testLlmConnection(): Promise<{ ok: boolean; model: string; message: string }>;
  polishIntakeDraft(payload: {
    userRequest: string;
    itemsRawText?: string;
    fundingChannelText?: string;
    attachmentPaths?: string[];
  }): Promise<PolishDraftResponse>;
  testPortalLoginAndScan(): Promise<{
    ok: boolean;
    needsCaptcha?: boolean;
    message: string;
    icons: { text: string; href?: string; matchedSystem?: string }[];
  }>;
  bringBrowserToFront(system?: string): Promise<boolean>;
  openSystemUrlInBrowser(url?: string): Promise<{ ok: boolean; message: string }>;

  createCaseFromIntake(input: {
    userRequest: string;
    itemsRawText?: string;
    fundingChannelText?: string;
    isOwnDeptFunding?: boolean;
    supplierText?: string;
    fundingCardId?: string;
    imagePaths?: string[];
    attachmentPaths?: string[];
    polishedProjectName?: string;
    polishedShortName?: string;
    polishedOaTitle?: string;
    polishedOaBody?: string;
    polishedApplyReason?: string;
    oaFlow?: import('../../packages/core').OaApprovalFlowConfig;
  }): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan; intake: { aiSummary: string; usedLlm: boolean } }>;
  updateCaseBasics(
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
      oaFlow?: import('../../packages/core').OaApprovalFlowConfig;
      newAttachmentPaths?: string[];
      newImagePaths?: string[];
    }
  ): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan }>;
  getCaseDetail(caseId: string): Promise<CaseDetailResponse | null>;
  deleteCase(caseId: string): Promise<{ ok: boolean }>;
  deleteCaseAttachment(caseId: string, attachmentId: string): Promise<{ ok: boolean }>;
  markStageAwaitingApproval(caseId: string, stage: WorkflowStageId): Promise<CaseData>;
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
  ): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan }>;
  resolveRuleProposal(
    caseId: string,
    confirmation: RuleConfirmationInput
  ): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan; savedRule?: LearnedBusinessRule }>;
  resolveMissingFields(caseId: string, answers: Record<string, string>): Promise<CaseData>;
  advanceCase(
    caseId: string,
    options?: {
      forceSubmitCurrentStage?: boolean;
      targetStage?: WorkflowStageId;
      confirmRecreateAfterVerify?: boolean;
      oaSubmitEdits?: {
        oaTitle?: string;
        oaBody?: string;
        oaFlow?: import('../../packages/core').OaApprovalFlowConfig;
      };
    }
  ): Promise<{ caseData: CaseData; result: { outcome: string; message: string } }>;
  pollApprovals(): Promise<{ checked: number; advanced: string[]; summaries?: string[] }>;
  verifyStageReadOnly(
    caseId: string,
    stage: 'oa' | 'procurement'
  ): Promise<{ ok: boolean; found: boolean; state?: string; message: string }>;
  reexportStagePdf(caseId: string, stage: 'oa' | 'procurement'): Promise<{ ok: boolean; message: string }>;
  importCaseFiles(
    caseId: string,
    filePaths: string[],
    explicitKind?: string
  ): Promise<{ attachment: AttachmentMeta; detectedCategoryLabel: string; warnings: string[] }[]>;
  generateFastAcceptance(caseId: string): Promise<AttachmentMeta>;

  listRules(): Promise<{
    learnedRules: LearnedBusinessRule[];
    learnedMappings: LearnedFieldMapping[];
    learnedUiActions: LearnedUiAction[];
  }>;
  addNaturalRule(naturalText: string): Promise<LearnedBusinessRule>;
  toggleRule(ruleId: string, enabled: boolean): Promise<LearnedBusinessRule | null>;
  deleteRule(ruleId: string): Promise<{ ok: boolean }>;
  toggleUiAction(actionId: string, enabled: boolean): Promise<{ ok: boolean }>;
  deleteUiAction(actionId: string): Promise<{ ok: boolean }>;
  deleteMapping(mappingId: string): Promise<{ ok: boolean }>;
  teachUiAction(payload: {
    caseId?: string;
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    intentLabel: string;
  }): Promise<{ ok: boolean; message: string }>;
  exportRuleBook(): Promise<{ canceled: boolean; filePath?: string }>;
  importRuleBook(): Promise<{
    canceled: boolean;
    addedRules?: number;
    addedMappings?: number;
    addedUiActions?: number;
  }>;

  savePastedImage(base64Data: string, ext?: string): Promise<string>;
  pickFiles(options?: {
    title?: string;
    filters?: { name: string; extensions: string[] }[];
    multi?: boolean;
  }): Promise<string[]>;
  pickDirectory(): Promise<string | null>;
  openPath(targetPath: string): Promise<{ ok: boolean; message: string }>;
  onEvent(cb: (evt: { type: string; caseId?: string; message?: string }) => void): () => void;
}

declare global {
  interface Window {
    oaApi?: OaDesktopBridge;
  }
}
