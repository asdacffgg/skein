# skein 设计

skein 是一个无 daemon 的 agent 调度器。它无头地启动 agent CLI（首批只支持 OpenCode），把每个任务的状态写进文件，再通过 MCP 把结果交给任意 harness 里的调度者。工作流方法论沿用 pstack 的 `swarm` skill：Frame、Fan out、Aggregate、Report。

名字取自 skein 的两个意思：一群编队飞行的雁，和一束纱线（每根线是一个任务）。

## 为什么不用 Orca

- Orca 的 OpenCode worker 选模型要求先有 worktree，`--effort` 不能和 `--terminal` 同用，报错多。
- 任务调度是黑盒，看不到 worker 的事件流和失败原因。
- skein 只做调度。不做终端 attach、TUI 和内嵌浏览器，因为调度者是 agent，它要结构化结果。

## 已验证的事实

以下事实在 2026-12-28 用 OpenCode v2.6.7 实测：

- `opencode run --format json -m <provider/model#variant> "<brief>"` 输出 JSONL 事件流：`step_start`、`text`、`step_finish`。`step_finish` 带 `sessionID`、`tokens` 和 `cost`。
- stdin 是打开的管道时，`opencode run` 永久挂起。stdin 重定向为空后，一次 PONG 调用 1.7 秒返回。skein 启动子进程时 stdin 一律设为 `ignore`。
- npm 安装的 `opencode` 是 `.cmd` 和 `.ps1` shim，实际目标是 `node_modules/@opencode/cli/bin/opencode.exe`。skein 解析出 exe 直接 spawn，不经过 `cmd.exe`，避免 Windows 引号转义问题。
- `opencode models` 列出全部可用模型，`skein models` 直接复用它。

## 待验证的风险

- `opencode run` 默认连接共享的后台服务，`--standalone` 会起私有服务。N 个并行 worker 共用一个后台服务是否稳定，要在 P0 测。

## 数据模型

```ts
type Profile = { name: string; adapter: "opencode"; model: string; effort?: string; args?: string[] };
type Run = { id: RunId; objective: string; shape: "partition" | "race"; select?: "first-pass" | "rank-all" | "best-of"; done: string };
type Task = { id: TaskId; runId: RunId; brief: string; profile: string; deps: TaskId[]; workspace: "worktree" | "shared" | "readonly" };
type Attempt = { n: number; sessionId?: string; pid?: number; exit?: number; tokens?: Tokens; cost?: number };
type TaskState = "pending" | "ready" | "running" | "pass" | "issues" | "blocked" | "failed" | "cancelled";
```

- 重试新开一个 Attempt，从全新 session 开始。追问（`task send`）才复用 `sessionId`。
- worker 报告使用 swarm 的 `PASS`、`ISSUES` 或 `BLOCKED` 加证据。skein 校验格式，不合格记为 `failed`。
- OpenCode 的 effort 映射到模型串的 `#variant`。

## 存储

每个任务一个目录，没有共享的状态文件：

```
.skein/runs/<run>/run.json
.skein/runs/<run>/tasks/<task>/spec.json
.skein/runs/<run>/tasks/<task>/attempts/<n>/events.jsonl
.skein/runs/<run>/tasks/<task>/attempts/<n>/result.json
```

`result.json` 先写临时文件再 rename。任务状态从文件推导，不单独存。

## 进程模型

- 没有全局 daemon。`run start` 拉起一个分离的 supervisor 进程 `skein _supervise <run>`，按 DAG 启动任务，Run 结束后退出。
- supervisor 是幂等的。重启时，pid 已死且没有 `result.json` 的 Attempt 记为 stale，然后继续调度。
- CLI 和 MCP 都是薄客户端，只读写 `.skein/`。harness 重启不影响正在跑的任务。
- 在 Windows 上用 `taskkill /T /F` 杀整棵进程树。

## 配置

- 全局：`~/.config/skein/profiles.toml`。
- 仓库级：`<repo>/.skein/profiles.toml`，同名 profile 覆盖全局。

## 分阶段计划

1. P0：OpenCode adapter、`skein profile`、`skein models`、`skein exec`、`skein doctor`。验收是 PONG 测试，以及在 worktree 里真改一个文件。
2. P1：存储、supervisor、DAG、`run` 和 `task` 命令。验收是跑一个 3 任务的 race，中途杀掉 supervisor，重启后状态收敛。
3. P2：`skein mcp`。验收是从 Antigravity 和 Claude Code 各发起一次真实的 swarm。
4. P3：`claude -p` 和 `codex exec` adapter，以及 judge 角色。
