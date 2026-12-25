import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_UNITS,
  CaseData,
  formatRulesForLlmPrompt,
  GoodsSubType,
  InvoiceRecord,
  ItemKind,
  LearnedBusinessRule,
  LlmProviderConfig,
  MissingFieldQuestion,
  normalizeOaFlow,
  OaApprovalFlowConfig,
  ProcurementItem,
  SharedFieldKey,
  UserMemoryProfile,
  WorkflowStageId,
} from '../../packages/core';

export interface ScrapedFormField {
  fieldId: string;
  label: string;
  name: string;
  tagName: string;
  inputType: string;
  currentValue: string;
  required: boolean;
  requiredReasons: string[];
  options?: string[];
  placeholder?: string;
  frameUrl: string;
  selector: string;
}

export interface PageFormSnapshot {
  url: string;
  title: string;
  pageSignature: string;
  visibleTextSnippet: string;
  errorBannerText?: string;
  fields: ScrapedFormField[];
  buttons: { text: string; selector: string }[];
  fileInputs: { label: string; selector: string; accept?: string }[];
}

export interface AiFieldAction {
  fieldId: string;
  label: string;
  action: 'fill' | 'select' | 'skip';
  value: string;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  learnableMapping?: {
    valueSource: SharedFieldKey | 'fixed' | 'memory';
    fixedValue?: string;
    memoryKey?: string;
  };
}

export interface PageFillPlan {
  usedLlm: boolean;
  actions: AiFieldAction[];
  questionsForUser: MissingFieldQuestion[];
  pageErrorDiagnosis?: string;
  detectedNewRuleHint?: string;
}

export interface VisualMarkElement {
  markId: number;
  tag: string;
  type?: string;
  role?: string;
  text: string;
  placeholder?: string;
  title?: string;
  ariaLabel?: string;
  idHint?: string;
  nameAttr?: string;
  classHint?: string;
  value?: string;
  checked?: boolean;
  frameUrlHint: string;
  normX: number;
  normY: number;
}

export interface VisualActionCommand {
  action: 'click' | 'fill' | 'select' | 'check' | 'press_key' | 'wait';
  markId?: number;
  value?: string;
  key?: string;
  purpose: string;
  valueTemplate?: string;
}

export interface VisualActionDecision {
  usedLlm: boolean;
  status: 'act' | 'done' | 'need_human';
  observation: string;
  reasoning: string;
  actions?: VisualActionCommand[];
  verifyHint?: {
    expectTextGone?: string[];
    expectTextPresent?: string[];
    expectPageClosed?: boolean;
  };
  humanHint?: string;
}

export interface IntakeParseInput {
  userRequest: string;
  itemsRawText?: string;
  fundingChannelText?: string;
  isOwnDeptFunding?: boolean;
  supplierText?: string;
  imagePaths?: string[];
  /** 从上传的 .xlsx/.csv 工作簿中精确解析出的明细行（权威数据，不可丢项或合并） */
  preParsedItems?: ProcurementItem[];
  preParsedSummary?: string;
  oaFlow?: OaApprovalFlowConfig;
  memoryProfile: UserMemoryProfile;
  learnedRules: LearnedBusinessRule[];
}

export interface PolishRequestResult {
  usedLlm: boolean;
  projectName: string;
  shortName: string;
  oaTitle: string;
  oaBody: string;
  applyReason: string;
}

export interface IntakeParseResult {
  usedLlm: boolean;
  projectName: string;
  shortName: string;
  isOwnDeptFunding: boolean;
  fundingSource: string;
  applyReason: string;
  projectUsage: string;
  oaTitle: string;
  oaBody: string;
  supplierName: string;
  supplierContact: string;
  supplierPhone: string;
  items: ProcurementItem[];
  missingQuestions: MissingFieldQuestion[];
  aiSummary: string;
  aiRuleAdvice?: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      >;
}

export interface LlmTransport {
  chat(params: {
    baseUrl: string;
    apiKey: string;
    model: string;
    temperature: number;
    messages: ChatMessage[];
    timeoutMs?: number;
  }): Promise<string>;
}

const defaultHttpTransport: LlmTransport = {
  async chat({ baseUrl, apiKey, model, temperature, messages, timeoutMs = 45000 }) {
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature,
          messages,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`大模型接口返回 HTTP ${resp.status}: ${errText.slice(0, 300)}`);
      }
      const data = (await resp.json()) as {
        choices?: { message?: { content?: string | Array<{ text?: string }> } }[];
      };
      const rawContent = data.choices?.[0]?.message?.content;
      if (typeof rawContent === 'string') return rawContent;
      if (Array.isArray(rawContent)) {
        return rawContent.map((p) => p.text || '').join('\n');
      }
      throw new Error('大模型响应中未包含有效内容');
    } finally {
      clearTimeout(timer);
    }
  },
};

function extractJsonFromText<T>(raw: string): T {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  const slice =
    firstBrace >= 0 && lastBrace > firstBrace ? candidate.slice(firstBrace, lastBrace + 1) : candidate;
  return JSON.parse(slice) as T;
}

function normalizeUnit(rawUnit: string, itemKind: ItemKind): string {
  const clean = (rawUnit || '').trim();
  if (ALLOWED_UNITS.includes(clean)) return clean;
  const aliasMap: Record<string, string> = {
    部: '台',
    具: '件',
    名: '人',
    回: '次',
    份: '套',
    册: '本',
    平米: '平方米',
    '㎡': '平方米',
    m2: '平方米',
    kg: '千克',
    g: '克',
  };
  if (aliasMap[clean]) return aliasMap[clean];
  return itemKind === 'service' ? '项' : '台';
}

function sanitizeSecrets(text: string, forbiddenSecrets: string[]): string {
  let out = text;
  for (const s of forbiddenSecrets) {
    if (s && s.length >= 4) {
      out = out.split(s).join('[REDACTED_SECRET]');
    }
  }
  return out;
}

function fileToDataUrl(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === '.png'
      ? 'image/png'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/jpeg';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/**
 * 国产云端大模型统一中枢（默认阿里云通义千问 DashScope OpenAI 兼容接口）：
 * - 文本任务默认走 qwen-plus，报价单图片/扫描件发票/视觉排障走 qwen-vl-max；
 * - 无 API Key 时自动退化为本地智能启发式解析，保证离线与测试全通；
 * - 严格隔离登录密码，绝不将账号密码送入大模型。
 */
export class QwenClient {
  constructor(
    private readonly getConfig: () => { llm: LlmProviderConfig; apiKey: string; forbiddenSecrets?: string[] },
    private readonly transport: LlmTransport = defaultHttpTransport
  ) {}

  private hasApiKey(): boolean {
    const { apiKey } = this.getConfig();
    return Boolean(apiKey && apiKey.trim().length > 0);
  }

  isConfigured(): boolean {
    return this.hasApiKey();
  }

  async testConnection(): Promise<{ ok: boolean; model: string; message: string }> {
    const { llm, apiKey } = this.getConfig();
    if (!apiKey.trim()) {
      return { ok: false, model: llm.textModel, message: '尚未填写大模型 API Key' };
    }
    try {
      const reply = await this.transport.chat({
        baseUrl: llm.baseUrl,
        apiKey,
        model: llm.textModel,
        temperature: 0,
        messages: [{ role: 'user', content: '请只回复“OK”二字。' }],
        timeoutMs: 15000,
      });
      return {
        ok: true,
        model: llm.textModel,
        message: `连接成功（${llm.textModel} 响应：${reply.trim().slice(0, 30)}）`,
      };
    } catch (err) {
      return {
        ok: false,
        model: llm.textModel,
        message: `连接失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * 「一句话说明要做什么事」AI 提炼润色标题、OA 请示正文与申购理由
   */
  async polishRequestAndDraft(params: {
    userRequest: string;
    itemsSummary?: string;
    fundingChannelText?: string;
    memoryProfile: UserMemoryProfile;
  }): Promise<PolishRequestResult> {
    const dept = params.memoryProfile.applicantDept || '信息工程学院';
    const rawReq = (params.userRequest || '').trim();
    const fallbackProject =
      rawReq
        .replace(/^(?:需要|想要|拟|给|为)?(?:信息工程学院)?(?:采购|购买|买)?/, '')
        .replace(/[。！!？?].*$/, '')
        .slice(0, 20)
        .trim() || '校内采购事项';
    const fallbackName = fallbackProject.endsWith('采购') || fallbackProject.endsWith('服务')
      ? fallbackProject
      : `${fallbackProject}采购`;

    const fallback: PolishRequestResult = {
      usedLlm: false,
      projectName: fallbackName,
      shortName: fallbackName.slice(0, 14),
      oaTitle: `${dept}关于${fallbackName}的请示报告`,
      applyReason: rawReq || `为保障${dept}教学及日常实训工作顺利开展，拟实施「${fallbackName}」。`,
      oaBody: [
        '各位领导：',
        `为保障${dept}教学及实训工作顺利开展，拟实施「${fallbackName}」。${rawReq}`,
        params.itemsSummary ? `采购明细如下：\n${params.itemsSummary}` : '',
        `经费拟从${params.fundingChannelText || '相关专项经费'}中列支。`,
        '妥否，请批示。',
      ]
        .filter(Boolean)
        .join('\n'),
    };

    if (!this.hasApiKey()) return fallback;

    const { llm, apiKey, forbiddenSecrets = [] } = this.getConfig();
    try {
      const raw = await this.transport.chat({
        baseUrl: llm.baseUrl,
        apiKey,
        model: llm.textModel,
        temperature: 0.25,
        messages: [
          {
            role: 'system',
            content: [
              '你是高校行政公文与采购文秘助手，请根据经办人的一句话描述，提炼规范精炼的采购项目名称，并润色成正式得体的《校内请示报告》标题、请示正文与采购申购理由。',
              '严格仅输出 JSON 对象：',
              JSON.stringify({
                projectName: '规范项目名称（10~24字）',
                shortName: '简短项目名（≤14字，用于附件命名）',
                oaTitle: `${dept}关于xxx的请示报告`,
                applyReason: '采购管理系统申购理由（50~120字，突出教学/实训必要性）',
                oaBody: '正式校内请示报告正文（含称谓、事由、明细预算概要、经费列支渠道、妥否请批示）',
              }),
            ].join('\n'),
          },
          {
            role: 'user',
            content: sanitizeSecrets(
              [
                `所属部门：${dept}`,
                `经办人原话：${rawReq || '（未填）'}`,
                params.itemsSummary ? `已识别采购明细：\n${params.itemsSummary}` : '',
                params.fundingChannelText ? `资金渠道：${params.fundingChannelText}` : '',
              ]
                .filter(Boolean)
                .join('\n\n'),
              forbiddenSecrets
            ),
          },
        ],
      });
      const parsed = extractJsonFromText<Partial<PolishRequestResult>>(raw);
      return {
        usedLlm: true,
        projectName: (parsed.projectName || fallback.projectName).trim(),
        shortName: (parsed.shortName || parsed.projectName?.slice(0, 14) || fallback.shortName).trim(),
        oaTitle: (parsed.oaTitle || fallback.oaTitle).trim(),
        applyReason: (parsed.applyReason || fallback.applyReason).trim(),
        oaBody: (parsed.oaBody || fallback.oaBody).trim(),
      };
    } catch {
      return fallback;
    }
  }

  /**
   * 需求入口智能解析：把新人一句话 + 任意粘贴明细/工作簿行/报价单图片 + 经费说明，
   * 拆解为严格符合校内 61 单位白名单和资产大类的结构化事项，并生成缺项反问。
   */
  async parseIntakeRequest(input: IntakeParseInput): Promise<IntakeParseResult> {
    if (!this.hasApiKey()) {
      return this.heuristicIntakeParse(input);
    }

    const { llm, apiKey, forbiddenSecrets = [] } = this.getConfig();
    const rulesPrompt = formatRulesForLlmPrompt(input.learnedRules);
    const hasImages = Boolean(input.imagePaths && input.imagePaths.length > 0);
    const model = hasImages ? llm.visionModel || llm.textModel : llm.textModel;

    const systemPrompt = [
      '你是福州职业技术学院「校内事项全流程代办机器人」的智能需求解析专家。',
      '你的任务是把经办人的一句话描述、采购明细（文字、工作簿表格或报价单图片）和资金渠道，精准拆解为标准 JSON，尽可能减少人工填表。',
      '【极其重要】如果用户提供了工作簿/表格明细，必须逐条保留工作簿中的全部物品（严禁合并成一条，严禁修改真实数量和单价）！',
      rulesPrompt,
      '',
      '【输出要求】严格仅输出一个 JSON 对象，不要附加解释文字，格式如下：',
      JSON.stringify(
        {
          projectName: '规范项目名称（如：信息工程学院实训室交换机采购）',
          shortName: '简短项目名（≤14字，用于文件命名）',
          isOwnDeptFunding: true,
          fundingSource: '经费来源名称',
          applyReason: '清晰得体的申购理由（50~150字）',
          projectUsage: '教学 | 科研 | 行政',
          oaTitle: '如：信息工程学院关于采购xxx的请示报告',
          oaBody: '正式规范的校内请示报告正文（含采购事由、预算总额、拟列支经费来源、妥否请批示）',
          supplierName: '供应商全称（无则空串）',
          supplierContact: '联系人（无则空串）',
          supplierPhone: '联系电话（无则空串）',
          items: [
            {
              name: '物资或服务名称',
              itemKind: 'goods 或 service',
              goodsSubType: 'equipment | furniture | book | software | general',
              unitPrice: 1200,
              quantity: 2,
              brand: '品牌（无则填 /）',
              spec: '规格型号（无则填 /）',
              techParams: '主要技术参数（无则填 /）',
              unit: '必须在61个白名单单位内（如 台、项、套、个、面）',
            },
          ],
          missingQuestions: [
            {
              fieldKey: '缺失字段键名（如 supplierName / fundingSource / reviewerName / storageLocation）',
              label: '中文名称',
              question: '用大白话向新人提问',
              options: ['可选推荐项1', '可选推荐项2'],
              allowMultiple: false,
              required: true,
            },
          ],
          aiSummary: '一句话总结已识别内容和即将自动执行的流程',
          aiRuleAdvice: '如果总金额>=10000元或有特殊情况，给出一句针对校内审批与附件的补充建议，否则空串',
        },
        null,
        2
      ),
      '【重要约束】若用户已经预填了 OA 审批流程人员（部门副职/部门正职/会签岗/分管校领导），绝不要再在 missingQuestions 中重复反问「OA审批人姓名」；若确实需要询问会签岗或分管校领导，请将 allowMultiple 设为 true（允许并列多选多位领导）。',
    ].join('\n');

    const normFlow = input.oaFlow ? normalizeOaFlow(input.oaFlow) : undefined;
    const flowText = normFlow
      ? [
          normFlow.skipDeputyLeader ? '部门副职：跳过' : normFlow.deputyLeaderName ? `部门副职：${normFlow.deputyLeaderName}` : '',
          normFlow.deptHeadName ? `部门正职：${normFlow.deptHeadName}` : '',
          normFlow.skipCountersign ? '会签岗：跳过' : (normFlow.countersignNames?.length ? `会签岗（并列）：${normFlow.countersignNames.join('、')}` : ''),
          normFlow.vicePresidentNames?.length ? `分管校领导（并列）：${normFlow.vicePresidentNames.join('、')}` : '',
        ]
          .filter(Boolean)
          .join('；')
      : '';

    const userText = sanitizeSecrets(
      [
        `【要做什么事】\n${input.userRequest || '（未填）'}`,
        input.preParsedSummary
          ? `【从上传工作簿中已精确提取的采购明细（共 ${input.preParsedItems?.length || 0} 项，请逐条保留不可合并）】\n${input.preParsedSummary}`
          : '',
        input.itemsRawText ? `【粘贴的采购明细/报价单文字】\n${input.itemsRawText}` : '',
        input.fundingChannelText ? `【资金支付渠道】\n${input.fundingChannelText}` : '',
        input.isOwnDeptFunding !== undefined
          ? `【用户勾选：是否为本部门经费】${input.isOwnDeptFunding ? '是（本部门经费）' : '否（非本部门经费，须先走OA）'}`
          : '',
        flowText ? `【用户已预选的致远 OA 各节点审批领导（无需再重复询问 OA 审批人）】\n${flowText}` : '',
        input.supplierText ? `【供应商信息】\n${input.supplierText}` : '',
        `【经办人常用档案参考】部门：${input.memoryProfile.applicantDept || '信息工程学院'}，经办人：${input.memoryProfile.applicantName || '未知'}，常用审批人：${input.memoryProfile.reviewers.join('、') || '暂无'}，常用经费卡：${input.memoryProfile.fundingCards.map((c) => `${c.fundName}(${c.accountNo})`).join('、') || '暂无'}`,
      ]
        .filter(Boolean)
        .join('\n\n'),
      forbiddenSecrets
    );

    const userContent: ChatMessage['content'] = hasImages
      ? [
          { type: 'text', text: userText },
          ...input.imagePaths!.slice(0, 3).map((imgPath) => ({
            type: 'image_url' as const,
            image_url: { url: fileToDataUrl(imgPath) },
          })),
        ]
      : userText;

    try {
      const raw = await this.transport.chat({
        baseUrl: llm.baseUrl,
        apiKey,
        model,
        temperature: llm.temperature ?? 0.1,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      });

      const parsed = extractJsonFromText<Partial<IntakeParseResult> & { items?: Partial<ProcurementItem>[] }>(raw);
      const llmItems: ProcurementItem[] = (parsed.items || []).map((it, idx) => {
        const itemKind: ItemKind = it.itemKind === 'service' ? 'service' : 'goods';
        const subType: GoodsSubType =
          it.goodsSubType === 'furniture' ||
          it.goodsSubType === 'book' ||
          it.goodsSubType === 'software' ||
          it.goodsSubType === 'equipment'
            ? it.goodsSubType
            : 'general';
        return {
          id: `item_${Date.now()}_${idx}`,
          name: (it.name || `物资${idx + 1}`).trim(),
          itemKind,
          goodsSubType: subType,
          unitPrice: Number(it.unitPrice) || 0,
          quantity: Number(it.quantity) || 1,
          brand: (it.brand || '/').trim() || '/',
          spec: (it.spec || '/').trim() || '/',
          techParams: (it.techParams || '/').trim() || '/',
          unit: normalizeUnit(it.unit || '', itemKind),
          acceptanceResult: '合格',
        };
      });

      // 当工作簿已精确解析出明细时，以工作簿行数为准（防止模型误合并或篡改真实数量单价）
      const items: ProcurementItem[] =
        input.preParsedItems && input.preParsedItems.length > 0
          ? input.preParsedItems.map((sheetItem) => {
              const matchedAi = llmItems.find(
                (ai) => ai.name.includes(sheetItem.name) || sheetItem.name.includes(ai.name)
              );
              return matchedAi
                ? {
                    ...sheetItem,
                    itemKind: matchedAi.itemKind,
                    goodsSubType: matchedAi.goodsSubType,
                  }
                : sheetItem;
            })
          : llmItems;

      const isOwnDept =
        input.isOwnDeptFunding !== undefined
          ? input.isOwnDeptFunding
          : parsed.isOwnDeptFunding !== undefined
            ? Boolean(parsed.isOwnDeptFunding)
            : true;

      const projectName = (parsed.projectName || input.userRequest.slice(0, 24) || '校内采购事项').trim();
      const shortName = (parsed.shortName || projectName.slice(0, 14)).trim();

      return {
        usedLlm: true,
        projectName,
        shortName,
        isOwnDeptFunding: isOwnDept,
        fundingSource: (parsed.fundingSource || input.fundingChannelText || '').trim(),
        applyReason: (parsed.applyReason || input.userRequest || '').trim(),
        projectUsage: (parsed.projectUsage || '教学').trim(),
        oaTitle: (parsed.oaTitle || `${input.memoryProfile.applicantDept || '信息工程学院'}关于${projectName}的请示报告`).trim(),
        oaBody: (parsed.oaBody || '').trim(),
        supplierName: (parsed.supplierName || '').trim(),
        supplierContact: (parsed.supplierContact || '').trim(),
        supplierPhone: (parsed.supplierPhone || '').trim(),
        items,
        missingQuestions: Array.isArray(parsed.missingQuestions) ? parsed.missingQuestions : [],
        aiSummary: parsed.aiSummary || `已由通义千问解析出 ${items.length} 条明细`,
        aiRuleAdvice: parsed.aiRuleAdvice || undefined,
      };
    } catch {
      const fallback = this.heuristicIntakeParse(input);
      fallback.aiSummary = `${fallback.aiSummary}（云端模型暂不可用，已自动使用本地规则解析兜底）`;
      return fallback;
    }
  }

  /**
   * 网页自感知填报引擎（Track 2）：
   * 扫描真实页面 DOM 表单结构 + 校内规则 + 事项档案，输出带置信度的填报计划与缺项反问。
   */
  async planPageFormFill(params: {
    stage: WorkflowStageId;
    snapshot: PageFormSnapshot;
    caseData: CaseData;
    memoryProfile: UserMemoryProfile;
    learnedRules: LearnedBusinessRule[];
    screenshotBase64?: string;
  }): Promise<PageFillPlan> {
    if (!this.hasApiKey()) {
      return {
        usedLlm: false,
        actions: [],
        questionsForUser: [],
        pageErrorDiagnosis: params.snapshot.errorBannerText || undefined,
      };
    }

    const { llm, apiKey, forbiddenSecrets = [] } = this.getConfig();
    const rulesPrompt = formatRulesForLlmPrompt(params.learnedRules, params.caseData);
    const model = params.screenshotBase64 ? llm.visionModel || llm.textModel : llm.textModel;

    const systemPrompt = [
      '你是校内网页填报智能体（PageAgent）。你会收到目标校内系统的表单结构快照，请结合事项档案、个人常用记忆与校内业务规则，决定每个字段应该填什么值。',
      '绝对原则：',
      '1. 如果某个字段页面已有系统带出的默认值且正确，action 设为 skip；',
      '2. 如果下拉框提供了 options，value 必须严格取自 options 列表；',
      '3. 严禁胡编金额、发票号、账号；拿不准的必填项不要瞎填，放到 questionsForUser 里并带上真实 options 询问用户；',
      '4. 严禁向「校验码」框填入价税合计，普诺迪不填「销售商/电话」；',
      '5. 如果页面上出现了现有规则未覆盖的新要求（如1万以上新必填附件/新审批节点），写入 detectedNewRuleHint 提示沉淀到规则库。',
      rulesPrompt,
      '',
      '严格仅输出一个 JSON 对象：',
      JSON.stringify({
        actions: [
          {
            fieldId: '来自快照的fieldId',
            label: '中文标签',
            action: 'fill | select | skip',
            value: '要填的值',
            confidence: 'high | medium | low',
            reason: '一句话说明来源',
            learnableMapping: { valueSource: 'projectName | fixed | memory', fixedValue: '' },
          },
        ],
        questionsForUser: [
          {
            fieldKey: '字段key',
            label: '字段中文名',
            question: '向用户的简洁提问',
            options: ['来自页面下拉选项'],
            required: true,
          },
        ],
        pageErrorDiagnosis: '若页面有报错，用通俗中文说明原因和改法，否则空串',
        detectedNewRuleHint: '若发现新业务规则需求，写一句总结，否则空串',
      }),
    ].join('\n');

    const payloadText = sanitizeSecrets(
      JSON.stringify(
        {
          stage: params.stage,
          pageUrl: params.snapshot.url,
          pageTitle: params.snapshot.title,
          errorBannerText: params.snapshot.errorBannerText,
          fields: params.snapshot.fields.slice(0, 60),
          caseData: {
            projectName: params.caseData.projectName,
            fundingSource: params.caseData.fundingSource,
            applyReason: params.caseData.applyReason,
            projectUsage: params.caseData.projectUsage,
            applicantName: params.caseData.applicantName,
            applicantPhone: params.caseData.applicantPhone,
            applicantDept: params.caseData.applicantDept,
            oaTitle: params.caseData.oaTitle,
            oaBody: params.caseData.oaBody,
            supplierName: params.caseData.supplierName,
            supplierContact: params.caseData.supplierContact,
            supplierPhone: params.caseData.supplierPhone,
            supplierAddress: params.caseData.supplierAddress,
            reviewerName: params.caseData.reviewerName,
            procurementTrackingNo: params.caseData.procurementTrackingNo,
            deliveryDate: params.caseData.deliveryDate,
            acceptanceDate: params.caseData.acceptanceDate,
            acceptanceSummary: params.caseData.acceptanceSummary,
            items: params.caseData.items,
            invoices: params.caseData.invoices,
            extraFields: params.caseData.extraFields,
          },
          memoryProfile: params.memoryProfile,
        },
        null,
        2
      ),
      forbiddenSecrets
    );

    const userContent: ChatMessage['content'] = params.screenshotBase64
      ? [
          { type: 'text', text: payloadText },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${params.screenshotBase64}` },
          },
        ]
      : payloadText;

    try {
      const raw = await this.transport.chat({
        baseUrl: llm.baseUrl,
        apiKey,
        model,
        temperature: 0.05,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      });
      const parsed = extractJsonFromText<Partial<PageFillPlan>>(raw);
      return {
        usedLlm: true,
        actions: Array.isArray(parsed.actions) ? parsed.actions : [],
        questionsForUser: Array.isArray(parsed.questionsForUser) ? parsed.questionsForUser : [],
        pageErrorDiagnosis: parsed.pageErrorDiagnosis || undefined,
        detectedNewRuleHint: parsed.detectedNewRuleHint || undefined,
      };
    } catch (err) {
      return {
        usedLlm: false,
        actions: [],
        questionsForUser: [],
        pageErrorDiagnosis: `大模型页面分析暂不可用：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * 视觉读屏自愈中枢（默认调用通义千问视觉模型 qwen-vl-max）：
   * 接收带 Set-of-Mark 红框数字编号（[1] [2] [3]...）的页面截图 + 仅包含最顶层未被遮挡元素的清单，
   * 结合当前子目标与原脚本失败原因，自主规划 1~3 步纠偏动作或判定已完成/需人工接管。
   */
  async planNextVisualUiAction(params: {
    system: 'oa' | 'procurement' | 'acceptance' | 'asset' | 'finance';
    intentKey: string;
    goalDescription: string;
    failureContext: string;
    pageUrl: string;
    pageTitle: string;
    visibleTextSnippet: string;
    annotatedScreenshotBase64: string;
    elements: VisualMarkElement[];
    stepHistory: string[];
    variables?: Record<string, string>;
  }): Promise<VisualActionDecision> {
    if (!this.hasApiKey()) {
      return {
        usedLlm: false,
        status: 'need_human',
        observation: '尚未配置通义千问 API Key',
        reasoning: '未配置大模型 API Key，无法启用视觉读屏自愈',
        humanHint: '请前往「一次配置」填写阿里云通义千问 API Key 后即可开启自动读屏自愈。',
      };
    }

    const { llm, apiKey, forbiddenSecrets = [] } = this.getConfig();
    const model = llm.visionModel || llm.textModel;

    const systemPrompt = [
      '你是校内业务系统的视觉读屏自愈智能体（Visual GUI Agent）。',
      '当常规确定性脚本在致远 OA / 采购 / 普诺迪资产 / 验收 / 神州浩天财务系统卡壳或出现意外弹窗时，你会收到一张带有醒目红框数字标号（#1, #2, #3...）的当前网页截图，以及每个标号对应的控件属性清单。',
      '【极其重要的操作规范】',
      '1. 截图上标注的所有 #编号 均已通过跨 iframe 遮挡检测，只标注视觉最顶层、可直接点击的控件；你下达的 markId 必须严格来自 elements 清单。',
      '2. 如果屏幕最顶层出现「系统提示 / 提示 / 警告」框（例如「会签岗执行人为空，请选择！」），必须先点掉提示框的确定或关闭按钮，再去完成下层真正的弹窗操作。',
      '3. 若存在多层弹窗（如选人弹窗叠在分支弹窗之上），必须先把最顶层弹窗完整操作完毕（例如：输入人名 → 点同行的左侧放大镜图标 → 等下方人员出现后勾选复选框 → 确认右侧「已选N个」出现对应人名 → 点击最顶层弹窗右下角「确定」关闭它），再处理下一层弹窗。',
      '4. 每轮可连续下达 1~3 个无界面跳变冲突的连贯动作（如：先 fill 搜索框，再 click 同行放大镜），随后停下来等待重新截屏观察结果，切勿在看不到搜索结果前盲目点确定！',
      '5. 如果目标已经在当前截图中清晰达成（如目标弹窗已关闭、人员已回填并提交成功、目标页面/标签已打开），立刻返回 status: "done"，并在 reasoning 中一句话总结“正确的操作方式如何修正了原脚本的错误预判”，便于系统沉淀到站点经验库！',
      '6. 如果遇到图形验证码、账号权限不足、组织架构里查无此人、或超出当前目标的最终资金扣款提交，必须返回 status: "need_human" 并在 humanHint 中用通俗中文告知用户如何处理，严禁胡乱瞎点。',
      '7. 若某个 fill 值来自入参 variables（例如 variables 中 person_0="陈洁"），请把 valueTemplate 设为 "{{person_0}}"，以便沉淀后的站点经验下次换人也能复用！',
      '',
      '严格仅输出一个 JSON 对象，不要附加任何解释或代码块以外的文字：',
      JSON.stringify({
        status: 'act | done | need_human',
        observation: '用一句话描述截图里当前看到了什么（如弹窗状态、已选人数、错误提示）',
        reasoning: '说明为什么选这些动作，或 status=done 时总结正确操作方式如何修正了旧预判',
        actions: [
          {
            action: 'click | fill | select | check | press_key | wait',
            markId: 12,
            value: '可选：fill/select 时的值',
            key: '可选：press_key 时的按键如 Enter',
            purpose: '简短中文说明本步动作意图（如：点击搜索框同行左侧放大镜）',
            valueTemplate: '可选：若来源于 variables 则写 {{变量名}}',
          },
        ],
        verifyHint: {
          expectTextGone: ['可选：成功后应当消失的弹窗标题或提示文字'],
          expectTextPresent: ['可选：成功后应当出现的文字'],
          expectPageClosed: false,
        },
        humanHint: '仅当 status=need_human 时填写给用户的简明操作指引',
      }),
    ].join('\n');

    const safePayload = sanitizeSecrets(
      JSON.stringify(
        {
          system: params.system,
          intentKey: params.intentKey,
          goalDescription: params.goalDescription,
          failureContext: params.failureContext,
          pageUrl: params.pageUrl,
          pageTitle: params.pageTitle,
          visibleTextSnippet: params.visibleTextSnippet.slice(0, 800),
          variables: params.variables || {},
          stepHistory: params.stepHistory.slice(-12),
          elements: params.elements.slice(0, 85),
        },
        null,
        2
      ),
      forbiddenSecrets
    );

    const userContent: ChatMessage['content'] = [
      { type: 'text', text: safePayload },
      {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${params.annotatedScreenshotBase64}` },
      },
    ];

    try {
      const raw = await this.transport.chat({
        baseUrl: llm.baseUrl,
        apiKey,
        model,
        temperature: 0.05,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        timeoutMs: 45000,
      });
      const parsed = extractJsonFromText<Partial<VisualActionDecision>>(raw);
      const status =
        parsed.status === 'done' || parsed.status === 'need_human' || parsed.status === 'act'
          ? parsed.status
          : 'need_human';
      return {
        usedLlm: true,
        status,
        observation: String(parsed.observation || ''),
        reasoning: String(parsed.reasoning || ''),
        actions: Array.isArray(parsed.actions) ? parsed.actions.slice(0, 3) : [],
        verifyHint: parsed.verifyHint,
        humanHint: parsed.humanHint ? String(parsed.humanHint) : undefined,
      };
    } catch (err) {
      return {
        usedLlm: false,
        status: 'need_human',
        observation: '视觉读屏调用失败',
        reasoning: err instanceof Error ? err.message : String(err),
        humanHint: `通义千问视觉自愈调用失败（${err instanceof Error ? err.message : String(err)}），请在浏览器中手动处理后点击重试。`,
      };
    }
  }

  /**
   * 图片型/扫描件发票视觉识别（通义千问 VL）
   */
  async parseInvoiceImageWithVision(
    imagePath: string
  ): Promise<Omit<InvoiceRecord, 'id' | 'attachmentId'> | null> {
    if (!this.hasApiKey()) return null;
    const { llm, apiKey } = this.getConfig();
    try {
      const raw = await this.transport.chat({
        baseUrl: llm.baseUrl,
        apiKey,
        model: llm.visionModel || llm.textModel,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              '从发票图片提取字段并严格仅输出JSON：{"invoiceNumber":"","issueDate":"YYYY-MM-DD","sellerName":"","sellerTaxId":"","sellerBankName":"","sellerBankAccount":"","totalAmount":0}',
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: '请提取这张电子发票的关键字段。' },
              { type: 'image_url', image_url: { url: fileToDataUrl(imagePath) } },
            ],
          },
        ],
      });
      const obj = extractJsonFromText<Partial<InvoiceRecord>>(raw);
      return {
        invoiceNumber: obj.invoiceNumber || '',
        issueDate: obj.issueDate || '',
        sellerName: obj.sellerName || '',
        sellerTaxId: obj.sellerTaxId || '',
        sellerBankName: obj.sellerBankName || '',
        sellerBankAccount: obj.sellerBankAccount || '',
        totalAmount: Number(obj.totalAmount) || 0,
      };
    } catch {
      return null;
    }
  }

  /**
   * 把用户一句话自然语言业务规则转为结构化 LearnedBusinessRule，写入校内规则库
   */
  async compileNaturalLanguageRule(
    naturalText: string
  ): Promise<Omit<LearnedBusinessRule, 'id' | 'createdAt' | 'updatedAt'>> {
    const fallback = this.heuristicCompileRule(naturalText);
    if (!this.hasApiKey()) return fallback;

    const { llm, apiKey } = this.getConfig();
    try {
      const raw = await this.transport.chat({
        baseUrl: llm.baseUrl,
        apiKey,
        model: llm.textModel,
        temperature: 0.05,
        messages: [
          {
            role: 'system',
            content: [
              '把高校经办人用大白话描述的一条采购/报销业务规则，编译为严格 JSON：',
              JSON.stringify({
                name: '简短规则名称',
                category: 'routing | document | field_mapping | approval | validation | custom',
                priority: 100,
                conditions: {
                  minAmount: 10000,
                  maxAmount: 50000,
                  budgetTiers: ['10k_to_50k'],
                  keywords: [],
                },
                effects: {
                  requireOa: true,
                  requireContract: false,
                  overrideProcurementEntry: '1万-5万询价采购',
                  extraRequiredAttachments: [
                    {
                      name: '采购文件审批表',
                      stage: 'procurement',
                      uploadToFinanceStep4: true,
                      includeInDocCount: true,
                    },
                  ],
                  forceConfirmStages: ['procurement', 'finance'],
                  extraHints: ['规则提示'],
                },
                naturalLanguageRule: '完整清晰的中文规则说明',
              }),
            ].join('\n'),
          },
          { role: 'user', content: naturalText },
        ],
      });
      const parsed = extractJsonFromText<Partial<LearnedBusinessRule>>(raw);
      return {
        name: parsed.name || fallback.name,
        category: parsed.category || 'routing',
        enabled: true,
        priority: parsed.priority ?? 100,
        conditions: parsed.conditions || fallback.conditions,
        effects: parsed.effects || fallback.effects,
        naturalLanguageRule: parsed.naturalLanguageRule || naturalText.trim(),
        source: 'user_manual',
      };
    } catch {
      return fallback;
    }
  }

  /**
   * 本地启发式解析器（无 API Key / 离线演示 / 单元测试兜底）
   */
  private heuristicIntakeParse(input: IntakeParseInput): IntakeParseResult {
    const combined = `${input.userRequest || ''}\n${input.itemsRawText || ''}`.trim();
    const lines = (input.itemsRawText || input.userRequest || '')
      .split(/\r?\n|；|;/)
      .map((s) => s.trim())
      .filter(Boolean);

    const items: ProcurementItem[] =
      input.preParsedItems && input.preParsedItems.length > 0
        ? [...input.preParsedItems]
        : [];
    if (items.length === 0) {
      for (const line of lines) {
      // 匹配如「交换机 3台 单价1200元」或「布线维修服务 1项 2800元」或 CSV/Tab 行
      const m =
        line.match(
          /([^\d\s，,、]{2,24}?)\s*(\d+(?:\.\d+)?)\s*(台|套|件|个|项|组|批|把|张|本|盒|箱|米|根|条|只|次|平方米)?\s*(?:单价|每[台套件个项]|价格|[¥￥*×x])?\s*([0-9]+(?:\.[0-9]{1,2})?)\s*元?/
        ) ||
        line.match(
          /([^\d\s，,、]{2,24}?)\s*(?:单价|价格|[¥￥])\s*([0-9]+(?:\.[0-9]{1,2})?)\s*元?\s*[×*x]?\s*(\d+)\s*(台|套|件|个|项|组|批|张|本)?/
        );
      if (m) {
        const isPriceFirst = /单价|价格|[¥￥]/.test(line.slice(0, line.indexOf(m[2]) + 4)) && Number(m[2]) > 50 && Number(m[3]) <= 50;
        const name = m[1].replace(/^(?:采购|购买|买|需要|以及|和|含)/, '').trim();
        const quantity = isPriceFirst ? Number(m[3]) || 1 : Number(m[2]) || 1;
        const unitPrice = isPriceFirst ? Number(m[2]) || 0 : Number(m[4]) || 0;
        const rawUnit = isPriceFirst ? m[4] || '' : m[3] || '';
        const isService = /服务|维修|维护|布线|培训|印刷|制作|安装|租赁|咨询|检测|评审/.test(name);
        const itemKind: ItemKind = isService ? 'service' : 'goods';
        const goodsSubType: GoodsSubType = /桌|椅|柜|沙发|床|架/.test(name)
          ? 'furniture'
          : /书|教材|图书/.test(name)
            ? 'book'
            : /软件|系统|授权/.test(name)
              ? 'software'
              : 'equipment';
        if (name && unitPrice > 0) {
          items.push({
            id: `item_${Date.now()}_${items.length}`,
            name,
            itemKind,
            goodsSubType,
            unitPrice,
            quantity,
            brand: '/',
            spec: '/',
            techParams: '/',
            unit: normalizeUnit(rawUnit, itemKind),
            acceptanceResult: '合格',
          });
        }
      }
      }
    }

    const total = items.reduce((acc, it) => acc + it.unitPrice * it.quantity, 0);
    const dept = input.memoryProfile.applicantDept || '信息工程学院';
    const baseName =
      items.length > 0
        ? `${items[0].name}${items.length > 1 ? '等' : ''}采购`
        : input.userRequest.replace(/^给?.*?(?:采购|买|购买)/, '').slice(0, 16) || '校内采购事项';
    const projectName = baseName.endsWith('采购') || baseName.endsWith('服务') ? baseName : `${baseName}采购`;
    const shortName = projectName.slice(0, 14);
    const fundingSource = (input.fundingChannelText || '').trim();
    const isOwnDept =
      input.isOwnDeptFunding !== undefined
        ? input.isOwnDeptFunding
        : !/实训中心|学校|专项|教务处|跨部门|非本部门/.test(fundingSource + combined);

    const oaTitle = `${dept}关于${projectName}的请示报告`;
    const oaBody = [
      '各位领导：',
      `因教学及日常工作开展需要，拟开展「${projectName}」（${input.userRequest.trim()}）。`,
      total > 0
        ? `本次采购预算共计${total.toFixed(2)}元，拟从${fundingSource || '相关专项经费'}中列支。`
        : `拟从${fundingSource || '相关专项经费'}中列支。`,
      '妥否，请批示。',
    ].join('\n');

    const missingQuestions: MissingFieldQuestion[] = [];
    if (!fundingSource) {
      missingQuestions.push({
        fieldKey: 'fundingSource',
        label: '资金来源 / 经费卡',
        question: '本次事项拟使用哪项经费支付？',
        options: input.memoryProfile.fundingCards.map((c) => c.fundName).filter(Boolean),
        required: true,
        stage: 'procurement',
      });
    }
    if (!input.supplierText?.trim()) {
      missingQuestions.push({
        fieldKey: 'supplierName',
        label: '拟选供应商名称',
        question: '是否已有确定的供应商？（可填供应商名称，如暂未确定可留空稍后补）',
        options: input.memoryProfile.suppliers.map((s) => s.name).filter(Boolean),
        required: false,
        stage: 'procurement',
      });
    }

    return {
      usedLlm: false,
      projectName,
      shortName,
      isOwnDeptFunding: isOwnDept,
      fundingSource,
      applyReason: input.userRequest.trim() || `因工作需要开展${projectName}`,
      projectUsage: /科研/.test(combined) ? '科研' : /行政|办公/.test(combined) ? '行政' : '教学',
      oaTitle,
      oaBody,
      supplierName: (input.supplierText || '').trim(),
      supplierContact: '',
      supplierPhone: '',
      items,
      missingQuestions,
      aiSummary:
        items.length > 0
          ? `本地规则已解析 ${items.length} 条明细，预估总额 ¥${total.toFixed(2)}`
          : '已初步整理事项摘要，建议补充采购明细或配置阿里云通义千问 API Key 以获得更精准解析',
      aiRuleAdvice:
        total >= 10000
          ? `检测到预算总额 ¥${total.toFixed(2)} 已达 1 万元及以上，建议核对是否需要补充采购审批表/比价单或合同，并记入规则库。`
          : undefined,
    };
  }

  private heuristicCompileRule(
    naturalText: string
  ): Omit<LearnedBusinessRule, 'id' | 'createdAt' | 'updatedAt'> {
    const is10k50k = /1万|一万/.test(naturalText) && /5万|五万/.test(naturalText);
    const isOver50k = /5万以上|五万以上|10万|十万/.test(naturalText);
    const minAmount = isOver50k ? 50000 : /1万|一万/.test(naturalText) ? 10000 : undefined;
    const maxAmount = is10k50k ? 50000 : undefined;
    const budgetTiers: LearnedBusinessRule['conditions']['budgetTiers'] = is10k50k
      ? ['10k_to_50k']
      : isOver50k
        ? ['50k_to_100k', 'over_100k']
        : minAmount === 10000
          ? ['10k_to_50k', '50k_to_100k', 'over_100k']
          : undefined;

    const extraAttachments: NonNullable<LearnedBusinessRule['effects']['extraRequiredAttachments']> = [];
    if (/审批表/.test(naturalText)) {
      extraAttachments.push({
        name: '采购文件审批表',
        kind: 'procurement_approval_form_pdf',
        stage: 'procurement',
        uploadToFinanceStep4: true,
        includeInDocCount: true,
      });
    }
    if (/比价|报价/.test(naturalText)) {
      extraAttachments.push({
        name: '三家供应商比价单',
        kind: 'quote_file',
        stage: 'procurement',
        uploadToFinanceStep4: true,
        includeInDocCount: true,
      });
    }
    if (/合同/.test(naturalText)) {
      extraAttachments.push({
        name: '正式采购合同',
        kind: 'contract_pdf',
        stage: 'procurement',
        uploadToFinanceStep4: true,
        includeInDocCount: true,
      });
    }

    return {
      name: naturalText.trim().slice(0, 24) || '自定义校内业务规则',
      category: 'routing',
      enabled: true,
      priority: 100,
      conditions: {
        ...(minAmount !== undefined ? { minAmount } : {}),
        ...(maxAmount !== undefined ? { maxAmount } : {}),
        ...(budgetTiers ? { budgetTiers } : {}),
      },
      effects: {
        ...(/必须走OA|必须先走OA|先走OA|走致远/.test(naturalText) ? { requireOa: true } : {}),
        ...(/合同/.test(naturalText) ? { requireContract: true } : {}),
        ...(extraAttachments.length > 0 ? { extraRequiredAttachments: extraAttachments } : {}),
        forceConfirmStages: /确认/.test(naturalText) ? ['procurement', 'finance'] : undefined,
        extraHints: [naturalText.trim()],
      },
      naturalLanguageRule: naturalText.trim(),
      source: 'user_manual',
    };
  }
}
