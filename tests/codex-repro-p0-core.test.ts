import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkflowOrchestrator } from '../electron/engine/orchestrator';
import { PageAgent } from '../electron/engine/pageAgent';
import * as pb from '../electron/engine/playbooks';
import { SessionManager } from '../electron/engine/sessionManager';
import { buildUiPageSignature } from '../electron/engine/visualRescueAgent';
import { QwenClient } from '../electron/llm/qwenClient';
import { ArchiveManager } from '../electron/store/archiveManager';
import { LocalDb } from '../electron/store/localDb';
import { SecretStore } from '../electron/store/secretStore';
import { CaseData, createEmptyCase } from '../packages/core';

interface ReproEnv {
  tmp: string;
  db: LocalDb;
  session: SessionManager;
  qwen: QwenClient;
  archive: ArchiveManager;
  agent: PageAgent;
  orch: WorkflowOrchestrator;
  make: (extra?: Partial<CaseData>) => CaseData;
  ctx: (c: CaseData) => pb.PlaybookContext;
  cleanup: () => Promise<void>;
}

function createReproEnv(prefix: string): ReproEnv {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new LocalDb(tmp, path.join(tmp, 'archive'));
  db.updateSettings({ headlessMode: true, visualRescueEnabled: false });
  const session = new SessionManager(db, new SecretStore(tmp));
  const qwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: '' }));
  const archive = new ArchiveManager(db, {
    templatesDir: path.resolve('packages/core/templates'),
    pdfJsDir: path.resolve('public/pdfjs'),
  });
  const agent = new PageAgent(db, qwen);
  const orch = new WorkflowOrchestrator(db, archive, qwen, session, agent);

  const make = (extra: Partial<CaseData> = {}) =>
    db.upsertCase(
      createEmptyCase({
        isOwnDeptFunding: true,
        projectName: '教学仪器采购甲项目',
        shortName: '教学仪器',
        fundingSource: '教学专项经费',
        applyReason: '教学实验需要',
        supplierName: '甲公司',
        items: [
          {
            id: 'i1',
            name: '交换机',
            itemKind: 'goods',
            goodsSubType: 'equipment',
            unitPrice: 800,
            quantity: 2,
            brand: '甲品牌',
            spec: 'S1',
            techParams: '千兆',
            unit: '台',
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
        ...extra,
      })
    );

  const ctx = (c: CaseData): pb.PlaybookContext => ({
    caseData: c,
    db,
    archive,
    session,
    agent,
    plan: orch.getCasePlan(c),
    memory: db.getMemoryProfile(),
    learnedRules: [],
    submitPolicy: 'L2_conditional',
    attemptId: 'synthetic',
    log: () => {},
  });

  const cleanup = async () => {
    await session.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  return { tmp, db, session, qwen, archive, agent, orch, make, ctx, cleanup };
}

describe('Codex v2 二轮复审核心红线回归（Batch 1：P0-01 / P0-02 / P0-03 / P0-07）', () => {
  it('P0-01 [vision.ts + one.ts]：只读核验绝不回放候选写动作且未开列表返 ok=false/unknown；采购查单失败立即中止严禁落入补发', async () => {
    const env = createReproEnv('fvti-codex-p001-');
    try {
      // --- 1. vision.ts 反例：预置指向「提交」按钮的 user_teach 候选配方，开启 visualRescueEnabled ---
      env.db.updateSettings({ visualRescueEnabled: true });
      const browser = await env.session.ensureBrowser();
      const page = await browser.newPage();
      let writes = 0;
      await browser.route('http://audit.local/**', (route) => {
        if (route.request().method() === 'POST') writes++;
        return route.fulfill({
          status: 200,
          contentType: 'text/html;charset=utf-8',
          body: '<html><body>已就绪</body></html>',
        });
      });

      await page.goto('http://audit.local/seeyon/main.do');
      await page.setContent(
        '<h1>我的工作 致远OA</h1><button id="go" onclick="fetch(\'/mock-write\',{method:\'POST\'})">提交</button>'
      );
      const anchor = (await env.agent.visualRescue.collectUncoveredInteractiveElements(page)).find(
        (x) => x.meta.text === '提交'
      )?.anchor;
      expect(anchor).toBeTruthy();

      env.db.recordLearnedUiAction({
        system: 'oa',
        intentKey: 'oa.open_sent_list',
        intentLabel: 'test',
        pageSignature: buildUiPageSignature(page.url()),
        source: 'user_teach',
        steps: [{ anchor: anchor!, action: 'click', purpose: 'click' }],
      });

      const oaCase = env.make({
        isOwnDeptFunding: false,
        oaTitle: '关于教学仪器采购甲项目的请示',
        stageStatus: { oa: 'awaiting_approval', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
      });
      const read = await env.orch.verifyCaseStageReadOnly(oaCase.id, 'oa');
      expect(writes).toBe(0); // 只读核验绝不能发出 POST 写请求！
      expect(read.ok).toBe(false); // 未打开已发列表，绝不能报 ok=true！
      expect(read.found).toBe(false);
      expect(read.state).toBe('unknown'); // 绝不能误报 not_sent！

      // --- 2. one.ts 反例：采购补发前查单入口返回网络不可用，严禁落入填报/提交 ---
      const procPage = await browser.newPage();
      const procCase = env.make();
      let reads = 0;
      let procWrites = 0;
      const procHtml =
        '<div class="el-form-item"><label>项目名称</label><input id="query" placeholder="搜索"></div>' +
        '<form onsubmit="return false"><input id="real" placeholder="项目名称"><input placeholder="经费来源"><input placeholder="申购理由"><input placeholder="供应商"><input placeholder="项目用途"><input type="file" name="导入Excel"><button type="button" onclick="document.querySelector(\'tbody\').innerHTML=\'<tr><td>教学仪器采购乙项目 审核中</td></tr>\'">提交申请</button><table><tbody></tbody></table></form>';
      await procPage.setContent(procHtml);
      procPage.on('request', (r) => {
        if (r.method() !== 'GET') procWrites++;
      });

      env.session.listOpenWindows = async () => [];
      env.session.openSystem = async () =>
        ++reads === 1 ? { ok: false, message: '网络不可用' } : { ok: true, message: 'ok', page: procPage };

      env.db.patchCase(procCase.id, { stageStatus: { ...procCase.stageStatus, procurement: 'awaiting_approval' } });
      const res = await env.orch.advanceCase(procCase.id, {
        targetStage: 'procurement',
        confirmRecreateAfterVerify: true,
      });
      expect(reads).toBe(1); // 查单失败立即中止，绝不发起第 2 次 openSystem 进入填报！
      expect(procWrites).toBe(0);
      expect(res.result.outcome).toBe('error');
      expect(res.caseData.procurementStatus).toBe('unknown');
      expect(res.caseData.stageVerification?.procurement?.verified).not.toBe(true);
      const inputValues = await procPage.locator('input').evaluateAll((es) => es.map((e) => (e as HTMLInputElement).value));
      expect(inputValues.every((v) => v === '')).toBe(true);
    } finally {
      await env.cleanup();
    }
  }, 60000);

  it('P0-02 [oa.ts + one.ts]：同简称不同全称严防 OA 错单重抓/误提交/篡改 affairId，且采购编号严格按结构化列定位不被备注列抢占', async () => {
    const env = createReproEnv('fvti-codex-p002-');
    try {
      const browser = await env.session.ensureBrowser();
      const home = await browser.newPage();
      const posts: string[] = [];
      let body =
        '<h2>已发事项</h2><table><tr><th>标题</th><th>当前待办人</th></tr>' +
        '<tr data-summary-id="111111"><td>关于教学仪器采购甲项目的请示</td><td>已结束</td></tr></table>';

      await browser.route('http://audit.local/**', async (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() === 'POST') posts.push(url.pathname);
        const respBody =
          url.pathname === '/oa'
            ? body
            : url.pathname === '/printForm.jsp'
              ? '<h2>关于教学仪器采购乙项目的请示</h2><p>乙单旧预览，仅有标题，无其他内容。</p>'
              : '<h1>关于教学仪器采购乙项目的请示</h1><button onclick="fetch(\'/submit-b\',{method:\'POST\'}).then(()=>window.close())">提交</button>';
        await route.fulfill({ status: 200, contentType: 'text/html;charset=utf-8', body: respBody });
      });

      await home.goto('http://audit.local/oa');
      const caseA = env.make({
        isOwnDeptFunding: false,
        oaTitle: '关于教学仪器采购甲项目的请示',
        oaBody: '请购置实验用数字仪器和传感器一批',
        oaSummaryId: '111111',
        oaAffairId: '111100',
        oaSentConfirmed: true,
        stageStatus: { oa: 'awaiting_approval', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
      });

      // --- 1. oa.ts 反例 1：同时打开无编号的乙单 printForm.jsp（同简称「教学仪器」），重抓必须拒绝 ---
      const preview = await browser.newPage();
      await preview.goto('http://audit.local/printForm.jsp');
      const exp = await env.orch.reexportStagePdf(caseA.id, 'oa');
      expect(exp.ok).toBe(false);
      expect(env.db.getCase(caseA.id)?.stageStatus.oa).not.toBe('done');
      expect(env.db.listAttachments(caseA.id).filter((x) => x.kind === 'oa_approval_pdf')).toHaveLength(0);
      if (!preview.isClosed()) await preview.close();

      // --- 2. oa.ts 反例 2：连续两轮打开同简称乙单待办（affairId=222200，无 summaryId），巡检严禁提交或改写甲单 affairId ---
      body =
        '<h2>已发事项</h2><table><tr><th>标题</th><th>当前待办人</th></tr>' +
        '<tr data-summary-id="111111"><td>关于教学仪器采购甲项目的请示</td><td>甲领导</td></tr></table><div>我的模板</div>';
      await home.reload();
      env.db.patchCase(caseA.id, {
        stageStatus: caseA.stageStatus,
        oaApprovalState: 'in_progress',
        oaAddSignDone: true,
        oaArchiveState: 'none',
      });

      for (let i = 1; i <= 2; i++) {
        const pending = await browser.newPage();
        await pending.goto('http://audit.local/collaboration.do?method=summary&affairId=222200');
        await env.orch.pollAllWaitingApprovals();
        expect(posts).toEqual([]); // 绝不提交乙单！
        expect(pending.isClosed()).toBe(false);
        expect(env.db.getCase(caseA.id)?.oaAffairId).toBe('111100'); // 绝不被篡改为 222200！
        expect(env.db.getCase(caseA.id)?.oaSummaryId).toBe('111111');
        await pending.close();
      }

      // --- 3. one.ts 反例：采购乙单 202609000002 备注提及「参考原单202609000001」，查证必须命中已驳回的甲单 ---
      const procPage = await browser.newPage();
      env.session.openSystem = async () => ({ ok: true, message: 'ok', page: procPage });
      const procCase = env.make({ procurementTrackingNo: '202609000001' });

      // 正序：乙单在前、甲单在后
      await procPage.setContent(
        '<table><tr><td>乙单</td><td>202609000002</td><td>参考原单202609000001</td><td>已通过</td></tr>' +
          '<tr><td>甲单</td><td>202609000001</td><td>已驳回</td></tr></table>'
      );
      const forward = await pb.verifyProcurementStatusReadOnly(env.ctx(procCase));
      expect(forward.trackingNo).toBe('202609000001');
      expect(forward.procurementStatus).toBe('rejected');
      expect(forward.rejected).toBe(true);

      // 倒序一致性核对
      await procPage.setContent(
        '<table><tr><td>甲单</td><td>202609000001</td><td>已驳回</td></tr>' +
          '<tr><td>乙单</td><td>202609000002</td><td>参考原单202609000001</td><td>已通过</td></tr></table>'
      );
      const reversed = await pb.verifyProcurementStatusReadOnly(env.ctx(procCase));
      expect(reversed.trackingNo).toBe('202609000001');
      expect(reversed.procurementStatus).toBe('rejected');
    } finally {
      await env.cleanup();
    }
  }, 60000);

  it('P0-03 [one.ts + retry.ts + queue.ts]：严格乐观锁、防迟到查询覆盖新版、跨实例写一致、HTTP 202 防二次 POST 及启动恢复', async () => {
    const env = createReproEnv('fvti-codex-p003-');
    try {
      // --- 1. one.ts 反例：upsertCase 缺失 version / 超前 version(999) / 过期 version(1) 必须全部拒绝 ---
      const c = env.make();
      const v2 = env.db.patchCase(c.id, { oaCurrentApprover: '新节点' });
      expect(v2.version).toBe(2);
      for (const badVer of [undefined, 1, 999] as Array<number | undefined>) {
        expect(() => env.db.upsertCase({ ...c, version: badVer, oaCurrentApprover: '旧节点' })).toThrow(
          /STALE_CASE_VERSION/
        );
      }
      expect(env.db.getCase(c.id)?.version).toBe(2);
      expect(env.db.getCase(c.id)?.oaCurrentApprover).toBe('新节点');

      // --- 2. retry.ts 反例：两个 LocalDb 实例先后写入，后写者不得抹掉前写者字段 ---
      const secondDb = new LocalDb(env.tmp, path.join(env.tmp, 'archive'));
      const w1 = env.db.patchCase(c.id, { oaCurrentApprover: 'new' });
      const w2 = secondDb.patchCase(c.id, { supplierName: 'changed' });
      const reloaded = new LocalDb(env.tmp, path.join(env.tmp, 'archive')).getCase(c.id)!;
      expect(w2.version).toBe(w1.version! + 1);
      expect(reloaded.oaCurrentApprover).toBe('new');
      expect(reloaded.supplierName).toBe('changed');

      // --- 3. one.ts 反例：采购只读查询暂停期间外部更新追踪号至 003/in_review，迟到查询严禁覆写回 001/rejected ---
      const browser = await env.session.ensureBrowser();
      const page = await browser.newPage();
      const u = env.make({ procurementTrackingNo: '202609000001' });
      await page.setContent('<table><tr><td>教学仪器采购甲项目</td><td>202609000001</td><td>已驳回</td></tr></table>');

      let signal!: () => void;
      let resume!: () => void;
      const started = new Promise<void>((r) => {
        signal = r;
      });
      const paused = new Promise<void>((r) => {
        resume = r;
      });
      env.session.openSystem = async () => {
        signal();
        await paused;
        return { ok: true, message: 'ok', page };
      };

      const pendingVerify = env.orch.verifyCaseStageReadOnly(u.id, 'procurement');
      await started;
      const concurrent = await env.orch.reexportStagePdf(u.id, 'procurement');
      expect(concurrent.ok).toBe(false);
      const edited = env.db.patchCase(u.id, { procurementTrackingNo: '202609000003', procurementStatus: 'in_review' });
      resume();
      const verifyOut = await pendingVerify;
      expect(verifyOut.ok).toBe(false);
      expect(verifyOut.state).toBe('stale_discarded');
      const after = env.db.getCase(u.id)!;
      expect([after.version, after.procurementTrackingNo, after.procurementStatus]).toEqual([
        edited.version,
        '202609000003',
        'in_review',
      ]);

      // --- 4. retry.ts 反例：采购收到 HTTP 202 且无 DOM 回执，连续两次 advanceCase 严禁发出第 2 次 POST ---
      const submitPage = await browser.newPage();
      const submissions: Array<string | null> = [];
      await browser.route('http://audit.local/**', async (route) => {
        if (route.request().method() === 'POST') {
          submissions.push(route.request().postData());
          return route.fulfill({ status: 202, body: 'accepted' });
        }
        return route.fulfill({
          status: 200,
          contentType: 'text/html;charset=utf-8',
          body:
            '<h1>采购申请</h1><form><input placeholder="项目名称"><input placeholder="经费来源"><input placeholder="申购理由"><input placeholder="供应商"><input placeholder="项目用途"><input type="file" name="导入Excel"><button type="button" onclick="fetch(\'/submit\',{method:\'POST\',body:this.form.elements[0].value})">提交申请</button></form>',
        });
      });
      await submitPage.goto('http://audit.local/procurement');
      env.session.openSystem = async () => ({ ok: true, message: 'ok', page: submitPage });

      const c202 = env.make();
      const run1 = await env.orch.advanceCase(c202.id);
      expect(run1.caseData.stageStatus.procurement).toBe('error');
      expect(run1.caseData.pendingSubmit?.procurement?.httpStatus).toBe(202);
      expect(submissions).toHaveLength(1);

      const run2 = await env.orch.advanceCase(c202.id);
      expect(run2.caseData.stageStatus.procurement).toBe('error');
      expect(run2.caseData.pendingSubmit?.procurement).toBeTruthy();
      expect(submissions).toHaveLength(1); // 绝不触发第 2 次相同 POST！

      // --- 5. queue.ts 反例：重启恢复保留带 oaSummaryId 的 running OA 为 awaiting_approval，带 pendingSubmit 的采购恢复为 error ---
      const cBoot = env.make({
        stageStatus: { oa: 'running', procurement: 'running', asset: 'running', acceptance: 'running', finance: 'running' },
        oaSummaryId: '123456789',
        pendingSubmit: {
          procurement: {
            attemptId: 'att_202',
            submittedAt: new Date().toISOString(),
            httpStatus: 202,
            reason: '待确认',
          },
        },
      });
      const booted = new LocalDb(env.tmp, path.join(env.tmp, 'archive')).getCase(cBoot.id)!;
      expect(booted.stageStatus.oa).toBe('awaiting_approval');
      expect(booted.stageStatus.procurement).toBe('error');
    } finally {
      await env.cleanup();
    }
  }, 60000);

  it('P0-07 [stages.ts]：财务禁凭 hash 判完成；验收禁凭显露隐藏链接或他项通知书完成；资产禁草稿/占位单号且 PDF 失败重试绝不二次入库', async () => {
    const env = createReproEnv('fvti-codex-p007-');
    try {
      const browser = await env.session.ensureBrowser();
      const page = await browser.newPage();
      const posts: string[] = [];
      await browser.route('http://audit.local/**', async (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() === 'POST') posts.push(url.pathname);
        await route.fulfill({
          status: 200,
          contentType: 'text/html;charset=utf-8',
          body: url.pathname === '/notice' ? '<h2>采购办结通知书</h2><p>完全无关的乙项目验收已办结</p>' : 'ok',
        });
      });

      const invoices = [
        {
          id: 'inv_a1',
          invoiceNumber: '26352000000112233445',
          issueDate: '2026-12-28',
          totalAmount: 600,
          sellerName: '测试公司',
        },
      ];
      const items = [
        {
          id: 'it_1',
          name: '实训打印硒鼓',
          itemKind: 'goods' as const,
          goodsSubType: 'general' as const,
          unitPrice: 300,
          quantity: 2,
          brand: '惠普',
          spec: 'A',
          techParams: '',
          unit: '个',
          acceptanceResult: '合格',
        },
      ];

      // --- 1. stages.ts 财务反例：按钮仅改 location.hash = 'help'，0 POST，严禁判 done / verified=true ---
      await page.goto('http://audit.local/finance');
      const finCase = env.make({
        invoices,
        items,
        stageStatus: { oa: 'skipped', procurement: 'done', asset: 'done', acceptance: 'done', finance: 'pending' },
      });
      await page.setContent(
        '<h1>日常报销 YB202612290001</h1><div>发票号码<input placeholder="发票号码"><input placeholder="开票日期"></div><button type="button" onclick="location.hash=\'help\'">正式提交</button>'
      );
      const finRes = await env.orch.advanceCase(finCase.id, { forceSubmitCurrentStage: true });
      expect(posts).toEqual([]);
      expect(finRes.result.outcome).toBe('error');
      expect(finRes.caseData.stageStatus.finance).toBe('error');
      expect(finRes.caseData.stageVerification?.finance?.verified).not.toBe(true);

      // --- 2. stages.ts 验收反例 1：0 POST 仅显露已有隐藏链接 <a style="display:none">，严禁判完成或归档 ---
      await page.goto('http://audit.local/accept');
      const accCase1 = env.make({
        invoices,
        items,
        stageStatus: { oa: 'skipped', procurement: 'done', asset: 'done', acceptance: 'pending', finance: 'pending' },
      });
      await page.setContent(
        '<h2>采购验收入库</h2><label for="d">验收时间</label><input id="d"><button type="button" onclick="document.querySelector(\'a\').style.display=\'inline\'">提交验收</button><a href="/notice" target="_blank" style="display:none">打印办结通知书</a>'
      );
      const accRes1 = await env.orch.advanceCase(accCase1.id, { forceSubmitCurrentStage: true });
      expect(accRes1.result.outcome).toBe('error');
      expect(accRes1.caseData.stageStatus.acceptance).toBe('error');
      expect(env.db.listAttachments(accCase1.id).filter((a) => a.kind === 'completion_notice_pdf')).toHaveLength(0);

      // --- 2b. 验收反例 2：即使有真实 POST，/notice 内容是其他项目的通知书也必须拦截归档 ---
      const accCase2 = env.make({
        invoices,
        items,
        stageStatus: { oa: 'skipped', procurement: 'done', asset: 'done', acceptance: 'pending', finance: 'pending' },
      });
      await page.setContent(
        '<h2>采购验收入库</h2><label for="d">验收时间</label><input id="d"><button type="button" onclick="fetch(\'/api/acc-ok\',{method:\'POST\'}).then(()=>{const a=document.createElement(\'a\');a.href=\'/notice\';a.target=\'_blank\';a.textContent=\'打印办结通知书\';document.body.append(a);})">提交验收</button>'
      );
      const accRes2 = await env.orch.advanceCase(accCase2.id, { forceSubmitCurrentStage: true });
      expect(accRes2.result.outcome).toBe('error');
      expect(accRes2.caseData.stageStatus.acceptance).toBe('error');
      expect(env.db.listAttachments(accCase2.id).filter((a) => a.kind === 'completion_notice_pdf')).toHaveLength(0);

      // --- 3. stages.ts 资产反例 1：POST /api/save-draft + 「保存成功」无真实单号，严禁合成 ITEM_1 或判完成 ---
      await page.goto('http://audit.local/asset');
      const assetDraftCase = env.make({
        invoices,
        items,
        stageStatus: { oa: 'skipped', procurement: 'done', asset: 'pending', acceptance: 'pending', finance: 'pending' },
      });
      const assetHtml =
        '<h1>低值耐用品登记</h1><table>' +
        ['台件', '资产名称', '单价', '金额', '发票号'].map((t) => `<tr><td>${t}</td><td><input></td></tr>`).join('') +
        '</table><button type="button" onclick="fetch(\'/api/save-draft\',{method:\'POST\'}).then(()=>document.body.append(\'保存成功\'))">提交入库</button>';
      await page.setContent(assetHtml);
      const assetDraftRes = await env.orch.advanceCase(assetDraftCase.id, { forceSubmitCurrentStage: true });
      expect(assetDraftRes.result.outcome).toBe('error');
      expect(assetDraftRes.caseData.stageStatus.asset).toBe('error');
      expect(assetDraftRes.caseData.assetEntryNos).toEqual([]);
      expect(assetDraftRes.caseData.assetCompletedItems || []).toEqual([]);
      expect(env.db.listAttachments(assetDraftCase.id).filter((a) => a.kind === 'asset_low_value_pdf')).toHaveLength(0);

      // --- 4. stages.ts 资产反例 2：业务入库成功（DD2026122901）但 PDF 导出失败 → 重试只能重抓 PDF，绝不发第 2 次入库 POST！ ---
      posts.length = 0;
      const assetSplitCase = env.make({
        invoices,
        items,
        stageStatus: { oa: 'skipped', procurement: 'done', asset: 'pending', acceptance: 'pending', finance: 'pending' },
      });
      const origExport = env.session.exportVerifiedPdf.bind(env.session);
      env.session.exportVerifiedPdf = async () => ({
        ok: false,
        validation: {
          ok: false,
          pageCount: 0,
          byteLength: 0,
          textLength: 0,
          textPreview: '',
          matchedKeywords: [],
          reason: '模拟归档失败',
        },
        pageReadiness: {
          ready: true,
          hasLoadingMask: false,
          textLength: 0,
          matchedKeywords: [],
        },
      });

      // 第 1 次：提交成功拿真单号 DD2026122901，PDF 失败
      await page.setContent(
        assetHtml.replace('save-draft', 'asset-entry').replace('保存成功', '入库成功，入库单号：DD2026122901')
      );
      const ar1 = await env.orch.advanceCase(assetSplitCase.id, { forceSubmitCurrentStage: true });
      expect(ar1.result.outcome).toBe('error');
      expect(ar1.caseData.stageStatus.asset).toBe('error');
      expect(posts.filter((p) => p === '/api/asset-entry')).toHaveLength(1);
      expect(ar1.caseData.assetEntryNos).toEqual(['DD2026122901']);
      expect(ar1.caseData.assetCompletedItems?.[0]?.entryNo).toBe('DD2026122901');
      expect(ar1.caseData.assetCompletedItems?.[0]?.archived).toBe(false);

      // 第 2 次（PDF 仍失败）：跳过填报与提交，绝不再发 /api/asset-entry POST，也绝不产生 DD2026122902！
      await page.setContent(
        assetHtml.replace('save-draft', 'asset-entry').replace('保存成功', '入库成功，入库单号：DD2026122902')
      );
      const ar2 = await env.orch.advanceCase(assetSplitCase.id, { forceSubmitCurrentStage: true });
      expect(ar2.result.outcome).toBe('error');
      expect(ar2.caseData.stageStatus.asset).toBe('error');
      expect(posts.filter((p) => p === '/api/asset-entry')).toHaveLength(1); // 关键断言：绝不二次入库！
      expect(ar2.caseData.assetEntryNos).toEqual(['DD2026122901']);
      expect(ar2.caseData.assetCompletedItems?.[0]?.archived).toBe(false);

      // 第 3 次（恢复真实 PDF 导出，页面呈现单号 DD2026122901 凭证）：仅补抓 PDF 完成归档，POST 仍为 1！
      env.session.exportVerifiedPdf = origExport;
      await page.setContent(
        '<h1>低值耐用品入库单</h1><p>资产名称：实训打印硒鼓</p><p>入库单号：DD2026122901</p><p>金额：600元</p>'
      );
      const ar3 = await env.orch.advanceCase(assetSplitCase.id, { forceSubmitCurrentStage: true });
      expect(posts.filter((p) => p === '/api/asset-entry')).toHaveLength(1);
      expect(ar3.result.outcome).toBe('completed');
      expect(ar3.caseData.stageStatus.asset).toBe('done');
      expect(ar3.caseData.assetEntryNos).toEqual(['DD2026122901']);
      expect(ar3.caseData.assetCompletedItems?.[0]?.archived).toBe(true);
      const archivedAssetPdfs = env.db.listAttachments(assetSplitCase.id).filter((a) => a.kind === 'asset_low_value_pdf');
      expect(archivedAssetPdfs).toHaveLength(1);
      expect(crypto.createHash('sha256').update(fs.readFileSync(archivedAssetPdfs[0].localPath)).digest('hex')).toBe(
        archivedAssetPdfs[0].sha256
      );
    } finally {
      await env.cleanup();
    }
  }, 60000);
});
