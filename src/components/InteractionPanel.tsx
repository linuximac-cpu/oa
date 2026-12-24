import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  FileText,
  HelpCircle,
  Printer,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import { PendingInteraction, RuleConfirmationInput } from '../../packages/core';

interface InteractionPanelProps {
  interaction: PendingInteraction;
  busy: boolean;
  onResolveRule: (confirmation: RuleConfirmationInput) => Promise<void>;
  onResolveFields: (answers: Record<string, string>) => Promise<void>;
  onConfirmSubmit: () => Promise<void>;
  onUploadFiles: (explicitKind?: string) => Promise<void>;
  onOpenPath: (p: string) => Promise<void>;
  onFocusBrowser: () => Promise<void>;
  onResumeAfterCaptcha: () => Promise<void>;
}

export const InteractionPanel: React.FC<InteractionPanelProps> = ({
  interaction,
  busy,
  onResolveRule,
  onResolveFields,
  onConfirmSubmit,
  onUploadFiles,
  onOpenPath,
  onFocusBrowser,
  onResumeAfterCaptcha,
}) => {
  // 规则学习表单状态
  const [ruleName, setRuleName] = useState('');
  const [requireOa, setRequireOa] = useState<'yes' | 'default'>('default');
  const [requireContract, setRequireContract] = useState(false);
  const [procEntry, setProcEntry] = useState('');
  const [extraAttText, setExtraAttText] = useState('');
  const [userNotes, setUserNotes] = useState('');
  const [saveToRuleBook, setSaveToRuleBook] = useState(true);

  // 缺项反问表单状态
  const [answers, setAnswers] = useState<Record<string, string>>({});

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
  }, [interaction.id]);

  if (interaction.kind === 'rule_proposal' && interaction.ruleGap) {
    const gap = interaction.ruleGap;
    return (
      <div className="interaction-banner rule">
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

  if (interaction.kind === 'missing_field' && interaction.questions) {
    return (
      <div className="interaction-banner">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <HelpCircle size={18} color="#d97706" />
          <strong style={{ fontSize: 15, color: '#92400e' }}>{interaction.title}</strong>
        </div>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#78350f' }}>{interaction.description}</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {interaction.questions.map((q) => (
            <div className="field" key={q.fieldKey}>
              <label>
                {q.label} {q.required && <span style={{ color: '#dc2626' }}>*</span>}
              </label>
              <div style={{ fontSize: 12, color: '#78350f' }}>{q.question}</div>
              <input
                className="input"
                value={answers[q.fieldKey] || ''}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [q.fieldKey]: e.target.value }))}
                placeholder={`请输入${q.label}`}
              />
              {q.options && q.options.length > 0 && (
                <div className="chip-row">
                  {q.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className={`chip ${answers[q.fieldKey] === opt ? 'selected' : ''}`}
                      onClick={() => setAnswers((prev) => ({ ...prev, [q.fieldKey]: opt }))}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
        <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end' }}>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void onResolveFields(answers)}
          >
            <CheckCircle2 size={16} /> 确认并继续自动办理
          </button>
        </div>
      </div>
    );
  }

  if (interaction.kind === 'submit_confirm' && interaction.submitSummary) {
    const sum = interaction.submitSummary;
    return (
      <div className="interaction-banner confirm">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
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
            {sum.keyFields.map((kf, i) => (
              <tr key={i}>
                <th style={{ width: 170 }}>{kf.label}</th>
                <td>{kf.value}</td>
              </tr>
            ))}
            <tr>
              <th>自动携带附件</th>
              <td>{sum.attachments.length > 0 ? sum.attachments.join('、') : '无'}</td>
            </tr>
          </tbody>
        </table>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={() => void onFocusBrowser()}>
              <Eye size={15} /> 查看浏览器现场
            </button>
            {sum.screenshotPath && (
              <button className="btn" onClick={() => void onOpenPath(sum.screenshotPath!)}>
                <FileText size={15} /> 查看填报截图
              </button>
            )}
          </div>
          <button className="btn btn-success" disabled={busy} onClick={() => void onConfirmSubmit()}>
            <CheckCircle2 size={16} /> 核对无误，由机器人正式提交
          </button>
        </div>
      </div>
    );
  }

  if (interaction.kind === 'offline_files' && interaction.offlineFilesRequest) {
    const req = interaction.offlineFilesRequest;
    return (
      <div className="interaction-banner">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <Upload size={18} color="#d97706" />
          <strong style={{ fontSize: 15, color: '#92400e' }}>{interaction.title}</strong>
        </div>
        <p style={{ margin: '0 0 12px', fontSize: 13, color: '#78350f' }}>{interaction.description}</p>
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

  return (
    <div className="interaction-banner">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <AlertTriangle size={18} color="#d97706" />
        <strong style={{ fontSize: 15, color: '#92400e' }}>{interaction.title}</strong>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 13, color: '#78350f' }}>{interaction.description}</p>
      <div style={{ display: 'flex', gap: 10 }}>
        <button className="btn" onClick={() => void onFocusBrowser()}>
          <Eye size={15} /> 切到浏览器窗口
        </button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void onResumeAfterCaptcha()}>
          <CheckCircle2 size={15} /> 已完成验证，继续运行
        </button>
      </div>
    </div>
  );
};
