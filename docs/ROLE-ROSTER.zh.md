# 默认角色分配 · 需求说明

状态：已实现（2026-12-31） · 需求确认：2026-12-30 三轮问答 · 适用：dsh-dispatch-center

## 1. 目标

WebUI 新增「默认角色分配」页。用户在此维护角色表；角色表持久化到插件 store；每轮请求前注入所有加载了插件的会话的上下文；模型据此挑选角色，并在调用 dispatch_model 时通过 role 参数把角色职责与提示词拼进 worker 提示、按角色绑定的站点+模型派发。

## 2. 已确认决策

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 注入范围 | 所有加载了插件的会话，不限于调度中心预设 |
| D2 | 自动分配机制 | 软约束：模型看角色表自己选，代码不拦截 |
| D3 | 角色提示词怎么生效 | dispatch_model 新增 role 参数，命中后把职责+简短提示词拼在任务提示前 |
| D4 | 站点+模型来源 | 只从号池已有的 provider/model 对里选 |
| D5 | 注入粒度 | 全量注入，含提示词原文，设总长上限 |
| D6 | 匹配不上兜底 | 退回旧行为从 catalog 自由选路由；role 名写错时 dispatch_model 报错并列出可用角色 |
| D7 | 表的范围 | 全局一张表，所有项目共用 |
| D8 | 角色项额外能力 | 只做增删改，不加启用开关、兜底角色、排序 |
| D9 | 改动生效时机 | 下一轮立即生效，每轮读 store，内容变了才重新注入 |
| D10 | 必填字段 | 名称、站点、模型必填；职责与提示词可留空 |
| D11 | 重名处理 | 拒绝保存并提示重名 |
| D12 | 站点是否钉死 | 钉死：角色绑定对必须在号池启用，未启用由 dispatch_model 按现有逻辑报错并列出可用站点 |

## 3. 数据模型

`store.json` 新增顶层字段 `roles`，默认 `[]`。

```json
{"name": "代码审查", "duty": "…", "prompt": "…", "provider": "…", "model": "…"}
```

`store.js` 新增 `sanitizeRoles(raw)`，`defaults()` 加 `roles: []`：

- 非数组读作 `[]`。
- 逐项 trim；`name`、`provider`、`model` 任一为空则整条丢弃。
- `name` 重复（trim 后精确比较）保留第一条，后续丢弃；API 层应已 400 拒绝。
- 上限：50 个角色；name 40 字；duty 500 字；prompt 2000 字（与 `sanitizeNotes` 的 2000 一致）。超长在 store 层截断兜底。
- 未知字段丢弃。

## 4. WebUI 页面

- 导航加第 5 个 tab：`id="tab-roles"`，标签「角色」，面板 `panel-roles` 顶部标题「默认角色分配」。位置在「工具库」之后。
- 列表每行：角色名、职责、站点+模型、提示词摘要，行内「编辑」「删除」；删除要先确认。
- 顶部「添加角色」打开表单（内联，跟随现有页面风格）。
- 表单字段：角色名称（必填 ≤40）、角色职责（多行，可空，≤500）、角色简短提示词（多行，可空，≤2000）、站点+模型（必填，下拉来自号池 provider/model 对；禁用的也列出并标「已停用」；已存的值不在号池里显示「不在号池」并允许改掉）。
- 保存整表 `PUT /api/roles`；重名、缺必填、超长由服务端 400 拒绝并在页面显示原因，不落盘。
- 文案双语：`locale/zh.json`、`locale/en.json` 同步加 key。

API（对齐现有 `PUT /api/notes`、`PUT /api/pool` 模式，`ui/server.js:228`、`ui/server.js:332`）：

- `GET /api/roles` → `{ roles: Role[] }`
- `PUT /api/roles`，body `{ roles: Role[] }` → 校验后整体替换写盘 → `{ ok: true, roles }`

## 5. 上下文注入

- 机制：`ctx.on('agent/pre-step', …)` 把一段文本作为持久 user 消息 prepend 到 `agent.inbox.nextStep`，与 `dsh-agent-instructions`（`src/index.ts:491`）、`dsh-time-context` 同款。插件 `inject` 列表加 `agents`。
- 触发：`roles` 非空时每步渲染期望文本并与上一份注入比较；相同不重复注入，不同则注入新块（对应 D9 下一轮生效）。块内写明「如与先前版本不一致，以本块为准」；不主动删除历史里的旧块（对齐 agent-instructions 的做法）。
- 空表：不注入任何文本。
- 注入块草案：

```
<default-roles>
下面是用户配置的默认角色表（角色名 | 职责 | 站点/模型 | 简要提示词）。当用户说「派发模型…」时，先对照本表挑最匹配的角色，并在调用 dispatch_model 时传 role=<角色名>；没有合适的角色就按原流程从 dispatch_catalog 选路由，不要硬套。
- 角色名: 代码审查 | 职责: … | 模型: provider/model | 提示词: …
</default-roles>
```

- 总长上限 8000 字符（含提示词原文），超限按表顺序截断并在块尾注明「已截断 N 个角色」，上限值写成常量。

## 6. dispatch_model 的 role 参数

- 工具 schema 新增可选 `role: string`（角色名）。
- 解析：读 `store.roles`，按 `name`（trim 后精确匹配）。找不到抛错，报错文本列出可用角色名。
- 与显式 provider/model 同时给：role 决定 provider/model；若显式 provider/model 与角色不一致则报错（防歧义）。
- 只影响这一次调用。
- 拼装（duty/prompt 为空时跳过对应行；messages 多轮形式拼到第一条 user 消息前）：

```
[角色: <name>]
职责: <duty>
提示词: <prompt>

<原 prompt>
```

- CLI 传输命中的 provider 同样吃拼好的 prompt，不加分支。
- 结果展示：dispatchLabel 里带上角色名。
- 站点钉死：role 的 provider/model 作为显式 provider、model 传入，走现有 `assertEnabledTarget`（`index.js:443`），未启用时报错列出已启用对。

## 7. 端到端行为

- 模型在上下文看到 `<default-roles>` 块与 dispatch_model 工具。
- 用户说「派发模型怎样」→ 模型对照角色表挑角色 → `dispatch_model({ role, prompt })` → 拼装 → 派发 → 返回带角色名的结果。
- 没匹配上：模型照旧 `dispatch_catalog` → `dispatch_model({ model, provider? })`。
- 代码不做关键词匹配，不拦 dispatch_model。

## 8. 假设（已按此写进需求，要改就说）

- 角色名 trim 后精确比较，区分大小写。
- 上限值：50 个角色、名称 40 字、职责 500 字、提示词 2000 字、注入块 8000 字符。
- tab 文案「角色」，面板标题「默认角色分配」。
- 角色按保存顺序展示，无排序功能。
- 角色表不参与 dispatch_catalog 的输出。
- 不改调度中心 persona 静态文案（`cordis.patch.yml`）。

## 9. 验收标准

1. WebUI 出现「角色」tab，空表时有引导文字。
2. 添加四字段角色保存后 `~/.dsh/dsh-dispatch/store.json` 出现对应 `roles` 条目，刷新仍在。
3. 重名保存返回 400，页面显示原因，磁盘不变。
4. 删除角色后 store 中消失。
5. 新会话第一步请求的上下文里出现 `<default-roles>` 块；未配角色时不出现。
6. 改角色表后下一轮注入内容变化，不重复堆积同一内容。
7. `dispatch_model({ role: "名字", prompt: "…" })` 发出的 prompt 头部带角色职责与提示词，provider/model 取自角色。
8. `dispatch_model({ role: "不存在的名字" })` 报错并列出可用角色名。
9. 角色绑定对在号池禁用时，dispatch_model 报错列出可用站点（沿用现有 assertEnabledTarget 文案）。
10. `npm test` 全绿，新增 store 清洗、API 校验、role 拼接、注入渲染的单测。

## 10. 风险 / 待验证

- 宿主级 `dispatch` 插件能否注入 `agents` 服务并收到 `agent/pre-step`。现有 `agent-instructions`、`time-context` 都是 preset 内插件（`cordis.patch.yml` 的 plugins 行），根级 loader 行未见同类先例。若根级拿不到该事件，注入范围退为「调度中心预设会话」（由 center 插件注入），需回来改 D1。
- 注入是持久 user 消息，会进会话历史与压缩流；角色表频繁修改会在同一会话里留下多条旧块（新块声明以最新为准）。
## 11. 实现落点（2026-12-31）

| 需求 | 落点 |
|---|---|
| 角色表清洗 / 校验 / 渲染 | `lib/roles.js`（新） |
| store 字段 `roles` | `store.js`（defaults / withDefaults / nextState） |
| 页面 + API | `ui/index.html`「角色」tab；`ui/server.js` GET/PUT `/api/roles`、`/api/state.roles` |
| role 参数与拼接 | `index.js` `dispatchModelTool`（execute / parameters / dispatchLabel / 输出字段 / presentCall） |
| 上下文注入 | `index.js` `installRoleRoster`（`ctx.on('agent/pre-step')`） |
| 测试 | `test/roles.test.mjs`（12 项）；`test/ui-appearance.test.mjs` 补 id |

实现说明与差异：

- `dispatch_model` 顶层 `required: ['model']` 去掉：DSH 工具 schema 子集不支持 `anyOf`，`oneOf` 不能与 `type` 同用；改为 execute 内拒绝既没有 `model` 又没有 `role` 的调用。
- 角色编辑只改页面草稿，点底部「保存」才整表 `PUT /api/roles`（与号池页一致）；服务端拒绝时提示原因、不落盘，草稿保留。
- `MAX_BODY_BYTES` 由 64 KB 提到 1 MB：50 个角色 × 2000 字提示词的中文整表可超过 64 KB。
- `agent/pre-step` 注入在单测里用假 host 验证（注册监听、内容变化才重注入、空表不注入）；真实宿主上的注入仍需重载 DSH 后看一个真实会话确认（验收项 5）。
- 文案双语（`locale/zh.json`、`locale/en.json` 同步加 key）未落地：当前角色页文案硬编码在 `ui/index.html`，locale 仍只有 `meta.{title,description,detail}`。
- 插件 `inject` 声明仍为 `['llm', 'tools']`，没有加 `agents`；角色表通过 `ctx.on('agent/pre-step')` 监听注入，而不是写 `agent.inbox.nextStep`。
