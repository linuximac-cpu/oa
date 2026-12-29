import {WorkflowOrchestrator} from '/workspace/oa/electron/engine/orchestrator'
import {LocalDb} from '/workspace/oa/electron/store/localDb'
import {PageAgent} from '/workspace/oa/electron/engine/pageAgent'
import {SessionManager} from '/workspace/oa/electron/engine/sessionManager'
import {SecretStore} from '/workspace/oa/electron/store/secretStore'
import {ArchiveManager} from '/workspace/oa/electron/store/archiveManager'
import {QwenClient} from '/workspace/oa/electron/llm/qwenClient'
import {createEmptyCase} from '/workspace/oa/packages/core/index'
import fs from 'node:fs'
import path from 'node:path'
export const tmp = fs.mkdtempSync('/tmp/oa-v130-case-')
export const db = new LocalDb(tmp,tmp+'/archive')
db.updateSettings({headlessMode:true,visualRescueEnabled:false})
export const session=new SessionManager(db,new SecretStore(tmp))
export const qwen=new QwenClient(()=>({llm:db.getSettings().llm,apiKey:''}))
export const archive=new ArchiveManager(db,{templatesDir:path.resolve('packages/core/templates'),pdfJsDir:path.resolve('public/pdfjs')})
export const agent=new PageAgent(db,qwen)
export const orch=new WorkflowOrchestrator(db,archive,qwen,session,agent)
export function make(extra={}){return db.upsertCase(createEmptyCase({isOwnDeptFunding:true,projectName:'教学仪器采购甲项目',shortName:'教学仪器',fundingSource:'教学专项经费',applyReason:'教学实验需要',supplierName:'甲公司',items:[{ id:'i1',name:'交换机',itemKind:'goods',goodsSubType:'equipment',unitPrice:800,quantity:2,brand:'甲品牌',spec:'S1',techParams:'千兆',unit:'台',acceptanceResult:'合格'}],stageStatus:{oa:'skipped',procurement:'pending',asset:'pending',acceptance:'pending',finance:'pending'},...extra}))}
export function ctx(c){return {caseData:c,db,archive,session,agent,plan:orch.getCasePlan(c),memory:db.getMemoryProfile(),learnedRules:[],submitPolicy:'L2_conditional',attemptId:'synthetic',log:()=>{}}}
export function out(label,obj){console.log(label,JSON.stringify(obj))}
export const sleep=(ms)=>new Promise(r=>setTimeout(r,ms))
