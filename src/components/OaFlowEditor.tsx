import React, { useEffect, useState } from 'react';
import { Users, X } from 'lucide-react';
import {
  normalizeOaFlow,
  OaApprovalFlowConfig,
  OaPersonHistory,
  parsePersonNameList,
  SCHOOL_VICE_PRESIDENTS,
} from '../../packages/core';

export type HistoryRemoveBucket =
  | keyof OaPersonHistory
  | 'fundingSources'
  | 'supplierNames'
  | 'reviewers';

interface OaFlowEditorProps {
  value: OaApprovalFlowConfig;
  onChange: (next: OaApprovalFlowConfig) => void;
  oaHistory?: OaPersonHistory;
  onRemoveHistoryItem?: (bucket: HistoryRemoveBucket, value: string) => void | Promise<void>;
  compact?: boolean;
}

interface HistoryChipsRowProps {
  label: string;
  items: string[];
  selectedValues: string[];
  disabled?: boolean;
  multi?: boolean;
  onToggle: (name: string) => void;
  onRemoveHistory?: (name: string) => void;
}

/**
 * 可直接点击选填的蓝色历史人员标签条：
 * - 单人岗位点击即直接填入输入框；
 * - 并列多人岗位点击即勾选/取消并自动用顿号拼接填入输入框；
 * - 右侧小 × 可随时清理历史误录项（如手误连打的名字）。
 */
const HistoryChipsRow: React.FC<HistoryChipsRowProps> = ({
  label,
  items,
  selectedValues,
  disabled = false,
  multi = false,
  onToggle,
  onRemoveHistory,
}) => {
  if (items.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 4 }}>
      <span style={{ fontSize: 11, color: '#64748b' }}>{label}：</span>
      {items.map((name) => {
        const isSelected = selectedValues.includes(name);
        return (
          <span
            key={name}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              borderRadius: 999,
              padding: '2px 9px',
              fontSize: 12,
              cursor: disabled ? 'not-allowed' : 'pointer',
              userSelect: 'none',
              background: isSelected ? '#2563eb' : '#eff6ff',
              color: isSelected ? '#fff' : '#1d4ed8',
              border: `1px solid ${isSelected ? '#2563eb' : '#bfdbfe'}`,
              fontWeight: isSelected ? 600 : 500,
              opacity: disabled ? 0.5 : 1,
              transition: 'all 0.12s ease',
            }}
            onClick={() => {
              if (!disabled) onToggle(name);
            }}
            title={multi ? '点击勾选或取消（支持并列多人）' : '点击直接填入上方输入框'}
          >
            <span>
              {isSelected ? '✓ ' : ''}
              {name}
            </span>
            {onRemoveHistory && !disabled && (
              <X
                size={11}
                style={{ opacity: 0.75, marginLeft: 2 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onRemoveHistory(name);
                }}
              />
            )}
          </span>
        );
      })}
    </div>
  );
};

export const OaFlowEditor: React.FC<OaFlowEditorProps> = ({
  value,
  onChange,
  oaHistory,
  onRemoveHistoryItem,
  compact = false,
}) => {
  const norm = normalizeOaFlow(value);

  // 本地受控输入字符串：绝不在失焦或输入中文顿号/逗号时清空输入框，100% 兼容 macOS / Windows 中文输入法！
  const [deputyInput, setDeputyInput] = useState(norm.deputyLeaderName || '');
  const [deptHeadInput, setDeptHeadInput] = useState(norm.deptHeadName || '');
  const [addSignInput, setAddSignInput] = useState((norm.addSignNames || []).join('、'));
  const [countersignInput, setCountersignInput] = useState((norm.countersignNames || []).join('、'));
  const [customVpInput, setCustomVpInput] = useState(
    (norm.vicePresidentNames || []).filter((v) => !SCHOOL_VICE_PRESIDENTS.includes(v)).join('、')
  );
  const [presidentInput, setPresidentInput] = useState((norm.presidentNames || []).join('、'));
  const [secretaryInput, setSecretaryInput] = useState((norm.secretaryNames || []).join('、'));

  // 仅当外部值真正变化（例如切换编辑的事项或点选历史标签）且与当前解析值不同时同步本地框文本
  useEffect(() => {
    const extDeputy = norm.deputyLeaderName || '';
    if (extDeputy !== deputyInput.trim()) setDeputyInput(extDeputy);
  }, [norm.deputyLeaderName]);

  useEffect(() => {
    const extHead = norm.deptHeadName || '';
    if (extHead !== deptHeadInput.trim()) setDeptHeadInput(extHead);
  }, [norm.deptHeadName]);

  useEffect(() => {
    const curParsed = parsePersonNameList(addSignInput).join('、');
    const extParsed = (norm.addSignNames || []).join('、');
    if (extParsed !== curParsed) setAddSignInput(extParsed);
  }, [norm.addSignName]);

  useEffect(() => {
    const curParsed = parsePersonNameList(countersignInput).join('、');
    const extParsed = (norm.countersignNames || []).join('、');
    if (extParsed !== curParsed) setCountersignInput(extParsed);
  }, [norm.countersignName]);

  useEffect(() => {
    const curCustom = parsePersonNameList(customVpInput).join('、');
    const extCustom = (norm.vicePresidentNames || [])
      .filter((v) => !SCHOOL_VICE_PRESIDENTS.includes(v))
      .join('、');
    if (extCustom !== curCustom) setCustomVpInput(extCustom);
  }, [norm.vicePresidentName]);

  useEffect(() => {
    const curPres = parsePersonNameList(presidentInput).join('、');
    const extPres = (norm.presidentNames || []).join('、');
    if (extPres !== curPres) setPresidentInput(extPres);
  }, [(norm.presidentNames || []).join('、')]);

  useEffect(() => {
    const curSec = parsePersonNameList(secretaryInput).join('、');
    const extSec = (norm.secretaryNames || []).join('、');
    if (extSec !== curSec) setSecretaryInput(extSec);
  }, [(norm.secretaryNames || []).join('、')]);

  const update = (patch: Partial<OaApprovalFlowConfig>) => {
    onChange(normalizeOaFlow({ ...norm, ...patch }));
  };

  // 单人输入（部门主管副职 / 正职）
  const handleSingleDeputyChange = (text: string) => {
    setDeputyInput(text);
    const trimmed = text.trim();
    update({
      deputyLeaderName: trimmed,
      deputyLeaderNames: trimmed ? [trimmed] : [],
    });
  };

  const handleSingleDeptHeadChange = (text: string) => {
    setDeptHeadInput(text);
    const trimmed = text.trim();
    update({
      deptHeadName: trimmed,
      deptHeadNames: trimmed ? [trimmed] : [],
    });
  };

  // 回流加签人员（可选；1人自动串发+勾选流程回到我，多人自动并发）
  const handleAddSignTextChange = (text: string) => {
    setAddSignInput(text);
    const parsed = parsePersonNameList(text);
    update({
      addSignNames: parsed,
      addSignName: parsed.join('、'),
    });
  };

  const toggleAddSignHistory = (name: string) => {
    const current = parsePersonNameList(addSignInput);
    const next = current.includes(name) ? current.filter((x) => x !== name) : [...current, name];
    const joined = next.join('、');
    setAddSignInput(joined);
    update({ addSignNames: next, addSignName: joined });
  };

  // 并列多人输入（会签岗）：允许自然输入顿号/逗号/空格，绝不清空输入框
  const handleCountersignTextChange = (text: string) => {
    setCountersignInput(text);
    const parsed = parsePersonNameList(text);
    update({
      countersignNames: parsed,
      countersignName: parsed.join('、'),
    });
  };

  const toggleCountersignHistory = (name: string) => {
    const current = parsePersonNameList(countersignInput);
    const next = current.includes(name) ? current.filter((x) => x !== name) : [...current, name];
    const joined = next.join('、');
    setCountersignInput(joined);
    update({ countersignNames: next, countersignName: joined });
  };

  // 并列多人选择（分管校领导）
  const vpNames = norm.vicePresidentNames || [];
  const toggleVp = (vp: string) => {
    const next = vpNames.includes(vp) ? vpNames.filter((x) => x !== vp) : [...vpNames, vp];
    update({ vicePresidentNames: next, vicePresidentName: next.join('、') });
  };

  const handleCustomVpTextChange = (text: string) => {
    setCustomVpInput(text);
    const presetSelected = vpNames.filter((v) => SCHOOL_VICE_PRESIDENTS.includes(v));
    const customParsed = parsePersonNameList(text);
    const merged = Array.from(new Set([...presetSelected, ...customParsed]));
    update({ vicePresidentNames: merged, vicePresidentName: merged.join('、') });
  };

  const deputyHistory = Array.from(
    new Set([...(oaHistory?.deputyLeaders || []), ...(norm.deputyLeaderName ? [norm.deputyLeaderName] : [])])
  ).filter(Boolean);
  const deptHeadHistory = Array.from(
    new Set([...(oaHistory?.deptHeads || []), ...(norm.deptHeadName ? [norm.deptHeadName] : [])])
  ).filter(Boolean);
  const addSignHistory = Array.from(
    new Set([...(oaHistory?.addSigners || []), ...(norm.addSignNames || [])])
  ).filter(Boolean);
  const countersignHistory = Array.from(
    new Set([...(oaHistory?.countersigners || []), ...(norm.countersignNames || [])])
  ).filter(Boolean);
  const customVpHistory = (oaHistory?.vicePresidents || []).filter(
    (v) => !SCHOOL_VICE_PRESIDENTS.includes(v)
  );
  const parsedAddSigners = parsePersonNameList(addSignInput);
  const parsedCountersigners = parsePersonNameList(countersignInput);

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
        <span>致远 OA 各节点审批人员设置（点击蓝色历史人员即可一键选填）</span>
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
        <strong>流程顺序说明：</strong>
        发起者 → 部门副职(单人)/空节点 → 部门正职(单人) → <em>回流发起者待办（可选先「加签」→ 再回流）</em> → 会签岗(支持并列多人)/空节点 →
        <em>回流发起者待办</em> → 分管校领导(支持并列多选)/空节点 → <em>回流发起者待办</em> → 党委副书记、院长/空节点 →
        <em>回流发起者待办</em> → 党委书记/空节点 → 结束。
      </div>

      <div className="form-grid" style={{ gap: compact ? 10 : 14 }}>
        {/* 1. 部门主管（副职）— 单人直接输入框 + 蓝色历史快捷点击 */}
        <div className="field">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label>1. 部门主管（副职）</label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={norm.skipDeputyLeader}
                onChange={(e) => update({ skipDeputyLeader: e.target.checked })}
              />
              跳过（走空节点）
            </label>
          </div>
          <input
            className="input"
            disabled={norm.skipDeputyLeader}
            value={deputyInput}
            onChange={(e) => handleSingleDeputyChange(e.target.value)}
            placeholder={norm.skipDeputyLeader ? '已设为走空节点' : '请输入部门副职姓名（如：侯阳青）'}
          />
          <HistoryChipsRow
            label="点击历史快捷选填"
            items={deputyHistory}
            selectedValues={deputyInput.trim() ? [deputyInput.trim()] : []}
            disabled={norm.skipDeputyLeader}
            onToggle={(name) => handleSingleDeputyChange(name)}
            onRemoveHistory={
              onRemoveHistoryItem ? (name) => void onRemoveHistoryItem('deputyLeaders', name) : undefined
            }
          />
        </div>

        {/* 2. 部门主管（正职）— 单人直接输入框 + 蓝色历史快捷点击 */}
        <div className="field">
          <label>2. 部门主管（正职 / 负责人）</label>
          <input
            className="input"
            value={deptHeadInput}
            onChange={(e) => handleSingleDeptHeadChange(e.target.value)}
            placeholder="请输入部门正职领导姓名（如：林风人）"
          />
          <HistoryChipsRow
            label="点击历史快捷选填"
            items={deptHeadHistory}
            selectedValues={deptHeadInput.trim() ? [deptHeadInput.trim()] : []}
            onToggle={(name) => handleSingleDeptHeadChange(name)}
            onRemoveHistory={
              onRemoveHistoryItem ? (name) => void onRemoveHistoryItem('deptHeads', name) : undefined
            }
          />
        </div>

        {/* 2.5 流程回流后先「加签」（可选；1人自动串发+勾选流程回到我，多人自动并发） */}
        <div className="field full">
          <label>
            回流后先「加签」人员（可选，如经费归口科室经办/副主任；留空则回流后直接推送下一环节会签岗）
          </label>
          <input
            className="input"
            value={addSignInput}
            onChange={(e) => handleAddSignTextChange(e.target.value)}
            placeholder="可选，如：李晋（输入1人自动选「串发+勾选流程回到我」；多人用顿号分隔自动选「并发」）"
          />
          {parsedAddSigners.length === 1 && (
            <div style={{ fontSize: 12, color: '#0369a1', marginTop: 2 }}>
              回流后将自动加签给 <strong>{parsedAddSigners[0]}</strong> → 选择<strong>「串发」</strong> + 勾选
              <strong>「流程回到我」</strong> → 确定并提交，等其处理回流后再推会签岗。
            </div>
          )}
          {parsedAddSigners.length > 1 && (
            <div style={{ fontSize: 12, color: '#0369a1', marginTop: 2 }}>
              回流后将自动加签给 <strong>{parsedAddSigners.join(' 、 ')}</strong>（共 {parsedAddSigners.length}{' '}
              人）→ 选择<strong>「并发」</strong> → 确定并提交。
            </div>
          )}
          <HistoryChipsRow
            label="点击历史加签人快捷选填"
            items={addSignHistory}
            selectedValues={parsedAddSigners}
            multi
            onToggle={toggleAddSignHistory}
            onRemoveHistory={
              onRemoveHistoryItem ? (name) => void onRemoveHistoryItem('addSigners', name) : undefined
            }
          />
        </div>

        {/* 3. 会签岗 — 支持并列多人（正常输入框不清空，顿号/逗号自由分隔 + 点击蓝色历史追加/取消） */}
        <div className="field full">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label>3. 会签岗审批人（支持并列多人，用顿号「、」或逗号分隔，或直接点选下方历史人员）</label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={norm.skipCountersign}
                onChange={(e) => update({ skipCountersign: e.target.checked })}
              />
              无需会签（走空节点）
            </label>
          </div>
          <input
            className="input"
            disabled={norm.skipCountersign}
            value={countersignInput}
            onChange={(e) => handleCountersignTextChange(e.target.value)}
            placeholder={
              norm.skipCountersign
                ? '已设为走空节点'
                : '可输入多位并列会签领导，用顿号或逗号分隔，如：陈洁、彭胜敏'
            }
          />
          {!norm.skipCountersign && parsedCountersigners.length > 0 && (
            <div style={{ fontSize: 12, color: '#15803d', marginTop: 2 }}>
              已识别并列会签人（共 {parsedCountersigners.length} 位）：
              <strong>{parsedCountersigners.join(' 、 ')}</strong>
            </div>
          )}
          <HistoryChipsRow
            label="点击历史人员勾选/取消并列"
            items={countersignHistory}
            selectedValues={parsedCountersigners}
            disabled={norm.skipCountersign}
            multi
            onToggle={toggleCountersignHistory}
            onRemoveHistory={
              onRemoveHistoryItem ? (name) => void onRemoveHistoryItem('countersigners', name) : undefined
            }
          />
        </div>

        {/* 4. 分管校领导 — 支持并列多选 */}
        <div className="field full">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <label>4. 分管校领导（点击可并列多选多位；全不选则自动走「空节点」）</label>
            {vpNames.length > 0 && (
              <button
                type="button"
                className="btn"
                style={{ padding: '2px 8px', fontSize: 12 }}
                onClick={() => {
                  setCustomVpInput('');
                  update({ vicePresidentNames: [], vicePresidentName: '' });
                }}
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
                      : { background: '#eff6ff', color: '#1d4ed8', borderColor: '#bfdbfe' }
                  }
                  onClick={() => toggleVp(vp)}
                >
                  {selected ? '✓ ' : '+ '}
                  {vp}
                </button>
              );
            })}
            {customVpHistory.map((vp) => {
              const selected = vpNames.includes(vp);
              return (
                <span
                  key={vp}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    borderRadius: 999,
                    padding: '4px 10px',
                    fontSize: 12,
                    cursor: 'pointer',
                    background: selected ? '#2563eb' : '#eff6ff',
                    color: selected ? '#fff' : '#1d4ed8',
                    border: `1px solid ${selected ? '#2563eb' : '#bfdbfe'}`,
                  }}
                  onClick={() => toggleVp(vp)}
                >
                  {selected ? '✓ ' : '+ '}
                  {vp}
                  {onRemoveHistoryItem && (
                    <X
                      size={11}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onRemoveHistoryItem('vicePresidents', vp);
                      }}
                    />
                  )}
                </span>
              );
            })}
          </div>
          <input
            className="input"
            style={{ marginTop: 6 }}
            value={customVpInput}
            onChange={(e) => handleCustomVpTextChange(e.target.value)}
            placeholder="如需补充名单外的其他分管校领导，可在此输入（多人用顿号分隔）"
          />
        </div>

        {/* 5. 党委副书记、院长 & 6. 党委书记 */}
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
            <>
              <input
                className="input"
                value={presidentInput}
                onChange={(e) => {
                  setPresidentInput(e.target.value);
                  update({ presidentNames: parsePersonNameList(e.target.value) });
                }}
                placeholder="可选：指定姓名（留空则按分支默认）"
              />
              <HistoryChipsRow
                label="历史选填"
                items={oaHistory?.presidents || []}
                selectedValues={parsePersonNameList(presidentInput)}
                onToggle={(name) => {
                  setPresidentInput(name);
                  update({ presidentNames: [name] });
                }}
                onRemoveHistory={
                  onRemoveHistoryItem ? (name) => void onRemoveHistoryItem('presidents', name) : undefined
                }
              />
            </>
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
            <>
              <input
                className="input"
                value={secretaryInput}
                onChange={(e) => {
                  setSecretaryInput(e.target.value);
                  update({ secretaryNames: parsePersonNameList(e.target.value) });
                }}
                placeholder="可选：指定姓名（留空则按分支默认）"
              />
              <HistoryChipsRow
                label="历史选填"
                items={oaHistory?.secretaries || []}
                selectedValues={parsePersonNameList(secretaryInput)}
                onToggle={(name) => {
                  setSecretaryInput(name);
                  update({ secretaryNames: [name] });
                }}
                onRemoveHistory={
                  onRemoveHistoryItem ? (name) => void onRemoveHistoryItem('secretaries', name) : undefined
                }
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
};
