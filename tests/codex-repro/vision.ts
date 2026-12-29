import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
db.updateSettings({visualRescueEnabled:true})
const browser=await session.ensureBrowser(), page=await browser.newPage()
let writes=0
await browser.route('http://audit.local/**',route=>{if(route.request().method()==='POST')writes++;return route.fulfill({status:200,contentType:'text/html;charset=utf-8',body:'<html><body>已就绪</body></html>'})})
await page.goto('http://audit.local/seeyon/main.do')
await page.setContent('<h1>我的工作 致远OA</h1><button id="go" onclick="fetch(\'/mock-write\',{method:\'POST\'})">提交</button>')
const v=agent.visualRescue
const anchor=(await v.collectUncoveredInteractiveElements(page)).find(x=>x.meta.text==='提交')?.anchor
if(!anchor)throw Error('button invisible')
function recipe(key,sig=buildUiPageSignature(page.url()),source='user_teach'){return db.recordLearnedUiAction({system:'oa',intentKey:key,intentLabel:'test',pageSignature:sig,source,steps:[{anchor,action:'click',purpose:'click'}]})}
const old=recipe('oa.open_sent_list',undefined,'qwen_vl_rescue')
const candidate=recipe('oa.open_sent_list')
out('saved recipes',{sameId:old.id===candidate.id,rows:db.listLearnedUiActions().length,enabled:candidate.enabled,state:candidate.verificationState})
const c=make({oaTitle:'关于教学仪器采购甲项目的请示'})
const read=await orch.verifyCaseStageReadOnly(c.id,'oa')
out('readonly',{ok:read.ok,state:read.state,writes,after:db.listLearnedUiActions()[0]?.enabled,msg:read.message})
const req={page,system:'oa',intentKey:'oa.todo_submit',intentLabel:'test',goalDescription:'test',failureContext:'test',verifySuccess:async()=>false}
recipe('oa.todo_submit')
recipe('oa.todo_submit','oa.other')
const start=writes
const res=await v.rescueOrReplay(req)
out('write-replay',{ok:res.ok,usedLlm:res.usedLlm,writes:writes-start})
const win=await browser.newPage()
await win.setContent('<button>查看</button>')
let called=0
qwen.isConfigured=()=>true
qwen.planNextVisualUiAction=async(p)=>{called++;out('mock-transport',{hasImage:Boolean(p.annotatedScreenshotBase64),sensitive:await v.isSensitiveAuthPage(win)});return {usedLlm:true,status:'need_human',reasoning:'stop'}}
const original=win.screenshot.bind(win)
win.screenshot=async(o)=>{await win.evaluate(()=>{const f=document.createElement('iframe');document.body.append(f);f.contentDocument.body.innerHTML='<p>synthetic auth only</p><input type="password">' });await win.frameLocator('iframe').locator('input').waitFor({timeout:3000});return original(o)}
const race=await v.rescueOrReplay({...req,page:win,intentKey:'oa.open_test',maxTurns:1})
const safe=await v.rescueOrReplay({...req,page:win,intentKey:'oa.open_test',maxTurns:1})
out('sensitive test',{called,during:race.reason,after:safe.reason})
}finally{await session.close()}
