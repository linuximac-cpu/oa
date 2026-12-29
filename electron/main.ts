import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AppSettings,
  AssetBucket,
  AttachmentKind,
  formatBeijingDate,
  GoodsSubType,
  ItemKind,
  RuleConfirmationInput,
  WorkflowStageId,
} from '../packages/core';
import { WorkflowOrchestrator } from './engine/orchestrator';
import { PageAgent } from './engine/pageAgent';
import { PortalSystemId, SessionManager } from './engine/sessionManager';
import { QwenClient } from './llm/qwenClient';
import { ArchiveManager } from './store/archiveManager';
import { LocalDb, RuleBookExportBundle } from './store/localDb';
import { SecretStore } from './store/secretStore';

let mainWindow: BrowserWindow | null = null;
let db: LocalDb;
let secrets: SecretStore;
let archive: ArchiveManager;
let qwen: QwenClient;
let session: SessionManager;
let pageAgent: PageAgent;
let orchestrator: WorkflowOrchestrator;

function resolveResourcePaths(): { templatesDir: string; pdfJsDir: string } {
  if (app.isPackaged) {
    return {
      templatesDir: path.join(process.resourcesPath, 'templates'),
      pdfJsDir: path.join(process.resourcesPath, 'pdfjs'),
    };
  }
  const root = path.resolve(__dirname, '..');
  return {
    templatesDir: path.join(root, 'packages', 'core', 'templates'),
    pdfJsDir: path.join(root, 'public', 'pdfjs'),
  };
}

function getSafeSettingsForRenderer(): AppSettings {
  const s = db.getSettings();
  return {
    ...s,
    hasSsoPassword: secrets.hasSecret('ssoPassword'),
    llm: {
      ...s.llm,
      hasApiKey: secrets.hasSecret('llmApiKey'),
    },
  };
}

function broadcastEvent(evt: { type: string; caseId?: string; message?: string }): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('agent:event', evt);
  }
}

function initBackend(): void {
  const userDataDir = app.getPath('userData');
  const defaultArchive = path.join(app.getPath('documents'), '校内事项归档');
  const resPaths = resolveResourcePaths();

  db = new LocalDb(userDataDir, defaultArchive);
  secrets = new SecretStore(userDataDir, safeStorage);
  archive = new ArchiveManager(db, resPaths);

  qwen = new QwenClient(() => ({
    llm: db.getSettings().llm,
    apiKey: secrets.getSecret('llmApiKey'),
    forbiddenSecrets: [secrets.getSecret('ssoPassword')].filter(Boolean),
  }));

  session = new SessionManager(db, secrets, (msg) => {
    broadcastEvent({ type: 'session_status', message: msg });
  });

  pageAgent = new PageAgent(db, qwen);
  orchestrator = new WorkflowOrchestrator(db, archive, qwen, session, pageAgent, (evt) => {
    broadcastEvent(evt);
  });
  orchestrator.startApprovalPolling(true);
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:bootstrap', () => {
    const cases = db.listCases().map((c) => ({
      caseData: c,
      plan: orchestrator.getCasePlan(c),
      attachmentsCount: db.listAttachments(c.id).length,
    }));
    return {
      settings: getSafeSettingsForRenderer(),
      memoryProfile: db.getMemoryProfile(),
      cases,
      learnedRules: db.listLearnedRules(),
      learnedMappings: db.listLearnedMappings(),
      learnedUiActions: db.listLearnedUiActions(),
      sessionSummary: session.getSessionSummary(),
    };
  });

  ipcMain.handle(
    'settings:save',
    (_e, payload: { settingsPatch?: Partial<AppSettings>; ssoPassword?: string; llmApiKey?: string }) => {
      if (payload.ssoPassword !== undefined && payload.ssoPassword !== '__UNCHANGED__') {
        secrets.setSecret('ssoPassword', payload.ssoPassword);
      }
      if (payload.llmApiKey !== undefined && payload.llmApiKey !== '__UNCHANGED__') {
        secrets.setSecret('llmApiKey', payload.llmApiKey);
      }
      if (payload.settingsPatch) {
        db.updateSettings(payload.settingsPatch);
        session.startKeepAlive();
        orchestrator.startApprovalPolling();
      }
      return getSafeSettingsForRenderer();
    }
  );

  ipcMain.handle('memory:save', (_e, patch) => db.updateMemoryProfile(patch));
  ipcMain.handle('memory:remove-history', (_e, bucket, value: string) =>
    db.removeMemoryHistoryItem(bucket, value)
  );
  ipcMain.handle('llm:test', () => qwen.testConnection());
  ipcMain.handle('llm:polish-request', (_e, payload) => orchestrator.polishIntakeDraft(payload));

  ipcMain.handle('session:test-and-scan', async () => {
    const loginRes = await session.ensurePortalLoggedIn();
    if (!loginRes.ok) {
      return { ok: false, needsCaptcha: loginRes.needsCaptcha, message: loginRes.message, icons: [] };
    }
    const icons = await session.scanPortalIcons();
    return { ok: true, message: loginRes.message, icons };
  });

  ipcMain.handle('session:focus-browser', (_e, system?: PortalSystemId) =>
    session.bringBrowserToFront(system)
  );

  ipcMain.handle('session:open-url', async (_e, url?: string) => {
    const targetUrl = url || db.getSettings().ssoLoginUrl;
    const focused = await session.bringBrowserToFront();
    if (focused) return { ok: true, message: '已切换至当前自动化浏览器窗口' };
    try {
      const ctx = await session.ensureBrowser();
      const page = await ctx.newPage();
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      await page.bringToFront().catch(() => {});
      return { ok: true, message: `已打开 ${targetUrl}` };
    } catch {
      await shell.openExternal(targetUrl);
      return { ok: true, message: `已通过系统默认浏览器打开 ${targetUrl}` };
    }
  });

  ipcMain.handle('case:create-intake', (_e, input) => orchestrator.createCaseFromIntake(input));

  ipcMain.handle('case:update-basics', (_e, caseId: string, patch) =>
    orchestrator.updateCaseBasics(caseId, patch)
  );

  ipcMain.handle('case:detail', (_e, caseId: string) => {
    const caseData = db.getCase(caseId);
    if (!caseData) return null;
    return {
      caseData,
      plan: orchestrator.getCasePlan(caseData),
      attachments: db.listAttachments(caseId),
      logs: db.listLogs(caseId),
    };
  });

  ipcMain.handle('case:delete', (_e, caseId: string) => {
    db.deleteCase(caseId);
    return { ok: true };
  });

  ipcMain.handle('case:delete-attachment', (_e, caseId: string, attachmentId: string) => {
    const ok = archive.removeAttachment(caseId, attachmentId);
    broadcastEvent({ type: 'case_updated', caseId });
    return { ok };
  });

  ipcMain.handle('case:mark-awaiting-approval', (_e, caseId: string, stage: WorkflowStageId) =>
    orchestrator.markStageAwaitingApproval(caseId, stage)
  );

  ipcMain.handle(
    'case:update-item',
    (
      _e,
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
    ) => orchestrator.updateCaseItem(caseId, itemId, patch)
  );

  ipcMain.handle('case:resolve-rule', (_e, caseId: string, confirmation: RuleConfirmationInput) =>
    orchestrator.resolveRuleProposal(caseId, confirmation)
  );

  ipcMain.handle('case:resolve-fields', (_e, caseId: string, answers: Record<string, string>) =>
    orchestrator.resolveMissingFields(caseId, answers)
  );

  ipcMain.handle(
    'case:advance',
    (
      _e,
      caseId: string,
      options?: {
        forceSubmitCurrentStage?: boolean;
        targetStage?: WorkflowStageId;
        confirmRecreateAfterVerify?: boolean;
        oaSubmitEdits?: {
          oaTitle?: string;
          oaBody?: string;
          oaFlow?: import('../packages/core').OaApprovalFlowConfig;
        };
      }
    ) => orchestrator.advanceCase(caseId, options)
  );

  ipcMain.handle('case:poll-approvals', () => orchestrator.pollAllWaitingApprovals());

  ipcMain.handle('case:verify-stage-readonly', (_e, caseId: string, stage: 'oa' | 'procurement') =>
    orchestrator.verifyCaseStageReadOnly(caseId, stage)
  );

  ipcMain.handle('case:reexport-pdf', (_e, caseId: string, stage: 'oa' | 'procurement') =>
    orchestrator.reexportStagePdf(caseId, stage)
  );

  ipcMain.handle(
    'case:import-files',
    async (_e, caseId: string, filePaths: string[], explicitKind?: AttachmentKind) => {
      const caseData = db.getCase(caseId);
      if (!caseData) throw new Error('事项不存在');
      const results = [];
      for (const fp of filePaths) {
        const res = await archive.importExternalFile(caseData, fp, explicitKind);
        db.appendLog({
          caseId,
          stage: 'intake',
          level: 'info',
          track: 'rule',
          message: `导入附件自动识别为「${res.detectedCategoryLabel}」，规范改名归档：${res.attachment.fileName}`,
        });
        results.push(res);
      }
      const latest = db.getCase(caseId);
      if (latest?.pendingInteraction?.kind === 'offline_files') {
        latest.pendingInteraction = null;
        db.upsertCase(latest);
      }
      broadcastEvent({ type: 'case_updated', caseId });
      return results;
    }
  );

  ipcMain.handle('case:gen-fast-acceptance', async (_e, caseId: string) => {
    const caseData = db.getCase(caseId);
    if (!caseData) throw new Error('事项不存在');
    const att = await archive.generateAndArchiveFastAcceptance(caseData);
    broadcastEvent({ type: 'case_updated', caseId });
    return att;
  });

  ipcMain.handle('rules:list', () => ({
    learnedRules: db.listLearnedRules(),
    learnedMappings: db.listLearnedMappings(),
    learnedUiActions: db.listLearnedUiActions(),
  }));

  ipcMain.handle('rules:add-natural', async (_e, naturalText: string) => {
    const compiled = await qwen.compileNaturalLanguageRule(naturalText);
    const now = new Date().toISOString();
    return db.upsertLearnedRule({
      ...compiled,
      id: `rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: now,
      updatedAt: now,
    });
  });

  ipcMain.handle('rules:toggle', (_e, ruleId: string, enabled: boolean) => {
    const rule = db.listLearnedRules().find((r) => r.id === ruleId);
    if (!rule) return null;
    return db.upsertLearnedRule({ ...rule, enabled });
  });

  ipcMain.handle('rules:delete', (_e, ruleId: string) => {
    db.deleteLearnedRule(ruleId);
    return { ok: true };
  });

  ipcMain.handle('ui-actions:toggle', (_e, actionId: string, enabled: boolean) => {
    db.toggleLearnedUiAction(actionId, enabled);
    return { ok: true };
  });

  ipcMain.handle('ui-actions:delete', (_e, actionId: string) => {
    db.deleteLearnedUiAction(actionId);
    return { ok: true };
  });

  ipcMain.handle('mappings:delete', (_e, mappingId: string) => {
    db.deleteLearnedMapping(mappingId);
    return { ok: true };
  });

  ipcMain.handle(
    'ui-actions:teach',
    (
      _e,
      payload: {
        caseId?: string;
        system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
        intentKey: string;
        intentLabel: string;
      }
    ) => orchestrator.teachUiAction(payload)
  );

  ipcMain.handle('rules:export', async () => {
    const bundle = db.exportRuleBook();
    const res = await dialog.showSaveDialog({
      title: '导出校内业务规则包（可分享给同部门新人导入）',
      defaultPath: `校内业务规则包_${formatBeijingDate()}.json`,
      filters: [{ name: 'JSON 规则包', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    fs.writeFileSync(res.filePath, JSON.stringify(bundle, null, 2), 'utf8');
    return { canceled: false, filePath: res.filePath };
  });

  ipcMain.handle('rules:import', async () => {
    const res = await dialog.showOpenDialog({
      title: '导入校内业务规则包',
      properties: ['openFile'],
      filters: [{ name: 'JSON 规则包', extensions: ['json'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return { canceled: true };
    const raw = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8')) as RuleBookExportBundle;
    const imported = db.importRuleBook(raw);
    return { canceled: false, ...imported };
  });

  ipcMain.handle('dialog:save-pasted-image', (_e, base64Data: string, ext = 'png') => {
    const dir = path.join(os.tmpdir(), 'fvti-oa-pasted');
    fs.mkdirSync(dir, { recursive: true });
    const cleanExt = ext.replace(/[^a-zA-Z0-9]/g, '') || 'png';
    const filePath = path.join(dir, `pasted_quote_${Date.now()}.${cleanExt}`);
    const cleanB64 = base64Data.replace(/^data:[^;]+;base64,/, '');
    fs.writeFileSync(filePath, Buffer.from(cleanB64, 'base64'));
    return filePath;
  });

  ipcMain.handle(
    'dialog:pick-files',
    async (_e, options?: { title?: string; filters?: { name: string; extensions: string[] }[]; multi?: boolean }) => {
      const res = await dialog.showOpenDialog({
        title: options?.title || '选择文件',
        properties: options?.multi ? ['openFile', 'multiSelections'] : ['openFile'],
        filters: options?.filters,
      });
      return res.canceled ? [] : res.filePaths;
    }
  );

  ipcMain.handle('dialog:pick-directory', async () => {
    const res = await dialog.showOpenDialog({
      title: '选择本地归档根目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle('shell:open-path', async (_e, targetPath: string) => {
    if (!targetPath || !fs.existsSync(targetPath)) return { ok: false, message: '文件或目录不存在' };
    const err = await shell.openPath(targetPath);
    return { ok: !err, message: err || '已打开' };
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 980,
    minHeight: 680,
    title: '校内事项全流程代办助手',
    backgroundColor: '#f5f7fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

// 同一用户目录仅允许一个主进程写入 LocalDb 和办理外部业务。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else app.whenReady().then(() => {
  initBackend();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', async () => {
  orchestrator?.stopApprovalPolling();
  await session?.close();
  if (process.platform !== 'darwin') app.quit();
});
