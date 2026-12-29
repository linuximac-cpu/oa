import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { exportOaFinishedPdf } from '../electron/engine/playbooks';
import { buildUiPageSignature } from '../electron/engine/visualRescueAgent';
import { LocalDb } from '../electron/store/localDb';
import { normalizePdfMatchText, validateExportedPdf } from '../packages/core';
import { createReproEnv } from './reproEnv';

const toolbar = '<div class="print-toolbar"><button onclick="window.print()">打印</button>' +
  ['标题', '发起人', '发起时间', '正文', '附言', '原协同意见', '处理人意见区', '转发意见', '流程日志']
    .map((label) => '<label><input type="checkbox">' + label + '</label>').join('') + '</div>';

describe('Batch 2 复审反例', () => {
  it('P0-04 遮罩下的旧行不能核验，8 秒插入的新节点仍可读到，超时作废旧人和旧核验', async () => {
    const env = createReproEnv('oa-sync-');
    try {
      const page = await (await env.session.ensureBrowser()).newPage();
      env.session.findBestWindow = async () => page;
      env.session.isPageSessionExpired = async () => false;
      const title = '关于精密计量设备采购的请示';
      const c = env.make({ oaTitle: title, oaSummaryId: '391628', oaSentConfirmed: true, oaCurrentApprover: '旧节点' });
      const row = '<tr data-summary-id="391628"><td>' + title + '</td><td>旧会签人</td></tr>';
      const shell = '<h3>已发事项</h3><table><thead><tr><th>标题</th><th>当前待办人</th></tr></thead><tbody>';
      for (const delay of [2000, 8000]) {
        await page.setContent(shell + (delay === 2000 ? row : '') + '</tbody></table>' +
          (delay === 2000 ? '<div class="el-loading-mask">加载中</div>' : ''));
        const name = '审批岗' + delay;
        await page.evaluate(({ html, ms }) => {
          setTimeout(() => {
            document.querySelector('.el-loading-mask')?.remove();
            document.querySelector('tbody')!.innerHTML = html;
          }, ms);
        }, { html: row.replace('旧会签人', name), ms: delay });
        const read = await env.orch.verifyCaseStageReadOnly(c.id, 'oa');
        expect(read.found).toBe(true);
        expect(read.caseData?.oaCurrentApprover).toBe(name);
        expect(read.caseData?.stageVerification?.oa?.verified).toBe(true);
      }
      await page.setContent(shell + row + '</tbody></table><div class="el-loading-mask">加载中</div>');
      const timeout = await env.orch.verifyCaseStageReadOnly(c.id, 'oa');
      expect(timeout.state).toBe('pending_sync');
      expect(timeout.found).toBe(false);
      expect(env.db.getCase(c.id)?.oaCurrentApprover).toBe('');
      expect(env.db.getCase(c.id)?.stageVerification?.oa?.verified).toBe(false);
    } finally { await env.cleanup(); }
  }, 45000);

  it('P0-05 异步重置全选集时零点击，错误提示增长也不能证明打印', async () => {
    const env = createReproEnv('oa-print-');
    try {
      const page = await (await env.session.ensureBrowser()).newPage();
      const failed = toolbar.replace('window.print()', "this.dataset.hit='yes';document.body.append('网络繁忙，打印失败，请稍后重试。')");
      await page.setContent(failed + '<script>document.addEventListener("change", e => setTimeout(() => e.target.checked = false,30))</script>');
      const reset = await env.agent.handleSeeyonPrintSettingsDialog(page);
      expect(reset.verifiedExactSet).toBe(false);
      expect(reset.confirmed).toBe(false);
      expect(reset.checkedLabels).toEqual([]);
      expect(await page.locator('button').getAttribute('data-hit')).toBeNull();
      await page.setContent(failed);
      const oldPrint = await page.evaluateHandle(() => window.print);
      const noPrint = await env.agent.handleSeeyonPrintSettingsDialog(page);
      expect(noPrint.verifiedExactSet).toBe(true);
      expect(noPrint.confirmed).toBe(false);
      expect(await page.evaluate((original) => window.print === original, oldPrint)).toBe(true);
    } finally { await env.cleanup(); }
  });

  it('P0-05 同单预览无工具栏和只有选项标签都不能归档，有真实正文及意见才通过', async () => {
    const env = createReproEnv('oa-strict-');
    try {
      const browser = await env.session.ensureBrowser();
      const home = await browser.newPage();
      const page = await browser.newPage();
      await browser.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: 'ok' }));
      await page.goto('http://audit.local/seeyon/printForm.jsp?summaryId=401920');
      const c = env.make({ oaTitle: '关于购置示波器的请示', oaBody: '示波器用于电路原理实验课程教学', oaSummaryId: '401920' });
      const doc = '<h2>' + c.oaTitle + '</h2><p>' + c.oaBody + '</p>';
      const comments = '<p>原协同意见：发起人提交</p><p>处理人意见区：同意采购</p>';
      const run = () => exportOaFinishedPdf(env.ctx(env.db.getCase(c.id)!), home, [c.oaTitle], undefined, c.oaSummaryId);
      for (const html of [doc + comments, toolbar + doc]) {
        await page.setContent(html);
        const result = await run();
        expect(result.ok).toBe(false);
        expect(env.db.listAttachments(c.id)).toEqual([]);
      }
      await page.setContent(toolbar + doc + comments);
      const valid = await run();
      expect(valid.ok, valid.reason).toBe(true);
      expect(env.db.listAttachments(c.id)).toHaveLength(1);
      expect(normalizePdfMatchText('意⻅')).toBe('意见');
    } finally { await env.cleanup(); }
  }, 60000);

  it('P0-06 查询区保持空白，缺少业务受理、同单新号或送审状态时均不得通过', async () => {
    const env = createReproEnv('proc-scoped-');
    try {
      const browser = await env.session.ensureBrowser();
      const page = await browser.newPage();
      const posts: string[] = [];
      await browser.route('**/*', (r) => {
        if (r.request().method() === 'POST') posts.push(r.request().postData() || '');
        return r.fulfill({ status: 200, contentType: 'text/html', body: 'ok' });
      });
      await page.goto('http://audit.local/procurement');
      env.session.openSystem = async () => ({ ok: true, message: 'ok', page });
      const name = '电子基础实验室电源改造甲项目';
      const track = '202610180014';
      for (const [title, no, state, write] of [
        [name, track, '审核中', false],
        ['电子基础实验室电源改造乙项目', '', '审核中', false],
        [name, '', '审核中', true],
        [name, track, '', true],
        ['电子基础实验室电源改造乙项目', track, '审核中', true],
        [name, track, '审核中', true],
      ] as const) {
        const c = env.make({ projectName: name, shortName: '电子基础实验室' });
        await page.setContent('<div class="el-form-item"><label>项目名称</label><input id="query"></div>' +
          '<form><input id="actual" placeholder="项目名称"><input placeholder="经费来源"><input placeholder="申购理由">' +
          '<input placeholder="供应商"><input placeholder="项目用途"><input type="file" name="采购明细导入">' +
          '<button type="button">提交申请</button><table><tbody></tbody></table></form>');
        await page.evaluate(({ title, no, state, write }) => {
          document.querySelector('button')!.onclick = () => {
            document.querySelector('button')!.dataset.clicked = 'yes';
            if (write) void fetch('/apply', { method: 'POST', body: document.querySelector<HTMLInputElement>('#actual')!.value });
            const tr = document.querySelector('tbody')!.insertRow();
            for (const cell of [title, no, state]) tr.insertCell().innerText = cell;
          };
        }, { title, no, state, write });
        const before = posts.length;
        const result = await env.orch.advanceCase(c.id, { forceSubmitCurrentStage: true });
        expect(await page.locator('#query').inputValue()).toBe('');
        expect(await page.locator('#actual').inputValue()).toBe(name);
        expect(await page.locator('button').getAttribute('data-clicked'), result.result.message).toBe('yes');
        expect(posts.slice(before)).toEqual(write ? [name] : []);
        const valid = write && title === name && !!no && !!state;
        expect(result.caseData.stageStatus.procurement).toBe(valid ? 'awaiting_approval' : 'error');
        expect(result.caseData.stageVerification?.procurement?.verified).toBe(valid);
        expect(result.caseData.procurementTrackingNo || '').toBe(valid ? track : '');
        if (write && !valid) expect(result.caseData.pendingSubmit?.procurement).toBeTruthy();
      }
    } finally { await env.cleanup(); }
  }, 90000);

  it('P1-08 候选与正式经验独立存储，重启或手动开关不能让候选执行写入', async () => {
    const env = createReproEnv('visual-candidate-');
    try {
      const { db, agent } = env;
      db.updateSettings({ visualRescueEnabled: true });
      const browser = await env.session.ensureBrowser();
      const page = await browser.newPage();
      let writes = 0;
      await browser.route('**/*', (r) => {
        if (r.request().method() === 'POST') writes++;
        return r.fulfill({ contentType: 'text/html', body: 'ok' });
      });
      await page.goto('http://audit.local/oa');
      await page.setContent('<button onclick="fetch(\'/wrong\',{method:\'POST\'})">提交</button><button>查看</button>');
      const v = agent.visualRescue;
      const controls = await v.collectUncoveredInteractiveElements(page);
      const save = (intentKey: string, source: 'user_teach' | 'qwen_vl_rescue') =>
        db.recordLearnedUiAction({
          system: 'oa', intentKey, source, intentLabel: '单据操作', pageSignature: buildUiPageSignature(page.url()),
          steps: [{ action: 'click', purpose: '点击', anchor: controls.find((c) => c.meta.text ===
            (source === 'user_teach' ? '提交' : '查看'))!.anchor }],
        });
      const verified = save('oa.view', 'qwen_vl_rescue');
      const draft = save('oa.view', 'user_teach');
      expect(draft.id).not.toBe(verified.id);
      expect(draft).toMatchObject({ verificationState: 'candidate', enabled: false });
      db.toggleLearnedUiAction(draft.id, true);
      const restored = new LocalDb(env.tmp).listLearnedUiActions('oa', 'oa.view');
      expect(restored).toHaveLength(2);
      expect(restored).toContainEqual(verified);
      expect(restored.find((a) => a.id === draft.id)?.enabled).toBe(false);
      save('oa.todo_submit', 'user_teach');
      const result = await agent.rescueOrReplayUi({ page, system: 'oa', intentKey: 'oa.todo_submit',
        intentLabel: '提交', failureContext: '未完成', goalDescription: '提交', verifySuccess: async () => false });
      expect(result.ok).toBe(false);
      expect(writes).toBe(0);
    } finally { await env.cleanup(); }
  });

  it('P1-08 截屏时插入密码子框架，视觉和表单两条路径的模型调用数均为零', async () => {
    const env = createReproEnv('visual-frame-');
    try {
      env.db.updateSettings({ visualRescueEnabled: true });
      env.qwen.isConfigured = () => true;
      const visual = vi.spyOn(env.qwen, 'planNextVisualUiAction').mockRejectedValue(new Error('不应调用视觉模型'));
      const fill = vi.spyOn(env.qwen, 'planPageFormFill').mockRejectedValue(new Error('不应调用表单模型'));
      const browser = await env.session.ensureBrowser();
      for (const mode of ['visual', 'form']) {
        const page = await browser.newPage();
        await page.setContent('<button>查看</button><label for="ref">*登记凭据编号</label><input id="ref" required>');
        const capture = page.screenshot.bind(page);
        const spy = vi.spyOn(page, 'screenshot').mockImplementation(async (opts) => {
          await page.evaluate(() => {
            const frame = document.body.appendChild(document.createElement('iframe'));
            frame.contentDocument!.body.innerHTML = '<input type="password">';
          });
          await page.frameLocator('iframe').locator('input').waitFor();
          return capture(opts);
        });
        if (mode === 'visual') {
          const result = await env.agent.rescueOrReplayUi({ page, system: 'oa', intentKey: 'oa.open',
            intentLabel: '查看', goalDescription: '查看', failureContext: '无法找到入口', maxTurns: 1 });
          expect(result.ok).toBe(false);
          expect(result.usedLlm).toBe(false);
        } else {
          await env.agent.fillRemainingFieldsWithAiAndExperience({ page, stage: 'oa', system: 'oa',
            caseData: env.make(), memoryProfile: env.db.getMemoryProfile(), learnedRules: [], includeScreenshot: true });
        }
        expect(spy).toHaveBeenCalledTimes(1);
        expect(visual).not.toHaveBeenCalled();
        expect(fill).not.toHaveBeenCalled();
      }
    } finally { await env.cleanup(); }
  });

  it('P1-09 文件校验或元数据落盘失败时，旧件、内存、重开数据库三方一致', async () => {
    const env = createReproEnv('pdf-versions-');
    try {
      const page = await (await env.session.ensureBrowser()).newPage();
      const c = env.make();
      const save = (data: Buffer) => env.archive.saveBufferToArchive(c, 'oa_approval_pdf', data, { replaceExistingOfKind: true });
      await page.setContent('<p>原始有效审批凭证</p>');
      const old = await save(await page.pdf());
      const check = () => {
        expect(crypto.createHash('sha256').update(fs.readFileSync(old.localPath)).digest('hex')).toBe(old.sha256);
        expect(env.db.listAttachments(c.id)).toEqual([old]);
        expect(new LocalDb(env.tmp).listAttachments(c.id)).toEqual([old]);
        expect(fs.readdirSync(path.dirname(old.localPath))).toEqual([old.fileName]);
      };
      const invalid = Buffer.from('synthetic nonPDF data');
      expect(invalid.length).toBe(21);
      const input = path.join(env.tmp, '新请示.pdf');
      fs.writeFileSync(input, invalid);
      await expect(env.archive.importExternalFile(c, input)).rejects.toThrow(/PDF/);
      await expect(save(invalid)).rejects.toThrow(/PDF/);
      await expect(save(Buffer.from('%PDF-1.7\nincomplete'))).rejects.toThrow(/PDF/);
      check();
      await page.setContent('<p>新版审批凭证</p>');
      const updated = await page.pdf();
      const db = env.db as unknown as { persist(): void };
      const failure = vi.spyOn(db, 'persist').mockImplementationOnce(() => { throw new Error('台账写入失败'); });
      await expect(save(updated)).rejects.toThrow('台账写入失败');
      failure.mockRestore();
      check();
      const next = await save(updated);
      expect(next.localPath).not.toBe(old.localPath);
      expect(next.archiveVersion).toBe(2);
      expect(next.sha256).not.toBe(old.sha256);
      expect(crypto.createHash('sha256').update(fs.readFileSync(old.localPath)).digest('hex')).toBe(old.sha256);
      expect(new LocalDb(env.tmp).listAttachments(c.id)).toEqual([next]);
    } finally { await env.cleanup(); }
  });

  it('P0-05 超过检查上限不能视为全页已核验，放宽页数后仍须检查末页', async () => {
    const env = createReproEnv('pdf-limit-');
    try {
      const page = await (await env.session.ensureBrowser()).newPage();
      await page.setContent('<p>First page of reviewed material</p><p style="break-before:page">REJECT</p>');
      const pdf = await page.pdf();
      const partial = await validateExportedPdf(pdf, { maxPages: 1, forbiddenPatterns: [/REJECT/] });
      expect(partial.ok).toBe(false);
      expect(partial.pageCount).toBe(2);
      expect(partial.reason).toContain('未完整检查');
      const complete = await validateExportedPdf(pdf, { maxPages: 2, forbiddenPatterns: [/REJECT/] });
      expect(complete.ok).toBe(false);
      expect(complete.reason).toContain('禁止归档');
    } finally { await env.cleanup(); }
  });
});
