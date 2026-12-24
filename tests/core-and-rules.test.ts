import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_UNITS,
  buildSafeFileName,
  calcFinanceCharLength,
  calcWarrantyDate,
  classifyProcurementItem,
  compileRuleFromUserConfirmation,
  computeWorkflowPlan,
  createEmptyCase,
  evaluateWorkflowWithRules,
  generateFastAcceptanceDocx,
  generateProcurementExcelBuffer,
  LLM_PROVIDER_PRESETS,
  parseInvoiceText,
} from '../packages/core';
import { QwenClient } from '../electron/llm/qwenClient';
import { LocalDb } from '../electron/store/localDb';
import { SecretStore } from '../electron/store/secretStore';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-oa-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('1. 复用校内基础业务规则与文档生成引擎', () => {
  it('61 个标准单位白名单与四大业务分支判定完整保留', () => {
    expect(ALLOWED_UNITS.length).toBe(61);

    // 非本部门经费 + 含固定资产 -> 走 OA + 资产报销 + 需快速验收单 + 需实物照
    const c1 = createEmptyCase({
      isOwnDeptFunding: false,
      items: [
        {
          id: '1',
          name: '核心交换机',
          itemKind: 'goods',
          goodsSubType: 'equipment',
          unitPrice: 1600,
          quantity: 2,
          brand: '华为',
          spec: 'S5735',
          techParams: '24口千兆',
          unit: '台',
          acceptanceResult: '合格',
        },
      ],
    });
    const p1 = computeWorkflowPlan(c1);
    expect(p1.needOa).toBe(true);
    expect(p1.branch).toBe('has_fixed_asset');
    expect(p1.needFastAcceptanceDoc).toBe(true);
    expect(p1.needPhysicalPhoto).toBe(true);
    expect(p1.financeEntry).toBe('资产报销');

    // 本部门经费 + 5万以下纯货物无固资 -> 跳过 OA + 免纸质快速验收单 + 日常报销
    const c2 = createEmptyCase({
      isOwnDeptFunding: true,
      items: [
        {
          id: '2',
          name: 'A4复印纸',
          itemKind: 'goods',
          goodsSubType: 'general',
          unitPrice: 150,
          quantity: 10,
          brand: '得力',
          spec: '70g',
          techParams: '/',
          unit: '箱',
          acceptanceResult: '合格',
        },
      ],
    });
    const p2 = computeWorkflowPlan(c2);
    expect(p2.needOa).toBe(false);
    expect(p2.needFastAcceptanceDoc).toBe(false);
    expect(p2.needPhysicalPhoto).toBe(false);
    expect(p2.financeEntry).toBe('日常报销');
    expect(classifyProcurementItem(c2.items[0]).bucket).toBe('consumable');
  });

  it('保修期计算（含闰年）与神州浩天 ≤50 汉字文件名护栏', () => {
    expect(calcWarrantyDate('2026-09-16')).toBe('2027-09-16');
    expect(calcWarrantyDate('2024-02-29')).toBe('2025-02-28');

    const longName = '福州职业技术学院信息工程学院人工智能实训室高性能计算集群设备与配套网络改造升级采购项目';
    const safe = buildSafeFileName(longName, '固定资产入库单', '.pdf');
    expect(safe.truncated).toBe(true);
    expect(calcFinanceCharLength(safe.fileName)).toBeLessThanOrEqual(100);
    expect(safe.fileName.endsWith('固定资产入库单.pdf')).toBe(true);
  });

  it('Node 环境生成 7 列采购 Excel 与原版《快速验收单.docx》（超5行自动扩行）', async () => {
    const tplExcel = fs.readFileSync(path.resolve('packages/core/templates/procurement_items.xlsx'));
    const tplDocx = fs.readFileSync(path.resolve('packages/core/templates/fast_acceptance.docx'));

    const items = Array.from({ length: 6 }, (_, i) => ({
      id: `it_${i}`,
      name: `实训耗材_${i + 1}`,
      itemKind: 'goods' as const,
      goodsSubType: 'general' as const,
      unitPrice: 120,
      quantity: 2,
      brand: '',
      spec: '',
      techParams: '',
      unit: '盒',
      acceptanceResult: '合格',
    }));

    const excel = await generateProcurementExcelBuffer(items, {
      templateBuffer: Uint8Array.from(tplExcel).buffer,
    });
    expect(excel.hasErrors).toBe(false);
    const excelZip = await JSZip.loadAsync(excel.buffer);
    const sharedStr = await excelZip.file('xl/sharedStrings.xml')!.async('string');
    expect(sharedStr).toContain('实训耗材_6');
    expect(sharedStr).toContain('*物资名称');

    const c = createEmptyCase({
      projectName: '信息工程学院实训耗材采购',
      applicantDept: '204 - 信息工程学院',
      applicantName: '林老师',
      applicantPhone: '13800138000',
      supplierName: '福州文汇有限公司',
      projectUsage: '科研',
      items,
    });
    const outDocx = await generateFastAcceptanceDocx(Uint8Array.from(tplDocx).buffer, c);
    const docxZip = await JSZip.loadAsync(outDocx);
    const docXml = await docxZip.file('word/document.xml')!.async('string');
    expect(docXml).toContain('信息工程学院实训耗材采购');
    expect(docXml).toContain('☑科研项目');
    expect(docXml).toContain('实训耗材_6');
  });

  it('电子发票文本离线解析准确提取 20 位票号、日期、厂家、银行账号与价税合计', () => {
    const sample = `
      电子发票（普通发票） 发票号码：24352000000123456789 开票日期：2026年09月18日
      购买方信息 名称：福州职业技术学院
      销售方信息 名称：福州智联科技有限公司 统一社会信用代码：91350100MA31234567
      开户行及账号：中国建设银行福州仓山支行 35050188880000123456
      价税合计（大写）肆仟肆佰元整 （小写）¥4400.00
    `;
    const res = parseInvoiceText(sample);
    expect(res.success).toBe(true);
    expect(res.invoice.invoiceNumber).toBe('24352000000123456789');
    expect(res.invoice.issueDate).toBe('2026-09-18');
    expect(res.invoice.sellerName).toBe('福州智联科技有限公司');
    expect(res.invoice.sellerBankAccount).toBe('35050188880000123456');
    expect(res.invoice.totalAmount).toBe(4400);
  });
});

describe('2. 1万元以上新场景「规则缺口识别 → 用户确认 → 自动沉淀复用」', () => {
  it('首次遇到 1.85 万元项目触发 RuleGap，确认沉淀后第二次同类项目自动照办', () => {
    const dir = makeTmpDir();
    const db = new LocalDb(dir);

    const case1 = createEmptyCase({
      projectName: 'GPU教学推理服务器采购',
      isOwnDeptFunding: true,
      items: [
        {
          id: 'gpu1',
          name: 'GPU推理服务器',
          itemKind: 'goods',
          goodsSubType: 'equipment',
          unitPrice: 18500,
          quantity: 1,
          brand: '浪潮',
          spec: 'NF5280',
          techParams: 'A100',
          unit: '台',
          acceptanceResult: '合格',
        },
      ],
    });

    // 1. 规则库为空时，系统识别出 1万~5万 规则缺口
    const planBefore = evaluateWorkflowWithRules(case1, db.listLearnedRules());
    expect(planBefore.budgetTier).toBe('10k_to_50k');
    expect(planBefore.ruleGaps.length).toBe(1);
    expect(planBefore.ruleGaps[0].title).toContain('1 万 ~ 5 万元');

    // 2. 用户确认新规则（要求即使本部门经费也要先走 OA + 附采购文件审批表与三家比价单）并永久沉淀
    const newRule = compileRuleFromUserConfirmation({
      gap: planBefore.ruleGaps[0],
      ruleName: '1万至5万元项目标准规则',
      requireOa: true,
      requireContract: false,
      procurementEntryLabel: '1万-5万询价采购',
      extraAttachmentNames: ['采购文件审批表', '三家供应商比价单'],
      userNotes: '必须附三家报价，提交采购前人工核对',
      saveToRuleBook: true,
      caseId: case1.id,
    });
    db.upsertLearnedRule(newRule);

    // 3. 再次遇到 2.4 万元新项目时，零规则缺口且自动应用沉淀规则！
    const case2 = createEmptyCase({
      projectName: '机房空调改造采购',
      isOwnDeptFunding: true,
      items: [
        {
          id: 'ac1',
          name: '精密空调',
          itemKind: 'goods',
          goodsSubType: 'equipment',
          unitPrice: 24000,
          quantity: 1,
          brand: '格力',
          spec: '5P',
          techParams: '/',
          unit: '台',
          acceptanceResult: '合格',
        },
      ],
    });
    const planAfter = evaluateWorkflowWithRules(case2, db.listLearnedRules());
    expect(planAfter.ruleGaps.length).toBe(0);
    expect(planAfter.appliedRules[0].name).toBe('1万至5万元项目标准规则');
    expect(planAfter.needOa).toBe(true);
    expect(planAfter.orderedStages[0]).toBe('oa');
    expect(planAfter.procurementEntryLabel).toBe('1万-5万询价采购');
    expect(planAfter.extraRequiredAttachments.map((a) => a.name)).toContain('采购文件审批表');

    // 4. 导出规则包并导入到另一位新同事的本地库中
    const bundle = db.exportRuleBook();
    const dbColleague = new LocalDb(makeTmpDir());
    const imp = dbColleague.importRuleBook(bundle);
    expect(imp.addedRules).toBe(1);
    expect(dbColleague.listLearnedRules()[0].source).toBe('imported');
  });
});

describe('3. 本地加密密钥库与阿里云通义千问中枢', () => {
  it('默认配置对齐 sso.fvti.cn/login 与阿里云通义千问，凭据绝不明文落盘且不外发给大模型', async () => {
    const dir = makeTmpDir();
    const db = new LocalDb(dir);
    const secrets = new SecretStore(dir);

    const defaults = db.getSettings();
    expect(defaults.ssoLoginUrl).toBe('https://sso.fvti.cn/login');
    expect(defaults.llm.provider).toBe('qwen');
    expect(defaults.llm.baseUrl).toBe(LLM_PROVIDER_PRESETS.qwen.baseUrl);
    expect(defaults.llm.textModel).toBe('qwen-plus');
    expect(defaults.llm.visionModel).toBe('qwen-vl-max');

    secrets.setSecret('ssoPassword', 'SuperSecret#2026!');
    secrets.setSecret('llmApiKey', 'sk-qwen-demo-key');

    const rawVaultText = fs.readFileSync(path.join(dir, 'secrets.vault.json'), 'utf8');
    expect(rawVaultText).not.toContain('SuperSecret#2026!');
    expect(rawVaultText).not.toContain('sk-qwen-demo-key');
    expect(secrets.getSecret('ssoPassword')).toBe('SuperSecret#2026!');

    // 验证通义千问客户端解析与密码防泄漏隔离
    let capturedUserPrompt = '';
    const qwen = new QwenClient(
      () => ({
        llm: db.getSettings().llm,
        apiKey: secrets.getSecret('llmApiKey'),
        forbiddenSecrets: [secrets.getSecret('ssoPassword')],
      }),
      {
        async chat(params) {
          capturedUserPrompt = JSON.stringify(params.messages);
          return JSON.stringify({
            projectName: '实训室交换机采购',
            shortName: '交换机采购',
            isOwnDeptFunding: false,
            fundingSource: '实验实训中心经费',
            applyReason: '用于信息工程学院网络实训教学保障',
            projectUsage: '教学',
            oaTitle: '信息工程学院关于采购交换机的请示报告',
            oaBody: '各位领导：拟采购核心交换机2台，预算3200元，拟从实验实训中心经费列支。妥否，请批示。',
            supplierName: '福州智联科技',
            items: [
              {
                name: '核心交换机',
                itemKind: 'goods',
                goodsSubType: 'equipment',
                unitPrice: 1600,
                quantity: 2,
                brand: '华为',
                spec: 'S5735',
                techParams: '24口',
                unit: '部', // 故意给非白名单单位，验证自动规范映射为「台」
              },
            ],
            missingQuestions: [],
            aiSummary: '通义千问已成功解析 1 条设备明细',
          });
        },
      }
    );

    const parsed = await qwen.parseIntakeRequest({
      userRequest: '买2部交换机（误粘贴了密码SuperSecret#2026!）',
      fundingChannelText: '实验实训中心经费',
      isOwnDeptFunding: false,
      memoryProfile: db.getMemoryProfile(),
      learnedRules: [],
    });

    expect(capturedUserPrompt).not.toContain('SuperSecret#2026!');
    expect(capturedUserPrompt).toContain('[REDACTED_SECRET]');
    expect(parsed.usedLlm).toBe(true);
    expect(parsed.items[0].unit).toBe('台');
  });
});
