import assert from 'node:assert/strict'
import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
const fs=await import('node:fs')
const {extractPdfText,validateExportedPdf}=await import('/workspace/oa/packages/core/pdfUtils')
const browser=await session.ensureBrowser(), page=await browser.newPage()
await browser.route('http://audit.local/**',route=>route.fulfill({status:200,contentType:'text/html;charset=utf-8',body:'<html><body>已就绪</body></html>'}))
await page.goto('http://audit.local/seeyon/main.do')
const print=await browser.newPage()
await print.goto('http://audit.local/seeyon/common/print/printForm.jsp')
const caseA=make({oaTitle:'关于教学仪器采购甲项目的请示',oaBody:'请购置实验用数字仪器和传感器一批',oaSummaryId:'111111'})
await print.setContent('<h2>关于教学仪器采购乙项目的请示</h2><p>乙单旧预览，仅有标题，无其他内容。</p>')
const result=await pb.exportOaFinishedPdf(ctx(caseA),page,[caseA.oaTitle],undefined,'111111')
out('oa-mixed-doc',{ok:result.ok,reason:result.reason,verified:result.verifiedSummary,text:result.ok?(await extractPdfText(fs.readFileSync(result.attachment.localPath))).text:''})
const labels=['标题','发起人','发起时间','正文','附言','原协同意见','处理人意见区','转发意见','流程日志']
const toolbar=('<div class="print-toolbar"><button onclick="window.atClick=document.querySelectorAll(\'input:checked\').length;document.body.append(\'网络繁忙，打印失败，请稍后重试。\')">打印</button>'+labels.map(l=>'<label><input type="checkbox">'+l+'</label>').join('')+'</div>')
await page.setContent(toolbar+'<script>document.addEventListener("change",e=>setTimeout(()=>e.target.checked=false,30))</script>')
const r=await agent.handleSeeyonPrintSettingsDialog(page)
out('toolbar-reset',{exact:r.verifiedExactSet,confirmed:r.confirmed,invoked:r.invokedWindowPrint,claimed:r.checkedLabels,real:await page.evaluate(()=>window.atClick)})
const p2=await browser.newPage()
await p2.goto('http://audit.local/seeyon/common/print/printForm.jsp?summaryId=111111')
await p2.setContent(toolbar.replace(/onclick="[^"]*"/,'onclick="window.print()"')+'<h2>'+caseA.oaTitle+'</h2><p>'+caseA.oaBody+'</p>')
const result2=await pb.exportOaFinishedPdf(ctx(caseA),page,[caseA.oaTitle],undefined,'111111')
out('toolbar-as-opinions',{ok:result2.ok,reason:result2.reason,verified:result2.verifiedSummary,text:result2.ok?(await extractPdfText(fs.readFileSync(result2.attachment.localPath))).text:''})
await page.setContent(Array.from({length:51},(_,i)=>'<p style="break-before:page">Document contents always available '+(i===50?'FORBIDDEN':i)+'</p>').join(''))
const pdf=await page.pdf()
for(const n of [undefined,51]){const r=await validateExportedPdf(pdf,{forbiddenPatterns:[/FORBIDDEN/],maxPages:n});out('page51',[n,r.pageCount,r.ok])}
const old=await archive.saveBufferToArchive(caseA,'oa_approval_pdf',pdf,{replaceExistingOfKind:true})
const buf=Buffer.from('synthetic nonPDF data')
await assert.rejects(archive.saveBufferToArchive(caseA,'oa_approval_pdf',buf,{replaceExistingOfKind:true}), /PDF/)
assert.deepEqual(fs.readFileSync(old.localPath),pdf)
assert.deepEqual(db.listAttachments(caseA.id),[old])
out('nonPDF overwrite',{rejected:true,unchanged:true,old:old.pageCount,realBytes:fs.statSync(old.localPath).size})
}finally{await session.close()}
