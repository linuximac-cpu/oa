import { contextBridge, ipcRenderer, webUtils } from 'electron';

const oaApi = {
  // 文件拖放真实本地路径提取（Electron 32+ 必需）
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },

  // 初始化快照
  getBootstrap: () => ipcRenderer.invoke('app:bootstrap'),

  // 设置与凭据（密码与 API Key 只进不出）
  saveSettings: (payload: {
    settingsPatch?: Record<string, unknown>;
    ssoPassword?: string;
    llmApiKey?: string;
  }) => ipcRenderer.invoke('settings:save', payload),
  saveMemoryProfile: (patch: Record<string, unknown>) => ipcRenderer.invoke('memory:save', patch),
  removeMemoryHistoryItem: (bucket: string, value: string) =>
    ipcRenderer.invoke('memory:remove-history', bucket, value),
  testLlmConnection: () => ipcRenderer.invoke('llm:test'),
  polishIntakeDraft: (payload: {
    userRequest: string;
    itemsRawText?: string;
    fundingChannelText?: string;
    attachmentPaths?: string[];
  }) => ipcRenderer.invoke('llm:polish-request', payload),
  testPortalLoginAndScan: () => ipcRenderer.invoke('session:test-and-scan'),
  bringBrowserToFront: (system?: string) => ipcRenderer.invoke('session:focus-browser', system),
  openSystemUrlInBrowser: (url?: string) => ipcRenderer.invoke('session:open-url', url),

  // 事项全生命周期
  createCaseFromIntake: (input: Record<string, unknown>) => ipcRenderer.invoke('case:create-intake', input),
  updateCaseBasics: (caseId: string, patch: Record<string, unknown>) =>
    ipcRenderer.invoke('case:update-basics', caseId, patch),
  getCaseDetail: (caseId: string) => ipcRenderer.invoke('case:detail', caseId),
  deleteCase: (caseId: string) => ipcRenderer.invoke('case:delete', caseId),
  deleteCaseAttachment: (caseId: string, attachmentId: string) =>
    ipcRenderer.invoke('case:delete-attachment', caseId, attachmentId),
  markStageAwaitingApproval: (caseId: string, stage: string) =>
    ipcRenderer.invoke('case:mark-awaiting-approval', caseId, stage),
  updateCaseItem: (caseId: string, itemId: string, patch: Record<string, unknown>) =>
    ipcRenderer.invoke('case:update-item', caseId, itemId, patch),
  resolveRuleProposal: (caseId: string, confirmation: Record<string, unknown>) =>
    ipcRenderer.invoke('case:resolve-rule', caseId, confirmation),
  resolveMissingFields: (caseId: string, answers: Record<string, string>) =>
    ipcRenderer.invoke('case:resolve-fields', caseId, answers),
  advanceCase: (caseId: string, options?: Record<string, unknown>) =>
    ipcRenderer.invoke('case:advance', caseId, options),
  pollApprovals: () => ipcRenderer.invoke('case:poll-approvals'),
  verifyStageReadOnly: (caseId: string, stage: 'oa' | 'procurement') =>
    ipcRenderer.invoke('case:verify-stage-readonly', caseId, stage),
  reexportStagePdf: (caseId: string, stage: 'oa' | 'procurement') =>
    ipcRenderer.invoke('case:reexport-pdf', caseId, stage),
  importCaseFiles: (caseId: string, filePaths: string[], explicitKind?: string) =>
    ipcRenderer.invoke('case:import-files', caseId, filePaths, explicitKind),
  generateFastAcceptance: (caseId: string) => ipcRenderer.invoke('case:gen-fast-acceptance', caseId),

  // 动态自学习业务规则库 & 站点交互经验库
  listRules: () => ipcRenderer.invoke('rules:list'),
  addNaturalRule: (naturalText: string) => ipcRenderer.invoke('rules:add-natural', naturalText),
  toggleRule: (ruleId: string, enabled: boolean) => ipcRenderer.invoke('rules:toggle', ruleId, enabled),
  deleteRule: (ruleId: string) => ipcRenderer.invoke('rules:delete', ruleId),
  toggleUiAction: (actionId: string, enabled: boolean) =>
    ipcRenderer.invoke('ui-actions:toggle', actionId, enabled),
  deleteUiAction: (actionId: string) => ipcRenderer.invoke('ui-actions:delete', actionId),
  deleteMapping: (mappingId: string) => ipcRenderer.invoke('mappings:delete', mappingId),
  teachUiAction: (payload: {
    caseId?: string;
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    intentLabel: string;
  }) => ipcRenderer.invoke('ui-actions:teach', payload),
  exportRuleBook: () => ipcRenderer.invoke('rules:export'),
  importRuleBook: () => ipcRenderer.invoke('rules:import'),

  // 本地文件、剪贴板截图保存与系统对话框
  savePastedImage: (base64Data: string, ext?: string) =>
    ipcRenderer.invoke('dialog:save-pasted-image', base64Data, ext),
  pickFiles: (options?: { title?: string; filters?: { name: string; extensions: string[] }[]; multi?: boolean }) =>
    ipcRenderer.invoke('dialog:pick-files', options),
  pickDirectory: () => ipcRenderer.invoke('dialog:pick-directory'),
  openPath: (targetPath: string) => ipcRenderer.invoke('shell:open-path', targetPath),

  // 实时事件订阅
  onEvent: (cb: (evt: { type: string; caseId?: string; message?: string }) => void) => {
    const listener = (_e: Electron.IpcRendererEvent, evt: { type: string; caseId?: string; message?: string }) => {
      cb(evt);
    };
    ipcRenderer.on('agent:event', listener);
    return () => ipcRenderer.removeListener('agent:event', listener);
  },
};

contextBridge.exposeInMainWorld('oaApi', oaApi);
