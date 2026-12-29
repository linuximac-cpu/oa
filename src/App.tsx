import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Bot, Inbox, PlusCircle, Settings } from 'lucide-react';
import {
  AppSettings,
  AssetBucket,
  createDefaultMemoryProfile,
  createDefaultSettings,
  GoodsSubType,
  ItemKind,
  LearnedBusinessRule,
  LearnedFieldMapping,
  LearnedUiAction,
  OaApprovalFlowConfig,
  RuleConfirmationInput,
  UserMemoryProfile,
  WorkflowStageId,
} from '../packages/core';
import { HistoryRemoveBucket } from './components/OaFlowEditor';
import { CasesBoardPage } from './pages/CasesBoardPage';
import { NewCasePage } from './pages/NewCasePage';
import { RuleBookPage } from './pages/RuleBookPage';
import { SettingsPage } from './pages/SettingsPage';
import { CaseDetailResponse, CaseListSummary } from './types/bridge';

type TabId = 'new' | 'cases' | 'rules' | 'settings';

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('new');
  const [tabHistory, setTabHistory] = useState<TabId[]>([]);
  const [editingCaseDetail, setEditingCaseDetail] = useState<CaseDetailResponse | null>(null);
  const [settings, setSettings] = useState<AppSettings>(() => createDefaultSettings());
  const [memoryProfile, setMemoryProfile] = useState<UserMemoryProfile>(() => createDefaultMemoryProfile());
  const [cases, setCases] = useState<CaseListSummary[]>([]);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<CaseDetailResponse | null>(null);
  const [learnedRules, setLearnedRules] = useState<LearnedBusinessRule[]>([]);
  const [learnedMappings, setLearnedMappings] = useState<LearnedFieldMapping[]>([]);
  const [learnedUiActions, setLearnedUiActions] = useState<LearnedUiAction[]>([]);
  const [portalOnline, setPortalOnline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? '' : curr));
    }, 5500);
  }, []);

  const navigateTo = useCallback(
    (nextTab: TabId, clearEdit = true) => {
      if (clearEdit && nextTab !== 'new') {
        setEditingCaseDetail(null);
      }
      if (nextTab === activeTab) return;
      setTabHistory((prev) => [...prev.slice(-15), activeTab]);
      setActiveTab(nextTab);
    },
    [activeTab]
  );

  const goBack = useCallback(() => {
    if (editingCaseDetail) {
      setEditingCaseDetail(null);
      setActiveTab('cases');
      return;
    }
    setTabHistory((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setActiveTab(last);
      return prev.slice(0, -1);
    });
  }, [editingCaseDetail]);

  const refreshAll = useCallback(
    async (focusCaseId?: string | null) => {
      const api = window.oaApi;
      if (!api) return;
      const boot = await api.getBootstrap();
      setSettings(boot.settings);
      setMemoryProfile(boot.memoryProfile);
      setCases(boot.cases);
      setLearnedRules(boot.learnedRules);
      setLearnedMappings(boot.learnedMappings);
      setLearnedUiActions(boot.learnedUiActions || []);
      setPortalOnline(boot.sessionSummary.portalOnline);

      const candidateId =
        focusCaseId !== undefined
          ? focusCaseId
          : selectedCaseId || boot.cases[0]?.caseData.id || null;
      const validId =
        candidateId && boot.cases.some((c) => c.caseData.id === candidateId)
          ? candidateId
          : boot.cases[0]?.caseData.id || null;

      setSelectedCaseId(validId);
      if (validId) {
        const d = await api.getCaseDetail(validId);
        setSelectedDetail(d);
        if (editingCaseDetail && editingCaseDetail.caseData.id === validId && d) {
          setEditingCaseDetail(d);
        }
      } else {
        setSelectedDetail(null);
      }
    },
    [selectedCaseId, editingCaseDetail]
  );

  useEffect(() => {
    void refreshAll();
    const unsub = window.oaApi?.onEvent((evt) => {
      if (evt.message && (evt.type === 'notification' || evt.type === 'session_status')) {
        showToast(evt.message);
      }
      if (evt.type === 'case_updated') {
        void refreshAll(evt.caseId || undefined);
      }
    });
    return () => {
      unsub?.();
    };
  }, [refreshAll, showToast]);

  const handleSelectCase = async (caseId: string) => {
    setSelectedCaseId(caseId);
    if (!window.oaApi) return;
    const d = await window.oaApi.getCaseDetail(caseId);
    setSelectedDetail(d);
  };

  const handleEditCase = async (caseId: string) => {
    if (!window.oaApi) return;
    const d = await window.oaApi.getCaseDetail(caseId);
    if (!d) return;
    setEditingCaseDetail(d);
    navigateTo('new', false);
  };

  const handleRemoveHistoryItem = async (bucket: HistoryRemoveBucket, value: string) => {
    if (!window.oaApi) return;
    const updated = await window.oaApi.removeMemoryHistoryItem(bucket, value);
    setMemoryProfile(updated);
    showToast(`已从常用历史快捷选项中移除「${value}」`);
  };

  const handleImportCasePaths = async (caseId: string, filePaths: string[], explicitKind?: string) => {
    if (!window.oaApi || filePaths.length === 0) return;
    setBusy(true);
    try {
      const res = await window.oaApi.importCaseFiles(caseId, filePaths, explicitKind);
      await refreshAll(caseId);
      const names = res.map((r) => `${r.attachment.fileName}（${r.detectedCategoryLabel}）`).join('、');
      showToast(`已自动识别并规范改名归档：${names}`);
    } catch (err) {
      showToast(`${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const attentionCount = cases.filter((c) => Boolean(c.caseData.pendingInteraction)).length;
  const canGoBack = tabHistory.length > 0 || Boolean(editingCaseDetail);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Bot size={20} />
          </div>
          <div>
            <div className="brand-title">校内事项代办助手</div>
            <div className="brand-sub">AI + RPA 全流程自动办理</div>
          </div>
        </div>

        <button
          className={`nav-btn ${activeTab === 'new' ? 'active' : ''}`}
          onClick={() => {
            setEditingCaseDetail(null);
            navigateTo('new');
          }}
        >
          <PlusCircle size={17} /> 发起新事项
        </button>

        <button className={`nav-btn ${activeTab === 'cases' ? 'active' : ''}`} onClick={() => navigateTo('cases')}>
          <Inbox size={17} /> 我的事项
          {attentionCount > 0 ? (
            <span className="nav-badge" style={{ background: '#f59e0b' }}>
              {attentionCount} 待处理
            </span>
          ) : (
            cases.length > 0 && <span className="nav-badge">{cases.length}</span>
          )}
        </button>

        <button className={`nav-btn ${activeTab === 'rules' ? 'active' : ''}`} onClick={() => navigateTo('rules')}>
          <BookOpen size={17} /> 校内规则库
          {learnedRules.length > 0 && <span className="nav-badge">{learnedRules.length}</span>}
        </button>

        <button className={`nav-btn ${activeTab === 'settings' ? 'active' : ''}`} onClick={() => navigateTo('settings')}>
          <Settings size={17} /> 一次配置
        </button>

        <div className="sidebar-footer">
          <div>
            <span className={`status-dot ${portalOnline ? 'online' : 'idle'}`} />
            门户会话：{portalOnline ? '在线保活中' : '待启动'}
          </div>
          <div>
            模型：{settings.llm.textModel}
            {settings.llm.hasApiKey ? ' · 已配置' : ' · 本地兜底'}
          </div>
        </div>
      </aside>

      <main className="main-area">
        {/* 保持发起新事项页常驻挂载，切到其他页再点「返回上一层」时绝不丢失已填草稿 */}
        <div style={{ display: activeTab === 'new' ? 'block' : 'none' }}>
          <NewCasePage
            memoryProfile={memoryProfile}
            busy={busy}
            canGoBack={canGoBack}
            onGoBack={goBack}
            editingCase={editingCaseDetail}
            onCancelEdit={() => {
              setEditingCaseDetail(null);
              navigateTo('cases');
            }}
            onOpenPath={async (p) => {
              const res = await window.oaApi?.openPath(p);
              if (res && !res.ok) showToast(res.message);
            }}
            onDeleteAttachment={async (caseId, attachmentId) => {
              await window.oaApi?.deleteCaseAttachment(caseId, attachmentId);
              await refreshAll(caseId);
              showToast('已删除该附件及其归档副本');
            }}
            onRemoveHistoryItem={handleRemoveHistoryItem}
            onPickFiles={async (kind) => {
              if (!window.oaApi) return [];
              return window.oaApi.pickFiles({
                title: kind === 'images' ? '选择报价单照片/截图' : '选择工作簿(.xlsx)/电子发票/预算明细等附件',
                multi: true,
                filters:
                  kind === 'images'
                    ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
                    : [{ name: '工作簿与文档', extensions: ['xlsx', 'csv', 'pdf', 'docx', 'png', 'jpg'] }],
              });
            }}
            onSavePastedImage={async (base64, ext) => {
              if (!window.oaApi) return null;
              const p = await window.oaApi.savePastedImage(base64, ext);
              showToast('已捕获粘贴的截图作为报价单图片');
              return p;
            }}
            onPolishDraft={async (payload) => {
              if (!window.oaApi) return null;
              const res = await window.oaApi.polishIntakeDraft(payload);
              showToast(res.usedLlm ? '已由通义千问提炼并润色标题与请示正文' : '已使用本地模板整理标题与正文（配置 API Key 可获 AI 润色）');
              return res;
            }}
            onSubmitIntake={async (payload) => {
              if (!window.oaApi) {
                showToast('请通过 Electron 桌面客户端运行以启用完整自动化能力');
                return false;
              }
              setBusy(true);
              try {
                const res = await window.oaApi.createCaseFromIntake(payload);
                await refreshAll(res.caseData.id);
                navigateTo('cases');
                showToast(res.intake.aiSummary);
                return true;
              } catch (err) {
                showToast(`${err instanceof Error ? err.message : String(err)}`);
                return false;
              } finally {
                setBusy(false);
              }
            }}
            onSaveEditedCase={async (caseId, patch) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                await window.oaApi.updateCaseBasics(caseId, patch);
                setEditingCaseDetail(null);
                await refreshAll(caseId);
                navigateTo('cases');
                showToast('事项信息与审批人员修改已保存');
              } catch (err) {
                showToast(`${err instanceof Error ? err.message : String(err)}`);
              } finally {
                setBusy(false);
              }
            }}
          />
        </div>

        {activeTab === 'cases' && (
          <CasesBoardPage
            cases={cases}
            selectedCaseId={selectedCaseId}
            detail={selectedDetail}
            memoryProfile={memoryProfile}
            autoPollEnabled={settings.autoPollEnabled !== false}
            pollApprovalMinutes={settings.pollApprovalMinutes || 1}
            busy={busy}
            canGoBack={canGoBack}
            onGoBack={goBack}
            onEditCase={(id) => void handleEditCase(id)}
            onSelectCase={(id) => void handleSelectCase(id)}
            onDeleteCase={async (id) => {
              await window.oaApi?.deleteCase(id);
              await refreshAll(selectedCaseId === id ? null : selectedCaseId);
              showToast('已删除该条历史代办事项');
            }}
            onDeleteAttachment={async (caseId, attachmentId) => {
              await window.oaApi?.deleteCaseAttachment(caseId, attachmentId);
              await refreshAll(caseId);
              showToast('已删除该附件及其归档副本');
            }}
            onMarkAwaitingApproval={async (caseId, stage) => {
              if (!window.oaApi) return;
              await window.oaApi.markStageAwaitingApproval(caseId, stage);
              await refreshAll(caseId);
              showToast('已标记为等待领导审批，后台将不间断自动巡检进度');
            }}
            onAdvanceCase={async (
              id,
              opts?: {
                forceSubmitCurrentStage?: boolean;
                targetStage?: WorkflowStageId;
                confirmRecreateAfterVerify?: boolean;
                oaSubmitEdits?: {
                  oaTitle?: string;
                  oaBody?: string;
                  oaFlow?: OaApprovalFlowConfig;
                };
              }
            ) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                const res = await window.oaApi.advanceCase(id, opts);
                await refreshAll(id);
                showToast(res.result.message);
              } catch (err) {
                showToast(`执行提示：${err instanceof Error ? err.message : String(err)}`);
              } finally {
                setBusy(false);
              }
            }}
            onPollApprovals={async () => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                const res = await window.oaApi.pollApprovals();
                await refreshAll();
                if (res.checked === 0) {
                  showToast('当前没有等待审批中的事项');
                } else if (res.summaries && res.summaries.length > 0) {
                  showToast(
                    `已巡检 ${res.checked} 项（推进 ${res.advanced.length} 项）：${res.summaries.slice(0, 2).join('；')}`
                  );
                } else {
                  showToast(`已巡检 ${res.checked} 个审批中事项，自动推进 ${res.advanced.length} 个`);
                }
              } finally {
                setBusy(false);
              }
            }}
            onVerifyStageReadOnly={async (caseId, stage) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                const res = await window.oaApi.verifyStageReadOnly(caseId, stage);
                await refreshAll(caseId);
                showToast(res.ok ? `🔍 ${res.message}` : `⚠ ${res.message}`);
              } catch (err) {
                showToast(`只读核验失败：${err instanceof Error ? err.message : String(err)}`);
              } finally {
                setBusy(false);
              }
            }}
            onReexportPdf={async (caseId, stage) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                const res = await window.oaApi.reexportStagePdf(caseId, stage);
                await refreshAll(caseId);
                showToast(res.ok ? `✅ ${res.message}` : `⚠ ${res.message}`);
              } catch (err) {
                showToast(`重新导出失败：${err instanceof Error ? err.message : String(err)}`);
              } finally {
                setBusy(false);
              }
            }}
            onToggleAutoPoll={async (nextEnabled) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                await window.oaApi.saveSettings({
                  settingsPatch: { autoPollEnabled: nextEnabled },
                });
                await refreshAll();
                showToast(
                  nextEnabled
                    ? `已开启后台不间断自动巡检（每 ${settings.pollApprovalMinutes || 1} 分钟自动检查 OA 待办回流与进度）`
                    : '已暂停后台自动巡检（仍可随时点击「立即巡检审批进度」手动巡检）'
                );
              } finally {
                setBusy(false);
              }
            }}
            onRemoveHistoryItem={handleRemoveHistoryItem}
            onResolveRule={async (caseId, conf: RuleConfirmationInput) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                const res = await window.oaApi.resolveRuleProposal(caseId, conf);
                await refreshAll(caseId);
                showToast(
                  res.savedRule
                    ? `已永久记入规则库「${res.savedRule.name}」，路线图已更新！`
                    : '已按本次确认更新路线图'
                );
              } finally {
                setBusy(false);
              }
            }}
            onResolveFields={async (caseId, answers) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                await window.oaApi.resolveMissingFields(caseId, answers);
                await refreshAll(caseId);
                showToast('已补全信息，可点击「自动推进下一环节」继续');
              } finally {
                setBusy(false);
              }
            }}
            onUpdateCaseItem={async (
              caseId: string,
              itemId: string,
              patch: { itemKind?: ItemKind; goodsSubType?: GoodsSubType; assetBucketOverride?: AssetBucket | 'auto' }
            ) => {
              if (!window.oaApi) return;
              const res = await window.oaApi.updateCaseItem(caseId, itemId, patch);
              await refreshAll(caseId);
              showToast(`分类已更新，当前办理路线：${res.plan.branchLabel}`);
            }}
            onUploadCaseFiles={async (caseId, explicitKind) => {
              if (!window.oaApi) return;
              const files = await window.oaApi.pickFiles({
                title: '选择要导入归档的文件（工作簿/发票/扫描件/照片）',
                multi: true,
              });
              await handleImportCasePaths(caseId, files, explicitKind);
            }}
            onDropCaseFiles={handleImportCasePaths}
            onOpenPath={async (p) => {
              const res = await window.oaApi?.openPath(p);
              if (res && !res.ok) showToast(res.message);
            }}
            onFocusBrowser={async () => {
              const preferredSys =
                selectedDetail?.caseData.stageStatus.oa === 'awaiting_approval'
                  ? 'oa'
                  : selectedDetail?.caseData.stageStatus.procurement === 'awaiting_approval'
                    ? 'procurement'
                    : undefined;
              const ok = await window.oaApi?.bringBrowserToFront(preferredSys);
              if (!ok) showToast('浏览器尚未启动，点击「自动推进下一环节」或「立即巡检审批进度」时会自动唤起');
            }}
            onOpenSystemUrl={async (url) => {
              const res = await window.oaApi?.openSystemUrlInBrowser(url);
              if (res?.message) showToast(res.message);
            }}
            onGoToSettings={() => navigateTo('settings')}
            onTeachUiAction={async (caseId, teachCtx) => {
              if (!window.oaApi) return;
              setBusy(true);
              showToast('已切到浏览器，请在 30 秒内亲手点击正确按钮完成一次示范...');
              try {
                const res = await window.oaApi.teachUiAction({ caseId, ...teachCtx });
                await refreshAll(caseId);
                showToast(res.message);
              } finally {
                setBusy(false);
              }
            }}
          />
        )}

        {activeTab === 'rules' && (
          <RuleBookPage
            learnedRules={learnedRules}
            learnedMappings={learnedMappings}
            learnedUiActions={learnedUiActions}
            busy={busy}
            canGoBack={canGoBack}
            onGoBack={goBack}
            onAddNaturalRule={async (text) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                const r = await window.oaApi.addNaturalRule(text);
                await refreshAll();
                showToast(`已记录新规则：「${r.name}」`);
              } finally {
                setBusy(false);
              }
            }}
            onToggleRule={async (id, enabled) => {
              await window.oaApi?.toggleRule(id, enabled);
              await refreshAll();
            }}
            onDeleteRule={async (id) => {
              await window.oaApi?.deleteRule(id);
              await refreshAll();
              showToast('已删除规则');
            }}
            onToggleUiAction={async (id, enabled) => {
              await window.oaApi?.toggleUiAction(id, enabled);
              await refreshAll();
            }}
            onDeleteUiAction={async (id) => {
              await window.oaApi?.deleteUiAction(id);
              await refreshAll();
              showToast('已删除该条站点交互经验');
            }}
            onDeleteMapping={async (id) => {
              await window.oaApi?.deleteMapping(id);
              await refreshAll();
              showToast('已删除该条字段经验');
            }}
            onExportRuleBook={async () => {
              const res = await window.oaApi?.exportRuleBook();
              if (res && !res.canceled) showToast(`规则包已导出：${res.filePath}`);
            }}
            onImportRuleBook={async () => {
              const res = await window.oaApi?.importRuleBook();
              if (res && !res.canceled) {
                await refreshAll();
                showToast(
                  `已导入 ${res.addedRules || 0} 条业务规则、${res.addedMappings || 0} 条字段经验与 ${res.addedUiActions || 0} 条视觉交互经验`
                );
              }
            }}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsPage
            settings={settings}
            memoryProfile={memoryProfile}
            busy={busy}
            canGoBack={canGoBack}
            onGoBack={goBack}
            onRemoveHistoryItem={handleRemoveHistoryItem}
            onSaveSettings={async (payload) => {
              if (!window.oaApi) return;
              setBusy(true);
              try {
                await window.oaApi.saveSettings(payload);
                await refreshAll();
                showToast('配置与加密凭据已保存');
              } finally {
                setBusy(false);
              }
            }}
            onSaveMemory={async (patch) => {
              await window.oaApi?.saveMemoryProfile(patch);
              await refreshAll();
            }}
            onTestLlm={async () => {
              if (!window.oaApi) return { ok: false, message: '未连接到桌面后端' };
              return window.oaApi.testLlmConnection();
            }}
            onTestPortalLogin={async () => {
              if (!window.oaApi) return { ok: false, message: '未连接到桌面后端', icons: [] };
              setBusy(true);
              try {
                return await window.oaApi.testPortalLoginAndScan();
              } finally {
                setBusy(false);
              }
            }}
            onPickDirectory={async () => (await window.oaApi?.pickDirectory()) || null}
          />
        )}
      </main>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
