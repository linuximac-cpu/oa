import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { extractPdfText, normalizePdfMatchText } from '../packages/core';
import { reexportOaPdfReadOnly } from '../electron/engine/playbooks';
import { createReproEnv } from './reproEnv';

const title = '关于采购嵌入式开发教学仪器的请示';
const body = '为支撑嵌入式实践教学采购开发板和逻辑分析仪';
const affair = '-948738816520271593';
const detailPath = '/seeyon/collaboration/collaboration.do?method=summary&openFrom=listSent&affairId=' +
  affair + '&dumpData=&showTab=true';
const printPath = '/seeyon/common/print/printForm.jsp?isEdge=true&contentType=20&viewState=2&warter=true';

describe('致远已发事项的无编号打印页', () => {
  it('负号事项号、纯图标、新弹窗及 print 媒体均生效，旧窗和组合按钮不参与', async () => {
    const env = createReproEnv('sy-print-');
    try {
      const browser = await env.session.ensureBrowser();
      const writes: string[] = [];
      let popupUrl = printPath;
      let printedBody = body;
      let checked = [3, 5, 6];
      const icons = '<span class="syIcon sy-print margin_lr_5" title="打印"></span>';
      await browser.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() !== 'GET') writes.push(url.href);
        const toolbar = ['标题', '发起人', '发起时间', '正文', '附言', '原协同意见', '处理人意见区', '转发意见', '流程日志']
          .map((label, i) => '<label><input type="checkbox" ' + (checked.includes(i) ? 'checked' : '') + '>' + label + '</label>').join('');
        const html = url.pathname.endsWith('/main.do')
          ? `<h2>已发事项</h2><table><thead><tr><th>标题</th><th>当前待办人</th></tr></thead>
             <tr><td><a target="_blank" href="${detailPath}">${title}</a></td><td>已结束</td></tr></table>`
          : url.pathname.endsWith('collaboration.do')
          ? `<style>.sy-print{display:inline-block;width:24px;height:24px}</style><h2>${title}</h2>
             <button onclick="fetch('/submit',{method:'POST'})">保存并发送${icons}</button>
             <div id="bar">${icons}</div>
             <script>document.querySelector('#bar').onclick=()=>window.open('${popupUrl}')</script>`
          : `<style>@media screen{.paper{display:none}}</style>
             <div class="print-toolbar"><button onclick="fetch('/native',{method:'POST'});window.print()">打印</button>${toolbar}</div>
             <h2>${title}</h2><p>${printedBody}</p><p class="paper">原协同意见：发起</p><p>处理人意见区：同意</p>`;
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
      });
      const home = await browser.newPage();
      await home.goto('http://campus.local/seeyon/main.do');
      const old = await browser.newPage();
      await old.goto('http://campus.local' + printPath);
      const c = env.make({ oaTitle: title, oaBody: body, oaSummaryId: '834530280497275581', oaAffairId: affair });
      const exportPdf = () => reexportOaPdfReadOnly(env.ctx(env.db.getCase(c.id)!));
      const cdp = vi.spyOn(env.session, 'printPageToPdf');
      const success = await exportPdf();
      expect(success.approved, success.message).toBe(true);
      expect(success.affairId).toBe(affair);
      expect(cdp).toHaveBeenCalledTimes(1);
      expect(cdp.mock.calls[0][0]).not.toBe(old);
      expect(old.isClosed()).toBe(false);
      const pdf = fs.readFileSync(success.attachment!.localPath);
      const text = normalizePdfMatchText((await extractPdfText(pdf)).text);
      for (const key of [title, body, '原协同意见', '处理人意见区']) expect(text).toContain(key);
      expect(text).not.toContain('流程日志');

      for (const problem of ['origin', 'body', 'extra', 'late-reset']) {
        popupUrl = problem === 'origin' ? 'http://other.local' + printPath : printPath;
        printedBody = problem === 'body' ? '其他部门的不同事项正文' : body;
        checked = problem === 'extra' ? [0, 3, 5, 6] : [3, 5, 6];
        if (problem === 'late-reset') {
          const original = env.session.exportVerifiedPdf.bind(env.session);
          vi.spyOn(env.session, 'exportVerifiedPdf').mockImplementationOnce(async (page, options) => {
            await page.locator('input:checked').first().uncheck();
            return original(page, options);
          });
        }
        const result = await exportPdf();
        expect(result.pdfExportFailed, problem + result.message).toBe(true);
        expect(cdp).toHaveBeenCalledTimes(1);
        expect(env.db.listAttachments(c.id)).toEqual([success.attachment]);
      }
      expect(writes).toEqual([]);
    } finally { await env.cleanup(); }
  }, 90000);

  it('支持纯 class 和精确 title，拒绝表单默认提交及包含写语义的祖先按钮', async () => {
    const env = createReproEnv('sy-icon-');
    try {
      const page = await (await env.session.ensureBrowser()).newPage();
      for (const [html, allowed] of [
        ['<span class="syIcon sy-print"></span>', true],
        ['<a title="打印"></a>', true],
        ['<form><button title="打印"></button></form>', false],
        ['<button aria-label="提交后打印"><span class="syIcon sy-print"></span></button>', false],
        ['<span class="syIcon sy-print" title="保存并打印"></span>', false],
        ['<a title="发送并打印">打印</a>', false],
      ] as const) {
        await page.setContent('<style>span,a{display:inline-block;width:20px;height:20px}</style>' +
          '<body onclick="this.dataset.hit=1">' + html + '</body>');
        expect(await env.agent.clickOaDetailPrint(page), html).toBe(allowed);
        expect(await page.locator('body').getAttribute('data-hit')).toBe(allowed ? '1' : null);
      }
    } finally { await env.cleanup(); }
  });
});

const project = '光电实验室测试仪器采购';
const tracking = '202609000001';
const waiting = { oa: 'skipped', procurement: 'awaiting_approval', asset: 'pending', acceptance: 'pending', finance: 'pending' } as const;
const portal = 'https://cgxt.fvti.cn/sfw2/user/index.jsp';

async function procurementSite(env: ReturnType<typeof createReproEnv>, embedded: boolean) {
  const browser = await env.session.ensureBrowser();
  const page = await browser.newPage();
  const writes: string[] = [], searches: string[] = [];
  const behavior = { mode: 'empty' };
  const list = `<div>个人业务 &gt; 我的采购项目</div>
    <button class="active" id="all">全部(12)</button><button>准备中</button><button>执行中</button><button>已成交</button>
    <button id="draft">草稿箱</button>
    <button onclick="fetch('/apply',{method:'POST'})">发起采购申请</button>
    <input placeholder="输入追踪号、项目名称、项目号" id="q"><button id="go">查询</button>
    <table><thead><tr><th>追踪号</th><th>项目名称</th><th>提交时间</th><th>预算</th><th>进度</th><th>操作</th></tr></thead>
      <tbody><tr><td colspan="6">暂无记录</td></tr></tbody></table><div id="notice"></div>
    <script>
      const all = document.getElementById('all'), draft = document.getElementById('draft');
      for (const button of [all,draft]) button.onclick=()=>{
        all.className=draft.className='';
        button.className='active';
        document.getElementById('q').value='';
      };
      document.getElementById('go').onclick=async ()=>{
        const notice=document.getElementById('notice');
        notice.innerHTML='<div class="el-loading-mask">加载中</div>';
        const query = encodeURIComponent(document.getElementById('q').value);
        const r=await fetch('/lookup?tab='+(draft.className?'draft':'all')+'&q='+query);
        const value=await r.text();
        setTimeout(()=>{
          notice.innerHTML=value==='failure'?'查询失败':'';
          if(value!=='unchanged') document.querySelector('tbody').innerHTML=value;
        },450);
      };
    </script>`;
  await browser.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== 'GET') writes.push(url.pathname);
    if (url.pathname === '/lookup') {
      const tab = url.searchParams.get('tab');
      searches.push(tab + ':' + url.searchParams.get('q'));
      const row = (name: string, state: string) =>
        '<tr><td>' + tracking + '</td><td>' + name + '</td><td>2026-09-01</td><td>4550</td><td>' + state + '</td><td>查看</td></tr>';
      const empty = '<tr><td colspan="6">抱歉，没有找到相关的数据。</td></tr>';
      const result = behavior.mode === 'draft' && tab === 'draft' ? row(project, '草稿')
        : behavior.mode === 'match' ? row(project, '审核中')
        : behavior.mode === 'conflict' ? row(project + '二期', '审批通过')
        : ['failure', 'unchanged'].includes(behavior.mode) ? behavior.mode : empty;
      return route.fulfill({ status: behavior.mode === 'http-error' ? 503 : 200, contentType: 'text/plain;charset=utf-8', body: result });
    }
    const home = `<aside><a href="#" onclick="openProjects();return false">我的采购项目</a></aside>
      <button id="home" onclick="fetch('/create',{method:'POST'})">我要采购</button><span>我要合同备案 您没有最新动态</span>
      <div id="tabs">首页</div><div id="panel"></div>
      <iframe hidden src="/background"></iframe>
      <script>function openProjects(){
        document.getElementById('tabs').innerHTML='<b role="tab" aria-selected="true">我的采购项目</b>';
        setTimeout(()=>document.getElementById('panel').innerHTML='<iframe src="/projects"></iframe>',300);
      }</script>`;
    const html = url.pathname === '/background'
      ? '<h2>我的采购项目</h2><table><tr><td>' + project + '</td><td>' + tracking + '</td><td>审批通过</td></tr></table>'
      : url.pathname === '/projects' || !embedded ? list : home;
    return route.fulfill({ contentType: 'text/html;charset=utf-8', body: html });
  });
  await page.goto(portal);
  env.session.openSystem = async () => ({ ok: true, page, message: '' });
  const make = () => env.make({ projectName: project, stageStatus: waiting, procurementStatus: 'in_review',
    stageVerification: { procurement: { verified: true, summary: '审批中', verifiedAt: new Date().toISOString() } } });
  return { page, searches, writes, behavior, make };
}

describe('采购只读查单', () => {
  it('固定 URL 进入菜单、等待 iframe 双列表实际返回 0 条、清除旧审批核验，零写入', async () => {
    const env = createReproEnv('proc-tab-');
    try {
      const { page, searches, writes, make } = await procurementSite(env, true);
      const c = make();
      const result = await env.orch.verifyCaseStageReadOnly(c.id, 'procurement');
      expect(result.ok, result.message).toBe(true);
      expect(result.found).toBe(false);
      expect(result.state).toBe('not_submitted');
      expect(page.url()).toBe(portal);
      expect(searches).toEqual(['all:' + project, 'draft:' + project]);
      expect(env.db.getCase(c.id)).toMatchObject({ stageStatus: { procurement: 'pending' },
        procurementStatus: 'not_submitted', stageVerification: { procurement: { verified: false } } });
      const next = make();
      await env.orch.pollAllWaitingApprovals();
      expect(env.db.getCase(next.id)?.stageStatus.procurement).toBe('pending');
      expect(searches).toHaveLength(4);
      const check = await env.orch.advanceCase(make().id, { targetStage: 'procurement' });
      expect(check.result.outcome).toBe('not_submitted');
      expect(check.caseData.stageStatus.procurement).toBe('pending');
      expect(searches).toHaveLength(6);
      expect(writes).toEqual([]);
    } finally { await env.cleanup(); }
  }, 40000);

  it('识别草稿和在审项目，追踪号优先，拒绝同前缀异单和空查询覆盖未决提交', async () => {
    const env = createReproEnv('proc-state-');
    try {
      const { behavior, searches, writes, make } = await procurementSite(env, false);
      const verify = async (mode: string, extra = {}) => {
        behavior.mode = mode;
        const item = env.db.patchCase(make().id, extra);
        return env.orch.verifyCaseStageReadOnly(item.id, 'procurement');
      };
      const draft = await verify('draft');
      expect(draft.state, draft.message).toBe('draft');
      expect(draft.caseData?.stageVerification?.procurement?.verified).toBe(false);
      const match = await verify('match', { procurementTrackingNo: tracking });
      expect(match.state, match.message).toBe('in_review');
      expect(searches.at(-1)).toBe('all:' + tracking);
      expect(match.caseData?.stageVerification?.procurement?.verified).toBe(true);
      const other = await verify('conflict');
      expect(other.state).toBe('unknown');
      const known = await verify('empty', { procurementTrackingNo: tracking });
      expect(known.caseData?.procurementTrackingNo).toBe(tracking);
      expect(known.state).toBe('unknown');
      const pending = { attemptId: 'receipt', submittedAt: new Date().toISOString(), reason: '等待回执', httpStatus: 202 };
      const blocked = await verify('empty', { pendingSubmit: { procurement: pending } });
      expect(blocked.state).toBe('unknown');
      expect(blocked.caseData?.pendingSubmit?.procurement).toEqual(pending);
      expect(blocked.caseData?.stageStatus.procurement).not.toBe('pending');
      expect(writes).toEqual([]);
    } finally { await env.cleanup(); }
  }, 50000);

  it('网络失败、界面报错和未刷新的旧空表均不能作为未发起证据', async () => {
    const env = createReproEnv('proc-failure-');
    try {
      const { page, behavior, searches, writes, make } = await procurementSite(env, false);
      let blocked = 0;
      page.on('requestfailed', req => { if (req.url().endsWith('/write')) blocked++; });
      for (const mode of ['http-error', 'failure', 'unsafe', 'blocked-post', 'unchanged']) {
        await page.reload();
        behavior.mode = mode;
        const before = searches.length;
        if (mode === 'unsafe') await page.locator('#go').evaluate(el => el.setAttribute('title', '保存并查询'));
        if (mode === 'blocked-post') await page.locator('#go').evaluate(el => el.addEventListener('click', () => {
          void fetch('/write', { method: 'POST' }).catch(() => {});
        }));
        const read = await env.orch.verifyCaseStageReadOnly(make().id, 'procurement');
        expect(read.ok, mode).toBe(false);
        if (mode === 'unsafe') expect(searches).toHaveLength(before);
        if (mode === 'blocked-post') expect(blocked).toBe(1);
        expect(read.state).toBe('unknown');
        expect(read.caseData?.stageStatus.procurement).toBe('awaiting_approval');
        expect(read.caseData?.stageVerification?.procurement?.verified).toBe(false);
      }
      expect(writes).toEqual([]);
    } finally { await env.cleanup(); }
  }, 60000);
});
