# dsh-compaction-attempt-guard

DSH 压缩重试守卫。会话超过当前路由的上下文窗口后，压缩摘要请求本身会先超窗；`dsh-compaction-basic` 的 `agent/pre-step` 每个 step 都会再试一次，失败只 warn 不落状态，于是同一个必然失败的请求在一个 turn 里被重复几十上百次。这个插件把重复的那部分拦在本地。

它不修根因，只做两件事：同一会话同一路由出现确定性失败后不再发真实请求；把失败证据留在内存里，方便 `/compaction-guard` 查看。

## 它拦什么

只拦 `llm/stream` 上 `purpose === 'compaction'` 的请求。

同一会话同一条 `provider/model` 路由，出现下列任一情况才记账：

- `CONTEXT_WINDOW_EXCEEDED`
- `MAX_TOKENS`
- `UNSUPPORTED_CONTENT`
- `INVALID_REQUEST`
- `HTTP_400`
- `HTTP_413`
- 失败文案命中 `context window`、`context length`、`maximum context`、`prompt is too long`、`input is too long`、`too many tokens`、`exceeds the maximum`

`RATE_LIMIT`、`TIMEOUT`、`TRANSPORT`、`ABORTED` 这类瞬时或用户取消的错误不记账，避免网络抖一下就把压缩永久锁死。

默认 `budget: 1`，也就是第一次确定性失败后，下一次压缩请求在本地直接返回终止失败，不再打真实模型。路由一变就换一条账，所以切到大窗口模型会立刻放行。

## 安装

把仓库放到 profile 能解析的位置。本地开发可以直接做符号链接：

```sh
mkdir -p ~/.dsh/profiles/desktop/node_modules/@dsh-local
ln -s ~/dsh-plugins-work/dsh-compaction-attempt-guard \
  ~/.dsh/profiles/desktop/node_modules/@dsh-local/dsh-compaction-attempt-guard
```

然后在 `~/.dsh/profiles/desktop/cordis.patch.yml` 追加：

```yaml
- insert:
    - id: compaction-attempt-guard
      name: '@dsh-local/dsh-compaction-attempt-guard'
      config:
        budget: 1
```

重启 DSH 生效。启动日志或控制台里出现 `[dsh-compaction-attempt-guard] mounted` 就说明挂上了；输入 `/compaction-guard` 能看到状态也算。

## 配置

`budget`：同一会话同一路由允许的确定性失败次数，默认 1。设成 2 表示第一次失败后再给一次真实机会。

`enabled`：默认 true。

`countCodes`：覆盖默认失败码列表。

`countMessagePatterns`：覆盖默认文案特征列表，按不区分大小写的子串匹配。

`logFirstRefusal`：默认 true，只在每条账第一次拒绝时打一条 warn，后续走 debug，避免每个 step 刷屏。

配置错误会在加载阶段直接抛，不会静默降级。

## 命令

`/compaction-guard` 或 `/compaction-guard status`：查看当前会话的账，包括路由、失败次数、最后一次失败码和时间。

`/compaction-guard reset`：清当前会话的账，下一次压缩会重新发真实请求。

`/compaction-guard reset all`：清全部会话的账。

## 行为边界

账本只存在内存里，进程退出即清。没有文件、没有网络、没有凭据读取。

成功判定只看真实流的终止分片：`stop`、`tool-calls` 这类算成功并清账；`error` 和 `max-tokens` 算失败；`aborted` 既不算成功也不算失败。消费方中途取消不会清账。

本地拒绝返回的失败码是 `COMPACTION_ATTEMPT_GUARD_EXHAUSTED`，刻意不复用 `CONTEXT_WINDOW_EXCEEDED`，否则会触发 DSH 的 overflow 恢复路径，绕成另一条循环。

没有 `sessionId` 的压缩调用一律放行。这类调用通常来自手写的一次性请求，无法归属会话，拦了容易误伤。

## 离线复现

`node tools/simulate-storm.mjs` 按 `dsh-compaction-basic` 的循环结构跑两种口径。这是模拟，不是端到端实测，真实耗时取决于供应商和窗口大小：

```text
每 step 1 次 attempt（贴近 #9888 的 103 次失败）
  without guard: real=104 refused=0 elapsed=4305.6s
  with guard:    real=1 refused=103 elapsed=41.4s
  saved:         4264.2s (99.0%)

每 step 2 次 attempt（compactionRetries 默认 1）
  without guard: real=208 refused=0 elapsed=8611.2s
  with guard:    real=1 refused=207 elapsed=41.4s
  saved:         8569.8s (99.5%)
```

## 组合验证

用 DSH 0.2.2-rc.5 自带的 Cordis 和 LlmRuntime 起了一个最小组合，注册一个固定返回 `CONTEXT_WINDOW_EXCEEDED` 的假适配器，按真实 waterfall 调三次：

```text
first: error CONTEXT_WINDOW_EXCEEDED
second: error COMPACTION_ATTEMPT_GUARD_EXHAUSTED
other route: error CONTEXT_WINDOW_EXCEEDED
```

第一次真实到达适配器，第二次同路由被本地拦下，换路由重新放行。这和账本语义一致，也证明 `llm/stream` 的注册在真实运行时生效。

## 端到端验证

用一个临时 headless profile 跑了真实进程内的会话。本地假 OpenAI 服务把窗口设成 2000，压缩请求固定返回 400 `context_length_exceeded`，任务连续触发 3 轮 bash 工具调用，所以有 3 个可压缩的 step。

同一任务跑两次，只切换守卫开关：

```text
guard off: normal=5 compaction=3 toolRounds=3
guard on:  normal=5 compaction=1 toolRounds=3
```

关闭时每个 step 的 pre-step 都发一次真实压缩请求，3 次全部撞 400。开启时只有第一次真实到达模型，后两次在本地返回 `COMPACTION_ATTEMPT_GUARD_EXHAUSTED`。两次任务的普通请求数都是 5、工具轮次都是 3，任务都正常结束，说明拦截没有改变正常步骤。

复现用的假服务在 `tools/fake-llm.mjs`，关键配置是窗口 2000、`defaultMaxTokens` 256、`headroomTokens` 128、`thresholdRatio` 0.5、`compactionRetries` 0。

## 它不解决什么

`agent/pre-step` 的 catch 仍然会在每个 step 打一条 `step compaction failed` warn。插件拦得住请求，拦不住那条日志，要根治得上游把 pre-step 的失败状态跨 step 记住，或者把日志降到 debug。

压缩成功但没把上下文压到阈值以下，仍然会在 `compactPressure` 的循环里再来一次。这是成功路径，插件不干预。

UI 显示超过阈值但没触发压缩，是计量口径的问题，跟这个插件无关。

模型切换时 `dsh-compaction-basic` 会先压缩，失败会抛 `MODEL_SWITCH_COMPACTION_FAILED` 并保留旧模型。插件按路由换账，所以切到新窗口会放行；但如果新窗口本身也不够，压缩仍会失败，这是真实约束，不是插件能绕过的。

## 与上游的关系

这个插件是 [deepseek-harness #9888](https://github.com/deepseek-ai/deepseek-harness/issues/9888) 的一个可执行缓解，不是官方修复。上游更干净的改法是：失败时记下 `session.surface.replaceGeneration`，下次 pre-step 进来先比对，surface 没被真正改写就跳过，只有裁剪或部分压缩提交推进了 generation 才重试。这样连“预算”这个概念都不需要。

## 卸载

删掉 `cordis.patch.yml` 里的 insert 条目和 profile 里的符号链接，重启 DSH。

## License

MIT
