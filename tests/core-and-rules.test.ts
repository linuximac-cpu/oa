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

  it('北京时间格式化（UTC+8）、两项物品工作簿分项解析、自动改名归档与分类实时修改', async () => {
    const {
      formatBeijingDate,
      formatBeijingTime,
      parseXlsxBuffer,
      ASSET_BUCKET_LABELS,
    } = await import('../packages/core');
    const { ArchiveManager } = await import('../electron/store/archiveManager');

    // 1. 北京时间 UTC+8 校验（UTC 07:20:12 -> 北京 15:20:12；UTC 17:00 -> 次日北京 01:00）
    expect(formatBeijingTime('2026-12-24T07:20:12.000Z')).toBe('15:20:12');
    expect(formatBeijingDate('2026-12-24T17:00:00.000Z')).toBe('2026-12-25');

    // 2. 构造真实 2 物品工作簿（完全复现用户截图「工作簿.xlsx」：品名/型号/规格/数量/单位/单价/金额）
    const zip = new JSZip();
    const strings = [
      '品名', '型号', '规格', '数量', '单位', '单价', '金额',
      '实训项目\n风险评估\n汇总表', '亚克力', '60*40', '面',
      '手机袋', '牛津布', '30格', '个',
    ];
    zip.file(
      'xl/sharedStrings.xml',
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings
        .map((s) => `<si><t>${s}</t></si>`)
        .join('')}</sst>`
    );
    zip.file(
      'xl/worksheets/sheet1.xml',
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c><c r="G1" t="s"><v>6</v></c></row>
        <row r="2"><c r="A2" t="s"><v>7</v></c><c r="B2" t="s"><v>8</v></c><c r="C2" t="s"><v>9</v></c><c r="D2"><v>46</v></c><c r="E2" t="s"><v>10</v></c><c r="F2"><v>100</v></c><c r="G2"><v>4600</v></c></row>
        <row r="3"><c r="A3" t="s"><v>11</v></c><c r="B3" t="s"><v>12</v></c><c r="C3" t="s"><v>13</v></c><c r="D3"><v>40</v></c><c r="E3" t="s"><v>14</v></c><c r="F3"><v>50</v></c><c r="G3"><v>2000</v></c></row>
      </sheetData></worksheet>`
    );
    const xlsxBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const parsed = await parseXlsxBuffer(Uint8Array.from(xlsxBuf).buffer);
    expect(parsed.isProcurementList).toBe(true);
    expect(parsed.items.length).toBe(2);
    expect(parsed.items[0].name).toBe('实训项目风险评估汇总表');
    expect(parsed.items[0].quantity).toBe(46);
    expect(parsed.items[0].unit).toBe('面');
    expect(parsed.items[0].unitPrice).toBe(100);
    expect(classifyProcurementItem(parsed.items[0]).bucket).toBe('consumable');
    expect(ASSET_BUCKET_LABELS[classifyProcurementItem(parsed.items[0]).bucket]).toBe('易耗品');

    expect(parsed.items[1].name).toBe('手机袋');
    expect(parsed.items[1].quantity).toBe(40);
    expect(parsed.items[1].unit).toBe('个');
    expect(parsed.items[1].unitPrice).toBe(50);
    expect(classifyProcurementItem(parsed.items[1]).bucket).toBe('consumable');

    // 3. 验证上传「工作簿.xlsx」自动识别为采购明细并按事项名称规范改名归档
    const dir = makeTmpDir();
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const archive = new ArchiveManager(db, { templatesDir: path.resolve('packages/core/templates') });
    const srcWorkbook = path.join(dir, '工作簿.xlsx');
    fs.writeFileSync(srcWorkbook, xlsxBuf);

    const caseData = db.upsertCase(
      createEmptyCase({
        projectName: '实训室风险评估公示与手机袋采购',
        shortName: '实训风险评估及手机袋',
      })
    );
    const imp = await archive.importExternalFile(caseData, srcWorkbook);
    expect(imp.attachment.kind).toBe('procurement_excel');
    expect(imp.attachment.fileName).toBe('实训风险评估及手机袋采购明细表.xlsx');
    expect(imp.attachment.fileName).not.toBe('工作簿.xlsx');
    expect(imp.parsedItems?.length).toBe(2);
  });

  it('敏感密钥防火墙严禁导入/上传含 apiKey 的 CSV（含伪装文件名），并验证多人并列审批人规范化与旧版 OA 策略自动迁移至 L3 审核', async () => {
    const { detectSensitiveCredentialFile, normalizeOaFlow } = await import('../packages/core');
    const { ArchiveManager } = await import('../electron/store/archiveManager');

    const fakeApiKeyCsv =
      'id,9908397\napiKey,sk-ws-H.TESTFAKEKEY1234567890ABCDEF\napiHost,ws-test.cn-beijing.maas.aliyuncs.com\ndashScope,https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1\n';

    // 1. 直接文件名 + 内容拦截
    const check1 = detectSensitiveCredentialFile('默认业务空间-apiKey-9908397.csv', fakeApiKeyCsv);
    expect(check1.blocked).toBe(true);
    expect(check1.reason).toContain('安全拦截');

    // 2. 即使伪装成普通「采购明细.csv」，只要内容含 sk- / apiKey 也必须拦截！
    const check2 = detectSensitiveCredentialFile('采购明细.csv', fakeApiKeyCsv);
    expect(check2.blocked).toBe(true);

    // 3. 合法采购明细表正常放行
    const okCsv = '品名,数量,单位,单价\n手机袋,40,个,50\n';
    expect(detectSensitiveCredentialFile('采购明细.csv', okCsv).blocked).toBe(false);

    // 4. ArchiveManager.importExternalFile 强制抛错拦截，绝不落盘归档
    const dir = makeTmpDir();
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const archive = new ArchiveManager(db, { templatesDir: path.resolve('packages/core/templates') });
    const badFile = path.join(dir, '默认业务空间-apiKey-9908397.csv');
    fs.writeFileSync(badFile, fakeApiKeyCsv, 'utf8');
    const c = db.upsertCase(createEmptyCase({ projectName: '测试事项' }));
    await expect(archive.importExternalFile(c, badFile)).rejects.toThrow(/安全拦截/);
    expect(db.listAttachments(c.id).length).toBe(0);

    // 5. 多人并列审批人规范化
    const flow = normalizeOaFlow({
      deputyLeaderName: '侯阳青、蒋伟杰',
      countersignNames: ['张三', '李四', '张三'],
      vicePresidentNames: ['张兰英', '陈伟'],
      needPresidentApproval: true,
      presidentNames: ['王院长'],
    });
    expect(flow.deputyLeaderNames).toEqual(['侯阳青', '蒋伟杰']);
    expect(flow.deputyLeaderName).toBe('侯阳青、蒋伟杰');
    expect(flow.countersignNames).toEqual(['张三', '李四']);
    expect(flow.vicePresidentNames).toEqual(['张兰英', '陈伟']);

    // 6. 验证旧版数据库（无 oaConfirmPolicyMigrated 且 oa='L2_conditional'）加载时自动迁移到 L3_confirm
    const legacyDir = makeTmpDir();
    fs.writeFileSync(
      path.join(legacyDir, 'fvti-oa-db.json'),
      JSON.stringify({
        version: 1,
        settings: {
          stageSubmitPolicy: {
            oa: 'L2_conditional',
            procurement: 'L2_conditional',
            asset: 'L1_silent',
            acceptance: 'L1_silent',
            finance: 'L3_confirm',
          },
        },
        cases: [],
        attachments: [],
        learnedRules: [],
        learnedMappings: [],
        logs: [],
      }),
      'utf8'
    );
    const migratedDb = new LocalDb(legacyDir);
    expect(migratedDb.getSettings().stageSubmitPolicy.oa).toBe('L3_confirm');
    expect(migratedDb.getSettings().autoPollEnabled).toBe(true);
    expect(migratedDb.getSettings().pollApprovalMinutes).toBe(1);
  });

  it('v1.0.4 历史人员与表单字段记忆、误拼项一键清理，以及老配置 20 分钟自动巡检迁移至 1 分钟不间断巡检', () => {
    const dir = makeTmpDir();
    // 构造旧版 DB（pollApprovalMinutes=20，无 autoPollMigrated）
    fs.writeFileSync(
      path.join(dir, 'fvti-oa-db.json'),
      JSON.stringify({
        version: 1,
        oaConfirmPolicyMigrated: true,
        settings: {
          pollApprovalMinutes: 20,
        },
        cases: [],
        attachments: [],
        learnedRules: [],
        learnedMappings: [],
        logs: [],
      }),
      'utf8'
    );

    const db = new LocalDb(dir);
    expect(db.getSettings().autoPollEnabled).toBe(true);
    expect(db.getSettings().pollApprovalMinutes).toBe(1);

    // 1. 自动记录 OA 各岗位与经费/供应商历史
    db.recordOaFlowHistory(
      {
        deputyLeaderName: '侯阳青',
        deptHeadName: '陈洁',
        countersignNames: ['陈洁彭胜敏', '陈洁', '彭胜敏'],
        countersignName: '陈洁彭胜敏、陈洁、彭胜敏',
        vicePresidentNames: ['张兰英', '陈伟'],
        vicePresidentName: '张兰英、陈伟',
        skipDeputyLeader: false,
        skipCountersign: false,
        needPresidentApproval: false,
        needSecretaryApproval: false,
      },
      {
        fundingSource: '学院实训专项经费',
        supplierName: '福州智联科技有限公司',
      }
    );

    const mem1 = db.getMemoryProfile();
    expect(mem1.oaHistory?.deputyLeaders).toContain('侯阳青');
    expect(mem1.oaHistory?.deptHeads).toContain('陈洁');
    expect(mem1.oaHistory?.countersigners).toEqual(expect.arrayContaining(['陈洁彭胜敏', '陈洁', '彭胜敏']));
    expect(mem1.oaHistory?.vicePresidents).toEqual(expect.arrayContaining(['张兰英', '陈伟']));
    expect(mem1.fundingSourcesHistory).toContain('学院实训专项经费');
    expect(mem1.supplierNamesHistory).toContain('福州智联科技有限公司');

    // 2. 一键删除误拼历史项「陈洁彭胜敏」
    const mem2 = db.removeMemoryHistoryItem('countersigners', '陈洁彭胜敏');
    expect(mem2.oaHistory?.countersigners).not.toContain('陈洁彭胜敏');
    expect(mem2.oaHistory?.countersigners).toEqual(expect.arrayContaining(['陈洁', '彭胜敏']));

    // 3. 删除常用资金渠道历史项
    const mem3 = db.removeMemoryHistoryItem('fundingSources', '学院实训专项经费');
    expect(mem3.fundingSourcesHistory).not.toContain('学院实训专项经费');
  });

  it('v1.0.5 加签人员历史记录清理与桌面软件意外关闭重启后 running 断点自动恢复', () => {
    const dir = makeTmpDir();
    const db1 = new LocalDb(dir);

    // 1. 记录加签人员历史并清理误录项
    db1.recordOaFlowHistory({
      deputyLeaderName: '侯阳青',
      deptHeadName: '林风人',
      addSignNames: ['李晋', '误录人'],
      addSignName: '李晋、误录人',
      countersignNames: ['陈洁', '彭胜敏'],
      countersignName: '陈洁、彭胜敏',
      skipDeputyLeader: false,
      skipCountersign: false,
      vicePresidentNames: ['张兰英'],
      vicePresidentName: '张兰英',
      needPresidentApproval: false,
      needSecretaryApproval: false,
    });
    expect(db1.getMemoryProfile().oaHistory?.addSigners).toEqual(expect.arrayContaining(['李晋', '误录人']));
    const cleaned = db1.removeMemoryHistoryItem('addSigners', '误录人');
    expect(cleaned.oaHistory?.addSigners).toEqual(['李晋']);

    // 2. 模拟软件运行中途被强关（OA 已确认发出但 stageStatus.oa 停在 running；另一个未发出事项也停在 running）
    const sentCase = createEmptyCase({
      projectName: '已发OA断点测试',
      oaSentConfirmed: true,
      oaCurrentApprover: '侯阳青',
      stageStatus: {
        oa: 'running',
        procurement: 'pending',
        acceptance: 'pending',
        asset: 'pending',
        finance: 'pending',
      },
    });
    const unsentCase = createEmptyCase({
      projectName: '未发OA中断测试',
      stageStatus: {
        oa: 'running',
        procurement: 'pending',
        acceptance: 'pending',
        asset: 'pending',
        finance: 'pending',
      },
    });
    db1.upsertCase(sentCase);
    db1.upsertCase(unsentCase);

    // 3. 模拟用户手动重新打开桌面软件（重新实例化 LocalDb）：已发事项恢复为 awaiting_approval，未发事项恢复为 pending！
    const db2 = new LocalDb(dir);
    expect(db2.getCase(sentCase.id)?.stageStatus.oa).toBe('awaiting_approval');
    expect(db2.getCase(unsentCase.id)?.stageStatus.oa).toBe('pending');
  });
});
