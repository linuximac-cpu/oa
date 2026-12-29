import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkflowOrchestrator } from '../electron/engine/orchestrator';
import { PageAgent } from '../electron/engine/pageAgent';
import { SessionManager } from '../electron/engine/sessionManager';
import { QwenClient } from '../electron/llm/qwenClient';
import { ArchiveManager } from '../electron/store/archiveManager';
import { LocalDb } from '../electron/store/localDb';
import { SecretStore } from '../electron/store/secretStore';
import { createEmptyCase, extractPdfText, validateExportedPdf } from '../packages/core';

interface MockEnv {
  tmpDir: string;
  baseUrl: string;
  server: http.Server;
  db: LocalDb;
  secrets: SecretStore;
  archive: ArchiveManager;
  qwen: QwenClient;
  session: SessionManager;
  agent: PageAgent;
  orch: WorkflowOrchestrator;
  cleanup: () => Promise<void>;
}

async function createMockEnv(
  handler: http.RequestListener,
  opts?: {
    apiKey?: string;
    visualRescueEnabled?: boolean;
    qwenChat?: (params: unknown) => Promise<string>;
  }
): Promise<MockEnv> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-audit-reg-'));
  const db = new LocalDb(tmpDir, path.join(tmpDir, '归档'));
  const secrets = new SecretStore(tmpDir);
  db.updateSettings({
    ssoLoginUrl: `${baseUrl}/login`,
    ssoUsername: '2026001',
    headlessMode: true,
    visualRescueEnabled: opts?.visualRescueEnabled ?? false,
  });
  secrets.setSecret('ssoPassword', 'pass123');
  if (opts?.apiKey) {
    secrets.setSecret('llmApiKey', opts.apiKey);
  }

  const archive = new ArchiveManager(db, {
    templatesDir: path.resolve('packages/core/templates'),
    pdfJsDir: path.resolve('public/pdfjs'),
  });
  const qwen = new QwenClient(
    () => ({ llm: db.getSettings().llm, apiKey: secrets.getSecret('llmApiKey') }),
    opts?.qwenChat ? { chat: opts.qwenChat as never } : undefined
  );
  const session = new SessionManager(db, secrets);
  const agent = new PageAgent(db, qwen);
  const orch = new WorkflowOrchestrator(db, archive, qwen, session, agent);

  return {
    tmpDir,
    baseUrl,
    server,
    db,
    secrets,
    archive,
    qwen,
    session,
    agent,
    orch,
    cleanup: async () => {
      await session.close().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function sha256OfFile(fp: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
}

function serveBasicSsoAndPortal(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const u = req.url || '/';
  if (u === '/login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <form method="POST" action="/do-login">
        <input name="username" placeholder="请输入工号" />
        <input type="password" name="password" placeholder="请输入密码" />
        <button type="submit">登录</button>
      </form>
    </body></html>`);
    return true;
  }
  if (u === '/do-login') {
    res.writeHead(302, { Location: '/portal' });
    res.end();
    return true;
  }
  if (u === '/portal') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <a href="/seeyon/main.do?method=main" target="_blank">协同办公</a>
      <a href="/procurement" target="_blank">采购管理</a>
      <a href="/asset" target="_blank">资产管理</a>
      <a href="/finance" target="_blank">网上报账</a>
    </body></html>`);
    return true;
  }
  return false;
}

const oaPrintToolbar = '<div class="print-toolbar"><button onclick="window.print()">打印</button>' +
  ['标题', '发起人', '发起时间', '正文', '附言', '原协同意见', '处理人意见区', '转发意见', '流程日志']
    .map((label) => '<label><input type="checkbox">' + label + '</label>').join('') + '</div>';

describe('5. Codex 审计 14 项反例与 P0–P1 核心契约回归套件', () => {
  it('P0-01 [O2]：重抓已完成甲单 PDF 与只读核验时，绝不触碰同时打开的乙单待办弹窗，零写请求且绝不窜改甲单 affairId', async () => {
    let caseBSubmitClicks = 0;
    let caseBAddSignClicks = 0;
    let newTemplateClicks = 0;

    const env = await createMockEnv((req, res) => {
      if (serveBasicSsoAndPortal(req, res)) return;
      const u = req.url || '/';
      if (u.startsWith('/seeyon/main.do')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>致远OA</title></head><body>
          <div><span>协同工作</span> <a href="/seeyon/sent-list">已发事项</a></div>
          <a href="#" onclick="fetch('/api/new-tpl',{method:'POST'})">请示报告文件传阅单</a>
          <h4>已发事项</h4>
          <table>
            <thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead>
            <tbody>
              <tr>
                <td><a href="/seeyon/collaboration.do?method=detail&affairId=222200" target="_blank">乙单实验耗材采购请示</a></td>
                <td>2026-12-28 09:00</td>
                <td>审批中</td>
              </tr>
            </tbody>
          </table>
        </body></html>`);
        return;
      }
      if (u.includes('affairId=222200')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>乙单待办</title></head><body>
          <h2>请示报告文件传阅单-乙单实验耗材采购请示</h2>
          <button onclick="fetch('/api/caseb-addsign',{method:'POST'})">加签</button>
          <button onclick="fetch('/api/caseb-submit',{method:'POST'})">提交</button>
          <button onclick="fetch('/api/caseb-submit',{method:'POST'})">同意</button>
        </body></html>`);
        return;
      }
      if (u === '/api/caseb-submit') {
        caseBSubmitClicks++;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (u === '/api/caseb-addsign') {
        caseBAddSignClicks++;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (u === '/api/new-tpl') {
        newTemplateClicks++;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    try {
      const caseA = createEmptyCase({
        isOwnDeptFunding: false,
        projectName: '甲单网络实训设备采购项目',
        shortName: '甲单网络设备',
        oaTitle: '信息工程学院关于甲单网络实训设备采购项目的请示报告',
        oaAffairId: '111100',
        oaSummaryId: 'SUM111100',
        oaSentConfirmed: true,
        oaApprovalState: 'finished',
        oaArchiveState: 'archived',
        stageStatus: { oa: 'done', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
      });
      env.db.upsertCase(caseA);

      // 打开 OA 主窗口并同时人为打开一个不相关的乙单待办弹窗（复现 O2 现场）
      const opened = await env.session.openSystem('oa');
      expect(opened.ok).toBe(true);
      const browserCtx = await env.session.ensureBrowser();
      const caseBPopup = await browserCtx.newPage();
      await caseBPopup.goto(
        `${env.baseUrl}/seeyon/collaboration.do?method=summary&openFrom=listPending&affairId=222200`,
        { waitUntil: 'domcontentloaded' }
      );

      // 1. 对已完成的甲单调用 reexportStagePdf：必须 100% 只读，零写请求，绝不碰乙单按钮，不窜改甲单 affairId！
      const reexp = await env.orch.reexportStagePdf(caseA.id, 'oa');
      expect(reexp.ok).toBe(false);
      expect(caseBSubmitClicks).toBe(0);
      expect(caseBAddSignClicks).toBe(0);
      expect(newTemplateClicks).toBe(0);
      const afterReexp = env.db.getCase(caseA.id)!;
      expect(afterReexp.oaAffairId).toBe('111100');
      expect(afterReexp.oaSummaryId).toBe('SUM111100');

      // 2. 只读核验 verifyCaseStageReadOnly 与未带 confirmRecreateAfterVerify 的 targetStage 调用同样零写操作
      const ro = await env.orch.verifyCaseStageReadOnly(caseA.id, 'oa');
      expect(ro.ok).toBe(true);
      expect(ro.found).toBe(false);
      expect(caseBSubmitClicks).toBe(0);
      expect(caseBAddSignClicks).toBe(0);
      expect(newTemplateClicks).toBe(0);

      env.db.patchCase(caseA.id, { stageStatus: { ...afterReexp.stageStatus, oa: 'awaiting_approval' } });
      const guarded = await env.orch.advanceCase(caseA.id, { targetStage: 'oa' });
      expect(guarded.result.outcome).toBe('error');
      expect(guarded.result.message).toContain('确认未发后补发');
      expect(newTemplateClicks).toBe(0);
      expect(caseBSubmitClicks).toBe(0);
    } finally {
      await env.cleanup();
    }
  }, 45000);

  it('P0-02 [D1]：已打开乙单 printForm.jsp 时归档甲单必须拒绝乙单并零写入甲单归档；同名不可区分列表行返回待核实', async () => {
    let mode: 'caseB_only' | 'two_indistinguishable' = 'caseB_only';

    const env = await createMockEnv((req, res) => {
      if (serveBasicSsoAndPortal(req, res)) return;
      const u = req.url || '/';
      if (u.startsWith('/seeyon/main.do')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const rows =
          mode === 'caseB_only'
            ? `<tr>
                 <td><a href="/seeyon/collaboration.do?method=detail&summaryId=SUM_A&affairId=111100" target="_blank">甲单智慧教室设备采购请示</a></td>
                 <td>2026-12-28</td><td>已结束</td>
               </tr>`
            : `<tr>
                 <td><a href="/seeyon/collaboration.do?method=detail&summaryId=SUM_X1&affairId=3001" target="_blank">同名前缀采购请示报告</a></td>
                 <td>2026-12-28</td><td>审批中</td>
               </tr>
               <tr>
                 <td><a href="/seeyon/collaboration.do?method=detail&summaryId=SUM_X2&affairId=3002" target="_blank">同名前缀采购请示报告</a></td>
                 <td>2026-12-28</td><td>已结束</td>
               </tr>`;
        res.end(`<!doctype html><html><head><title>致远OA</title></head><body>
          <h4>已发事项</h4>
          <table><thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead><tbody>${rows}</tbody></table>
        </body></html>`);
        return;
      }
      if (u.includes('method=detail&summaryId=SUM_A')) {
        // 模拟详情页点打印不弹新窗（测是否会错误复用已开的乙单 printForm.jsp）
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h2>校内请示报告文件传阅单</h2>
          <p>甲单智慧教室设备采购请示</p>
          <button type="button" id="noop_print">打印</button>
        </body></html>`);
        return;
      }
      if (u.includes('printForm.jsp')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>printForm.jsp</title></head><body>
          <h2>校内请示报告文件传阅单（已结束）</h2>
          <p>标题：乙单完全无关的实验室空调维修请示</p>
          <p>处理人意见区：陈洁 同意</p>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    try {
      const caseA = createEmptyCase({
        isOwnDeptFunding: false,
        projectName: '甲单智慧教室设备采购',
        shortName: '甲单智慧教室',
        oaTitle: '甲单智慧教室设备采购请示',
        oaSummaryId: 'SUM_A',
        oaAffairId: '111100',
        oaSentConfirmed: true,
        stageStatus: { oa: 'awaiting_approval', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
      });
      env.db.upsertCase(caseA);

      await env.session.openSystem('oa');
      const browserCtx = await env.session.ensureBrowser();
      const caseBPrint = await browserCtx.newPage();
      await caseBPrint.goto(`${env.baseUrl}/seeyon/common/print/printForm.jsp?summaryId=SUM_B&affairId=222200`, {
        waitUntil: 'domcontentloaded',
      });

      // D1：尝试重抓甲单 PDF → 绝不能复用乙单 printForm.jsp，甲单目录中 0 份乙单文件！
      const reexp = await env.orch.reexportStagePdf(caseA.id, 'oa');
      expect(reexp.ok).toBe(false);
      expect(env.db.listAttachments(caseA.id).filter((a) => a.kind === 'oa_approval_pdf').length).toBe(0);

      // 两条同名不同 summaryId 且无已知 ID 时，只读核验必须返回 ambiguous/unknown，绝不瞎选首行！
      mode = 'two_indistinguishable';
      const caseAmbig = createEmptyCase({
        isOwnDeptFunding: false,
        projectName: '同名前缀采购请示报告',
        shortName: '同名前缀采购',
        oaTitle: '同名前缀采购请示报告',
        oaSentConfirmed: true,
        stageStatus: { oa: 'awaiting_approval', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
      });
      env.db.upsertCase(caseAmbig);

      const oaMain = await env.session.findBestWindow({ urlPatterns: ['seeyon/main.do'] });
      await oaMain?.reload({ waitUntil: 'domcontentloaded' });
      const ro = await env.orch.verifyCaseStageReadOnly(caseAmbig.id, 'oa');
      expect(ro.found).toBe(false);
      expect(ro.state).toBe('unknown');
      expect(ro.message).toContain('多条无法区分');
    } finally {
      await env.cleanup();
    }
  }, 45000);

  it('P0-03 & P1-09：乐观锁拒绝旧快照覆盖、并发互斥锁、单项巡检异常不阻塞其余事项、同月同简称目录隔离与原子写入保旧件 SHA-256', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fvti-p003-p109-'));
    const db = new LocalDb(tmpDir, path.join(tmpDir, '归档'));
    const archive = new ArchiveManager(db, { templatesDir: path.resolve('packages/core/templates') });

    try {
      // 1. 乐观锁 version：旧快照 upsertCase 必须抛出 STALE_CASE_VERSION，新版本不被覆盖
      const c1 = db.upsertCase(
        createEmptyCase({ projectName: '同月同简称项目甲', shortName: '实训设备采购' })
      );
      const staleSnapshot = structuredClone(c1); // version = 1
      const v2 = db.patchCase(c1.id, { oaCurrentApprover: '分管校领导张兰英' });
      expect(v2.version).toBe(2);
      expect(() => db.upsertCase({ ...staleSnapshot, oaCurrentApprover: '旧会签岗' })).toThrow(/STALE_CASE_VERSION/);
      expect(db.getCase(c1.id)?.oaCurrentApprover).toBe('分管校领导张兰英');
      expect(db.getCase(c1.id)?.version).toBe(2);

      // 2. 同月同简称两事项目录隔离（绝不互相覆盖！）
      const c2 = db.upsertCase(
        createEmptyCase({ projectName: '同月同简称项目乙', shortName: '实训设备采购' })
      );
      const dir1 = archive.ensureCaseArchiveDir(c1);
      const dir2 = archive.ensureCaseArchiveDir(c2);
      expect(dir1).not.toBe(dir2);

      // 3. 原子归档写入：先写入有效旧件记录 SHA-256，再触发失败写入（0 字节 / 敏感内容）→ 旧件内容与 SHA-256 丝毫未变且无残留 .tmp 文件
      db.updateSettings({ headlessMode: true });
      const session = new SessionManager(db, new SecretStore(tmpDir));
      const validPdfHeader = await (async () => {
        try {
          const page = await (await session.ensureBrowser()).newPage();
          await page.setContent('<h1>审批完成</h1>');
          return await page.pdf();
        } finally { await session.close(); }
      })();
      const savedV1 = await archive.saveBufferToArchive(c1, 'oa_approval_pdf', validPdfHeader, {
        replaceExistingOfKind: true,
        note: '旧版有效归档',
      });
      const oldSha = sha256OfFile(savedV1.localPath);
      expect(savedV1.archiveVersion).toBe(1);
      expect(savedV1.sha256).toBe(oldSha);

      await expect(
        archive.saveBufferToArchive(c1, 'oa_approval_pdf', Buffer.alloc(0), { replaceExistingOfKind: true })
      ).rejects.toThrow(/0 字节/);
      await expect(
        archive.saveBufferToArchive(
          c1,
          'oa_approval_pdf',
          Buffer.from('DASHSCOPE_API_KEY=sk-1234567890abcdef1234567890', 'utf8'),
          { originalName: 'apikey.csv', replaceExistingOfKind: true }
        )
      ).rejects.toThrow(/安全拦截/);

      expect(sha256OfFile(savedV1.localPath)).toBe(oldSha);
      const leftoverTmp = fs.readdirSync(dir1).filter((f) => f.includes('.tmp_'));
      expect(leftoverTmp).toEqual([]);

      // 4. 并发互斥锁与单项巡检异常不阻塞其余事项
      let callCount = 0;
      const fakeSession = {
        openSystem: async () => {
          callCount++;
          if (callCount === 1) throw new Error('模拟第一个事项网络瞬断');
          return { ok: false, message: '第二个事项正常走到巡检分支' };
        },
        findBestWindow: async () => null,
        isPageSessionExpired: async () => false,
      } as unknown as SessionManager;
      const fakeQwen = new QwenClient(() => ({ llm: db.getSettings().llm, apiKey: '' }));
      const fakeAgent = new PageAgent(db, fakeQwen);
      const orch = new WorkflowOrchestrator(db, archive, fakeQwen, fakeSession, fakeAgent);

      db.patchCase(c1.id, { stageStatus: { ...c1.stageStatus, oa: 'awaiting_approval' } });
      db.patchCase(c2.id, { stageStatus: { ...c2.stageStatus, oa: 'awaiting_approval' } });
      const pollRes = await orch.pollAllWaitingApprovals();
      expect(pollRes.checked).toBe(2);
      expect(pollRes.summaries?.length).toBe(2);
      expect(pollRes.summaries?.[0]).toContain('巡检异常');
      expect(pollRes.summaries?.[1]).toContain('第二个事项正常走到巡检分支');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P0-04 [O1 + O3 + O4]：O1 回流无已发行清除旧会签人；O3 跨 frame + 延后 1.4s 首轮即读新人；O4 已结束但灰屏遮罩分置状态、禁推进下游且遮罩解除后重抓成功', async () => {
    let scenario: 'O1' | 'O3' | 'O4_stuck' | 'O4_ok' = 'O1';
    let o1TodoSubmitted = false;

    const env = await createMockEnv((req, res) => {
      if (serveBasicSsoAndPortal(req, res)) return;
      const u = req.url || '/';

      if (u.startsWith('/seeyon/main.do')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (scenario === 'O1') {
          res.end(`<!doctype html><html><head><title>致远OA</title></head><body>
            <div><span>个人空间</span> <a href="#" onclick="document.getElementById('sent_box').style.display='block'">已发事项</a></div>
            <div id="home_box">
              <h3>我的工作</h3>
              <div>待办工作</div>
              ${
                !o1TodoSubmitted
                  ? `<div class="oa-item"><a href="/seeyon/collaboration.do?method=summary&openFrom=listPending&affairId=7001" target="_blank">O1回流清除旧人测试项目请示</a></div>`
                  : '<p>暂无待办</p>'
              }
            </div>
            <div id="sent_box" style="display:none">
              <h4>已发事项</h4>
              <table><thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead><tbody></tbody></table>
            </div>
          </body></html>`);
          return;
        }
        if (scenario === 'O3') {
          // 跨父子 frame：外层有「已发事项」菜单，子 iframe 表头先出、目标数据行延后 1.4 秒渲染！
          res.end(`<!doctype html><html><head><title>致远OA</title></head><body>
            <nav><span>协同工作</span> <a href="#" onclick="document.getElementById('sf').src='/seeyon/o3-sent'">已发事项</a></nav>
            <iframe id="sf" src="/seeyon/o3-sent" style="width:100%;height:300px"></iframe>
          </body></html>`);
          return;
        }
        // O4
        res.end(`<!doctype html><html><head><title>致远OA</title></head><body>
          <h4>已发事项</h4>
          <table>
            <thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead>
            <tbody>
              <tr>
                <td><a href="/seeyon/collaboration.do?method=detail&affairId=7004" target="_blank">O4审批结束归档失败测试请示</a></td>
                <td>2026-12-28</td>
                <td>已结束</td>
              </tr>
            </tbody>
          </table>
        </body></html>`);
        return;
      }

      if (u === '/seeyon/o3-sent') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <table>
            <thead><tr><th>标题</th><th>发起时间</th><th>当前待办人</th></tr></thead>
            <tbody id="tb"></tbody>
          </table>
          <script>
            setTimeout(() => {
              document.getElementById('tb').innerHTML =
                '<tr><td>O3延迟加载目标行测试请示</td><td>2026-12-28 11:00</td><td>分管校领导张兰英</td></tr>';
            }, 1400);
          </script>
        </body></html>`);
        return;
      }

      if (u.includes('affairId=7001')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h2>O1回流清除旧人测试项目请示</h2>
          <button onclick="document.getElementById('dlg').style.display='block'">提交</button>
          <div id="dlg" class="seeyon-dialog" style="display:none;position:fixed;inset:40px;background:#fff;z-index:100">
            <h4>选择节点执行人</h4>
            <label><input type="checkbox" value="empty" /> 空节点</label>
            <button onclick="fetch('/api/o1-done',{method:'POST'}).then(()=>window.close())">确定</button>
          </div>
        </body></html>`);
        return;
      }
      if (u === '/api/o1-done') {
        o1TodoSubmitted = true;
        res.writeHead(200);
        res.end('ok');
        return;
      }

      if (u.includes('method=detail') && u.includes('affairId=7004')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h2>校内请示报告文件传阅单</h2>
          <p>O4审批结束归档失败测试请示</p>
          <button onclick="window.open('/seeyon/printForm.jsp?affairId=7004','_blank')">打印</button>
        </body></html>`);
        return;
      }

      if (u.includes('printForm.jsp?affairId=7004')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const stuck = scenario === 'O4_stuck';
        res.end(`<!doctype html><html><head><title>printForm.jsp</title>
          <style>.grey-mask{position:fixed;inset:0;background:rgba(128,128,128,0.95);z-index:999}</style>
        </head><body>
          ${
            stuck
              ? '<div class="seeyon-loading grey-mask"></div>'
              : oaPrintToolbar + '<h2>校内请示报告文件传阅单</h2><p>标题：O4审批结束归档失败测试请示</p><p>原协同意见：提交</p><p>处理意见：同意</p>'
          }
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end('404');
    });

    try {
      // --- O1 ---
      scenario = 'O1';
      const caseO1 = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: false,
          projectName: 'O1回流清除旧人测试项目',
          shortName: 'O1回流测试',
          oaTitle: 'O1回流清除旧人测试项目请示',
          oaCurrentApprover: '旧会签岗',
          oaSentConfirmed: true,
          stageVerification: { oa: { verified: true, summary: '旧会签岗核验', verifiedAt: '2026-12-28T00:00:00Z' } },
          stageStatus: { oa: 'awaiting_approval', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
        })
      );
      await env.orch.pollAllWaitingApprovals();
      const afterO1 = env.db.getCase(caseO1.id)!;
      expect(afterO1.oaCurrentApprover).toBe(''); // 旧会签岗被彻底清除！
      expect(afterO1.oaApprovalState).toBe('pending_sync');
      expect(afterO1.stageVerification?.oa?.verified).toBe(false); // 过期已核验作废且保留历史
      expect((afterO1.stageVerification?.oa?.history || []).length).toBeGreaterThanOrEqual(1);
      // 置为 done 避免干扰下一段 O3/O4 巡检
      env.db.patchCase(caseO1.id, { stageStatus: { ...afterO1.stageStatus, oa: 'done' } });

      // --- O3 ---
      scenario = 'O3';
      const oaWin = await env.session.findBestWindow({ urlPatterns: ['seeyon/main.do'] });
      await oaWin?.goto(`${env.baseUrl}/seeyon/main.do?method=main`, { waitUntil: 'domcontentloaded' });
      const caseO3 = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: false,
          projectName: 'O3延迟加载目标行测试',
          shortName: 'O3延迟行测试',
          oaTitle: 'O3延迟加载目标行测试请示',
          oaCurrentApprover: '旧会签岗',
          oaSentConfirmed: true,
          stageStatus: { oa: 'awaiting_approval', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
        })
      );
      // 第一轮巡检无需人工点列表，自动等待 1.4s 延迟行并读出新待办人！
      await env.orch.pollAllWaitingApprovals();
      const afterO3 = env.db.getCase(caseO3.id)!;
      expect(afterO3.oaCurrentApprover).toBe('分管校领导张兰英');
      expect(afterO3.oaApprovalState).toBe('in_progress');
      env.db.patchCase(caseO3.id, { stageStatus: { ...afterO3.stageStatus, oa: 'done' } });

      // --- O4 ---
      scenario = 'O4_stuck';
      await oaWin?.goto(`${env.baseUrl}/seeyon/main.do?method=main`, { waitUntil: 'domcontentloaded' });
      const caseO4 = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: false,
          projectName: 'O4审批结束归档失败测试',
          shortName: 'O4归档失败测试',
          oaTitle: 'O4审批结束归档失败测试请示',
          oaAffairId: '7004',
          oaSentConfirmed: true,
          stageStatus: { oa: 'awaiting_approval', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
        })
      );
      const pollO4 = await env.orch.pollAllWaitingApprovals();
      expect(pollO4.advanced).not.toContain(caseO4.id);
      const afterO4Stuck = env.db.getCase(caseO4.id)!;
      expect(afterO4Stuck.oaApprovalState).toBe('finished');
      expect(afterO4Stuck.oaArchiveState).toBe('failed');
      expect(afterO4Stuck.stageStatus.oa).toBe('error'); // 既不标 done 也不留在 awaiting_approval！
      expect(env.db.listAttachments(caseO4.id).filter((a) => a.kind === 'oa_approval_pdf').length).toBe(0);

      // 材料未齐禁止推进下游采购环节！
      const blockedDownstream = await env.orch.advanceCase(caseO4.id, { targetStage: 'procurement' });
      expect(blockedDownstream.result.outcome).toBe('error');
      expect(blockedDownstream.result.message).toContain('归档 PDF 失败');

      // 遮罩解除后，点击「重抓 PDF」只读归档成功并推进 OA 为 done
      scenario = 'O4_ok';
      // 关掉先前卡在遮罩的旧打印窗
      const ctxBrowser = await env.session.ensureBrowser();
      for (const p of ctxBrowser.pages()) {
        if (!p.isClosed() && p.url().includes('printForm.jsp')) await p.close().catch(() => {});
      }
      const reexpO4 = await env.orch.reexportStagePdf(caseO4.id, 'oa');
      expect(reexpO4.ok).toBe(true);
      const afterO4Fixed = env.db.getCase(caseO4.id)!;
      expect(afterO4Fixed.stageStatus.oa).toBe('done');
      expect(afterO4Fixed.oaArchiveState).toBe('archived');
      expect(env.db.listAttachments(caseO4.id).some((a) => a.kind === 'oa_approval_pdf')).toBe(true);
    } finally {
      await env.cleanup();
    }
  }, 90000);

  it('P0-05 [D2 / D3 + 缺项 / 按钮无效 / 多页超 5 页 + Unicode NFKC 康熙部首「项⽬」]：9 项打印工具栏精确只勾 3 项并清除多余项，质检覆盖全页', async () => {
    const env = await createMockEnv((req, res) => {
      if (serveBasicSsoAndPortal(req, res)) return;
      const u = req.url || '/';

      const makeToolbar9 = (opts: {
        sharedParent: boolean;
        allCheckedInitially?: boolean;
        omitOption?: string;
        disablePrintBtn?: boolean;
      }) => {
        const items = [
          '标题',
          '发起人',
          '发起时间',
          '正文',
          '附言',
          '原协同意见',
          '处理人意见区',
          '转发意见',
          '流程日志',
        ].filter((x) => x !== opts.omitOption);

        const bodyHtml = opts.sharedParent
          ? `<div id="printToolbar" class="print-toolbar" style="padding:8px;">
               <button id="btn_p2" ${opts.disablePrintBtn ? 'disabled' : ''} onclick="window.print()">打印</button>
               <div>${items
                 .map(
                   (lbl, i) =>
                     `<input type="checkbox" id="cb_${i}" ${opts.allCheckedInitially ? 'checked' : ''} /><span>${lbl}</span> `
                 )
                 .join('')}</div>
             </div>`
          : `<div id="printToolbar" class="print-toolbar" style="padding:8px;">
               <button id="btn_p2" ${opts.disablePrintBtn ? 'disabled' : ''} onclick="window.print()">打印</button>
               ${items
                 .map(
                   (lbl, i) =>
                     `<label><input type="checkbox" id="cb_${i}" ${opts.allCheckedInitially ? 'checked' : ''} /> ${lbl}</label> `
                 )
                 .join('')}
             </div>`;

        return `<!doctype html><html><head><title>printForm.jsp</title></head><body>
          ${bodyHtml}
          <h2>校内请示报告文件传阅单</h2>
          <p>标题：智慧实训室项\u2F6C采购请示</p>
          <p>正文：购置实训网络交换机设备一批</p>
          <div>原协同意见：发起人提交</div>
          <div>处理人意见区：陈洁 同意</div>
        </body></html>`;
      };

      if (u === '/seeyon/common/print/printForm.jsp?case=d2') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(makeToolbar9({ sharedParent: false, allCheckedInitially: true }));
        return;
      }
      if (u === '/seeyon/common/print/printForm.jsp?case=d3') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(makeToolbar9({ sharedParent: true, allCheckedInitially: true }));
        return;
      }
      if (u === '/seeyon/common/print/printForm.jsp?case=missing') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(makeToolbar9({ sharedParent: false, omitOption: '原协同意见' }));
        return;
      }
      if (u === '/seeyon/common/print/printForm.jsp?case=disabled_btn') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(makeToolbar9({ sharedParent: false, disablePrintBtn: true }));
        return;
      }
      if (u === '/seeyon/common/print/printForm.jsp?case=multipage') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const pages = Array.from({ length: 6 }, (_, i) =>
          i < 5
            ? `<div style="page-break-after:always; min-height:900px;"><h3>第 ${i + 1} 页正文</h3><p>智慧实训室项\u2F6C采购请示第 ${i + 1} 页明细内容</p></div>`
            : `<div style="min-height:900px;"><h3>第 6 页审批意见区</h3><p>处理人意见区：分管校领导张兰英 同意项\u2F6C立项。</p></div>`
        ).join('');
        res.end(`<!doctype html><html><body>${pages}</body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    try {
      const ctxBrowser = await env.session.ensureBrowser();

      // D2：独立 label 且初始 9 项全选 → 必须精确反选多余 6 项，仅保留「正文 / 原协同意见 / 处理人意见区」并触发第二次打印！
      const pD2 = await ctxBrowser.newPage();
      await pD2.goto(`${env.baseUrl}/seeyon/common/print/printForm.jsp?case=d2`, { waitUntil: 'domcontentloaded' });
      const resD2 = await env.agent.handleSeeyonPrintSettingsDialog(pD2);
      expect(resD2.found).toBe(true);
      expect(resD2.mode).toBe('toolbar_9');
      expect(resD2.verifiedExactSet).toBe(true);
      expect(resD2.confirmed).toBe(true);
      expect(resD2.checkedLabels.sort()).toEqual(['原协同意见', '处理人意见区', '正文'].sort());
      await pD2.close();

      // D3：9 项共用长父 <div> 容器且初始全选 → 依然精确只保留目标 3 项，绝不零勾选硬打印！
      const pD3 = await ctxBrowser.newPage();
      await pD3.goto(`${env.baseUrl}/seeyon/common/print/printForm.jsp?case=d3`, { waitUntil: 'domcontentloaded' });
      const resD3 = await env.agent.handleSeeyonPrintSettingsDialog(pD3);
      expect(resD3.found).toBe(true);
      expect(resD3.mode).toBe('toolbar_9');
      expect(resD3.verifiedExactSet).toBe(true);
      expect(resD3.confirmed).toBe(true);
      expect(resD3.checkedLabels.sort()).toEqual(['原协同意见', '处理人意见区', '正文'].sort());
      await pD3.close();

      // 缺少 1 项必须停下，不触发打印！
      const pMiss = await ctxBrowser.newPage();
      await pMiss.goto(`${env.baseUrl}/seeyon/common/print/printForm.jsp?case=missing`, { waitUntil: 'domcontentloaded' });
      const resMiss = await env.agent.handleSeeyonPrintSettingsDialog(pMiss);
      expect(resMiss.found).toBe(true);
      expect(resMiss.confirmed).toBe(false);
      expect(resMiss.verifiedExactSet).toBe(false);
      await pMiss.close();

      // 第二次「打印」按钮禁用时必须停下！
      const pDis = await ctxBrowser.newPage();
      await pDis.goto(`${env.baseUrl}/seeyon/common/print/printForm.jsp?case=disabled_btn`, { waitUntil: 'domcontentloaded' });
      const resDis = await env.agent.handleSeeyonPrintSettingsDialog(pDis);
      expect(resDis.found).toBe(true);
      expect(resDis.confirmed).toBe(false);
      await pDis.close();

      // 超过 5 页（6 页长文）+ 康熙部首「项\u2F6C」→ 全页提取 + NFKC 规范化必须命中第 6 页意见区与标准字「项目」！
      const pMulti = await ctxBrowser.newPage();
      await pMulti.goto(`${env.baseUrl}/seeyon/common/print/printForm.jsp?case=multipage`, { waitUntil: 'domcontentloaded' });
      const multiPdf = await env.session.printPageToPdf(pMulti);
      const parsed = await extractPdfText(multiPdf);
      expect(parsed.ok).toBe(true);
      expect(parsed.pageCount).toBeGreaterThanOrEqual(6);
      const validated = await validateExportedPdf(multiPdf, {
        requiredKeywords: ['智慧实训室项目采购请示', '张兰英', '同意项目立项'],
        minTextLength: 20,
      });
      expect(validated.ok).toBe(true);
      await pMulti.close();
    } finally {
      await env.cleanup();
    }
  }, 60000);

  it('P0-06 [P1 + P2]：P1 多条件筛选框+旧「准备中」行零写入且不进等审批；P2 乙单「审批通过」排在甲单「已驳回」之前绝不偷乙单号或存列表页', async () => {
    let procScene: 'P1' | 'P2' = 'P1';
    let noopSubmitClicks = 0;

    const env = await createMockEnv((req, res) => {
      if (serveBasicSsoAndPortal(req, res)) return;
      const u = req.url || '/';
      if (u === '/procurement') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (procScene === 'P1') {
          res.end(`<!doctype html><html><head><title>采购管理系统</title></head><body>
            <h1>我的采购项目</h1>
            <div class="search-bar">
              <div class="el-form-item"><label for="q_name">项目名称</label><input id="q_name" /></div>
              <div class="el-form-item"><label for="q_way">采购方式</label><input id="q_way" /></div>
              <div class="el-form-item"><label>采购明细导入</label><input id="q_imp" type="file" /></div>
              <button type="button" onclick="window._c=(window._c||0)+1">提交</button>
              <button type="button" onclick="window._noop=true">发起采购申请</button>
            </div>
            <table>
              <thead><tr><th>项目编号</th><th>项目名称</th><th>状态</th></tr></thead>
              <tbody>
                <tr><td>202608010099</td><td>实训室网络改造历史项目</td><td>准备中</td></tr>
              </tbody>
            </table>
          </body></html>`);
          return;
        }
        // P2：乙单（通过）排在甲单（已驳回）之前，同前缀！
        res.end(`<!doctype html><html><head><title>采购管理系统</title></head><body>
          <h1>我的采购项目</h1>
          <button type="button">发起采购申请</button>
          <table>
            <thead><tr><th>项目编号</th><th>项目名称</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              <tr>
                <td>202609000002</td>
                <td>实训室网络改造项目乙单</td>
                <td>审批通过</td>
                <td><a href="/proc-print-b" target="_blank">打印申请表</a></td>
              </tr>
              <tr>
                <td>202609000001</td>
                <td>实训室网络改造项目甲单</td>
                <td>已驳回</td>
                <td><span>已退回修改</span></td>
              </tr>
            </tbody>
          </table>
        </body></html>`);
        return;
      }
      if (u === '/api/noop') {
        noopSubmitClicks++;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      res.writeHead(404);
      res.end('404');
    });

    try {
      // --- P1 ---
      procScene = 'P1';
      const caseP1 = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: true,
          projectName: '实训室网络改造一期设备采购',
          shortName: '实训室网络改造',
          fundingSource: '实训中心经费',
          applyReason: '教学需要',
          supplierName: '福州科技公司',
          items: [{ id: 'i1', name: '交换机', itemKind: 'goods', goodsSubType: 'equipment', unitPrice: 800, quantity: 2, brand: '华为', spec: 'S1', techParams: '千兆', unit: '台', acceptanceResult: '合格' }],
          stageStatus: { oa: 'skipped', procurement: 'pending', asset: 'pending', acceptance: 'pending', finance: 'pending' },
        })
      );

      const resP1 = await env.orch.advanceCase(caseP1.id);
      expect(resP1.result.outcome).toBe('error');
      const afterP1 = env.db.getCase(caseP1.id)!;
      expect(afterP1.stageStatus.procurement).not.toBe('awaiting_approval');
      expect(afterP1.stageStatus.procurement).toBe('error');
      expect(noopSubmitClicks).toBe(0);

      // 确认多条件筛选框零写入！
      const procPage = await env.session.findBestWindow({ urlPatterns: ['/procurement'] });
      expect(await procPage!.locator('#q_name').inputValue()).toBe('');
      expect(await procPage!.locator('#q_way').inputValue()).toBe('');

      // --- P2 ---
      procScene = 'P2';
      await procPage!.goto(`${env.baseUrl}/procurement`, { waitUntil: 'domcontentloaded' });
      const caseP2 = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: true,
          projectName: '实训室网络改造项目甲单',
          shortName: '实训室网络改造',
          procurementTrackingNo: '202609000001',
          stageStatus: { oa: 'skipped', procurement: 'awaiting_approval', asset: 'pending', acceptance: 'pending', finance: 'pending' },
        })
      );
      const pollP2 = await env.orch.pollAllWaitingApprovals();
      expect(pollP2.advanced).not.toContain(caseP2.id);
      const afterP2 = env.db.getCase(caseP2.id)!;
      expect(afterP2.procurementStatus).toBe('rejected');
      expect(afterP2.stageStatus.procurement).toBe('error');
      expect(afterP2.procurementTrackingNo).toBe('202609000001'); // 绝不偷乙单号 202609000002！
      expect(env.db.listAttachments(caseP2.id).filter((a) => a.kind === 'procurement_application_pdf').length).toBe(0);
    } finally {
      await env.cleanup();
    }
  }, 60000);

  it('P0-07 [A1 + 多条同类资产断点不重提 + C1 + F1]：严防资产 L3 跳过提交、多条资产覆盖与重复提交、验收静态按钮假完成、财务空按钮假提交', async () => {
    const assetSubmits: string[] = [];
    let failSecondAssetOnce = true;
    let financeClickCount = 0;

    const env = await createMockEnv((req, res) => {
      if (serveBasicSsoAndPortal(req, res)) return;
      const u = req.url || '/';

      if (u === '/asset') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>普诺迪资产系统</title></head><body>
          <h1>低值耐用品登记</h1>
          <table>
            <tr><td>*台件</td><td><input id="a_qty" /></td></tr>
            <tr><td>*资产名称</td><td><input id="a_name" /></td></tr>
            <tr><td>*单价(元)</td><td><input id="a_price" /></td></tr>
            <tr><td>*金额(元)</td><td><input id="a_total" /></td></tr>
            <tr><td>*发票号</td><td><input id="a_inv" /></td></tr>
          </table>
          <div id="static_lbl">入库单号：</div>
          <div id="a_no"></div>
          <div id="a_err" class="el-message--error" style="display:none"></div>
          <button type="button" onclick="
            const nm = document.getElementById('a_name').value;
            fetch('/api/asset-sub', { method:'POST', body: JSON.stringify({ name: nm }) })
              .then(r => r.json())
              .then(d => {
                if (!d.ok) {
                  document.getElementById('a_err').style.display='block';
                  document.getElementById('a_err').textContent = d.msg;
                } else {
                  document.getElementById('a_err').style.display='none';
                  document.getElementById('a_no').textContent = '本次入库成功，入库单号：' + d.entryNo + '，物资：' + nm
                    + ' 数量：' + document.getElementById('a_qty').value + ' 金额：' + document.getElementById('a_total').value;
                }
              });
          ">提交入库</button>
        </body></html>`);
        return;
      }

      if (u === '/api/asset-sub') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const { name } = JSON.parse(body || '{}');
          assetSubmits.push(name);
          if (name.includes('墨盒') && failSecondAssetOnce) {
            failSecondAssetOnce = false;
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, msg: '模拟第二条资产临时校验失败' }));
            return;
          }
          const no = name.includes('硒鼓') ? 'DD2026122901' : 'DD2026122902';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, entryNo: no }));
        });
        return;
      }

      // C1：验收页提交前即自带静态「打印办结通知书」按钮，且「提交验收」与「打印办结通知书」均无效果！
      if (u === '/procurement') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>采购验收入库</title></head><body>
          <h2>采购验收入库</h2>
          <table>
            <tr><td>*验收时间</td><td><input id="acc_d" /></td></tr>
            <tr><td>*验收报告</td><td><input id="acc_f" type="file" /></td></tr>
          </table>
          <button type="button" onclick="window._accNoop=(window._accNoop||0)+1">提交验收</button>
          <button type="button" onclick="window._noticeNoop=(window._noticeNoop||0)+1">打印办结通知书</button>
        </body></html>`);
        return;
      }

      // F1：财务正式提交按钮仅增加点击计数，既不发 HTTP POST 也不改变 DOM/URL！
      if (u === '/finance') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>神州浩天网报</title></head><body>
          <h1>日常报销 YB202612290001</h1>
          <table>
            <tr><td>委托业务费</td><td><input id="f1" /></td><td><input id="f2" /></td><td><input id="f3" /></td></tr>
          </table>
          <div><label for="inv_no">发票号码</label><input id="inv_no" /></div>
          <div><label for="inv_d">开票日期</label><input id="inv_d" /></div>
          <p>26352000000998877665 查验通过 已绑定</p>
          <button type="button" onclick="window._finClicks=(window._finClicks||0)+1">正式提交</button>
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end('404');
    });

    try {
      // --- A1：L3 资产未确认时必须停在 awaiting_submit_confirm，0 提交、0 归档！ ---
      env.db.updateSettings({
        stageSubmitPolicy: {
          oa: 'L3_confirm',
          procurement: 'L2_conditional',
          asset: 'L3_confirm',
          acceptance: 'L1_silent',
          finance: 'L3_confirm',
        },
      });
      const caseAsset = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: true,
          projectName: '低值耐用品双件测试',
          shortName: '低值双件测试',
          items: [
            { id: 'it_1', name: '实训打印硒鼓', itemKind: 'goods', goodsSubType: 'general', unitPrice: 300, quantity: 2, brand: '惠普', spec: 'A', techParams: '', unit: '个', acceptanceResult: '合格' },
            { id: 'it_2', name: '彩色打印墨盒', itemKind: 'goods', goodsSubType: 'general', unitPrice: 260, quantity: 2, brand: '惠普', spec: 'B', techParams: '', unit: '个', acceptanceResult: '合格' },
          ],
          invoices: [{ id: 'inv_a1', invoiceNumber: '26352000000112233445', issueDate: '2026-12-28', totalAmount: 1120, sellerName: '测试公司' }],
          stageStatus: { oa: 'skipped', procurement: 'done', asset: 'pending', acceptance: 'pending', finance: 'pending' },
        })
      );

      const a1 = await env.orch.advanceCase(caseAsset.id);
      expect(a1.result.outcome).toBe('needs_submit_confirm');
      expect(env.db.getCase(caseAsset.id)?.stageStatus.asset).toBe('awaiting_submit_confirm');
      expect(assetSubmits.length).toBe(0);
      expect(env.db.listAttachments(caseAsset.id).filter((a) => a.kind === 'asset_low_value_pdf').length).toBe(0);

      // 确认提交后：第 1 条入库成功并即时落盘断点，第 2 条首次报错失败；随后重试只提交第 2 条（第 1 条绝不重复提交！）且归档 2 份独立 PDF！
      const run1 = await env.orch.advanceCase(caseAsset.id, { forceSubmitCurrentStage: true });
      expect(run1.result.outcome).toBe('error');
      expect(assetSubmits).toEqual(['实训打印硒鼓', '彩色打印墨盒']);
      expect(env.db.getCase(caseAsset.id)?.assetCompletedItems?.length).toBe(1);

      const run2 = await env.orch.advanceCase(caseAsset.id, { forceSubmitCurrentStage: true });
      expect(run2.result.outcome).toBe('completed');
      expect(assetSubmits.filter((n) => n === '实训打印硒鼓').length).toBe(1); // 第 1 条绝未重复提交！
      expect(env.db.getCase(caseAsset.id)?.assetEntryNos).toEqual(expect.arrayContaining(['DD2026122901', 'DD2026122902']));
      const assetPdfs = env.db.listAttachments(caseAsset.id).filter((a) => a.kind === 'asset_low_value_pdf');
      expect(assetPdfs.length).toBe(2); // 两件同类资产保留两份独立 PDF，无覆盖！
      expect(assetPdfs[0].fileName).not.toBe(assetPdfs[1].fileName);

      // --- C1：验收静态通知书按钮 + 无效提交按钮绝不标完成、绝不归档录入页 ---
      const caseC1 = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: true,
          projectName: 'C1验收空按钮测试',
          shortName: 'C1验收测试',
          items: [{ id: 'c1i', name: '配件', itemKind: 'goods', goodsSubType: 'general', unitPrice: 300, quantity: 1, brand: '*', spec: '/', techParams: '', unit: '个', acceptanceResult: '合格' }],
          stageStatus: { oa: 'skipped', procurement: 'done', asset: 'done', acceptance: 'pending', finance: 'pending' },
        })
      );
      const resC1 = await env.orch.advanceCase(caseC1.id);
      expect(resC1.result.outcome).toBe('error');
      expect(env.db.getCase(caseC1.id)?.stageStatus.acceptance).toBe('error');
      expect(env.db.listAttachments(caseC1.id).filter((a) => a.kind === 'completion_notice_pdf').length).toBe(0);

      // --- F1：财务 L3 确认后点击空计数器按钮（无 POST、无回执）绝不标完成！ ---
      const caseF1 = env.db.upsertCase(
        createEmptyCase({
          isOwnDeptFunding: true,
          projectName: 'F1财务空按钮测试',
          shortName: 'F1财务测试',
          items: [{ id: 'f1i', name: '服务', itemKind: 'service', goodsSubType: 'general', unitPrice: 500, quantity: 1, brand: '', spec: '', techParams: '', unit: '项', acceptanceResult: '合格' }],
          invoices: [{ id: 'inv_f1', invoiceNumber: '26352000000998877665', issueDate: '2026-12-28', totalAmount: 500, sellerName: '服务商' }],
          stageStatus: { oa: 'skipped', procurement: 'done', asset: 'skipped', acceptance: 'done', finance: 'pending' },
        })
      );
      const resF1 = await env.orch.advanceCase(caseF1.id, { forceSubmitCurrentStage: true });
      expect(resF1.result.outcome).toBe('error');
      expect(env.db.getCase(caseF1.id)?.stageStatus.finance).toBe('error');
      expect(env.db.getCase(caseF1.id)?.stageVerification?.finance?.verified).not.toBe(true);
      const finPage = await env.session.findBestWindow({ urlPatterns: ['/finance'] });
      financeClickCount = await finPage!.evaluate(() => (window as unknown as { _finClicks?: number })._finClicks || 0);
      expect(financeClickCount).toBeGreaterThanOrEqual(1);
    } finally {
      await env.cleanup();
    }
  }, 90000);

  it('P1-08 [V1 / V2 + 人工示范候选态 + 多轮中途子框架出现密码框零外发]：拒绝模型无验证 done、强制候选校验与全轮次敏感页阻断', async () => {
    let llmCalls = 0;
    let modelMode: 'v1_fake_done' | 'v2_click_then_done' | 'mid_turn_password_iframe' = 'v1_fake_done';

    const env = await createMockEnv(
      (req, res) => {
        const u = req.url || '/';
        if (u === '/mock-v1') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body>
            <h3>模拟审批页面</h3>
            <button id="dead_btn" onclick="window._dead=(window._dead||0)+1">伪提交按钮</button>
          </body></html>`);
          return;
        }
        if (u === '/mock-mid-pwd') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body>
            <h3>业务跳转页</h3>
            <button id="open_pwd_iframe" onclick="
              const f = document.createElement('iframe');
              f.src = '/pwd-frame';
              f.style.width='400px'; f.style.height='200px';
              document.body.appendChild(f);
            ">继续下一步</button>
          </body></html>`);
          return;
        }
        if (u === '/pwd-frame') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body>
            <label>请输入密码</label><input type="password" id="sub_pwd" />
          </body></html>`);
          return;
        }
        res.writeHead(404);
        res.end('404');
      },
      {
        apiKey: 'sk-test-audit-v1v2',
        visualRescueEnabled: true,
        qwenChat: async () => {
          llmCalls++;
          if (modelMode === 'v1_fake_done') {
            // V1：第 1 轮真实点击无效按钮 #1，第 2 轮模型声称 status:'done' 但无客观变化
            if (llmCalls === 1) {
              return JSON.stringify({
                status: 'act',
                observation: '看到伪提交按钮 #1',
                reasoning: '先点 1 号按钮',
                actions: [{ action: 'click', markId: 1, purpose: '点击伪提交按钮' }],
              });
            }
            return JSON.stringify({
              status: 'done',
              observation: '已点击按钮',
              reasoning: '我以为完成了',
              actions: [],
            });
          }
          if (modelMode === 'v2_click_then_done') {
            if (llmCalls === 1) {
              return JSON.stringify({
                status: 'act',
                observation: '看到伪按钮 #1',
                reasoning: '点击测试',
                actions: [{ action: 'click', markId: 1, purpose: '点伪按钮' }],
              });
            }
            return JSON.stringify({
              status: 'done',
              observation: '已点击',
              reasoning: '点击完成',
              actions: [],
            });
          }
          // mid_turn_password_iframe：第 1 轮真实点击 #1 后会在页面插入含 password 的 iframe，第 2 轮绝不能再调用 LLM！
          return JSON.stringify({
            status: 'act',
            observation: '看到继续下一步按钮 #1',
            reasoning: '点击继续下一步',
            actions: [{ action: 'click', markId: 1, purpose: '打开子框架' }],
          });
        },
      }
    );

    try {
      const ctxBrowser = await env.session.ensureBrowser();

      // --- V1：省略 verifySuccess，模型真实点击无效按钮后伪报 done（DOM 无新增验证变化）→ 拒绝，0 经验入库！ ---
      modelMode = 'v1_fake_done';
      llmCalls = 0;
      const pV1 = await ctxBrowser.newPage();
      await pV1.goto(`${env.baseUrl}/mock-v1`, { waitUntil: 'domcontentloaded' });
      const resV1 = await env.agent.rescueOrReplayUi({
        page: pV1,
        system: 'oa',
        intentKey: 'oa.v1_nonwrite_noop',
        intentLabel: 'V1 无验证器伪完成测试',
        goalDescription: '触发伪提交按钮',
        failureContext: '测试模型误判 done',
        maxTurns: 3,
      });
      expect(resV1.ok).toBe(false);
      expect(await pV1.evaluate(() => (window as unknown as { _dead?: number })._dead || 0)).toBeGreaterThanOrEqual(1);
      expect(env.db.listLearnedUiActions().length).toBe(0);

      // --- V2：显式 verifySuccess 返回 false → 拒绝，0 经验入库！ ---
      modelMode = 'v2_click_then_done';
      llmCalls = 0;
      const resV2 = await env.agent.rescueOrReplayUi({
        page: pV1,
        system: 'oa',
        intentKey: 'oa.submit_v2',
        intentLabel: 'V2 验证器失败拒绝测试',
        goalDescription: '提交测试',
        failureContext: '测试验证器拒绝',
        verifySuccess: async () => false,
        maxTurns: 2,
      });
      expect(resV2.ok).toBe(false);
      expect(env.db.listLearnedUiActions().length).toBe(0);

      // 写操作意图省略 verifySuccess 时必须直接拒绝（不调用 LLM）
      llmCalls = 0;
      const resWriteNoVerify = await env.agent.rescueOrReplayUi({
        page: pV1,
        system: 'procurement',
        intentKey: 'procurement.submit',
        intentLabel: '无验证器写提交',
        goalDescription: '提交',
        failureContext: '缺验证器',
      });
      expect(resWriteNoVerify.ok).toBe(false);
      expect(llmCalls).toBe(0);

      // --- Teach-by-Demo 候选态门禁：先存为 candidate；未通过验证器则停用，不误当成功 ---
      const demoPromise = env.agent.visualRescue.recordUserDemonstration({
        page: pV1,
        system: 'oa',
        intentKey: 'oa.teach_candidate_test',
        intentLabel: '人工示范候选态测试',
        timeoutMs: 8000,
      });
      await new Promise((r) => setTimeout(r, 300));
      await pV1.locator('#dead_btn').click();
      const demoRes = await demoPromise;
      expect(demoRes.ok).toBe(true);
      expect(demoRes.action?.verificationState).toBe('candidate');

      // 尝试回放候选示范但业务验证器返回 false → 必须失败且停用候选经验！
      env.db.updateSettings({ visualRescueEnabled: true });
      const replayBad = await env.agent.rescueOrReplayUi({
        page: pV1,
        system: 'oa',
        intentKey: 'oa.teach_candidate_test',
        intentLabel: '人工示范候选态测试',
        goalDescription: '验证候选态门禁',
        failureContext: '测试候选态失败自动停用',
        verifySuccess: async () => false,
        maxTurns: 1,
      });
      expect(replayBad.ok).toBe(false);
      const afterCandidate = env.db.listLearnedUiActions().find((a) => a.intentKey === 'oa.teach_candidate_test');
      expect(afterCandidate?.enabled).toBe(false);
      await pV1.close();

      // --- 多轮中途子框架出现 password 输入框：第 2 轮截屏前立即中止，绝不向 LLM 外发截图！ ---
      modelMode = 'mid_turn_password_iframe';
      llmCalls = 0;
      const pPwd = await ctxBrowser.newPage();
      await pPwd.goto(`${env.baseUrl}/mock-mid-pwd`, { waitUntil: 'domcontentloaded' });
      const resPwd = await env.agent.rescueOrReplayUi({
        page: pPwd,
        system: 'oa',
        intentKey: 'oa.mid_pwd_guard',
        intentLabel: '中途密码子框架拦截测试',
        goalDescription: '点击进入下一步',
        failureContext: '测试多轮截屏前敏感复查',
        verifySuccess: async () => false,
        maxTurns: 4,
      });
      expect(resPwd.ok).toBe(false);
      expect(resPwd.reason).toContain('登录/密码输入区');
      expect(llmCalls).toBe(1); // 第 1 轮点出密码子框架后，第 2 轮在截屏和调模型前即被拦断！
      await pPwd.close();
    } finally {
      await env.cleanup();
    }
  }, 60000);
});
