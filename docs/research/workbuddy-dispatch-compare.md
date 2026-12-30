# WorkBuddy 自定义模型 vs DSH 派发：双端对比实测（wayfinder #6）

- 研究票：wayfinder #6；前置：#2/#3 研究、#4 配置补齐、#5 WorkBuddy 基线。
- 执行时间：2026-12-29（Asia/Shanghai）；仓库基线：`test/experiment` @ `440f90d` + `task/workbuddy-custom-model-baseline` @ `e8c447e`。
- 范围：`deepseek-v4.1-flash-1214`（DSH `ali`↔WorkBuddy 自定义模型）与 `gpt-6.3-astra`（DSH `gptech`↔WorkBuddy 自定义模型）。
- 未改任何配置；DSH 速度探针写入的 `store.json` speed 样本已恢复为测试前备份（SHA-256 `CBA534BD...3901278`，JSON 对账相等）。

## 一、测量口径

### 6A 主测：dispatch_model vs WorkBuddy 同构最小请求
- 同一 prompt：`只回复：pong`；串行，间隔 300ms；每模型 1 次预热 + 8 次正式样本。
- WorkBuddy 侧：重新采集（不直接复用 #5 数据），使用 `scripts/workbuddy-custom-model-baseline.mjs`；读 `~/.workbuddy/models.json` 同模型 id/baseURL/apiKey，按 WorkBuddy 规则归一化 `/chat/completions`，请求头 `Content-Type`/`Accept`/`Authorization: Bearer`，最小 body `{model, messages:[user], stream:true}`，不传 `max_tokens`/`store`/`stream_options`/`reasoning_effort`。
- DSH 侧：调用 `dispatch_model`（`tools` 不传、`reasoning_effort` 不传、provider/model 显式），记录返回的 `elapsed_ms` 与调用方 wall time；1 次预热 + 8 次正式样本。
- 边界：`dispatch_model` 工具只返回总 `elapsed_ms`，不暴露首字时间；因此主测的“首字延迟”用 6B 专项测。WorkBuddy 为直接 HTTP SSE 复放，不是 UI/CLI agent 实测。

### 6B 首字延迟专项：dsh-dispatch-center speed probe vs WorkBuddy 同 probe 复放
- 两边使用同一 probe 形状：prompt `Reply with the single word: ok`，system `You are a latency probe. Answer with exactly one short word.`，`max_tokens: 24`，串行 300ms 间隔，每模型 1 次预热 + 8 次正式样本。
- DSH 侧：走插件自带 `POST /api/speed-test`（`measureSpeed`，`ctx.llm.stream`，首字口径为首个非空 text delta；reasoning delta 仅作兜底），计时从拿到号池许可后开始；返回 `speed.ms`。
- WorkBuddy 侧：`scripts/workbuddy-dispatch-compare-ttfb.mjs`，同 prompt/system/`max_tokens:24` 直接 HTTP SSE，ttfb 为首个非空 content/reasoning_content/tool_calls delta。
- 边界：不是 `dispatch_model` 工具本身的首字；只用于同 probe 下的路由首字延迟对比。

### 6C 并发专项：3 个并发请求看号池队列
- 每模型每侧同时发起 3 个请求，prompt 同为 `只回复：pong`，测量起始/结束与各自 wall/elapsed；DSH 通过 `Promise.all` 调用 3 次 `dispatch_model`，WorkBuddy 通过 3 个并发 fetch。

## 二、结果

### 6A 主测（8 次正式样本，均成功）

| 模型 | 侧 | 成功 | 总耗时 p50 | 总耗时 p90 | 总耗时均值 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| deepseek-v4.1-flash-1214 | WorkBuddy 同构复放 | 8/8 | 396.6ms | 740.7ms | 491.3ms | 同时记录到首字 p50 328.5ms |
| deepseek-v4.1-flash-1214 | DSH dispatch_model | 8/8 | 469ms（elapsed） / 477.1ms（wall） | 648ms（elapsed） / 655.6ms（wall） | 486.6ms（elapsed） | 工具不暴露首字 |
| gpt-6.3-astra | WorkBuddy 同构复放 | 8/8 | 2512.5ms | 3606.3ms | 2636.0ms | 同时记录到首字 p50 2451.7ms |
| gpt-6.3-astra | DSH dispatch_model | 8/8 | 2703ms（elapsed） / 2710.8ms（wall） | 3393ms（elapsed） / 3401.2ms（wall） | 2794.9ms（elapsed） | 工具不暴露首字 |

- 差值（DSH elapsed p50 − WorkBuddy total p50）：`deepseek` +72.4ms（+18.3%）；`gpt-6.3-astra` +190.5ms（+7.6%）。
- p90 主测反而是 DSH 更低：`deepseek` −92.7ms、`gpt-6.3-astra` −213.3ms，但样本仅 8 个，波动大，不应当作稳定优势。

### 6B 首字延迟专项（8 次正式样本，均成功）

| 模型 | 侧 | 首字 p50 | 首字 p90 | 首字均值 | 成功 |
| --- | --- | --- | --- | --- | --- |
| deepseek-v4.1-flash-1214 | WorkBuddy 同 probe | 284.2ms | 359.2ms | 291.3ms | 8/8 |
| deepseek-v4.1-flash-1214 | DSH speed probe | 449ms | 816ms | 554.6ms | 8/8 |
| gpt-6.3-astra | WorkBuddy 同 probe | 2348.6ms | 2884.1ms | 2407.2ms | 8/8 |
| gpt-6.3-astra | DSH speed probe | 3039ms | 4437ms | 3161.3ms | 8/8 |

- 首字 p50 差值：`deepseek` +164.8ms（+58.0%）；`gpt-6.3-astra` +690.4ms（+29.4%）；p90 差值分别 +456.8ms、+1552.9ms。
- 该专项两边 prompt/system/max_tokens 相同、串行且无并发；DSH 首字仍更慢。

### 6C 并发专项（3 并发）

| 模型 | 侧 | 3 请求总 wall | 行为 |
| --- | --- | --- | --- |
| deepseek-v4.1-flash-1214 | WorkBuddy | 654ms | 3 个请求重叠执行 |
| deepseek-v4.1-flash-1214 | DSH dispatch_model | 1320ms | 3 个请求串行放行（elapsed 399 → 821 → 1304ms） |
| gpt-6.3-astra | WorkBuddy | 3263ms | 3 个请求重叠执行 |
| gpt-6.3-astra | DSH dispatch_model | 9177ms | 3 个请求串行放行（elapsed 4220 → 6658 → 9163ms） |

- 6C 证明 DSH 号池 `concurrency=1` 在并发下会造成排队；WorkBuddy 直连侧无此网关队列。
- 全部测试无 429/5xx/超时/失败；`dispatch_model` 均返回 `finish_reason=stop` 与 `pong`。

## 三、差异归因（本次证据能支持到哪一步）

1. **已证实：号池并发闸门。** #4 后 `ali`/`gptech` 仍属号池托管；`store.json` 当前 `throttle.concurrency=1`、`rpm=30`。6C 的 DSH 3 并发请求串行完成、耗时累加；同一时刻 WorkBuddy 直连 3 并发重叠完成。这是“多任务/并发使用”时 WorkBuddy 明显更快的主要结构性原因。
2. **已证实：并非串行 p50 差值的唯一原因。** 6A/6B 都是串行、无排队；DSH 仍慢于 WorkBuddy（主测 p50 +7.6%~+18.3%，probe 首字 +29.4%~+58.0%）。串行差值不能归因于并发 1；也未触发 429/5xx 冷却。
3. **候选原因：DSH 调用链/适配器开销与请求字段差异。** #2/#3 已证实 DSH 经 `ctx.llm.stream`→pi-ai/OpenAI SDK，并固定发 `stream:true`、默认 `max_completion_tokens=128000`（#4 已把字段名改为 `max_tokens`）；WorkBuddy 最小请求不带输出上限。6B 已把两边 `max_tokens` 都设为 24 仍有差值，说明至少部分差值不是输出上限造成，需要 wire 抓包/隔离 mock 进一步区分适配器、header/连接复用与网络波动。
4. **未证实/未触达：重试与超时稳定性。** WorkBuddy CLI 默认请求级重试 8 次、首 token/流超时 20 分钟；DSH `dispatch_model` 单次不重试、默认超时 120s。本次无失败，不能评价 429/5xx 下的最终成功率差异；这是结构性差异而非本次实测结论。
5. **缺失参数不是当前阻塞。** #4 已补齐 `gptech` 的 `input`/`reasoningEfforts`/compat 与 `ali` 的推理档+compat；两条路由 8/8 连通。`reasoning_effort` 双方本次都未显式传；WorkBuddy UI/CLI 的默认 `high` 与 agent 轮次开销未纳入本次直连复放。
6. **客户端的“感觉很快速”未完整复现。** 本次是路由级最小请求复放，不含 WorkBuddy UI/CLI 的 system/历史/tools 渲染与重试队列，也不含 DSH 对话工具的上下文；不能把结果等同于两端完整产品体验。

## 四、给 #7 的决策输入

- 如果目标是**并发派发**更快：优先考虑调整号池 `concurrency`（当前 1，范围 1–64）或 `rpm`（当前 30），需评估上游限额；这是当前唯一已被实测直接证明的排队差异。
- 如果目标是**单次派发**更快：当前证据不支持单改推理档解决；需要进一步抓 DSH 实际请求体/连接与适配器开销，或调整 `max_tokens` 默认值做 A/B；本次未证实单一参数为因。
- 如果目标是**不稳定时更稳**：DSH 当前派发无重试、120s 超时，WorkBuddy CLI 有 8 次重试/20 分钟；需要评估在派发外层加重试或改插件，但要避免与号池冷却冲突（#2 已指出）。
- 结论限定：8 次/模型、短 prompt、两条模型、无 429 注入、无 wire 抓包；p50 差值可参考，p90 受样本量影响大。

## 五、产物

- `docs/research/workbuddy-dispatch-compare.md`（本文件）
- `docs/research/workbuddy-dispatch-compare-workbuddy.json`（6A WorkBuddy 8 次原始）
- `docs/research/workbuddy-dispatch-compare-dsh.json`（6A DSH 8 次原始）
- `docs/research/workbuddy-dispatch-compare-workbuddy-ttfb.json`（6B WorkBuddy probe 8 次原始）
- `docs/research/workbuddy-dispatch-compare-dsh-ttfb.json`（6B DSH speed probe 8 次原始）
- `docs/research/workbuddy-dispatch-compare-workbuddy-concurrency.json`（6C WorkBuddy 3 并发原始）
- `docs/research/workbuddy-dispatch-compare-dsh-concurrency.json`（6C DSH 3 并发原始）
- `docs/research/scripts/workbuddy-dispatch-compare-ttfb.mjs`、`docs/research/scripts/workbuddy-dispatch-compare-concurrency.mjs`、`docs/research/scripts/workbuddy-custom-model-baseline.mjs`
- 测试前 `store.json` 备份在 `.scratch/store.before-6.json`（未入库）；测试后已恢复。
