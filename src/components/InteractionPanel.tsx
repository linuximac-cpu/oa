import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Eye,
  FileText,
  HelpCircle,
  Printer,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import {
  createDefaultOaFlow,
  OaApprovalFlowConfig,
  parsePersonNameList,
  PendingInteraction,
  RuleConfirmationInput,
  SCHOOL_VICE_PRESIDENTS,
  UserMemoryProfile,
} from '../../packages/core';
import { HistoryRemoveBucket, OaFlowEditor } from './OaFlowEditor';

export interface OaSubmitEditsPayload {
  oaTitle?: string;
  oaBody?: string;
  oaFlow?: OaApprovalFlowConfig;
}

interface InteractionPanelProps {
  interaction: PendingInteraction;
  memoryProfile?: UserMemoryProfile;
  busy: boolean;
  onResolveRule: (confirmation: RuleConfirmationInput) => Promise<void>;
  onResolveFields: (answers: Record<string, string>) => Promise<void>;
  onConfirmSubmit: (oaSubmitEdits?: OaSubmitEditsPayload) => Promise<void>;
  onUploadFiles: (explicitKind?: string) => Promise<void>;
  onDropFiles: (filePaths: string[], explicitKind?: string) => Promise<void>;
  onOpenPath: (p: string) => Promise<void>;
  onFocusBrowser: () => Promise<void>;
  onOpenSystemUrl: (url?: string) => Promise<void>;
  onGoToSettings: () => void;
  onRetryStage: () => Promise<void>;
  onMarkAwaitingApproval?: (stage: 'oa' | 'procurement') => Promise<void>;
  onEditCase?: () => void;
  onRemoveHistoryItem?: (bucket: HistoryRemoveBucket, value: string) => Promise<void>;
  onTeachUiAction?: (ctx: {
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    intentLabel: string;
  }) => Promise<void>;
}

function extractDroppedPaths(files: FileList): string[] {
  const paths: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const p = window.oaApi?.getPathForFile(f) || (f as unknown as { path?: string }).path || '';
    if (p) paths.push(p);
  }
  return paths;
}

export const InteractionPanel: React.FC<InteractionPanelProps> = ({
  interaction,
  memoryProfile,
  busy,
  onResolveRule,
  onResolveFields,
  onConfirmSubmit,
  onUploadFiles,
  onDropFiles,
  onOpenPath,
  onFocusBrowser,
  onOpenSystemUrl,
  onGoToSettings,
  onRetryStage,
  onMarkAwaitingApproval,
  onEditCase,
  onRemoveHistoryItem,
  onTeachUiAction,
}) => {
  const [ruleName, setRuleName] = useState('');
  const [requireOa, setRequireOa] = useState<'yes' | 'default'>('default');
  const [requireContract, setRequireContract] = useState(false);
  const [procEntry, setProcEntry] = useState('');
  const [extraAttText, setExtraAttText] = useState('');
  const [userNotes, setUserNotes] = useState('');
  const [saveToRuleBook, setSaveToRuleBook] = useState(true);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [dragOver, setDragOver] = useState(false);
  const [oaTitleEdit, setOaTitleEdit] = useState('');
  const [oaBodyEdit, setOaBodyEdit] = useState('');
  const [oaFlowEdit, setOaFlowEdit] = useState<OaApprovalFlowConfig>(() => createDefaultOaFlow());

  useEffect(() => {
    if (interaction.kind === 'rule_proposal' && interaction.ruleGap) {
      const g = interaction.ruleGap;
      setRuleName(g.suggestedRuleName);
      setRequireOa(g.suggestedEffects.requireOa ? 'yes' : 'default');
      setRequireContract(Boolean(g.suggestedEffects.requireContract));
      setProcEntry(g.suggestedEffects.overrideProcurementEntry || '');
      setExtraAttText((g.suggestedEffects.extraRequiredAttachments || []).map((a) => a.name).join('、'));
      setUserNotes('');
      setSaveToRuleBook(true);
    }
    if (interaction.questions) {
      const init: Record<string, string> = {};
      for (const q of interaction.questions) {
        init[q.fieldKey] = q.defaultValue || '';
      }
      setAnswers(init);
    }
    if (interaction.kind === 'submit_confirm' && interaction.submitSummary) {
      setOaTitleEdit(interaction.submitSummary.oaFullTitle || '');
      setOaBodyEdit(interaction.submitSummary.oaFullBody || '');
      setOaFlowEdit(createDefaultOaFlow(interaction.submitSummary.oaFlow));
    }
  }, [interaction.id]);

  // 1. 受阻原因诊断与一键直达解决卡片
  if (interaction.kind === 'stage_error' && interaction.stageErrorInfo) {
    const err = interaction.stageErrorInfo;
    return (
      <div className="interaction-banner error" id="interaction-anchor">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
          <AlertTriangle size={19} color="#dc2626" />
          <strong style={{ fontSize: 15, color: '#991b1b' }}>{interaction.title}</strong>
          <span className="badge badge-danger">{err.stageLabel}</span>
        </div>
        <div
          style={{
            background: '#fff',
            border: '1px solid #fecaca',
            borderRadius: 8,
            padding: '10px 12px',
            marginBottom: 12,
            color: '#7f1d1d',
            fontSize: 13,
          }}
        >
          <strong>受阻原因：</strong>
          {err.reason}
        </div>
        <div style={{ marginBottom: 14, fontSize: 13, color: '#7f1d1d' }}>
          <strong>建议解决步骤：</strong>
          <ol style={{ margin: '6px 0 0', paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {err.solutions.map((s, idx) => (
              <li key={idx}>{s}</li>
            ))}
          </ol>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {(err.recommendedAction === 'open_settings_sso' || err.recommendedAction === 'open_settings_llm') && (
            <button className="btn btn-primary" onClick={onGoToSettings}>
              <Settings size={15} /> 前往「一次配置」修改设置
            </button>
          )}
          <button
            className={err.recommendedAction === 'open_browser' ? 'btn btn-primary' : 'btn'}
            onClick={() => void onOpenSystemUrl(err.targetUrl)}
          >
            <ExternalLink size={15} /> 打开目标系统网页 / 查看浏览器现场
          </button>
          {err.teachContext && onTeachUiAction && (
            <button
              className="btn"
              disabled={busy}
              onClick={() => void onTeachUiAction(err.teachContext!)}
              title="点击后切到浏览器亲手点一次正确按钮，机器人会自动记住并沉淀进站点经验库"
            >
              <Sparkles size={15} /> 我来示范点一次（教会机器人）
            </button>
          )}
          {err.screenshotPath && (
            <button className="btn" onClick={() => void onOpenPath(err.screenshotPath!)}>
              <FileText size={15} /> 查看受阻截图
            </button>
          )}
          <button className="btn btn-success" disabled={busy} onClick={() => void onRetryStage()}>
            <RefreshCw size={15} /> 已处理，重新尝试当前环节
          </button>
        </div>
      </div>
    );
  }

  // 2. 1万元以上新业务规则确认与自学习卡片
  if (interaction.kind === 'rule_proposal' && interaction.ruleGap) {
    const gap = interaction.ruleGap;
    return (
      <div className="interaction-banner rule" id="interaction-anchor">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <Sparkles size={18} color="#7c3aed" />
          <strong style={{ fontSize: 15, color: '#4c1d95' }}>{interaction.title}</strong>
          <span className="badge badge-purple">新规则自学习</span>
        </div>
        <p style={{ margin: '0 0 14px', fontSize: 13, color: '#3b0764', whiteSpace: 'pre-line' }}>
          {interaction.description}
        </p>

        <div className="form-grid" style={{ marginBottom: 14 }}>
          <div className="field">
            <label>规则名称</label>
            <input className="input" value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
          </div>
          <div className="field">
            <label>采购管理系统对应入口</label>
            <input
              className="input"
              value={procEntry}
              onChange={(e) => setProcEntry(e.target.value)}
              placeholder="例如：1万-5万询价采购"
            />
          </div>
          <div className="field">
            <label>是否强制先走致远 OA？</label>
            <select
              className="select"
              value={requireOa}
              onChange={(e) => setRequireOa(e.target.value as 'yes' | 'default')}
            >
              <option value="default">仅非本部门经费才走 OA（沿用常规规则）</option>
              <option value="yes">必须先走致远 OA（无论是否本部门经费）</option>
            </select>
          </div>
          <div className="field">
            <label>是否需要签订正式合同？</label>
            <select
              className="select"
              value={requireContract ? 'yes' : 'no'}
              onChange={(e) => setRequireContract(e.target.value === 'yes')}
            >
              <option value="no">否（资产系统「是否有合同」自动填否）</option>
              <option value="yes">是（须签合同，资产系统填是）</option>
            </select>
          </div>
          <div className="field full">
            <label>额外必传材料（用顿号或逗号分隔）</label>
            <input
              className="input"
              value={extraAttText}
              onChange={(e) => setExtraAttText(e.target.value)}
              placeholder="例如：采购文件审批表、三家供应商比价单"
            />
          </div>
          <div className="field full">
            <label>其他补充业务要求（可选，AI 将一并记住并在后续自动照办）</label>
            <input
              className="input"
              value={userNotes}
              onChange={(e) => setUserNotes(e.target.value)}
              placeholder="例如：必须经分管校领导审批、验收时需邀请实验实训中心参与"
            />
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, color: '#4c1d95', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={saveToRuleBook}
              onChange={(e) => setSaveToRuleBook(e.target.checked)}
            />
            永久记入「校内业务规则库」（今后遇到同类项目自动执行，不再重复打扰）
          </label>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() =>
              void onResolveRule({
                gap,
                ruleName,
                requireOa: requireOa === 'yes' ? true : undefined,
                requireContract,
                procurementEntryLabel: procEntry,
                extraAttachmentNames: extraAttText.split(/[、,，;；]+/).map((s) => s.trim()).filter(Boolean),
                userNotes,
                saveToRuleBook,
              })
            }
          >
            <CheckCircle2 size={16} /> 确认规则并更新路线图
          </button>
        </div>
      </div>
    );
  }

  // 3. 缺项反问卡（领导/会签/分管校领导自动支持并列多选，所有表单均支持点击蓝色历史人员/选项直接填写）
  if (interaction.kind === 'missing_field' && interaction.questions) {
    return (
      <div className="interaction-banner" id="interaction-anchor">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <HelpCircle size={18} color="#d97706" />
          <strong style={{ fontSize: 15, color: '#92400e' }}>{interaction.title}</strong>
        </div>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#78350f' }}>{interaction.description}</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {interaction.questions.map((q) => {
            const isLeaderField =
              Boolean(q.allowMultiple) ||
              /审批|领导|会签|审核|reviewer|approver|leader/i.test(`${q.fieldKey} ${q.label} ${q.question}`);
            const isFundingField = /funding|经费|资金/i.test(`${q.fieldKey} ${q.label}`);
            const isSupplierField = /supplier|供应商/i.test(`${q.fieldKey} ${q.label}`);

            const historyExtras = isLeaderField
              ? [
                  ...(memoryProfile?.oaHistory?.countersigners || []),
                  ...(memoryProfile?.oaHistory?.deputyLeaders || []),
                  ...(memoryProfile?.oaHistory?.deptHeads || []),
                  ...SCHOOL_VICE_PRESIDENTS,
                  ...(memoryProfile?.reviewers || []),
                ]
              : isFundingField
                ? [
                    ...(memoryProfile?.fundingSourcesHistory || []),
                    ...(memoryProfile?.fundingCards || []).map((c) => c.fundName),
                  ]
                : isSupplierField
                  ? [
                      ...(memoryProfile?.supplierNamesHistory || []),
                      ...(memoryProfile?.suppliers || []).map((s) => s.name),
                    ]
                  : [];

            const mergedOptions = Array.from(new Set([...(q.options || []), ...historyExtras])).filter(Boolean);
            const selectedMulti = isLeaderField ? parsePersonNameList(answers[q.fieldKey]) : [];

            return (
              <div className="field" key={q.fieldKey}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <label style={{ margin: 0 }}>
                    {q.label} {q.required && <span style={{ color: '#dc2626' }}>*</span>}
                  </label>
                  {isLeaderField && (
                    <span className="badge badge-blue">支持并列多选（点击多位会签或分管校领导自动顿号组合）</span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: '#78350f' }}>{q.question}</div>
                <input
                  className="input"
                  value={answers[q.fieldKey] || ''}
                  onChange={(e) => setAnswers((prev) => ({ ...prev, [q.fieldKey]: e.target.value }))}
                  placeholder={isLeaderField ? `可输入或点击下方多位并列领导（顿号分隔）` : `请输入${q.label}`}
                />
                {mergedOptions.length > 0 && (
                  <div className="chip-row">
                    {mergedOptions.map((opt) => {
                      const isSel = isLeaderField
                        ? selectedMulti.includes(opt)
                        : (answers[q.fieldKey] || '').trim() === opt;
                      return (
                        <button
                          key={opt}
                          type="button"
                          className={`chip ${isSel ? 'selected' : ''}`}
                          style={
                            isSel
                              ? { background: '#2563eb', color: '#fff', borderColor: '#2563eb', fontWeight: 600 }
                              : { background: '#eff6ff', color: '#1d4ed8', borderColor: '#bfdbfe' }
                          }
                          onClick={() => {
                            if (isLeaderField) {
                              const nextList = selectedMulti.includes(opt)
                                ? selectedMulti.filter((x) => x !== opt)
                                : [...selectedMulti, opt];
                              setAnswers((prev) => ({ ...prev, [q.fieldKey]: nextList.join('、') }));
                            } else {
                              setAnswers((prev) => ({ ...prev, [q.fieldKey]: opt }));
                            }
                          }}
                        >
                          {isSel ? '✓ ' : ''}
                          {opt}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end' }}>
          <button className="btn btn-primary" disabled={busy} onClick={() => void onResolveFields(answers)}>
            <CheckCircle2 size={16} /> 确认并继续自动办理
          </button>
        </div>
      </div>
    );
  }

  // 4. L2/L3 提交前核对闸门卡
  if (interaction.kind === 'submit_confirm' && interaction.submitSummary) {
    const sum = interaction.submitSummary;
    const isOaConfirm = sum.oaFullBody !== undefined || interaction.stage === 'oa';
    const summaryRows = isOaConfirm
      ? sum.keyFields.filter((kf) => kf.label !== '文件标题' && kf.label !== '请示正文全文')
      : sum.keyFields;

    return (
      <div className="interaction-banner confirm" id="interaction-anchor">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
          <ShieldCheck size={19} color="#2563eb" />
          <strong style={{ fontSize: 15, color: '#1e3a8a' }}>{interaction.title}</strong>
          <span className="badge badge-blue">{sum.stageLabel}</span>
        </div>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#1e40af' }}>{interaction.description}</p>

        {sum.warnings && sum.warnings.length > 0 && (
          <div
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: 8,
              padding: '8px 12px',
              marginBottom: 12,
              color: '#991b1b',
              fontSize: 13,
            }}
          >
            {sum.warnings.map((w, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={14} /> {w}
              </div>
            ))}
          </div>
        )}

        <table className="kv-table" style={{ background: '#fff', borderRadius: 8, overflow: 'hidden', marginBottom: 12 }}>
          <tbody>
            {summaryRows.map((kf, i) => (
              <tr key={i}>
                <th style={{ width: 170 }}>{kf.label}</th>
                <td>
                  {kf.multiline ? (
                    <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.65 }}>{kf.value}</div>
                  ) : (
                    kf.value
                  )}
                </td>
              </tr>
            ))}
            <tr>
              <th>自动携带附件（请点击核对）</th>
              <td>
                {sum.attachmentItems && sum.attachmentItems.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {sum.attachmentItems.map((att, idx) => (
                      <div
                        key={att.id || idx}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          background: '#f8fafc',
                          border: '1px solid #e2e8f0',
                          borderRadius: 6,
                          padding: '5px 8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div>
                          <strong style={{ fontSize: 13 }}>{att.fileName}</strong>
                          {att.sizeBytes !== undefined && (
                            <span style={{ fontSize: 11, color: '#64748b', marginLeft: 6 }}>
                              ({(att.sizeBytes / 1024).toFixed(1)} KB)
                            </span>
                          )}
                          {att.note && (
                            <div style={{ fontSize: 11, color: '#64748b' }}>{att.note}</div>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn"
                          style={{ padding: '3px 9px', fontSize: 12 }}
                          onClick={() => void onOpenPath(att.localPath)}
                        >
                          <FileText size={13} /> 打开核对内容
                        </button>
                      </div>
                    ))}
                  </div>
                ) : sum.attachments.length > 0 ? (
                  sum.attachments.join('、')
                ) : (
                  '无'
                )}
              </td>
            </tr>
          </tbody>
        </table>

        {isOaConfirm && (
          <div
            style={{
              background: '#fff',
              border: '1px solid #bfdbfe',
              borderRadius: 10,
              padding: 14,
              marginBottom: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div className="field">
              <label>致远 OA 文件标题（核对或直接修改，提交时同步覆盖填入弹窗）</label>
              <input
                className="input"
                value={oaTitleEdit}
                onChange={(e) => setOaTitleEdit(e.target.value)}
                placeholder="请输入文件标题"
              />
            </div>

            <div className="field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label>致远 OA 请示正文全文（完整显示 · 不截断，可直接修改）</label>
                <span className="badge badge-blue">共 {oaBodyEdit.length} 字</span>
              </div>
              <textarea
                className="textarea"
                rows={8}
                style={{ minHeight: 170, lineHeight: 1.65, whiteSpace: 'pre-wrap' }}
                value={oaBodyEdit}
                onChange={(e) => setOaBodyEdit(e.target.value)}
                placeholder="请示正文全文"
              />
            </div>

            <OaFlowEditor
              value={oaFlowEdit}
              onChange={setOaFlowEdit}
              oaHistory={memoryProfile?.oaHistory}
              onRemoveHistoryItem={onRemoveHistoryItem}
              compact
            />
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" onClick={() => void onFocusBrowser()}>
              <Eye size={15} /> 查看浏览器现场
            </button>
            {sum.screenshotPath && (
              <button className="btn" onClick={() => void onOpenPath(sum.screenshotPath!)}>
                <FileText size={15} /> 查看填报截图
              </button>
            )}
            {onEditCase && (
              <button className="btn" onClick={onEditCase}>
                返回上一层修改事项
              </button>
            )}
          </div>
          <button
            className="btn btn-success"
            disabled={busy}
            onClick={() =>
              void onConfirmSubmit(
                isOaConfirm
                  ? {
                      oaTitle: oaTitleEdit,
                      oaBody: oaBodyEdit,
                      oaFlow: oaFlowEdit,
                    }
                  : undefined
              )
            }
          >
            <CheckCircle2 size={16} />{' '}
            {isOaConfirm ? '内容与附件核对无误，自动勾选审批人并推送' : '核对无误，由机器人正式提交'}
          </button>
        </div>
      </div>
    );
  }

  // 5. 线下材料补充卡（支持直接拖放文件进入！）
  if (interaction.kind === 'offline_files' && interaction.offlineFilesRequest) {
    const req = interaction.offlineFilesRequest;
    return (
      <div
        id="interaction-anchor"
        className={`interaction-banner drop-zone ${dragOver ? 'drag-over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const paths = extractDroppedPaths(e.dataTransfer.files);
          if (paths.length > 0) void onDropFiles(paths);
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <Upload size={18} color="#d97706" />
          <strong style={{ fontSize: 15, color: '#92400e' }}>{interaction.title}</strong>
        </div>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#78350f' }}>
          {interaction.description}（<strong>支持直接把文件/图片拖进此框</strong>，自动识别并按事项名称改名归档）
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {req.fastAcceptanceDraftPath && (
            <button className="btn" onClick={() => void onOpenPath(req.fastAcceptanceDraftPath!)}>
              <Printer size={15} /> 1. 打开《快速验收单.docx》打印签章
            </button>
          )}
          {req.needFastAcceptanceSigned && (
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void onUploadFiles('fast_acceptance_signed_pdf')}
            >
              <Upload size={15} /> 导入签章版《快速验收单》扫描件
            </button>
          )}
          {req.needInvoice && (
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void onUploadFiles('invoice_original')}
            >
              <Upload size={15} /> 导入电子发票 PDF（自动解析）
            </button>
          )}
          {req.needPhysicalPhoto && (
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void onUploadFiles('physical_photo')}
            >
              <Upload size={15} /> 导入固定资产实物照片
            </button>
          )}
        </div>
      </div>
    );
  }

  // 6. 致远 OA「选择节点执行人」人工确认协助卡（与登录校验码卡完全隔离，避免文案误导）
  if (interaction.kind === 'oa_manual_approver') {
    return (
      <div className="interaction-banner" id="interaction-anchor">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <AlertTriangle size={18} color="#d97706" />
          <strong style={{ fontSize: 15, color: '#92400e' }}>{interaction.title}</strong>
          <span className="badge badge-warn">致远 OA 选人确认</span>
        </div>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#78350f' }}>{interaction.description}</p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          <button className="btn btn-primary" onClick={() => void onFocusBrowser()}>
            <Eye size={15} /> 切到致远 OA 弹窗点选审批人
          </button>
          {onMarkAwaitingApproval && (
            <button
              className="btn btn-success"
              disabled={busy}
              onClick={() => void onMarkAwaitingApproval('oa')}
            >
              <CheckCircle2 size={15} /> 我已在 OA 选人并点确定发送，进入等审批
            </button>
          )}
          {onEditCase && (
            <button className="btn" onClick={onEditCase}>
              返回修改预填审批人名单
            </button>
          )}
          {onTeachUiAction && (
            <button
              className="btn"
              disabled={busy}
              onClick={() =>
                void onTeachUiAction({
                  system: 'oa',
                  intentKey: 'oa.branch_and_person_select',
                  intentLabel: '致远 OA 选择节点执行人并确认推送',
                })
              }
              title="点击后切到 OA 弹窗亲手点一下正确按钮，机器人会自动记住并沉淀进站点经验库"
            >
              <Sparkles size={15} /> 我来示范点一次（教会机器人）
            </button>
          )}
          <button className="btn" disabled={busy} onClick={() => void onRetryStage()}>
            <RefreshCw size={15} /> 重新让机器人自动选人
          </button>
        </div>
      </div>
    );
  }

  // 7. 图形校验码 / 企业微信扫码人工接管卡
  return (
    <div className="interaction-banner" id="interaction-anchor">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <AlertTriangle size={18} color="#d97706" />
        <strong style={{ fontSize: 15, color: '#92400e' }}>{interaction.title}</strong>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 13, color: '#78350f' }}>{interaction.description}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        <button className="btn" onClick={() => void onOpenSystemUrl()}>
          <Eye size={15} /> 切到浏览器窗口输入校验码 / 扫码
        </button>
        <button className="btn" onClick={onGoToSettings}>
          <Settings size={15} /> 去「一次配置」核对账号密码
        </button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void onRetryStage()}>
          <CheckCircle2 size={15} /> 已登录信息门户，继续运行
        </button>
      </div>
    </div>
  );
};
