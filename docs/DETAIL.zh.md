# 模型派发

模型派发让会话把一段提示词、或一整段多轮对话交给「设置」里配置的任意站点与模型，而不是会话自己正在跑的那条路由；同时提供一个本机页面管理「模型号池」，决定同一个模型优先由哪个站点承接。

## 它做什么

- **`dispatch_catalog`**：列出已配置的服务商路由，以及每条路由对外宣告的模型。
- **`dispatch_model`**：把提示词或对话发给指定路由；`provider` 可省，省略时由号池决定站点。
- **`dispatch_ui_status`**：报告页面地址与号池当前内容。
- **`dispatch_open_ui`**：用默认浏览器打开号池页面。
- **`dispatch_permissions`**：列出档位，以及每个档位在本会话里实际解析到的工具名。
- **Web UI**：`http://127.0.0.1:8791/`，按模型分组管理站点、拖动排序、启停、增删，并修改页面自身设置。

派发都构造一次性请求走 Harness 自带的 LLM 流式服务，因此路由仍然使用设置里的端点、凭据引用、重试策略与模型能力信息；唯一的区别是它不经过本会话的模型选择策略。

## 工具循环与权限档位

`dispatch_model` 可以让工作代理跑一段**有上限的工具循环**，而不是只回一轮。把 `tools`
传成档位名、或一串显式工具名，工作代理就会：调模型 → 收到工具调用 → 真正执行这些工具 →
把结果回灌 → 继续，直到它给出回答或到达 `max_steps`（默认 8，上限 8）。最后一轮一律
不带工具，所以一直想继续调工具的工作代理也必须作答；如果它到最后都没写出文字，返回的是
工具轨迹而不是空回复。

| 档位 | 工作代理能调什么 |
| --- | --- |
| `none` | 什么都不调：一轮纯文本回复，即改造前的行为。 |
| `read` | 只读：`read`、`grep`、`glob`、网页抓取/搜索、状态与后台任务查看。 |
| `write` | 只读之上再加 `write`、`edit`、`apply_patch`、shell 命令与 `job_kill`。 |
| `full` | 本会话能看到的全部工具，但排除本插件自己的派发工具与 `run_code`。 |

- 档位只是**工具白名单**：执行仍然走本会话自己的工具执行器，所以沙箱模式与审批策略才
  决定「被允许的工具实际能做什么」。被拒的调用会作为错误结果回灌给工作代理，循环继续。
- 请求了但本会话看不到的工具会被跳过，并写进 `tools_missing`；`tools_used` 是它真正
  拿到的工具名。
- 每轮的工具调用作为一批交给 `ctx.tools.execute()`，并带上本次派发的 `AbortSignal`，
  所以杀掉后台任务行同样会中止正在跑的工具。
- **DSML 文本兜底**：有些 OpenAI 兼容中转把 DeepSeek 原生 `<|DSML| …>` 工具语法当纯文本回传，而不是结构化的 `tool_calls`。插件会从文本里还原这些调用（`lib/dsml.js`）、把协议标记从回复里剥掉，并按正常路径执行，后台任务行会记一句 `▸ relayed DSML text recovered into tool calls`；这类线路因此仍能跑工具循环，不会把协议原文当回答返回。
- **失败带原因**：失败调用在轨迹里直接标出原因（`▸ read ✗ — unknown tool "read"`），不再只给一个叉；工作代理的系统提示也要求只从给定 schemas 里选工具名，所以模型自造的名字会以错误出现，不会静默耗步。
- **每批重新准入**：每一批工具调用都单独申请 `ctx.tools.resolve()` 准入，批后释放。准入是一次性的；复用同一个会让上一轮还能用的工具在下一轮报 `unknown tool`。
- `dispatch_permissions` 会列出每个档位此刻解析到的确切工具名，是最快的自检方式。

### 派发工具白名单（0.18.0）

设置 `toolAllow`（例如 `["read", "grep", "glob"]`）可限制所有派发可用的工具。通过 `PUT /api/settings` 提交 `toolAllow` 数组，`GET /api/state` 返回保存的名单。插件启动时，配置中的 `toolAllow` 可初始化空名单；若希望重载后仍不限制，也要移除这项初始配置。空数组表示不额外限制。

权限档位（`none`、`read`、`write`、`full`）会与白名单取交集。显式 `tools` 数组若包含可见、非禁用但不在白名单中的工具，整笔派发会被拒绝；不可见工具会跳过，禁用工具始终不会放行。`store.json` 读取失败（非 JSON 损坏的 I/O 错误）时无法确认白名单，派发会被直接拒绝（fail closed），不会当作「没有白名单」放行。会话沙箱和审批规则仍然适用。`dispatch_permissions` 会返回白名单及每个档位的实际工具数；名单非空时，成功派发的结果会包含 `tools_allowlist`。

## 模型介绍

号池页面每个模型分组都带一个 **添加介绍** 按钮。写下的说明（例如「擅长长文写作，
速度中等，不适合实时短问答」）存进 `store.json` 的 `notes`，并在三处被读回：

- 号池页面在模型名下显示三行预览；
- `dispatch_catalog` 把说明作为每个模型的 `note` 一起返回，AI 选线路时能看到每模型适合做什么；
- `dispatch_model` 把说明作为结果的 `model_note`，并在渲染回复的末尾再列一次，调用方复用结果时能看到人工说明。

每个模型最多 2000 字，最多 500 个模型；保存空文本即删除。说明只是参考，不会自行改变路由。

## 号池与优先级

号池按**模型**分组，不按站点分组：同一个模型可以由多条路由承接，组内顺序即优先级。

- 只给 `model` 调 `dispatch_model` 时，从该模型分组自上而下找第一个「已启用」且真正宣告该 model id 的站点。号池条目只是偏好，不是该 provider 认这个 id 的承诺：列表里没有这个 model 的站点会被跳过，列表读不到的站点放到最后兜底。
- 组内没有可用条目（或没有任何启用站点能服务它）时，派发直接失败并列出当前已启用目标，不回退到号池之外的路由。
- 显式给 `provider` 时，永远以它为准。

号池保存在 `~/.dsh/dsh-dispatch/store.json`，启动时读回，顺序不依赖改 profile，所以重启不会丢。

## 在后台任务里看派发

每次派发都会在调用会话里登记一条**后台任务行**（就是后台 `bash` 命令出现的那张表），
走运行时的 `jobs` 服务（`ctx.jobs`）。`job/registered` 与 `job/settled` 事件由宿主自己写，
插件不再手写任何会话事件，所以派发不可能再写坏会话日志。

- 类型 `dispatch`，标签为 `provider / model · 请求前 ~60 字`。
- 等待与流式阶段会推进进度，回复写进任务输出，结束时落 `completed`（耗时毫秒与回复字数）、
  `failed`（错误原文）或 `killed`。
- 杀掉这一行会中止正在进行的请求：任务的 `cancel` 会 abort 同一条挂在模型调用上的 `AbortSignal`。
- 宿主没有组装 `jobs` 服务时派发照常可用，结果里 `job_row` 报 `"no-jobs-service"`，不出现任务行。

旧版本会写一条 `subagent/catalog` 行外加一个带种子的子会话；这条路已经删掉：手写的目录事件
会把会话写坏（子名重复就是硬性 `SessionFormatError`，整个会话拒绝加载），而派发本来也不是
可以被继续推动的子代理。需要能继续对话的子会话时，用 `subagent`。

## 怎么用

```json
{ "model": "gpt-6.2-sol", "prompt": "只回复：pong" }
```

要接着一段对话，就改用 `messages`（最旧的一轮在前）；`content` 既可以是字符串，也可以是 `{ "type": "text", "text": "..." }` 片段。

可选参数：`provider`、`system`、`reasoning_effort`、`temperature`、`max_tokens`、`expect`、`timeout_ms`（默认 120 秒，上限 600 秒），以及 `tools` / `max_steps`——`tools` 取档位名（`none`、`read`、`write`、`full`）或工具名数组，`max_steps`（1–8，默认 8）限制循环轮数；不给 `tools` 就是一轮纯文本。

## 价格等级与测速

- 价格与延迟是**站点**属性，不是模型属性：同一个模型 id 常被不同站点中转，价格与速度差别很大。因此每条站点行各自带一个 1–5 星价格等级（星越多越贵，再点当前星即清除）和一个只读速度框，模型分组头不再放这两样。
- 两张表都以 `provider/model` 为键：`pricing` 是站点 → 1..5，`speed` 是站点 → `{ ms, at }`。键里已经有站点，样本不必也不该再单独存 `provider`。
- 0.15.0 的旧档仍能读：以模型 id 为键的旧行会扇出到该模型的所有站点，等价于旧行为；操作员再逐站点单独调。旧测速行若自带 `provider`，说明当时测的就是那个站点，只落到那一个站；若该站已不存在而该模型只剩一个站点，仍认这一行，否则丢弃、不冒充别的站。站点被删除后，它的孤立记录在下一次写入时消失。
- 速度框测的是首字延迟：只向**这个站点**发一次单词提问、`maxTokens: 24`，30 秒未出首字即放弃。计时从拿到该站点限流许可之后开始，本地读盘与排队时间不计入模型延迟。探测同样要先拿到该站点的限流许可，并走与派发相同的限流分类回报（429 会开启该站点冷却），所以测速不会绕过并发与每分钟上限。
- 「一键测速」按**启用的站点**逐个串行探测（不再是每个模型只测一次）；服务端也按模型串行化测速请求，两个标签页（或一键测速期间的手动点击）不会并发改写同站点的样本；进度与失败数显示在 `#speed-state`。
- 接口：`PUT /api/pricing`（`{ provider, model, stars }`，整数 0..5，0 清除，`provider` 留空表示该模型所有站点）与 `POST /api/speed-test`（`{ provider, model }`；不给站点则测第一个启用站点，样本记在探测实际命中的站点上，回包带 `{ speed, provider }`）。两者都按单个站点键与最新落盘合并；非法值 400，探测失败 502，不写入失败样本，并清掉该站点上一次的样本。

## 页面

- **号池**：选模型 + 站点后「添加」；在同一个模型分组内拖动「⠿」调整先后；开关控制启用；「保存」才写入，「还原」丢掉未保存的改动。「按名称排序」在号池顺序与模型名字母顺序之间切换分组顺序，号池本身顺序不变，保存照旧；该模式下不能拖动，要调整优先级请切回「按优先级排序」。
- **模型**：与 DSH「设置 → 模型」同一批模型，不必离开页面。**按站点管理** 按路由（站点）而不是模型 id 分组；搜索框按模型 id、显示名、说明、站点或来源（设置/目录）过滤。每行标出来源并允许编辑显示名与说明（写回所属设置命名空间，带 revision 守护），或在号池里启停；只存在于号池的行显示为「目录」，只能启停。页面经 `GET /api/models` 读取、`PUT /api/models/entry` 保存，在 DSH 里改了设置，刷新后就能看到。编辑器固定打开时的 revision：期间同一模型被别人改过，保存返回 409 且草稿留在表单里、不覆盖别人的改动；刷新、切 tab、启停都不会丢弃打开的编辑器与草稿，保存期间做的启停也不会吞掉请求发出后才输入的文字。
- **设置**：启动时是否自动打开页面、首选端口。改端口会返回 `restartRequired`，下次启动 DSH 生效；端口被占用时本次运行退回随机空闲端口。
- **工具库**：只读参考页。固定的常用工具参考清单按用途分组，每条给一句话说明、参数、可直接复制的调用示例，有坑的另加「注意」；搜索框按名字、说明、参数、示例过滤。它不随当前宿主或会话实时变化。清单在 `ui/tool-library.js`，页面经 `GET /api/tools` 读取，不联网也不调模型。

自动打开在同一宿主进程里最多触发一次，重载插件不会叠出一堆标签页。无界面调用方（测试、脚本）设 `DSH_DISPATCH_NO_UI=1`，或在插件配置里传 `ui: false`，可完全不启动这个服务。

页面只绑 `127.0.0.1`，`/api/*` 必须带页面 HTML 里的 `x-dispatch-token`，并校验 `Host`/`Origin`，本机其他网页读不到也改不了号池。

## 号池红线

- 派发只允许使用号池设置中「启用」的 provider/model 组合：自动选站与显式 `provider` 都经过启用校验；停用条目、不在号池的组合、空号池都会直接失败，并列出当前可用的启用目标。
- 自动选站会遍历该模型下所有启用的号池条目（不再只看第一行），跳过冷却站点，也不再回退到号池之外的路由。
- `dispatch_catalog` 为每个模型标注 `enabled`，未启用模型在渲染结果里标为「[not enabled — pool page]」。
- 子代理派发的其余能力（工具循环、预设、max_steps）不受影响。

## 插件自有路由（0.17.0）

配置里的路由有两种归属：由号池自己承载的（宿主内置账号传输，以及 `llm-pi-ai` 这类纯配置型提供方），和由别的插件注册、自带传输/重试策略/多账号轮换/会话亲和的。号池只该调度前一种；对后一种再套一层调度，会变成两套限流互相打架，还会因为该插件不提供 GUI 模型目录而把能服务的模型 id 拒掉。

判定按路由进行，取自 `ctx.llm.listConfigurableProviders()`，先命中先算：

1. `store.json` 里显式的 `routePolicy[provider]` 覆盖；
2. `deepseek-official` / `deepseek-account` → **号池托管**（内置账号传输）；
3. `settingsNs` 属于纯配置承载方（`llm-pi-ai` 及其等价命名空间）→ **号池托管**；
4. `defaultBaseURL` 是回环地址（`127.0.0.1`、`localhost`、`[::1]`、`0.0.0.0`）→ **插件自有**（本地 shim 由该插件自己管传输）；
5. `settingsNs` 带插件标记（`dsh-connect-*`，或 `workbuddy`/`trae`/`qoder`）→ **插件自有**；
6. 其余 → **号池托管**。判不出来的路由绝不猜成豁免。

判定为 **插件自有** 后，一次派发：

- 不调用号池的 `throttle.acquire()` / `report()`，不占号池并发位、不占 RPM 窗口、不触发 429 冷却——重试与冷却由该插件的适配器自己负责；
- 仍然传 `AbortSignal`，超时与会话取消照常生效；
- 即使适配器宣告的模型目录为空、或目录非空但不含目标 id，也接受号池里配置的模型 id：目录只是给 GUI 的候选清单，宿主核心路由本就接受未宣告的 id（号池托管的路由仍按旧规则拒绝未宣告的 id）；
- 请求带上 `sessionId`（优先用本次派发后台任务行的 id，没有就为整次派发生成一个稳定 id）与 `purpose: 'dispatch'`，让插件内部的路由与会话亲和生效；
- 真实失败仍原样回传——路由返回的 429 照样抛给调用方。豁免的只是号池调度，不是错误；
- 测速（站点行的延迟框与「一键测速」）同一口径：插件自有路由跳过 `throttle.acquire()` / `report()`，号池路由照旧取许可并回报，避免派发已豁免、测速却被号池冷却挡住。

启用红线是**有意**不豁免的：号池页停用的 provider/model 仍然拒绝，与归属无关。豁免的含义是「号池不调度它」，不是「用户的停用开关失效」。

`purpose: 'dispatch'` 并不是宿主 `LlmRequestPurposeMap` 里声明过的取值，这里依赖适配器对未知 purpose 的宽容，不是宿主保证。

`dispatch_catalog` 在每条路由和它的每个模型上标注 `route_owner`（`pool` / `plugin`）、`owner_label`，插件自有路由另有 `owner_ns`；`dispatch_model` 的结果带同样三个字段；号池页对应的站点行显示「插件自有」徽标，并带一个小来源切换（见下）。

### 覆盖与回退

- `store.json` 支持 `"routePolicy": { "<provider>": "pool" | "plugin" }`。可选、默认空；读取时规范化：非这两个字符串的值与未知键直接丢弃，旧文件或手改文件照样能读。
- 覆盖优先于自动判定，两个方向都生效：把插件自有路由强制交回号池闸门，或把判定为号池的路由豁免出去。
- 把 `routePolicy` 清空（设为 `{}`）即回到自动判定；把某个 provider 设回 `"pool"` 即恢复该路由的旧行为。
- 宿主没有 `listConfigurableProviders()`（或调用抛错）时不做任何判定：不写标注，全部路由沿用号池调度——与 0.17.0 之前完全一致。
- 判错时不必手改 `store.json`：号池每行带「自动 / 插件自有 / 号池托管」选择器，改完即时生效，写的是同一个覆盖值（`PUT /api/route-owner`，body `{ provider, owner: "pool" | "plugin" | null }`，`null` 删除覆盖并回到自动）。该端点与其它写接口一样校验 page token，校验 `provider`（非空字符串、≤200 字符）与 `owner` 值域，只合并这一个键，不覆盖 `pool` / `settings` / `pricing` 等其它表。

## 出站限流

- 每个请求都经过 `lib/throttle.js` 的站点级闸门：并发上限（默认 2）与 60 秒滑动窗口 RPM 上限（默认 30）；超出的请求排队，取消会立刻退出队列。
- 429 / rate limit / too many requests / quota / TPM / RPM 会触发该站点冷却：60 秒，连续限流翻倍，最长 15 分钟；在途成功不会解除更新的冷却，后到的限流只延长窗口。
- 结果分类与 `report()` 在仍持有许可时完成，队列中下一条不会在 429 与冷却之间被放行；适配器抛错而非返回 finish error 时同样分类。
- 自动选站优先非冷却站点；显式指定 `provider` 时仍会报告冷却剩余秒数。
- `GET /api/state` 返回限额与实时快照；`PUT /api/settings` 接受 `throttle: { concurrency, rpm }`（1..64 / 1..6000）并即时生效；号池页对冷却站点显示徽标。

## CLI 派发传输（可选）

`store.json` 的 `cli` 配置把指定 provider 的派发交给 **DSH headless CLI**，而不是 `ctx.llm.stream`。默认 `enabled:false`，`providers` 为空；只有 `cli.enabled===true` 且 provider 出现在 `cli.providers` 中才生效。字段经 `lib/cli-transport.js` 的 `sanitizeCliConfig()` 白名单清洗：

- 全局：`enabled`、`command`（默认 `dsh`）、`profile`（默认 `headless`）、`providers`。
- provider 级：`command`、`profile`、`patch`/`patches`（给 headless profile 追加 `llm-pi-ai` provider 定义）、`commandArgs`（命令前缀，例如 `node script.js`）、`extraArgs`、`modelMap`（DSH 模型 id → CLI 模型 id）、`permissionModes`、`approvalPolicy`（`ask`/`never`，默认 `never`）、`sessionId`。
- 每次调用都会在临时目录生成只含 `agent-default-model` 的 overlay，按 `[...commandArgs, '--profile', profile, '--patch', ...patches, '--patch', overlay, '--json', '--session-id'?, '--permission-mode', ..., '--approval-policy', ..., ...extraArgs, '-']` 启动；任务文本从 stdin 写入。Windows 上裸命令会经 `PATH`/`PATHEXT` 解析到实际可执行文件/`.cmd`；`.cmd`/`.bat` 由 `cmd.exe /d /s /c` 直接调用，参数逐个加引号，不经 `shell:true` 拼接。
- 输入 `session_id` 映射到 `--session-id`；输出带 `cli_session_id`、`cli_permission_mode`、`cli_transport:true`。`messages`/`system` 会压平为带标签的 transcript 文本；单个无 system 的 user turn 保持原文。
- CLI 是完整 agent，不能保证无工具：`tools` 必须显式传 `read`/`write`/`full`，映射到 `read-only`/`workspace-write`/`danger-full-access`；可通过 `permissionModes` 覆盖。省略 `tools`、`tools:"none"`、显式 `tools` 数组、`temperature`、`max_tokens`、`reasoning_effort`、`max_steps` 与非空全局 `toolAllow` 直接报错（CLI 无法等价执行无工具/受限语义）。
- `--json` NDJSON 由 `parseCliEvents()` 解析：`session`、`status(step_end/turn_end)`、`text`、`thinking`、`tool_call`、`tool_result`、`final`；错误优先级为结构化 `turn_end`/`final` failure > error 事件 > 退出码/stderr（经脱敏）> `CLI_NO_FINAL`。stdout/stderr 按字节缓存后统一 UTF-8 解码，避免多字节字符跨 chunk 损坏。usage 从每个 `step_end` 累加（`inputTokens`/`outputTokens`/`totalTokens`/`cacheReadTokens`/`cacheWriteTokens`/`reasoningTokens`）。
- 并发与限流：CLI 调用仍按 provider 走号池 `throttle.acquire()/report()`（插件自有 provider 豁免）；CLI 进程内部可能发生多轮模型请求，但对外只占一个 permit，429 分类基于 CLI 失败文本/退出信息。CLI 自己负责进程内请求级重试与 20 分钟超时；`dispatch_model.timeout_ms` 仍会中止子进程。取消/超限/超时会先回收整个子进程（Windows 用 `taskkill /T /F` 等有界回收），进程退出后才释放 permit/删除临时目录。
- `measureSpeed()` 仍走 `ctx.llm.stream` 直连测首字，不测 CLI 总耗时；CLI 每次启动一个 DSH headless 进程（实测简单 pong 约 5s、inputTokens 8434），适合完整 agent 任务，不适合当低延迟单轮通道。
- 设置页提供 `cli.enabled` 总开关与已配置 provider 摘要；`PUT /api/settings` 只接受 `cli: {enabled: boolean}` 并与磁盘上的 provider 配置合并，`GET /api/state` 只返回 `{enabled, providers: [names]}`，不向页面暴露命令/会话参数。完整 provider 配置仍在 `store.json` 编辑。
- 失败关闭：CLI overlay 缺失、命令无法启动、NDJSON 非法、超时/取消、非零退出都会让本次派发失败并 settle job 行，不会回退到直连后重复扣费。

## WorkBuddy MCP 桥（0.22.0）

WorkBuddy 通过仓库自带的 stdio MCP 适配层 `mcp/server.js` 调这五个派发工具，调用最终在 DSH 进程里执行，与 DSH 会话共用号池、限流与角色表。

- 插件侧端点（都走 `/api/*` 同一把 `x-dispatch-token`，仅回环）：`GET /api/dispatch/ping` 返回 `{ ok, pid, version, startedAt }`；`POST /api/dispatch` 接受 `{ tool, args }`，只放行五个 `dispatch_*` 工具，执行 `tool.execute(args, { signal })` 并返回 `{ ok: true, text }`（`text` 为 DSH 模型会看到的 `output.render` 文本）或 `{ ok: false, text }`（原始报错）。请求断开时 abort 在途派发；服务端 `requestTimeout` 放宽到 660 s 以容纳 600 s 上限的派发。
- 发现文件：插件启动/重载时写 `~/.dsh/dsh-dispatch/runtime.json`（`pid`、`port`、`url`、`token`、`version`、`startedAt`、`updatedAt`、`tools` 快照），关闭时仅当 token 仍匹配才删除；`DSH_DISPATCH_NO_UI=1` 或 `ui:false` 时不启动端点也不写文件。`DSH_DISPATCH_RUNTIME` 可覆盖路径（测试用）。
- MCP 层：stdio 按行 JSON-RPC 2.0，支持 `initialize`、`ping`、`tools/list`（读发现文件里的工具快照）、`tools/call`、`notifications/cancelled`；每次调用前重读发现文件，403 时重读并重试一次；插件不可达时 `tools/call` 返回 `dsh-dispatch bridge unavailable: …` 的可操作错误。
- 与 DSH 会话的差异：没有 DSH 会话上下文，`exec` 只带 `signal`；不登记 DSH 后台任务行（`job_row` 为 `no-jobs-service`）；角色经 `dispatch_model({ role })` 生效，WorkBuddy 侧不注入 `<default-roles>`。

## 限制

- **不带会话历史**：请求只带 `prompt` 或 `messages` 里给的那些轮次。工具按次开启：不给 `tools` 就只有一轮纯文本，给了则循环受 `max_steps` 约束，且最后一轮不带工具。
- **每次调用彼此独立**：前一次派发的内容对下一次不可见。
- **只管路由**：插件本身不读取凭据；凭据引用没配好的路由会在它的适配器里失败，失败码原样返回。
- **目录只反映「宣告的模型」**：不宣告目录的路由照样接受其端点支持的任意模型 id。
- **看不到或调不动的工具按结果处理**：本会话列表里没有的工具写进 `tools_missing`；列表里有、但实际执行被拒的，错误会作为工具结果回灌给工作代理，不中断整次派发。

## 界面主题与加固

- 页面统一到一层 token（`--bg/--panel/--line/--accent/--s*`）：中性冷色底、单一强调色、4 px 间距阶梯，卡片阴影只在悬停时出现。模型介绍是带强调线的引用块；保存栏是半透明吸顶条；焦点环、滚动条与 reduced-motion 都有显式样式；`#pool`、`#models`、`#settings`、`#tools` 可深链到对应标签页。`ui/index.html` 仍是单文件、无网络依赖。
- `store.json` 写入串行化，使用唯一临时文件 + fsync，按字段合并；无法解析的 JSON 文件会被移到 `store.json.corrupt-<ts>.json` 并在 stderr 报告，而不是被默认值覆盖；读取本身的 I/O 错误（如 EISDIR/EACCES）原样抛出，不迁移文件、不回退默认值。模型备注按模型键合并，两个打开的页面不会互相覆盖。
- `PUT /api/pool` 只接受最多 200 条的数组；畸形 body 返回 400，不会清空号池。
- Origin 校验按运行中服务器的精确 scheme/host/port 比较；API 失败返回带 request id 的通用 500，不泄露内部错误。
- 工具循环在执行前把模型选择的每个工具名与准入清单核对；不在 `tools` 内的名字被拒绝并以错误工具结果回灌，不会执行。
- 派发截止时间同时覆盖工具准入与执行；`max_steps`、`max_tokens`、`timeout_ms` 必须是整数。
- 中转站以文本形式夹带 DSML 时，混有完整与截断调用的流会恢复末尾调用；裸字符串参数会去掉首尾空白。
- 备注编辑器在重新渲染时保留草稿，请求在途时禁用保存按钮，有未保存修改时阻止刷新或关闭页面。
