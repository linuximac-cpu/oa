# OA 引擎审计结论与修复待办

审计基线为 [linuximac-cpu/oa v1.2.0 · 548bfa6](https://github.com/linuximac-cpu/oa/commit/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb)。结论、行号和测试结果均对应这一版本。

> **结论　需要升级底层引擎。** 当前版本能完成仓库模拟的主流程，仍可能在未提交时显示已送审、归档其他单据，甚至在重抓 PDF 时触发待办提交。建议先隔离会改变审批结果的操作，再修复状态与归档。现有规则、模板和浏览器驱动可以保留。

## 01　审计结论

| 现场问题 | 修复程度 | 仍能出现的偏差 |
|---|---|---|
| 会签后仍显示旧人，需手动进入已发事项 | 部分修复 | 空节点可连过，读取新行失败时旧值留在数据库。手动打开列表会让下一轮走快速检查。 |
| 归档 PDF 异常 | 部分修复 | 能拦截典型灰屏和短文本。错单、列表、录入页仍能通过质检，可能缺意见或带工具栏。 |
| 只填搜索框却显示等领导审批 | 部分修复 | 单搜索框回归通过。多条件筛选和同名前缀旧记录可同时绕过表单、提交两处判断。 |
| 视觉自愈、纠偏沉淀与状态跟随 | 机制有效，覆盖不足 | 有回放和纠偏。缺少独立验证时，无效动作也能被记为成功并复用。 |
| 截图所示两次“打印” | 仅有条件兼容 | 正确标签结构下可选中三项。直接复用打印页会跳过设置，共用长标签容器时可能零勾选仍打印。 |

### 建议立即采取的措施

1. 暂停无人值守补发和批量重抓。对争议单先在各来源系统按业务编号核实，保留旧文件和操作日志。**“重抓 PDF”和“核验/补发”目前都可能触发写操作。**
2. 对已送审但本地证据不足的记录，只做对账。对未核实的 PDF 暂停转交财务。不要通过切换提交等级来规避问题，资产环节有独立的控制流缺陷。

**证据范围**　审阅了从 v1.0.0 到 v1.2.0 的 11 次提交。原有 20 项测试全部通过，另以合成页面观察了 14 个场景。审计未连接校园系统或真实模型，缺少异常 PDF 原件、现场 DOM 和运行日志，尚不能确定现场异常的唯一原因。

## 修复待办

完成一项后，勾选对应条目，并在该项验收标准下补充修复提交和回归结果。优先处理 P0 中可能操作其他单据的路径。下文的 O1、D1、P1 等编号对应[附录中的仿真场景](#cases)，与任务优先级分开编号。

- [x] **P0** [01　分离只读核验、重抓 PDF 与回流提交](#task-01)
- [x] **P0** [02　将窗口、列表行和导出文档绑定到同一事项](#task-02)
- [x] **P0** [03　防止并发覆盖和重复提交](#task-03)
- [x] **P0** [04　同步 OA 当前节点，分开记录审批和归档结果](#task-04)
- [x] **P0** [05　按现场流程执行两次打印并校验归档内容](#task-05)
- [x] **P0** [06　凭本次申请的送审结果更新采购状态](#task-06)
- [x] **P0** [07　阻止资产、验收与财务在缺少凭证时误报完成](#task-07)
- [x] **P1** [08　用业务结果验证视觉自愈、回放和人工示范](#task-08)
- [x] **P1** [09　保留核验依据并保护历史归档](#task-09)
- [x] **P2** [10　补齐回归用例，分阶段上线](#task-10)

## 02　代码结构与迭代脉络

### 从点击按钮到写回状态

**界面与进程通信**　`src/App.tsx` 76–125、328–386 调用 `window.oaApi`，收到 `case_updated` 后重新读取事项。`electron/preload.ts` 暴露接口，`electron/main.ts` 66–88、162–241 初始化服务，分派推进、巡检、重抓。`CasesBoardPage.tsx` 根据已存值显示进度，`InteractionPanel.tsx` 处理确认、示范与人工介入。

**计划与执行**　`packages/core/workflow.ts` 的 `computeWorkflowPlan` 174–295 按经费、物品和金额决定路线。`ruleEngine.ts` 的 `evaluateWorkflowWithRules` 83–190 叠加规则及强制确认策略。`WorkflowOrchestrator.advanceCase` 728–998 取指定或首个未完成环节，执行一次后按返回值写库。常规推进一次处理一个环节，后台巡检另行调度。

**落地与复用**　`electron/store/localDb.ts` 397–419 克隆并整条保存事项，另存规则、字段映射和点击经验。`archiveManager.ts` 负责模板与附件。`packages/core` 中 Excel、DOCX 生成器和发票解析器提供材料，`pdfUtils.ts` 检查 PDF。规则、字段映射、页面操作经验各自生效，任一命中均不能证明已送审。

### 历史版本怎样形成当前行为

| 提交与版本 | 关键演进 |
|---|---|
| `00ded7b` 至 `5253260` · 1.0.0–1.0.3 | 建立桌面流程与规则引擎，补充统一登录、窗口评分、附件、OA 发送前核对与多人选人。 |
| `e14498b`、`fe6a82d` · 1.0.4–1.0.5 | 容忍发送后弹窗关闭，加入自动巡检、回流加签、重开与断点恢复。关闭窗口开始承担部分成功判断。 |
| `06ba2af`、`e24aa30` · 1.0.6–1.0.7 | 修正组织树搜索、叠层选人和跨框架遮挡。主要解决点中正确控件的问题。 |
| `1c736fd` · 1.1.0 | 加入模型读屏、经验回放和人工示范。旧采购流程忽略提交返回值，旧回流流程按预设人反写。 |
| `548bfa6` · 1.2.0 | 新增部分操作后验证、空节点循环、打印设置和 PDF 文本检查。视觉引擎与经验存储沿用上一版，覆盖情况见第 7 节。 |

**定位说明**　以下 `playbooks/index.ts`、`orchestrator.ts`、`pageAgent.ts`、`sessionManager.ts` 和 `visualRescueAgent.ts` 都位于 `electron/engine/`。行号固定在上述提交。

## 03　会签已过，为什么界面还在等

### 为什么旧会签人仍显示在看板上

**历史根因**　1.1.0 的 `playbooks/index.ts` 527–583 从会签人开始组装 `nextPreferred`。即便弹窗直接关闭，也取前 3 人当作当前待办人。1261–1269、1322–1332 处理回流即返回，未在同一轮重新读取已发进度。旧列表导航 258–261 连发鼠标事件再点击，可能把悬停菜单关掉。

**现版改进**　`PageAgent.handleSeeyonBranchOrPersonDialog` 1026–1046、1284–1290、1397–1429 记录处理节点与是否选空。`handleReturnedOaTodoPopup` 751–801 将直接关窗或末节点为空的处理人返回为 `undefined`。`pollOaApprovalAndExport` 1792–1865 最多循环 5 轮，空节点等待约 1.1 秒再查，循环后统一核对已发列表。已有待办弹窗另有前置处理分支。

**残留根因**　`playbooks/index.ts` 1850–1886 清空了局部变量，未定义值无法区分“清除旧人”和“此次未知”。`orchestrator.ts` 824–831、1042–1047 仅在值为真时更新。`runOaPlaybook` 888、956 还会直接回退旧人。`CasesBoardPage.tsx` 93、251–253、481–547 继续呈现旧人、旧说明和旧核验摘要。O1 实测日志已称“等待下一节点同步”，库中仍为旧会签岗。

### 手动进已发事项为何有用

`isOaSentListVisible` 347–360 要求同一 frame 内出现“已发事项”“当前待办人”及“发起时间/标题”。菜单在外层、内容在子框架时可能漏判。`inspectOaSentList` 383–465 已改用原生 hover，但直点返回成功就可能跳过悬停。已有列表只等 550 毫秒，刷新未确认，表头先出也会开始扫行。O3 的目标行延后 1.4 秒，首次保留旧人，下一轮才读到新人。

手动切入后，若没有先处理回流，1757–1789 会先查可见列表，避开回首页、找待办和再导航。默认每分钟检查，启动约 6 秒首查，只有 OA 或采购处于 `awaiting_approval` 才会触发（`orchestrator.ts` 151–176）。**手动打开有助于页面就绪，源码没有专门监听这次手动点击的完成事件。**

### 已办结与已归档混在一起

快查和常规路径在 PDF 失败时都返回 `approved:false`（1763–1776、1901–1915）。后台 1064–1087 仅挂错误卡，维持等审批。手动推进 843–854、973–982 则置为错误。重抓按钮只在 `done` 下显示（看板 440–477），导致提示与可操作入口不一致。

## 04　打印页与 PDF 归档

### 现场路径与测试路径不同

**截图路径**　已发事项 → 打开本单“已结束”详情 → 第一次“打印” → `/seeyon/common/print/printForm.jsp` 工具栏 → 只勾选 **正文、原协同意见、处理人意见区** → 点击页面左上第二次“打印”。截图中三项已选，其余六项未选，能看到红色传阅单和处理人意见区。地址栏未见 `affairId`。截图不能确定 DOM、默认值、翻页方式或第二次点击究竟调用什么。

**仓库测试**　`tests/e2e-playwright-portal.test.ts` 2468–2536、2602–2635 用详情页内的“打印设置”对话框，勾选“表单、正文、处理意见”，点“确定”才打开打印页。它验证了这一分支的加载遮罩和文本，未覆盖截图工具栏。1.1.0 的 `playbooks/index.ts` 1379 直接打印，当前版本已增加以下保护，但不能保证文档正确。

### 现版的四处失效点

1. **窗口可能选错。** `exportOaFinishedPdf` 1493–1522 先全局找 URL 含 print 的窗口，`affairId` 只进 1661 的摘要。若需点击，通用“打印表单 / 查看详情”排在项目关键词前，未限定命中行。`SessionManager.findBestWindow` 805–909 单 URL 命中加 45 分，阈值仅 40。D1 证实乙单被写进甲单目录。
2. **设置步骤可跳过。** 1524–1570 仅当未找到打印页，且详情页与主窗口不同、地址不含 print 时才点打印并找设置。已开、直接到达或迟到的工具栏可能未经处理。1573–1623 允许任意新窗口作为成功信号，最后还可回退详情页或主页面。
3. **选项没有精确回读。** `handleSeeyonPrintSettingsDialog`（`pageAgent.ts` 1771–1872）先扫其他窗口，用“意见”泛匹配，依赖 label 或父节点不超过 24 字。既不清除额外勾选，也不核对三项最终集合。D2 独立 label 成功，D3 共用长父容器时零勾选仍触发了“打印”。
4. **质检只证明有部分文字。** `sessionManager.ts` 1025–1188、1194–1301 等遮罩并用 CDP 打印当前页。首次未就绪且仍有遮罩才立即拦截，重试后未重新强制就绪。`pdfUtils.ts` 65–94、120–224 只取前五页，OA 最低 1200 字节、12 个非空白字符，任一关键词即可放行，包括“请示”“同意”。文本层也无法证明版面正常、意见齐全。

## 05　采购只填搜索框为何仍显示送审

### 历史路径与现版边界

1.1.0 的 `runProcurementPlaybook` 1399–1440 允许未跳转时沿用原页。旧 `PageAgent.clickByTexts` 398–430 可模糊命中“提交时间”中的 span。旧 `playbooks/index.ts` 1590–1614 未消费 `clickOrRescue` 的结果，追踪号为空仍返回等待审批。**这条无条件成功路径已修。**

现版 `runProcurementPlaybook` 2138–2272 检查页面、尝试进入与选择类别，未进入表单会阻断。`pageAgent.ts` 453–520 排除表头和部分非动作名词。原测试 2643–2940 对单一搜索框、表头、入口受阻、模拟模型纠偏及成功追踪号均有断言。下列反例解释了为何仍需整改。

### 申请表识别、填报与提交验证的缺口

**进入申请页**　`isProcurementApplyFormPage` 1935–1979 把整份 frame 的业务关键词与控件数相加。两个普通控件加两个标签即可通过，列表保护限于控件少于两个。`PageAgent.fillByLabels` 85–121、159–220 对表格或显式标签给予豁免，筛选栏若采用相同表单组件就可能被写入。入口弹窗 2083–2095 选中档位或类别之一便可点确认，没有回读两项。

**填报与导入**　2324–2408、2441–2448 没有逐项核对上传结果。数量统计含 Excel、审核人和 AI 日志。`uploadFiles` 364–407 在文件选择后即返回成功，不能证明系统解析明细。人工确认可绕过静默策略中的必填和警告检查，仍受前面的数量判断约束。

**提交与巡检**　`verifyProcurementSubmitted` 2483–2536 用项目前 8 字找首行。行有 12 位追踪号或“准备中”等字样即可通过，成功提示也可单独通过。未比较点击前状态、未绑定本次请求。2550–2579、`orchestrator.ts` 939–941 因此写入等待审批及已核验摘要。P1 用两项筛选、旧行“准备中”和无效提交按钮，复现了默认 L2 的误判。

`pollProcurementApprovalAndExport` 2605–2654 对每一行先试编号再试前缀，旧行可抢先命中。有驳回或撤回仍走审批中分支。2657–2706 即便打印失败也允许导出原页。P2 中甲单已驳回，程序取了乙单“已通过”的追踪号，并把项目列表存成申请表。

## 06　五个环节的状态跟随

> 共同缺口在于执行结果与业务结果没有一一对应。`stageVerification` 仅有布尔值、摘要、时间（`packages/core/schema.ts` 519–532），无法说明哪张单、哪次提交、哪项证据支持当前状态。

### 逐环节核验矩阵

| 环节 | 当前实际判断与分支 | 应作为推进依据的事实 |
|---|---|---|
| OA 发出与回流 | `runOaPlaybook` 1311–1465 无显式报错即可发出，只有弹窗关闭才尝试查已发，可回退预设副职。加签分支 693–723 忽略补救与选人结果。 | 同一流程的已发行、节点变化及待办人。关窗只触发回查。 |
| 采购 | 2483–2586 有提交检查，但旧行或孤立提示可通过。2605–2654 缺少驳回、撤回的状态迁移。 | 本次请求被接受，来源系统有唯一申请编号和对应送审状态。 |
| 资产 | `runAssetPlaybook` 2904–2999 在不允许静默且未确认时跳过整个提交块，仍抓取当前页并返回完成。允许提交时“入库单号”标签也可命中。 | 每条物资对应的实际入库记录、单号、金额和凭证。A1 设 L3，零点击、零单号却完成。 |
| 验收 | `runAcceptancePlaybook` 3154–3167 把“办结通知书”字样当成功。3213–3264 忽略打印结果，回退原页。 | 项目验收状态变化、对应通知书编号或可核实正文。C1 两个按钮都无效果仍完成。 |
| 财务 | `runFinancePlaybook` 3369–3375 提交前取编号，3442–3449 查验无验证且忽略返回值。3537–3578 无报错或关窗就可完成。 | 查验与绑定成功、附件清单一致、正式提交后本单回执和状态。F1 点空按钮后仍显示成功。 |

### 为什么后续不会自动纠正

`startApprovalPolling` 与 `pollAllWaitingApprovals` 只覆盖 OA、采购的等待审批态。资产、验收和财务记录成 `done` 后，定时器不再回查。`advanceCase` 768–775 跳过完成环节，可能直接进入下一步。若业务只要求“正式提交”，界面应显示“已提交”，不能将其扩大为“已报销”或“已支付”。

**材料传递风险**　`archiveManager.ts` 47–67、125–155 与 `fileNaming.ts` 82–115 按项目和种类命名、覆盖。资产循环 2982–2985 对同类条目反复替换，可能只留最后一份。`workflow.ts` 325–350 和财务流程 3465–3477 随后使用附件元数据计页、上传。

## 07　视觉自愈与纠偏沉淀

### 哪些部分真正有效

`PageAgent.rescueOrReplayUi` → `VisualRescueAgent.rescueOrReplay`（821–1103）先检查开关，按场景检索历史步骤，失败再判断敏感页和模型配置。可用时对候选控件做遮挡检查、编号截屏，经 `QwenClient.planNextVisualUiAction`（`electron/llm/qwenClient.ts` 749–879）规划动作，默认最多 6 轮，每轮最多 3 个动作。无密钥可回放已有经验，无法新做云端读屏。关闭视觉功能会连回放一起跳过。

`localDb.ts` 518–584 按系统、意图、页面签名覆写，连续失败两次停用。仓库仿真测试 2026–2321、2823–2934 证明了编号图传入模拟模型、零调用回放、改版纠偏与经验落库。没有真实模型调用证据，无法据此判断现场是否启用、接口是否可用或模型成功率。

### 为什么无效操作仍会沉淀

- **触发点有限。** 对 `playbooks/index.ts` 做语法树统计，9 处 `actAndVerifyOrRescue` 调用中 8 处传入 `verify`。另有 12 处直接自愈调用，只有 6 处传了 `verifySuccess`，不计封装内部转发。页面跳转、选人和附件还有直接调用。回调存在也可能只检查“没有报错”。
- **验证可省略。** `actAndVerifyOrRescue` 164–241 点击成功且无验证器即返回，指定时可因关窗直接通过。`visualRescueAgent.ts` 902–928、962–998、1066–1092 可根据关窗或模型 `done` 保存。V1 模拟误判后，无效按钮被记住并回放。V2 对同一动作强制校验失败，未写入经验。
- **回放可能用错场景。** 687–800 仅优先相同签名，仍会尝试异签名，关窗分支可先于自定义校验返回。`localDb.ts` 543 覆写时可能继承旧提示。`recordUserDemonstration` 1260–1292 录到点击即存。通用 `manual_rescue` 意图未必对应实际调用的意图。
- **敏感页面保护需统一。** 主流程 870 在回放后、进入模型循环前检查一次。多轮跳转后缺少每轮截屏前复查。表单补位 `pageAgent.ts` 2556–2639、2850–2867 使用另一套 URL 判断。建议全路径统一检查并脱敏，此处没有证据表明现场发生信息外发。

## 08　优先级 P0　先阻断错单与误提交

<a name="task-01"></a>

### 01　分离只读核验、重抓 PDF 与回流提交

[orchestrator.ts L1179–1232](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/orchestrator.ts#L1179-L1232) · [playbooks/index.ts L1705–1736](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L1705-L1736) · [CasesBoardPage.tsx L550–575](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/src/pages/CasesBoardPage.tsx#L550-L575)

**定位**　`reexportStagePdf`（`orchestrator.ts` 1179–1232）调用 `pollOaApprovalAndExport`。它先查 `method=summary` 等窗口（1705–1736），再进入 `handleReturnedOaTodoPopup`（604–739）执行加签、提交或同意。O2 从已完成的甲单发起重抓，乙单模拟按钮被点击，甲单本地 ID 从 111100 变为 222200。重抓本身返回失败。这是应优先阻断的副作用。

**修改**　独立只读查单、选择已完结文档、重导与回流办理接口。重抓禁止办理待办。看板 550–575 的“核验/补发”传入 `targetStage`，绕过 `advanceCase` 816–921 的仅巡检分支。拆成先查单、明确不存在再由人确认补发。提交结果未知时仅查证。

**验收**　重跑 O2，另开不相干待办、旧预览及两个同名事项。重抓与核验对所有提交、同意、加签按钮的点击数及写请求数均为零，不改错单号。业务提交已受理但回执延迟、断线重启、重复点击，均最多受理一次。

> **修复与回归结果（已验收）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`tests/audit-regressions.test.ts` → `P0-01 [O2]`）。独立 `verifyOaStatusReadOnly` / `reexportOaPdfReadOnly` / `verifyProcurementStatusReadOnly` / `reexportProcurementPdfReadOnly` 与 `case:verify-stage-readonly` IPC，看板拆分「只读核验」与二步确认「确认未发后补发」。实测重抓已完成甲单与只读核验时，同时打开的乙单待办弹窗提交/加签/新建模板点击均为 0，甲单 `oaAffairId`（`111100`）与 `oaSummaryId` 未被窜改。

<a name="task-02"></a>

### 02　将窗口、列表行和导出文档绑定到同一事项

[playbooks/index.ts L482–555](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L482-L555) · [sessionManager.ts L805–909](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/sessionManager.ts#L805-L909) · [sessionManager.ts L933–1019](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/sessionManager.ts#L933-L1019)

**定位**　`inspectOaSentList` 482–555 即使没打开列表也会扫所有 frame。先按标题筛行，再按 HTML 子串找 ID。日期只在多行时尝试，失败回退首行，未命中还能从整页“已通过”等字样推断完结。`SessionManager.clickAndCaptureTargetWindow` 933–1019 可直接接收上下文第一个新窗口。

**修改**　以来源系统、流程实例或申请编号为主键，区分 OA 流程与节点 affairId。已知编号冲突必须拒绝。无稳定编号时用完整标题、发起人、时间、金额等交叉核对并要求唯一。只在命中行内操作，关联打开者与目标详情，再核对业务字段。移除全页判完结和旧窗口兜底。

**验收**　场景 P2 中的甲单识别为驳回。改变排序、前缀、隐藏表格和 iframe 均不改变结果。页面仅有别单已通过、冲突号、两条同名无可区分记录时返回待核实。D1 不得生成或覆盖任何甲单文件。

> **修复与回归结果（已验收）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P0-02 [D1]`、`P0-06 [P2]`）。在 `SessionManager.matchesWindowCriteria` 与 `clickAndCaptureTargetWindow` 强制 `mustMatchAnyContentKeywords`、`rejectConflictingUrlParams` 与 `rowScopeKeys` 行内作用域；`inspectOaSentList` 区分 `summaryId` / `affairId`，移除整页判完结兜底。实测 D1 拒绝已开乙单 `printForm.jsp` 且甲单目录 0 文件写入；两条不可区分同名行返回 `unknown/ambiguous`；P2 甲单稳定识别为 `rejected`。

<a name="task-03"></a>

### 03　防止并发覆盖和重复提交

[orchestrator.ts L728–775](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/orchestrator.ts#L728-L775) · [orchestrator.ts L1001–1039](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/orchestrator.ts#L1001-L1039) · [localDb.ts L397–419](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/store/localDb.ts#L397-L419)

**修改**　对 `advanceCase`、自动巡检、重抓和补发共享事项锁及窗口归属。现在巡检只检查 `runningCases`，没有占用同一锁（1001–1039）。前置记录本次操作编号和提交前快照。按事项版本写入结果，禁止旧快照整条覆盖。超时只读对账，禁止让视觉模型立即再点提交。

**验收**　模拟并发巡检、点击重试、两事项共用浏览器及迟到响应。每张单最多一次提交，旧结果不得覆盖新版本，单项异常不阻塞其余巡检。

> **修复与回归结果（已验收）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P0-03 & P1-09`）。`WorkflowOrchestrator` 新增共享 `caseLocks` 与 `withBrowserLock` 串行队列，`LocalDb` 新增 `CaseData.version` 乐观锁（旧快照 `upsertCase` 抛 `STALE_CASE_VERSION`）与原子 `patchCase`；`actAndVerifyOrRescue` 检测到写请求已发出时禁止唤醒视觉模型重复点击。实测旧快照覆盖被拒、单项巡检抛错不阻塞其余事项。

## 09　优先级 P0　按真实结果推进

<a name="task-04"></a>

### 04　同步 OA 当前节点，分开记录审批和归档结果

[playbooks/index.ts L1757–1915](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L1757-L1915) · [orchestrator.ts L1042–1087](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/orchestrator.ts#L1042-L1087) · [CasesBoardPage.tsx L440–547](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/src/pages/CasesBoardPage.tsx#L440-L547)

**修改**　将“已提交、当前节点、来源审批结果、归档结果”分开记录。回流成功清除旧待办人及过期核验，未查到显示“已推进，待同步”。等待目标列表请求完成、加载指示消失和目标行稳定，支持跨 frame、分页与筛选。每步回读节点标识，节点未变只查询，达到轮次上限后保存断点。后台、手动、重抓共用更新逻辑。

**验收**　O1、O3、O4 加上延时 0.5/2/8 秒和连续 0/1/3/超过 5 个空节点。无需人工打开已发事项，第一轮查到稳定新行后，列表、详情、日志一致。无证据时不显示旧会签人。已办结但 PDF 失败显示“已结束，归档失败”，保留重抓入口，材料未齐不得推进依赖它的步骤。

> **修复与回归结果（已验收）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P0-04 [O1 + O3 + O4]` + 原 `v1.2.0` 连续 3 空节点用例）。分离 `oaApprovalState` / `oaArchiveState` / `oaArchiveError` 并由 `buildOaPollCasePatch` 统一更新；实测 O1 清除旧会签人并置 `pending_sync` 且保留过期核验历史，O3 跨 iframe 延后 1.4s 首轮即读出新人，O4 永久灰屏遮罩置 `oaApprovalState: 'finished'` + `oaArchiveState: 'failed'` + `stageStatus.oa: 'error'`、阻断下游推进并在遮罩清除后通过 `reexportStagePdf` 归档恢复。

<a name="task-05"></a>

### 05　按现场流程执行两次打印并校验归档内容

[playbooks/index.ts L1493–1665](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L1493-L1665) · [pageAgent.ts L1771–1872](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/pageAgent.ts#L1771-L1872) · [sessionManager.ts L1194–1301](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/sessionManager.ts#L1194-L1301) · [pdfUtils.ts L120–224](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/packages/core/pdfUtils.ts#L120-L224)

**修改**　对复用、同页跳转、新窗口、模态框和 iframe 统一判别文档与工具栏。对截图版先等表单稳定，按可访问名称、label、相邻文字等精确定位三项，清除额外勾选并回读集合。等意见内容刷新后触发第二次打印，先确定实际输出目标，再生成或捕获 PDF。旧版设置窗保留独立规则。

**验收**　D1–D3 加上延迟工具栏、已全选、缺一项、按钮无效、意见区折叠及多页长文。三项不齐或选项歧义必须停下。输出含本单标题、可核实的正文片段、两类意见区域及实际已有意见。允许未参与审批的领导栏为空。对比同单手工打印基准，逐页核对分页、乱码、截断、工具栏与遮罩。旧文件校验值在失败时保持不变。

> **修复与回归结果（已验收·仿真全通过，现场二次打印载体待实测确认）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P0-05 [D2 / D3 + 缺项 / 按钮无效 / 多页超 5 页 + NFKC]`、`P0-03 & P1-09`）。`handleSeeyonPrintSettingsDialog` 兼容 `toolbar_9`（独立 `<label>` 与共用长父 `<div>`、反选多余项、精确集合回读及第二次「打印」核验）与 `settings_modal`；`extractPdfText` 默认提取最多 50 页并做 Unicode NFKC 规范化（通过 6 页含康熙部首「项⽬」验证）。旧文件在归档失败时 SHA-256 保持不变。

<a name="task-06"></a>

### 06　凭本次申请的送审结果更新采购状态

[playbooks/index.ts L1935–1979](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L1935-L1979) · [playbooks/index.ts L2483–2579](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L2483-L2579) · [playbooks/index.ts L2605–2706](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L2605-L2706)

**修改**　限定申请表容器，排除查询区和历史表。核实档位、类别、项目、经费及必填项的实际值，读取明细导入结果、行数、总金额。提交前留存列表基线，提交后关联本次回执与准确编号，必要时重新进入“我的采购项目”查证。将草稿、准备中、驳回、撤回、审核中、通过分开处理。

**验收**　原有单搜索框和 P1 的多条件列表均零写入。仅生成草稿号、仅提示成功、历史同名行、上传未解析、网络无响应均不得显示等审批。有效回执与本单送审状态一致才允许推进。重复操作不新增单。

> **修复与回归结果（已验收）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P0-06 [P1 + P2]` + 原 `v1.2.0` 采购三道核验闸门用例）。`PageAgent.fillByLabels` 与 `isProcurementApplyFormPage` 严格隔离带标签的多条件筛选栏与列表页；`handleProcurementEntryChooserDialog` 双组回读确认；`runProcurementPlaybook` 留存提交前基线并核验 POST 回执与本单状态；实测 P1 多条件筛选框零写入且不进等审批，P2 甲单稳定识别为 `rejected` 不偷乙单号且不存列表页。

<a name="task-07"></a>

### 07　阻止资产、验收与财务在缺少凭证时误报完成

[playbooks/index.ts L2904–2999](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L2904-L2999) · [playbooks/index.ts L3154–3265](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L3154-L3265) · [playbooks/index.ts L3537–3578](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L3537-L3578)

**修改**　资产未获提交许可时返回确认卡，按明细核实单号并保存进度。验收核对本单验收结果。财务逐项核实查验、绑定、附件和提交回执。L3 确认只授权操作，不能替代结果检查。

**验收**　A1 保持待确认，未提交时不归档。多条资产的第二条失败后从断点恢复，不重复提交第一条。C1 不得把录入页存为办结通知书。F1 缺少回执时不得显示正式提交成功。

> **修复与回归结果（已验收）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P0-07 [A1 + 多条同类资产断点不重提 + C1 + F1]`）。修复资产缺失的 `else { return needs_submit_confirm }` 控制流并加入 `assetCompletedItems` 按明细落盘断点与分单命名；验收增加提交前后差分校验并禁止回退录入页；财务补齐发票查验、Step 4 上传与正式提交回执核验。实测 A1 停在 `awaiting_submit_confirm`（0 提交/0 归档）、双件同类资产第 2 条失败重试仅提交第 2 条并保留 2 份独立 PDF、C1 与 F1 均拒绝假完成。

## 10　优先级 P1–P2　让修复持续有效

<a name="task-08"></a>

### 08　用业务结果验证视觉自愈、回放和人工示范

[playbooks/index.ts L164–241](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/playbooks/index.ts#L164-L241) · [visualRescueAgent.ts L821–1103](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/engine/visualRescueAgent.ts#L821-L1103) · [localDb.ts L518–584](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/store/localDb.ts#L518-L584)

**修改**　提交类动作必须提供只读验证器。脚本、历史回放、模型和人工示范统一使用同一验证器。将示范先存为候选，真实业务结果成立后才能启用。对跨页面签名、变更布局和含旧提示的经验重新核验。每次页面切换、每轮截图及发往模型前重新检查敏感字段、登录区与子框架，限制截图范围。未知业务结果只读查证。

**验收**　V1 应与 V2 一样拒绝无效经验。正确操作保存一次，换人回放零模型调用，页面改版后旧经验失败并只在新操作有效时替换。模拟模型误判、未配置密钥、关闭开关、意外关窗、重定向登录、子框架出现密码输入框，均不伪造成功，敏感页面无截图外发。真实模型效果另用授权的脱敏测试页验证。

> **修复与回归结果（已验收·仿真全通过）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P1-08 [V1 / V2 + 人工示范候选态 + 多轮中途子框架出现密码框零外发]` + 原 `v1.1.0` 视觉自愈与换人 0 Token 回放用例）。写操作意图缺失 `verifySuccess` 直接拒调模型；V1 模型伪报 `done` 与 V2 验证失败均返回 `ok: false` 且 0 经验入库；人工示范先存 `candidate` 候选态并在验证失败时自动停用；每轮截屏前及表单 AI 补位统一执行跨 frame `isSensitiveAuthPage`，实测第 1 轮点出含 password 子框架后第 2 轮零截图外发。

<a name="task-09"></a>

### 09　保留核验依据并保护历史归档

[schema.ts L519–532](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/packages/core/schema.ts#L519-L532) · [archiveManager.ts L125–155](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/electron/store/archiveManager.ts#L125-L155) · [fileNaming.ts L82–115](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/packages/core/fileNaming.ts#L82-L115)

**修改**　记录业务键、动作类型、尝试编号、提交前后值、证据来源与时间、归档版本和失败原因。作废旧的“已核验”标志时保留历史。按事项 ID、附件种类、明细或入库单号分开存储，先写临时文件，验证成功后原子替换，失败保留上次有效版本。历史单据先只读比对，再由经办人确认差异。

**验收**　同月同简称、两项同类资产、多次重抓、强行中断写入均不丢旧件。材料清单、财务页数和实际上传记录一致。旧版数据库缺证据时显示待核实，不批量重发。日志能定位哪一次动作、哪一条记录及为什么通过，敏感数据留在受控范围。

> **修复与回归结果（已验收）**　修复提交 `bc599d2`，回归用例提交 `fe260e4`（`P0-03 & P1-09`、`P0-07`）。`StageVerificationRecord` 扩展结构化字段及 `history` 轨迹；`ArchiveManager` 实现同月同简称目录按 ID 后缀隔离、临时文件校验后原子 `renameSync` 及 `sha256` / `archiveVersion` / `itemKey` 记录；前端对缺核验凭据的历史记录展示「⚠ 待核实（缺核验凭据）」。实测同月同简称目录隔离、双件同类资产独立归档且失败写入保持旧件 SHA-256 不变且无 `.tmp` 残留。

<a name="task-10"></a>

### 10　补齐回归用例，分阶段上线

[e2e-playwright-portal.test.ts L2468–2635](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/tests/e2e-playwright-portal.test.ts#L2468-L2635) · [e2e-playwright-portal.test.ts L2643–2940](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/tests/e2e-playwright-portal.test.ts#L2643-L2940) · [README.md L61–79](https://github.com/linuximac-cpu/oa/blob/548bfa642a3791ca44b30c6a4ffc9b9fe7a1c2bb/README.md#L61-L79)

**修改**　把附录反例加入独立回归套件，保留仓库原有成功场景。在获得授权的测试环境，用同一张脱敏单对照手工打印与自动归档。先只读并排核对，再小范围启用写操作。更新 README 61–79 中“全覆盖”等表述，写清场景边界。

**验收**　原有 20 项及新增正反例全部按预期通过。验收检查数据库、看板、业务请求计数和文档内容四方一致。任何错单提交、重复送审、错误覆盖、未经验证的完成或错误经验入库，均阻止扩大自动化范围。

> **修复与回归结果（已验收·仓库自动化 28/28 全通过）**　提交 `fe260e4` 新增 `tests/audit-regressions.test.ts`（8 组仿真与单测，覆盖附录全部 14 项场景 O1–O4、D1–D3、P1–P2、A1、C1、F1、V1–V2 及并发/归档/候选态扩展验收），同步修订 `README.md` 并发布 `v1.3.0`。全量验证 `npm run typecheck && npm test && npm run build` 零报错通过（3 个测试文件共 28/28 项全通过，含原有 20 项 + 新增 8 项，耗时 306.6s；Renderer 与 Electron 主进程产物构建通过）。真实校园系统上线按「只读对账 → 手工/自动打印比对 → 小范围写操作」分阶段推进。

> **现场仍需确认**　用脱敏 DOM 验证第二次打印是同页打印样式、打印子框架、新窗口还是文件下载。对比异常 PDF 和同单手工样本，识别工具栏、遮罩、字形映射、缺页或缺意见。截图本身不足以定位唯一机制，不需要收集账号、密码、Cookie 或完整审批材料。

<a name="cases"></a>

## 11　附录　复现记录与证据说明

**基线**　Node.js 24.22.3、Chromium 156、Playwright Core 1.66.1。`npm run typecheck` 通过。`npm test` 两个文件共 20 项通过，耗时 219.36 秒，其中 10 项为 Chromium 仿真。下列 14 个补充观察使用现版引擎与本地合成页面，含对照，不计入原有通过数。这些场景暂未纳入仓库测试，运行 `npm test` 仅覆盖原有用例。

| 编号 | 模拟条件 | 实际观察 |
|---|---|---|
| O1 | 回流提交关窗，已发无目标行 | 本轮已推进，数据库仍是“旧会签岗”。 |
| O2 | 重抓已完成甲单，同时开着乙单详情 | 乙单提交按钮被触发，甲单 ID 改为乙单 ID。 |
| O3 | 表头已到，数据延后 1.4 秒 | 第一轮仍是旧人，行出现后第二轮读到新人。 |
| O4 | 已发显示已结束，打印页永久遮罩 | 正确拦截坏文件，同时出现等审批、待重导、错误卡。 |
| D1 | 已开乙单打印页，要求归档甲单 | 零勾选、零次页面打印，乙单进甲单归档，核验通过。 |
| D2 / D3 | 同样九项，独立标签 / 长父容器 | 两次都报告确认。分别勾选 3 项和 0 项。 |
| P1 | 两个带标签筛选框、导入控件、前缀相同的旧行 | 填入筛选区。按钮仅记点击，无业务请求，仍进入等审批。 |
| P2 | 乙单通过排在甲单驳回之前 | 忽略甲单追踪号，采用乙单号，列表页被当成申请表。 |
| A1 | 资产 L3，未人工确认 | 提交零次，单号为空，录入页归档且已完成。 |
| C1 | 验收页已有通知书按钮，点击无效果 | 录入页存成通知书，已完成。 |
| F1 | 人工确认后，财务按钮只有点击计数 | 无提交回执，仍显示正式提交成功。 |
| V1 / V2 | 模型模拟返回完成，分别省略验证 / 验证失败 | 前者存入无效动作并回放，后者拒绝且经验数为零。 |

### 如何解读观察结果

补充观察调用实际调度、剧本、浏览器、存储或导出函数。P2 替换系统入口，V1/V2 替换模型决策。D1 对真实打印调用只做观察，回读 PDF 时额外做 Unicode NFKC 规范化。样本中的“项⽬”与“项目”视觉相似但编码不同，建议增强匹配前的文本规范化，不能用放宽关键词替代内容核验。

模拟按钮计数代表浏览器触发操作，不能推断真实服务器已受理。以上仿真只使用合成数据。补充回归用例时应继续使用脱敏材料，避免将真实审批单、会话凭据或个人信息提交到仓库。
