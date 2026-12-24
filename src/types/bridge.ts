import {
  AppSettings,
  AttachmentMeta,
  CaseData,
  EnhancedWorkflowPlan,
  ExecutionLogEntry,
  LearnedBusinessRule,
  LearnedFieldMapping,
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
  sessionSummary: {
    browserOpen: boolean;
    portalOnline: boolean;
    openSystems: string[];
    lastActivityAt: number;
  };
}

export interface OaDesktopBridge {
  getBootstrap(): Promise<BootstrapResponse>;
  saveSettings(payload: {
    settingsPatch?: Partial<AppSettings>;
    ssoPassword?: string;
    llmApiKey?: string;
  }): Promise<AppSettings>;
  saveMemoryProfile(patch: Partial<UserMemoryProfile>): Promise<UserMemoryProfile>;
  testLlmConnection(): Promise<{ ok: boolean; model: string; message: string }>;
  testPortalLoginAndScan(): Promise<{
    ok: boolean;
    needsCaptcha?: boolean;
    message: string;
    icons: { text: string; href?: string; matchedSystem?: string }[];
  }>;
  bringBrowserToFront(system?: string): Promise<boolean>;

  createCaseFromIntake(input: {
    userRequest: string;
    itemsRawText?: string;
    fundingChannelText?: string;
    isOwnDeptFunding?: boolean;
    supplierText?: string;
    fundingCardId?: string;
    imagePaths?: string[];
    attachmentPaths?: string[];
  }): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan; intake: { aiSummary: string; usedLlm: boolean } }>;
  getCaseDetail(caseId: string): Promise<CaseDetailResponse | null>;
  deleteCase(caseId: string): Promise<{ ok: boolean }>;
  resolveRuleProposal(
    caseId: string,
    confirmation: RuleConfirmationInput
  ): Promise<{ caseData: CaseData; plan: EnhancedWorkflowPlan; savedRule?: LearnedBusinessRule }>;
  resolveMissingFields(caseId: string, answers: Record<string, string>): Promise<CaseData>;
  advanceCase(
    caseId: string,
    options?: { forceSubmitCurrentStage?: boolean; targetStage?: WorkflowStageId }
  ): Promise<{ caseData: CaseData; result: { outcome: string; message: string } }>;
  pollApprovals(): Promise<{ checked: number; advanced: string[] }>;
  importCaseFiles(
    caseId: string,
    filePaths: string[],
    explicitKind?: string
  ): Promise<{ attachment: AttachmentMeta; warnings: string[] }[]>;
  generateFastAcceptance(caseId: string): Promise<AttachmentMeta>;

  listRules(): Promise<{ learnedRules: LearnedBusinessRule[]; learnedMappings: LearnedFieldMapping[] }>;
  addNaturalRule(naturalText: string): Promise<LearnedBusinessRule>;
  toggleRule(ruleId: string, enabled: boolean): Promise<LearnedBusinessRule | null>;
  deleteRule(ruleId: string): Promise<{ ok: boolean }>;
  exportRuleBook(): Promise<{ canceled: boolean; filePath?: string }>;
  importRuleBook(): Promise<{ canceled: boolean; addedRules?: number; addedMappings?: number }>;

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
