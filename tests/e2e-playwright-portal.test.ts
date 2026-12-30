import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkflowOrchestrator } from '../electron/engine/orchestrator';
import { PageAgent } from '../electron/engine/pageAgent';
import { SessionManager } from '../electron/engine/sessionManager';
import { LlmTransport, QwenClient, VisualMarkElement } from '../electron/llm/qwenClient';
import { ArchiveManager } from '../electron/store/archiveManager';
import { LocalDb } from '../electron/store/localDb';
import { SecretStore } from '../electron/store/secretStore';
import { createEmptyCase } from '../packages/core';

/**
 * 端到端 Playwright 真实 Chrome 仿真测试：
 * 模拟校内 WebVPN 统一登录 → 信息门户点击图标进入 OA / 采购 / 资产 / 财务 →
 * 中途强制制造“无操作超时掉线”验证自动重登自愈 → 静默 CDP printToPDF 归档 →
 * 动态 *价税合计防写校验码护栏 → Track 2 AI 自感知填报未知字段并沉淀经验库 → L3 报销确认提交。
 */
const oaPrintToolbar = '<div class="print-toolbar"><button onclick="window.print()">打印</button>' +
  ['标题', '发起人', '发起时间', '正文', '附言', '原协同意见', '处理人意见区', '转发意见', '流程日志']
    .map((label) => '<label><input type="checkbox">' + label + '</label>').join('') + '</div>';

describe('4. Playwright 真实 Chrome 全链路五系统仿真与掉线自愈 E2E 测试', () => {
  let server: http.Server;
  let baseUrl = '';
  let sessionValid = false;
  let loginCount = 0;
  let oaSubmittedTitle = '', oaSubmittedBody = '';
  let procSubmittedProject = '';
  let procUploadedExcelName = '';
  let assetSubmittedName = '';
  let assetContractChoice = '';
  let financeVerifyCodeValue = '';
  let financeTotalAmountValue = '';
  let financeStep4Count = 0;
  let financeSubmitted = false;
  let financeUnknownFieldValue = '';

  let tmpDir = '';
  let sessionManager: SessionManager;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-oa-e2e-'));

    server = http.createServer((req, res) => {
      const url = req.url || '/';

      if (url === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>校内统一身份认证</title></head><body>
          <h1>统一身份认证 WebVPN</h1>
          <form method="POST" action="/do-login">
            <input name="username" placeholder="请输入工号" />
            <input type="password" name="password" placeholder="请输入密码" />
            <button type="submit">登 录</button>
          </form>
        </body></html>`);
        return;
      }

      if (url === '/do-login') {
        loginCount++;
        sessionValid = true;
        res.writeHead(302, { Location: '/portal' });
        res.end();
        return;
      }

      // 除登录页外，模拟“无操作一段时间后会话离线”强制跳回 /login
      if (!sessionValid) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }

      if (url === '/portal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>福州职业技术学院信息门户</title></head><body>
          <h1>校内信息门户</h1>
          <div class="apps">
            <a class="portal-card" href="/oa" target="_blank">协同办公</a>
            <a class="portal-card" href="/procurement" target="_blank">采购管理</a>
            <a class="portal-card" href="/asset" target="_blank">资产管理</a>
            <a class="portal-card" href="/finance" target="_blank">网上报账</a>
          </div>
        </body></html>`);
        return;
      }

      if (url === '/oa') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>致远OA</title></head><body>
          <h1>校内请示报告文件传阅单</h1>
          <table>
            <tr><td>拟稿人</td><td>林老师</td><td>拟稿部门</td><td>信息工程学院</td></tr>
            <tr><td>文件标题</td><td><input id="oa_title" /></td></tr>
            <tr><td>正文</td><td><textarea id="oa_body"></textarea></td></tr>
          </table>
          <button id="oa_submit" onclick="
            fetch('/api/oa-submit', {method:'POST', body: JSON.stringify({title: document.getElementById('oa_title').value, body: document.getElementById('oa_body').value})});
            document.getElementById('oa_list').innerHTML = '<tr><td>' + document.getElementById('oa_title').value + '</td><td>已办结</td><td><a href=/oa-print target=_blank>打印表单</a></td></tr>';
          ">发送</button>
          <table id="oa_list"></table>
        </body></html>`);
        return;
      }

      if (url === '/api/oa-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          oaSubmittedTitle = JSON.parse(body || '{}').title || '';
          oaSubmittedBody = JSON.parse(body || '{}').body || '';
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }

      if (url === '/oa-print') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>printForm.jsp</title></head><body>
          <h2>校内请示报告文件传阅单（审批完结）</h2>
          <p>标题：${oaSubmittedTitle}</p>${oaPrintToolbar}<p>${oaSubmittedBody}</p><p>原协同意见：发起人提交</p><p>处理人意见区：领导批示同意。</p>
        </body></html>`);
        return;
      }

      if (url === '/procurement') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>采购管理系统</title></head><body>
          <h1>1万以下直购备案</h1>
          <table>
            <tr><td>*申购单位</td><td><input value="信息工程学院" readonly /></td></tr>
            <tr><td>*联系人</td><td><input value="林老师 13800138000" readonly /></td></tr>
            <tr><td>*项目名称</td><td><input id="p_name" /></td></tr>
            <tr><td>*经费来源</td><td><input id="p_fund" /></td></tr>
            <tr><td>*申购理由</td><td><textarea id="p_reason"></textarea></td></tr>
            <tr><td>*供应商</td><td><input id="p_sup" /></td></tr>
            <tr><td>采购明细导入</td><td><input id="p_excel" type="file" onchange="window._excelName = this.files[0]?.name || ''" /></td></tr>
            <tr><td>相关人员</td><td><input id="p_rev" /></td></tr>
          </table>
          <button onclick="
            fetch('/api/proc-submit', {method:'POST', body: JSON.stringify({name: document.getElementById('p_name').value, excel: window._excelName || ''})});
            document.getElementById('proc_status').innerHTML = '<tr><td>202609180001</td><td>' + document.getElementById('p_name').value + '</td><td>审批通过</td><td><a href=/proc-print target=_blank>打印申请表</a></td></tr>';
          ">提交申请</button>
          <table id="proc_status"></table>
          <hr/>
          <h2>采购验收入库</h2>
          <table>
            <tr><td>*验收时间</td><td><input id="acc_date" /></td></tr>
            <tr><td>*验收报告</td><td><input id="acc_file" type="file" /></td></tr>
          </table>
          <button onclick="fetch('/api/accept', {method:'POST'}).then(r=>r.text()).then(receipt=>{
            document.getElementById('acc_done').innerHTML = receipt + '<a href=/acc-notice target=_blank>打印办结通知书</a>';
          })">提交验收</button>
          <div id="acc_done"></div>
        </body></html>`);
        return;
      }

      if (url === '/api/proc-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          procSubmittedProject = parsed.name || '';
          procUploadedExcelName = parsed.excel || '';
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }

      if (url === '/api/accept' && req.method === 'POST') {
        res.end('验收成功 202609180001');
        return;
      }

      if (url === '/proc-print' || url === '/acc-notice') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><h2>${url === '/proc-print' ? '采购申请表' : '采购办结通知书'}</h2><p>项目：${procSubmittedProject}</p><p>追踪号 202609180001</p></body></html>`);
        return;
      }

      if (url === '/asset') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>普诺迪资产综合管理系统</title></head><body>
          <h1>低值耐用品登记</h1>
          <table>
            <tr><td>*台件</td><td><input id="a_qty" /></td></tr>
            <tr><td>*资产名称</td><td><input id="a_name" /></td></tr>
            <tr><td>*单价(元)</td><td><input id="a_price" /></td></tr>
            <tr><td>*金额(元)</td><td><input id="a_total" /></td></tr>
            <tr><td>*厂家</td><td><input id="a_maker" /></td></tr>
            <tr><td>*取得日期</td><td><input id="a_date" /></td></tr>
            <tr><td>*保修期限</td><td><input id="a_warranty" /></td></tr>
            <tr><td>*发票号</td><td><input id="a_inv" /></td></tr>
            <tr><td>*是否有合同</td><td><select id="a_contract"><option value="">请选择</option><option value="是">是</option><option value="否">否</option></select></td></tr>
            <tr><td>*发票图片</td><td><input id="a_inv_file" type="file" /></td></tr>
          </table>
          <button onclick="
            fetch('/api/asset-submit', {method:'POST', body: JSON.stringify({name: document.getElementById('a_name').value, contract: document.getElementById('a_contract').value})});
            document.getElementById('a_no').textContent = '入库单号：DD2026091801 物资：' + document.getElementById('a_name').value
              + ' 数量：' + document.getElementById('a_qty').value + ' 金额：' + document.getElementById('a_total').value;
          ">提交入库</button>
          <div id="a_no"></div>
        </body></html>`);
        return;
      }

      if (url === '/api/asset-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          assetSubmittedName = parsed.name || '';
          assetContractChoice = parsed.contract || '';
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }

      if (url === '/finance') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>神州浩天网上自助报账平台</title></head><body>
          <h1>日常报销 YB2026091800088</h1>
          <table>
            <tr><td>委托业务费</td><td><input id="f_sum" /></td><td><input id="f_pages" /></td><td><input id="f_amt" /></td></tr>
          </table>
          <div id="tax_box">
            <div><label for="f_invno">发票号码</label><input id="f_invno" oninput="
              if (this.value.length === 20) {
                setTimeout(() => {
                  document.getElementById('dyn_slot').innerHTML = '<label for=f_tax_total>*价税合计</label><input id=f_tax_total />';
                }, 150);
              }
            " /></div>
            <div><label for="f_invdate">开票日期</label><input id="f_invdate" /></div>
            <div><label for="f_verify">校验码</label><input id="f_verify" /></div>
            <div id="dyn_slot"></div>
            <div><label for="f_budget_code">*经费项目预算编码</label><input id="f_budget_code" required /></div>
            <div><label>税票原件</label><input id="f_inv_up" type="file" /></div>
            <button onclick="fetch('/api/invoice-bind', {method:'POST',body:document.getElementById('f_invno').value})
              .then(r=>r.text()).then(t=>document.getElementById('bound').textContent=t)">查验并绑定</button>
            <div id="bound"></div>
            <div><label>报销佐证附件</label><input id="f_att_up" type="file" multiple onchange="
              window._step4Count = this.files.length;
              fetch('/api/attachments', {method:'POST',body:JSON.stringify(Array.from(this.files,f=>f.name))})
                .then(r=>r.json()).then(names=>document.getElementById('uploaded').innerText=names.map(n=>'已上传 '+n).join('\\n'))" /></div>
            <div id="uploaded"></div>
          </div>
          <button onclick="
            fetch('/api/finance-submit', {
              method:'POST',
              body: JSON.stringify({
                verify: document.getElementById('f_verify').value,
                taxTotal: document.getElementById('f_tax_total')?.value || '',
                step4Count: window._step4Count || 0,
                budgetCode: document.getElementById('f_budget_code').value
              })
            });
          ">正式提交</button>
        </body></html>`);
        return;
      }

      if (url === '/api/invoice-bind' || url === '/api/attachments') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => res.end(url === '/api/invoice-bind' ? body + ' 查验通过 已绑定' : body));
        return;
      }

      if (url === '/api/finance-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          financeVerifyCodeValue = parsed.verify || '';
          financeTotalAmountValue = parsed.taxTotal || '';
          financeStep4Count = parsed.step4Count || 0;
          financeUnknownFieldValue = parsed.budgetCode || '';
          financeSubmitted = true;
          res.writeHead(200);
          res.end('YB2026091800088 报销单已提交');
        });
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await sessionManager?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('完整跑通：统一登录 → OA静默提交与导出PDF → 模拟离线掉线自愈 → 采购上传Excel → 资产入库 → 验收 → 财务L3核对提交 & AI经验沉淀', async () => {
    const db = new LocalDb(tmpDir, path.join(tmpDir, '校内事项归档'));
    const secrets = new SecretStore(tmpDir);
    db.updateSettings({
      ssoLoginUrl: `${baseUrl}/login`,
      ssoUsername: '2026001',
      headlessMode: true,
      stageSubmitPolicy: {
        oa: 'L2_conditional',
        procurement: 'L2_conditional',
        asset: 'L1_silent',
        acceptance: 'L1_silent',
        finance: 'L3_confirm',
      },
    });
    secrets.setSecret('ssoPassword', 'fvti-pass-123');
    secrets.setSecret('llmApiKey', 'sk-mock-qwen');

    const archive = new ArchiveManager(db, {
      templatesDir: path.resolve('packages/core/templates'),
      pdfJsDir: path.resolve('public/pdfjs'),
    });

    // 模拟通义千问客户端：在财务页遇到未知必填项「*经费项目预算编码」时输出高置信度 AI 动作并沉淀经验库
    const qwen = new QwenClient(
      () => ({ llm: db.getSettings().llm, apiKey: secrets.getSecret('llmApiKey') }),
      {
        async chat(params) {
          const prompt = JSON.stringify(params.messages);
          if (prompt.includes('需求解析专家')) {
            return JSON.stringify({
              projectName: '信息工程学院实训耗材采购',
              shortName: '实训耗材采购',
              isOwnDeptFunding: false,
              fundingSource: '学校实验实训中心实训经费',
              applyReason: '保障本学期实验实训耗材供应',
              projectUsage: '教学',
              oaTitle: '信息工程学院关于实训耗材采购的请示报告',
              oaBody: '各位领导：拟采购实训硒鼓4个，预算1200元，拟从学校实验实训中心实训经费中列支。妥否，请批示。',
              supplierName: '福州文汇有限公司',
              items: [
                {
                  name: '实训打印硒鼓',
                  itemKind: 'goods',
                  goodsSubType: 'general',
                  unitPrice: 300,
                  quantity: 4,
                  brand: '惠普',
                  spec: 'CC388A',
                  techParams: '原装',
                  unit: '个',
                },
              ],
              missingQuestions: [],
              aiSummary: '已解析 1 条低值耐用品明细（总额 ¥1200）',
            });
          }
          // PageAgent Track 2 响应未知必填项
          return JSON.stringify({
            actions: [
              {
                fieldId: 'f_unknown',
                label: '*经费项目预算编码',
                action: 'fill',
                value: 'YS-2026-204',
                confidence: 'high',
                reason: '结合信息工程学院项目编码规则自动填入',
                learnableMapping: { valueSource: 'fixed', fixedValue: 'YS-2026-204' },
              },
            ],
            questionsForUser: [],
          });
        },
      }
    );

    sessionManager = new SessionManager(db, secrets);
    const pageAgent = new PageAgent(db, qwen);
    const orchestrator = new WorkflowOrchestrator(db, archive, qwen, sessionManager, pageAgent);

    // 1. 新人一句话发起事项
    const created = await orchestrator.createCaseFromIntake({
      userRequest: '用实训中心经费给实训室买4个打印硒鼓，每个300元',
      fundingChannelText: '学校实验实训中心实训经费',
      isOwnDeptFunding: false,
    });
    const caseId = created.caseData.id;
    expect(created.plan.needOa).toBe(true);
    expect(created.plan.needFastAcceptanceDoc).toBe(false); // 5万以下无固资免纸质快速验收单
    expect(created.plan.financeEntry).toBe('日常报销');

    // 2. 自动推进环节一：致远 OA（自动通过 /login → /portal 点击「协同办公」→ 填表并静默提交）
    const oaRes = await orchestrator.advanceCase(caseId);
    expect(oaRes.result.outcome).toBe('submitted_awaiting_approval');
    expect(oaSubmittedTitle).toContain('实训耗材采购');
    expect(loginCount).toBe(1);

    // 后台审批巡检：检测到 OA 已办结 → 静默 CDP printToPDF 导出并规范命名归档
    const poll1 = await orchestrator.pollAllWaitingApprovals();
    expect(poll1.advanced).toContain(caseId);
    const oaPdf = db.listAttachments(caseId).find((a) => a.kind === 'oa_approval_pdf');
    expect(oaPdf).toBeDefined();
    expect(oaPdf!.fileName).toBe('实训耗材采购请示审批单.pdf');
    expect(fs.existsSync(oaPdf!.localPath)).toBe(true);

    // 3. 【关键测试】人为触发“无操作会话离线”，验证推进采购时自动检测掉线并静默重登自愈！
    sessionValid = false;
    const procRes = await orchestrator.advanceCase(caseId);
    expect(procRes.result.outcome).toBe('submitted_awaiting_approval');
    expect(loginCount).toBeGreaterThanOrEqual(2); // 证明自动触发了掉线重登
    expect(procSubmittedProject).toBe('信息工程学院实训耗材采购');
    expect(procUploadedExcelName).toContain('采购明细导入.xlsx');

    // 巡检采购审批通过 → 静默导出《采购申请表.pdf》并采集追踪号
    const poll2 = await orchestrator.pollAllWaitingApprovals();
    expect(poll2.advanced).toContain(caseId);
    expect(db.getCase(caseId)?.procurementTrackingNo).toBe('202609180001');

    // 4. 推进环节四（先入库再验收）：先提示缺少电子发票 → 导入一份模拟电子发票后自动完成入库！
    const assetWait = await orchestrator.advanceCase(caseId);
    expect(assetWait.result.outcome).toBe('needs_offline_files');

    // 模拟经办人拖入电子发票并写入解析结果
    const fakePdfPath = path.join(tmpDir, 'demo_invoice.pdf');
    const invoicePage = await (await sessionManager.ensureBrowser()).newPage();
    await invoicePage.setContent('<p>电子发票 24352000000987654321</p>');
    fs.writeFileSync(fakePdfPath, await invoicePage.pdf());
    await invoicePage.close();
    const cNow = db.getCase(caseId)!;
    cNow.invoices.push({
      id: 'inv_e2e_1',
      invoiceNumber: '24352000000987654321',
      issueDate: '2026-09-18',
      sellerName: '福州文汇有限公司',
      sellerBankName: '中国银行福州分行',
      sellerBankAccount: '6222021234567890',
      totalAmount: 1200,
    });
    db.upsertCase(cNow);
    await archive.saveBufferToArchive(cNow, 'invoice_original', fs.readFileSync(fakePdfPath), {
      invoiceLast6: '654321',
    });

    const assetDone = await orchestrator.advanceCase(caseId);
    expect(assetDone.result.outcome).toBe('completed');
    expect(assetSubmittedName).toBe('实训打印硒鼓');
    expect(assetContractChoice).toBe('否');
    expect(db.getCase(caseId)?.assetEntryNos).toContain('DD2026091801');

    // 5. 推进环节三（采购验收）：自动拿《低值品入库单.pdf》视同快速验收单提交并导出《办结通知书.pdf》
    const accDone = await orchestrator.advanceCase(caseId);
    expect(accDone.result.outcome).toBe('completed');
    expect(db.listAttachments(caseId).some((a) => a.kind === 'completion_notice_pdf')).toBe(true);

    // 6. 推进环节五（财务报销）：L3 高风险默认停在提交前核对卡，且 Track 2 AI 补填了未知字段并沉淀经验库
    const finGate = await orchestrator.advanceCase(caseId);
    expect(finGate.result.outcome).toBe('needs_submit_confirm');
    expect(db.getCase(caseId)?.financeBizNo).toBe('YB2026091800088');
    expect(db.listLearnedMappings('finance').some((m) => m.labelText === '经费项目预算编码')).toBe(true);

    // 用户点击「核对无误，由机器人正式提交」→ 完成闭环，并验证校验码未被误填、价税合计已填、非发票附件批量上传
    const finDone = await orchestrator.advanceCase(caseId, { forceSubmitCurrentStage: true });
    expect(finDone.result.outcome).toBe('completed');
    expect(financeSubmitted).toBe(true);
    expect(financeVerifyCodeValue).toBe(''); // 绝不污染校验码！
    expect(financeTotalAmountValue).toBe('1200'); // 动态 *价税合计准确填写！
    expect(financeUnknownFieldValue).toBe('YS-2026-204'); // AI 自动填报未知必填项！
    expect(financeStep4Count).toBeGreaterThanOrEqual(3); // OA单 + 采购申请表 + 入库单 + 办结通知书（不含发票）
  }, 60000);

  it('精准识别异步渲染的「统一身份认证」页面（请输入学号/工号 + 请输入密码 + 校验码不区分大小写），填完账密并引导人工输校验码', async () => {
    let capturedUser = '';
    let capturedPass = '';
    const spaServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>统一身份认证</title></head><body>
        <div id="app">加载中...</div>
        <script>
          setTimeout(() => {
            document.getElementById('app').innerHTML = \`
              <h1>统一身份认证</h1>
              <input id="u" type="text" placeholder="请输入学号/工号" />
              <input id="p" type="password" placeholder="请输入密码" />
              <input id="c" type="text" placeholder="校验码不区分大小写" />
              <button type="button">登 录</button>
              <div>企业微信扫码</div>
            \`;
          }, 700);
        </script>
      </body></html>`);
    });

    await new Promise<void>((resolve) => spaServer.listen(0, '127.0.0.1', () => resolve()));
    const spaAddr = spaServer.address();
    const spaUrl = spaAddr && typeof spaAddr === 'object' ? `http://127.0.0.1:${spaAddr.port}/login` : '';

    const spaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-sso-spa-'));
    const spaDb = new LocalDb(spaDir);
    const spaSecrets = new SecretStore(spaDir);
    spaDb.updateSettings({ ssoLoginUrl: spaUrl, ssoUsername: '2026099', headlessMode: true });
    spaSecrets.setSecret('ssoPassword', 'MyRealPass#88');

    const spaSession = new SessionManager(spaDb, spaSecrets);
    try {
      const res = await spaSession.ensurePortalLoggedIn();
      expect(res.ok).toBe(false);
      expect(res.needsCaptcha).toBe(true);
      expect(res.message).toContain('图形校验码');
      expect(res.page).toBeDefined();
      capturedUser = await res.page!.locator('#u').inputValue();
      capturedPass = await res.page!.locator('#p').inputValue();
      expect(capturedUser).toBe('2026099');
      expect(capturedPass).toBe('MyRealPass#88');
    } finally {
      await spaSession.close();
      await new Promise<void>((resolve) => spaServer.close(() => resolve()));
      fs.rmSync(spaDir, { recursive: true, force: true });
    }
  }, 30000);

  it('真实致远 OA 多弹窗全链路：我的模板打开独立弹窗 → 上传工作簿附件 → 正文全文无截断 L3 核对微调 → 切回主窗口仍能自动识别并切回弹窗发送 → 自动选审批人分支 → 巡检已结束并捕获 printForm.jsp 导出 PDF', async () => {
    let sentPayload: { title: string; body: string; attachments: string[]; approver: string } | null = null;
    const seeyonServer = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      if (reqUrl === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>统一身份认证</title></head><body>
          <form method="POST" action="/do-login">
            <input name="username" placeholder="请输入学号/工号" />
            <input type="password" name="password" placeholder="请输入密码" />
            <button type="submit">登 录</button>
          </form>
        </body></html>`);
        return;
      }

      if (reqUrl === '/do-login') {
        res.writeHead(302, { Location: '/portal' });
        res.end();
        return;
      }

      if (reqUrl === '/portal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>信息门户</title></head><body>
          <a href="/seeyon/main.do?method=main" target="_blank">协同办公</a>
        </body></html>`);
        return;
      }

      if (reqUrl.startsWith('/seeyon/main.do')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>致远OA协同办公</title></head><body>
          <nav><span>协同工作</span> <a href="#" onclick="document.getElementById('sent_iframe').src='/seeyon/sent-list'">已发事项</a> <span>待办工作</span></nav>
          <section class="my-templates">
            <h3>我的模板</h3>
            <ul>
              <li><span onclick="window.open('/seeyon/collaboration/collaboration.do?method=newColl&from=templateNewColl&templateId=-813867643720654668', '_blank')">请示报告文件传阅单</span></li>
            </ul>
          </section>
          <iframe id="sent_iframe" src="/seeyon/sent-list" style="width:100%;height:260px;"></iframe>
        </body></html>`);
        return;
      }

      if (reqUrl === '/seeyon/sent-list') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const rowHtml = sentPayload
          ? `<tr><td><a href="#" onclick="window.open('/seeyon/collaboration/collaboration.do?method=detail', '_blank')">${sentPayload.title}</a></td><td>已结束</td></tr>`
          : '';
        res.end(`<!doctype html><html><body>
          <h4>已发事项</h4>
          <table><thead><tr><th>标题</th><th>当前待办人</th></tr></thead><tbody>${rowHtml}</tbody></table>
        </body></html>`);
        return;
      }

      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=newColl')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>请示报告文件传阅单</title></head><body>
          <div class="toolbar">
            <button id="btn_send" type="button" onclick="document.getElementById('branch_dialog').style.display='block'">发送</button>
            <button type="button">保存待发</button>
            <button type="button" onclick="document.getElementById('hidden_att_input').click()">上传附件(最大100M)</button>
            <input id="hidden_att_input" type="file" multiple style="display:none" onchange="
              window._uploaded = window._uploaded || [];
              for (const f of this.files) { window._uploaded.push(f.name); }
              document.getElementById('att_list').innerText = window._uploaded.join('、');
            " />
          </div>
          <h2>校内请示报告文件传阅单</h2>
          <table>
            <tr><td>拟稿人</td><td>陈老师</td><td>拟稿部门</td><td>信息工程学院</td></tr>
            <tr><td>文件标题</td><td colspan="3"><input id="oa_title" /></td></tr>
            <tr><td>正文</td><td colspan="3"><textarea id="oa_body"></textarea></td></tr>
            <tr><td>附件</td><td colspan="3"><div id="att_list"></div></td></tr>
          </table>
          <div id="branch_dialog" role="dialog" style="display:none; border:1px solid #333; padding:12px;">
            <h4>请选择下一环节审批人员</h4>
            <label><input type="radio" name="approver" value="丁仁杰" /> 丁仁杰（部门主管副职）</label>
            <label><input type="radio" name="approver" value="空节点" /> 空节点</label>
            <button id="confirm_branch" type="button" onclick="
              const checked = document.querySelector('input[name=approver]:checked');
              fetch('/api/seeyon-send', {
                method: 'POST',
                body: JSON.stringify({
                  title: document.getElementById('oa_title').value,
                  body: document.getElementById('oa_body').value,
                  attachments: window._uploaded || [],
                  approver: checked ? checked.value : ''
                })
              }).then(() => {
                document.getElementById('branch_dialog').style.display = 'none';
                document.getElementById('send_ok').textContent = '已发送';
              });
            ">确定</button>
          </div>
          <div id="send_ok"></div>
        </body></html>`);
        return;
      }

      if (reqUrl === '/api/seeyon-send') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          sentPayload = JSON.parse(body || '{}');
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }

      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=detail')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>事项详情</title></head><body>
          <h2>校内请示报告文件传阅单</h2>
          <p>${sentPayload?.title || ''}</p>
          <button type="button" onclick="window.open('/seeyon/printForm.jsp', '_blank')">打印</button>
        </body></html>`);
        return;
      }

      if (reqUrl === '/seeyon/printForm.jsp') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>printForm.jsp</title></head><body>
          <h2>校内请示报告文件传阅单（已结束）</h2>
          <p>标题：${sentPayload?.title || ''}</p>
          ${oaPrintToolbar}<p>${sentPayload?.body}</p><p>原协同意见：发起人提交</p><p>处理人意见区：${sentPayload?.approver || ''} 同意</p>
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => seeyonServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = seeyonServer.address();
    const sUrl = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const sDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-seeyon-popup-'));
    const sDb = new LocalDb(sDir, path.join(sDir, '归档'));
    const sSecrets = new SecretStore(sDir);
    sDb.updateSettings({
      ssoLoginUrl: `${sUrl}/login`,
      ssoUsername: '2026008',
      headlessMode: true,
    });
    sSecrets.setSecret('ssoPassword', 'pass123');

    const sArchive = new ArchiveManager(sDb, {
      templatesDir: path.resolve('packages/core/templates'),
      pdfJsDir: path.resolve('public/pdfjs'),
    });
    const sQwen = new QwenClient(() => ({ llm: sDb.getSettings().llm, apiKey: '' }));
    const sSession = new SessionManager(sDb, sSecrets);
    const sAgent = new PageAgent(sDb, sQwen);
    const sOrch = new WorkflowOrchestrator(sDb, sArchive, sQwen, sSession, sAgent);

    const longBody =
      '各位领导：\n为保障信息工程学院本学期网络安全实训课程顺利开展，现拟购置实训室交换机及相关布线耗材一批。本次采购明细已随附《采购明细表》，合计预算 4400.00 元，拟从学校实验实训中心实训条件建设经费中列支。请示事项经学院讨论通过，特此呈报，妥否，请批示。';
    expect(longBody.length).toBeGreaterThan(120);

    // 生成一份真实的 CSV 采购工作簿作为前置附件导入
    const csvPath = path.join(sDir, '工作簿.csv');
    fs.writeFileSync(
      csvPath,
      '物品名称,品牌,规格型号,技术参数,单位,数量,单价\n核心交换机,华为,S5735,24口千兆,台,2,1600\n机柜布线服务,本地,标准施工,含标签整理,项,1,1200\n',
      'utf8'
    );

    try {
      const created = await sOrch.createCaseFromIntake({
        userRequest: '给网络实训室买交换机并做布线服务',
        fundingChannelText: '学校实验实训中心实训条件建设经费',
        isOwnDeptFunding: false,
        attachmentPaths: [csvPath],
        polishedProjectName: '信息工程学院网络实训室设备采购',
        polishedShortName: '网络实训室设备采购',
        polishedOaTitle: '信息工程学院关于网络实训室设备采购的请示报告',
        polishedOaBody: longBody,
        oaFlow: {
          deputyLeaderName: '丁仁杰',
          skipDeputyLeader: false,
          deptHeadName: '王院长',
          countersignName: '',
          skipCountersign: true,
          vicePresidentName: '张兰英',
          needPresidentApproval: false,
          needSecretaryApproval: false,
        },
      });
      const cid = created.caseData.id;
      expect(created.caseData.oaFlow?.deputyLeaderName).toBe('丁仁杰');

      // 1. 首次推进 OA：默认 L3_confirm，应自动点击「我的模板 → 请示报告文件传阅单」打开弹窗、填表、通过按钮上传附件，并停在全文核对卡！
      const step1 = await sOrch.advanceCase(cid);
      expect(step1.result.outcome).toBe('needs_submit_confirm');
      expect(sentPayload).toBeNull(); // 核对前绝未发送！
      const sum = step1.caseData.pendingInteraction?.submitSummary;
      expect(sum?.oaFullBody).toBe(longBody); // 正文全文完整无截断！
      expect(sum?.oaFlow?.deputyLeaderName).toBe('丁仁杰');
      expect(sum?.attachments.some((n) => n.includes('采购明细表'))).toBe(true);

      // 2. 模拟焦点切回 OA 主窗口（而非弹窗），且经办人在核对卡微调正文后正式提交
      const mainWindow = await sSession.findBestWindow({ urlPatterns: ['seeyon/main.do'] });
      expect(mainWindow).not.toBeNull();
      await mainWindow!.bringToFront();

      const editedBody = longBody + '\n（补充：急需下周一投入教学使用。）';
      const step2 = await sOrch.advanceCase(cid, {
        forceSubmitCurrentStage: true,
        oaSubmitEdits: {
          oaBody: editedBody,
          oaFlow: {
            deputyLeaderName: '丁仁杰',
            skipDeputyLeader: false,
            deptHeadName: '王院长',
            countersignName: '',
            skipCountersign: true,
            vicePresidentName: '张兰英',
            needPresidentApproval: false,
            needSecretaryApproval: false,
          },
        },
      });
      expect(step2.result.outcome).toBe('submitted_awaiting_approval');
      expect(sentPayload).not.toBeNull();
      expect(sentPayload!.body).toBe(editedBody);
      expect(sentPayload!.approver).toBe('丁仁杰');
      expect(sentPayload!.attachments.length).toBe(1); // 不重复上传！
      expect(sentPayload!.attachments[0]).toContain('采购明细表');

      // 3. 巡检已发事项（iframe 中显示「已结束」）→ 捕获详情与 printForm.jsp 弹窗并导出 PDF
      const poll = await sOrch.pollAllWaitingApprovals();
      expect(poll.advanced).toContain(cid);
      const oaPdf = sDb.listAttachments(cid).find((a) => a.kind === 'oa_approval_pdf');
      expect(oaPdf).toBeDefined();
      expect(fs.existsSync(oaPdf!.localPath)).toBe(true);
    } finally {
      await sSession.close();
      await new Promise<void>((resolve) => seeyonServer.close(() => resolve()));
      fs.rmSync(sDir, { recursive: true, force: true });
    }
  }, 45000);

  it('致远 A8 真实两级「选择节点执行人（分支复选框 + 点击此处选择人员 → 备选项/已选项双栏穿梭框）」多人并列自动勾选推送 + 严防误传 API Key CSV + 返回修改事项闭环', async () => {
    let pushedResult: { title: string; executors: string[]; skippedEmpty: boolean } | null = null;
    const srv = http.createServer((req, res) => {
      const reqUrl = req.url || '/';
      if (reqUrl === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <form method="POST" action="/do-login">
            <input name="username" placeholder="请输入学号/工号" />
            <input type="password" name="password" placeholder="请输入密码" />
            <button type="submit">登 录</button>
          </form>
        </body></html>`);
        return;
      }
      if (reqUrl === '/do-login') {
        res.writeHead(302, { Location: '/portal' });
        res.end();
        return;
      }
      if (reqUrl === '/portal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><a href="/seeyon/main.do?method=main" target="_blank">协同办公</a></body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/main.do')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <div>我的模板</div>
          <span onclick="window.open('/seeyon/collaboration/collaboration.do?method=newColl&from=templateNewColl', '_blank')">请示报告文件传阅单</span>
        </body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=newColl')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>请示报告文件传阅单</title></head><body>
          <div>
            <button id="btn_send" type="button" onclick="document.getElementById('l1_modal').style.display='block'">发送</button>
            <button type="button" onclick="document.getElementById('f_up').click()">上传附件(最大100M)</button>
            <input id="f_up" type="file" style="display:none" onchange="document.getElementById('att_out').innerText = this.files[0]?.name || ''" />
          </div>
          <h2>校内请示报告文件传阅单</h2>
          <table>
            <tr><td>文件标题</td><td><input id="t" /></td></tr>
            <tr><td>正文</td><td><textarea id="b"></textarea></td></tr>
            <tr><td>附件</td><td><div id="att_out"></div></td></tr>
          </table>

          <!-- Level 1: 真实致远 A8 分支和人员选项弹窗 -->
          <div id="l1_modal" role="dialog" style="display:none; z-index:100; position:fixed; inset:40px; background:#fff; border:1px solid #ccc; padding:16px;">
            <h3>选择节点执行人</h3>
            <div><label><input type="checkbox" id="chk_all" /> 全选</label></div>
            <div>分支和人员选项</div>
            <table>
              <tr id="row_deputy">
                <td><input type="checkbox" id="chk_deputy" checked /></td>
                <td>发起者部门主管(副职) [审批] (多人执行) 手动选择分支</td>
                <td>执行人：<input id="pick_trigger" type="text" readonly value="<点击此处选择人员>" onclick="document.getElementById('l2_modal').style.display='block'" /></td>
              </tr>
              <tr id="row_empty">
                <td><input type="checkbox" id="chk_empty" /></td>
                <td>空节点 (单人执行) 手动选择分支</td>
                <td></td>
              </tr>
            </table>
            <button id="l1_ok" type="button" onclick="
              fetch('/api/l1-submit', {
                method:'POST',
                body: JSON.stringify({
                  title: document.getElementById('t').value,
                  executors: window._chosen || [],
                  skippedEmpty: document.getElementById('chk_empty').checked
                })
              }).then(() => {
                document.getElementById('l1_modal').style.display='none';
                document.getElementById('done_flag').innerText='发送成功';
              });
            ">确定</button>
            <button type="button" onclick="document.getElementById('l1_modal').style.display='none'">取消</button>
          </div>

          <!-- Level 2: 真实致远 A8 备选项 / 已选项 双栏穿梭选人弹窗 -->
          <div id="l2_modal" role="dialog" style="display:none; z-index:200; position:fixed; inset:80px; background:#fff; border:2px solid #2563eb; padding:16px;">
            <h3>选择节点执行人</h3>
            <div>人员：<input id="person_search" type="text" /></div>
            <div style="display:flex; gap:12px; align-items:center; margin-top:8px;">
              <div>
                <div>备选项</div>
                <select id="left_candidates" multiple size="6" style="width:260px; height:140px;">
                  <option value="p1">侯阳青(信息工程学院--副院长（二级学院）)</option>
                  <option value="p2">蒋伟杰(信息工程学院--副院长（副科级）)</option>
                  <option value="p3">郑东亮(智能工程学院--学院党总支副书记)</option>
                </select>
              </div>
              <div style="display:flex; flex-direction:column; gap:8px;">
                <button id="btn_move_right" type="button" title="右移" onclick="
                  const left = document.getElementById('left_candidates');
                  const right = document.getElementById('right_selected');
                  for (const opt of Array.from(left.selectedOptions)) {
                    const clone = opt.cloneNode(true);
                    right.appendChild(clone);
                    opt.remove();
                  }
                ">→</button>
                <button id="btn_move_left" type="button" title="左移">←</button>
              </div>
              <div>
                <div>已选项</div>
                <select id="right_selected" multiple size="6" style="width:260px; height:140px;"></select>
              </div>
            </div>
            <div style="margin-top:10px;">
              <button id="l2_ok" type="button" onclick="
                const right = document.getElementById('right_selected');
                const names = Array.from(right.options).map(o => o.text);
                window._chosen = names;
                document.getElementById('pick_trigger').value = names.join('、');
                document.getElementById('l2_modal').style.display='none';
              ">确定</button>
              <button type="button" onclick="document.getElementById('l2_modal').style.display='none'">取消</button>
            </div>
          </div>
          <div id="done_flag"></div>
        </body></html>`);
        return;
      }
      if (reqUrl === '/api/l1-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          pushedResult = JSON.parse(body || '{}');
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const base = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-seeyon-l2-'));
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const secrets = new SecretStore(dir);
    db.updateSettings({ ssoLoginUrl: `${base}/login`, ssoUsername: '2026008', headlessMode: true });
    secrets.setSecret('ssoPassword', 'pass123');

    const archive = new ArchiveManager(db, {
      templatesDir: path.resolve('packages/core/templates'),
      pdfJsDir: path.resolve('public/pdfjs'),
    });
    const qwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: '' }));
    const sess = new SessionManager(db, secrets);
    const agent = new PageAgent(db, qwen);
    const orch = new WorkflowOrchestrator(db, archive, qwen, sess, agent);

    // 1. 先验证安全防火墙：误传阿里云 API Key CSV 时必须直接报错拦截！
    const badApiKeyPath = path.join(dir, '默认业务空间-apiKey-9908397.csv');
    fs.writeFileSync(badApiKeyPath, 'id,9908397\napiKey,sk-ws-H.FAKEKEY99999999999999999\n', 'utf8');

    const goodCsvPath = path.join(dir, '采购清单.csv');
    fs.writeFileSync(goodCsvPath, '品名,规格,数量,单位,单价\n手机袋,30格,40,个,50\n', 'utf8');

    try {
      await expect(
        orch.createCaseFromIntake({
          userRequest: '采购实训室手机袋',
          fundingChannelText: '学校专项经费',
          isOwnDeptFunding: false,
          attachmentPaths: [badApiKeyPath],
        })
      ).rejects.toThrow(/安全拦截/);

      // 2. 使用合法采购明细表创建事项，并预设并列两位副职领导「侯阳青、蒋伟杰」
      const created = await orch.createCaseFromIntake({
        userRequest: '采购实训室手机袋',
        fundingChannelText: '学校专项经费',
        isOwnDeptFunding: false,
        attachmentPaths: [goodCsvPath],
        oaFlow: {
          deputyLeaderNames: ['侯阳青'],
          deputyLeaderName: '侯阳青',
          skipDeputyLeader: false,
          deptHeadNames: ['王院长'],
          deptHeadName: '王院长',
          countersignNames: ['会签甲', '会签乙'],
          countersignName: '会签甲、会签乙',
          skipCountersign: false,
          vicePresidentNames: ['张兰英', '陈伟'],
          vicePresidentName: '张兰英、陈伟',
          needPresidentApproval: false,
          needSecretaryApproval: false,
        },
      });
      const cid = created.caseData.id;

      // 3. 验证「返回上一层修改事项信息」：新增第二位并列副职领导「蒋伟杰」
      await orch.updateCaseBasics(cid, {
        oaFlow: {
          ...created.caseData.oaFlow!,
          deputyLeaderNames: ['侯阳青', '蒋伟杰'],
          deputyLeaderName: '侯阳青、蒋伟杰',
        },
      });

      // 4. 首次推进 OA：默认 L3 暂停审核内容与附件（含 localPath 供点击打开复核），此时绝未发送！
      const review = await orch.advanceCase(cid);
      expect(review.result.outcome).toBe('needs_submit_confirm');
      expect(pushedResult).toBeNull();
      expect(review.caseData.pendingInteraction?.submitSummary?.attachmentItems?.[0]?.localPath).toBeTruthy();

      // 5. 审核确认后正式发送：自动点发送 → Level 1 勾「部门主管(副职)」点「<点击此处选择人员>」→ Level 2 双栏穿梭框同时选入「侯阳青」和「蒋伟杰」→ 点两级「确定」推送！
      const sent = await orch.advanceCase(cid, { forceSubmitCurrentStage: true });
      expect(sent.result.outcome).toBe('submitted_awaiting_approval');
      expect(pushedResult).not.toBeNull();
      expect(pushedResult!.skippedEmpty).toBe(false);
      expect(pushedResult!.executors.length).toBe(2);
      expect(pushedResult!.executors.some((e) => e.includes('侯阳青'))).toBe(true);
      expect(pushedResult!.executors.some((e) => e.includes('蒋伟杰'))).toBe(true);
    } finally {
      await sess.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 45000);

  it('v1.0.4 致远 OA 发送后弹窗立即 window.close() 绝不误报受阻 + 实时回读已发事项待办人 + 误关 OA 窗口自动重开聚焦 + 检测「我的工作→待办工作」回流并自动并列推送会签岗 + 关键信息并列多选写回 oaFlow', async () => {
    let phase: 'draft' | 'at_deputy' | 'returned_to_me' | 'at_countersign' | 'finished' = 'draft';
    let sentTitle = '', sentBody = '';
    let sentDeputy: string[] = [];
    let routedCountersigners: string[] = [];

    const srv = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      if (reqUrl === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <form method="POST" action="/do-login">
            <input name="username" placeholder="请输入学号/工号" />
            <input type="password" name="password" placeholder="请输入密码" />
            <button type="submit">登 录</button>
          </form>
        </body></html>`);
        return;
      }
      if (reqUrl === '/do-login') {
        res.writeHead(302, { Location: '/portal' });
        res.end();
        return;
      }
      if (reqUrl === '/portal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><a href="/seeyon/main.do?method=main" target="_blank">协同办公</a></body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/main.do')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>致远OA协同办公</title></head><body>
          <header>
            <a href="#" onclick="document.getElementById('main_frame').src='/seeyon/home'">个人空间</a>
            <a href="#" onclick="document.getElementById('main_frame').src='/seeyon/sent-list'">协同工作</a>
            <a href="#" onclick="document.getElementById('main_frame').src='/seeyon/sent-list'">已发事项</a>
          </header>
          <iframe id="main_frame" src="/seeyon/home" style="width:100%;height:500px;"></iframe>
        </body></html>`);
        return;
      }
      if (reqUrl === '/seeyon/home') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const todoHtml =
          phase === 'returned_to_me'
            ? `<tr><td><a href="#" onclick="window.open('/seeyon/collaboration/collaboration.do?method=todoDeal', '_blank')">${sentTitle}</a></td><td>回流待选会签</td></tr>`
            : `<tr><td colspan="2">暂无待办</td></tr>`;
        res.end(`<!doctype html><html><body>
          <section>
            <h3>我的工作</h3>
            <div><a href="/seeyon/home">待办工作</a> | <span>跟踪事项</span> | <span>待发事项</span></div>
            <table><tbody>${todoHtml}</tbody></table>
          </section>
          <section>
            <h3>我的模板</h3>
            <span onclick="window.open('/seeyon/collaboration/collaboration.do?method=newColl&from=templateNewColl', '_blank')">请示报告文件传阅单</span>
          </section>
        </body></html>`);
        return;
      }
      if (reqUrl === '/seeyon/sent-list') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const approverCell =
          phase === 'at_deputy'
            ? '侯阳青'
            : phase === 'returned_to_me'
              ? '经办人'
              : phase === 'at_countersign'
                ? routedCountersigners.join('、')
                : phase === 'finished'
                  ? '已结束'
                  : '';
        const rowHtml = sentTitle
          ? `<tr><td><a href="#" onclick="window.open('/seeyon/collaboration/collaboration.do?method=detail', '_blank')">请示报告文件传阅单-${sentTitle}</a></td><td>2026-12-25 10:21</td><td>${approverCell}</td></tr>`
          : '';
        res.end(`<!doctype html><html><body>
          <h4>已发事项</h4>
          <table><thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead><tbody>${rowHtml}</tbody></table>
        </body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=newColl')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>请示报告文件传阅单</title></head><body>
          <div>
            <button id="btn_send" type="button" onclick="document.getElementById('l1_modal').style.display='block'">发送</button>
          </div>
          <h2>校内请示报告文件传阅单</h2>
          <table>
            <tr><td>文件标题</td><td><input id="t" /></td></tr>
            <tr><td>正文</td><td><textarea id="b"></textarea></td></tr>
          </table>
          <div id="l1_modal" role="dialog" style="display:none; z-index:100; position:fixed; inset:40px; background:#fff; border:1px solid #ccc; padding:16px;">
            <h3>选择节点执行人</h3>
            <div>分支和人员选项</div>
            <table>
              <tr>
                <td><input type="checkbox" id="chk_deputy" checked /></td>
                <td>发起者部门主管(副职) [审批] 手动选择分支</td>
                <td>执行人：<input id="pick_trigger" type="text" readonly value="<点击此处选择人员>" onclick="document.getElementById('l2_modal').style.display='block'" /></td>
              </tr>
            </table>
            <button id="l1_ok" type="button" onclick="
              fetch('/api/send-and-close', {
                method:'POST',
                body: JSON.stringify({
                  body: document.getElementById('b').value,
                  title: document.getElementById('t').value,
                  executors: window._chosen || []
                })
              }).then(() => {
                // 真实致远 OA 发送成功后立即 window.close() 关闭弹窗！
                window.close();
              });
            ">确定</button>
          </div>
          <div id="l2_modal" role="dialog" style="display:none; z-index:200; position:fixed; inset:80px; background:#fff; border:2px solid #2563eb; padding:16px;">
            <h3>选择节点执行人</h3>
            <div style="display:flex; gap:12px;">
              <div><div>备选项</div><select id="left_c" multiple size="5">
                <option value="p1">侯阳青(信息工程学院--副院长)</option>
                <option value="p2">陈洁(信息工程学院--院长)</option>
              </select></div>
              <div><button type="button" onclick="
                const l = document.getElementById('left_c');
                const r = document.getElementById('right_c');
                for (const o of Array.from(l.selectedOptions)) { r.appendChild(o.cloneNode(true)); o.remove(); }
              ">→</button></div>
              <div><div>已选项</div><select id="right_c" multiple size="5"></select></div>
            </div>
            <button type="button" onclick="
              window._chosen = Array.from(document.getElementById('right_c').options).map(o => o.text);
              document.getElementById('pick_trigger').value = window._chosen.join('、');
              document.getElementById('l2_modal').style.display='none';
            ">确定</button>
          </div>
        </body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=todoDeal')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>校内请示报告文件传阅单</title></head><body>
          <h2>校内请示报告文件传阅单</h2>
          <button type="button" onclick="document.getElementById('cs_l1').style.display='block'">提交</button>
          <div id="cs_l1" role="dialog" style="display:none; z-index:100; position:fixed; inset:40px; background:#fff; border:1px solid #ccc; padding:16px;">
            <h3>选择节点执行人</h3>
            <div>分支和人员选项</div>
            <table>
              <tr>
                <td><input type="checkbox" id="chk_cs" checked /></td>
                <td>会签岗 [会签] (多人执行) 手动选择分支</td>
                <td>执行人：<input id="cs_trigger" type="text" readonly value="<点击此处选择人员>" onclick="document.getElementById('cs_l2').style.display='block'" /></td>
              </tr>
            </table>
            <button type="button" onclick="
              fetch('/api/route-countersign', {
                method:'POST',
                body: JSON.stringify({ executors: window._csChosen || [] })
              }).then(() => { window.close(); });
            ">确定</button>
          </div>
          <div id="cs_l2" role="dialog" style="display:none; z-index:200; position:fixed; inset:80px; background:#fff; border:2px solid #2563eb; padding:16px;">
            <h3>选择节点执行人</h3>
            <div style="display:flex; gap:12px;">
              <div><div>备选项</div><select id="cs_left" multiple size="5">
                <option value="c1">陈洁(信息工程学院)</option>
                <option value="c2">彭胜敏(实训中心)</option>
                <option value="c3">其他人员</option>
              </select></div>
              <div><button type="button" onclick="
                const l = document.getElementById('cs_left');
                const r = document.getElementById('cs_right');
                for (const o of Array.from(l.selectedOptions)) { r.appendChild(o.cloneNode(true)); o.remove(); }
              ">→</button></div>
              <div><div>已选项</div><select id="cs_right" multiple size="5"></select></div>
            </div>
            <button type="button" onclick="
              window._csChosen = Array.from(document.getElementById('cs_right').options).map(o => o.text);
              document.getElementById('cs_trigger').value = window._csChosen.join('、');
              document.getElementById('cs_l2').style.display='none';
            ">确定</button>
          </div>
        </body></html>`);
        return;
      }
      if (reqUrl === '/api/send-and-close') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const d = JSON.parse(body || '{}');
          sentTitle = d.title || '';
          sentBody = d.body || '';
          sentDeputy = d.executors || [];
          phase = 'at_deputy';
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      if (reqUrl === '/api/route-countersign') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const d = JSON.parse(body || '{}');
          routedCountersigners = (d.executors || []).map((s: string) => s.replace(/\(.*$/, ''));
          phase = 'at_countersign';
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=detail')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><h2>校内请示报告文件传阅单</h2><button type="button" onclick="window.open('/seeyon/printForm.jsp','_blank')">打印</button></body></html>`);
        return;
      }
      if (reqUrl === '/seeyon/printForm.jsp') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><h2>校内请示报告文件传阅单（已结束）</h2><p>${sentTitle}</p>${oaPrintToolbar}<p>${sentBody}</p><p>原协同意见：发起人提交</p><p>处理人意见区：同意。</p></body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const base = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-seeyon-v104-'));
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const secrets = new SecretStore(dir);
    db.updateSettings({ ssoLoginUrl: `${base}/login`, ssoUsername: '2026008', headlessMode: true });
    secrets.setSecret('ssoPassword', 'pass123');

    const archive = new ArchiveManager(db, {
      templatesDir: path.resolve('packages/core/templates'),
      pdfJsDir: path.resolve('public/pdfjs'),
    });
    const qwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: '' }));
    const sess = new SessionManager(db, secrets);
    const agent = new PageAgent(db, qwen);
    const orch = new WorkflowOrchestrator(db, archive, qwen, sess, agent);

    try {
      // 1. 发起事项并测试关键信息确认卡并列多选写回 oaFlow
      const created = await orch.createCaseFromIntake({
        userRequest: '采购实训室安全与秩序管理设施',
        fundingChannelText: '实训中心专项经费',
        isOwnDeptFunding: false,
        polishedProjectName: '实训室安全秩序设施采购',
        polishedShortName: '实训室安全设施',
        polishedOaTitle: '信息工程学院关于采购实训室安全秩序设施的请示报告',
        polishedOaBody: '各位领导：拟采购实训室安全与秩序管理设施一批，特此请示。',
        oaFlow: {
          deputyLeaderNames: ['侯阳青'],
          deputyLeaderName: '侯阳青',
          skipDeputyLeader: false,
          deptHeadNames: ['陈洁'],
          deptHeadName: '陈洁',
          countersignNames: ['陈洁', '彭胜敏'],
          countersignName: '陈洁、彭胜敏',
          skipCountersign: false,
          vicePresidentNames: ['张兰英'],
          vicePresidentName: '张兰英',
          needPresidentApproval: false,
          needSecretaryApproval: false,
        },
      });
      const cid = created.caseData.id;

      // 模拟用户在「关键信息确认卡」上并列多选了两位分管校领导 + 会签人
      await orch.resolveMissingFields(cid, {
        reviewerName: '张兰英、陈伟、彭胜敏',
      });
      const afterFields = db.getCase(cid)!;
      expect(afterFields.oaFlow?.vicePresidentNames).toEqual(expect.arrayContaining(['张兰英', '陈伟']));
      expect(afterFields.oaFlow?.countersignNames).toEqual(expect.arrayContaining(['陈洁', '彭胜敏']));

      // 2. 首次推进 OA 停在 L3 核对，随后确认发送；弹窗立即 window.close()，绝不能误报受阻！
      const review = await orch.advanceCase(cid);
      expect(review.result.outcome).toBe('needs_submit_confirm');

      const sent = await orch.advanceCase(cid, { forceSubmitCurrentStage: true });
      expect(sent.result.outcome).toBe('submitted_awaiting_approval');
      expect(sentDeputy.some((s) => s.includes('侯阳青'))).toBe(true);
      expect(db.getCase(cid)?.stageStatus.oa).toBe('awaiting_approval');
      expect(db.getCase(cid)?.oaCurrentApprover).toBe('侯阳青');

      // 3. 模拟用户不小心关闭了致远 OA 主窗口！
      const openOaWin = await sess.findBestWindow({ urlPatterns: ['seeyon/main.do'] });
      expect(openOaWin).not.toBeNull();
      await openOaWin!.close();

      // 4. 后台自动巡检：应自动重新打开 OA 窗口，读取「已发事项」中的当前待办人「侯阳青」
      const pollWait = await orch.pollAllWaitingApprovals();
      expect(pollWait.checked).toBe(1);
      expect(pollWait.advanced.length).toBe(0);
      expect(db.getCase(cid)?.oaCurrentApprover).toBe('侯阳青');
      expect(db.getCase(cid)?.lastPollAt).toBeTruthy();

      // 5. 模拟侯阳青审批完毕、流程回流到 OA 首页「我的工作 → 待办工作」，再次巡检自动并列勾选会签岗「陈洁、彭胜敏」推送！
      phase = 'returned_to_me';
      const pollRoute = await orch.pollAllWaitingApprovals();
      expect(pollRoute.checked).toBe(1);
      expect(routedCountersigners).toEqual(expect.arrayContaining(['陈洁', '彭胜敏']));
      expect(phase).toBe('at_countersign');

      // 6. 模拟全部审批完结（「已结束」），再次巡检自动静默导出 PDF 并推进完成！
      phase = 'finished';
      const pollDone = await orch.pollAllWaitingApprovals();
      expect(pollDone.advanced).toContain(cid);
      expect(db.getCase(cid)?.stageStatus.oa).toBe('done');
      expect(db.listAttachments(cid).some((a) => a.kind === 'oa_approval_pdf')).toBe(true);
    } finally {
      await sess.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('v1.0.5 真实致远「我的工作→待办工作」长标题识别打开 + 组织树搜索加签（1人串发+勾选流程回到我 / 多人并发）+ 软件重启免重发断点中继 + 后台非活动标签与误关浏览器双恢复', async () => {
    const fullTitle = '信息工程学院关于采购实训室安全与秩序管理设施的请示报告';
    const seeyonTitle = `请示报告文件传阅单-${fullTitle}`;
    let phase: 'at_deputy' | 'returned_for_addsign' | 'after_addsign' | 'returned_for_countersign' | 'at_countersign' =
      'at_deputy';
    let newTemplateOpenCount = 0;
    const addSignSubmissions: { people: string[]; mode: string; backToMe: boolean; submitted: boolean }[] = [];
    let countersignPushed: string[] = [];

    const srv = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      if (reqUrl === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <form method="POST" action="/do-login">
            <input name="username" placeholder="请输入学号/工号" />
            <input type="password" name="password" placeholder="请输入密码" />
            <button type="submit">登 录</button>
          </form>
        </body></html>`);
        return;
      }
      if (reqUrl === '/do-login') {
        res.writeHead(302, {
          'Set-Cookie': 'SEEYON_SID=VALID_SESSION_105; Path=/',
          Location: '/portal',
        });
        res.end();
        return;
      }
      if (reqUrl === '/portal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><a href="/seeyon/main.do?method=main" target="_blank">协同办公</a></body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/main.do')) {
        // 真实致远 A8 顶部导航：无「个人空间」文字，仅有「公文管理 / 合同管理 / 协同工作 / 表单应用」
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>福州职业技术大学-致远OA</title></head><body>
          <header style="display:flex; gap:16px;">
            <span class="user">林捷 43人</span>
            <span class="portal_home" title="个人空间" onclick="document.getElementById('main_frame').src='/seeyon/home'">▲</span>
            <span>公文管理</span>
            <span>合同管理</span>
            <span id="nav_coop" onclick="document.getElementById('coop_menu').style.display='block'">协同工作</span>
            <span>表单应用</span>
          </header>
          <div id="coop_menu" style="display:none;">
            <a href="#" onclick="document.getElementById('main_frame').src='/seeyon/sent-list'">已发事项</a>
          </div>
          <iframe id="main_frame" src="/seeyon/home" style="width:100%;height:560px;"></iframe>
        </body></html>`);
        return;
      }
      if (reqUrl === '/seeyon/home') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const hasTodo = phase === 'returned_for_addsign' || phase === 'returned_for_countersign';
        const todoHtml = hasTodo
          ? `<div class="todo-row" style="padding:8px; cursor:pointer;" onclick="window.open('/seeyon/collaboration/collaboration.do?method=summary&openFrom=listPending&affairId=-1862725221382272901&showTab=true', '_blank')">${seeyonTitle}</div>`
          : `<div style="color:#999;">暂无待办</div>`;
        res.end(`<!doctype html><html><body>
          <section>
            <h3>我的工作</h3>
            <div style="display:flex; gap:12px;">
              <div>1 | 待办工作</div>
              <div>20 | 跟踪事项</div>
              <div>12 | 待发事项</div>
            </div>
            <div id="todo_area">${todoHtml}</div>
          </section>
          <section style="margin-top:20px;">
            <h3>我的模板</h3>
            <span onclick="window.open('/seeyon/collaboration/collaboration.do?method=newColl&from=templateNewColl', '_blank')">请示报告文件传阅单</span>
          </section>
        </body></html>`);
        return;
      }
      if (reqUrl === '/seeyon/sent-list') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const approver =
          phase === 'at_deputy'
            ? '侯阳青'
            : phase === 'after_addsign'
              ? (addSignSubmissions[addSignSubmissions.length - 1]?.people || ['李晋']).join('、')
              : phase === 'at_countersign'
                ? countersignPushed.join('、')
                : '林捷';
        // 真实致远已发事项表格：显示截断文本「...」，完整标题放在 title 属性中！
        res.end(`<!doctype html><html><body>
          <h4>已发事项</h4>
          <table>
            <thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead>
            <tbody>
              <tr>
                <td><a href="#" title="${seeyonTitle}" onclick="window.open('/seeyon/collaboration/collaboration.do?method=detail&affairId=-1862725221382272901','_blank')">请示报告文件传阅单-信息工程学院关于采购实训室安全与秩序管...</a></td>
                <td>2026-12-25 10:21</td>
                <td>${approver}</td>
              </tr>
            </tbody>
          </table>
        </body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=newColl')) {
        newTemplateOpenCount++;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>请示报告文件传阅单</title></head><body>
          <h2>校内请示报告文件传阅单</h2>
          <div>文件标题 <input id="t" /></div>
          <div>正文 <textarea id="b"></textarea></div>
          <button type="button">发送</button>
        </body></html>`);
        return;
      }
      if (reqUrl.startsWith('/seeyon/collaboration/collaboration.do?method=summary')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>${seeyonTitle}</title></head><body>
          <div style="display:flex; gap:16px;">
            <div style="flex:1;">
              <h3>${seeyonTitle}</h3>
              <div>校内请示报告文件传阅单</div>
              <div>部门意见：拟同意 [侯阳青 2026-12-25 11:13] 拟同意 [林风人 2026-12-25 11:20]</div>
            </div>
            <div style="width:280px; border-left:1px solid #ddd; padding-left:12px;">
              <div>
                <button id="btn_addsign" type="button" onclick="document.getElementById('org_picker').style.display='block'">加签</button>
                <button type="button">修改附件</button>
              </div>
              <textarea placeholder="请输入处理意见"></textarea>
              <div>
                <button id="btn_submit" type="button" onclick="
                  if (window._pendingAddSign) {
                    fetch('/api/addsign-submit', {
                      method:'POST',
                      body: JSON.stringify(window._pendingAddSign)
                    }).then(() => window.close());
                  } else {
                    document.getElementById('cs_l1').style.display='block';
                  }
                ">提交</button>
              </div>
            </div>
          </div>

          <!-- 真实致远新版组织架构选人弹窗（精准复刻截图：左侧窄框+同行远端放大镜 em 图标、上方部门树+下方人员框、右侧已选+头像+干扰放大镜） -->
          <div id="org_picker" role="dialog" style="display:none; z-index:100; position:fixed; inset:30px; background:#fff; border:1px solid #ccc; padding:16px; width:760px;">
            <div><strong>福州职业技术大学</strong></div>
            <div><span>最近</span> <span>部门</span> <span>组</span> <span>岗位</span></div>
            <div style="display:flex; gap:16px; margin-top:10px;">
              <div style="width:380px;">
                <div style="display:flex; align-items:center; justify-content:space-between; border:1px solid #ddd; padding:2px 6px;">
                  <input id="org_search" type="text" style="width:120px; border:none; outline:none;" />
                  <em id="org_search_icon" class="ico16 search_16" style="display:inline-block; width:20px; height:20px; cursor:pointer; text-align:center;" onclick="window.doOrgSearch()">🔍</em>
                </div>
                <div style="margin-top:6px; font-size:12px; color:#555;">
                  <div><input type="checkbox" /> 教学部门</div>
                  <div><input type="checkbox" /> 信息工程学院</div>
                </div>
                <div style="margin-top:8px;">● 人员 ○ 岗位</div>
                <div id="org_results" style="margin-top:8px;">
                  <label style="display:block;"><input type="checkbox" id="cb_all" /> 全选</label>
                  <label style="display:block;"><input type="checkbox" class="person-cb" data-name="黄伟" onchange="window.togglePick(this)" /> 黄伟 教师</label>
                </div>
              </div>
              <div style="width:320px; border-left:1px solid #eee; padding-left:12px;">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <span id="selected_hdr">已选0个</span>
                  <span><input type="checkbox" checked /> 头像 <em class="ico16 search_16 right-decoy" style="display:inline-block;width:18px;height:18px;" onclick="window._decoyClicked=true">🔍</em></span>
                </div>
                <div id="selected_list" style="margin-top:8px;"></div>
              </div>
            </div>
            <div style="margin-top:12px; text-align:right;">
              <button type="button" onclick="
                document.getElementById('org_picker').style.display='none';
                document.getElementById('addsign_cfg').style.display='block';
              ">确定</button>
              <button type="button" onclick="document.getElementById('org_picker').style.display='none'">取消</button>
            </div>
          </div>

          <!-- 真实致远「加签」流程模式与回流配置弹窗（图5） -->
          <div id="addsign_cfg" role="dialog" style="display:none; z-index:200; position:fixed; inset:80px; background:#fff; border:2px solid #2563eb; padding:16px; width:560px;">
            <h4>加签</h4>
            <div>
              <div>流程模式</div>
              <label style="display:block;"><input type="radio" name="flowMode" value="parallel" /> 并发</label>
              <label style="display:block;"><input type="radio" name="flowMode" value="serial" /> 串发</label>
              <label style="display:block;"><input type="radio" name="flowMode" value="parallel_next" /> 与下一节点并发</label>
            </div>
            <div style="margin-top:10px;">
              <span>加签节点处理后</span>
              <label><input type="checkbox" id="cb_back_me" /> 流程回到我</label>
              <label><input type="checkbox" id="cb_back_init" checked /> 流程回到发起人</label>
            </div>
            <div style="margin-top:12px; text-align:right;">
              <button type="button" onclick="
                const mode = document.querySelector('input[name=flowMode]:checked')?.value || '';
                window._pendingAddSign = {
                  people: window._orgPicked || [],
                  mode,
                  backToMe: document.getElementById('cb_back_me').checked
                };
                document.getElementById('addsign_cfg').style.display='none';
              ">确定</button>
            </div>
          </div>

          <!-- 会签岗选择分支弹窗 -->
          <div id="cs_l1" role="dialog" style="display:none; z-index:150; position:fixed; inset:50px; background:#fff; border:1px solid #333; padding:16px;">
            <h3>选择节点执行人</h3>
            <div>分支和人员选项</div>
            <table>
              <tr>
                <td><input type="checkbox" id="chk_cs" checked /></td>
                <td>会签岗 [审批] 手动选择分支</td>
                <td>执行人：<input id="cs_pick" type="text" readonly value="<点击此处选择人员>" onclick="document.getElementById('cs_l2').style.display='block'" /></td>
              </tr>
            </table>
            <button type="button" onclick="
              fetch('/api/cs-submit', {
                method:'POST',
                body: JSON.stringify({ executors: window._csPicked || [] })
              }).then(() => window.close());
            ">确定</button>
          </div>
          <div id="cs_l2" role="dialog" style="display:none; z-index:250; position:fixed; inset:90px; background:#fff; border:2px solid #2563eb; padding:16px;">
            <h3>选择节点执行人</h3>
            <div style="display:flex; gap:12px;">
              <div><div>备选项</div><select id="cs_left" multiple size="5">
                <option value="1">陈洁(信息工程学院)</option>
                <option value="2">彭胜敏(实训中心)</option>
              </select></div>
              <div><button type="button" onclick="
                const l = document.getElementById('cs_left');
                const r = document.getElementById('cs_right');
                for (const o of Array.from(l.selectedOptions)) { r.appendChild(o.cloneNode(true)); o.remove(); }
              ">→</button></div>
              <div><div>已选项</div><select id="cs_right" multiple size="5"></select></div>
            </div>
            <button type="button" onclick="
              window._csPicked = Array.from(document.getElementById('cs_right').options).map(o => o.text);
              document.getElementById('cs_pick').value = window._csPicked.join('、');
              document.getElementById('cs_l2').style.display='none';
            ">确定</button>
          </div>

          <script>
            const ALL_STAFF = [
              { name: '李晋', title: '副主任', dept: '实验实训中心' },
              { name: '张华', title: '科长', dept: '教务处' },
              { name: '黄伟', title: '教师', dept: '信息工程学院' }
            ];
            window._orgPicked = [];
            window.togglePick = function(cb) {
              const name = cb.getAttribute('data-name');
              if (cb.checked) {
                if (!window._orgPicked.includes(name)) window._orgPicked.push(name);
              } else {
                window._orgPicked = window._orgPicked.filter(x => x !== name);
              }
              document.getElementById('selected_hdr').innerText = '已选' + window._orgPicked.length + '个';
              document.getElementById('selected_list').innerHTML = window._orgPicked.map(n => {
                const st = ALL_STAFF.find(x => x.name === n);
                return '<div><strong>' + n + '</strong><div>' + (st ? st.title + '/' + st.dept : '') + '</div></div>';
              }).join('');
            };
            window.doOrgSearch = function() {
              const q = (document.getElementById('org_search').value || '').trim();
              setTimeout(() => {
                const hits = ALL_STAFF.filter(s => !q || s.name.includes(q));
                document.getElementById('org_results').innerHTML =
                  '<label style="display:block;"><input type="checkbox" id="cb_all" /> 全选</label>' +
                  hits.map(s => {
                    const ck = window._orgPicked.includes(s.name) ? 'checked' : '';
                    return '<label style="display:block;"><input type="checkbox" class="person-cb" data-name="' + s.name + '" ' + ck + ' onchange="window.togglePick(this)" /> ' + s.name + ' ' + s.title + '</label>';
                  }).join('');
              }, 420);
            };
          </script>
        </body></html>`);
        return;
      }
      if (reqUrl === '/api/addsign-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const d = JSON.parse(body || '{}');
          addSignSubmissions.push({ ...d, submitted: true });
          phase = 'after_addsign';
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      if (reqUrl === '/api/cs-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const d = JSON.parse(body || '{}');
          countersignPushed = (d.executors || []).map((s: string) => s.replace(/\(.*$/, ''));
          phase = 'at_countersign';
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      if (reqUrl === '/distractor') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>其他无关标签页</title></head><body><h1>正在浏览其他网页</h1></body></html>');
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const base = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-seeyon-v105-'));
    const archiveRoot = path.join(dir, '归档');

    // === 阶段 1：首次运行会话，登录并保存 session-state.json & OA 首页 URL，然后模拟桌面软件完全关闭！ ===
    const db1 = new LocalDb(dir, archiveRoot);
    const secrets1 = new SecretStore(dir);
    db1.updateSettings({ ssoLoginUrl: `${base}/login`, ssoUsername: '2026008', headlessMode: true });
    secrets1.setSecret('ssoPassword', 'pass123');
    const sess1 = new SessionManager(db1, secrets1);

    const case1 = db1.upsertCase(
      createEmptyCase({
        projectName: '采购实训室安全与秩序管理设施',
        shortName: '实训室安全设施',
        oaTitle: fullTitle,
        isOwnDeptFunding: false,
        oaFlow: {
          deputyLeaderNames: ['侯阳青'],
          deputyLeaderName: '侯阳青',
          skipDeputyLeader: false,
          deptHeadNames: ['林风人'],
          deptHeadName: '林风人',
          addSignNames: ['李晋'],
          addSignName: '李晋',
          countersignNames: ['陈洁', '彭胜敏'],
          countersignName: '陈洁、彭胜敏',
          skipCountersign: false,
          vicePresidentNames: ['张兰英'],
          vicePresidentName: '张兰英',
          needPresidentApproval: false,
          needSecretaryApproval: false,
        },
        stageStatus: {
          oa: 'error', // 故意模拟旧版本异常退出/受阻状态，验证重启中继不会重复打开新模板！
          procurement: 'pending',
          acceptance: 'pending',
          asset: 'pending',
          finance: 'pending',
        },
      })
    );

    try {
      const opened1 = await sess1.openSystem('oa');
      expect(opened1.ok).toBe(true);
      await sess1.close(); // 彻底关闭第一个软件实例！

      // === 阶段 2：用户手动重新打开桌面软件（全新 LocalDb / SessionManager / Orchestrator 实例）===
      const db2 = new LocalDb(dir, archiveRoot);
      const secrets2 = new SecretStore(dir);
      const archive2 = new ArchiveManager(db2, {
        templatesDir: path.resolve('packages/core/templates'),
        pdfJsDir: path.resolve('public/pdfjs'),
      });
      const qwen2 = new QwenClient(() => ({ llm: db2.getSettings().llm, apiKey: '' }));
      const sess2 = new SessionManager(db2, secrets2);
      const agent2 = new PageAgent(db2, qwen2);
      const orch2 = new WorkflowOrchestrator(db2, archive2, qwen2, sess2, agent2);

      try {
        // 1. 即使 OA 状态为 error 且点击推进，也应先查「已发事项」（识别 title 属性防截断），自动断点中继为 awaiting_approval，绝不新建模板！
        const resumeRes = await orch2.advanceCase(case1.id);
        expect(resumeRes.result.outcome).toBe('submitted_awaiting_approval');
        expect(newTemplateOpenCount).toBe(0);
        expect(db2.getCase(case1.id)?.oaSentConfirmed).toBe(true);
        expect(db2.getCase(case1.id)?.oaCurrentApprover).toBe('侯阳青');

        // 再点一次「断点续跑」（此时 oa 已是 awaiting_approval），依然 0 次新建模板！
        const resumeAgain = await orch2.advanceCase(case1.id);
        expect(resumeAgain.result.outcome).toBe('submitted_awaiting_approval');
        expect(newTemplateOpenCount).toBe(0);

        // 2. 模拟网页退居后台（打开无关新标签页作为主活动窗口）+ 流程回到我出现在「我的工作→待办工作」
        const ctx2 = await sess2.ensureBrowser();
        const distractor = await ctx2.newPage();
        await distractor.goto(`${base}/distractor`);
        await distractor.bringToFront();

        phase = 'returned_for_addsign';
        const pollAddSign = await orch2.pollAllWaitingApprovals();
        expect(pollAddSign.checked).toBe(1);
        expect(addSignSubmissions.length).toBe(1);
        expect(addSignSubmissions[0].people).toEqual(['李晋']);
        expect(addSignSubmissions[0].mode).toBe('serial'); // 1人 → 串发！
        expect(addSignSubmissions[0].backToMe).toBe(true); // 勾选「流程回到我」！
        expect(addSignSubmissions[0].submitted).toBe(true);
        expect(db2.getCase(case1.id)?.oaAddSignDone).toBe(true);
        expect(db2.getCase(case1.id)?.oaAffairId).toBe('-1862725221382272901');
        expect(newTemplateOpenCount).toBe(0);

        // 3. 模拟浏览器整个被误关闭 + 李晋处理完二次回流到「我的工作→待办工作」→ 自动重开浏览器、不重复加签、直接推送会签岗「陈洁、彭胜敏」！
        await sess2.close();
        phase = 'returned_for_countersign';
        const pollCountersign = await orch2.pollAllWaitingApprovals();
        expect(pollCountersign.checked).toBe(1);
        expect(addSignSubmissions.length).toBe(1); // 绝不重复加签！
        expect(countersignPushed).toEqual(expect.arrayContaining(['陈洁', '彭胜敏']));
        expect(newTemplateOpenCount).toBe(0);

        // 4. 验证多人加签（2人：李晋、张华）自动选择「并发」（绝不误选「与下一节点并发」！）
        const cMulti = db2.getCase(case1.id)!;
        cMulti.oaAddSignDone = false;
        cMulti.oaFlow = {
          ...cMulti.oaFlow!,
          addSignNames: ['李晋', '张华'],
          addSignName: '李晋、张华',
        };
        db2.upsertCase(cMulti);
        phase = 'returned_for_addsign';

        const pollMulti = await orch2.pollAllWaitingApprovals();
        expect(pollMulti.checked).toBe(1);
        expect(addSignSubmissions.length).toBe(2);
        expect(addSignSubmissions[1].people).toEqual(['李晋', '张华']);
        expect(addSignSubmissions[1].mode).toBe('parallel'); // 多人 → 并发！
        expect(addSignSubmissions[1].submitted).toBe(true);
      } finally {
        await sess2.close();
      }
    } finally {
      await sess1.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);

  it('v1.0.7 致远 OA 两层叠层弹窗（Level 1 会签岗被遮罩盖住 + Level 2 嵌套 iframe 选人窗/父页脚确定）严禁穿透点底层确定引发「会签岗执行人为空」叠层黑屏', async () => {
    let alertPopCount = 0;
    let submittedExecutors: string[] = [];

    const buildOrgIframeHtml = (includeInnerConfirm: boolean) => `<!doctype html><html><head><meta charset="utf-8"><style>
      body { font-family: sans-serif; margin: 0; padding: 12px; background: #fff; }
    </style></head><body>
      <div><strong>福州职业技术大学</strong></div>
      <div><span>最近</span> <span>部门</span> <span>组</span> <span>岗位</span></div>
      <div style="display:flex; gap:14px; margin-top:8px;">
        <div style="width:330px;">
          <div style="display:flex; align-items:center; justify-content:space-between; border:1px solid #ccc; padding:2px 6px;">
            <input id="org_q" type="text" style="width:120px; border:none; outline:none;" />
            <em id="org_mag" class="ico16 search_16" style="display:inline-block;width:20px;height:20px;cursor:pointer;" onclick="window.runSearch()">🔍</em>
          </div>
          <div style="margin-top:6px;">● 人员 ○ 岗位</div>
          <div id="org_list" style="margin-top:6px;">
            <label style="display:block;"><input type="checkbox" /> 全选</label>
          </div>
        </div>
        <div style="width:260px; border-left:1px solid #eee; padding-left:10px;">
          <div style="display:flex; justify-content:space-between;">
            <span id="sel_hdr">已选0个</span>
            <span><input type="checkbox" checked /> 头像 <em class="ico16 search_16" style="display:inline-block;width:18px;height:18px;">🔍</em></span>
          </div>
          <div id="sel_box" style="margin-top:8px;"></div>
        </div>
      </div>
      ${
        includeInnerConfirm
          ? `<div style="margin-top:16px; text-align:right;">
               <a id="iframe_ok" href="javascript:void(0)" class="common_button common_button_emphasize" style="display:inline-block;padding:6px 18px;background:#2563eb;color:#fff;text-decoration:none;" onclick="window.parent.onL2Confirm(window._picked || [])"><span>确 定</span></a>
               <a href="javascript:void(0)" style="display:inline-block;padding:6px 16px;border:1px solid #ccc;margin-left:8px;">取消</a>
             </div>`
          : ''
      }
      <script>
        const PEOPLE = [
          { name: '陈洁', title: '部长/宣传统战部' },
          { name: '彭胜敏', title: '实训中心' },
          { name: '李晋', title: '副主任' }
        ];
        window._picked = [];
        window.toggleP = function(cb) {
          const n = cb.getAttribute('data-name');
          if (cb.checked) { if (!window._picked.includes(n)) window._picked.push(n); }
          else { window._picked = window._picked.filter(x => x !== n); }
          document.getElementById('sel_hdr').innerText = '已选' + window._picked.length + '个';
          document.getElementById('sel_box').innerHTML = window._picked.map(x => '<div><strong>' + x + '</strong></div>').join('');
          window.parent._iframePicked = window._picked.slice();
        };
        window.runSearch = function() {
          const q = (document.getElementById('org_q').value || '').trim();
          setTimeout(() => {
            const hits = PEOPLE.filter(p => !q || p.name.includes(q));
            document.getElementById('org_list').innerHTML =
              '<label style="display:block;"><input type="checkbox" /> 全选</label>' +
              hits.map(p => '<label style="display:block;"><input type="checkbox" data-name="' + p.name + '" ' + (window._picked.includes(p.name) ? 'checked' : '') + ' onchange="window.toggleP(this)" /> ' + p.name + ' ' + p.title + '</label>').join('');
          }, 220);
        };
      </script>
    </body></html>`;

    const buildHostHtml = (mode: 'iframe_confirm' | 'parent_footer_confirm' | 'preexisting_alert') => `<!doctype html><html><head><meta charset="utf-8"><style>
      body { font-family: sans-serif; margin: 0; padding: 20px; }
      .mask-layer { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.42); }
      .seeyon_custom_win { position: fixed; background: #fff; border: 1px solid #ccc; padding: 16px; box-shadow: 0 4px 16px rgba(0,0,0,0.2); }
    </style></head><body>
      <h2>校内请示报告文件传阅单</h2>
      <div id="status"></div>

      <!-- Level 1: 故意使用未在旧白名单里的自定义类名 seeyon_custom_win + z-index: 1000 -->
      <div id="l1_mask" class="mask-layer" style="z-index:999;"></div>
      <div id="l1_win" class="seeyon_custom_win" style="z-index:1000; left:100px; top:70px; width:720px; height:360px;">
        <h3>选择节点执行人</h3>
        <div>分支和人员选项</div>
        <table style="margin-top:12px;">
          <tr>
            <td><input type="checkbox" id="chk_cs" checked /></td>
            <td>会签岗 [会签] (多人执行) 手动选择分支</td>
            <td><input id="cs_val" type="text" readonly value="<点击此处选择人员>" onclick="window.openL2()" style="width:240px; cursor:pointer;" /></td>
          </tr>
        </table>
        <div style="position:absolute; right:20px; bottom:18px;">
          <button id="l1_confirm" type="button" style="padding:6px 18px;" onclick="window.onL1Confirm()">确定</button>
          <button type="button" style="padding:6px 16px;">取消</button>
        </div>
      </div>

      <!-- Level 2: 遮罩 z-index: 1999 严密覆盖 Level 1，弹窗容器 z-index: 2000 嵌套 iframe -->
      <div id="l2_mask" class="mask-layer" style="display:none; z-index:1999;"></div>
      <div id="l2_win" class="seeyon_custom_win" style="display:none; z-index:2000; left:140px; top:50px; width:680px; height:430px;">
        <iframe id="l2_iframe" src="about:blank" style="width:100%; height:${mode === 'parent_footer_confirm' ? '360px' : '410px'}; border:none;"></iframe>
        ${
          mode === 'parent_footer_confirm'
            ? `<div style="text-align:right; padding-top:8px;">
                 <a id="l2_parent_ok" href="javascript:void(0)" style="display:inline-block;padding:6px 18px;background:#2563eb;color:#fff;text-decoration:none;" onclick="window.onL2Confirm(window._iframePicked || [])">确定</a>
                 <a href="javascript:void(0)" style="display:inline-block;padding:6px 16px;border:1px solid #ccc;margin-left:8px;">取消</a>
               </div>`
            : ''
        }
      </div>

      <div id="alerts_root"></div>

      <script>
        window._chosen = [];
        window._iframePicked = [];
        window._alertZ = 3000;
        window.openL2 = function() {
          document.getElementById('l2_mask').style.display = 'block';
          document.getElementById('l2_win').style.display = 'block';
          document.getElementById('l2_iframe').src = '${mode === 'iframe_confirm' ? '/iframe-inner-ok' : '/iframe-no-ok'}';
        };
        window.onL2Confirm = function(names) {
          document.getElementById('l2_mask').style.display = 'none';
          document.getElementById('l2_win').style.display = 'none';
          document.getElementById('l2_iframe').src = 'about:blank';
          // 模拟 WebVPN 450ms 异步回填 Level 1 执行人！
          setTimeout(() => {
            window._chosen = names.slice();
            document.getElementById('cs_val').value = names.join('、');
          }, 450);
        };
        window.spawnSystemAlert = function(msg) {
          fetch('/api/alert-pop', { method: 'POST' });
          const z = (window._alertZ += 10);
          const wrap = document.getElementById('alerts_root');
          const m = document.createElement('div');
          m.className = 'mask-layer';
          m.style.zIndex = String(z - 1);
          const box = document.createElement('div');
          box.className = 'seeyon_custom_win';
          box.style.cssText = 'z-index:' + z + '; left:300px; top:160px; width:400px; height:210px;';
          box.innerHTML = '<div>系统提示</div><div style="margin:24px 0;">' + msg + '</div><div style="text-align:right;"><button type="button" onclick="this.parentElement.parentElement.remove()">确定</button></div>';
          wrap.appendChild(m);
          wrap.appendChild(box);
        };
        window.onL1Confirm = function() {
          if (!window._chosen || window._chosen.length === 0) {
            window.spawnSystemAlert('会签岗执行人为空，请选择！');
            return;
          }
          fetch('/api/stacked-submit', {
            method: 'POST',
            body: JSON.stringify({ executors: window._chosen })
          }).then(() => {
            document.getElementById('l1_mask').style.display = 'none';
            document.getElementById('l1_win').style.display = 'none';
            document.getElementById('status').innerText = '已提交:' + window._chosen.join(',');
          });
        };
        ${mode === 'preexisting_alert' ? "window.addEventListener('DOMContentLoaded', () => window.spawnSystemAlert('会签岗执行人为空，请选择！'));" : ''}
      </script>
    </body></html>`;

    const srv = http.createServer((req, res) => {
      const reqUrl = req.url || '/';
      if (reqUrl === '/case-iframe-ok') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildHostHtml('iframe_confirm'));
        return;
      }
      if (reqUrl === '/case-parent-footer-ok') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildHostHtml('parent_footer_confirm'));
        return;
      }
      if (reqUrl === '/case-preexisting-alert') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildHostHtml('preexisting_alert'));
        return;
      }
      if (reqUrl === '/iframe-inner-ok') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildOrgIframeHtml(true));
        return;
      }
      if (reqUrl === '/iframe-no-ok') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildOrgIframeHtml(false));
        return;
      }
      if (reqUrl === '/api/alert-pop') {
        alertPopCount++;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (reqUrl === '/api/stacked-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          submittedExecutors = JSON.parse(body || '{}').executors || [];
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const base = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-seeyon-v107-'));
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const secrets = new SecretStore(dir);
    db.updateSettings({ headlessMode: true });
    const qwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: '' }));
    const sess = new SessionManager(db, secrets);
    const agent = new PageAgent(db, qwen);

    const oaFlow = {
      deputyLeaderNames: ['侯阳青'],
      deputyLeaderName: '侯阳青',
      skipDeputyLeader: false,
      deptHeadNames: ['林风人'],
      deptHeadName: '林风人',
      countersignNames: ['陈洁', '彭胜敏'],
      countersignName: '陈洁、彭胜敏',
      skipCountersign: false,
      vicePresidentNames: ['张兰英'],
      vicePresidentName: '张兰英',
      needPresidentApproval: false,
      needSecretaryApproval: false,
    };

    try {
      const ctx = await sess.ensureBrowser();

      // 场景 A：Level 2 选人窗和「确 定」按钮都在嵌套 iframe 内，遮罩盖住父页 Level 1 的「确定」
      const pageA = await ctx.newPage();
      await pageA.setViewportSize({ width: 1200, height: 760 });
      await pageA.goto(`${base}/case-iframe-ok`);
      const resA = await agent.handleSeeyonBranchOrPersonDialog(pageA, oaFlow);
      expect(resA.dialogFound).toBe(true);
      expect(resA.resolved).toBe(true);
      expect(alertPopCount).toBe(0); // 绝不能穿透遮罩误点底层确定弹出「会签岗执行人为空」！
      expect(submittedExecutors).toEqual(['陈洁', '彭胜敏']);
      await pageA.close();

      // 场景 B：Level 2 选人主体在嵌套 iframe 内，而「确定」在父页 z=2000 弹窗页脚（与被遮罩盖住的 Level 1 确定同在 mainFrame！）
      submittedExecutors = [];
      const pageB = await ctx.newPage();
      await pageB.setViewportSize({ width: 1200, height: 760 });
      await pageB.goto(`${base}/case-parent-footer-ok`);
      const resB = await agent.handleSeeyonBranchOrPersonDialog(pageB, oaFlow);
      expect(resB.dialogFound).toBe(true);
      expect(resB.resolved).toBe(true);
      expect(alertPopCount).toBe(0);
      expect(submittedExecutors).toEqual(['陈洁', '彭胜敏']);
      await pageB.close();

      // 场景 C：页面已存在「系统提示：会签岗执行人为空，请选择！」时，立即中止循环，绝不反复点击叠层黑屏！
      alertPopCount = 0;
      const pageC = await ctx.newPage();
      await pageC.setViewportSize({ width: 1200, height: 760 });
      await pageC.goto(`${base}/case-preexisting-alert`);
      await new Promise((r) => setTimeout(r, 250));
      const popsBefore = alertPopCount;
      expect(popsBefore).toBe(1);
      const resC = await agent.handleSeeyonBranchOrPersonDialog(pageC, oaFlow);
      expect(resC.dialogFound).toBe(true);
      expect(resC.resolved).toBe(false);
      expect(resC.dialogText).toContain('会签岗执行人为空');
      expect(alertPopCount).toBe(popsBefore); // 0 次追加弹框、0 层新增黑遮罩！
      await pageC.close();
    } finally {
      await sess.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('v1.1.0 通义千问视觉读屏自愈（qwen-vl-max 标号避遮罩）→ 沉淀「站点交互经验库」→ 换人 0 Token 秒级回放 → 页面改版自动纠偏覆写旧经验 + 人工示范教学 + 密码页安全隔离', async () => {
    let llmCallCount = 0;
    let seenVisionModel = '';
    let seenBase64Png = false;
    let coveredBtnLeakedToLlm = false;

    const srv = http.createServer((req, res) => {
      const reqUrl = req.url || '/';
      if (reqUrl.startsWith('/weird-seeyon-v1')) {
        const isV2 = reqUrl.includes('upgrade=2');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
          body { font-family: sans-serif; margin: 0; padding: 20px; }
          .mask { position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 1999; }
          .modal { position: fixed; left: 160px; top: 80px; width: 640px; height: 380px; background: #fff; border: 2px solid #2563eb; padding: 18px; z-index: 2000; }
        </style></head><body>
          <!-- 被遮罩盖住的底层按钮，绝不能进入 Set-of-Mark 标号清单！ -->
          <button id="bg_covered_ok" type="button" style="position:fixed; left:40px; top:40px; z-index:100;">确定</button>
          <div id="result_banner" style="font-size:18px; color:#059669; margin-top:20px;"></div>

          <div id="top_mask" class="mask"></div>
          <div id="top_modal" class="modal">
            <h3>未知改版选人弹窗</h3>
            <div style="display:flex; gap:10px; align-items:center;">
              <input id="custom_kw" type="text" placeholder="输入姓名关键词" style="width:200px; padding:6px;" />
              <div id="weird_go_btn" class="x-btn-go" role="button" style="padding:6px 12px; background:#e2e8f0; cursor:pointer;" onclick="window.doWeirdSearch()">查找人员</div>
            </div>
            <div id="weird_rows" style="margin-top:16px; min-height:90px;"></div>
            ${
              isV2
                ? `<div style="position:absolute; left:20px; bottom:20px;">
                     <div id="v2_confirm_btn" class="x-btn-v2" role="button" style="padding:8px 18px; background:#7c3aed; color:#fff; cursor:pointer;" onclick="window.doWeirdApply()">立即派发</div>
                   </div>`
                : `<div style="position:absolute; right:20px; bottom:20px;">
                     <div id="weird_apply_btn" class="x-btn-apply" role="button" style="padding:8px 18px; background:#2563eb; color:#fff; cursor:pointer;" onclick="window.doWeirdApply()">保存并推送</div>
                   </div>`
            }
          </div>
          <script>
            window._pickedName = '';
            window.doWeirdSearch = function() {
              const q = (document.getElementById('custom_kw').value || '').trim();
              if (!q) return;
              document.getElementById('weird_rows').innerHTML =
                '<label style="display:block; padding:6px;"><input type="checkbox" class="staff-pick-cb" onchange="if(this.checked) window._pickedName=\\'' + q + '\\'" /> ' + q + ' 部门成员</label>';
            };
            window.doWeirdApply = function() {
              if (!window._pickedName) return;
              document.getElementById('top_mask').style.display = 'none';
              document.getElementById('top_modal').style.display = 'none';
              document.getElementById('result_banner').innerText = '推送成功:' + window._pickedName;
            };
          </script>
        </body></html>`);
        return;
      }
      if (reqUrl === '/login-guard') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <input type="text" placeholder="工号" />
          <input type="password" placeholder="密码" />
          <button type="button">登录</button>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const base = addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '';

    // 仿真通义千问视觉模型（qwen-vl-max）传输层：真实读取 Set-of-Mark 元素清单与 PNG 截图并返回纠偏指令
    const scriptedVlTransport: LlmTransport = {
      async chat({ model, messages }) {
        llmCallCount++;
        seenVisionModel = model;
        const userMsg = messages[messages.length - 1];
        let payloadText = '';
        if (Array.isArray(userMsg.content)) {
          for (const part of userMsg.content) {
            if (part.type === 'text') payloadText = part.text;
            if (part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,')) {
              seenBase64Png = true;
            }
          }
        }
        const parsed = JSON.parse(payloadText) as {
          visibleTextSnippet: string;
          variables: Record<string, string>;
          elements: VisualMarkElement[];
        };
        if (!parsed.visibleTextSnippet.includes('推送成功') && parsed.elements.some((e) => e.idHint === 'bg_covered_ok')) {
          coveredBtnLeakedToLlm = true;
        }
        const targetPerson = parsed.variables.person_0 || '陈洁';

        // 若已经推送成功，返回 done 并给出纠偏说明供沉淀！
        if (parsed.visibleTextSnippet.includes(`推送成功:${targetPerson}`)) {
          return JSON.stringify({
            status: 'done',
            observation: `页面已显示「推送成功:${targetPerson}」，弹窗已关闭`,
            reasoning: '原脚本未识别自定义控件，视觉自愈改用查找按钮与最新确认按钮后成功',
            verifyHint: { expectTextPresent: ['推送成功'] },
          });
        }

        const cb = parsed.elements.find((e) => e.tag === 'input' && e.type === 'checkbox');
        const applyBtn =
          parsed.elements.find((e) => e.idHint === 'v2_confirm_btn') ||
          parsed.elements.find((e) => e.idHint === 'weird_apply_btn');

        // 如果复选框尚未勾选但已出现，勾选复选框并点击最新确认按钮
        if (cb && applyBtn) {
          return JSON.stringify({
            status: 'act',
            observation: `下方已出现 ${targetPerson} 复选框，准备勾选并点击「${applyBtn.text}」`,
            reasoning: `改点新版确认控件 ${applyBtn.idHint}`,
            actions: [
              { action: 'check', markId: cb.markId, purpose: '勾选搜出的目标人员复选框' },
              { action: 'click', markId: applyBtn.markId, purpose: `点击「${applyBtn.text}」完成推送` },
            ],
          });
        }

        // 否则先填搜索框并点「查找人员」
        const kwInput = parsed.elements.find((e) => e.idHint === 'custom_kw');
        const goBtn = parsed.elements.find((e) => e.idHint === 'weird_go_btn');
        if (kwInput && goBtn) {
          return JSON.stringify({
            status: 'act',
            observation: '当前在自定义选人弹窗初始状态，先输入姓名并点击查找人员',
            reasoning: '用自定义查找按钮 x-btn-go 替代脚本预设放大镜',
            actions: [
              {
                action: 'fill',
                markId: kwInput.markId,
                value: targetPerson,
                valueTemplate: '{{person_0}}',
                purpose: '输入目标人员姓名',
              },
              { action: 'click', markId: goBtn.markId, purpose: '点击自定义「查找人员」按钮' },
            ],
          });
        }

        return JSON.stringify({
          status: 'need_human',
          observation: '未找到预期控件',
          reasoning: 'fallback',
          humanHint: '请手动处理',
        });
      },
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-vl-rescue-v110-'));
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-vl-rescue-import-'));
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const secrets = new SecretStore(dir);
    db.updateSettings({ headlessMode: true, visualRescueEnabled: true });
    const qwen = new QwenClient(
      () => ({ llm: db.getSettings().llm, apiKey: 'sk-mock-qwen-vl-test-key' }),
      scriptedVlTransport
    );
    const sess = new SessionManager(db, secrets);
    const agent = new PageAgent(db, qwen);

    try {
      const ctx = await sess.ensureBrowser();

      // === 轮次 1：全新未知改版弹窗 → 唤醒 qwen-vl-max 视觉自愈 → 自动沉淀到「站点经验库」===
      const page1 = await ctx.newPage();
      await page1.setViewportSize({ width: 1200, height: 760 });
      await page1.goto(`${base}/weird-seeyon-v1`);
      const res1 = await agent.rescueOrReplayUi({
        page: page1,
        system: 'oa',
        intentKey: 'oa.weird_picker',
        intentLabel: '致远改版选人弹窗自愈',
        goalDescription: '搜索并选中陈洁，点击确认完成推送',
        failureContext: '常规脚本未找到预设放大镜和确定按钮',
        variables: { person_0: '陈洁' },
      });
      expect(res1.ok).toBe(true);
      expect(res1.via).toBe('qwen_vl_rescue');
      expect(seenVisionModel).toBe('qwen-vl-max');
      expect(seenBase64Png).toBe(true);
      expect(coveredBtnLeakedToLlm).toBe(false); // 被遮罩盖住的底层确定绝不进入红框标号！
      expect(await page1.locator('#result_banner').innerText()).toBe('推送成功:陈洁');

      const savedAfterR1 = db.listLearnedUiActions('oa', 'oa.weird_picker');
      expect(savedAfterR1.length).toBe(1);
      expect(savedAfterR1[0].source).toBe('qwen_vl_rescue');
      expect(savedAfterR1[0].steps[0].valueTemplate).toBe('{{person_0}}');
      const callsAfterR1 = llmCallCount;
      expect(callsAfterR1).toBeGreaterThan(0);
      await page1.close();

      // === 轮次 2：同一页面换人「彭胜敏」→ 命中「站点经验库」0 Token 秒级回放（LLM 调用次数 0 增长！）===
      const page2 = await ctx.newPage();
      await page2.setViewportSize({ width: 1200, height: 760 });
      await page2.goto(`${base}/weird-seeyon-v1`);
      const res2 = await agent.rescueOrReplayUi({
        page: page2,
        system: 'oa',
        intentKey: 'oa.weird_picker',
        intentLabel: '致远改版选人弹窗自愈',
        goalDescription: '搜索并选中彭胜敏，点击确认完成推送',
        failureContext: '脚本未找到控件',
        variables: { person_0: '彭胜敏' },
      });
      expect(res2.ok).toBe(true);
      expect(res2.via).toBe('learned_experience');
      expect(res2.usedLlm).toBe(false);
      expect(llmCallCount).toBe(callsAfterR1); // 严格 0 Token！
      expect(await page2.locator('#result_banner').innerText()).toBe('推送成功:彭胜敏');
      expect(db.listLearnedUiActions('oa', 'oa.weird_picker')[0].hitCount).toBe(2);
      await page2.close();

      // === 轮次 3：学校系统改版（旧按钮 #weird_apply_btn 消失，换成左下角 #v2_confirm_btn「立即派发」）===
      // 旧经验回放自动检出失效 → 自动重新唤醒 qwen-vl-max 纠偏 → 用新做法覆写修正站点经验库！
      const page3 = await ctx.newPage();
      await page3.setViewportSize({ width: 1200, height: 760 });
      await page3.goto(`${base}/weird-seeyon-v1?upgrade=2`);
      const res3 = await agent.rescueOrReplayUi({
        page: page3,
        system: 'oa',
        intentKey: 'oa.weird_picker',
        intentLabel: '致远改版选人弹窗自愈',
        goalDescription: '搜索并选中李晋，点击确认完成推送',
        failureContext: '旧脚本失效',
        variables: { person_0: '李晋' },
      });
      expect(res3.ok).toBe(true);
      expect(res3.via).toBe('qwen_vl_rescue');
      expect(llmCallCount).toBeGreaterThan(callsAfterR1);
      expect(await page3.locator('#result_banner').innerText()).toBe('推送成功:李晋');

      const overwritten = db.listLearnedUiActions('oa', 'oa.weird_picker');
      expect(overwritten.length).toBe(1); // 覆写旧条目而非重复堆积
      expect(overwritten[0].failCount).toBe(0);
      expect(overwritten[0].enabled).toBe(true);
      expect(overwritten[0].steps.some((s) => s.anchor.idHint === 'v2_confirm_btn')).toBe(true);
      await page3.close();

      // === 轮次 4：安全边界（密码登录页绝不调云端视觉读屏）+ 人工示范教学 + 规则包导出导入共享 ===
      const callsBeforeGuard = llmCallCount;
      const pageLogin = await ctx.newPage();
      await pageLogin.goto(`${base}/login-guard`);
      const guardRes = await agent.rescueOrReplayUi({
        page: pageLogin,
        system: 'oa',
        intentKey: 'oa.should_block_login',
        intentLabel: '登录页安全测试',
        goalDescription: '登录',
        failureContext: 'test',
      });
      expect(guardRes.ok).toBe(false);
      expect(guardRes.usedLlm).toBe(false);
      expect(llmCallCount).toBe(callsBeforeGuard);
      await pageLogin.close();

      // 人工示范一次（Teach-by-Demo）
      const pageTeach = await ctx.newPage();
      await pageTeach.setViewportSize({ width: 1200, height: 760 });
      await pageTeach.goto(`${base}/weird-seeyon-v1`);
      const teachPromise = agent.visualRescue.recordUserDemonstration({
        page: pageTeach,
        system: 'procurement',
        intentKey: 'procurement.teach_demo',
        intentLabel: '采购自定义按钮示范',
        timeoutMs: 8000,
      });
      await new Promise((r) => setTimeout(r, 300));
      await pageTeach.locator('#weird_go_btn').click();
      const teachRes = await teachPromise;
      expect(teachRes.ok).toBe(true);
      expect(teachRes.action?.source).toBe('user_teach');
      expect(teachRes.action?.steps[0].anchor.idHint).toBe('weird_go_btn');
      await pageTeach.close();

      // 导出/导入规则包同步共享站点交互经验库
      const bundle = db.exportRuleBook();
      expect((bundle.learnedUiActions || []).length).toBe(2);
      const db2 = new LocalDb(dir2, path.join(dir2, '归档'));
      const imp = db2.importRuleBook(bundle);
      expect(imp.addedUiActions).toBe(2);
      expect(db2.listLearnedUiActions().length).toBe(2);
    } finally {
      await sess.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  }, 60000);

  it('v1.2.0 致远 OA 会签岗后连续 3 个空节点自动连过（绝不倒写状态回会签岗）+ 自动 hover 进已发事项识别已结束 + 灰屏 loading 遮罩拦截 +「打印设置（表单/正文/处理意见→确定）」与 PDF 正文质检', async () => {
    const fullTitle = '信息工程学院关于采购实训室安全与秩序管理设施的请示报告';
    const seeyonTitle = `请示报告文件传阅单-${fullTitle}`;
    // 连续 3 个空节点：分管校领导(空) -> 党委副书记/院长(空) -> 党委书记(空) -> finished
    let stage: 'empty_vp' | 'empty_president' | 'empty_secretary' | 'finished' = 'empty_vp';
    const skippedLog: string[] = [];
    let printSettingsConfirmed = false;
    let printSettingsCheckedAll = false;
    let stuckGreyMaskMode = false;

    const srv = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      if (reqUrl === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <form method="POST" action="/do-login">
            <input name="username" placeholder="请输入工号" />
            <input type="password" name="password" placeholder="请输入密码" />
            <button type="submit">登 录</button>
          </form>
        </body></html>`);
        return;
      }
      if (reqUrl === '/do-login') {
        res.writeHead(302, { Location: '/portal' });
        res.end();
        return;
      }
      if (reqUrl === '/portal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <a href="/seeyon/main.do?method=main" target="_blank">致远OA</a>
        </body></html>`);
        return;
      }

      // 致远 OA 首页：顶部「协同工作」须 hover 才会展开「已发事项」下拉菜单（若同步 click 会把下拉关闭跳走）
      if (reqUrl.startsWith('/seeyon/main.do')) {
        const hasTodo = stage !== 'finished';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>致远A8协同</title>
          <style>
            .topbar { background:#1e293b; color:#fff; padding:8px 16px; display:flex; gap:18px; position:relative; }
            .nav-coop { position:relative; cursor:pointer; padding:4px 8px; }
            .coop-drop { display:none; position:absolute; top:100%; left:0; background:#fff; color:#0f172a; border:1px solid #cbd5e1; min-width:120px; z-index:50; }
            .nav-coop:hover .coop-drop { display:block; }
            .coop-drop a { display:block; padding:8px 12px; color:#0f172a; text-decoration:none; }
          </style>
        </head><body>
          <div class="topbar">
            <span onclick="showHome()">个人空间</span>
            <div class="nav-coop" id="nav_coop" onclick="document.getElementById('coop_drop').style.display='none'">
              <span>协同工作</span>
              <div class="coop-drop" id="coop_drop">
                <a href="javascript:void(0)" id="go_sent" onclick="event.stopPropagation(); showSent()">已发事项</a>
              </div>
            </div>
          </div>
          <div id="view_home">
            <h3>我的工作</h3>
            <div><button type="button">待办工作</button> <button type="button">跟踪事项</button></div>
            ${
              hasTodo
                ? `<div class="oa-item" style="margin-top:12px;">
                    <a href="/seeyon/collaboration.do?method=summary&openFrom=listPending&affairId=889900" target="_blank" title="${seeyonTitle}">${seeyonTitle}</a>
                    <span>林捷 今日16:38 协同</span>
                  </div>`
                : '<p>暂无待办事项</p>'
            }
          </div>
          <div id="view_sent" style="display:none">
            <h3>已发事项</h3>
            <table>
              <thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead>
              <tbody>
                <tr>
                  <td><a href="/seeyon/collaboration.do?method=summary&openFrom=listSent&affairId=889900" target="_blank" title="${seeyonTitle}">请示报告文件传阅单-信息工程学院关于采购实训室安全与秩序管...</a></td>
                  <td>2026-12-28 10:21</td>
                  <td>${stage === 'finished' ? '已结束' : '林捷'}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <script>
            function showHome() {
              document.getElementById('view_home').style.display = 'block';
              document.getElementById('view_sent').style.display = 'none';
            }
            function showSent() {
              document.getElementById('view_home').style.display = 'none';
              document.getElementById('view_sent').style.display = 'block';
            }
          </script>
        </body></html>`);
        return;
      }

      // 回流待办弹窗：依次弹出 分管校领导 / 党委副书记(院长) / 党委书记 三个空节点选择窗
      if (reqUrl.includes('openFrom=listPending')) {
        const nodeHtml =
          stage === 'empty_vp'
            ? `<label><input type="checkbox" value="张兰英" /> 张兰英</label><br/>
               <label><input type="checkbox" value="陈伟" /> 陈伟</label><br/>
               <label><input type="checkbox" value="empty" /> 空节点</label>`
            : stage === 'empty_president'
              ? `<label><input type="checkbox" value="president" /> 党委副书记/院长</label><br/>
                 <label><input type="checkbox" value="empty" /> 空节点</label>`
              : `<label><input type="checkbox" value="secretary" /> 党委书记</label><br/>
                 <label><input type="checkbox" value="empty" /> 空节点</label>`;

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>待办处理</title></head><body>
          <h2>${seeyonTitle}</h2>
          <div>部门意见：[陈洁 2026-12-28 15:20] 同意。[彭胜敏 2026-12-28 15:30] 同意。</div>
          <button id="btn_submit" onclick="document.getElementById('branch_dlg').style.display='block'">提交</button>
          <div id="branch_dlg" class="seeyon-dialog" style="display:none;position:fixed;inset:80px;background:#fff;border:1px solid #333;padding:16px;z-index:200;">
            <h4>选择节点执行人（分支和人员选项）</h4>
            <div id="opts">${nodeHtml}</div>
            <button id="btn_confirm" onclick="
              const checked = Array.from(document.querySelectorAll('#opts input:checked')).map(i => i.value);
              fetch('/api/skip-node', { method:'POST', body: JSON.stringify({ checked }) }).then(() => window.close());
            ">确定</button>
          </div>
        </body></html>`);
        return;
      }

      if (reqUrl === '/api/skip-node') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const { checked } = JSON.parse(body || '{}');
          if (checked?.includes('empty')) {
            skippedLog.push(stage);
            if (stage === 'empty_vp') stage = 'empty_president';
            else if (stage === 'empty_president') stage = 'empty_secretary';
            else if (stage === 'empty_secretary') stage = 'finished';
          }
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }

      // 完结详情页：先展示 900ms 全屏灰色 loading 遮罩（与截图 image.png 同款），消散后点「打印」先弹「打印设置（表单/正文/处理意见）」小窗！
      if (reqUrl.includes('openFrom=listSent')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>审批完结详情</title>
          <style>
            .grey-mask { position:fixed; inset:0; background:rgba(128,128,128,0.92); z-index:999; display:flex; align-items:center; justify-content:center; }
          </style>
        </head><body>
          <div id="loading_mask" class="seeyon-loading grey-mask"><span></span></div>
          <div id="detail_main" style="display:none">
            <button id="btn_print" onclick="document.getElementById('print_settings').style.display='block'">打印</button>
            <h2>校内请示报告文件传阅单</h2>
            <p>${fullTitle}</p>
          </div>
          <div id="print_settings" class="seeyon-dialog" style="display:none;position:fixed;top:100px;left:200px;width:360px;background:#fff;border:1px solid #333;padding:16px;z-index:500;">
            <h4>打印设置</h4>
            <label><input type="checkbox" id="cb_form" checked /> 表单</label><br/>
            <label><input type="checkbox" id="cb_body" checked /> 正文</label><br/>
            <label><input type="checkbox" id="cb_opinion" /> 处理意见</label><br/>
            <button id="ps_ok" onclick="
              const okAll = document.getElementById('cb_form').checked && document.getElementById('cb_body').checked && document.getElementById('cb_opinion').checked;
              fetch('/api/print-settings', { method:'POST', body: JSON.stringify({ okAll }) });
              window.open('/seeyon/printForm.jsp?affairId=889900', '_blank');
              document.getElementById('print_settings').style.display='none';
            ">确定</button>
          </div>
          <script>
            if (!${stuckGreyMaskMode}) {
              setTimeout(() => {
                document.getElementById('loading_mask').style.display = 'none';
                document.getElementById('detail_main').style.display = 'block';
              }, 900);
            }
          </script>
        </body></html>`);
        return;
      }

      if (reqUrl === '/api/print-settings') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          printSettingsConfirmed = true;
          printSettingsCheckedAll = Boolean(JSON.parse(body || '{}').okAll);
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }

      // printForm.jsp：先展示 700ms 灰屏遮罩，再渲染真实审批表正文（测试 PDF 导出前去遮罩等待 + pdfjs 文本层质检！）
      if (reqUrl.includes('printForm.jsp')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>printForm.jsp</title>
          <style>.grey-mask { position:fixed; inset:0; background:rgba(136,136,136,0.95); z-index:999; }</style>
        </head><body>
          <div id="p_mask" class="loading-mask grey-mask"></div>
          <div id="p_content" style="display:none">
            <h2>校内请示报告文件传阅单</h2>
            <p>文件标题：${fullTitle}</p>
            <p>拟稿部门：信息工程学院</p>
            <p>会签意见：陈洁、彭胜敏 同意。流程已结束。</p>
          </div>
          <script>
            if (!${stuckGreyMaskMode}) {
              setTimeout(() => {
                document.getElementById('p_mask').style.display = 'none';
                document.getElementById('p_content').style.display = 'block';
              }, 700);
            }
          </script>
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    const urlBase = `http://127.0.0.1:${port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-v120-oa-'));
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const sec = new SecretStore(dir);
    db.updateSettings({
      ssoLoginUrl: `${urlBase}/login`,
      ssoUsername: '2026001',
      headlessMode: true,
      visualRescueEnabled: false,
    });
    sec.setSecret('ssoPassword', 'pass');

    const arc = new ArchiveManager(db, { templatesDir: path.resolve('packages/core/templates') });
    const qwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: '' }));
    const sess = new SessionManager(db, sec);
    const agent = new PageAgent(db, qwen);
    const orch = new WorkflowOrchestrator(db, arc, qwen, sess, agent);

    try {
      const c = createEmptyCase({
        isOwnDeptFunding: false,
        projectName: '信息工程学院实训室安全与秩序管理设施采购',
        shortName: '实训室安全秩序设施采购',
        oaTitle: fullTitle,
        oaSentConfirmed: true,
        oaAddSignDone: true,
        oaAffairId: '889900',
        oaCurrentApprover: '陈洁、彭胜敏',
        oaFlowStageNote: '已自动推送至下一环节（陈洁、彭胜敏）',
        oaFlow: {
          deputyLeaderName: '侯阳青',
          deputyLeaderNames: ['侯阳青'],
          skipDeputyLeader: false,
          deptHeadName: '陈洁',
          deptHeadNames: ['陈洁'],
          countersignName: '陈洁、彭胜敏',
          countersignNames: ['陈洁', '彭胜敏'],
          skipCountersign: false,
          vicePresidentName: '',
          vicePresidentNames: [], // 分管校领导=空节点
          needPresidentApproval: false, // 院长=空节点
          needSecretaryApproval: false, // 书记=空节点
        },
        stageStatus: {
          oa: 'awaiting_approval',
          procurement: 'pending',
          asset: 'pending',
          acceptance: 'pending',
          finance: 'pending',
        },
      });
      db.upsertCase(c);

      // 1. 单轮自动巡检：应一气呵成连续跳过 3 个空节点 → 自动 hover 进入「协同工作 → 已发事项」识别「已结束」→ 等遮罩消失 → 勾选「打印设置」3 项并点确定 → 导出通过正文质检的 PDF！
      const poll = await orch.pollAllWaitingApprovals();
      expect(skippedLog).toEqual(['empty_vp', 'empty_president', 'empty_secretary']);
      expect(printSettingsConfirmed).toBe(true);
      expect(printSettingsCheckedAll).toBe(true);
      expect(poll.advanced).toContain(c.id);

      const updated = db.getCase(c.id)!;
      expect(updated.stageStatus.oa).toBe('done');
      expect(updated.oaCurrentApprover).toBe('已结束');
      expect(updated.stageVerification?.oa?.verified).toBe(true);
      expect(updated.stageVerification?.oa?.summary).toContain('正文质检通过');

      const oaPdf = db.listAttachments(c.id).find((a) => a.kind === 'oa_approval_pdf');
      expect(oaPdf).toBeDefined();
      const { extractPdfText } = await import('../packages/core');
      const pdfParsed = await extractPdfText(fs.readFileSync(oaPdf!.localPath));
      expect(pdfParsed.ok).toBe(true);
      expect(pdfParsed.text.replace(/\s+/g, '')).toContain('实训室安全与秩序管理设施');
      expect(pdfParsed.text.replace(/\s+/g, '')).toContain('同意');

      // 2. 验证永久灰屏遮罩页绝不会被误导出归档！
      stuckGreyMaskMode = true;
      const ctxBrowser = await sess.ensureBrowser();
      const stuckPage = await ctxBrowser.newPage();
      await stuckPage.goto(`${urlBase}/seeyon/printForm.jsp?affairId=889900`, { waitUntil: 'domcontentloaded' });
      const badExport = await sess.exportVerifiedPdf(stuckPage, {
        expectedKeywords: ['请示', '传阅单'],
        docLabel: '灰屏遮罩拦截测试 PDF',
        waitTimeoutMs: 1400,
      });
      expect(badExport.ok).toBe(false);
      expect(badExport.validation.reason).toMatch(/loading|遮罩/);
      await stuckPage.close();
    } finally {
      await sess.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('v1.2.0 采购系统三道核验闸门：严禁误填「我的采购项目」搜索框与误点表头「提交时间」→ 入口选择弹窗「1万以下直购备案+货物类」→ 提交失败强制唤醒视觉自愈并核验追踪号后才变「等领导审批」', async () => {
    let entryButtonText = '非常规自定义新增入口'; // 第一阶段故意隐藏「发起采购申请」，验证闸门一阻断、不乱填搜索框、不假报等审批
    let searchBoxTyped = '';
    let submitTimeHeaderClicks = 0;
    let decoySubmitClicks = 0;
    let submittedRecord: { name: string; trackingNo: string } | null = null;
    let vlCalls = 0;

    const srv = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      if (reqUrl === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <form method="POST" action="/do-login">
            <input name="username" placeholder="请输入工号" />
            <input type="password" name="password" placeholder="请输入密码" />
            <button type="submit">登 录</button>
          </form>
        </body></html>`);
        return;
      }
      if (reqUrl === '/do-login') {
        res.writeHead(302, { Location: '/portal' });
        res.end();
        return;
      }
      if (reqUrl === '/portal') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <a href="/purchase/my-projects" target="_blank">采购管理</a>
        </body></html>`);
        return;
      }

      // 高度还原截图 Pasted_Graphic_15.png 的「我的采购项目」列表页
      if (reqUrl === '/purchase/my-projects') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>采购管理系统</title></head><body>
          <div>采购管理系统</div>
          <div>个人业务 &gt; 我的采购项目</div>
          <button id="btn_apply" type="button" onclick="document.getElementById('entry_modal').style.display='block'">${entryButtonText}</button>
          <div class="filter-bar">
            <span>审核状态</span>
            <button type="button">全部</button>
            <button type="button">审核中</button>
            <input id="list_search" type="text" placeholder="请输入项目名称、追踪号" oninput="fetch('/api/search-hit?v=' + encodeURIComponent(this.value))" />
            <span class="search-icon" title="搜索">🔍</span>
            <a>高级搜索</a>
            <a>保存条件</a>
            <a>清空条件</a>
          </div>
          <div>共${submittedRecord ? 1 : 0}项，预算总额${submittedRecord ? 6600 : 0}元</div>
          <table>
            <thead>
              <tr>
                <th>追踪号</th>
                <th>项目名称</th>
                <th><span id="hdr_submit_time" onclick="fetch('/api/hdr-click')">提交时间</span></th>
                <th>预算</th>
                <th>进度</th>
              </tr>
            </thead>
            <tbody id="list_body">
              ${
                submittedRecord
                  ? `<tr><td>${submittedRecord.trackingNo}</td><td>${submittedRecord.name}</td><td>2026-12-28</td><td>6600</td><td>审核中</td></tr>`
                  : '<tr><td colspan="5">抱歉，没有找到相关的数据。</td></tr>'
              }
            </tbody>
          </table>

          <!-- 用户确认的入口选择弹窗：「1万以下直购备案 / 货物类 / 服务类」 -->
          <div id="entry_modal" class="el-dialog" style="display:none;position:fixed;top:120px;left:220px;background:#fff;border:1px solid #333;padding:16px;z-index:300;">
            <h4>请选择采购方式与类型</h4>
            <div style="margin:8px 0;">
              <label><input type="radio" name="tier" value="under10k" /> 1万以下直购备案</label>
              <label><input type="radio" name="tier" value="over10k" /> 1万以上分散采购</label>
            </div>
            <div style="margin:8px 0;">
              <label><input type="radio" name="kind" value="goods" /> 货物类</label>
              <label><input type="radio" name="kind" value="service" /> 服务类</label>
            </div>
            <button type="button" onclick="
              const t = document.querySelector('input[name=tier]:checked')?.value;
              const k = document.querySelector('input[name=kind]:checked')?.value;
              if (t === 'under10k' && k === 'goods') {
                window.location.href = '/purchase/apply-form';
              }
            ">确定</button>
          </div>
        </body></html>`);
        return;
      }

      if (reqUrl.startsWith('/api/search-hit')) {
        const u = new URL(reqUrl, 'http://127.0.0.1');
        searchBoxTyped = u.searchParams.get('v') || '';
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (reqUrl === '/api/hdr-click') {
        submitTimeHeaderClicks++;
        res.writeHead(200);
        res.end('ok');
        return;
      }

      // 真正的采购申请填报表单：故意放一个无效的「提交」按钮 + 一个真正的「最终发起采购」按钮，测试闸门三未核验到结果时自动唤醒视觉读屏自愈！
      if (reqUrl === '/purchase/apply-form') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>新建采购申请 - 1万以下直购备案</title></head><body>
          <h2>1万以下直购备案 - 货物类采购申请</h2>
          <table>
            <tr><td>*申购单位</td><td><input value="信息工程学院" readonly /></td></tr>
            <tr><td>*项目名称</td><td><input id="f_proj" /></td></tr>
            <tr><td>*经费来源</td><td><input id="f_fund" /></td></tr>
            <tr><td>*申购理由</td><td><textarea id="f_reason"></textarea></td></tr>
            <tr><td>*供应商</td><td><input id="f_sup" /></td></tr>
            <tr><td>采购明细导入</td><td><input id="f_excel" type="file" /></td></tr>
          </table>
          <!-- 假阳性诱饵按钮：文案叫「提交申请」但点下去啥也不干，验证闸门三发现结果未达成后立即唤醒通义千问视觉读屏！ -->
          <button id="decoy_submit" type="button" onclick="fetch('/api/decoy')">提交申请</button>
          <button id="real_commit_btn" type="button" onclick="
            const nm = document.getElementById('f_proj').value;
            fetch('/api/real-proc-submit', { method:'POST', body: JSON.stringify({ name: nm }) }).then(() => {
              document.getElementById('result_box').innerHTML = '<div>提交成功！追踪号：202612290009</div><table><tbody><tr><td>202612290009</td><td>' + nm + '</td><td>审核中</td></tr></tbody></table>';
            });
          ">最终发起采购</button>
          <div id="result_box"></div>
        </body></html>`);
        return;
      }

      if (reqUrl === '/api/decoy') {
        decoySubmitClicks++;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (reqUrl === '/api/real-proc-submit') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          submittedRecord = { name: parsed.name || '', trackingNo: '202612290009' };
          res.writeHead(200);
          res.end('ok');
        });
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    const urlBase = `http://127.0.0.1:${port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-v120-proc-'));
    const db = new LocalDb(dir, path.join(dir, '归档'));
    const sec = new SecretStore(dir);
    db.updateSettings({
      ssoLoginUrl: `${urlBase}/login`,
      ssoUsername: '2026001',
      headlessMode: true,
      visualRescueEnabled: false, // 阶段 1 先关闭视觉自愈，测试闸门一绝不乱填搜索框、绝不假报等审批
      stageSubmitPolicy: {
        oa: 'L3_confirm',
        procurement: 'L2_conditional',
        asset: 'L1_silent',
        acceptance: 'L1_silent',
        finance: 'L3_confirm',
      },
    });
    sec.setSecret('ssoPassword', 'pass');
    sec.setSecret('llmApiKey', 'sk-mock-v120');

    const arc = new ArchiveManager(db, { templatesDir: path.resolve('packages/core/templates') });
    const mockTransport: LlmTransport = {
      async chat(params) {
        const userMsg = params.messages.find((m) => m.role === 'user');
        let payloadText = '';
        if (userMsg) {
          if (typeof userMsg.content === 'string') payloadText = userMsg.content;
          else if (Array.isArray(userMsg.content)) {
            for (const part of userMsg.content) {
              if (part.type === 'text' && part.text) payloadText += part.text;
            }
          }
        }
        try {
          const parsed = JSON.parse(payloadText) as {
            visibleTextSnippet?: string;
            elements?: VisualMarkElement[];
          };
          if (Array.isArray(parsed.elements)) {
            vlCalls++;
            if ((parsed.visibleTextSnippet || '').includes('202612290009')) {
              return JSON.stringify({
                status: 'done',
                observation: '页面已出现提交成功与追踪号 202612290009',
                reasoning: '采购申请已真正提交并生成追踪号',
                actions: [],
                verifyHint: { expectTextPresent: ['202612290009'] },
              });
            }
            const realBtn = parsed.elements.find((e) => e.text.includes('最终发起采购') || e.idHint === 'real_commit_btn');
            if (realBtn) {
              return JSON.stringify({
                status: 'act',
                observation: '常规提交申请按钮无响应，应点击真正提交按钮「最终发起采购」',
                reasoning: '改点最终发起采购按钮以提交表单并生成追踪号',
                actions: [{ action: 'click', markId: realBtn.markId, purpose: '点击最终发起采购' }],
              });
            }
          }
        } catch {
          // non-JSON prompt
        }
        return JSON.stringify({ actions: [], questionsForUser: [] });
      },
    };
    const qwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: sec.getSecret('llmApiKey') }), mockTransport);
    const sess = new SessionManager(db, sec);
    const agent = new PageAgent(db, qwen);
    const orch = new WorkflowOrchestrator(db, arc, qwen, sess, agent);

    try {
      const c = createEmptyCase({
        isOwnDeptFunding: true,
        projectName: '信息工程学院实训室安全与秩序管理设施采购',
        shortName: '实训室安全秩序设施采购',
        fundingSource: '实训室建设专项经费',
        applyReason: '保障实训室安全管理需要',
        supplierName: '福州实训科技公司',
        items: [
          {
            id: 'it1',
            name: '防撞警示柱',
            itemKind: 'goods',
            goodsSubType: 'general',
            unitPrice: 330,
            quantity: 20,
            brand: '海康',
            spec: 'HK-100',
            techParams: '不锈钢',
            unit: '个',
            acceptanceResult: '合格',
          },
        ],
        stageStatus: {
          oa: 'skipped',
          procurement: 'pending',
          asset: 'pending',
          acceptance: 'pending',
          finance: 'pending',
        },
      });
      db.upsertCase(c);

      // 阶段 1：无法进入表单时，闸门一必须直接阻断，绝不在搜索框打字、绝不点表头「提交时间」、绝不把状态标为「等领导审批」！
      const blocked = await orch.advanceCase(c.id);
      expect(blocked.result.outcome).toBe('error');
      expect(db.getCase(c.id)?.stageStatus.procurement).toBe('error');
      expect(searchBoxTyped).toBe(''); // 列表搜索框一字未动！
      expect(submitTimeHeaderClicks).toBe(0); // 表头「提交时间」绝未被误点！
      expect(blocked.caseData.pendingInteraction?.stageErrorInfo?.teachContext?.intentKey).toBe(
        'procurement.open_apply_form'
      );

      // 阶段 2：恢复真实「发起采购申请」按钮并开启视觉自愈：
      // 应自动点击「发起采购申请」→ 自动在入口弹窗选「1万以下直购备案 + 货物类 + 确定」→ 填报真实表单 →
      // 点诱饵「提交申请」后闸门三发现无提交回执 → 自动唤醒通义千问视觉读屏点击「最终发起采购」→ 核验到追踪号并沉淀站点经验库！
      entryButtonText = '发起采购申请';
      db.updateSettings({ visualRescueEnabled: true });
      const procPage = await sess.openSystem('procurement');
      await procPage.page!.reload({ waitUntil: 'domcontentloaded' });

      const okRes = await orch.advanceCase(c.id);
      expect(okRes.result.outcome).toBe('submitted_awaiting_approval');
      expect(searchBoxTyped).toBe('');
      expect(decoySubmitClicks).toBeGreaterThanOrEqual(1); // 证明常规脚本曾命中诱饵按钮，但被结果核验识破！
      expect(vlCalls).toBeGreaterThanOrEqual(1); // 证明「结果未达成」强制唤醒了视觉读屏自愈！
      const finalRec = submittedRecord as { name: string; trackingNo: string } | null;
      expect(finalRec?.name).toBe('信息工程学院实训室安全与秩序管理设施采购');
      expect(db.getCase(c.id)?.stageStatus.procurement).toBe('awaiting_approval');
      expect(db.getCase(c.id)?.procurementTrackingNo).toBe('202612290009');
      expect(db.getCase(c.id)?.stageVerification?.procurement?.verified).toBe(true);
      // 验证正确提交动作已被沉淀进「站点经验库」！
      expect(db.listLearnedUiActions('procurement', 'procurement.submit').length).toBe(1);
    } finally {
      await sess.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
