# WorkBuddy 自定义模型侧基准（wayfinder #5）

- 票：wayfinder #5「采集 WorkBuddy 自定义模型侧基准数据」
- 基线：`yakumoringo/dsh-dispatch-center`，`test/experiment` @ `440f90d`
- 采集时间：2026-12-29（Asia/Shanghai）
- 脚本：[workbuddy-custom-model-baseline.mjs](./scripts/workbuddy-custom-model-baseline.mjs)
- 原始数据：[workbuddy-custom-model-baseline.json](./workbuddy-custom-model-baseline.json)
- 未改 WorkBuddy 配置、未改 DSH 配置、未输出任何密钥；只使用了 `~/.workbuddy/models.json` 中已有两条自定义模型的 key/URL。

## 测量入口与一致性边界

采用「与真实 WorkBuddy 自定义模型调用同构的最小请求复放」：直接向 `~/.workbuddy/models.json` 中的端点发 HTTP SSE，不经 WorkBuddy UI 或 CodeBuddy CLI agent 进程。这样隔离出上游端点 + 最简 HTTP 链路的延迟，便于之后与 DSH `dispatch_model` 对比。

与 WorkBuddy 源码链路的对齐点：
- 使用同一条目里的 `model id`、`baseURL`、`apiKey`、`useCustomProtocol=false`；URL 按 `normalizeChatCompletionsUrl` 规则归一化（追加 `/chat/completions` 并去重）。
- 请求头按 `requestHeaders`：`Content-Type: application/json`、`Accept: text/event-stream, application/json`、`Authorization: Bearer <apiKey>`。
- 请求体按 `buildRequest` 最小形状：`model`、`messages: [{role: 'user', content: '只回复：pong'}]`、`stream: true`；不带 `tools`、`system`、历史、`max_tokens`、`temperature`、`reasoning_effort`、`store`、`stream_options`。

未对齐的边界（结论限定）：
- **不是 WorkBuddy 客户端实测**：不包含 UI 渲染、CodeBuddy CLI agent 的 system prompt/工具/历史构造、账号池与会话调度开销。
- **不包含重试与超时策略**：单次尝试，不复制 WorkBuddy CLI 的默认 8 次重试与 20 分钟超时；因此这里的失败率是「单次首尝失败率」，不是 WorkBuddy 客户端最终失败率。
- **SSE 计时口径**：`ttfbMs` = 从发起 `fetch` 到首个含非空 `content` 或 `reasoning_content` 的 SSE 事件到达；`totalMs` = 从发起 `fetch` 到流结束。不是 UI 首字渲染时间，也没有把 `fetch` 前排队计入。
- 未设置 `reasoning_effort`：与 DSH `dispatch_model` 不传推理档时的口径对齐；WorkBuddy 面板默认档可能与之不同，故本数据不冒充 WorkBuddy UI 默认档体验。

## 采样方法

- 提示词：`只回复：pong`（所有模型、所有样本相同）。
- 串行执行：先每模型 1 次预热（不计入汇总，原始数据中 `phase=warmup`），再各 8 次正式样本；样本之间间隔 300ms；单次超时 120s。
- 模型两条：`deepseek-v4.1-flash-1214`（阿里百炼，`token-plan.cn-beijing.maas.aliyuncs.com`）与 `gpt-6.3-astra`（cherryAI，`gptch.cloud`）。
- 汇总口径：p50/p90 用最近秩法（`ceil(p*n)-1`），仅统计成功样本的延迟；成功率按首尝 8 次统计。

## 结果（8 次正式样本/模型）

| 模型 | 成功 | 状态码 | 首字 p50 | 首字 p90 | 首字范围 | 总耗时 p50 | 总耗时 p90 | 总耗时范围 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| deepseek-v4.1-flash-1214 | 8/8 (100%) | 200×8 | 284.9ms | 348.7ms | 247.2–348.7ms | 478.7ms | 577.0ms | 351.4–577.0ms |
| gpt-6.3-astra | 8/8 (100%) | 200×8 | 2739.8ms | 4161.7ms | 2062.7–4161.7ms | 2760.3ms | 4228.5ms | 2237.0–4228.5ms |

- 两模型均 8/8 `HTTP 200`、`finish_reason=stop`，未出现 429/5xx/超时/流错误。
- deepseek 8 次中 6 次出现 `reasoning_content`（0–90 字符；`total_tokens` 39–67），2 次为 0 字符（39 tokens）；其首字计时在出现 reasoning 时算首个 reasoning 事件。
- gpt-6.3-astra 8 次均无 `reasoning_content`，`total_tokens=15`，内容均为 `pong`。
- 预热未计入汇总：deepseek 364.5ms/503.4ms，gpt-6.3-astra 3231.4ms/3274.3ms。

## 与 DSH 的暂定对照（仅提示，不构成 #6 结论）

#4 的单次最小 `dispatch_model` 记录（不同请求体/输出上限默认值，不能与上表直接相等比较）：
- `ali/deepseek-v4.1-flash-1214`：`pong`，441ms（单次）；本表 WorkBuddy 同构首字 p50 284.9ms、总耗时 p50 478.7ms。
- `gptech/gpt-6.3-astra`：`pong`，3900ms（无 reasoning_effort，单次）；本表 WorkBuddy 同构首字 p50 2739.8ms、总耗时 p50 2760.3ms。

需要 #6 用同一脚本口径对 DSH 侧采样后再下结论；本票只确认 WorkBuddy 侧基线可复现、两模型当前首尝 8/8 成功。

## 复现命令

```text
cd E:\AI工作区\dsh-dispatch-center-task-5
node docs/research/scripts/workbuddy-custom-model-baseline.mjs --samples=8 --warmup=1 --out=docs/research/workbuddy-custom-model-baseline.json
```

脚本只从本机 `~/.workbuddy/models.json` 读取凭据并对上述两个端点发请求；输出文件不包含 `apiKey` 或 `Authorization` 值。