import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
const browser=await session.ensureBrowser(), page=await browser.newPage()
let posts=0
await browser.route('**/*',route=>{if(route.request().method()==='POST')posts++;return route.fulfill({status:200,body:'ok',contentType:'text/html'})})
await page.goto('http://audit.local/oa')
for(const ms of [500,2000,8000]){
const c=make({oaTitle:'关于教学仪器采购甲项目的请示',oaSummaryId:'111111',oaSentConfirmed:true,oaCurrentApprover:'旧节点'})
await page.setContent('<h3>已发事项</h3><table><thead><tr><th>标题</th><th>当前待办人</th></tr></thead><tbody></tbody></table>')
await page.evaluate(wait=>setTimeout(()=>document.querySelector("tbody").innerHTML='<tr data-summary-id="111111"><td>关于教学仪器采购甲项目的请示</td><td>新领导</td></tr>',wait),ms)
const start=Date.now()
const r=await orch.verifyCaseStageReadOnly(c.id,'oa')
out('delay',{ms,elapsed:Date.now()-start,found:r.found,current:r.caseData?.oaCurrentApprover,state:r.state})
await page.locator('tbody tr').waitFor({timeout:12000})
}
await page.setContent('<button id="submit" onclick="fetch(\'/write\',{method:\'POST\'})">提交</button>')
db.updateSettings({visualRescueEnabled:true})
qwen.isConfigured=()=>true
qwen.planNextVisualUiAction=async(p)=>({usedLlm:true,status:'act',observation:'模拟重复尝试',reasoning:'test',actions:[{action:'click',markId:p.elements[0].markId,purpose:'click'}]})
const act=await agent.rescueOrReplayUi({page,system:'oa',intentKey:'oa.todo_submit',intentLabel:'test',goalDescription:'test',failureContext:'test',maxTurns:2,verifySuccess:async()=>false})
out('visual-repeat',{posts,ok:act.ok,steps:act.stepsExecuted,learned:db.listLearnedUiActions().length})
}finally{await session.close()}
