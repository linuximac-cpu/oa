import {db,session,qwen,agent,archive,orch,make,ctx,out,sleep,tmp} from './base'
import * as pb from '/workspace/oa/electron/engine/playbooks/index'
import {buildUiPageSignature} from '/workspace/oa/electron/engine/visualRescueAgent'
try {
const browser=await session.ensureBrowser(), page=await browser.newPage()
const posts=[]
await browser.route('http://audit.local/**',async route=>{
const url=new URL(route.request().url())
if(route.request().method()==='POST')posts.push(url.pathname)
await route.fulfill({status:200,contentType:'text/html;charset=utf-8',body:url.pathname==='/notice'?'<h2>采购办结通知书</h2><p>完全无关的乙项目验收已办结</p>':'ok'})})
await page.goto('http://audit.local/finance')
const invoices=[{id:'inv_a1',invoiceNumber:'26352000000112233445',issueDate:'2026-12-28',totalAmount:600,sellerName:'测试公司'}]
const items=[{id:'it_1',name:'实训打印硒鼓',itemKind:'goods',goodsSubType:'general',unitPrice:300,quantity:2,brand:'惠普',spec:'A',techParams:'',unit:'个',acceptanceResult:'合格'}]
const c=make({invoices,items,stageStatus:{oa:'skipped',procurement:'done',asset:'done',acceptance:'done',finance:'pending'}})
await page.setContent('<h1>日常报销 YB202612290001</h1><div>发票号码<input placeholder="发票号码"><input placeholder="开票日期"></div><button type="button" onclick="location.hash=\'help\'">正式提交</button>')
const fin=await orch.advanceCase(c.id,{forceSubmitCurrentStage:true})
out('finance',{posts,stage:fin.caseData.stageStatus.finance,verified:fin.caseData.stageVerification?.finance,msg:fin.result.message})
await page.goto('http://audit.local/accept')
const a=make({invoices,items,stageStatus:{oa:'skipped',procurement:'done',asset:'done',acceptance:'pending',finance:'pending'}})
await page.setContent('<h2>采购验收入库</h2><label for="d">验收时间</label><input id="d"><button type="button" onclick="document.querySelector(\'a\').style.display=\'inline\'">提交验收</button><a href="/notice" target="_blank" style="display:none">打印办结通知书</a>')
const acc=await orch.advanceCase(a.id,{forceSubmitCurrentStage:true})
out('accept',{posts,stage:acc.caseData.stageStatus.acceptance,msg:acc.result.message})
await page.goto('http://audit.local/asset')
const b=make({invoices,items,stageStatus:{oa:'skipped',procurement:'done',asset:'pending',acceptance:'pending',finance:'pending'}})
const html='<h1>低值耐用品登记</h1><table>'+['台件','资产名称','单价','金额','发票号'].map(t=>'<tr><td>'+t+'</td><td><input></td></tr>').join('')+'</table><button type="button" onclick="fetch(\'/api/save-draft\',{method:\'POST\'}).then(()=>document.body.append(\'保存成功\'))">提交入库</button>'
await page.setContent(html)
const asset=await orch.advanceCase(b.id,{forceSubmitCurrentStage:true})
out('asset',{posts,stage:asset.caseData.stageStatus.asset,real:asset.caseData.assetEntryNos,saved:asset.caseData.assetCompletedItems,msg:asset.result.message})
const d=make({invoices,items,stageStatus:{oa:'skipped',procurement:'done',asset:'pending',acceptance:'pending',finance:'pending'}})
const exp=session.exportVerifiedPdf.bind(session)
session.exportVerifiedPdf=async()=>({ok:false,validation:{reason:'模拟归档失败'}})
for(const i of [1,2]){
await page.setContent(html.replace('save-draft','asset-entry').replace('保存成功','入库成功，入库单号：DD202612290'+i))
const ar=await orch.advanceCase(d.id,{forceSubmitCurrentStage:true})
out('asset-retry',{posts,stage:ar.caseData.stageStatus.asset,numbers:ar.caseData.assetEntryNos,done:ar.caseData.assetCompletedItems,msg:ar.result.message})}
session.exportVerifiedPdf=exp
await page.goto('http://audit.local/procurement')
const e=make()
await page.setContent('<div class="el-form-item"><label>项目名称</label><input id="query"></div><form onsubmit="return false"><input id="real" placeholder="项目名称"><input placeholder="经费来源"><input placeholder="申购理由"><input placeholder="供应商"><input placeholder="项目用途"><input type="file" name="导入Excel"><button type="button" onclick="document.querySelector(\'tbody\').innerHTML=\'&lt;tr&gt;&lt;td&gt;教学仪器采购甲项目 202612000002&lt;/td&gt;&lt;/tr&gt;\'">提交申请</button><table><tbody></tbody></table></form>')
const pr=await orch.advanceCase(e.id)
out('mixed filter',{posts,stage:pr.caseData.stageStatus.procurement,query:await page.locator('#query').inputValue(),real:await page.locator('#real').inputValue(),msg:pr.result.message})
}finally{await session.close()}
