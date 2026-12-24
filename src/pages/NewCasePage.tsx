import React, { useState } from 'react';
import { FileUp, Image as ImageIcon, Sparkles, Wand2 } from 'lucide-react';
import { UserMemoryProfile } from '../../packages/core';

interface NewCasePageProps {
  memoryProfile: UserMemoryProfile;
  busy: boolean;
  onPickFiles: (kind: 'images' | 'attachments') => Promise<string[]>;
  onSubmitIntake: (payload: {
    userRequest: string;
    itemsRawText: string;
    fundingChannelText: string;
    isOwnDeptFunding: boolean;
    supplierText: string;
    fundingCardId?: string;
    imagePaths: string[];
    attachmentPaths: string[];
  }) => Promise<void>;
}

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
  onPickFiles,
  onSubmitIntake,
}) => {
  const [userRequest, setUserRequest] = useState('');
  const [itemsRawText, setItemsRawText] = useState('');
  const [fundingChannelText, setFundingChannelText] = useState('');
  const [isOwnDeptFunding, setIsOwnDeptFunding] = useState(true);
  const [fundingCardId, setFundingCardId] = useState('');
  const [supplierText, setSupplierText] = useState('');
  const [imagePaths, setImagePaths] = useState<string[]>([]);
  const [attachmentPaths, setAttachmentPaths] = useState<string[]>([]);

  const applyExample = (ex: (typeof EXAMPLES)[number]) => {
    setUserRequest(ex.userRequest);
    setItemsRawText(ex.itemsRawText);
    setFundingChannelText(ex.fundingChannelText);
    setIsOwnDeptFunding(ex.isOwnDeptFunding);
    setSupplierText(ex.supplierText);
  };

  return (
    <div style={{ maxWidth: 880 }}>
      <div className="page-header">
        <div>
          <h1 className="page-title">发起新事项（极简入口）</h1>
          <p className="page-desc">
            不需要记住致远 OA、采购、资产、财务的操作步骤。只需告诉机器人“买什么、怎么付”，其余全部自动推演并推进。
          </p>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <Sparkles size={17} color="#2563eb" /> ① 一句话说明要做什么事
        </div>
        <textarea
          className="textarea"
          value={userRequest}
          onChange={(e) => setUserRequest(e.target.value)}
          placeholder="例如：给信息工程学院实训室买 3 台交换机和 1 项布线维修服务，下周教学急用..."
        />
        <div className="chip-row">
          <span style={{ fontSize: 12, color: '#64748b', alignSelf: 'center' }}>新手快捷体验：</span>
          {EXAMPLES.map((ex) => (
            <button key={ex.label} type="button" className="chip" onClick={() => applyExample(ex)}>
              {ex.label}
            </button>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <FileUp size={17} color="#2563eb" /> ② 采购明细 / 报价单（文字、图片、发票随便给）
        </div>
        <textarea
          className="textarea"
          value={itemsRawText}
          onChange={(e) => setItemsRawText(e.target.value)}
          placeholder="直接粘贴微信聊天记录、供应商报价文字，每行一条即可（如：核心交换机 2台 单价1600元），也可点击下方直接上传报价单图片/PDF..."
        />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 10 }}>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const picked = await onPickFiles('images');
              if (picked.length > 0) setImagePaths((prev) => [...prev, ...picked]);
            }}
          >
            <ImageIcon size={15} /> 添加报价单照片/截图（通义千问 VL 自动识图）
          </button>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const picked = await onPickFiles('attachments');
              if (picked.length > 0) setAttachmentPaths((prev) => [...prev, ...picked]);
            }}
          >
            <FileUp size={15} /> 附带电子发票 / 预算明细 / 上级纪要 PDF
          </button>
        </div>
        {(imagePaths.length > 0 || attachmentPaths.length > 0) && (
          <div className="chip-row" style={{ marginTop: 10 }}>
            {imagePaths.map((p, i) => (
              <span key={p + i} className="badge badge-purple">
                🖼 {p.split(/[\\/]/).pop()}
              </span>
            ))}
            {attachmentPaths.map((p, i) => (
              <span key={p + i} className="badge badge-blue">
                📎 {p.split(/[\\/]/).pop()}
              </span>
            ))}
          </div>
        )}
      </div>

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
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
        <button
          className="btn btn-primary btn-lg"
          disabled={busy || (!userRequest.trim() && !itemsRawText.trim() && imagePaths.length === 0)}
          onClick={() =>
            void onSubmitIntake({
              userRequest,
              itemsRawText,
              fundingChannelText,
              isOwnDeptFunding,
              supplierText,
              fundingCardId: fundingCardId || undefined,
              imagePaths,
              attachmentPaths,
            })
          }
        >
          <Wand2 size={18} /> {busy ? '通义千问正在智能拆解路线...' : '智能解析并生成代办路线'}
        </button>
      </div>
    </div>
  );
};
