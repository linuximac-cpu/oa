import { contextBridge, ipcRenderer } from 'electron';

const oaApi = {
  // 初始化快照
  getBootstrap: () => ipcRenderer.invoke('app:bootstrap'),

  // 设置与凭据（密码与 API Key 只进不出，前端仅获知 hasSsoPassword / hasApiKey）
  saveSettings: (payload: {
    settingsPatch?: Record<string, unknown>;
    ssoPassword?: string;
    llmApiKey?: string;
  }) => ipcRenderer.invoke('settings:save', payload),
  saveMemoryProfile: (patch: Record<string, unknown>) => ipcRenderer.invoke('memory:save', patch),
  testLlmConnection: () => ipcRenderer.invoke('llm:test'),
  testPortalLoginAndScan: () => ipcRenderer.invoke('session:test-and-scan'),
  bringBrowserToFront: (system?: string) => ipcRenderer.invoke('session:focus-browser', system),

  // 事项全生命周期
  createCaseFromIntake: (input: Record<string, unknown>) => ipcRenderer.invoke('case:create-intake', input),
  getCaseDetail: (caseId: string) => ipcRenderer.invoke('case:detail', caseId),
  deleteCase: (caseId: string) => ipcRenderer.invoke('case:delete', caseId),
  resolveRuleProposal: (caseId: string, confirmation: Record<string, unknown>) =>
    ipcRenderer.invoke('case:resolve-rule', caseId, confirmation),
  resolveMissingFields: (caseId: string, answers: Record<string, string>) =>
    ipcRenderer.invoke('case:resolve-fields', caseId, answers),
  advanceCase: (caseId: string, options?: { forceSubmitCurrentStage?: boolean; targetStage?: string }) =>
    ipcRenderer.invoke('case:advance', caseId, options),
  pollApprovals: () => ipcRenderer.invoke('case:poll-approvals'),
  importCaseFiles: (caseId: string, filePaths: string[], explicitKind?: string) =>
    ipcRenderer.invoke('case:import-files', caseId, filePaths, explicitKind),
  generateFastAcceptance: (caseId: string) => ipcRenderer.invoke('case:gen-fast-acceptance', caseId),

  // 动态自学习业务规则库
  listRules: () => ipcRenderer.invoke('rules:list'),
  addNaturalRule: (naturalText: string) => ipcRenderer.invoke('rules:add-natural', naturalText),
  toggleRule: (ruleId: string, enabled: boolean) => ipcRenderer.invoke('rules:toggle', ruleId, enabled),
  deleteRule: (ruleId: string) => ipcRenderer.invoke('rules:delete', ruleId),
  exportRuleBook: () => ipcRenderer.invoke('rules:export'),
  importRuleBook: () => ipcRenderer.invoke('rules:import'),

  // 本地文件与系统对话框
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
