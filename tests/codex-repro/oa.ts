import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
const fs=await import('node:fs')
const {extractPdfText,normalizePdfMatchText,validateExportedPdf}=await import('/workspace/oa/packages/core/pdfUtils')
const browser=await session.ensureBrowser(), home=await browser.newPage()
let posts=[],body='<h2>已发事项</h2><table><tr><th>标题</th><th>当前待办人</th></tr><tr data-summary-id="111111"><td>关于教学仪器采购甲项目的请示</td><td>已结束</td></tr></table>'
await browser.route('**/*',async route=>{
const url=new URL(route.request().url())
if(route.request().method()==='POST')posts.push(url.pathname)
await route.fulfill({status:200,contentType:'text/html;charset=utf-8',body:url.pathname==='/oa'?body:url.pathname==='/printForm.jsp'?'<h2>关于教学仪器采购乙项目的请示</h2><p>乙单旧预览，仅有标题，无其他内容。</p>':'<h1>关于教学仪器采购乙项目的请示</h1><button onclick="fetch(\'/submit-b\',{method:\'POST\'}).then(()=>window.close())">提交</button>'})})
await home.goto('http://audit.local/oa')
const a=make({isOwnDeptFunding:false,oaTitle:'关于教学仪器采购甲项目的请示',oaBody:'请购置实验用数字仪器和传感器一批',oaSummaryId:'111111',oaAffairId:'111100',oaSentConfirmed:true,stageStatus:{oa:'awaiting_approval',procurement:'pending',asset:'pending',acceptance:'pending',finance:'pending'}})
const preview=await browser.newPage()
await preview.goto('http://audit.local/printForm.jsp')
const exp=await orch.reexportStagePdf(a.id,'oa'), att=db.listAttachments(a.id).find(x=>x.kind==='oa_approval_pdf')
out('reexport wrong doc',{exp,state:db.getCase(a.id).stageStatus.oa,summaryId:db.getCase(a.id).oaSummaryId,pdf:att?normalizePdfMatchText((await extractPdfText(fs.readFileSync(att.localPath))).text):null})
if(!preview.isClosed())await preview.close()
body='<h2>已发事项</h2><table><tr><th>标题</th><th>当前待办人</th></tr><tr data-summary-id="111111"><td>关于教学仪器采购甲项目的请示</td><td>甲领导</td></tr></table><div>我的模板</div>'
await home.reload()
db.patchCase(a.id,{stageStatus:a.stageStatus,oaApprovalState:'in_progress',oaAddSignDone:true,oaArchiveState:'none'})
for(let i=1;i<=2;i++){
const pending=await browser.newPage()
await pending.goto('http://audit.local/collaboration.do?method=summary&affairId=222200')
const result=await orch.pollAllWaitingApprovals()
out('wrong todo repeated',{i,posts,closed:pending.isClosed(),status:result.summaries,affair:db.getCase(a.id).oaAffairId,summary:db.getCase(a.id).oaSummaryId})
if(!pending.isClosed())await pending.close()
}
const good=await browser.newPage()
await good.setContent('<h2>关于教学仪器采购甲项目的请示</h2><p>正文：请购置实验用数字仪器和传感器一批</p><p>原协同意见：发起人提交</p><p>处理人意见区：陈洁同意。</p>')
const pdf=await session.printPageToPdf(good)
out('genuine comments',{normalized:normalizePdfMatchText((await extractPdfText(pdf)).text),quality:await validateExportedPdf(pdf,{requiredKeywordGroups:[['原协同意见','协同意见','原意见'],['处理人意见区','处理人意见','处理意见','审批意见','领导批示']]})})
}finally{await session.close()}
