# WorkBuddy 5.13.2 自定义模型调用链 vs dsh-dispatch `dispatch_model`（DSH `ali` / `gptech`）

研究票：#2（`yakumoringo/dsh-dispatch-center`）。基线：`test/experiment` @ `440f90d`。
研究分支：`research/workbuddy-dispatch-callchain`。本笔记只读取证，不改业务代码、不改配置、不输出任何密钥。

## 结论摘要（先看这里）

1. **两条链路不是同一种请求**：WorkBuddy 是「CodeBuddy CLI 完整 agent 轮次」；`dispatch_model` 是插件手工构造的单次 `ctx.llm.stream()` 请求。同样的字符串 prompt 会得到不同的 system/tools/消息/默认 token 上限。
2. **这两条 `models.json` 自定义模型不走 WorkBuddy 内建的 `buddy-model:` 回环代理**：`CustomModelsProductProvider` 直接把 `~/.workbuddy/models.json` 合并进 product config；仅 `buddy-model:` 前缀的模型会被 `stampProductConfiguration` 改写为 `http://127.0.0.1:<port>/buddy-model/<id>`。本地 `custom-local:` 则走 llama-server，是另一条线。
3. **URL 结论（两者一致，路径不同）**：WorkBuddy CLI 对 `useCustomProtocol !== true` 的自定义模型强制 `normalizeChatCompletionsUrl()`，最终追加 `/chat/completions` 并去掉重复后缀；DSH 把 `baseURL` 原样交给 OpenAI SDK，由 SDK 追加 `/chat/completions`。本次两条模型最终都是 `<base>/v1/chat/completions`。
4. **鉴权**：WorkBuddy 从 product config 的模型条目读取 `apiKey`（先做环境变量占位符解析），CLI 的 `ModelProvider` 将其设为 `Authorization: Bearer <key>` 并另设自定义 API-key 头；DSH 经 credentials 服务按 `apiKeyEnv` 解析，pi-ai 的 OpenAI SDK 发 `Authorization: Bearer <key>`，另加 DSH attribution 头。
5. **请求体默认值差异最大**：DSH `dispatch_model` 即使不传 `max_tokens`，pi-ai 也会用模型默认 `maxTokens`（未配置时 128000）并发出 `max_completion_tokens`；同时固定带 `stream: true`、`stream_options.include_usage: true`、`store: false`。WorkBuddy CLI 是 agent 请求体，带自己的完整 system/tools/上下文；`supportsToolCall:false` 时才裁掉 `tools/tool_choice`。
6. **推理默认值**：`models.json` 中 `deepseek-v4.1-flash-1214` 有 `reasoning.defaultEffort: "high"`；DSH `ali` 模型只声明了 `reasoningEfforts`（off/low/medium/high/max），没有 route 默认 effort，`dispatch_model` 不传 `reasoning_effort` 时不会发该字段；`gpt-6.3-astra` 在 DSH 侧未声明 `reasoningEfforts`，视为非 reasoning 模型。
7. **超时**：WorkBuddy CLI 默认首 token 超时和流空闲/超时都是 1,200,000 ms（20 分钟，可用 `CODEBUDDY_FIRST_TOKEN_TIMEOUT_MS` / `CODEBUDDY_STREAM_TIMEOUT_MS` 覆盖）；DSH `dispatch_model` 默认整个派发 120,000 ms（最大 600,000 ms，跨所有工具轮次共享），适配器另有默认 300,000 ms 流空闲看门狗。
8. **重试**：WorkBuddy CLI 的请求级重试默认 8 次（上限 15，`CODEBUDDY_MAX_RETRIES`），指数退避 base 1s、上限 32s、±10% 抖动，重试 408/409/429/5xx（排除 570–579）；DSH 这条链路**不重试**：`dispatch_model` 直接调 `ctx.llm.stream()`，pi-ai 适配器和 OpenAI SDK 都设 `maxRetries: 0`，`dsh-llm-retry` 只挂在 agent 循环上。
9. **限流/排队**：WorkBuddy 已查链路未见 provider 级 RPM/并发队列，靠 429 重试退避；DSH 号池对 `ali`/`gptech`（`llm-pi-ai` 是 config carrier → pool）启用 JSON 的 `concurrency: 1, rpm: 30`，429 后 cooldown 起始 60s、上限 900s（有 Retry-After 则优先），cooldown 期间直接失败不自动重试。
10. **流式解析**：WorkBuddy CLI 自建 SSE 解析（`parseSSEChunk`、`[DONE]`、reasoning/text/tool_calls、流前 JSON 错误探测）；DSH 由 OpenAI SDK 解析 SSE，pi-ai 转成内部事件；`dispatch_model` 丢弃 `reasoning-delta`、拼接 `text-delta`/`tool-call-delta`，并在无原生工具调用时尝试从文本恢复 DSML 工具调用。

> 以上 1–10 的逐条证据与「已证实/推测」拆分见下文。第 2、3、5、6、8、9 条是最容易解释行为差异的点。

## 取证范围与一手来源

- WorkBuddy 5.13.2 安装目录：`C:\Users\19563\AppData\Local\Programs\WorkBuddy\versions\5.13.2\resources\app.asar`，按 asar header 读取（脚本：`.scratch/wb-probe.mjs`；提取副本在 `.scratch/wb-src/` 与临时目录，均为只读分析副本）。
  - 成员 `main/server.js`（下面「pretty 行号」指按 `;{}` 插入换行的本地可读副本；同时给函数名和原始字符偏移便于复核）。
  - 成员 `main/env-product-provider.js`（`CustomModelsProductProvider`）。
  - 成员 `cli/dist/codebuddy-lite-wb.mjs`（解包后的 CLI，14,776,022 bytes，下面的字符偏移对应此文件）。
  - 成员 `main/buddy-model-overlay.js`、`main/buddy-model-proxy-runtime.js`、`main/daemon-app-server-main.js`（用于排除 `buddy-model:` 与 `custom-local:` 两条容易误认的链路）。
- WorkBuddy 配置：`C:\Users\19563\.workbuddy\models.json`（只检查结构；`apiKey` 已脱敏，仅用于确认存在与字段名，不记录值）。
- DSH profile：`C:\Users\19563\.dsh\profiles\desktop\cordis.patch.yml`（`llm-pi-ai` 配置在 779 行起；`gptech` 868–888 行；`ali` 914–970 行；只读，未打印密钥）。
- 号池与插件状态：`C:\Users\19563\.dsh\dsh-dispatch\store.json`（只读并脱敏）。
- DSH 安装：`C:\Users\19563\AppData\Local\Programs\DeepSeek Harness\resources\app.asar`，只读提取：
  - `dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`
  - `dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js`
  - `dsh/node_modules/@earendil-works/pi-ai/dist/api/simple-options.js`
  - `dsh/node_modules/@deepseek-ai/dsh-llm-retry/src/index.ts` 与 `README.zh.md`
- 插件源码（本仓库基线 `440f90d`）：`index.js`、`lib/throttle.js`、`lib/route-owner.js`、`lib/model-settings.js`、`store.js`、`docs/DETAIL.zh.md`。

## 一、WorkBuddy 链路（已由源码证实）

### 1.1 `~/.workbuddy/models.json` 的读取与注入

- 文件是数组；本机两条：
  - `deepseek-v4.1-flash-1214`：`url=https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`，`useCustomProtocol=false`，`supportsToolCall=true`、`supportsImages=true`、`supportsReasoning=true`、`reasoning.defaultEffort=high`、`supportedEfforts=[medium,low,high]`、`canDisableThinking=false`。
  - `gpt-6.3-astra`：`url=https://gptch.cloud/v1`，`useCustomProtocol=false`，`supportsToolCall=true`、`supportsImages=true`、`supportsReasoning=true`，`reasoning.supportedEfforts=[low,medium,high]`，无 `defaultEffort`。
- `main/env-product-provider.js` 的 `CustomModelsProductProvider`（class 起于 raw char ≈181）：
  - `getUserConfigPath`（≈721–901）：优先 `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR`，否则 product 为 WorkBuddy 时用 `~/.workbuddy/models.json`；同时监视项目工作区 `.workbuddy/models.json`（≈361–541、3861–4221）。
  - `provide`（≈2341–2521）：`productFeatures.CustomModelsJSON` 为真时读取用户级文件；`extractConfig` 接受数组或 `{models, availableModels}`；`models` 过滤后补 `disabled:false`。
  - `decorateCustomModels`（≈5881–6241）：给模型补 `tags`（`custom` tag，common 中常量 `eo=custom`、`to=custom:`、`no=custom-local:`），`url` 标记；`CustomModelIdPrefix` feature 开启时才给非 `custom-local:` ID 加前缀。`resolveModelEnvVariables` 会先解析 `apiKey` / `url` 中的环境变量占位符。
  - 文件变更后 1s 防抖 `sync()` 重建 product config（`debounceSync`，≈1801–2161）。
- 这两条 URL 是外网 HTTPS，ID 也不是 `custom-local:` 或 `buddy-model:`。`daemon-app-server-main.js` 把 `custom-local:` 交给 llama-server（`resolveModelLaunchArgs` raw char ≈58955、`ensureLocalModelReady` ≈220534）；`main/buddy-model-overlay.js` 的 `stampProductConfiguration` 只处理 `id.startsWith('buddy-model:')` 的模型，并由 `main/buddy-model-proxy-runtime.js` 提供回环代理。由此**推断**（非实机抓包）：这两条走 CLI 直连上游，而不是回环代理。

### 1.2 URL 归一化与最终 URL

- `cli/dist/codebuddy-lite-wb.mjs` 的模型 URL 选择（raw char ≈4,603,500–4,606,500；`isCustomModelRequest` 定义在 raw char ≈11,761,612）：
  - 若模型 `useCustomProtocol` 为真：直接使用模型 URL（日志 `useCustomProtocol=true, URL passthrough`）。
  - 否则若 `api` 表示 Responses API：走 `normalizeResponsesUrl`。
  - 否则若 `isCustomModelRequest(N,F)`（ID 以 `custom-local:` / `custom:` 开头，或 `trustLevel===CUSTOM`，或 `tags` 含 `custom`）为真：调用 `normalizeChatCompletionsUrl(F.url)`；否则用 `F.url`。
  - 最后还有一次去重：若非 `useCustomProtocol` 且 URL 匹配 `/chat/completions`，再调用 `normalizeChatCompletionsUrl`。
- 同一 CLI 内的 `normalizeChatCompletionsUrl`（raw char ≈4,604,?；与 `main/server.js` 中同名函数逻辑一致）：
  - 先把 query/fragment 切出；对 path 去掉尾部 `/`；只要以 `/chat/completions` 结尾就切掉并再去尾部 `/`；最后拼回 `${path}/chat/completions${query/fragment}`。
- 因此本机两条（`useCustomProtocol:false`）：
  - deepseek → `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions`
  - gpt-6.3-astra → `https://gptch.cloud/v1/chat/completions`
- `main/server.js` 内有另一份 `openai-compatible` 客户端（pretty 57212–58275：`normalizeChatCompletionsUrl`、`resolveChatCompletionsUrl`、`requestHeaders`、`buildRequest`、`languageModel`），`requestHeaders`（pretty 57369–57375）设置 `Content-Type: application/json`、`Accept: text/event-stream, application/json`（流式）或 `application/json`，并在 `apiKey.trim()` 非空时设 `Authorization: Bearer <key>`；`buildRequest`（pretty 58088–58135）设置 `model`/`messages`/`stream`，按需带 `max_tokens`、`temperature`、`reasoning_effort`（仅 `reasoning.enabled===true && level`）和 `tools`，随后经 `prepareChatCompletionsBody`/`adaptChatCompletionsBody` 做兼容裁剪。已知调用点至少包括 `testLocalCustomModelConnectivity`（pretty 58276 起，超时 `AL=30000`，`maxOutputTokens=1`，prompt `Reply with OK.`）；**不能仅凭这份代码断言主聊天走这条客户端**。

### 1.3 鉴权头（已证实 + 需抓包边界）

- `cli/dist/codebuddy-lite-wb.mjs` 的 `ModelProvider` 头部构造（raw char ≈4,587,200 一带）：先从 product config `models` 中找到当前 modelId，取 `apiKey`；`resolveConfiguredApiKey(i,c)` 结果非空时：
  - `N[yr.API_KEY_HEADER] = $`
  - `N[y4.HttpHeaders.AUTHORIZATION] = 'Bearer ' + $`
  - 随后 `applyIOADefaultHeaders(...)`。
- 请求准备阶段（raw char ≈4,606,000–4,607,000）会合并用户/会话/内部 headers 与 `customPassthroughHeaders`，并显式 `delete Q.authorization; delete Q['user-agent']`，随后对 `AUTHORIZATION` 与 `API_KEY_HEADER` 只做 sessionId 占位符替换；最终实际发出的认证头由上述头部构造/后续处理器决定。**最终线上是否同时带 `Authorization` 与 `x-api-key` 需用本地 mock 抓包确认**（见「未证实」）。
- 本机两条模型没有自定义 `headers` 字段；`models.json` 的 `apiKey` 已存在（脱敏检查），两条 `useCustomProtocol` 均为 false。

### 1.4 请求体（CLI agent 轮次，已证实的部分）

- CLI 在 raw char ≈4,606,300–4,609,000 准备 Chat Completions 请求体：
  - 传入的 body 若是字符串/对象则解析成对象；`model` 可被请求覆盖；`model` 为 `custom-local:` 时去前缀。
  - 调用 `prepareChatCompletionsBody(ef,{flattenImageContentToText: tags 含 custom 且 supportsImages===false, stripToolDefinitions: isCustom && supportsToolCall===false && !SkipToolCallSupportCheck})`。两条模型两项能力都是 true，因此不会触发 flatten/strip。
  - 因此这是完整 agent 请求（带系统提示、历史、工具、上下文），不是最小单轮；完整字段随 CLI 的 agent 轮次和 product features 变化，本笔记不把它展开到每个默认值。
- CLI 的流式请求超时/取消会 POST `${new URL(N).origin}/v1/chat/completions/control`（`action:'stop'`，`signal=AbortSignal.timeout(2000)`）给 custom-local 模型（raw char ≈4,620,900）；本机两条不是 `custom-local:`，不走这条 cancel。

### 1.5 流式解析

- `parseSSEChunk`（raw char ≈4,579,688）自建解析：按行找 `data:`、跳过空行/`[DONE]`，`JSON.parse`；同时识别 Responses API 事件与 Chat Completions `choices[].delta`（`content`、`reasoning_content`/`reasoning`、`tool_calls`、`refusal`）、`finish_reason`、`usage`（含 `prompt_tokens/completion_tokens/total_tokens` 与 `credit` 等）。
- 流优先探测：`peekChatStreamJsonError` 在开始读取前识别非 SSE 的 JSON 错误响应并转成错误（raw char ≈4,584,? / 4,621,? 一带）；流内错误由 ModelProvider 重试循环处理。

### 1.6 超时

- CLI 常量：`DA=12e5`、`DT=12e5`（raw char ≈4,573,? 与 4,574,436 `resolveTimeoutMs` 附近）。
  - `CODEBUDDY_FIRST_TOKEN_TIMEOUT_MS` 覆盖首 token 超时，默认 1,200,000 ms（raw char ≈4,613,318）。
  - `CODEBUDDY_STREAM_TIMEOUT_MS` 覆盖流超时/空闲看门狗，默认 1,200,000 ms（raw char ≈4,618,754）；监控间隔约 1s，流超时报 `Stream timeout after <ms> idle`。
- 这属于 CLI 的模型请求层；WorkBuddy 主进程里另一条 `testLocalCustomModelConnectivity` 是 30,000 ms，不应混为聊天超时。

### 1.7 重试

- CLI `ModelProvider` 重试参数（raw char ≈4,587,244–4,589,300）：
  - `resolveRequestMaxRetries(CODEBUDDY_MAX_RETRIES)`：默认 `Dk=8`，解析为整数后 clamp 到 `DR=15`（≈4,574,?–4,575,?）。
  - 连接级重试默认 `Q9=3`；另有 401 独立重试：`resolveModel401MaxRetries(CODEBUDDY_MODEL_401_MAX_RETRIES)` 默认 **0**，延迟默认 `Dx=2000ms`（`CODEBUDDY_MODEL_401_RETRY_DELAY_MS`），失败时记录 `auth-401`。
  - 请求级重试：若 `force-retry` 可越过普通限制；HTTP 可重试集合见 `isRequestLevelRetryableStatus`（raw char ≈9,546,062）：`408/409/429`，以及 `500–599` 但排除 `570–579`；`QuotaExhausted` 不重试；429 还要求 `transientRateLimitBusinessCode`（或 force）。
  - 重试等待：`computeRequestRetryDelayMs`（≈4,575,?）优先用 `Retry-After`/server reset 时间；否则 `computeExponentialBackoffMs`（raw char ≈11,448,113）计算 `min(baseDelayMs * 2^(attempt-1), maxDelayMs) * (0.9 + 0.2*Math.random())`，默认 `base=1000`、`max=32000`；watchdog 开启时部分路径 `max=300000`。
  - 循环里每次重试记录 `retry_attempt`（kind=`request`、`connection`、`auth-401`、`unsupported-feature` 等）；对 400/422 可先尝试剥离不支持的请求特性再重试，见 raw char ≈4,585,?–4,586,?。
  - 说明：`CodeBuddy` 还有「gateway `retry_policy`」`forbid-retry`/`force-retry` 决策；本机未见改动，按默认路径理解。

### 1.8 限流 / 排队

- 在 `ModelProvider` + `CustomModelsProductProvider` + 产品配置的已查代码中，未发现按 provider 的 RPM/并发队列或全局排队器；请求并发由调用侧/HTTP 客户端自然并发，429 通过上述重试退避消化。
- 这是「已检查范围内未发现」，不是对整个 20MB CLI 的穷尽证明（见未证实）。

### 1.9 错误分类（两层）

- `main/server.js` 内建自定义模型客户端：`errorFromHttpResponse` / `reasonForStatus` / `reasonForCode`（pretty 57233–57356）：401/403→`Authentication`；429→`QuotaExhausted`（错误 code/type 含 quota/insufficient_quota/exhausted）否则 `RateLimit`；≥500→`ProviderInternal`；其他 ≥400→`InvalidRequest`；解析 `retry-after`（秒数或 HTTP-date）为 `retryAfterMs`；payload 内 `error` 字段→`errorFromPayload`；网络异常→`Network`；取消→`Aborted`；无 choice→`InvalidOutput`。`failureFromAiError`（pretty 582? 起）把它映射为 UI 失败码，如 `Authentication→UNAUTHORIZED`、`RateLimit/QuotaExhausted→RATE_LIMITED`。
- CLI 层：401 有独立重试路径；请求级按状态码/业务码判断；流内 JSON 错误、SSE 错误事件与 `finish_reason` 走 ModelProvider 自己的错误/重试流程。**两处客户端的错误枚举不同，不能把主进程的 `failureFromAiError` 当成 CLI 的行为**。

## 二、dsh-dispatch `dispatch_model` 链路（已由源码证实）

### 2.1 路由与配置

- `cordis.patch.yml`：`llm-pi-ai.config.providers`
  - `gptech`（868–888 行）：`displayName: cherryAI-新混合测试`，`apiKeyEnv: GPTECH_API_KEY`，`api: openai-completions`，`baseURL: https://gptch.cloud/v1`，模型列表包含 `gpt-6.3-astra`（882–883 行）；无 `models[].reasoningEfforts`、无 `compat`、无 `retryPolicy`。
  - `ali`（914–970 行）：`displayName: 阿里百炼tokenplan`，`apiKeyEnv: ALI_API_KEY`，`api: openai-completions`，`baseURL: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`，`deepseek-v4.1-flash-1214`（959–969 行）带 `input: [text,image]` 和 `reasoningEfforts: {off:null, low, medium, high, max}`；无 `compat`、无 `retryPolicy`。
- `store.json`：pool 中 `gptech/gpt-6.3-astra`、`ali/deepseek-v4.1-flash-1214` 均 `enabled:true`；`routePolicy` 只有 `{"trae":"pool"}`，即 `ali`/`gptech` 无 override；`throttle` 为 `{"concurrency":1,"rpm":30}`。
- `lib/route-owner.js`（64–71、133–137 行）：settings namespace 落在 `llm-pi-ai` / `pi-ai` 视为 config carrier → `pool`；`ali`/`gptech` 不属于内建账号，且未见 loopback/plugin marker，因此 `pool`（即使 host 不暴露 descriptors，也退化为 pool）。
- `index.js` 952–956：先验证 provider 已注册；`index.js` 927–929：`resolveProvider`（未指定时按号池顺序）后 `assertEnabledTarget`，未在号池启用的 pair 直接拒绝。
### 2.2 请求构造与 URL / 头 / 体

- `index.js` 1021–1026 构造请求：固定 `provider/model/messages`；`system`、`reasoningEffort`、`temperature`、`maxTokens`、`tools` 仅在调用参数存在时加入；`dispatch_model` 的 `max_tokens` 参数映射到内部 `maxTokens`。无 `max_tokens` 时内部为 undefined。
- 走 `ctx.llm.stream(request)`（`index.js` 1057），不是 agent loop；`dsh-llm-pi-ai` 的 `streamWithSnapshot`（index.js 2147–2212）解析 profile/model，`profileOptions`（1928–1940）把可选 `timeoutMs` 透传并把 `maxRetries: 0` 固定写入；随后 `snapshot.models.streamSimple(model, context, {...})`。
- `dsh-llm-pi-ai/lib/index.js`：
  - 模型物化 `resolveEntry`（700–731）：`baseUrl = request.baseURL ?? base?.baseUrl ?? providerBaseURL`，默认 `contextWindow=1e6`、`maxTokens=128e3`（915–928 常量）；`resolveModelReasoning`（610–633）：未声明 `reasoningEfforts` 时 `reasoning=base?.reasoning ?? false`，声明时生成 `thinkingLevelMap` 并 `reasoning:true`。
  - `baseURL` 原样进入 pi-ai 的 `new OpenAI({ apiKey, baseURL: model.baseUrl, ... })`（`pi-ai/.../openai-completions.js` 477–509），由 OpenAI SDK 拼 `/chat/completions`。
  - 鉴权：`streamWithSnapshot` 调 `this.config.resolveApiKey(...)`（2164），`profileOptions` 把 `apiKey` 传给 pi-ai；pi-ai `getClientApiKey`（37–43）要求非空（或显式 authorization / cf-aig-authorization），`new OpenAI` 使用该 key，OpenAI SDK 发 `Authorization: Bearer <key>`。headers 由 `requestHeaders`（1993–2010）准备并叠加 `attributionHeaders()`；profile 未配置 `headers`。
  - `profile.timeoutMs` 默认未定义（配置未设）；`streamIdleTimeoutMs` 默认 300,000ms（915、1045 行）；在看门狗下超时抛 `LlmError('...stream idle timeout after <ms>ms', 'TIMEOUT')`（2231）。
  - `profile.retryPolicy` 透传给上层（2095/3209 行一带），但 `dispatch_model` 直接调 `ctx.llm.stream()`；`dsh-llm-retry` README 明确：直接 `ctx.llm.stream()` 的消费方仍是单次尝试，因为原始流无法持久区分已发送分片（README.zh.md 12、32 行）。
- `pi-ai/.../openai-completions.js` 的 `stream`（78–141）：`requestOptions.maxRetries: 0`，并调用 `retryProviderRequest(..., { maxRetries: options?.maxRetries,...})`；`profileOptions` 与适配器都传 `maxRetries: 0`，所以实际不重试。
- `buildParams`（511–696）与 `detectCompat`（1196–1282）：
  - 固定 `stream: true`（524–532）。
  - `supportsUsageInStreaming` 默认 true → `stream_options: { include_usage: true }`（533–535）。
  - `supportsStore` 对非特殊 provider 默认 true → `store: false`（536–538；`ali`/`gptech` 的 baseURL 不命中 isNonStandard 列表，故为 true）。
  - `maxTokens`：适配器未传时，`buildBaseOptions`（`simple-options.js` 31–56）取 `options.maxTokens ?? model.maxTokens`，再 `clampMaxTokensToContext`；本机这两个 model 未配 `maxTokens`，用 default 128,000（短输入下通常 clamp 后仍为 128,000），`buildParams` 539–547 写入 `max_completion_tokens`（因为 `useMaxTokens` 仅对 deepseek.com/xai/moonshot/together 等为 true；`ali`/`gptech` 不命中）→ 这是与 WorkBuddy 默认行为的关键差异。
  - `temperature`：仅当 options 提供（dispatch 仅当调用方传 `temperature`）。
  - `tools`：仅当 request 有工具（dispatch 的 `tools` 参数会转为会话工具 schema，默认 `useTools=false` 不发）。
  - `reasoning_effort`：`thinkingFormat` 对 `ali`/`gptech` 为 `openai`（非 deepseek.com），`options.reasoningEffort` 存在且模型 `reasoning && supportsReasoningEffort` 时发；未传时，若 `thinkingLevelMap.off` 为字符串才发 off 值；`ali` 的 `off:null` → 不发，`gptech` `reasoning:false` → 不发。`resolveReasoningLevel` 也拒绝模型未声明的 effort（1963–1968 行）：对 `gptech/gpt-6.3-astra` 显式传 `reasoning_effort` 会报 `UNSUPPORTED_REASONING_EFFORT`（**据源码推理**；未实机调用）。

### 2.3 流式解析与返回

- pi-ai 用 OpenAI SDK 的 `client.chat.completions.create(..., {stream:true})` 消费 SSE；按块生成 text/thinking/toolCall 事件，并映射 finish reason（`stop/length/tool_calls/content_filter` 等；`content_filter` 在 pi-ai 转为 error，见 `mapStopReason` 1168–1189）。
- `dispatch_model` 的 `readStream`（`index.js` 210–285）：`text-delta` 追加文本；`reasoning-delta` **丢弃**；`tool-call-delta` 按 index 拼接 id/name/arguments；`block-end` 兜底；记录 `usage` 与 `finish`；若上游只给 finish 不给任何 delta，`finish` 驱动停止。无原生工具调用时用 `extractDsml` 从文本恢复 DSML。
- 输出：`reply` 为 trim 后文本（若空且有工具 trace，则输出 trace）；`finish_reason` 取 `finish?.kind`；错误时 `throw new Error('model request failed — ' + failureText(finish.failure))`；aborted 时区分超时/session abort（1157–1164）。

### 2.4 超时、错误、重试、限流

- 超时（`index.js` 15–17、950、967、180–204）：`timeout_ms` 默认 120,000ms、范围 1,000–600,000ms；一个 `deadline` 同时中止 `AbortController` 并 `Promise.race` `readStream` 的每次读取；跨工具轮次共享；超时报 `dispatch timed out after <ms> ms`。
- 重试：无。`pi-ai` 的 OpenAI SDK/适配器均 `maxRetries: 0`；没有 agent-loop 的 request-finish 钩子；所以 `dsh-llm-retry` 的默认 normal mode（README：`RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT/EMPTY_RESPONSE/INVALID_TOOL_ARGUMENTS` 最多 5 次、500ms→10s、10% 抖动）**不适用于** `dispatch_model`。
- 错误分类：pi-ai/适配器错误转为带 code 的 `LlmError`（`llm-pi-ai` README 与 index.js 2230–2234：idle→`TIMEOUT`，caller abort→`ABORTED`；其它由 pi-ai/OpenAI SDK）；`dispatch_model` 用 `failureText` 将 `code/status/message` 拼成错误文本；`classifyRateLimit`（`index.js` 136–159）用正则识别 `429/rate limit/too many requests/quota/tpm/rpm`（以及结构化 `retryAfterMs`，或错误文本里 `retry-after N s/ms`），然后上报 throttle。
- 限流（`index.js` 1034–1076；`lib/throttle.js`）：仅 `pooled` 的 provider 才有 `throttle.acquire/report`；`ali`/`gptech` 属 pool。
  - 默认每 provider `concurrency=1`、`rpm=30`（windowMs=60s）；JSON 设置同样 `1/30`；FIFO `queue`，按 `coolingUntil`/RPM 窗口定时放行；无可用 permit 时 `await throttle.acquire` 等待（直到 dispatch 超时或 abort）。
  - 429/rate-limit 上报后 cooldown：`retryAfterMs` 优先，否则 `cooldownMs * 2^(consecutiveFailures-1)`，初始 60,000ms，封顶 900,000ms；cooldown 期间 `acquire` 直接抛 `ThrottleCoolingError`，`dispatch_model` 转为 `"<provider> is cooling down after a rate limit — retry in N s"`；**不自动重试**。
  - `routePolicy` 之外的插件自有 route 不进入该 gate（本次两条是 pool，适用）。
- 提示：throttle 只在 pool 模式生效；如果调用方必须对齐 WorkBuddy 的 8 次重试，需要在 `dispatch_model` 外自行重试（并且当前 cooldown 会阻挡立即重试，除非等待 cooldown 或换 provider）。

## 三、逐项对照

| 维度 | WorkBuddy 5.13.2 自定义模型（两条） | `dispatch_model` → DSH `ali`/`gptech` | 证据等级 |
|---|---|---|---|
| 入口 | `CustomModelsProductProvider` 读 `~/.workbuddy/models.json` → product config → CodeBuddy CLI 完整 agent 轮次 | 插件 `dispatch_model` 手工构造单次请求 → `ctx.llm.stream` → `llm-pi-ai` → pi-ai → OpenAI SDK | 已证实（源码） |
| 最终 URL | `normalizeChatCompletionsUrl` 强制补 `/chat/completions`（`useCustomProtocol=false`）；两条：`.../compatible-mode/v1/chat/completions`、`https://gptch.cloud/v1/chat/completions` | `baseURL` 原样给 OpenAI SDK，SDK 补 `/chat/completions`；同样的两个最终 URL | 已证实（源码）；SDK 拼接为标准行为 |
| 鉴权 | CLI 取模型条目 `apiKey`（先解析 env 占位符），设置 `Authorization: Bearer <key>`（并设置 API-key 头；最终同时/覆盖关系待抓包） | credentials 服务按 `apiKeyEnv` 解析 → pi-ai `apiKey` → OpenAI SDK `Authorization: Bearer <key>`；另加 DSH attribution 头 | 已证实（源码）；线上头组合未抓包 |
| 请求体 | CLI agent 请求体：完整 system/历史/tools/上下文；`supportsToolCall:false` 才 strip tools；`supportsImages:false` 才 flatten 图片 | 单轮 `messages`（可带 system、tools loop）；`stream:true`、`stream_options:{include_usage:true}`、`store:false`；默认 `max_completion_tokens` 128000（受 context clamp）；`max_tokens` 参数映射为 `max_completion_tokens`；温度/推理按需 | 已证实（源码）；WorkBuddy 完整 body 细节未逐字段实测 |
| 推理 effort | `models.json` deepseek `defaultEffort=high`；gptech 只有 supportedEfforts | dispatch 默认不发 `reasoning_effort`；deepseek 可用 off/low/medium/high/max；gptech 未声明 reasoning → 默认不发且显式传 effort 会拒绝（推断） | 配置与适配器源码已证实；默认 effort 是否实际发往 wire 未抓包 |
| 超时 | 首 token 默认 1,200,000ms；流超时/空闲默认 1,200,000ms（均可用 env 覆盖） | 整个 dispatch 默认 120,000ms（最大 600,000ms，跨工具轮）；适配器 stream idle 默认 300,000ms | 已证实（源码） |
| 重试 | 请求级默认 8 次（上限 15），退避 1s→32s ±10%；408/409/429/5xx(非570–579)；401 默认 0 次，重试前可选刷新 | 单次尝试；OpenAI SDK 与适配器 `maxRetries:0`；无 agent loop retry 钩子 | 已证实（源码 + README） |
| 限流/排队 | 已查链路无 provider 级并发/RPM 队列；429 靠重试退避 | 号池 throttle：每 provider 并发 1、RPM 30，FIFO；429 cooldown 60s 起、封顶 900s；cooldown 立即失败 | 已证实（源码；WorkBuddy 的「无队列」限于检查范围） |
| 错误处理 | CLI 状态码/业务码重试分类；内建测试客户端另有 `failureFromAiError` 分类（UNAUTHORIZED/RATE_LIMITED 等） | `LlmError` code + `failureText`；超时/aborted 有明确文案；429 有 cooldown 分类；其余错误直接抛出 | 已证实（源码）；两者错误枚举不同，别混用 |
| 流式解析 | 自建 SSE 解析（`parseSSEChunk`），`[DONE]`、reasoning/content/tool_calls、usage/finish、流前 JSON 错误探测 | OpenAI SDK SSE；pi-ai 映射；dispatch 丢弃 reasoning delta，拼接 text/tools，支持 DSML 恢复 | 已证实（源码） |
| 用途/上下文 | 完整 IDE agent 轮次（有系统提示、工具、会话历史） | 独立 one-shot（不经 session 模型选择）；可选受限工具循环，默认无工具、无 system | 已证实（源码） |

## 四、未证实 / 推测（必须与证据分开）

1. **线上实际路径未抓包**：本笔记没有发起计费模型调用，也没有拦截真实 HTTPS。WorkBuddy CLI 的 product-gateway/relay、环境变量（如 `CODEBUDDY_BASE_URL`、`CODEBUDDY_SKIP_INTERNAL_HEADERS`）或 WorkBuddy 启动参数可能改变实际请求；DSH 桌面宿主版本可能覆盖默认模型配置（本笔记按当前 asar 内 `dsh-llm-pi-ai` / `pi-ai` 源码）。
2. **`models.json` 这两条是否经过 `custom:` ID 前缀/某个 relay**：`CustomModelsProductProvider.decorateCustomModels` 在 feature `CustomModelIdPrefix` 开启时才加前缀，已确认它们会被标为 `custom` tag；但本机 feature 开关与 CLI 最终 modelId 字符串未从运行中读取。无论是否加前缀，源码判定为 custom（`tags` 含 `custom`）。
3. **`buddy-model:` 回环代理不属于这两条**：仅根据 `stampProductConfiguration` 与 product provider 代码推导；若 WorkBuddy 运行时有额外包装把本地自定义模型也改写成 `buddy-model:`，则该链路会经过回环代理的 `/buddy-model/<id>`、本机专属 Bearer `wbbm_*`、以及上游 401 的一次 token 刷新。当前代码路径不支持这种改写。
4. **WorkBuddy 最终 HTTP 头组合**：代码同时出现 `Authorization: Bearer`、自定义 API-key 头，以及请求准备时删除继承 `authorization` 的逻辑；最终是单头还是双头、随后是否有拦截器重加，需本地 mock 抓包确认。
5. **WorkBuddy 自定义模型的 `temperature` / `top_p` / 默认 `max_tokens`**：`prepareChatCompletionsBody` 之前 body 由更高层 agent 构造，未逐字段穷举；本笔记只对 `stream`/`messages`/URL/headers/超时/重试给出可核证据。
6. **WorkBuddy CLI 的连接级/请求级重试分支细节**：默认值、退避函数、可重试状态码和 401 默认 0 次均有源码证据；某些 `force-retry`/`watchdog`/`gateway retry_policy` 组合受环境或服务端 header 影响，未实测。
7. **DSH `gptech/gpt-6.3-astra` 显式传 `reasoning_effort` 会报错**：由 `resolveReasoningLevel` 与 `resolveModelReasoning` 推导，未在本机实际 `dispatch_model` 调用验证。
8. **DSH 默认 `max_completion_tokens` 是否被宿主上层再裁剪**：由 `openai-completions.js` + `simple-options.js` + `dsh-llm-pi-ai` 默认 `maxTokens=128000` 推导；实际以一次 mock 抓包为准。
9. **WorkBuddy 是否有已查代码之外的排队器**：CLI 20MB，本笔记只核了 `ModelProvider`、custom provider、本地代理和 models 设置面板；未发现不等于不存在。
10. **`CustomModelIdPrefix` 的 `t.Wr` 具体值**：common 同时定义 `custom:`、`custom-local:`；服务端 `resolveModelDomain` 的去前缀代码在 `custom-local:` 分支上用 `t.Wr.length`，存在读错前缀长度的可能（低影响，需运行时确认）。

## 五、测量口径建议（可复现、无需真实密钥）

目标：把「配置/源码推导」变成「一次可审计的线上观测」，且不修改主工作区、不打印密钥。

1. **WorkBuddy 侧**：准备临时目录作为 `WORKBUDDY_CONFIG_DIR`（或 `CODEBUDDY_CONFIG_DIR`）的副本，在副本 `models.json` 把两条 URL 指向本地 HTTP mock（`http://127.0.0.1:<port>/v1`，`useCustomProtocol:false`），`apiKey` 用占位符（如 `TEST_PLACEHOLDER`）；启动隔离的 WorkBuddy profile 或 CLI，用固定 prompt 发一轮。mock 端记录：`method/url/query`、请求头名称与值格式（Bearer 长度/前缀，不落盘明文）、body JSON 的键集合、`stream`/`stream_options`/`store`/`max_completion_tokens`/`reasoning_effort`/`temperature`/`tools` 是否存在，以及 `model` 是否被加了前缀。**不要**改用户真实 `~/.workbuddy/models.json`。
2. **DSH 侧**：用一个副本 profile/独立沙箱（或用插件 tests/临时 ctx）把 `ali`/`gptech` 的 `baseURL` 指向同一个本地 mock，设置 `ALI_API_KEY`/`GPTECH_API_KEY` 为占位符；通过一次 `dispatch_model({provider:'ali',model:'deepseek-v4.1-flash-1214',prompt:'...'})`（以及 `gptech/gpt-6.3-astra`）观察 mock 记录。**不要**改真实 `cordis.patch.yml` 或 store。
3. **URL 归一化矩阵**：分别用 base 带/不带尾斜杠、已含 `/chat/completions`、带 `?x=1#f`、带自定义 path；期望 WorkBuddy `normalizeChatCompletionsUrl` 去重并保留 query；DSH 因为直接给 SDK，应出现 `<baseURL>/chat/completions` 行为（若 base 已含后缀是否重复，实测记录，不要凭本笔记推断）。
4. **鉴权矩阵**：mock 依次返回 401（一次）、429 + `Retry-After: 1`（一次）、500（一次）、200 SSE；记录两边的尝试次数、时间间隔、`Authorization`/`x-api-key` 是否存在/被替换；WorkBuddy 401 默认应 0 次重试（除非环境开了 401 重试），DSH 应只 1 次尝试；验证 proxy 路径时额外记录 `/buddy-model/<id>` 是否出现（预期本两条不出现）。
5. **流式/超时**：mock 发 SSE：首块延迟（比较首 token 超时）、中途静默（比较 DSH 300s idle 与 120s dispatch deadline 的先后）、finish_reason=`length` / `tool_calls` / `content_filter` / 缺 finish；比较 dispatch 的 `finish_reason`、丢 reasoning 行为与错误文案。
6. **排队与限流**：对 `ali`/`gptech` 同时发起 3 个 `dispatch_model`（mock 延迟 2s），记录同时在飞数量与开始时间间隔（预期并发 1、RPM 30 下顺序放行）；mock 返回一次 429 后立刻再发，记录 `dispatch_model` 是否立即报 cooling 及重试时间（不要把 cooldown 误判为模型故障）。WorkBuddy 侧并发发 3 个请求，记录是否无排队/全部并发，以及 429 后重试次数与间隔。
7. **记录最小集**：时间（UTC+8）、provider/model、请求 URL 的 path（保留 query）、body 键及关键值（白名单）、请求头名与脱敏后的值形态、响应首字节时间、总耗时、finish/错误 code、重试 attempt、同时在飞数。每组至少重复 2 次；对两个模型分别跑；日志中禁止出现任何完整 key/token。
8. **验收口径**：任一结论只有在抓到「实际到达 mock 的请求」后才从「推测」升级为「已证实」；源码结论与抓包结论冲突时，以当次安装版本与实测为准，并保留两边版本号、时间、命令与脱敏请求摘要。

## 附：本笔记未做的事

- 未修改业务代码、配置、~/.workbuddy/models.json、~/.dsh profile、号池 store 或 GitHub issue。
- 未调用任何计费模型；未输出任何 apiKey/token/secret。
- 未建立 PR。