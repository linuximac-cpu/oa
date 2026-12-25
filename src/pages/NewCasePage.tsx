import React, { useEffect, useState } from 'react';
import { ArrowLeft, FileText, FileUp, Image as ImageIcon, Save, Sparkles, Trash2, Users, Wand2, X } from 'lucide-react';
import { createDefaultOaFlow, OaApprovalFlowConfig, UserMemoryProfile } from '../../packages/core';
import { HistoryRemoveBucket, OaFlowEditor } from '../components/OaFlowEditor';
import { CaseDetailResponse, PolishDraftResponse } from '../types/bridge';

interface NewCasePageProps {
  memoryProfile: UserMemoryProfile;
  busy: boolean;
  canGoBack?: boolean;
  onGoBack?: () => void;
  editingCase?: CaseDetailResponse | null;
  onCancelEdit?: () => void;
  onOpenPath?: (p: string) => Promise<void>;
  onDeleteAttachment?: (caseId: string, attachmentId: string) => Promise<void>;
  onRemoveHistoryItem?: (bucket: HistoryRemoveBucket, value: string) => Promise<void>;
  onPickFiles: (kind: 'images' | 'attachments') => Promise<string[]>;
  onSavePastedImage: (base64: string, ext?: string) => Promise<string | null>;
  onPolishDraft: (payload: {
    userRequest: string;
    itemsRawText?: string;
    fundingChannelText?: string;
    attachmentPaths?: string[];
  }) => Promise<PolishDraftResponse | null>;
  onSubmitIntake: (payload: {
    userRequest: string;
    itemsRawText: string;
    fundingChannelText: string;
    isOwnDeptFunding: boolean;
    supplierText: string;
    fundingCardId?: string;
    imagePaths: string[];
    attachmentPaths: string[];
    polishedProjectName?: string;
    polishedShortName?: string;
    polishedOaTitle?: string;
    polishedOaBody?: string;
    polishedApplyReason?: string;
    oaFlow?: OaApprovalFlowConfig;
  }) => Promise<boolean>;
  onSaveEditedCase?: (
    caseId: string,
    patch: {
      userRequest?: string;
      projectName?: string;
      shortName?: string;
      oaTitle?: string;
      oaBody?: string;
      applyReason?: string;
      fundingChannelText?: string;
      isOwnDeptFunding?: boolean;
      fundingCardId?: string;
      supplierText?: string;
      oaFlow?: OaApprovalFlowConfig;
      newAttachmentPaths?: string[];
      newImagePaths?: string[];
    }
  ) => Promise<void>;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;

const EXAMPLES = [
  {
    label: '示例 1：实训室设备+布线（<1万 · 含固资）',
    userRequest: '给信息工程学院网络实训室采购2台核心交换机并做机柜理线维护服务，保障下周教学实训。',
    itemsRawText: '核心交换机 2台 单价1600元\n机柜布线维护服务 1项 1200元',
    fundingChannelText: '学校实验实训中心实训条件建设经费',
    isOwnDeptFunding: false,
    supplierText: '福州智联科技有限公司',
  },
  {
    label: '示例 2：办公耗材纯货物（<1万 · 免纸质验收单）',
    userRequest: '购买学院日常办公打印耗材，用于本学期教学资料印制。',
    itemsRawText: 'A4复印纸 10箱 单价160元\n硒鼓 4个 单价280元',
    fundingChannelText: '信息工程学院日常办公经费',
    isOwnDeptFunding: true,
    supplierText: '福州文汇办公用品有限公司',
  },
  {
    label: '示例 3：1.8万元服务器采购（触发1万以上规则学习）',
    userRequest: '为人工智能实训室购置1台GPU教学推理服务器，用于课程实验。',
    itemsRawText: 'GPU教学推理服务器 1台 单价18500元',
    fundingChannelText: '信息工程学院专业群建设专项经费',
    isOwnDeptFunding: true,
    supplierText: '福建星云算力设备有限公司',
  },
];

export const NewCasePage: React.FC<NewCasePageProps> = ({
  memoryProfile,
  busy,
  canGoBack,
  onGoBack,
  editingCase,
  onCancelEdit,
  onOpenPath,
  onDeleteAttachment,
  onRemoveHistoryItem,
  onPickFiles,
  onSavePastedImage,
  onPolishDraft,
  onSubmitIntake,
  onSaveEditedCase,
}) => {
  const [userRequest, setUserRequest] = useState('');
  const [itemsRawText, setItemsRawText] = useState('');
  const [fundingChannelText, setFundingChannelText] = useState('');
  const [isOwnDeptFunding, setIsOwnDeptFunding] = useState(true);
  const [fundingCardId, setFundingCardId] = useState('');
  const [supplierText, setSupplierText] = useState('');
  const [imagePaths, setImagePaths] = useState<string[]>([]);
  const [attachmentPaths, setAttachmentPaths] = useState<string[]>([]);
  const [dragOverBox, setDragOverBox] = useState(false);

  // 致远 OA 多人并列审批流程人员预选（记住到 memoryProfile.defaultOaFlow）
  const [oaFlow, setOaFlow] = useState<OaApprovalFlowConfig>(() =>
    createDefaultOaFlow(memoryProfile.defaultOaFlow)
  );
  const [oaFlowTouched, setOaFlowTouched] = useState(false);
  const [expandOaFlowForOwnDept, setExpandOaFlowForOwnDept] = useState(false);

  // 大模型润色结果（可编辑；编辑已有事项时默认展开显示项目名/OA标题/正文全文）
  const [polishing, setPolishing] = useState(false);
  const [polishedProjectName, setPolishedProjectName] = useState('');
  const [polishedShortName, setPolishedShortName] = useState('');
  const [polishedOaTitle, setPolishedOaTitle] = useState('');
  const [polishedOaBody, setPolishedOaBody] = useState('');
  const [polishedApplyReason, setPolishedApplyReason] = useState('');
  const [showPolishedBox, setShowPolishedBox] = useState(false);

  const isEditing = Boolean(editingCase);

  useEffect(() => {
    if (editingCase) {
      const c = editingCase.caseData;
      setUserRequest(c.rawUserRequest || c.applyReason || c.projectName || '');
      setItemsRawText(
        c.items
          .map((it) => `${it.name} ${it.quantity}${it.unit} 单价${it.unitPrice}元${it.spec && it.spec !== '/' ? ` (${it.spec})` : ''}`)
          .join('\n')
      );
      setFundingChannelText(c.fundingSource || '');
      setIsOwnDeptFunding(c.isOwnDeptFunding);
      setFundingCardId(c.fundingCardId || '');
      setSupplierText(c.supplierName || '');
      setImagePaths([]);
      setAttachmentPaths([]);
      setOaFlow(createDefaultOaFlow(c.oaFlow || memoryProfile.defaultOaFlow));
      setOaFlowTouched(true);
      setPolishedProjectName(c.projectName || '');
      setPolishedShortName(c.shortName || '');
      setPolishedOaTitle(c.oaTitle || '');
      setPolishedOaBody(c.oaBody || '');
      setPolishedApplyReason(c.applyReason || '');
      setShowPolishedBox(true);
    }
  }, [editingCase?.caseData.id]);

  useEffect(() => {
    if (!isEditing && !oaFlowTouched && memoryProfile.defaultOaFlow) {
      setOaFlow(createDefaultOaFlow(memoryProfile.defaultOaFlow));
    }
  }, [memoryProfile.defaultOaFlow, oaFlowTouched, isEditing]);

  const resetCreateForm = () => {
    setUserRequest('');
    setItemsRawText('');
    setFundingChannelText('');
    setFundingCardId('');
    setSupplierText('');
    setImagePaths([]);
    setAttachmentPaths([]);
    setShowPolishedBox(false);
    setPolishedProjectName('');
    setPolishedShortName('');
    setPolishedOaTitle('');
    setPolishedOaBody('');
    setPolishedApplyReason('');
    setOaFlow(createDefaultOaFlow(memoryProfile.defaultOaFlow));
    setOaFlowTouched(false);
    setExpandOaFlowForOwnDept(false);
  };

  const applyExample = (ex: (typeof EXAMPLES)[number]) => {
    setUserRequest(ex.userRequest);
    setItemsRawText(ex.itemsRawText);
    setFundingChannelText(ex.fundingChannelText);
    setIsOwnDeptFunding(ex.isOwnDeptFunding);
    setSupplierText(ex.supplierText);
  };

  const addLocalFiles = (paths: string[]) => {
    const imgs: string[] = [];
    const docs: string[] = [];
    for (const p of paths) {
      if (!p) continue;
      if (IMAGE_EXT_RE.test(p)) imgs.push(p);
      else docs.push(p);
    }
    if (imgs.length > 0) {
      setImagePaths((prev) => Array.from(new Set([...prev, ...imgs])));
    }
    if (docs.length > 0) {
      setAttachmentPaths((prev) => Array.from(new Set([...prev, ...docs])));
    }
  };

  const handleDropFiles = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOverBox(false);
    const files = e.dataTransfer.files;
    const paths: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const p = window.oaApi?.getPathForFile(f) || (f as unknown as { path?: string }).path || '';
      if (p) paths.push(p);
    }
    if (paths.length > 0) {
      addLocalFiles(paths);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        e.preventDefault();
        const file = it.getAsFile();
        if (!file) continue;
        const reader = new FileReader();
        reader.onload = async () => {
          const dataUrl = String(reader.result || '');
          const ext = it.type.split('/')[1] || 'png';
          const savedPath = await onSavePastedImage(dataUrl, ext);
          if (savedPath) {
            setImagePaths((prev) => Array.from(new Set([...prev, savedPath])));
          }
        };
        reader.readAsDataURL(file);
      }
    }
  };

  const handlePolishClick = async () => {
    setPolishing(true);
    try {
      const res = await onPolishDraft({
        userRequest,
        itemsRawText,
        fundingChannelText,
        attachmentPaths,
      });
      if (res) {
        setPolishedProjectName(res.projectName);
        setPolishedShortName(res.shortName);
        setPolishedOaTitle(res.oaTitle);
        setPolishedOaBody(res.oaBody);
        setPolishedApplyReason(res.applyReason);
        setShowPolishedBox(true);
      }
    } finally {
      setPolishing(false);
    }
  };

  return (
    <div style={{ maxWidth: 880 }}>
      <div className="page-header">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {isEditing && onCancelEdit ? (
              <button
                className="btn"
                style={{ padding: '5px 10px' }}
                onClick={() => {
                  resetCreateForm();
                  onCancelEdit();
                }}
              >
                <ArrowLeft size={14} /> 返回「我的事项」
              </button>
            ) : (
              canGoBack &&
              onGoBack && (
                <button className="btn" style={{ padding: '5px 10px' }} onClick={onGoBack}>
                  <ArrowLeft size={14} /> 返回上一层
                </button>
              )
            )}
            <h1 className="page-title">
              {isEditing ? `修改事项信息：${editingCase!.caseData.projectName}` : '发起新事项（极简入口）'}
            </h1>
          </div>
          <p className="page-desc">
            {isEditing
              ? '可直接修改本事项的一句话说明、OA 标题与正文全文、资金渠道、附件以及多人审批领导，保存后立即返回办理看板。'
              : '不需要记住致远 OA、采购、资产、财务的操作步骤。只需告诉机器人“买什么、怎么付”，或直接把工作簿/报价截图拖进来，其余全部自动推演并推进。'}
          </p>
        </div>
      </div>

      {/* ① 一句话说明 + AI 提炼润色 */}
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
          <div className="card-title" style={{ margin: 0 }}>
            <Sparkles size={17} color="#2563eb" /> ① 一句话说明要做什么事
          </div>
          <button
            type="button"
            className="btn"
            style={{ borderColor: '#c4b5fd', color: '#6d28d9', background: '#f5f3ff' }}
            disabled={polishing || busy || (!userRequest.trim() && attachmentPaths.length === 0)}
            onClick={() => void handlePolishClick()}
          >
            <Sparkles size={14} /> {polishing ? '通义千问润色中...' : 'AI 提炼润色标题与请示内容'}
          </button>
        </div>

        <textarea
          className="textarea"
          value={userRequest}
          onChange={(e) => setUserRequest(e.target.value)}
          placeholder="例如：给信息工程学院实训室买 3 台交换机和 1 项布线维修服务，下周教学急用..."
        />

        {showPolishedBox && (
          <div
            style={{
              marginTop: 12,
              padding: 14,
              borderRadius: 10,
              background: '#f5f3ff',
              border: '1px solid #ddd6fe',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 700, color: '#5b21b6' }}>
              ✨ 项目名称与致远 OA 请示正文（可直接修改全文，提交后同步填入致远 OA 与采购系统）
            </div>
            <div className="form-grid">
              <div className="field">
                <label>采购项目名称（同步用于自动归档命名）</label>
                <input
                  className="input"
                  value={polishedProjectName}
                  onChange={(e) => {
                    setPolishedProjectName(e.target.value);
                    setPolishedShortName(e.target.value.slice(0, 14));
                  }}
                />
              </div>
              <div className="field">
                <label>致远 OA 请示标题</label>
                <input
                  className="input"
                  value={polishedOaTitle}
                  onChange={(e) => setPolishedOaTitle(e.target.value)}
                />
              </div>
              <div className="field full">
                <label>致远 OA 请示正文全文 / 申购理由</label>
                <textarea
                  className="textarea"
                  rows={6}
                  style={{ minHeight: 130, lineHeight: 1.65 }}
                  value={polishedOaBody}
                  onChange={(e) => {
                    setPolishedOaBody(e.target.value);
                    setPolishedApplyReason(e.target.value);
                  }}
                />
              </div>
            </div>
          </div>
        )}

        {!isEditing && (
          <div className="chip-row">
            <span style={{ fontSize: 12, color: '#64748b', alignSelf: 'center' }}>新手快捷体验：</span>
            {EXAMPLES.map((ex) => (
              <button key={ex.label} type="button" className="chip" onClick={() => applyExample(ex)}>
                {ex.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ② 采购明细 / 报价单与安全附件核对 */}
      <div
        className={`card drop-zone ${dragOverBox ? 'drag-over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOverBox(true);
        }}
        onDragLeave={() => setDragOverBox(false)}
        onDrop={handleDropFiles}
      >
        <div className="card-title">
          <FileUp size={17} color="#2563eb" /> ② 采购明细 / 报价单（支持拖入工作簿、截图、发票，内置 API Key 防误传安全拦截）
        </div>
        {isEditing && editingCase && editingCase.attachments.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#334155', marginBottom: 6 }}>
              当前事项已归档附件（可点「打开核对」验证内容，或点删除移除错误文件）：
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {editingCase.attachments.map((att) => (
                <div
                  key={att.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: 8,
                    padding: '6px 10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <strong style={{ fontSize: 13 }}>{att.fileName}</strong>
                    <span style={{ fontSize: 11, color: '#64748b', marginLeft: 8 }}>
                      ({(att.size / 1024).toFixed(1)} KB)
                    </span>
                    {att.note && <div style={{ fontSize: 11, color: '#64748b' }}>{att.note}</div>}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {onOpenPath && (
                      <button
                        type="button"
                        className="btn"
                        style={{ padding: '3px 9px', fontSize: 12 }}
                        onClick={() => void onOpenPath(att.localPath)}
                      >
                        <FileText size={13} /> 打开核对
                      </button>
                    )}
                    {onDeleteAttachment && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ padding: '3px 8px', fontSize: 12 }}
                        onClick={() => void onDeleteAttachment(editingCase.caseData.id, att.id)}
                      >
                        <Trash2 size={12} /> 删除
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        <textarea
          className="textarea"
          value={itemsRawText}
          onChange={(e) => setItemsRawText(e.target.value)}
          onPaste={(e) => void handlePaste(e)}
          placeholder="直接粘贴文字明细或微信截图（Cmd+V），或把 Excel 工作簿(.xlsx)、报价单图片、电子发票 PDF 直接拖进此框即可自动识别..."
        />
        {dragOverBox && (
          <div style={{ marginTop: 8, fontSize: 13, fontWeight: 700, color: '#2563eb' }}>
            📥 松开鼠标即可上传：工作簿将自动分项识别全部物品并按事项名改名归档（含敏感密钥文件自动安全拦截）！
          </div>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 10 }}>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const picked = await onPickFiles('images');
              if (picked.length > 0) addLocalFiles(picked);
            }}
          >
            <ImageIcon size={15} /> 添加报价单照片/截图（通义千问 VL 自动识图）
          </button>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const picked = await onPickFiles('attachments');
              if (picked.length > 0) addLocalFiles(picked);
            }}
          >
            <FileUp size={15} /> {isEditing ? '追加/替换采购明细工作簿(.xlsx)或附件' : '附带采购明细工作簿(.xlsx) / 电子发票 / 预算明细 PDF'}
          </button>
        </div>
        <div className="drop-hint">
          安全提示：内置敏感密钥防火墙，若误拖入含 `apiKey` / `sk-...` / 私钥的 CSV 或文档将自动拦截，绝不导入或上传至校内系统。
        </div>
        {(imagePaths.length > 0 || attachmentPaths.length > 0) && (
          <div className="chip-row" style={{ marginTop: 10 }}>
            {imagePaths.map((p) => (
              <span key={p} className="badge badge-purple" style={{ paddingRight: 6 }}>
                🖼 {p.split(/[\\/]/).pop()}
                <X
                  size={13}
                  style={{ cursor: 'pointer', marginLeft: 4 }}
                  onClick={() => setImagePaths((prev) => prev.filter((x) => x !== p))}
                />
              </span>
            ))}
            {attachmentPaths.map((p) => (
              <span key={p} className="badge badge-blue" style={{ paddingRight: 6 }}>
                📎 {p.split(/[\\/]/).pop()}
                <X
                  size={13}
                  style={{ cursor: 'pointer', marginLeft: 4 }}
                  onClick={() => setAttachmentPaths((prev) => prev.filter((x) => x !== p))}
                />
              </span>
            ))}
          </div>
        )}
      </div>

      {/* ③ 资金支付渠道 */}
      <div className="card">
        <div className="card-title">③ 资金支付渠道与供应商（可选）</div>
        <div className="form-grid">
          <div className="field">
            <label>经费支出部门归属</label>
            <select
              className="select"
              value={isOwnDeptFunding ? 'own' : 'other'}
              onChange={(e) => setIsOwnDeptFunding(e.target.value === 'own')}
            >
              <option value="own">本部门经费（1万以下自动跳过致远 OA，直接采购）</option>
              <option value="other">非本部门经费（须先自动走致远 OA 请示审批）</option>
            </select>
          </div>
          <div className="field">
            <label>资金渠道 / 经费名称</label>
            <input
              className="input"
              value={fundingChannelText}
              onChange={(e) => setFundingChannelText(e.target.value)}
              placeholder="例如：信息工程学院日常办公经费 / 实训条件建设经费"
            />
            {(() => {
              const histFunds = Array.from(
                new Set([
                  ...(memoryProfile.fundingSourcesHistory || []),
                  ...memoryProfile.fundingCards.map((c) => c.fundName),
                ])
              ).filter(Boolean);
              if (histFunds.length === 0) return null;
              return (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4, alignItems: 'center' }}>
                  <span style={{ fontSize: 11, color: '#64748b' }}>历史快捷选填：</span>
                  {histFunds.slice(0, 8).map((f) => {
                    const sel = fundingChannelText.trim() === f;
                    return (
                      <span
                        key={f}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          borderRadius: 999,
                          padding: '2px 8px',
                          fontSize: 12,
                          cursor: 'pointer',
                          background: sel ? '#2563eb' : '#eff6ff',
                          color: sel ? '#fff' : '#1d4ed8',
                          border: `1px solid ${sel ? '#2563eb' : '#bfdbfe'}`,
                        }}
                        onClick={() => setFundingChannelText(f)}
                      >
                        {sel ? '✓ ' : ''}
                        {f}
                        {onRemoveHistoryItem && (
                          <X
                            size={11}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onRemoveHistoryItem('fundingSources', f);
                            }}
                          />
                        )}
                      </span>
                    );
                  })}
                </div>
              );
            })()}
          </div>
          {memoryProfile.fundingCards.length > 0 && (
            <div className="field">
              <label>快捷选用已记住的常用经费卡</label>
              <select
                className="select"
                value={fundingCardId}
                onChange={(e) => {
                  const id = e.target.value;
                  setFundingCardId(id);
                  const card = memoryProfile.fundingCards.find((c) => c.id === id);
                  if (card) {
                    setFundingChannelText(card.fundName);
                    setIsOwnDeptFunding(card.isOwnDept);
                  }
                }}
              >
                <option value="">-- 不选用 / 手动输入 --</option>
                {memoryProfile.fundingCards.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.fundName} ({c.accountNo}) - {c.department}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="field">
            <label>拟选供应商名称（选填，发票导入后也会自动补全）</label>
            <input
              className="input"
              value={supplierText}
              onChange={(e) => setSupplierText(e.target.value)}
              placeholder="例如：福州某某科技有限公司"
            />
            {(() => {
              const histSups = Array.from(
                new Set([
                  ...(memoryProfile.supplierNamesHistory || []),
                  ...memoryProfile.suppliers.map((s) => s.name),
                ])
              ).filter(Boolean);
              if (histSups.length === 0) return null;
              return (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4, alignItems: 'center' }}>
                  <span style={{ fontSize: 11, color: '#64748b' }}>历史快捷选填：</span>
                  {histSups.slice(0, 8).map((s) => {
                    const sel = supplierText.trim() === s;
                    return (
                      <span
                        key={s}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          borderRadius: 999,
                          padding: '2px 8px',
                          fontSize: 12,
                          cursor: 'pointer',
                          background: sel ? '#2563eb' : '#eff6ff',
                          color: sel ? '#fff' : '#1d4ed8',
                          border: `1px solid ${sel ? '#2563eb' : '#bfdbfe'}`,
                        }}
                        onClick={() => setSupplierText(s)}
                      >
                        {sel ? '✓ ' : ''}
                        {s}
                        {onRemoveHistoryItem && (
                          <X
                            size={11}
                            onClick={(e) => {
                              e.stopPropagation();
                              void onRemoveHistoryItem('supplierNames', s);
                            }}
                          />
                        )}
                      </span>
                    );
                  })}
                </div>
              );
            })()}
          </div>
        </div>
      </div>

      {/* ④ 致远 OA 审批流程人员预选 */}
      {!isOwnDeptFunding || expandOaFlowForOwnDept ? (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <div className="card-title" style={{ margin: 0 }}>
              <Users size={17} color="#2563eb" /> ④ 致远 OA 审批流程人员预选（正副职单人、会签与分管校领导支持并列多人）
            </div>
            {isOwnDeptFunding && (
              <button
                type="button"
                className="btn"
                style={{ padding: '4px 10px', fontSize: 12 }}
                onClick={() => setExpandOaFlowForOwnDept(false)}
              >
                收起
              </button>
            )}
          </div>
          <OaFlowEditor
            value={oaFlow}
            oaHistory={memoryProfile.oaHistory}
            onRemoveHistoryItem={onRemoveHistoryItem}
            onChange={(next) => {
              setOaFlow(next);
              setOaFlowTouched(true);
            }}
          />
        </div>
      ) : (
        <div
          style={{
            marginBottom: 16,
            padding: '10px 14px',
            borderRadius: 10,
            background: '#f8fafc',
            border: '1px dashed #cbd5e1',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            fontSize: 13,
            color: '#475569',
          }}
        >
          <span>当前选择了「本部门经费」（1万以下默认免 OA）。若本项目满 1 万元或需先走致远 OA，可提前预选审批人员：</span>
          <button
            type="button"
            className="btn"
            style={{ padding: '5px 12px', fontSize: 12 }}
            onClick={() => setExpandOaFlowForOwnDept(true)}
          >
            <Users size={14} /> 预先配置致远 OA 审批人员
          </button>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
        {isEditing && onCancelEdit && (
          <button
            type="button"
            className="btn btn-lg"
            disabled={busy}
            onClick={() => {
              resetCreateForm();
              onCancelEdit();
            }}
          >
            取消返回
          </button>
        )}
        {isEditing && editingCase && onSaveEditedCase ? (
          <button
            className="btn btn-primary btn-lg"
            disabled={busy}
            onClick={async () => {
              await onSaveEditedCase(editingCase.caseData.id, {
                userRequest,
                projectName: polishedProjectName || editingCase.caseData.projectName,
                shortName: polishedShortName || editingCase.caseData.shortName,
                oaTitle: polishedOaTitle,
                oaBody: polishedOaBody,
                applyReason: polishedApplyReason || userRequest,
                fundingChannelText,
                isOwnDeptFunding,
                fundingCardId: fundingCardId || undefined,
                supplierText,
                oaFlow,
                newAttachmentPaths: attachmentPaths,
                newImagePaths: imagePaths,
              });
              resetCreateForm();
            }}
          >
            <Save size={18} /> {busy ? '正在保存修改...' : '保存修改并返回办理看板'}
          </button>
        ) : (
          <button
            className="btn btn-primary btn-lg"
            disabled={
              busy ||
              (!userRequest.trim() &&
                !itemsRawText.trim() &&
                imagePaths.length === 0 &&
                attachmentPaths.length === 0)
            }
            onClick={async () => {
              const ok = await onSubmitIntake({
                userRequest,
                itemsRawText,
                fundingChannelText,
                isOwnDeptFunding,
                supplierText,
                fundingCardId: fundingCardId || undefined,
                imagePaths,
                attachmentPaths,
                polishedProjectName: showPolishedBox ? polishedProjectName : undefined,
                polishedShortName: showPolishedBox ? polishedShortName : undefined,
                polishedOaTitle: showPolishedBox ? polishedOaTitle : undefined,
                polishedOaBody: showPolishedBox ? polishedOaBody : undefined,
                polishedApplyReason: showPolishedBox ? polishedApplyReason : undefined,
                oaFlow: !isOwnDeptFunding || oaFlowTouched || expandOaFlowForOwnDept ? oaFlow : undefined,
              });
              if (ok) resetCreateForm();
            }}
          >
            <Wand2 size={18} /> {busy ? '正在解析工作簿并生成代办路线...' : '智能解析并生成代办路线'}
          </button>
        )}
      </div>
    </div>
  );
};
