import React, { useState } from 'react';
import { Plus, Users, X } from 'lucide-react';
import {
  normalizeOaFlow,
  OaApprovalFlowConfig,
  parsePersonNameList,
  SCHOOL_VICE_PRESIDENTS,
} from '../../packages/core';

interface OaFlowEditorProps {
  value: OaApprovalFlowConfig;
  onChange: (next: OaApprovalFlowConfig) => void;
  compact?: boolean;
}

interface MultiPersonInputProps {
  names: string[];
  disabled?: boolean;
  placeholder: string;
  onChange: (nextNames: string[]) => void;
}

const MultiPersonTagInput: React.FC<MultiPersonInputProps> = ({
  names,
  disabled = false,
  placeholder,
  onChange,
}) => {
  const [draft, setDraft] = useState('');

  const commitDraft = (raw: string) => {
    const incoming = parsePersonNameList(raw);
    if (incoming.length === 0) return;
    const merged = Array.from(new Set([...names, ...incoming]));
    onChange(merged);
    setDraft('');
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        opacity: disabled ? 0.6 : 1,
      }}
    >
      {names.length > 0 && (
        <div className="chip-row" style={{ marginTop: 0, gap: 6 }}>
          {names.map((name) => (
            <span
              key={name}
              className="badge badge-blue"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '3px 8px',
                fontSize: 12,
              }}
            >
              {name}
              {!disabled && (
                <X
                  size={12}
                  style={{ cursor: 'pointer' }}
                  onClick={() => onChange(names.filter((n) => n !== name))}
                />
              )}
            </span>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          className="input"
          disabled={disabled}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',' || e.key === '，' || e.key === '、') {
              e.preventDefault();
              commitDraft(draft);
            }
          }}
          onBlur={() => commitDraft(draft)}
          placeholder={disabled ? '已设为走空节点' : placeholder}
        />
        {!disabled && (
          <button
            type="button"
            className="btn"
            style={{ padding: '6px 10px', flexShrink: 0 }}
            onClick={() => commitDraft(draft)}
            title="添加到并列审批人名单（也可用顿号或回车一次添加多人）"
          >
            <Plus size={14} /> 添加
          </button>
        )}
      </div>
    </div>
  );
};

export const OaFlowEditor: React.FC<OaFlowEditorProps> = ({ value, onChange, compact = false }) => {
  const norm = normalizeOaFlow(value);
  const [customVpDraft, setCustomVpDraft] = useState('');

  const update = (patch: Partial<OaApprovalFlowConfig>) => {
    onChange(normalizeOaFlow({ ...norm, ...patch }));
  };

  const vpNames = norm.vicePresidentNames || [];
  const toggleVp = (vp: string) => {
    const next = vpNames.includes(vp) ? vpNames.filter((x) => x !== vp) : [...vpNames, vp];
    update({ vicePresidentNames: next });
  };

  const addCustomVps = () => {
    const incoming = parsePersonNameList(customVpDraft);
    if (incoming.length === 0) return;
    update({ vicePresidentNames: Array.from(new Set([...vpNames, ...incoming])) });
    setCustomVpDraft('');
  };

  const customVps = vpNames.filter((v) => !SCHOOL_VICE_PRESIDENTS.includes(v));

  return (
    <div
      style={{
        background: compact ? '#f8fafc' : '#fff',
        border: compact ? '1px solid #cbd5e1' : 'none',
        borderRadius: compact ? 10 : 0,
        padding: compact ? 14 : 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 13,
          fontWeight: 700,
          color: '#1e3a8a',
          marginBottom: 8,
        }}
      >
        <Users size={15} color="#2563eb" />
        <span>致远 OA 各节点审批人员设置（支持会签岗及各级领导岗位并列多人）</span>
      </div>

      <div
        style={{
          fontSize: 12,
          color: '#475569',
          background: '#eff6ff',
          border: '1px solid #dbeafe',
          borderRadius: 8,
          padding: '7px 10px',
          marginBottom: 12,
          lineHeight: 1.55,
        }}
      >
        <strong>流程顺序与自动选人说明：</strong>
        发起者 → 部门副职(可多人)/空节点 → 部门正职(可多人) → <em>回流发起者</em> → 会签岗(可多人)/空节点 →
        <em>回流发起者</em> → 分管校领导(可并列多人)/空节点 → <em>回流发起者</em> → 党委副书记、院长/空节点 →
        <em>回流发起者</em> → 党委书记/空节点 → 结束。支持用顿号/逗号/回车一次填入多位并列审批领导，机器人将在致远「选择节点执行人」两级弹窗中逐一勾选推入「已选项」。
      </div>

      <div className="form-grid" style={{ gap: compact ? 10 : 14 }}>
        {/* 1. 部门主管（副职）— 支持并列多人 */}
        <div className="field">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label>1. 部门主管（副职 · 支持并列多人）</label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={norm.skipDeputyLeader}
                onChange={(e) => update({ skipDeputyLeader: e.target.checked })}
              />
              跳过（走空节点）
            </label>
          </div>
          <MultiPersonTagInput
            names={norm.deputyLeaderNames || []}
            disabled={norm.skipDeputyLeader}
            placeholder="输入姓名回车或顿号分隔，如：侯阳青、蒋伟杰"
            onChange={(nextNames) => update({ deputyLeaderNames: nextNames })}
          />
        </div>

        {/* 2. 部门主管（正职）— 支持并列多人 */}
        <div className="field">
          <label>2. 部门主管（正职 / 负责人 · 支持多人）</label>
          <MultiPersonTagInput
            names={norm.deptHeadNames || []}
            placeholder="输入部门正职领导姓名，回车或点击添加"
            onChange={(nextNames) => update({ deptHeadNames: nextNames })}
          />
        </div>

        {/* 3. 会签岗 — 支持并列多人 */}
        <div className="field full">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label>3. 会签岗审批人（支持并列多人，流程回流至发起人时自动勾选）</label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={norm.skipCountersign}
                onChange={(e) => update({ skipCountersign: e.target.checked })}
              />
              无需会签（走空节点）
            </label>
          </div>
          <MultiPersonTagInput
            names={norm.countersignNames || []}
            disabled={norm.skipCountersign}
            placeholder="输入多位会签人员姓名（顿号或逗号分隔），如：张三、李四"
            onChange={(nextNames) => update({ countersignNames: nextNames })}
          />
        </div>

        {/* 4. 分管校领导 — 支持多选并列多人 */}
        <div className="field full">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <label>4. 分管校领导（点击可并列多选；全不选则自动走「空节点」）</label>
            {vpNames.length > 0 && (
              <button
                type="button"
                className="btn"
                style={{ padding: '2px 8px', fontSize: 12 }}
                onClick={() => update({ vicePresidentNames: [] })}
              >
                清空（改为跳过/空节点）
              </button>
            )}
          </div>
          <div className="chip-row" style={{ marginTop: 4, gap: 8 }}>
            {SCHOOL_VICE_PRESIDENTS.map((vp) => {
              const selected = vpNames.includes(vp);
              return (
                <button
                  key={vp}
                  type="button"
                  className={`chip ${selected ? 'selected' : ''}`}
                  style={
                    selected
                      ? { background: '#2563eb', color: '#fff', borderColor: '#2563eb', fontWeight: 600 }
                      : undefined
                  }
                  onClick={() => toggleVp(vp)}
                >
                  {selected ? '✓ ' : '+ '}
                  {vp}
                </button>
              );
            })}
            {customVps.map((vp) => (
              <span
                key={vp}
                className="badge badge-blue"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 9px' }}
              >
                ✓ {vp}
                <X
                  size={12}
                  style={{ cursor: 'pointer' }}
                  onClick={() => update({ vicePresidentNames: vpNames.filter((x) => x !== vp) })}
                />
              </span>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            <input
              className="input"
              value={customVpDraft}
              onChange={(e) => setCustomVpDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addCustomVps();
                }
              }}
              onBlur={addCustomVps}
              placeholder="如需补充名单外的其他校领导，在此输入姓名并回车（可多人）"
            />
            <button type="button" className="btn" style={{ padding: '6px 10px', flexShrink: 0 }} onClick={addCustomVps}>
              <Plus size={14} /> 添加
            </button>
          </div>
        </div>

        {/* 5. 党委副书记、院长 & 党委书记（均支持按需指定多人） */}
        <div className="field">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={norm.needPresidentApproval}
              onChange={(e) => update({ needPresidentApproval: e.target.checked })}
            />
            5. 报「党委副书记、院长」审批（未勾选走空节点）
          </label>
          {norm.needPresidentApproval && (
            <MultiPersonTagInput
              names={norm.presidentNames || []}
              placeholder="可选：指定具体人员姓名（留空则按分支默认）"
              onChange={(nextNames) => update({ presidentNames: nextNames })}
            />
          )}
        </div>

        <div className="field">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={norm.needSecretaryApproval}
              onChange={(e) => update({ needSecretaryApproval: e.target.checked })}
            />
            6. 报「党委书记」审批（未勾选走空节点）
          </label>
          {norm.needSecretaryApproval && (
            <MultiPersonTagInput
              names={norm.secretaryNames || []}
              placeholder="可选：指定具体人员姓名（留空则按分支默认）"
              onChange={(nextNames) => update({ secretaryNames: nextNames })}
            />
          )}
        </div>
      </div>
    </div>
  );
};
