<p align="center">
  <img src="./icon.svg" width="96" alt="dsh-dispatch-center 图标">
</p>

<h1 align="center">dsh-dispatch-center</h1>

<p align="center">
  <strong>一个调度中心，调度你的模型。</strong>
</p>

<p align="center">
  DeepSeek Harness 的模型派发插件：带本地模型号池，也带可追踪的调度中心会话模式。
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <code>v0.22.0</code> · <code>MIT</code> · <code>Node.js ESM</code> · <code>266 个测试</code>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#模型号池">模型号池</a> · <a href="#调度中心模式">调度中心</a> · <a href="#工具一览">工具</a> · <a href="./docs/DETAIL.zh.md">技术参考</a>
</p>

![本地模型号池界面：演示路由、模型介绍、价格星级与首字延迟测速](./docs/assets/screenshots/model-pool-overview.png)

<p align="center"><sub>本地模型号池界面（演示数据；界面为中文）。</sub></p>

## 管好模型，派好任务

在 DeepSeek Harness 里，你可以把一个问题交给指定模型，也可以让模型在明确的工具权限与步数限制内完成一项任务。

`dsh-dispatch-center` 把模型目录、任务派发和本地号池管理放进同一个插件。当任务需要进一步拆解时，内置的**调度中心模式**会把目标整理成经过校验的派发单，并把每次派发尝试与结果记进本地工作账本。

- **先看模型，再决定派给谁。** 用 `dispatch_catalog` 浏览已配置的路由、模型与模型介绍。
- **从单轮请求到有界工具循环。** 通过 `dispatch_model` 派发提示词或对话，指定推理参数、工具权限与步数限制。
- **在本地管理模型号池。** 调整站点优先级、启停路由、写模型介绍、打价格星级、测首字延迟——都在 `http://127.0.0.1:8791/`。
- **控制出站流量。** 按站点限制并发与每分钟请求数，遇到 HTTP 429 自动进入指数冷却。
- **让多任务调度有据可查。** 用 `dispatcher` 会话模式生成并校验派发单、记录执行结果、完成对账与收尾。

## 工作原理

![架构图：普通 DSH 会话与调度中心模式都调用 dispatch_model，派发到已配置的 provider/model 路由；本地模型号池 UI 负责路由选择与限流配置](./docs/assets/diagrams/architecture.zh-CN.svg)

`dispatch_model` 把手搭的请求送进 DSH 中立的 LLM 服务，路由仍保留自己配置的端点、凭据引用、重试策略与模型能力元数据。它不是 agent-loop 请求，所以本会话自己的选模策略不生效。

宿主提供 jobs 服务时，每次派发还会在调用方会话里登记一条**后台任务行**：长任务看得见、能查看进度、也能取消。不给 `tools` 或设为 `"none"` 就是一轮纯对话；启用工具时，它会变成有界工具循环，最后一轮强制不带工具。

## 快速开始

### 1. 准备 DSH 环境

`dsh-dispatch-center` 是 DeepSeek Harness（DSH）的插件，运行在 DSH host 里。先在本地准备好这个仓库，并确保 DSH 里至少配置了一条可用的 `provider/model` 路由。

### 2. 安装插件

两种方式任选其一。

**方式 A — DSH Plugin Manager。** 使用 `install_bundle`，把目标指向本仓库根目录的绝对路径：

```text
/absolute/path/to/dsh-dispatch-center
```

**方式 B — Profile 配置。** 在 profile 的 `package.json` 里加入依赖与 bundle 条目，保留已有内容：

```json
{
  "dependencies": {
    "dsh-dispatch-center": "link:/absolute/path/to/dsh-dispatch-center"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-dispatch-center"]
    }
  }
}
```

把示例路径换成真实的仓库根目录。

### 3. 看看有什么可用

插件加载后，在 DSH 会话里对你的代理说：

> 用 `dispatch_catalog` 列出当前可用的路由和模型，并显示它们的模型介绍。

用 `dispatch_open_ui` 打开本地模型号池，或用 `dispatch_ui_status` 查看状态。默认地址是 <http://127.0.0.1:8791/>；端口被占用时，本次运行会自动换一个空闲端口。

### 4. 派发第一个任务

从模型目录里挑一个已在号池中启用的 provider/model 组合，然后说：

> 用 `dispatch_model` 把下面这个问题派给我选定的模型。不要使用工具，只返回模型回答：用三句话解释什么是请求限流。

## 从一次请求，到一张派发单

**听听另一个模型的回答。** 一次普通的 `dispatch_model` 调用，`tools: "none"`——单个提示词或整段对话都行，不带会话历史。

**做只读分析。** 先用 `dispatch_permissions` 看清本会话实际能授权的工具，再用 `tools: "read"` 派发。工人能读、能查，但不能写。

**让模型自己完成一项任务。** 传 `tools: "write"`（或显式工具名数组），用 `max_steps` 限制循环。所有工具调用仍走本会话自己的执行器，所以沙箱模式与审批策略照常生效。

**组织一组相关任务。** 切到 `dispatcher` 会话预设，让调度循环生成派发单、执行、对账、汇总。

```json
{
  "model": "nova-pro",
  "prompt": "读一下 README.md，列出它的一级章节。不要改任何文件。",
  "tools": "read",
  "max_steps": 4
}
```

结果会返回 `provider`、`model`、`reply`、`finish_reason`、`elapsed_ms`，以及可选的 `usage`、`expect_matched`；带工具循环时还有 `steps`、`tool_calls`、`tools_used`、`tools_missing`。上面这段 JSON 是让代理调用 `dispatch_model` 时使用的参数示意，不是独立 CLI。

## 模型号池

模型不只是一个名字。同一个模型在不同站点可能有不同的价格、响应表现与使用限制。本地模型号池界面（`http://127.0.0.1:8791/`，只监听回环）有四个标签页：**号池**、**模型**、**设置**、**工具库**。

| 能力 | 说明 |
| --- | --- |
| 站点与路由 | 按模型管理站点 / provider 优先级，启停路由 |
| 模型介绍 | 每个模型最多 2,000 字符，最多 500 个模型 |
| 价格与测速 | 按站点打 1–5 星价格星级（星多 = 更贵），并测首字延迟 |
| 请求限制 | 并发 1–64（默认 2），60 秒窗口 RPM 1–6,000（默认 30） |
| HTTP 429 冷却 | 从 60 秒开始，连续限流翻倍，最长 15 分钟 |
| 路由来源 | 自动、插件自有、号池托管 |

<table>
  <tr>
    <td width="50%">
      <img src="./docs/assets/screenshots/model-pool-settings.png" alt="模型号池设置页：启动、网络、出站限流、派发工具白名单与数据位置">
    </td>
    <td width="50%">
      <img src="./docs/assets/screenshots/model-pool-tools.png" alt="模型号池工具库页：按任务分组、可搜索的离线工具参考">
    </td>
  </tr>
  <tr>
    <td align="center"><sub>设置 —— 限流、全局工具白名单、端口</sub></td>
    <td align="center"><sub>工具库 —— 可搜索的离线参考</sub></td>
  </tr>
</table>

- **优先级是偏好，不是承诺。** 只给 `model` 时，派发在模型组里自上而下走，跳过已停用站点，选第一个真正宣告了该模型 id 的站点；显式指定 `provider` 会覆盖自动选站，但该 provider/model 组合仍须在号池中启用。
- **模型介绍跟着模型走。** 写下的话会出现在号池页上、由 `dispatch_catalog` 作为 `note` 返回，并附在 `dispatch_model` 结果的 `model_note` 里。介绍只是建议，不会自己改变路由。
- **插件自有路由不进号池闸门。** 有些路由自带传输层、重试策略与账号轮换；可在号池行上改成 自动 / 插件自有 / 号池托管，也可以在 `store.json` 里用 `routePolicy` 强制指定。
- **号池数据存在 `~/.dsh/dsh-dispatch/store.json`**，启动时读回；顺序与设置不依赖改 profile，重启不丢。

完整规则——模型目录缓存、插件自有路由、旧价格行迁移与全部 API 端点——见[技术参考](./docs/DETAIL.zh.md)。

## 调度中心模式

当一项工作需要拆成多个任务时，在新会话的模式选择器里切换到 `dispatcher` 会话预设。

![调度中心流程图：拆解目标、生成派发单、校验、派发、记账、对账、汇总；工作账本在 .dispatch-center/ 下](./docs/assets/diagrams/dispatcher-flow.zh-CN.svg)

调度中心先把目标变成严格 JSON 的**派发单**，最多六个任务。`center_validate` 放行后，通过 `dispatch_model` 派发，用 `center_record` 记下每一次尝试，用 `center_status` 对出缺口，最后带证据汇总收尾。

```text
workspace/
└── .dispatch-center/
    ├── 总指挥.md
    ├── 能力清单.md
    ├── 派发单.md
    └── runs/
        └── <时间>/
```

- **只有一条委派通路。** 预设刻意不挂 `tool-subagent`、`tool-subagent-fork`、`tool-workflow`；worker 的每次委派都走 `dispatch_model`。
- **工人权限逐单写明。** 每个任务指定 `read`、`write` 或 `full`；worker 能用的工具按当前会话可见工具解析。
- **账本是本地明账。** `总指挥.md`、`能力清单.md`、`派发单.md` 与 `runs/<时间>/` 都是工作区账本目录下的普通 Markdown/JSON 文件；账本根可用 `DSH_DISPATCH_CENTER_DIR` 覆盖。

[阅读调度中心指南 →](./center/README.md)

## 工具一览

| 工具 | 做什么 |
| --- | --- |
| `dispatch_catalog` | 列出已配置的路由与模型，含模型介绍与路由归属标注 |
| `dispatch_model` | 把提示词或对话派发到某条路由，可选有界工具循环 |
| `dispatch_permissions` | 列出 `read` / `write` / `full` 预设在本会话实际能触达的工具 |
| `dispatch_ui_status` | 报告本地模型号池 URL 与它当前持有的号池 |
| `dispatch_open_ui` | 在默认浏览器打开模型号池页面 |
| `center_prepare` | 开启一轮调度账本并记录目标与能力快照 |
| `center_validate` | 按严格 JSON 结构校验派发单 |
| `center_record` | 记录一次派发任务的结果——成功或失败 |
| `center_status` | 对账并报告缺口与当前轮次状态 |

### CLI 派发传输（可选，默认关闭）

号池里的 provider 可以按需交给 **DSH 自己的 headless CLI** 执行，而不是在插件进程里调 `ctx.llm.stream`。默认全部直连；启用后只有 `store.json` 的 `cli.providers` 中列出的 provider 才走 CLI。

在 `~/.dsh/dsh-dispatch/store.json` 中配置 provider 详情；设置页提供 `cli.enabled` 总开关（`PUT /api/settings` 只接受 `cli: { enabled: boolean }`，与磁盘上的 provider 配置合并）：

```json
{
  "cli": {
    "enabled": true,
    "command": "dsh",
    "profile": "headless",
    "providers": {
      "ali": {
        "patch": ["C:/path/to/ali-provider-overlay.yml"],
        "modelMap": { "deepseek-v4.1-flash-1214": "deepseek-v4.1-flash-1214" },
        "permissionModes": { "read": "read-only", "write": "workspace-write", "full": "danger-full-access" },
        "approvalPolicy": "never"
      }
    }
  }
}
```

- `command` 必须是可执行路径或已在 PATH 中；若 `dsh` 不在 PATH，请填完整路径（Windows 如 `C:/Users/<you>/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd`）。
- `patch` 可以是路径或数组，用于给 headless profile 注入 `llm-pi-ai` provider 定义（示例见 `docs/examples/dsh-cli-providers.example.yml`）；插件每次调用还会生成只含 `agent-default-model` 的临时 overlay，并把任务从 stdin 喂给 `dsh --profile headless --json -`。
- provider 级可配 `command`、`profile`、`patch`/`patches`、`commandArgs`、`extraArgs`、`modelMap`、`permissionModes`、`approvalPolicy`、`sessionId`；Windows 下 `.cmd` 通过 `cmd.exe /d /s /c` 直接调用，不经 `shell:true` 拼接。
- CLI 是完整 agent 轮次，自带系统提示、工具与会话，不能保证无工具：`tools` 必须显式传 `read`/`write`/`full`，映射到 `read-only`/`workspace-write`/`danger-full-access`；省略 `tools`、`tools:"none"`、显式 `tools` 数组、`temperature`、`max_tokens`、`reasoning_effort`、`max_steps` 与非空全局 `toolAllow` 会直接报错，不会静默忽略。
- 结果会带 `cli_transport: true`、`cli_session_id`、`cli_permission_mode`；可用 `session_id` 参数续接 CLI 会话。
- CLI 请求仍占用该 provider 的号池并发 permit；CLI 进程内的多次模型调用对外只计一次。CLI 自己负责请求级重试/超时；`measureSpeed` 测的仍是直连路由首字，不等同 CLI 延迟。
- 每次 CLI 派发会启动一次 DSH headless 进程（本机实测一次 `只回复：pong` 约 5 秒、inputTokens 8434），所以默认关闭。
- 设置页「设置 → CLI 派发」提供总开关与已配置 provider 摘要；设置 API 只返回 `{enabled, providers:[names]}`，不会把命令/会话参数带到页面。

## WorkBuddy MCP 桥（dsh_dispatch）

DSH 里的五个派发工具也能在 WorkBuddy 里用。仓库自带一个零依赖的 stdio MCP 适配层（`mcp/server.js`），它把调用转发给运行中的 DSH 插件的回环端点，由插件用同一套工具对象执行——号池、限流、角色与报错原文都和 DSH 会话一致。

前提：DSH 正在运行且加载了本插件。插件启动时会把端口、每进程 token 与工具 schema 快照写进 `~/.dsh/dsh-dispatch/runtime.json`。

1. 在 `~/.workbuddy/mcp.json` 的 `mcpServers` 下加入一条（路径换成本机实际路径）：

```json
{
  "mcpServers": {
    "dsh_dispatch": {
      "type": "stdio",
      "command": "C:/Users/<you>/AppData/Local/Programs/nodejs/node.exe",
      "args": ["E:/path/to/dsh-dispatch-center/mcp/server.js"]
    }
  }
}
```

2. 重启 WorkBuddy，让它重新加载 MCP。工具在 WorkBuddy 中显示为 `mcp__dsh_dispatch__dispatch_model` 等，工具名、参数与返回文本与 DSH 相同。
3. 先启动 DSH，再开 WorkBuddy 会话：工具列表是插件启动时写进 `runtime.json` 的快照；DSH 没跑时列表为空，调用会返回带修复提示的 `dsh-dispatch bridge unavailable: …`。

说明：

- 插件侧新增 `GET /api/dispatch/ping` 与 `POST /api/dispatch`，与号池页面共用同一把 `x-dispatch-token`，仅回环可达；设了 `DSH_DISPATCH_NO_UI=1` 或 `ui: false` 时整条桥不启用。
- 只开放五个派发工具，不含号池管理写操作与角色表读写；角色经 `dispatch_model({ role })` 生效。WorkBuddy 没有 `agent/pre-step` 钩子，不会注入 `<default-roles>` 段落。
- 从 WorkBuddy 发起的派发没有 DSH 会话：不登记 DSH 后台任务行，工具循环的可见工具同样按 `ctx.tools` 解析（没有会话时由宿主决定，当前 DSH 宿主不提供会话级工具可见性）。
- 取消 MCP 请求（`notifications/cancelled`）会中止在途派发；单次派发沿用 `timeout_ms`（默认 120 秒、上限 600 秒）。

## 权限与边界

- **工具预设** —— `none`（纯回答）、`read`（只读查看）、`write`（只读 + 写入、补丁、shell 与 `job_kill`）、`full`（本会话可见的一切，除了本插件自己的派发工具与 `run_code`）。`max_steps` 默认 8、上限 8；最后一轮强制不带工具。
- **白名单只会收窄循环** —— 全局 `toolAllow` 限制所有派发能用的工具；预设会被收窄到白名单内；显式工具数组若包含已被白名单排除的可见工具，整次调用直接拒绝。
- **白名单不是沙箱** —— 执行仍走本会话的执行器；沙箱模式、审批策略与实际工具可用性共同决定最后能不能做。
- **诚实的边界** —— 插件派发到已配置的模型路由；可用模型、工具权限与执行能力取决于当前 DSH 会话和选中的 provider。
- **界面在本地，推理仍在远端** —— 管理界面只在本机回环上提供服务；模型请求仍会发到所选配置路由。
- **Provider 凭据留在适配器里** —— 本插件不读取、不记录 provider 凭据；鉴权由对应的 provider 适配器处理。
- **只派启用的站点** —— 只有号池页面里启用的 provider/model 组合才能派发；显式指定停用或不在号池里的组合会失败，并列出已启用的目标。
- **只带显式上下文** —— 不会附加会话历史；每次调用彼此独立，对话就是你传的 `messages`。

## 文档导航

- [技术参考（中文）](./docs/DETAIL.zh.md) —— 完整行为、端点、限制与加固说明
- [Technical reference (English)](./docs/DETAIL.md)
- [调度中心指南（中文）](./center/README.md)
- [模型介绍与架构细节](./docs/DETAIL.zh.md#模型介绍)
- [MIT 许可证](./LICENSE)

## 开发与验证

需要 Node.js（ESM）。没有构建步骤，除 DSH host 外没有运行时依赖。

```bash
# 266 个单元测试：存储、号池、限流、路由归属、UI 服务、调度账本、CLI 传输、角色
node --test "test/*.test.mjs" "center/test/*.test.mjs"

# 真实环境验收（只读本机 DSH profile 与 store；写入仅限临时目录）
node center/test/live/live-acceptance.mjs
```

真实环境验收脚本会检查本机 DSH profile 的 link 与预设接线；先在某个 profile 里挂载本仓库的 `dsh-dispatch-center` 包再运行。

## 许可证

[MIT](./LICENSE) © 2026 yakumoringo
