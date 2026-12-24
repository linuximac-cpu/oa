import React, { useState } from 'react';
import { Users } from 'lucide-react';
import { OaApprovalFlowConfig, SCHOOL_VICE_PRESIDENTS } from '../../packages/core';

interface OaFlowEditorProps {
  value: OaApprovalFlowConfig;
  onChange: (next: OaApprovalFlowConfig) => void;
  compact?: boolean;
}

export const OaFlowEditor: React.FC<OaFlowEditorProps> = ({ value, onChange, compact = false }) => {
  const isCustomVp =
    Boolean(value.vicePresidentName) && !SCHOOL_VICE_PRESIDENTS.includes(value.vicePresidentName);
  const [customVpMode, setCustomVpMode] = useState(isCustomVp);

  const selectVpValue = customVpMode
    ? '__custom__'
    : SCHOOL_VICE_PRESIDENTS.includes(value.vicePresidentName)
      ? value.vicePresidentName
      : value.vicePresidentName
        ? '__custom__'
        : '';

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
        <span>致远 OA 各节点审批人员设置</span>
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
        <strong>流程节点顺序：</strong>
        发起者 → 部门副职/空节点 → 部门主管(正职) → <em>回流发起者</em> → 会签岗/空节点 → <em>回流发起者</em> →
        分管校领导/空节点 → <em>回流发起者</em> → 党委副书记、院长/空节点 → <em>回流发起者</em> → 党委书记/空节点 →
        结束。每当流程回到您的「待办」时，巡检机器人会自动按此处设定为您选定下一节点人员或空节点。
      </div>

      <div className="form-grid" style={{ gap: compact ? 10 : 14 }}>
        {/* 部门主管（副职） */}
        <div className="field">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label>1. 部门主管（副职）</label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={value.skipDeputyLeader}
                onChange={(e) =>
                  onChange({
                    ...value,
                    skipDeputyLeader: e.target.checked,
                  })
                }
              />
              跳过（走空节点）
            </label>
          </div>
          <input
            className="input"
            disabled={value.skipDeputyLeader}
            value={value.deputyLeaderName}
            onChange={(e) => onChange({ ...value, deputyLeaderName: e.target.value.trim() })}
            placeholder={value.skipDeputyLeader ? '已设为走空节点' : '如：丁仁杰（留空则沿用 OA 模板默认）'}
          />
        </div>

        {/* 部门主管（正职） */}
        <div className="field">
          <label>2. 部门主管（正职 / 负责人）</label>
          <input
            className="input"
            value={value.deptHeadName}
            onChange={(e) => onChange({ ...value, deptHeadName: e.target.value.trim() })}
            placeholder="请输入部门正职领导姓名（如学院院长/处长）"
          />
        </div>

        {/* 会签岗 */}
        <div className="field">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label>3. 会签岗审批人（回流后选择）</label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={value.skipCountersign}
                onChange={(e) =>
                  onChange({
                    ...value,
                    skipCountersign: e.target.checked,
                  })
                }
              />
              无需会签（空节点）
            </label>
          </div>
          <input
            className="input"
            disabled={value.skipCountersign}
            value={value.countersignName}
            onChange={(e) => onChange({ ...value, countersignName: e.target.value.trim() })}
            placeholder={value.skipCountersign ? '已设为走空节点' : '如：经费归口/相关会签部门负责人姓名'}
          />
        </div>

        {/* 分管校领导 */}
        <div className="field">
          <label>4. 分管校领导（回流后选择）</label>
          <select
            className="select"
            value={selectVpValue}
            onChange={(e) => {
              const v = e.target.value;
              if (v === '__custom__') {
                setCustomVpMode(true);
                if (SCHOOL_VICE_PRESIDENTS.includes(value.vicePresidentName)) {
                  onChange({ ...value, vicePresidentName: '' });
                }
              } else {
                setCustomVpMode(false);
                onChange({ ...value, vicePresidentName: v });
              }
            }}
          >
            <option value="">跳过分管校领导（走空节点）</option>
            {SCHOOL_VICE_PRESIDENTS.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
            <option value="__custom__">其他校领导（手动输入姓名）</option>
          </select>
          {selectVpValue === '__custom__' && (
            <input
              className="input"
              style={{ marginTop: 6 }}
              value={value.vicePresidentName}
              onChange={(e) => onChange({ ...value, vicePresidentName: e.target.value.trim() })}
              placeholder="请输入分管校领导姓名"
            />
          )}
        </div>

        {/* 党委副书记、院长 & 党委书记 */}
        <div className="field full">
          <label>5. 后续校级主要领导节点（未勾选则自动选「空节点」直通办结）</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, paddingTop: 4 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={value.needPresidentApproval}
                onChange={(e) => onChange({ ...value, needPresidentApproval: e.target.checked })}
              />
              报「党委副书记、院长」审批
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={value.needSecretaryApproval}
                onChange={(e) => onChange({ ...value, needSecretaryApproval: e.target.checked })}
              />
              报「党委书记」审批
            </label>
          </div>
        </div>
      </div>
    </div>
  );
};
