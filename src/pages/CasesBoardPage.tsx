import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Eye,
  FolderOpen,
  Pencil,
  Play,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  ASSET_BUCKET_LABELS,
  AssetBucket,
  BUDGET_TIER_LABELS,
  calcFinanceDocPageCount,
  classifyProcurementItem,
  formatBeijingDateTime,
  formatBeijingTime,
  getEffectiveTotalAmount,
  GoodsSubType,
  ItemKind,
  OaApprovalFlowConfig,
  RuleConfirmationInput,
  STAGE_LABELS,
  StageRunState,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../packages/core';
import { InteractionPanel } from '../components/InteractionPanel';
import { HistoryRemoveBucket } from '../components/OaFlowEditor';
import { CaseDetailResponse, CaseListSummary } from '../types/bridge';

interface CasesBoardPageProps {
  cases: CaseListSummary[];
  selectedCaseId: string | null;
  detail: CaseDetailResponse | null;
  memoryProfile: UserMemoryProfile;
  autoPollEnabled: boolean;
  pollApprovalMinutes: number;
  busy: boolean;
  canGoBack?: boolean;
  onGoBack?: () => void;
  onEditCase: (caseId: string) => void;
  onSelectCase: (caseId: string) => void;
  onDeleteCase: (caseId: string) => Promise<void>;
  onDeleteAttachment: (caseId: string, attachmentId: string) => Promise<void>;
  onMarkAwaitingApproval: (caseId: string, stage: WorkflowStageId) => Promise<void>;
  onAdvanceCase: (
    caseId: string,
    opts?: {
      forceSubmitCurrentStage?: boolean;
      targetStage?: WorkflowStageId;
      confirmRecreateAfterVerify?: boolean;
      oaSubmitEdits?: { oaTitle?: string; oaBody?: string; oaFlow?: OaApprovalFlowConfig };
    }
  ) => Promise<void>;
  onPollApprovals: () => Promise<void>;
  onVerifyStageReadOnly?: (caseId: string, stage: 'oa' | 'procurement') => Promise<void>;
  onReexportPdf?: (caseId: string, stage: 'oa' | 'procurement') => Promise<void>;
  onToggleAutoPoll: (enabled: boolean) => Promise<void>;
  onRemoveHistoryItem?: (bucket: HistoryRemoveBucket, value: string) => Promise<void>;
  onResolveRule: (caseId: string, conf: RuleConfirmationInput) => Promise<void>;
  onResolveFields: (caseId: string, answers: Record<string, string>) => Promise<void>;
  onUpdateCaseItem: (
    caseId: string,
    itemId: string,
    patch: { itemKind?: ItemKind; goodsSubType?: GoodsSubType; assetBucketOverride?: AssetBucket | 'auto' }
  ) => Promise<void>;
  onUploadCaseFiles: (caseId: string, explicitKind?: string) => Promise<void>;
  onDropCaseFiles: (caseId: string, filePaths: string[], explicitKind?: string) => Promise<void>;
  onOpenPath: (p: string) => Promise<void>;
  onFocusBrowser: () => Promise<void>;
  onOpenSystemUrl: (url?: string) => Promise<void>;
  onGoToSettings: () => void;
  onTeachUiAction?: (
    caseId: string,
    ctx: {
      system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
      intentKey: string;
      intentLabel: string;
    }
  ) => Promise<void>;
}

const STATE_LABEL: Record<StageRunState, { text: string; cls: string }> = {
  pending: { text: '待执行', cls: 'badge-gray' },
  running: { text: '自动办理中', cls: 'badge-blue' },
  awaiting_input: { text: '待你补充', cls: 'badge-warn' },
  awaiting_rule_confirm: { text: '待确认新规则', cls: 'badge-purple' },
  awaiting_submit_confirm: { text: '待核对提交', cls: 'badge-blue' },
  awaiting_approval: { text: '等领导审批', cls: 'badge-blue' },
  awaiting_offline_files: { text: '待传线下材料', cls: 'badge-warn' },
  done: { text: '已完成', cls: 'badge-green' },
  skipped: { text: '自动跳过', cls: 'badge-gray' },
  error: { text: '受阻需查看', cls: 'badge-danger' },
};

const PROJECT_TYPE_OPTIONS: { value: string; label: string; itemKind: ItemKind; goodsSubType: GoodsSubType }[] = [
  { value: 'goods:general', label: '常规货物', itemKind: 'goods', goodsSubType: 'general' },
  { value: 'goods:equipment', label: '设备', itemKind: 'goods', goodsSubType: 'equipment' },
  { value: 'goods:furniture', label: '家具/用具', itemKind: 'goods', goodsSubType: 'furniture' },
  { value: 'goods:book', label: '图书和档案', itemKind: 'goods', goodsSubType: 'book' },
  { value: 'goods:software', label: '软件/无形', itemKind: 'goods', goodsSubType: 'software' },
  { value: 'service:general', label: '服务类', itemKind: 'service', goodsSubType: 'general' },
];

export const CasesBoardPage: React.FC<CasesBoardPageProps> = ({
  cases,
  selectedCaseId,
  detail,
  memoryProfile,
  autoPollEnabled,
  pollApprovalMinutes,
  busy,
  canGoBack,
  onGoBack,
  onEditCase,
  onSelectCase,
  onDeleteCase,
  onDeleteAttachment,
  onMarkAwaitingApproval,
  onAdvanceCase,
  onPollApprovals,
  onVerifyStageReadOnly,
  onReexportPdf,
  onToggleAutoPoll,
  onRemoveHistoryItem,
  onResolveRule,
  onResolveFields,
  onUpdateCaseItem,
  onUploadCaseFiles,
  onDropCaseFiles,
  onOpenPath,
  onFocusBrowser,
  onOpenSystemUrl,
  onGoToSettings,
  onTeachUiAction,
}) => {
  const [attDragOver, setAttDragOver] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmRecreateKey, setConfirmRecreateKey] = useState<string | null>(null);

  const allOrderedStages = (detail?.plan.orderedStages || []).concat(detail?.plan.skippedStages || []);
  const docPages = detail ? calcFinanceDocPageCount(detail.attachments) : null;

  const handleStageNodeClick = (stageId: WorkflowStageId, st: StageRunState) => {
    if (!detail) return;
    if (st === 'error' || st === 'awaiting_input' || st === 'awaiting_submit_confirm' || st === 'awaiting_offline_files') {
      const anchor = document.getElementById('interaction-anchor');
      if (anchor) {
        anchor.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      // 兼容历史旧事项没有生成 stage_error 交互卡时，直接帮用户切到浏览器现场或设置页
      if (st === 'error') {
        void onOpenSystemUrl();
      }
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {canGoBack && onGoBack && (
              <button className="btn" style={{ padding: '5px 10px' }} onClick={onGoBack}>
                <ArrowLeft size={14} /> 返回上一层
              </button>
            )}
            <h1 className="page-title">我的代办事项</h1>
          </div>
          <p className="page-desc">
            像查快递一样实时查看每个事项的自动推进状态、当前待办人与审批巡检进度（后台自动不间断巡检，窗口误关也会自动重新打开并聚焦）。
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void onToggleAutoPoll(!autoPollEnabled)}
            title={
              autoPollEnabled
                ? `点击暂停后台自动巡检（当前每 ${pollApprovalMinutes} 分钟自动巡检一次，检测 OA 待办回流与已发进度）`
                : '点击开启后台不间断自动巡检'
            }
            style={{
              background: autoPollEnabled ? '#f0fdf4' : '#f8fafc',
              borderColor: autoPollEnabled ? '#86efac' : '#cbd5e1',
              color: autoPollEnabled ? '#15803d' : '#475569',
              fontWeight: 600,
            }}
          >
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                display: 'inline-block',
                background: autoPollEnabled ? '#22c55e' : '#94a3b8',
              }}
            />
            {autoPollEnabled ? `自动巡检中（每 ${pollApprovalMinutes} 分钟）` : '自动巡检已暂停（点此开启）'}
          </button>
          <button className="btn" disabled={busy} onClick={() => void onPollApprovals()}>
            <RefreshCw size={15} /> 立即巡检审批进度
          </button>
          <button className="btn" onClick={() => void onFocusBrowser()}>
            <Eye size={15} /> 查看浏览器现场
          </button>
        </div>
      </div>

      {cases.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 48, color: '#64748b' }}>
          还没有办理中的事项，请点击左侧「发起新事项」开始体验一键代办。
        </div>
      ) : (
        <div className="dashboard-split">
          <div>
            {cases.map(({ caseData, plan }) => {
              const total = getEffectiveTotalAmount(caseData);
              const hasAttention = Boolean(caseData.pendingInteraction);
              const isConfirmingDel = confirmDeleteId === caseData.id;
              return (
                <div
                  key={caseData.id}
                  className={`case-item ${selectedCaseId === caseData.id ? 'active' : ''}`}
                  onClick={() => onSelectCase(caseData.id)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <strong style={{ fontSize: 14, flex: 1 }}>{caseData.projectName || '未命名事项'}</strong>
                    <span style={{ fontWeight: 700, color: '#2563eb', whiteSpace: 'nowrap' }}>
                      ¥{total.toFixed(0)}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: '#64748b', marginTop: 4 }}>{plan.branchLabel}</div>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 6,
                      marginTop: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div className="chip-row" style={{ marginTop: 0 }}>
                      <span className="badge badge-gray">{BUDGET_TIER_LABELS[plan.budgetTier]}</span>
                      {caseData.oaApprovalState === 'finished' && caseData.oaArchiveState === 'failed' ? (
                        <span className="badge badge-danger" title={caseData.oaArchiveError || undefined}>
                          ⚠ OA已结束·归档失败
                        </span>
                      ) : caseData.procurementStatus === 'approved' && caseData.procurementArchiveState === 'failed' ? (
                        <span className="badge badge-danger" title={caseData.procurementArchiveError || undefined}>
                          ⚠ 采购已通过·归档失败
                        </span>
                      ) : caseData.oaApprovalState === 'rejected' || caseData.oaApprovalState === 'withdrawn' ? (
                        <span className="badge badge-danger">
                          OA {caseData.oaApprovalState === 'rejected' ? '已驳回' : '已撤回'}
                        </span>
                      ) : caseData.procurementStatus === 'rejected' || caseData.procurementStatus === 'withdrawn' ? (
                        <span className="badge badge-danger">
                          采购{caseData.procurementStatus === 'rejected' ? '已驳回' : '已撤回'}
                        </span>
                      ) : caseData.stageStatus.oa === 'awaiting_approval' && caseData.oaApprovalState !== 'pending_sync' && caseData.oaCurrentApprover ? (
                        <span className="badge badge-blue" title={caseData.lastPollSummary || undefined}>
                          ⏳ 待办人：{caseData.oaCurrentApprover}
                        </span>
                      ) : caseData.stageStatus.oa === 'awaiting_approval' && caseData.oaApprovalState === 'pending_sync' ? (
                        <span className="badge badge-blue" title={caseData.lastPollSummary || undefined}>
                          ⏳ 已推进，待同步
                        </span>
                      ) : null}
                      {hasAttention && (
                        <span
                          className={`badge ${
                            caseData.pendingInteraction?.kind === 'stage_error' ? 'badge-danger' : 'badge-warn'
                          }`}
                        >
                          {caseData.pendingInteraction?.kind === 'stage_error' ? '⚠ 受阻待处理' : '🔔 需要处理 1 步'}
                        </span>
                      )}
                      {plan.appliedRules.length > 0 && (
                        <span className="badge badge-purple">命中 {plan.appliedRules.length} 条扩展规则</span>
                      )}
                    </div>

                    {/* 历史事项逐一删除（防误触二步确认） */}
                    <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                      {isConfirmingDel ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-danger"
                            style={{ padding: '2px 7px', fontSize: 11 }}
                            disabled={busy}
                            onClick={async () => {
                              setConfirmDeleteId(null);
                              await onDeleteCase(caseData.id);
                            }}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: '2px 6px', fontSize: 11 }}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn"
                          style={{
                            padding: '3px 7px',
                            fontSize: 11,
                            color: '#dc2626',
                            borderColor: '#fecaca',
                            background: '#fff',
                          }}
                          title="删除该条历史代办事项（不删本机归档文件夹文件）"
                          onClick={() => setConfirmDeleteId(caseData.id)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div>
            {detail ? (
              <>
                {detail.caseData.pendingInteraction && (
                  <InteractionPanel
                    interaction={detail.caseData.pendingInteraction}
                    memoryProfile={memoryProfile}
                    busy={busy}
                    onResolveRule={(conf) => onResolveRule(detail.caseData.id, conf)}
                    onResolveFields={(ans) => onResolveFields(detail.caseData.id, ans)}
                    onConfirmSubmit={(oaSubmitEdits) =>
                      onAdvanceCase(detail.caseData.id, { forceSubmitCurrentStage: true, oaSubmitEdits })
                    }
                    onUploadFiles={(kind) => onUploadCaseFiles(detail.caseData.id, kind)}
                    onDropFiles={(paths, kind) => onDropCaseFiles(detail.caseData.id, paths, kind)}
                    onOpenPath={onOpenPath}
                    onFocusBrowser={onFocusBrowser}
                    onOpenSystemUrl={onOpenSystemUrl}
                    onGoToSettings={onGoToSettings}
                    onRetryStage={() => onAdvanceCase(detail.caseData.id)}
                    onMarkAwaitingApproval={(st) => onMarkAwaitingApproval(detail.caseData.id, st)}
                    onEditCase={() => onEditCase(detail.caseData.id)}
                    onRemoveHistoryItem={onRemoveHistoryItem}
                    onTeachUiAction={
                      onTeachUiAction
                        ? (teachCtx) => onTeachUiAction(detail.caseData.id, teachCtx)
                        : undefined
                    }
                  />
                )}

                <div className="card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
                    <div>
                      <h2 style={{ margin: 0, fontSize: 18 }}>{detail.caseData.projectName}</h2>
                      <div style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>
                        路线：{detail.plan.branchLabel} · 采购入口：<strong>{detail.plan.procurementEntryLabel}</strong> · 财务入口：<strong>{detail.plan.financeEntry}</strong>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        className="btn"
                        disabled={busy}
                        onClick={() => onEditCase(detail.caseData.id)}
                        title="返回上一层发起表单界面修改本事项内容、附件或审批人"
                      >
                        <Pencil size={14} /> 返回修改事项信息
                      </button>
                      <button
                        className="btn btn-primary"
                        disabled={busy || detail.caseData.pendingInteraction?.kind === 'rule_proposal'}
                        onClick={() => void onAdvanceCase(detail.caseData.id)}
                      >
                        <Play size={15} />{' '}
                        {busy
                          ? '机器人正在操作...'
                          : detail.caseData.stageStatus.oa === 'awaiting_approval' ||
                              detail.caseData.stageStatus.procurement === 'awaiting_approval'
                            ? '断点续跑 / 巡检回流与进度'
                            : '自动推进下一环节'}
                      </button>
                      {detail.caseData.archiveDirPath && (
                        <button className="btn" onClick={() => void onOpenPath(detail.caseData.archiveDirPath!)}>
                          <FolderOpen size={15} /> 打开归档文件夹
                        </button>
                      )}
                      <button
                        className="btn btn-danger"
                        title="删除当前事项"
                        onClick={() => setConfirmDeleteId(detail.caseData.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>

                  {/* 五环节进度条（受阻卡片可点击直达解决方法，等审批环节实时显示当前待办人、加签/流转状态与上次巡检时间） */}
                  <div className="pipeline">
                    {allOrderedStages.map((stageId) => {
                      const st = detail.caseData.stageStatus[stageId];
                      const oaArchiveFailed =
                        stageId === 'oa' &&
                        detail.caseData.oaApprovalState === 'finished' &&
                        detail.caseData.oaArchiveState === 'failed';
                      const procArchiveFailed =
                        stageId === 'procurement' &&
                        detail.caseData.procurementStatus === 'approved' &&
                        detail.caseData.procurementArchiveState === 'failed';
                      const oaTerminalBad =
                        stageId === 'oa' &&
                        (detail.caseData.oaApprovalState === 'rejected' || detail.caseData.oaApprovalState === 'withdrawn');
                      const procTerminalBad =
                        stageId === 'procurement' &&
                        (detail.caseData.procurementStatus === 'rejected' || detail.caseData.procurementStatus === 'withdrawn');

                      let meta = STATE_LABEL[st] || STATE_LABEL.pending;
                      if (oaArchiveFailed) {
                        meta = { text: '已结束，归档失败', cls: 'badge-danger' };
                      } else if (procArchiveFailed) {
                        meta = { text: '已通过，归档失败', cls: 'badge-danger' };
                      } else if (oaTerminalBad) {
                        meta = {
                          text: detail.caseData.oaApprovalState === 'rejected' ? '已驳回' : '已撤回',
                          cls: 'badge-danger',
                        };
                      } else if (procTerminalBad) {
                        meta = {
                          text: detail.caseData.procurementStatus === 'rejected' ? '已驳回' : '已撤回',
                          cls: 'badge-danger',
                        };
                      } else if (stageId === 'finance' && st === 'done') {
                        meta = { text: '已提交待审', cls: 'badge-green' };
                      }

                      const ver = detail.caseData.stageVerification?.[stageId];
                      const missingEvidence =
                        (st === 'done' || st === 'awaiting_approval') && (!ver || !ver.verified);
                      const canReexportThisStage =
                        Boolean(onReexportPdf) &&
                        (stageId === 'oa' || stageId === 'procurement') &&
                        (st === 'done' || oaArchiveFailed || procArchiveFailed);
                      const recreateKey = `${detail.caseData.id}:${stageId}:${detail.caseData.version}`;

                      const isClickable =
                        st === 'error' ||
                        st === 'awaiting_input' ||
                        st === 'awaiting_submit_confirm' ||
                        st === 'awaiting_offline_files';
                      const nodeCls =
                        st === 'done'
                          ? 'done'
                          : st === 'skipped'
                            ? 'skipped'
                            : st === 'running' || st === 'awaiting_approval'
                              ? 'running'
                              : st === 'pending'
                                ? ''
                                : 'attention';
                      const verTooltip = ver
                        ? [
                            ver.summary,
                            ver.businessKey ? `业务键：${ver.businessKey}` : '',
                            ver.evidenceSource ? `证据：${ver.evidenceSource}` : '',
                            ver.archiveVersion ? `归档版本：v${ver.archiveVersion}` : '',
                            ver.attemptId ? `操作号：${ver.attemptId}` : '',
                          ]
                            .filter(Boolean)
                            .join('\n')
                        : undefined;
                      return (
                        <div
                          key={stageId}
                          className={`stage-node ${nodeCls} ${isClickable ? 'clickable' : ''}`}
                          onClick={() => handleStageNodeClick(stageId, st)}
                          title={isClickable ? '点击查看原因与解决操作' : undefined}
                        >
                          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>
                            {STAGE_LABELS[stageId].replace(/^环节.：/, '')}
                          </div>
                          <span className={`badge ${meta.cls}`}>
                            {st === 'done' ? (
                              <CheckCircle2 size={12} />
                            ) : st === 'error' ? (
                              <AlertTriangle size={12} />
                            ) : (
                              <Clock size={12} />
                            )}
                            {meta.text}
                          </span>
                          {st === 'error' && (
                            <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}>
                              <div style={{ fontSize: 11, color: '#dc2626' }}>
                                {oaArchiveFailed || procArchiveFailed
                                  ? '审批已通过，请先重抓 PDF 归档 →'
                                  : '点击查看解决方法 →'}
                              </div>
                              {canReexportThisStage && onReexportPdf && (stageId === 'oa' || stageId === 'procurement') && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void onReexportPdf(detail.caseData.id, stageId);
                                  }}
                                  style={{
                                    marginTop: 2,
                                    padding: '2px 8px',
                                    fontSize: 10,
                                    fontWeight: 600,
                                    color: '#0f766e',
                                    background: '#f0fdfa',
                                    border: '1px solid #5eead4',
                                    borderRadius: 6,
                                    cursor: busy ? 'not-allowed' : 'pointer',
                                  }}
                                  title="仅执行只读重抓归档 PDF，不会触发任何待办提交或重复建单"
                                >
                                  重抓 PDF ↻
                                </button>
                              )}
                            </div>
                          )}
                          {st === 'done' && (
                            <div style={{ marginTop: 5, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}>
                              {ver?.verified && ver.summary ? (
                                <div
                                  style={{
                                    fontSize: 10,
                                    color: '#15803d',
                                    textAlign: 'center',
                                    maxWidth: 168,
                                    lineHeight: 1.35,
                                  }}
                                  title={verTooltip}
                                >
                                  ✓ {ver.summary.replace(/^已核验：/, '').slice(0, 36)}
                                </div>
                              ) : (
                                <div
                                  style={{
                                    fontSize: 10,
                                    color: '#b45309',
                                    background: '#fef3c7',
                                    borderRadius: 4,
                                    padding: '1px 5px',
                                    textAlign: 'center',
                                  }}
                                  title={ver?.failureReason || '历史记录缺少结构化核验凭据，建议在来源系统核实后再转交财务'}
                                >
                                  ⚠ 待核实（缺核验凭据）
                                </div>
                              )}
                              {canReexportThisStage && onReexportPdf && (stageId === 'oa' || stageId === 'procurement') && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void onReexportPdf(detail.caseData.id, stageId);
                                  }}
                                  style={{
                                    marginTop: 2,
                                    padding: '2px 7px',
                                    fontSize: 10,
                                    color: '#0f766e',
                                    background: '#f0fdfa',
                                    border: '1px solid #99f6e4',
                                    borderRadius: 6,
                                    cursor: busy ? 'not-allowed' : 'pointer',
                                  }}
                                  title="只读重抓并经过全页 PDF 正文质检后原子替换归档文件（绝不触碰待办弹窗）"
                                >
                                  重抓 PDF ↻
                                </button>
                              )}
                            </div>
                          )}
                          {st === 'awaiting_approval' && (
                            <div style={{ marginTop: 5, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}>
                              {stageId === 'oa' && detail.caseData.oaCurrentApprover ? (
                                <div
                                  style={{
                                    fontSize: 11,
                                    fontWeight: 600,
                                    color: '#1d4ed8',
                                    background: '#eff6ff',
                                    borderRadius: 4,
                                    padding: '1px 6px',
                                  }}
                                  title={detail.caseData.lastPollSummary || undefined}
                                >
                                  当前待办：{detail.caseData.oaCurrentApprover}
                                </div>
                              ) : stageId === 'oa' && detail.caseData.oaApprovalState === 'pending_sync' ? (
                                <div
                                  style={{
                                    fontSize: 11,
                                    fontWeight: 600,
                                    color: '#0369a1',
                                    background: '#e0f2fe',
                                    borderRadius: 4,
                                    padding: '1px 6px',
                                  }}
                                  title={detail.caseData.lastPollSummary || undefined}
                                >
                                  已推进，待同步
                                </div>
                              ) : null}
                              {stageId === 'oa' && detail.caseData.oaFlowStageNote && (
                                <div
                                  style={{
                                    fontSize: 10,
                                    color: '#15803d',
                                    textAlign: 'center',
                                    maxWidth: 165,
                                    lineHeight: 1.35,
                                  }}
                                >
                                  {detail.caseData.oaFlowStageNote}
                                </div>
                              )}
                              {stageId === 'procurement' && detail.caseData.procurementTrackingNo && (
                                <div
                                  style={{
                                    fontSize: 11,
                                    fontWeight: 600,
                                    color: '#1d4ed8',
                                    background: '#eff6ff',
                                    borderRadius: 4,
                                    padding: '1px 6px',
                                  }}
                                >
                                  追踪号：{detail.caseData.procurementTrackingNo}
                                </div>
                              )}
                              {ver?.verified && ver.summary ? (
                                <div
                                  style={{
                                    fontSize: 10,
                                    color: '#0f766e',
                                    textAlign: 'center',
                                    maxWidth: 168,
                                    lineHeight: 1.35,
                                  }}
                                  title={verTooltip}
                                >
                                  ✓ {ver.summary.replace(/^已核验：/, '').slice(0, 32)}
                                </div>
                              ) : missingEvidence ? (
                                <div
                                  style={{
                                    fontSize: 10,
                                    color: '#b45309',
                                    background: '#fef3c7',
                                    borderRadius: 4,
                                    padding: '1px 5px',
                                    textAlign: 'center',
                                  }}
                                  title={ver?.failureReason || '暂缺来源系统核验凭据，请先点击「只读核验」'}
                                >
                                  ⚠ 待核实
                                </div>
                              ) : null}
                              {(stageId === 'oa' || stageId === 'procurement') && detail.caseData.lastPollAt && (
                                <div
                                  style={{ fontSize: 10, color: '#64748b' }}
                                  title={
                                    detail.caseData.lastPollSummary ||
                                    formatBeijingDateTime(detail.caseData.lastPollAt)
                                  }
                                >
                                  上次巡检 {formatBeijingTime(detail.caseData.lastPollAt)}
                                </div>
                              )}
                              {(stageId === 'oa' || stageId === 'procurement') && (
                                <div
                                  style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'center', marginTop: 2 }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {onVerifyStageReadOnly && (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void onVerifyStageReadOnly(detail.caseData.id, stageId)}
                                      style={{
                                        padding: '2px 7px',
                                        fontSize: 10,
                                        color: '#0369a1',
                                        background: '#f0f9ff',
                                        border: '1px solid #bae6fd',
                                        borderRadius: 6,
                                        cursor: busy ? 'not-allowed' : 'pointer',
                                      }}
                                      title="仅做 100% 只读对账查询，绝不点击任何提交/同意/加签/新建按钮"
                                    >
                                      只读核验
                                    </button>
                                  )}
                                  {confirmRecreateKey === recreateKey ? (
                                    <>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => {
                                          setConfirmRecreateKey(null);
                                          void onAdvanceCase(detail.caseData.id, {
                                            targetStage: stageId,
                                            confirmRecreateAfterVerify: true,
                                          });
                                        }}
                                        style={{
                                          padding: '2px 6px',
                                          fontSize: 10,
                                          color: '#fff',
                                          background: '#dc2626',
                                          border: '1px solid #dc2626',
                                          borderRadius: 6,
                                          cursor: busy ? 'not-allowed' : 'pointer',
                                        }}
                                      >
                                        确认补发
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmRecreateKey(null)}
                                        style={{
                                          padding: '2px 5px',
                                          fontSize: 10,
                                          color: '#475569',
                                          background: '#f8fafc',
                                          border: '1px solid #cbd5e1',
                                          borderRadius: 6,
                                          cursor: 'pointer',
                                        }}
                                      >
                                        取消
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => setConfirmRecreateKey(recreateKey)}
                                      style={{
                                        padding: '2px 7px',
                                        fontSize: 10,
                                        color: '#b45309',
                                        background: '#fffbeb',
                                        border: '1px solid #fde68a',
                                        borderRadius: 6,
                                        cursor: busy ? 'not-allowed' : 'pointer',
                                      }}
                                      title="仅当只读核验确认来源系统确实未发出本单时才点此补发（补发前仍会再次只读防重校验）"
                                    >
                                      确认未发后补发
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {detail.plan.hints.length > 0 && (
                    <div style={{ marginTop: 12, padding: '10px 12px', background: '#f8fafc', borderRadius: 8, fontSize: 12, color: '#475569' }}>
                      {detail.plan.hints.map((h, i) => (
                        <div key={i}>• {h}</div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 采购明细与资产分流（严格区分「项目类型」与「按金额规则划分的资产分类」，双列均支持下拉修改） */}
                <div className="card">
                  <div className="card-title" style={{ marginBottom: 4 }}>
                    自动识别的采购明细与资产分流（共 {detail.caseData.items.length} 项，合计 ¥{getEffectiveTotalAmount(detail.caseData).toFixed(2)}）
                  </div>
                  <div style={{ fontSize: 12, color: '#64748b', marginBottom: 10 }}>
                    金额规则：一般设备/软件 ≥1000元、家具 ≥500元、图书不限金额 → <strong>固定资产</strong>；200~1000元（家具&lt;500元）→ <strong>低值耐用品</strong>；&lt;200元 → <strong>易耗品</strong>；服务类不入资产。可随时下拉微调，全流程路线自动重算。
                  </div>
                  <table className="kv-table">
                    <thead>
                      <tr>
                        <th>物资/服务名称</th>
                        <th>规格型号</th>
                        <th>单价 × 数量</th>
                        <th>单位</th>
                        <th>项目类型（可改）</th>
                        <th>资产分类（按金额规则 · 可改）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.caseData.items.map((it) => {
                        const cls = classifyProcurementItem(it);
                        const projTypeVal =
                          it.itemKind === 'service' ? 'service:general' : `goods:${it.goodsSubType || 'general'}`;
                        const bucketSelectVal = it.assetBucketOverride || 'auto';
                        const badgeCls =
                          cls.bucket === 'fixed'
                            ? 'badge-purple'
                            : cls.bucket === 'low_value'
                              ? 'badge-blue'
                              : cls.bucket === 'consumable'
                                ? 'badge-green'
                                : 'badge-gray';

                        return (
                          <tr key={it.id}>
                            <td style={{ fontWeight: 600 }}>{it.name}</td>
                            <td style={{ color: '#64748b', fontSize: 12 }}>{it.spec || '/'}</td>
                            <td>
                              ¥{it.unitPrice} × {it.quantity}
                              <span style={{ color: '#64748b', fontSize: 11, marginLeft: 4 }}>
                                (¥{(it.unitPrice * it.quantity).toFixed(0)})
                              </span>
                            </td>
                            <td>{it.unit}</td>
                            <td>
                              <select
                                className="inline-select"
                                value={projTypeVal}
                                onChange={(e) => {
                                  const opt = PROJECT_TYPE_OPTIONS.find((o) => o.value === e.target.value);
                                  if (!opt) return;
                                  void onUpdateCaseItem(detail.caseData.id, it.id, {
                                    itemKind: opt.itemKind,
                                    goodsSubType: opt.goodsSubType,
                                  });
                                }}
                              >
                                {PROJECT_TYPE_OPTIONS.map((o) => (
                                  <option key={o.value} value={o.value}>
                                    {o.label}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span className={`badge ${badgeCls}`} title={cls.reason}>
                                  {ASSET_BUCKET_LABELS[cls.bucket]}
                                </span>
                                <select
                                  className="inline-select"
                                  value={bucketSelectVal}
                                  onChange={(e) =>
                                    void onUpdateCaseItem(detail.caseData.id, it.id, {
                                      assetBucketOverride: e.target.value as AssetBucket | 'auto',
                                    })
                                  }
                                >
                                  <option value="auto">按金额自动判定</option>
                                  <option value="fixed">手动：固定资产</option>
                                  <option value="low_value">手动：低值耐用品</option>
                                  <option value="consumable">手动：易耗品</option>
                                  <option value="none">手动：不入资产</option>
                                </select>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* 规范归档附件库（支持直接拖放文件上传，自动识别并按事项名称改名） */}
                <div
                  className={`card drop-zone ${attDragOver ? 'drag-over' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setAttDragOver(true);
                  }}
                  onDragLeave={() => setAttDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setAttDragOver(false);
                    const paths: string[] = [];
                    for (let i = 0; i < e.dataTransfer.files.length; i++) {
                      const f = e.dataTransfer.files[i];
                      const p = window.oaApi?.getPathForFile(f) || (f as unknown as { path?: string }).path || '';
                      if (p) paths.push(p);
                    }
                    if (paths.length > 0) void onDropCaseFiles(detail.caseData.id, paths);
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
                    <div className="card-title" style={{ margin: 0 }}>
                      自动归档单据与 PDF 页数统计（报销单据数：{docPages?.totalPages || 0} 页）
                    </div>
                    <button className="btn" onClick={() => void onUploadCaseFiles(detail.caseData.id)}>
                      <Upload size={14} /> 选择或拖入材料（工作簿/发票/扫描件/照片）
                    </button>
                  </div>
                  {attDragOver && (
                    <div style={{ marginBottom: 10, fontSize: 13, fontWeight: 700, color: '#2563eb' }}>
                      📥 松开鼠标即可上传：系统将自动识别附件类型并按事项名称规范改名归档！
                    </div>
                  )}
                  {detail.attachments.length === 0 ? (
                    <div style={{ fontSize: 13, color: '#64748b' }}>
                      暂无归档单据，可直接把工作簿、发票、扫描件或照片拖到此卡片中上传。
                    </div>
                  ) : (
                    <table className="kv-table">
                      <thead>
                        <tr>
                          <th>规范文件名（≤50字护栏）</th>
                          <th>识别说明</th>
                          <th>页数</th>
                          <th>状态</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.attachments.map((att) => (
                          <tr key={att.id}>
                            <td style={{ fontWeight: 600 }}>{att.fileName}</td>
                            <td style={{ fontSize: 12, color: '#64748b' }}>{att.note || att.kind}</td>
                            <td>{att.pageCount > 0 ? `${att.pageCount} 页` : '-'}</td>
                            <td>
                              <span className="badge badge-green">{att.status}</span>
                            </td>
                            <td>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <button
                                  className="btn"
                                  style={{ padding: '4px 10px' }}
                                  onClick={() => void onOpenPath(att.localPath)}
                                >
                                  打开核对
                                </button>
                                <button
                                  className="btn btn-danger"
                                  style={{ padding: '4px 8px' }}
                                  title="移除此附件（同时删除归档夹内副本）"
                                  onClick={() => void onDeleteAttachment(detail.caseData.id, att.id)}
                                >
                                  <Trash2 size={13} />
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>

                {/* 过程留痕日志（严格北京时间显示） */}
                <div className="card">
                  <div className="card-title">自动执行留痕日志（北京时间 · 最近 {Math.min(detail.logs.length, 20)} 条）</div>
                  <div style={{ maxHeight: 220, overflowY: 'auto', fontSize: 12 }}>
                    {[...detail.logs].reverse().slice(0, 20).map((log) => (
                      <div
                        key={log.id}
                        style={{
                          padding: '6px 0',
                          borderBottom: '1px solid #f1f5f9',
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div>
                          <span
                            style={{ color: '#94a3b8', marginRight: 8 }}
                            title={formatBeijingDateTime(log.timestamp)}
                          >
                            {formatBeijingTime(log.timestamp)}
                          </span>
                          <span className="badge badge-gray" style={{ marginRight: 6 }}>
                            {log.track}
                          </span>
                          <span style={{ color: log.level === 'error' ? '#dc2626' : '#0f172a' }}>
                            {log.message}
                          </span>
                        </div>
                        {log.screenshotPath && (
                          <button
                            className="btn"
                            style={{ padding: '2px 8px', fontSize: 11 }}
                            onClick={() => void onOpenPath(log.screenshotPath!)}
                          >
                            截图
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div className="card">请从左侧选择一个事项查看详情。</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
