import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
const fs=await import('node:fs'), crypto=await import('node:crypto')
const {LocalDb}=await import('/workspace/oa/electron/store/localDb')
const browser=await session.ensureBrowser(), page=await browser.newPage()
const submission=[]
await browser.route('**/*',async route=>{
if(route.request().method()==='POST'){submission.push(route.request().postData());return route.fulfill({status:202,body:'accepted'})}
return route.fulfill({status:200,contentType:'text/html;charset=utf-8',body:'<h1>采购申请</h1><form><input placeholder="项目名称"><input placeholder="经费来源"><input placeholder="申购理由"><input placeholder="供应商"><input placeholder="项目用途"><input type="file" name="导入Excel"><button type="button" onclick="fetch(\'/submit\',{method:\'POST\',body:this.form.elements[0].value})">提交申请</button></form>'})})
await page.goto('http://audit.local/procurement')
const c=make()
for(let i=1;i<=2;i++){
const r=await orch.advanceCase(c.id)
out('202-no-response-DOM',{i,stage:r.caseData.stageStatus.procurement,msg:r.result.message,posts:submission,checkpoint:r.caseData.checkpoint})}
const sha=b=>crypto.createHash('sha256').update(b).digest('hex')
const old=await archive.saveBufferToArchive(c,'oa_approval_pdf',await page.pdf(),{replaceExistingOfKind:true})
await page.setContent('<h1>updated content</h1>')
const newer=await page.pdf()
const persist=db.upsertAttachment.bind(db)
db.upsertAttachment=()=>{throw Error('metadata unavailable')}
try{await archive.saveBufferToArchive(c,'oa_approval_pdf',newer,{replaceExistingOfKind:true})}catch(e){
const disk=sha(fs.readFileSync(old.localPath))
out('metadata fail',{message:e.message,dbIsOld:db.listAttachments(c.id).find(x=>x.kind==='oa_approval_pdf').sha256===old.sha256,fileIsOld:disk===old.sha256,fileIsNew:disk===sha(newer)})}
db.upsertAttachment=persist
const file=tmp+'/新请示.pdf'
fs.writeFileSync(file,Buffer.from('synthetic nonPDF data'))
const imp=await archive.importExternalFile(c,file)
out('bad import',{pathSame:imp.attachment.localPath===old.localPath,size:imp.attachment.size,status:imp.attachment.status,pages:imp.attachment.pageCount})
const second=new LocalDb(tmp,tmp+'/archive')
const v1=db.patchCase(c.id,{oaCurrentApprover:'new'})
const v2=second.patchCase(c.id,{supplierName:'changed'})
const saved=new LocalDb(tmp,tmp+'/archive').getCase(c.id)
out('two localdb writers',{v1:v1.version,v2:v2.version,firstApprover:v1.oaCurrentApprover,afterApprover:saved.oaCurrentApprover,supplier:saved.supplierName})
}finally{await session.close()}
