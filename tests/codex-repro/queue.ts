import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
const {LocalDb}=await import('/workspace/oa/electron/store/localDb')
const a=make(), b=make()
let resume,entered,active=0,max=0,n=0
const gate=new Promise(r=>resume=r), started=new Promise(r=>entered=r),events=[]
session.openSystem=async()=>{
const id=++n;active++;max=Math.max(max,active);events.push('start'+id)
try{if(id===1){entered();await gate;throw Error('simulated failure')}
return {ok:false,message:'second finished'}}finally{events.push('end'+id);active--}}
const p=orch.verifyCaseStageReadOnly(a.id,'procurement')
await started
const q=orch.verifyCaseStageReadOnly(b.id,'procurement')
const blocked=await orch.reexportStagePdf(a.id,'procurement')
await sleep(200)
out('queue-in-flight',{events,blocked,locks:orch.caseLocks.size})
resume()
const result=await Promise.all([p,q])
out('queue-release',{events,max,locks:orch.caseLocks.size,results:result.map(x=>[x.ok,x.state,x.message])})
const c=make({stageStatus:{oa:'running',procurement:'running',asset:'running',acceptance:'running',finance:'running'},oaSummaryId:'123456789'})
const boot=new LocalDb(tmp,tmp+'/archive')
out('recovery',{before:c.stageStatus,after:boot.getCase(c.id).stageStatus})
const d=make({stageStatus:{oa:'skipped',procurement:'awaiting_approval',asset:'pending',acceptance:'pending',finance:'pending'}})
let release,signal
const enteredGate=new Promise(r=>signal=r)
const hold=new Promise(r=>release=r)
session.openSystem=async()=>{signal();await hold;return {ok:false,message:'slow query'}}
const poll=orch.pollAllWaitingApprovals()
await enteredGate
const during=await orch.pollAllWaitingApprovals()
release()
await poll
out('poll pending',{during,after:orch.isPolling,locks:orch.caseLocks.size})
}finally{await session.close()}
