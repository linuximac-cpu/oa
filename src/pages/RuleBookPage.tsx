import React, { useState } from 'react';
import { ArrowLeft, BookOpen, Download, PlusCircle, Sparkles, Trash2, Upload } from 'lucide-react';
import { LearnedBusinessRule, LearnedFieldMapping } from '../../packages/core';

interface RuleBookPageProps {
  learnedRules: LearnedBusinessRule[];
  learnedMappings: LearnedFieldMapping[];
  busy: boolean;
  canGoBack?: boolean;
  onGoBack?: () => void;
  onAddNaturalRule: (text: string) => Promise<void>;
  onToggleRule: (ruleId: string, enabled: boolean) => Promise<void>;
  onDeleteRule: (ruleId: string) => Promise<void>;
  onExportRuleBook: () => Promise<void>;
  onImportRuleBook: () => Promise<void>;
}

const BUILTIN_RULES = [
  '经费归属规则：非本部门经费须先走致远 OA《校内请示报告文件传阅单》；本部门经费默认跳过 OA（可被 ≥1 万元扩展规则覆盖）。',
  '资产单价分流（普诺迪）：一般设备≥1000元、家具≥500元、图书不限金额、软件≥1000元入固定资产；200~1000元（家具<500）入低值耐用品；<200元入易耗品；纯服务跳过资产入库。',
  '快速验收与报销路由：5 万元以下全货物无固资可用入库单 PDF 视同验收单；含服务或含固定资产须签章《快速验收单》；含固资进「资产报销」且须实物照，不含固资进「日常报销」无需实物照。',
  '格式与防错护栏：61 个采购标准单位白名单、空值补 /、保修期=开票日+1年、报销单据数=计入PDF总页数之和、附件文件名≤50汉字、数电票动态等待*价税合计绝不写校验码。',
];

export const RuleBookPage: React.FC<RuleBookPageProps> = ({
  learnedRules,
  learnedMappings,
  busy,
  canGoBack,
  onGoBack,
  onAddNaturalRule,
  onToggleRule,
  onDeleteRule,
  onExportRuleBook,
  onImportRuleBook,
}) => {
  const [naturalText, setNaturalText] = useState('');

  return (
    <div style={{ maxWidth: 960 }}>
      <div className="page-header">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {canGoBack && onGoBack && (
              <button className="btn" style={{ padding: '5px 10px' }} onClick={onGoBack}>
                <ArrowLeft size={14} /> 返回上一层
              </button>
            )}
            <h1 className="page-title">校内业务规则库（可自学习 & 团队共享）</h1>
          </div>
          <p className="page-desc">
            遇到 1 万元以上或其他新业务场景时，系统询问并经您确认后会自动记入这里；也可直接用大白话教机器人新规则，或导出分享给新人。
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={() => void onImportRuleBook()}>
            <Upload size={15} /> 导入同事规则包
          </button>
          <button className="btn" onClick={() => void onExportRuleBook()}>
            <Download size={15} /> 导出规则包分享
          </button>
        </div>
      </div>

      {/* 一句话教机器人新规则 */}
      <div className="card">
        <div className="card-title">
          <Sparkles size={17} color="#7c3aed" /> 一句话补充校内新业务规则（通义千问自动编译为结构化规则）
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <input
            className="input"
            value={naturalText}
            onChange={(e) => setNaturalText(e.target.value)}
            placeholder="例如：1万到5万元的项目必须附《采购文件审批表》和三家比价单，且采购提交前让我确认"
          />
          <button
            className="btn btn-primary"
            style={{ whiteSpace: 'nowrap' }}
            disabled={busy || !naturalText.trim()}
            onClick={async () => {
              await onAddNaturalRule(naturalText);
              setNaturalText('');
            }}
          >
            <PlusCircle size={15} /> 记录为长期规则
          </button>
        </div>
      </div>

      {/* 动态已沉淀规则 */}
      <div className="card">
        <div className="card-title">
          <BookOpen size={17} color="#2563eb" /> 已自动沉淀 / 补充的扩展业务规则（{learnedRules.length} 条）
        </div>
        {learnedRules.length === 0 ? (
          <div style={{ fontSize: 13, color: '#64748b' }}>
            暂未沉淀扩展规则。当您发起 1 万元以上事项时，系统会自动弹出《新规则确认卡》，确认一次即可自动记录在此。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {learnedRules.map((rule) => (
              <div
                key={rule.id}
                style={{
                  border: '1px solid #e2e8f0',
                  borderRadius: 10,
                  padding: 14,
                  background: rule.enabled ? '#fff' : '#f8fafc',
                  opacity: rule.enabled ? 1 : 0.65,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <strong>{rule.name}</strong>
                    <span className="badge badge-purple">{rule.source === 'imported' ? '导入共享' : '已沉淀'}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        onChange={(e) => void onToggleRule(rule.id, e.target.checked)}
                      />
                      启用
                    </label>
                    <button
                      className="btn btn-danger"
                      style={{ padding: '4px 8px' }}
                      onClick={() => void onDeleteRule(rule.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
                <div style={{ fontSize: 13, color: '#334155', marginTop: 6 }}>{rule.naturalLanguageRule}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 内置基础校内规则 */}
      <div className="card">
        <div className="card-title">内置校内基础业务规则（100% 复用既有验证规则）</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13, color: '#334155' }}>
          {BUILTIN_RULES.map((r, i) => (
            <div key={i} style={{ padding: '8px 12px', background: '#f8fafc', borderRadius: 8 }}>
              {i + 1}. {r}
            </div>
          ))}
        </div>
      </div>

      {/* AI 站点表单经验库 */}
      <div className="card">
        <div className="card-title">AI 自学习网页字段经验库（{learnedMappings.length} 条，下次自动秒填）</div>
        {learnedMappings.length === 0 ? (
          <div style={{ fontSize: 13, color: '#64748b' }}>
            机器人运行过程中遇到新页面或新字段，经 AI 高置信度识别成功后会自动沉淀至此。
          </div>
        ) : (
          <table className="kv-table">
            <thead>
              <tr>
                <th>系统</th>
                <th>页面字段标签</th>
                <th>数据来源</th>
                <th>命中次数</th>
              </tr>
            </thead>
            <tbody>
              {learnedMappings.map((m) => (
                <tr key={m.id}>
                  <td>{m.system}</td>
                  <td>{m.labelText}</td>
                  <td>{m.valueSource === 'fixed' ? `固定值：${m.fixedValue}` : m.valueSource}</td>
                  <td>{m.hitCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
