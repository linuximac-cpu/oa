import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
const c=make(), v2=db.patchCase(c.id,{oaCurrentApprover:'新节点'})
for(const v of [undefined,999]){try{const changed=db.upsertCase({...c,version:v,oaCurrentApprover:'旧节点'});out('upsert stale',[v,changed.version,changed.oaCurrentApprover])}catch(e){out('blocked',e.message)}}
const browser=await session.ensureBrowser()
const page=await browser.newPage()
session.openSystem=async()=>({ok:true,page})
const a=make({procurementTrackingNo:'202609000001'})
await page.setContent('<table><tr><td>乙单</td><td>202609000002</td><td>参考原单202609000001</td><td>已通过</td></tr><tr><td>甲单</td><td>202609000001</td><td>已驳回</td></tr></table>')
out('proc-conflict',await pb.verifyProcurementStatusReadOnly(ctx(a)))
const b=make()
let reads=0, writes=0
const procHtml='<div class="el-form-item"><label>项目名称</label><input id="query" placeholder="搜索"></div><form onsubmit="return false"><input id="real" placeholder="项目名称"><input placeholder="经费来源"><input placeholder="申购理由"><input placeholder="供应商"><input placeholder="项目用途"><input type="file" name="导入Excel"><button type="button" onclick="document.querySelector(\'tbody\').innerHTML=\'&lt;tr&gt;&lt;td&gt;教学仪器采购乙项目 审核中&lt;/td&gt;&lt;/tr&gt;\'">提交申请</button><table><tbody></tbody></table></form>'
await page.setContent(procHtml)
page.on('request',r=>{if(r.method()!=='GET')writes++})
session.listOpenWindows=async()=>[]
session.openSystem=async()=> ++reads===1?{ok:false,message:'网络不可用'}:{ok:true,page}
db.patchCase(b.id,{stageStatus:{...b.stageStatus,procurement:'awaiting_approval'}})
const result=await orch.advanceCase(b.id,{targetStage:'procurement',confirmRecreateAfterVerify:true})
out('proc after offline',{reads,writes,outcome:result.result.outcome,status:result.caseData.procurementStatus,verification:result.caseData.stageVerification?.procurement,form:await page.locator('input').evaluateAll(es=>es.map(e=>e.value)),msg:result.result.message})
session.openSystem=async()=>({ok:true,page})
let time=Date.now()
const o=make({oaTitle:'关于教学仪器采购甲项目的请示',oaSummaryId:'111111'})
session.findBestWindow=async()=>page
session.isPageSessionExpired=async()=>false
await page.setContent('<h3>已发事项</h3><div class="el-loading-mask">加载中</div><table><tr><th>标题</th><th>当前待办人</th></tr><tr data-summary-id="111111"><td>关于教学仪器采购甲项目的请示</td><td id="name">旧会签人</td></tr></table><script>setTimeout(()=>{document.querySelector(".el-loading-mask").remove();document.querySelector("#name").innerText="新领导"},2000)</script>')
const read=await orch.verifyCaseStageReadOnly(o.id,'oa')
out('stale row',{ms:Date.now()-time,verified:read.caseData.stageVerification?.oa,approver:read.caseData.oaCurrentApprover})
await sleep(2100)
out('actual after load',await page.locator('#name').innerText())
const u=make({procurementTrackingNo:'202609000001'})
await page.setContent('<table><tr><td>教学仪器采购甲项目</td><td>202609000001</td><td>已驳回</td></tr></table>')
let signal,resume
const started=new Promise(r=>signal=r), paused=new Promise(r=>resume=r)
session.openSystem=async()=>{signal();await paused;return {ok:true,page}}
const pending=orch.verifyCaseStageReadOnly(u.id,'procurement')
await started
const concurrent=await orch.reexportStagePdf(u.id,'procurement')
const edited=db.patchCase(u.id,{procurementTrackingNo:'202609000003',procurementStatus:'in_review'})
resume()
const after=(await pending).caseData
out('race',{concurrent,edited:[edited.version,edited.procurementTrackingNo,edited.procurementStatus],after:[after.version,after.procurementTrackingNo,after.procurementStatus]})
}finally{await session.close()}
