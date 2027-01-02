# 调度中心（dsh-dispatch-center /center）

DSH 会话模式「**调度中心**」（预设 id `dispatcher`，roster order 5）：把一个会话变成
**任务派发中枢** —— 目标先拆成可验收的任务，再通过「模型调度」插件
[`dsh-dispatch-center`](../README.md) 的 `dispatch_model` 派给合适的模型/子代理执行，
最后由本会话汇总、复核、交付。

本目录是 `dsh-dispatch-center` 包的 `center` 子路径（`exports["./center"]`，
见 [`../package.json`](../package.json)），不再单独发包：一个 `link:` 依赖、
一个 bundle 项、一份 [`cordis.patch.yml`](../cordis.patch.yml) 同时挂 Host 层的
`dispatch` 行与预设的 `dispatcher` 行。

## 它做什么

| 关注点 | 行为 |
| --- | --- |
| 派发通路 | 只有 `dispatch_model` 一条：`dispatch_catalog` 查路由 → `dispatch_model` 派单；长任务后台派发 → `job_list`/`job_output` 收结果 |
| 不干重活 | 主任务不自己写代码/改文件/跑构建；只做读证、核对、汇总 |
| 并行 | 互不依赖的任务同轮多发或 `run_in_background`；有真实依赖才串行 |
| 权限授予 | worker 的工具轮解析的是本会话可见工具，按任务给 `read` / `write` / `full` |
| 记账 | `todo_write` 当任务板（任务、派给谁、状态、验收结论） |
| 拍板 | 路线、预算、不可逆操作用 `ask_user_question` 问一次 |

## 硬规矩（写进预设，不靠临场发挥）

- **并发**：互不依赖的任务并行，有真实依赖才串行；同轮最多 2 个任务在跑，超过就排队，等前一批有任务回来再发。后台作业也算在跑。
- **超时**：单次默认 120 秒；预计或实测超过 300 秒必须走后台作业，结果用作业列表（`job_list` / `job_output`）收，不轮询、不 sleep。
- **失败四档**：路由不可用 → 换同模型的其他站点重派一次；超时 → 不自动重试、问用户；结果不可用 → 把失败原因回灌重派一次；同一任务累计 3 次失败 → 停手，把全部错误原文一次性报给用户。
- **停下线**：反馈轮次最多 3 轮；累计派发（含重派与后台作业）超过 20 次先问用户。
- **权限**：子代理默认只读（`read`）；确实要动手才给 `write`，需要全量才给 `full`。
- **汇总与收尾**：先在最后一条记录之前用 `center_status` 对账，把本轮遗漏的记录与验收补齐（此时本轮指针仍有效）；再对最后一条任务记录传 `final:true` 关闭本轮（记录与 `_plan.md` 都写成功后清理本轮指针，下一轮自动开新目录），成功后再用 `center_status` 只读复核；仍有缺口就如实报告，不要用新一轮记录补写旧轮。全部任务结束后由本会话自己写汇总，不再派发；先结论后证据位置，注明哪段来自哪个路由、哪段是本会话自己核实的。用户确认结论后，问一次是否删除账本目录；默认保留，保留时报体积与文件数。

## 它不是安全沙箱

这套模式不是安全沙箱。预设 YAML 与插件运行时代码都能执行宿主代码；`read` / `write` / `full` 只约束 worker 能调用哪些工具（还要与号池的白名单池取交集），不隔离文件系统、命令执行或网络，也不保证模型一定听话。需要强隔离时不要拿它当边界。

## 为什么不挂 delegation 组

本模式**有意不装** `tool-subagent` / `tool-subagent-fork` / `tool-workflow`：
派发只留一条通路，避免模型在 `subagent` 与 `dispatch_model` 之间摇摆。
`dispatch_*` 工具由 Host 层的 `dispatch` 行注册，任何会话都可见，预设里不重复挂载
（重复挂载会二次注册工具与 UI 端口）。

## 为什么保留 bash / fs / write

`dispatch_model` 的 worker 工具轮按**本会话可见工具**解析
（包根 `index.js`: `ctx.tools.schemas(exec?.agent)`）。
预设若裁掉写工具，worker 就永远拿不到 `write` / `full`，派出去也只能看不能改。

## 结构

- `index.js` — 调度中心的运行时代码入口（包根 `package.json` 的 `exports["./center"]`
  指向它），由预设 `plugins` 列表里的 `dispatch-center-runtime` 行装载。`apply` 注册
  `center_prepare`、`center_validate`、`center_record` 与 `center_status`。
- `lib/` — 账本写入（`ledger.js`）、本轮目录（`run-dir.js`）、派发单校验与渲染
  （`plan.js`）、能力清单渲染与采集（`capability.js`）、调度插件数据源加载
  （`dispatch-deps.js`）与工具定义（`center-prepare.js`、`center-validate.js`、
  `center-record.js`、`center-status.js`）。
- `../cordis.patch.yml` — 包根那一份 loader 文件里，除了 Host 层的 `dispatch` 行，
  还 `insert` 一条 `@deepseek-ai/dsh-agent-preset` 声明 `preset-dispatcher`，row id 与
  预设 id 都是新的，不覆盖官方 `standard` / `ptc` / `minimal` / `cordis`。预设的
  `plugins` 列表最前面多了一条**同包自引用的插件行**（`id: dispatch-center-runtime` /
  `name: 'dsh-dispatch-center/center'`），调度中心的运行时代码就从这里装进该会话的作用域。

## 账本与 center_prepare

`center_prepare({ goal, constraints, workspace? })` 是建账入口：

- 账本根：`DSH_DISPATCH_CENTER_DIR` 覆盖，默认 `<workspace>/.dispatch-center`；
  只有工具真正写盘时才创建目录。
- `总指挥.md`：目标与约束按用户原话写入；重写前旧版本改名为
  `总指挥.md.bak-YYYYMMDD-HHmmss`，同一秒重复写追加 `-2`、`-3`。
- `能力清单.md`：快照，直接覆盖。列出可派发路由（星级、速度原值/毫秒/采样时间，
  超过 24 小时标陈旧）、`full` 预设实际解析出的工具分组、调度约束四项；
  读不到号池数据时写明「速度/星级数据不可用：<原因>」，不抛错。
- 本会话自己的模型（provider+model 相同）从候选路由里剔除；取不到模型时写明
  「未能确定本会话模型，候选未剔除」，不假剔除。

## 派发单与 center_validate

`center_validate({ plan, workspace? })` 是派发前的机械闸门。`plan` 传 JSON 对象或
JSON 文本，形状：

```json
{ "tasks": [ { "id": "T1", "goal": "…", "context": "…",
  "route": { "provider": "…", "model": "…" }, "tools": "read",
  "acceptance": "…", "output_format": "…", "depends_on": [] } ] }
```

- 校验项：任务数 ≤ 6；必填字段齐全（`id`/`goal`/`context`/`route`/`tools`/
  `acceptance`/`output_format`，`depends_on` 可省）；`route` 在可用候选里且不是本会话
  自己的模型；`tools` 在本会话真的解析得出工具；`depends_on` 指向存在的任务且不成环；
  显式写的并发需求不超过中心上限 2。
- **候选路由与工具可见性现场重算**（同 `center_prepare` 的数据源），不读旧的
  `能力清单.md`：派发单校验发生在准备之后，号池和可见工具可能已经变了。
- 合格：写 `runs/<yyyymmdd-hhmm>/派发单.md`（含原文 JSON），并在账本顶层覆盖一份
  `派发单.md`；本轮目录名记在 `runs/.current-run.json`，后续记账/对账复用同一目录。
- 不合格：返回逐条 `{ task, field, code, message }`，可直接回灌模型重写。第一次
  不合格 `next: "rewrite"`；同一轮第二次仍不合格 `next: "ask-user"`，返回里带两轮
  原因供用户拍板。轮次状态写在 `runs/<本轮>/校验状态.json`，重启不丢。
- 校验**不派发、不改既有记录**：它只写派发单与本轮校验状态两个文件。

## 单任务落账与 center_record

`center_record({ task_id, request, reply, usage, elapsed_ms, finish_reason,
tools_used, tools_missing, acceptance, overall_conclusion?, final?, workspace? })`
把某个任务这一趟真正发生的事写进本轮账本，不靠记忆。

- 记录文件：`runs/<本轮>/<任务标识>-记录.md`；同一任务再次记录（重试、补记）写成
  `<任务标识>-记录-2.md`、`-3.md`，**只增不改**，不覆盖也不触碰别的任务记录。
- 正文字段固定：派发单里该任务原文（按 `派发单.md` 的原文 JSON 摘录）、实际请求参数、
  完整回复、usage、`elapsed_ms`、`finish_reason`、`tools_used`（模型实际做了）与
  `tools_missing`（请求了但工具没给到）分两栏、验收结论。
- 验收结论允许写「未通过」：记录正文固定落 `**判定：通过 / 未通过 / 待判定**`，
  后面跟验收原文；不强迫只写通过。
- 截断阈值：单个正文块超过 **8000 字**（`RECORD_BODY_LIMIT`）就截断，保留前 8000 字，
  记录里写「截断位置：第 8001 字（原长 N 字）」与「全文另存」路径；全文写到
  `runs/<本轮>/全文/<任务标识>-全文.md`（重记时 `-2`、`-3` 同序号）。
- 整轮汇总：写 `runs/<本轮>/_plan.md`，含 `## 派发单摘要`（任务/目标/路由/工具/依赖）
  与 `## 总体结论`。总体结论优先级：`overall_conclusion` 参数 > `final: true` 时自动
  汇总 > 派发单全部任务都有记录时由最后一条记录自动收口 > 否则写「尚未收口」进度。
- 派发单缺失或解析失败时记录仍写，`_plan.md` 明确写「派发单不可用」，不假装对账通过。

## 对账与 center_status

`center_status({ workspace? })` 是**只读**对账：拿派发单当唯一基准，把这一轮的缺口摊开，
一个字节都不写（不建目录、不写、不改、不删、不重命名），同一状态连续调用两次结果完全一致。

- 基准优先级：本轮派发单 `runs/<本轮>/派发单.md`；本轮目录缺失/指针失效，或本轮目录已建但
  还没有有效派发单时，退到账本顶层 `派发单.md`，并在说明里点明「可能来自上一轮」；两处都
  没有时返回 `baseline: "none"`，按「无基准可对账」返回，不报错。
- 回退到顶层派发单时，记录按与顶层派发单逐字节相同的历史轮次目录收集（找不到对应轮次就不拿
  本轮记录混算），不会把上一轮已完成任务误报成缺口。
- 派发单文件存在但解析失败（缺 JSON 围栏、JSON 损坏，或是合法 JSON 但不是含非空 tasks 数组
  的对象）不算有效基准：写入告警后改用账本顶层派发单；两处都坏时返回 `baseline: "none"`
  与「无法解析」说明，而不是「0 个任务、0 缺口」。
  原文围栏只认独占一行的最后一个 `## 派发单原文（JSON）` 标题，任务正文里引用的同名示例不会抢先命中。
- 本轮目录用只读方式解析（`readRunDir`）：只读 `runs/.current-run.json`，指针缺失、损坏或
  目录已被删时取 `runs/` 下最新一个轮次目录；**绝不创建目录、绝不回写指针**。
- 三类缺口：
  1. **派了但没记录**：派发单里有这个任务，账本里没有它的记录文件。
  2. **记了没验收**：有记录，但最新一条记录的「判定」后面没有验收原文；写了「未通过」
     也算验过，不再进这一类。
  3. **单里有但从没派发**：没有记录，且派发单自己标了「还没派」。判据来自计划级
     `dispatched_tasks`（名单外的任务=未派发）或任务级 `dispatched` / `started` /
     `dispatch` / `status` 等字段（`pending`、`未派发`、`未开始`、`排队中` 算未派发）。
     派发单是严格 JSON 契约、标准字段里没有派发标记；一个可用的标记都没有时，这一类
     **判据不可用**：不列、在 `notes` 与输出里写明，无记录的任务全部计入第 1 类
     —— 宁可把缺口报重，也不瞎猜哪些任务根本没派。
- 进度：任务总数 / 有记录数 / 已完成数（有记录且验收原文非空）/ 缺口数；全部完成且无缺口时
  `complete: true`。
- 账本情况：文件数、总字节、`runs/` 下轮次目录数、备份是否存在（`*.bak-<时间戳>`，票 06
  收尾报体积与文件数时直接用这里的数字）。
- 空账本返回 `baseline: "none"` 与「无基准可对账」；本轮目录不存在但顶层有派发单时，
  按顶层基准把无记录任务全列为缺口，都不抛错。

## 安装与验证

```bash
# 已安装（profile: desktop）；一个包同时挂了 dispatch 与调度中心
#   dependencies: "dsh-dispatch-center": "link:<仓库根绝对路径>"
#   dsh.profile.bundles: 末尾追加 "dsh-dispatch-center"
```

装法（插件管理器）：`plugin_manager` → `action: install_bundle` → `target` 传**仓库根**
绝对路径；一个包即可挂载 Host 层与调度中心，不需要再单独安装其他包。

验证要点：

1. `plugin_manager list_plugins` 应出现 `include:preset-dispatcher`，`fiberPhase: active`。
2. Host `Config` inspect 的 `listConfigs`（`name: @deepseek-ai/dsh-agent-preset`）
   应多出 `include:preset-dispatcher`。
3. 新建会话时模式列表出现「调度中心」；**现有会话不会自动切换**，旧会话保留启动时的组合。

## 改这个模式

改 `cordis.patch.yml` 后重装一次（`install_bundle` 同一 target 即可热应用），
再用**新会话**验收 —— 已开的会话绑定的是它启动时的预设修订。
