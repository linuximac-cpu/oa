import React from 'react';
import {
  CheckCircle2,
  Clock,
  Eye,
  FolderOpen,
  Play,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  BUDGET_TIER_LABELS,
  calcFinanceDocPageCount,
  classifyProcurementItem,
  getEffectiveTotalAmount,
  RuleConfirmationInput,
  STAGE_LABELS,
  StageRunState,
  WorkflowStageId,
} from '../../packages/core';
import { InteractionPanel } from '../components/InteractionPanel';
import { CaseDetailResponse, CaseListSummary } from '../types/bridge';

interface CasesBoardPageProps {
  cases: CaseListSummary[];
  selectedCaseId: string | null;
  detail: CaseDetailResponse | null;
  busy: boolean;
  onSelectCase: (caseId: string) => void;
  onDeleteCase: (caseId: string) => Promise<void>;
  onAdvanceCase: (caseId: string, opts?: { forceSubmitCurrentStage?: boolean; targetStage?: WorkflowStageId }) => Promise<void>;
  onPollApprovals: () => Promise<void>;
  onResolveRule: (caseId: string, conf: RuleConfirmationInput) => Promise<void>;
  onResolveFields: (caseId: string, answers: Record<string, string>) => Promise<void>;
  onUploadCaseFiles: (caseId: string, explicitKind?: string) => Promise<void>;
  onOpenPath: (p: string) => Promise<void>;
  onFocusBrowser: () => Promise<void>;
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

export const CasesBoardPage: React.FC<CasesBoardPageProps> = ({
  cases,
  selectedCaseId,
  detail,
  busy,
  onSelectCase,
  onDeleteCase,
  onAdvanceCase,
  onPollApprovals,
  onResolveRule,
  onResolveFields,
  onUploadCaseFiles,
  onOpenPath,
  onFocusBrowser,
}) => {
  const allOrderedStages = (detail?.plan.orderedStages || []).concat(detail?.plan.skippedStages || []);
  const docPages = detail ? calcFinanceDocPageCount(detail.attachments) : null;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">我的代办事项</h1>
          <p className="page-desc">像查快递一样实时查看每个事项的自动推进状态、归档单据与审批巡检进度。</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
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
              return (
                <div
                  key={caseData.id}
                  className={`case-item ${selectedCaseId === caseData.id ? 'active' : ''}`}
                  onClick={() => onSelectCase(caseData.id)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>{caseData.projectName || '未命名事项'}</strong>
                    <span style={{ fontWeight: 700, color: '#2563eb', whiteSpace: 'nowrap' }}>
                      ¥{total.toFixed(0)}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: '#64748b', marginTop: 4 }}>{plan.branchLabel}</div>
                  <div className="chip-row" style={{ marginTop: 8 }}>
                    <span className="badge badge-gray">{BUDGET_TIER_LABELS[plan.budgetTier]}</span>
                    {hasAttention && (
                      <span className="badge badge-warn">🔔 需要处理 1 步</span>
                    )}
                    {plan.appliedRules.length > 0 && (
                      <span className="badge badge-purple">命中 {plan.appliedRules.length} 条扩展规则</span>
                    )}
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
                    busy={busy}
                    onResolveRule={(conf) => onResolveRule(detail.caseData.id, conf)}
                    onResolveFields={(ans) => onResolveFields(detail.caseData.id, ans)}
                    onConfirmSubmit={() =>
                      onAdvanceCase(detail.caseData.id, { forceSubmitCurrentStage: true })
                    }
                    onUploadFiles={(kind) => onUploadCaseFiles(detail.caseData.id, kind)}
                    onOpenPath={onOpenPath}
                    onFocusBrowser={onFocusBrowser}
                    onResumeAfterCaptcha={() => onAdvanceCase(detail.caseData.id)}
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
                        className="btn btn-primary"
                        disabled={busy || detail.caseData.pendingInteraction?.kind === 'rule_proposal'}
                        onClick={() => void onAdvanceCase(detail.caseData.id)}
                      >
                        <Play size={15} /> {busy ? '机器人正在操作...' : '自动推进下一环节'}
                      </button>
                      {detail.caseData.archiveDirPath && (
                        <button className="btn" onClick={() => void onOpenPath(detail.caseData.archiveDirPath!)}>
                          <FolderOpen size={15} /> 打开归档文件夹
                        </button>
                      )}
                      <button className="btn btn-danger" onClick={() => void onDeleteCase(detail.caseData.id)}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>

                  {/* 五环节进度条 */}
                  <div className="pipeline">
                    {allOrderedStages.map((stageId) => {
                      const st = detail.caseData.stageStatus[stageId];
                      const meta = STATE_LABEL[st] || STATE_LABEL.pending;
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
                      return (
                        <div key={stageId} className={`stage-node ${nodeCls}`}>
                          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>
                            {STAGE_LABELS[stageId].replace(/^环节.：/, '')}
                          </div>
                          <span className={`badge ${meta.cls}`}>
                            {st === 'done' ? <CheckCircle2 size={12} /> : <Clock size={12} />}
                            {meta.text}
                          </span>
                        </div>
                      );
                    })}
                  </div>

                  {/* 规则提示区 */}
                  {detail.plan.hints.length > 0 && (
                    <div style={{ marginTop: 12, padding: '10px 12px', background: '#f8fafc', borderRadius: 8, fontSize: 12, color: '#475569' }}>
                      {detail.plan.hints.map((h, i) => (
                        <div key={i}>• {h}</div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 采购明细与自动资产分流 */}
                <div className="card">
                  <div className="card-title">自动识别的采购明细与资产分流（{detail.caseData.items.length} 条）</div>
                  <table className="kv-table">
                    <thead>
                      <tr>
                        <th>物资/服务名称</th>
                        <th>单价 × 数量</th>
                        <th>标准单位</th>
                        <th>自动资产分类</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.caseData.items.map((it) => {
                        const cls = classifyProcurementItem(it);
                        return (
                          <tr key={it.id}>
                            <td>{it.name}</td>
                            <td>
                              ¥{it.unitPrice} × {it.quantity}
                            </td>
                            <td>{it.unit}</td>
                            <td>
                              <span
                                className={`badge ${
                                  cls.bucket === 'fixed'
                                    ? 'badge-purple'
                                    : cls.bucket === 'none'
                                      ? 'badge-gray'
                                      : 'badge-blue'
                                }`}
                              >
                                {cls.tabHint || '服务（不入资产）'}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* 规范归档附件库 */}
                <div className="card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                    <div className="card-title" style={{ margin: 0 }}>
                      自动归档单据与 PDF 页数统计（报销单据数：{docPages?.totalPages || 0} 页）
                    </div>
                    <button className="btn" onClick={() => void onUploadCaseFiles(detail.caseData.id)}>
                      <Upload size={14} /> 拖入/导入材料（发票/扫描件/照片）
                    </button>
                  </div>
                  {detail.attachments.length === 0 ? (
                    <div style={{ fontSize: 13, color: '#64748b' }}>暂无归档单据，机器人运行各环节后将自动静默导出并规范命名。</div>
                  ) : (
                    <table className="kv-table">
                      <thead>
                        <tr>
                          <th>规范文件名（≤50字护栏）</th>
                          <th>页数</th>
                          <th>状态</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.attachments.map((att) => (
                          <tr key={att.id}>
                            <td>{att.fileName}</td>
                            <td>{att.pageCount > 0 ? `${att.pageCount} 页` : '-'}</td>
                            <td>
                              <span className="badge badge-green">{att.status}</span>
                            </td>
                            <td>
                              <button className="btn" style={{ padding: '4px 10px' }} onClick={() => void onOpenPath(att.localPath)}>
                                打开
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>

                {/* 过程留痕日志 */}
                <div className="card">
                  <div className="card-title">自动执行留痕日志（最近 {Math.min(detail.logs.length, 20)} 条）</div>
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
                          <span style={{ color: '#94a3b8', marginRight: 8 }}>
                            {log.timestamp.slice(11, 19)}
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
