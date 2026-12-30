# WorkBuddy 自定义模型 ↔ DSH llm-pi-ai 派发通信参数缺口

- 研究票：wayfinder #3（`docs/research/workbuddy-dispatch-params-gap.md`）
- 仓库基线：`yakumoringo/dsh-dispatch-center`，`test/experiment` @ `440f90d`
- 研究对象：WorkBuddy 5.13.2 自定义模型 `deepseek-v4.1-flash-1214`、`gpt-6.3-astra`；DSH desktop profile 的 `llm-pi-ai` 路由 `ali`、`gptech`
- 只读调查：未改配置、未发模型请求、未改票状态。密钥一律不写入本笔记。

## 结论摘要

1. **已对齐**：两个模型的 `id`/`baseURL`/`api=openai-completions`/`useCustomProtocol=false` 语义一致；`ali/deepseek-v4.1-flash-1214` 的图片输入 `input:[text,image]` 已对齐 WorkBuddy `supportsImages:true`；工具调用两边都在请求带 `tools` 时下发。**输出上限不对齐**：WorkBuddy 自定义条目未配 `maxOutputTokens`，常规派发不发送输出上限（仅调用方传入时发 `max_tokens`）；DSH 即使用户未显式配置 `maxTokens`，也会由 pi-ai 取模型回落值 `128000` 发送 `max_completion_tokens`（受上下文窗口 clamp）。
2. **确定缺口 1（gptech/gpt-6.3-astra）**：WorkBuddy `supportsImages:true`、`supportsReasoning:true`、`supportedEfforts:[low,medium,high]`；DSH 该模型既无 `input` 也无 `reasoningEfforts` → DSH 按 `[text]`、非推理模型处理，图片会被直接拒绝，推理档位不可选。
3. **确定缺口 2（ali/deepseek-v4.1-flash-1214）**：WorkBuddy 只给 `low/medium/high`，且 `canDisableThinking:false`、`defaultEffort:high`；DSH 却额外开放 `off:null` 与 `max:max`，且 DSH 没有按模型设置默认推理档的字段（只剩 route 级 `reasoning`，不适合混挂多种模型的 `ali`）。
4. **确定缺口 3（两路由 Wire 兼容）**：DSH 默认会给这两个网关发送 `store:false`、`stream_options:{include_usage:true}` 以及输出上限（字段名默认 `max_completion_tokens`，默认值 128000，受 context clamp），而 WorkBuddy 请求体三者都不发，WorkBuddy 对这两个 id 需要发上限时用 `max_tokens`。可用模型级/路由级 `compat` 收敛字段名与屏蔽 `store`/`stream_options`；输出上限本身 DSH 没有关闭开关。
5. **DSH 根本没有对应字段**：`supportsToolCall`、`supportsReasoning`（以 `reasoningEfforts` 间接表达）、`useCustomProtocol`（URL 归一化）、`reasoning.defaultEffort`（仅 route 级 `reasoning`，无 per-model 默认）、`reasoning.canDisableThinking`/`onlyReasoning`（只能通过是否声明 `off` 间接表达）、`vendor`。
6. **默认容量与输出上限风险**：两个模型在 DSH 均未配 `contextWindow`/`maxTokens`，DSH 对未描述模型回落 `contextWindow=1,000,000`、`maxTokens=128,000`。`maxTokens` 不仅声明能力，还经 pi-ai `buildBaseOptions` 的 `options?.maxTokens ?? model.maxTokens` 进入每次请求，默认发送 `max_completion_tokens=128000`，再经 `clampMaxTokensToContext` 按上下文窗口与输入估算收紧。`contextWindow=1M` 可能高于实际上限，导致压缩/溢出判断偏晚；需按上游真实容量补值，不能拍脑袋。

## 一手来源

| 代号 | 来源 | 说明 |
|---|---|---|
| WB-MODELS | `~/.workbuddy/models.json`（本机，已脱敏读取） | WorkBuddy 5.13.2 持久化的两个自定义模型条目；不引用 `apiKey` |
| WB-SERVER | `E:\AI工作区\dsh-dispatch-center\.scratch\wb-src\server.js`（gitignored 只读副本） | WorkBuddy 5.13.2 服务端构建产物；引用处给函数名 + 字节偏移，便于回查 |
| WB-PANEL | `.scratch/wb-src/ModelsSettingsPanel.js`（gitignored 只读副本） | 自定义模型设置面板的默认值/持久化逻辑 |
| DSH-CFG | `C:\Users\19563\.dsh\profiles\desktop\cordis.patch.yml` 第 779–985 行 | `llm-pi-ai` providers 当前配置；行号对应本机当前文件 |
| DSH-PI-AI | `resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/src/{config,catalog,adapter,models,provider}.ts` | DSH 安装包内插件源码（从 app.asar 解出只读核对） |
| DSH-LLM | `dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js` 的 `resolveCallWithInfo` | `defaultMaxTokens` / `defaultEffort` 的请求落值 |
| PI-AI | `dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js`、`dist/api/simple-options.js` | 实际 OpenAI-completions 请求体、compat 探测，以及 `streamSimple`/`buildBaseOptions` 对 `maxTokens` 的默认取值（行号为解出的 dist 文件） |

## 当前值快照

### WorkBuddy（WB-MODELS，已脱敏）

`deepseek-v4.1-flash-1214`：
- `vendor: Custom`；`url: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`
- `supportsToolCall: true`、`supportsImages: true`、`supportsReasoning: true`、`useCustomProtocol: false`
- `reasoning: { defaultEffort: "high", supportedEfforts: ["medium","low","high"], canDisableThinking: false }`
- 未出现字段：`input`（模态用 `supportsImages` 表达）、`maxInputTokens`、`maxOutputTokens`、`contextWindow`、`temperature`、`maxImageCount`、`onlyReasoning`、`disabledMultimodal`。

`gpt-6.3-astra`：
- `vendor: Custom`；`url: https://gptch.cloud/v1`
- `supportsToolCall: true`、`supportsImages: true`、`supportsReasoning: true`、`useCustomProtocol: false`
- `reasoning: { supportedEfforts: ["low","medium","high"] }`（无 `defaultEffort`、无 `canDisableThinking` 键）
- 其余字段同上均未出现。

### DSH（DSH-CFG）

| 路由/模型 | 当前配置 |
|---|---|
| `ali`（第 914–969 行） | `api: openai-completions`；`baseURL: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`；`apiKeyEnv: ALI_API_KEY`；无路由级 `compat`/`reasoning` |
| `ali/deepseek-v4.1-flash-1214`（第 959–969 行） | `input: [text, image]`；`reasoningEfforts: {off: null, low: low, medium: medium, high: high, max: max}`；未配 `contextWindow`/`maxTokens`/`compat` |
| `gptech`（第 868–887 行） | `api: openai-completions`；`baseURL: https://gptch.cloud/v1`；`apiKeyEnv: GPTECH_API_KEY`；无路由级 `compat`/`reasoning` |
| `gptech/gpt-6.3-astra`（第 882–883 行） | 只有 `id`/`name`；未配 `input`/`reasoningEfforts`/`contextWindow`/`maxTokens`/`compat` |

## 逐字段对照表

### A. 连接、URL、协议

| 字段 | WorkBuddy 值 | DSH 当前值 | DSH 是否支持及源码依据 | 建议取值 | 对速度/稳定性影响 |
|---|---|---|---|---|---|
| 模型 id | `deepseek-v4.1-flash-1214`；`gpt-6.3-astra` | 两个 id 均一致 | 支持；`models[].id` 必填（DSH-PI-AI `config.ts:364-367`） | 保持 | 一致则路由选择、Header、缓存键稳定 |
| `url` / `baseURL` | 两条分别为 `.../compatible-mode/v1`、`https://gptch.cloud/v1` | 完全相同 | 支持；provider `baseURL`（`config.ts:115`、`provider.ts` 构建）；pi-ai 把 `model.baseUrl` 交给 OpenAI SDK（PI-AI `:503-508`），README 明确模型请求按配置的 `baseURL` 原样使用 | 保持 | 当前已对齐；不要手动拼 `/chat/completions` 到 `baseURL` |
| `useCustomProtocol` | 两条均 `false` | 无此字段；固定按 `api` 选择协议 | **不支持**该独立开关。DSH `api` 可选 `openai-completions`/`openai-responses`/`anthropic-messages`/`google-generative-ai`（`provider.ts` `PROTOCOLS`）；没有 WorkBuddy 的 `normalizeChatCompletionsUrl`（WB-SERVER `@3481111-3481400`：去尾部 `/`、循环剥离已有 `/chat/completions`、保留 query/hash、再追加 `/chat/completions`；为 true 时原样使用） | 保持 `useCustomProtocol:false` 语义：DSH 配根地址（到 `/v1` 为止）。若将来网关要求非标准完整 URL，DSH 需改 `baseURL`/代理或新增协议支持，不能靠字段开关解决 | 当前两条 URL 都是 `/v1` 根地址，双方最终都请求 `/v1/chat/completions`，无差异；若误把完整 `/chat/completions` 填进 DSH `baseURL`，存在重复拼接风险，会 404/400 |
| `api` 协议 | 自定义模型走 Chat Completions（`normalizeChatCompletionsUrl`；`buildRequest` 发 `/chat/completions`） | `openai-completions` | 支持；`api: openai-completions` | 保持 | 已对齐 |
| `vendor` | `Custom` | 无对应字段；路由 `displayName` 只是显示名 | **不支持**；模型字段仅 `id/name/contextWindow/maxTokens/input/reasoningEfforts/compat`（`config.ts:349-362`、`catalog.ts:727-764`） | 忽略（仅展示信息） | 无通信影响 |
| `apiKey` | 条目内有密钥（已脱敏，不引用） | 用 `apiKeyEnv` 引用环境变量/凭据（`config.ts:103-105`） | 支持；DSH 用凭据引用而非明文配置字段（`config.ts:105`、`apiKeyEnv` schema 第 373 行） | 维持 `ALI_API_KEY`/`GPTECH_API_KEY`，不要把明文写入仓库/笔记 | 不改变鉴权头形态；避免密钥泄露 |

### B. 输入模态与工具能力

| 字段 | WorkBuddy 值 | DSH 当前值 | DSH 是否支持及源码依据 | 建议取值 | 对速度/稳定性影响 |
|---|---|---|---|---|---|
| `supportsImages` / `input` 模态 | 两条均 `supportsImages:true` | `ali/1214` 已配 `input:[text,image]`；`gptech/gpt-6.3-astra` 未配 `input`，路由无 `defaultInput`，按 `[text]` | 支持；模型字段 `input?: PiAiModality[]`（`config.ts:353-356`、`catalog.ts:727-753`）；缺省回落 `defaultInput`，全局默认 `['text']`（`config.ts:81-91,382,553-556`）；运行时若消息含图且 `!model.input.includes('image')` 抛 `UNSUPPORTED_CONTENT`（`adapter.ts:457-460`） | `gptech/gpt-6.3-astra` 增加 `input: [text, image]`；`ali/1214` 保持 | 不配则 gptech 一发图就报错拒答（稳定性直接受损）；配置后可正常走视觉请求；图片会受 DSH 图片预算/压缩（默认 20MiB、50 张、2000px、总像素 2048²，`config.ts:44-73`）影响首 token 延迟 |
| `supportsToolCall` / 工具声明 | 两条均 `true`；`buildRequest` 在调用方传入 `tools` 时直接放入请求体（WB-SERVER `@3497769` 附近：`n.tools&&n.tools.length>0&&(l.tools=structuredClone(n.tools))`） | 无能力字段可配；DSH 在上下文有工具时下发 `tools` | **DSH 无 `supportsToolCall` 字段**；pi-ai `buildParams` 在 `transcriptTools.requestTools.length > 0` 时写 `params.tools`（PI-AI `:551-556`），不检查模型能力位；DSH `compat` 也无该开关 | 无需配置（两边均 true，行为一致）。若未来接不支持工具的模型，DSH 不能在模型配置层关闭工具，只能在 agent/工具层不用工具 | 当前无影响；若误配不支持工具的模型，DSH 仍下发工具，网关可能 400 |
| `supportsImages` 在 WorkBuddy 的适配 | 传入 `adaptChatCompletionsBody` 的 `supportsImages`（WB-SERVER `@3492521-3492538`）；另有 `prepareChatCompletionsBody` 可按 `flattenImageContentToText`/`stripToolDefinitions` 扁平化图片或剥离工具（见 WB-SERVER） | DSH 用 `input` 能力在发请求前校验/拒图（`adapter.ts:457-460`） | 同上 | 同上 | 同上 |
| 图片相关限制 | models.json 未出现 `maxImageCount`/`disabledMultimodal`；无模型级图片数限制 | DSH 路由默认 `maxRequestImages=50`、`maxRequestImageBytes=20MiB`、单图 2000px/总像素预算（`config.ts:44-73,391-397`） | 支持路由级图片预算字段（`config.ts:178-208,391-397`） | 先保持默认；若网关限制严格再按网关文档调低 | 预算过大可能触发网关 413；超限时 DSH 先把最老图片替换为文本占位（`config.ts:178-183`），影响多图长会话成本与稳定性 |

### C. 推理能力与默认推理档

| 字段 | WorkBuddy 值 | DSH 当前值 | DSH 是否支持及源码依据 | 建议取值 | 对速度/稳定性影响 |
|---|---|---|---|---|---|
| `supportsReasoning` | 两条均 `true` | `ali/1214` 通过 `reasoningEfforts` 声明为推理模型；`gptech/gpt-6.3-astra` 未声明 → `reasoning=false` | 支持“是否推理”的间接表达；未配 `reasoningEfforts` 且无安装目录基线时 `resolveModelReasoning` 返回 `{reasoning: base?.reasoning ?? false}`（`catalog.ts:835-848`）；`reasoningInfo` 对非推理模型返回 `{}`（`adapter.ts:206-210`） | `gptech/gpt-6.3-astra` 增加 `reasoningEfforts: {low: low, medium: medium, high: high}`（见下） | 不配则 DSH 永不发送 `reasoning_effort`，模型只用网关默认档，且界面不可选；若网关默认低档/关闭，质量会掉，若默认高档则与 WorkBuddy 默认不可控 |
| `reasoning.supportedEfforts` / `reasoningEfforts` | 两条均为 `["low","medium","high"]` | `ali/1214`: `{off:null, low, medium, high, max}`；`gptech/gpt-6.3-astra`: 未配 | 支持；`reasoningEfforts` dict 把 DSH 档位映射为 wire 值；未列档位被填 `null` 表示不支持；声明 `off` 只允许值为 `null`；`max` 属于 DSH `THINKING_LEVELS`（`catalog.ts:69-80,835-889`） | `ali/1214` 改为 `{low: low, medium: medium, high: high}`，删掉 `off:null` 与 `max:max`；`gptech/gpt-6.3-astra` 新增 `{low: low, medium: medium, high: high}`。`off` 是否加回见下一条 | 删 `max` 防止选到 WorkBuddy 未声明档位被网关 400；删 `off` 防止界面暗示可关闭推理但实际省略字段仍按网关默认思考（速度幻觉）；补 gptech 档位后可按任务调速（低档更快、高档更稳） |
| `reasoning.defaultEffort` | `ali/1214`: `"high"`；`gptech/gpt-6.3-astra`: 未出现（UI 默认另算，见未证实点） | DSH 无 per-model 默认字段；`ali/1214` 因声明了 `off`，隐含默认档为 `off`；`gptech` 无默认档 | **无 per-model `defaultEffort` 字段**。仅 provider 级 `reasoning`（`config.ts:164-165,384`）与“未指定时若有 `off` 则默认 `off`”的隐含逻辑（`adapter.ts:171-182,387-391`）；请求最终 `reasoningEffort ?? profile.reasoning`（`adapter.ts:443-446`） | 不建议在 `ali`/`gptech` 这种混挂多模型的 route 上设 `reasoning: high`（会对路由下非推理/不支持 high 的模型统一施加，`resolveReasoningLevel` 抛 `UNSUPPORTED_REASONING_EFFORT`，`adapter.ts:184-196`）。对 `ali/1214` 删除 `off` 后，不选档时线缆不发 `reasoning_effort`，与 WorkBuddy 默认 `high` 时上游实际默认一致（需实测确认）；若希望 DSH 强制默认 `high`，只能通过实际请求选定/上层默认，配置层无法单模型表达 | DSH 无法精确复刻“默认 high”的声明；删 `off` 可让 UI 不再误报默认可关，同时避免显式 `reasoningEffort=off` 被 DSH 当真关闭（实际线上仍无字段）。这属于速度预期管理 |
| `reasoning.canDisableThinking` | `ali/1214`: `false`；`gptech`: 未出现，面板默认 `true` | 无对应字段；`ali/1214` 当前却开放 `off`；`gptech` 无档位 | **无 `canDisableThinking` 字段**；只能通过是否在 `reasoningEfforts` 中声明 `off` 间接控制（`catalog.ts:835-889`）。DSH README 明确：选择 `off` 不保证真关闭，Chat Completions 默认会省略推理字段而让网关默认生效（README `Run with reasoning and wire compatibility` 段） | `ali/1214` 不声明 `off`（对齐 `canDisableThinking:false`）；`gptech` 是否声明 `off:null` 取决于是否要提供“关闭”选项：若声明，DSH 会发空推理字段，实际是否停止思考由网关决定，需探针验证后再决定 | 不删 `off`：用户选择 off 以为更快，实际模型仍思考，表现为“选择无效/时快时慢”；删掉后语义诚实，但 UI 不提供关闭选项 |
| `reasoning.onlyReasoning` | 两条模型均未出现（默认 false） | 无对应字段 | **不支持**；DSH 无 `onlyReasoning` 开关，只能通过 `reasoningEfforts` 不含 `off` 表达“必须推理” | 当前两边都不需要；若未来模型只能推理，就不声明 `off` | 无当前影响；仅影响 UI 是否暴露 off |
| 推理 wire 形态（`reasoning_effort`） | `buildRequest` 仅在 `n.reasoning?.enabled===true` 且 `n.reasoning?.level` 存在时写 `l.reasoning_effort = n.reasoning.level`（WB-SERVER `@3498136/3498178`）；随后 `adaptChatCompletionsBody` 可按 `compat` 改写/翻译（WB-SERVER `ReasoningEffortSupportRule` 等） | DSH 对两个 `gptch.cloud`/`aliyuncs` 域名自动探测 `thinkingFormat='openai'`、`supportsReasoningEffort=true`（PI-AI `detectCompat` `:1196-1245`）；有非 off 档位且声明推理时写 `params.reasoning_effort`（PI-AI `:658-666`） | 支持；`compat.thinkingFormat`/`supportsReasoningEffort` 可显式覆盖（DSH-PI-AI `config.ts:302-337`） | 保持默认 openai 探测；若实测发现某网关要求 `deepseek`/`qwen` 等形态，再按模型加 `compat.thinkingFormat` | 默认探测下与 WorkBuddy 的 `reasoning_effort` 一致；错配形态会导致推理不生效或 400 |

### D. `max_tokens`、容量与请求体兼容字段

| 字段 | WorkBuddy 值 | DSH 当前值 | DSH 是否支持及源码依据 | 建议取值 | 对速度/稳定性影响 |
|---|---|---|---|---|---|
| `maxOutputTokens` / `maxTokens` | models.json 两条均未出现 `maxOutputTokens`；`buildRequest` 仅在 `n.maxOutputTokens !== undefined` 时写 `max_tokens`（WB-SERVER `@3498136`），因此这两个自定义模型常规派发不发送输出上限；健康检查另固定传常量 `jL` | 两个模型均未显式配 `maxTokens`，但 DSH 默认回落 `defaultMaxTokens=128,000` 并写入 pi-ai 模型描述（`config.ts:78-79,145-150,380`、`catalog.ts:1052-1058`）。DSH 调用 `snapshot.models.streamSimple`（`dsh-llm-pi-ai/lib/index.js:2202`）；pi-ai `streamSimple` 调 `buildBaseOptions`（PI-AI openai-completions `:463-476`），后者取 `options?.maxTokens ?? model.maxTokens`（PI-AI `simple-options.js:31-56`）传给 `buildParams`，`:539-547` 在非空时写字段。**所以未显式配置 `maxTokens` 时 DSH 仍会默认发送输出上限**（`model.maxTokens=128000`，经 `clampMaxTokensToContext` 按 `contextWindow - input - margin` 收紧）。`resolveCallWithInfo` 只是在 adapter 暴露 `defaultMaxTokens`（即模型显式配了 `maxTokens`）时把它提前落成请求 `maxTokens`，并不阻止 pi-ai 对未显式配置的模型使用 `model.maxTokens` | 支持；模型 `maxTokens` 字段（`config.ts:352`、`catalog.ts:735-741`）既是模型能力值，也是 pi-ai 的请求默认值（`simple-options.js:36`） | 若要严格对齐 WorkBuddy“不带输出上限”，DSH 当前**没有关闭发送的开关**：`maxTokens` 必须为正整数，未配时默认 128000。建议先核实上游真实上下文并补 `contextWindow`（`clampMaxTokensToContext` 会据此收紧上限），再决定可接受的 `maxTokens`；不要把“未显式配置”误当成“wire 不带 max tokens”。若设自定义 `maxTokens`，同时配 `compat.maxTokensField: max_tokens`（见下一行） | 当前 DSH 每次请求固定带一个很大的输出上限，可能被上游计入配额/预占输出预算，导致网关 400 或排队延迟；上下文接近窗口时 clamp 会自动降上限。WorkBuddy 不带该字段，更多依赖网关默认。调小 `maxTokens` 可降低异常风险，但可能截断长回答（`finish=length`） |
| `maxTokensField`（`max_tokens` vs `max_completion_tokens`） | 先写 `max_tokens`；`MaxTokensFieldRule`（WB-SERVER `@3482509-3482614`）仅当 `caps.maxTokensField==='max_completion_tokens'` 或（未指定且 `modelId` 以 `o1/o3/o4/gpt-4.1/gpt-5` 开头）时换成 `max_completion_tokens`。这两个 id（`deepseek-...`、`gpt-6.3-astra`）不在回退前缀内，默认保留 `max_tokens` | DSH 两域名不在 `detectCompat` 特殊名单（PI-AI `:1226-1233,1245`），默认 `maxTokensField='max_completion_tokens'`；未配 `compat.maxTokensField`。由于 DSH 默认仍会发送输出上限，当前实际请求写的是 `max_completion_tokens=128000`（ctx 允许时） | 支持；`compat.maxTokensField` schema（`config.ts:308`，`catalog.ts:460`）；pi-ai 根据该值在 `:539-546` 二选一写字段 | 在两个模型的 `compat`（或整条路由 compat）显式设 `maxTokensField: max_tokens`，与 WorkBuddy 对齐。注意该字段只改 wire 名，**不会取消发送输出上限**；若完全不想发上限，需要改变 pi-ai/DSH 行为（当前配置层做不到） | 不设时 DSH 已发送 `max_completion_tokens`，只接受 `max_tokens` 的中转可能 400 拒单；显式设后与 WorkBuddy 同字段，稳定性更高 |
| `maxInputTokens` / `contextWindow` | models.json 未出现 `maxInputTokens`/`contextWindow` | 两个模型均未配；DSH 回落 `defaultContextWindow=1,000,000`（`config.ts:75-76,143-144,380`、`catalog.ts:1044-1051`） | 支持；模型 `contextWindow` 字段（`config.ts:351`、`catalog.ts:732-734`） | 先按上游文档核实实际上下文（`deepseek-v4.1-flash-1214`、`gpt-6.3-astra`）；本笔记不编造数字。核实后在两个模型条目补 `contextWindow` | 1M 若高于实际，发生在 DSH 认为未超限但上游报 context length 的阶段，可能反复重试/报错；若低于实际则过早触发压缩，增加延迟与信息损失 |
| `store` 字段 | WorkBuddy 请求体不写 `store`（`buildRequest` 构造字段仅 model/messages/stream/max_tokens/temperature/reasoning_effort/tools，`prepareChatCompletionsBody` 也不加） | DSH 默认 `supportsStore` 由 `detectCompat` 得 `true`（非特殊域名），pi-ai 写 `params.store=false`（PI-AI `:1239-1241,536-538`） | 支持；`compat.supportsStore`（`config.ts:303`）可显式 false 关闭发送（PI-AI `:536-538` 仅在 true 时写） | 两个模型或两条路由的 `compat` 加 `supportsStore: false`，对齐 WorkBuddy | 严格的中转网关可能因未知 `store` 字段 400；关闭后去除非必需字段，提升兼容性；若网关本身支持/需要 store，关闭也无副作用（WorkBuddy 即不发） |
| `stream_options`（含 usage 统计） | WorkBuddy 请求体不写 `stream_options`（WB-SERVER 同步检查无该字段；`buildRequest` 不构造） | DSH `supportsUsageInStreaming` 自动探测 `true`，pi-ai 写 `stream_options:{include_usage:true}`（PI-AI `:533-535,1243`） | 支持；`compat.supportsUsageInStreaming`（`config.ts:306`）可显式 false 关闭（PI-AI 仅 `!== false` 时写） | 若只求与 WorkBuddy 等价与最大兼容，设 `supportsUsageInStreaming: false`；若依赖 DSH 精确 token/成本统计，保留 true 并在真实网关上验证 | 关闭后避免不理解 `stream_options` 的网关 400；代价是流式响应可能不返回 usage，DSH 本地统计可能缺失/为 0。打开则依赖网关支持该字段 |
| `supportsDeveloperRole`（system 角色） | WorkBuddy `toWireMessage`/请求中保持系统/用户/工具消息角色；未看到 developer 角色写入 | DSH `detectCompat`: 非 `api.openai.com` 得 `supportsDeveloperRole=false`（PI-AI `:1237,1241`），实际已按 system 角色发送 | 支持；`compat.supportsDeveloperRole`（`config.ts:304`） | 维持默认（false），无需额外配置 | 已对齐；若误设 true，第三方网关可能不认 `developer` 角色而 400 |
| 工具/严格 schema compat | WorkBuddy 请求带 `tools` 原样（经兼容规则可清理工具 schema，`ToolSchemaSanitizeRule` 等）；未见严格模式默认开启 | DSH `detectCompat` 得 `supportsStrictMode=false`（PI-AI `:1268-1270`），不会擅自加严格工具约束 | 支持；`compat.supportsStrictMode`（`config.ts:322`） | 默认即可 | 保守不启用严格模式，减少网关拒绝 schema 的风险 |

## 建议改动清单（仅建议，未执行）

### 1. `gptech/gpt-6.3-astra`

```yaml
- id: gpt-6.3-astra
  name: gpt-6.3-astra
  input:
    - text
    - image
  reasoningEfforts:
    low: low
    medium: medium
    high: high
  # 建议：对齐 WorkBuddy 不发 store/stream_options，并把输出上限字段名改成 max_tokens
  compat:
    maxTokensField: max_tokens
    supportsStore: false
    supportsUsageInStreaming: false
```
- `contextWindow`/`maxTokens`：待核实上游真实容量后再补；未核实前不建议硬填。但需知即使不配 `maxTokens`，DSH 也已用默认 `128000` 发送 `max_completion_tokens`（受 `contextWindow` clamp，见 D 节）；`compat.maxTokensField: max_tokens` 只改字段名，不取消发送。
- `reasoningEfforts` 不含 `off` 时，DSH 不会提供关闭档；请求不选档时不发 `reasoning_effort`，与 WorkBuddy 无 `defaultEffort` 时的线缆形态一致。若希望 UI 有“关闭”，再评估 `off:`（值为 null）并实测网关省略字段是否真的停思考。

### 2. `ali/deepseek-v4.1-flash-1214`

- 保留 `input: [text, image]`（已对齐 `supportsImages:true`）。
- `reasoningEfforts` 收紧为：

```yaml
reasoningEfforts:
  low: low
  medium: medium
  high: high
```

- 删除 `off: null`（WorkBuddy `canDisableThinking:false`、`supportedEfforts` 不含 off）与 `max: max`（WorkBuddy 不含 max）。
- `compat` 同 `gptech` 模型：`maxTokensField: max_tokens`、`supportsStore: false`、`supportsUsageInStreaming: false`（可放模型级只影响这两条，避免波及其他 `ali` 模型）。
- DSH 不支持单模型 `defaultEffort: high`；删除 `off` 后不选档时线缆不发 `reasoning_effort`，预计落到上游默认（若上游默认确为 high 则与 WorkBuddy 等效，需实测确认）。
- `contextWindow`/`maxTokens`：同上待核实；未显式配 `maxTokens` 时 DSH 仍默认发送 `max_completion_tokens=128000`（受 context clamp）。

## 字段支持矩阵（DSH 有无对应配置）

| WorkBuddy 字段 | DSH llm-pi-ai 对应 | 支持情况 |
|---|---|---|
| `id` | `models[].id` | 支持 |
| `name` | `models[].name` | 支持 |
| `url` | provider `baseURL` | 支持（语义为根地址，不是完整 endpoint） |
| `apiKey` | provider `apiKeyEnv`（凭据引用） | 支持（不鼓励明文） |
| `supportsImages` | `models[].input`（含 `image`）或 `defaultInput` | 支持（间接） |
| `supportsToolCall` | 无 | **不支持配置层开关**；工具按会话工具列表直接下发 |
| `supportsReasoning` | `models[].reasoningEfforts` 存在与否 | 支持（间接） |
| `useCustomProtocol` | 无（无 URL 归一化开关，只有 `api` 协议选择） | **不支持** |
| `reasoning.defaultEffort` | 无 per-model；仅 route 级 `reasoning` + `off` 隐含默认 | **部分/不支持 per-model** |
| `reasoning.supportedEfforts` | `models[].reasoningEfforts` | 支持（需按 wire 名映射；DSH 额外支持 minimal/xhigh/max 键，但不应宣告上游不支持的档） |
| `reasoning.canDisableThinking` | 无直接字段；以是否声明 `off` 间接表达 | **不支持直接字段** |
| `reasoning.onlyReasoning` | 无直接字段；以不声明 `off` 间接表达 | **不支持直接字段** |
| `maxInputTokens` | `models[].contextWindow` | 支持 |
| `maxOutputTokens` | `models[].maxTokens`（既是能力值，也是 pi-ai 请求默认值；未配时回落 128000 并仍会发送，无法在配置层完全省略） | 支持（语义有细微差别） |
| `maxOutputTokens` 的 wire 字段名 | `compat.maxTokensField` | 支持 |
| `vendor` | 无（仅路由 `displayName` 展示） | 不支持/仅展示 |
| 自定义透传 `store`/`stream_options`/`thinkingFormat` 等 | `compat` 兼容开关（`supportsStore`/`supportsUsageInStreaming`/`maxTokensField`/`thinkingFormat` 等，见 `config.ts:302-337`） | 支持按需覆盖 pi-ai 自动探测 |

## 未证实点与边界

1. **WorkBuddy 运行时能力目录未完全展开**：`buildRequest` 中 `t.q(i.id,{requestHost,provider})` 会解析一个 caps 对象并传给 `adaptChatCompletionsBody`（WB-SERVER `@3498136` 附近）。本次只确认了 `models.json` 保存字段与通用适配器逻辑；没有逐一解析 WorkBuddy 5.13.2 内建 capabilities 表是否按 `token-plan...aliyuncs.com` / `gptch.cloud` 主机名注入 `thinkingFormat`、`maxTokensField`、`supportsReasoningEffort` 等覆写。因此 WorkBuddy 实际线缆可能与“自定义字段默认推导”有额外差异（尤其 DeepSeek 模型是否被识别为 `thinkingFormat=deepseek`）。
2. **未做真实请求探针**：本票禁止改配置/发请求，`max_tokens` vs `max_completion_tokens`、`store`、`stream_options` 在各中转网关上的真实接受度、`off` 省略推理字段时网关默认行为、`reasoning_effort=max` 是否 400，均为源码推断/预期影响，未实测。
3. **`gpt-6.3-astra` 的 WorkBuddy 默认推理档**：`models.json` 无 `defaultEffort`，面板保存逻辑只在有值时写入（WB-PANEL `@34490` 附近）；UI 未显式选择时最终发给 `buildRequest` 的 `reasoning.level` 走哪条兜底未做端到端追踪。
4. **上下文/输出真实容量**：`models.json` 两条均无 `contextWindow`/`maxInputTokens`/`maxOutputTokens`，因此 WorkBuddy 侧对这两个自定义模型如何取容量默认值未确认；DSH 的 1,000,000 / 128,000 只是未描述模型的兜底，不代表上游真实能力，但其中 `128,000` 会作为 `max_completion_tokens` 默认值实际发送（再按 1,000,000 上下文窗口 clamp）。
5. **工具能力声明**：WorkBuddy `supportsToolCall:true` 在服务端核心请求路径中仅见 `toModelInfoFromProduct` 序列化，未见运行时按该位剥离 `tools` 的路径（`prepareChatCompletionsBody` 只在显式 `stripToolDefinitions` 时剥离）；DSH 同样不按能力位过滤工具。两边“声明层”与“实际发送层”是否各自还有上层调用方门控未完全追踪，但两个模型均为 true，当前无差异。

## 参考源码定位（便于复核）

- WorkBuddy（WB-SERVER，字节偏移针对本机 WorkBuddy 5.13.2 的 `server.js` 快照）：
  - URL 归一化：`@3481111-3481400`（`normalizeChatCompletionsUrl`/`resolveChatCompletionsUrl`）
  - `buildRequest`：`@3497650-3498400` 附近；`max_tokens`、`reasoning_effort`、`tools` 写入点
  - `MaxTokensFieldRule`：`@3482509-3482614`
  - `adaptChatCompletionsBody`/`prepareChatCompletionsBody`：`@3492400-3492900`、`@3493600` 附近
  - `toModelInfoFromProduct` 能力字段序列化：`@561800-562500`
  - `canAutomationModelDisableThinking`：`@1991600-1991700`
- DSH-PI-AI：
  - 模型字段 schema：`src/config.ts:349-367`；provider 字段：`src/config.ts:102-211`、`src/config.ts:372-399`
  - `resolveModelReasoning`：`src/catalog.ts:835-889`；容量回落：`src/catalog.ts:1044-1077`；`configuredMaxTokens` 语义：`src/catalog.ts:945-955,1052-1058`
  - 推理默认档与请求选项：`src/adapter.ts:135-221,384-405,443-446,457-460,487-495`
  - 支持的协议：`src/provider.ts` `PROTOCOLS`
  - 安装包 README 字段说明：`README.md:79-105,138-148`
- DSH-LLM：`lib/index.js` `resolveCallWithInfo`（`maxTokens` 显式默认落值、`reasoningEffort`/`defaultEffort` 校验）；`dsh-llm-pi-ai/lib/index.js:2202` 调 `snapshot.models.streamSimple`
- PI-AI：`dist/api/openai-completions.js:463-476`（`streamSimple` → `buildBaseOptions`）、`:477-547`（OpenAI 客户端、`store`/`stream_options`/`max_tokens` 或 `max_completion_tokens` 字段、tools）、`:551-556`（tools 下发）、`:658-666`（`reasoning_effort`）、`:1196-1245`（compat 自动探测）、`:1287-1325`（显式 compat 覆盖）；`dist/api/simple-options.js:31-56`（`maxTokens: options?.maxTokens ?? model.maxTokens` 与 `clampMaxTokensToContext`）
