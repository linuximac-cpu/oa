import React, { useEffect, useState } from 'react';
import { ArrowLeft, CheckCircle2, FolderOpen, KeyRound, Save, Shield, Sparkles, Wifi } from 'lucide-react';
import {
  AppSettings,
  AutonomyLevel,
  createDefaultOaFlow,
  LLM_PROVIDER_PRESETS,
  LlmProviderId,
  STAGE_LABELS,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../packages/core';
import { HistoryRemoveBucket, OaFlowEditor } from '../components/OaFlowEditor';

interface SettingsPageProps {
  settings: AppSettings;
  memoryProfile: UserMemoryProfile;
  busy: boolean;
  canGoBack?: boolean;
  onGoBack?: () => void;
  onRemoveHistoryItem?: (bucket: HistoryRemoveBucket, value: string) => Promise<void>;
  onSaveSettings: (payload: {
    settingsPatch: Partial<AppSettings>;
    ssoPassword?: string;
    llmApiKey?: string;
  }) => Promise<void>;
  onSaveMemory: (patch: Partial<UserMemoryProfile>) => Promise<void>;
  onTestLlm: () => Promise<{ ok: boolean; message: string }>;
  onTestPortalLogin: () => Promise<{
    ok: boolean;
    message: string;
    icons: { text: string; matchedSystem?: string }[];
  }>;
  onPickDirectory: () => Promise<string | null>;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  settings,
  memoryProfile,
  busy,
  canGoBack,
  onGoBack,
  onRemoveHistoryItem,
  onSaveSettings,
  onSaveMemory,
  onTestLlm,
  onTestPortalLogin,
  onPickDirectory,
}) => {
  const [form, setForm] = useState<AppSettings>(settings);
  const [mem, setMem] = useState<UserMemoryProfile>(memoryProfile);
  const [ssoPassword, setSsoPassword] = useState('');
  const [llmApiKey, setLlmApiKey] = useState('');
  const [llmStatus, setLlmStatus] = useState('');
  const [portalStatus, setPortalStatus] = useState('');
  const [discoveredIcons, setDiscoveredIcons] = useState<{ text: string; matchedSystem?: string }[]>([]);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  useEffect(() => {
    setMem(memoryProfile);
  }, [memoryProfile]);

  const handleProviderChange = (provider: LlmProviderId) => {
    const preset = LLM_PROVIDER_PRESETS[provider];
    setForm((prev) => ({
      ...prev,
      llm: {
        ...prev.llm,
        provider,
        baseUrl: preset.baseUrl,
        textModel: preset.textModel,
        visionModel: preset.visionModel,
      },
    }));
  };

  return (
    <div style={{ maxWidth: 920 }}>
      <div className="page-header">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {canGoBack && onGoBack && (
              <button className="btn" style={{ padding: '5px 10px' }} onClick={onGoBack}>
                <ArrowLeft size={14} /> 返回上一层
              </button>
            )}
            <h1 className="page-title">一次配置（新人仅需填一次）</h1>
          </div>
          <p className="page-desc">
            账号密码与 API Key 仅通过本机操作系统钥匙串（Keychain / DPAPI）加密保存，绝不明文存储或外传。
          </p>
        </div>
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={async () => {
            await onSaveSettings({
              settingsPatch: form,
              ssoPassword: ssoPassword ? ssoPassword : '__UNCHANGED__',
              llmApiKey: llmApiKey ? llmApiKey : '__UNCHANGED__',
            });
            await onSaveMemory(mem);
            setSsoPassword('');
            setLlmApiKey('');
          }}
        >
          <Save size={15} /> 保存全部配置
        </button>
      </div>

      {/* 1. WebVPN & 校内统一身份认证 */}
      <div className="card">
        <div className="card-title">
          <KeyRound size={17} color="#2563eb" /> 1. 校内 WebVPN 与统一身份认证（默认入口：https://sso.fvti.cn/login）
        </div>
        <div className="form-grid">
          <div className="field full">
            <label>统一登录入口 URL</label>
            <input
              className="input"
              value={form.ssoLoginUrl}
              onChange={(e) => setForm({ ...form, ssoLoginUrl: e.target.value })}
            />
          </div>
          <div className="field">
            <label>统一认证账号（工号）</label>
            <input
              className="input"
              value={form.ssoUsername}
              onChange={(e) => setForm({ ...form, ssoUsername: e.target.value })}
              placeholder="请输入校内工号"
            />
          </div>
          <div className="field">
            <label>
              统一认证密码{' '}
              {settings.hasSsoPassword && <span className="badge badge-green">已加密保存在系统钥匙串</span>}
            </label>
            <input
              className="input"
              type="password"
              value={ssoPassword}
              onChange={(e) => setSsoPassword(e.target.value)}
              placeholder={settings.hasSsoPassword ? '留空表示保持已保存密码不变' : '请输入登录密码'}
            />
          </div>
          <div className="field">
            <label>防离线心跳保活间隔（分钟）</label>
            <input
              className="input"
              type="number"
              min={2}
              max={60}
              value={form.keepAliveMinutes}
              onChange={(e) => setForm({ ...form, keepAliveMinutes: Number(e.target.value) || 8 })}
            />
          </div>
          <div className="field">
            <label>后台不间断自动巡检间隔（分钟，默认 1 分钟）</label>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <input
                className="input"
                type="number"
                min={1}
                max={60}
                value={form.pollApprovalMinutes}
                onChange={(e) => setForm({ ...form, pollApprovalMinutes: Math.max(1, Number(e.target.value) || 1) })}
              />
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap', fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={form.autoPollEnabled !== false}
                  onChange={(e) => setForm({ ...form, autoPollEnabled: e.target.checked })}
                />
                启用自动巡检
              </label>
            </div>
          </div>
          <div className="field">
            <label>浏览器运行模式</label>
            <select
              className="select"
              value={form.headlessMode ? 'headless' : 'visible'}
              onChange={(e) => setForm({ ...form, headlessMode: e.target.value === 'headless' })}
            >
              <option value="visible">可视窗口模式（推荐：可直观看到机器人操作并随时人工接管）</option>
              <option value="headless">后台静默无头模式（不弹浏览器窗口）</option>
            </select>
          </div>
        </div>
        <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setPortalStatus('正在自动登录并扫描信息门户图标...');
              const res = await onTestPortalLogin();
              setPortalStatus(res.message);
              setDiscoveredIcons(res.icons || []);
            }}
          >
            <Wifi size={15} /> 测试登录并扫描信息门户图标
          </button>
          {portalStatus && <span style={{ fontSize: 13, color: '#334155' }}>{portalStatus}</span>}
        </div>
        {discoveredIcons.length > 0 && (
          <div className="chip-row" style={{ marginTop: 10 }}>
            {discoveredIcons.slice(0, 16).map((ic, i) => (
              <span key={i} className={`badge ${ic.matchedSystem ? 'badge-green' : 'badge-gray'}`}>
                {ic.text} {ic.matchedSystem ? `→ ${ic.matchedSystem}` : ''}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 2. 国产云端大模型（默认阿里云通义千问） */}
      <div className="card">
        <div className="card-title">
          <Sparkles size={17} color="#7c3aed" /> 2. 智能理解大模型（默认推荐：阿里云通义千问）
        </div>
        <div className="form-grid">
          <div className="field">
            <label>模型服务商预设</label>
            <select
              className="select"
              value={form.llm.provider}
              onChange={(e) => handleProviderChange(e.target.value as LlmProviderId)}
            >
              {(Object.keys(LLM_PROVIDER_PRESETS) as LlmProviderId[]).map((pid) => (
                <option key={pid} value={pid}>
                  {LLM_PROVIDER_PRESETS[pid].label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>
              API Key{' '}
              {settings.llm.hasApiKey && <span className="badge badge-green">已安全保存</span>}
            </label>
            <input
              className="input"
              type="password"
              value={llmApiKey}
              onChange={(e) => setLlmApiKey(e.target.value)}
              placeholder={settings.llm.hasApiKey ? '留空表示保持不变' : '粘贴阿里云百炼 DashScope API Key (sk-...)'}
            />
          </div>
          <div className="field full">
            <label>API Base URL（OpenAI 兼容端点）</label>
            <input
              className="input"
              value={form.llm.baseUrl}
              onChange={(e) => setForm({ ...form, llm: { ...form.llm, baseUrl: e.target.value } })}
            />
          </div>
          <div className="field full">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
              <input
                type="checkbox"
                checked={form.visualRescueEnabled !== false}
                onChange={(e) => setForm({ ...form, visualRescueEnabled: e.target.checked })}
              />
              <span>
                <strong>开启通义千问视觉读屏自愈（推荐默认开启）</strong>：脚本卡壳或遇未知弹窗时自动用 <code>{form.llm.visionModel || 'qwen-vl-max'}</code> 看图纠偏，并将正确做法覆写沉淀到「站点经验库」（下次 0 Token 秒过）
              </span>
            </label>
          </div>
          <div className="field">
            <label>文本理解模型（需求解析 / DOM 页面理解）</label>
            <input
              className="input"
              value={form.llm.textModel}
              onChange={(e) => setForm({ ...form, llm: { ...form.llm, textModel: e.target.value } })}
            />
          </div>
          <div className="field">
            <label>多模态视觉模型（报价单照片 / 扫描件发票识图）</label>
            <input
              className="input"
              value={form.llm.visionModel}
              onChange={(e) => setForm({ ...form, llm: { ...form.llm, visionModel: e.target.value } })}
            />
          </div>
        </div>
        <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 12 }}>
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setLlmStatus('正在测试连通性...');
              const res = await onTestLlm();
              setLlmStatus(res.message);
            }}
          >
            <CheckCircle2 size={15} /> 测试通义千问连接
          </button>
          {llmStatus && <span style={{ fontSize: 13, color: '#334155' }}>{llmStatus}</span>}
        </div>
      </div>

      {/* 3. 分级静默提交策略 */}
      <div className="card">
        <div className="card-title">
          <Shield size={17} color="#16a34a" /> 3. 分级静默提交策略（低风险静默，高风险确认）
        </div>
        <div className="form-grid">
          {(['oa', 'procurement', 'asset', 'acceptance', 'finance'] as WorkflowStageId[]).map((st) => (
            <div className="field" key={st}>
              <label>{STAGE_LABELS[st]}</label>
              <select
                className="select"
                value={form.stageSubmitPolicy[st]}
                onChange={(e) =>
                  setForm({
                    ...form,
                    stageSubmitPolicy: {
                      ...form.stageSubmitPolicy,
                      [st]: e.target.value as AutonomyLevel,
                    },
                  })
                }
              >
                <option value="L1_silent">L1 静默自动提交（无报错直接提交）</option>
                <option value="L2_conditional">L2 条件静默（1万以下且全项高置信度自动提交）</option>
                <option value="L3_confirm">L3 提交前弹窗核对（经办人点确认再提交）</option>
              </select>
            </div>
          ))}
        </div>
      </div>

      {/* 4. 个人常用档案记忆库 & 归档路径 */}
      <div className="card">
        <div className="card-title">
          <FolderOpen size={17} color="#2563eb" /> 4. 本地归档目录与个人常用记忆（运行中也会自动采集补全）
        </div>
        <div className="form-grid">
          <div className="field full">
            <label>本地事项归档根目录</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                value={form.archiveRootDir}
                onChange={(e) => setForm({ ...form, archiveRootDir: e.target.value })}
              />
              <button
                className="btn"
                onClick={async () => {
                  const dir = await onPickDirectory();
                  if (dir) setForm({ ...form, archiveRootDir: dir });
                }}
              >
                选择目录
              </button>
            </div>
          </div>
          <div className="field">
            <label>经办人姓名</label>
            <input
              className="input"
              value={mem.applicantName}
              onChange={(e) => setMem({ ...mem, applicantName: e.target.value })}
            />
          </div>
          <div className="field">
            <label>所属部门</label>
            <input
              className="input"
              value={mem.applicantDept}
              onChange={(e) => setMem({ ...mem, applicantDept: e.target.value })}
            />
          </div>
          <div className="field">
            <label>常用审批/审核人（如部门副职，逗号分隔）</label>
            <input
              className="input"
              value={mem.reviewers.join('、')}
              onChange={(e) =>
                setMem({
                  ...mem,
                  reviewers: e.target.value
                    .split(/[、,，\s]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
            />
          </div>
          <div className="field">
            <label>资产常用存放地（选填）</label>
            <input
              className="input"
              value={mem.assetPrefs.storageLocation}
              onChange={(e) =>
                setMem({
                  ...mem,
                  assetPrefs: { ...mem.assetPrefs, storageLocation: e.target.value },
                })
              }
              placeholder="例如：信息楼 305 实训室"
            />
          </div>
          <div className="field full" style={{ marginTop: 6 }}>
            <OaFlowEditor
              value={createDefaultOaFlow(mem.defaultOaFlow)}
              oaHistory={mem.oaHistory}
              onRemoveHistoryItem={onRemoveHistoryItem}
              onChange={(next) => setMem({ ...mem, defaultOaFlow: next })}
              compact
            />
          </div>
        </div>
      </div>
    </div>
  );
};
