# skein 设计

skein 是一个无 daemon 的 agent 调度器。它无头地启动 agent CLI（首批只支持 OpenCode），把每个任务的状态写进文件，再通过 MCP 把结果交给任意 harness 里的调度者。工作流方法论沿用 pstack 的 `swarm` skill：Frame、Fan out、Aggregate、Report。

名字取自 skein 的两个意思：一群编队飞行的雁，和一束纱线（每根线是一个任务）。npm 上已有同名包，所以如果以后发布，包名用 `@asdacffgg/skein`，命令名仍是 `skein`。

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

2026-12-27 的 spike（`D:\workspace\home\docs\opencode-direct-orchestration-spike.md`）补充了以下事实：

- 杀掉 `opencode run` 进程不会取消后台服务上的 session，任务会继续跑到结束。所以 `opencode run` 不能作为调度通道。
- `opencode acp` 在 stdio 上提供 ACP（Agent Client Protocol，JSON-RPC 2.0）：`session/new` 接受 `cwd`，`session/set_config_option` 设置 `model` 和 `effort`，`session/cancel` 约 25 ms 停止，并且流式输出 `agent_message_chunk` 和 `usage_update`。
- 默认配置会给每个 session 连上全部 MCP（仅 `rea` 一个就有 263 个工具）。用 `OPENCODE_CONFIG_CONTENT` 禁用这些 MCP，每次请求省约 2,300 个 prompt token 和约 530 ms 首字延迟。

## Adapter 走 ACP

skein 只实现一个 ACP 客户端（`@agentclientprotocol/sdk`），不为每个 agent 写一套解析器。

- OpenCode：`opencode.exe acp`。
- 以后的 Claude Code 和 Codex 走 `@zed-industries/claude-code-acp` 和 `@zed-industries/codex-acp`，客户端代码不变。
- 每个 Attempt 起一个独立的 agent 进程，崩溃互不影响。
- agent 发起的 `session/request_permission` 由 profile 的权限策略自动应答。judge 一律只读。

## 数据模型

```ts
type Profile = { name: string; adapter: "opencode"; model: string; effort?: string; mcp: "none" | "inherit" | string[]; permissions: "write" | "readonly" };
type Run = { id: RunId; objective: string; shape: "partition" | "race"; select?: "first-pass" | "rank-all" | "best-of"; done: string };
type Task = { id: TaskId; runId: RunId; brief: string; profile: string; deps: TaskId[]; workspace: "worktree" | "shared" | "readonly" };
type Attempt = { n: number; sessionId?: string; pid?: number; exit?: number; tokens?: Tokens; cost?: number };
type TaskState = "pending" | "ready" | "running" | "pass" | "issues" | "blocked" | "failed" | "cancelled";
```

- 重试新开一个 Attempt，从全新 session 开始。追问（`task send`）才复用 `sessionId`。
- worker 报告使用 swarm 的 `PASS`、`ISSUES` 或 `BLOCKED` 加证据。skein 校验格式，不合格记为 `failed`。
- `effort` 通过 ACP 的 `session/set_config_option` 设置。
- `mcp` 默认是 `none`，由 skein 生成 `OPENCODE_CONFIG_CONTENT`。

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

## 技术栈

| 用途 | 选择 | 原因 |
|---|---|---|
| 运行时 | Node 24，ESM | 本机已装 v24.19.0。直接运行 `.ts`，开发时不需要 tsx。 |
| TypeScript | strict 和 `erasableSyntaxOnly` | 保证 Node 能直接剥离类型，因此不用 enum 和 namespace。 |
| 包管理 | pnpm 11，单包 | 和 vicka 一致。等真有第二个包时再拆 monorepo。 |
| CLI | `commander` 和 `@commander-js/extra-typings` | 子命令多，类型推导稳定。 |
| 交互配置 | `@clack/prompts` | `skein profile add` 在不带参数时从 `opencode models` 里选模型。 |
| 校验 | `zod` 4 | 每个边界一个 schema：`profiles.toml`、`spec.json`、`result.json`、MCP 输入。MCP SDK 原生接受 zod。 |
| MCP | `@modelcontextprotocol/sdk`，stdio | 官方实现。 |
| ACP | `@agentclientprotocol/sdk` | 官方实现。 |
| 配置文件 | `smol-toml` | 小，没有依赖。 |
| 子进程 | `node:child_process` | skein 自己解析 `opencode.exe` 的路径，不需要 execa 或 cross-spawn。 |
| 构建 | `tsdown` | 打成单个 `dist/cli.mjs`，启动快。 |
| 测试 | `vitest` | 默认用 SDK 写的假 ACP agent，不花 token。设 `SKEIN_LIVE=1` 才调用真实模型。 |
| Lint 和格式化 | `@biomejs/biome` | 一个工具同时负责两件事。 |

spike 提议用 SQLite 存任务。skein 改用一任务一目录，这样不存在共享的写入方，崩溃后也只需要看单个目录。

## CLI

所有命令都支持 `--json`，调度者 agent 可以直接调用 CLI，不一定走 MCP。

```
skein doctor                         检查 opencode.exe、ACP 握手和 profiles
skein models [--adapter opencode]    列出可用模型
skein profile add [name]             交互式添加；带参数时非交互
skein profile ls | show | rm
skein profile test <name>            用该 profile 跑一次 PONG，验证模型配置
skein exec -p <profile> [--cwd D] [--worktree] "<brief>"   单次执行，不建 run
skein run create | start | ls | show | cancel
skein task add | ls | show | send | retry | cancel
skein logs <task> [-f]
skein wait <run> [--any] [--timeout S]
skein mcp                            stdio MCP server
skein _supervise <run>               内部命令，由 run start 拉起
```

退出码：`0` 表示成功或 `PASS`，`1` 表示 `ISSUES`、`BLOCKED` 或 `failed`，`2` 表示用法错误。

## 配置

- 全局：`~/.config/skein/profiles.toml`。
- 仓库级：`<repo>/.skein/profiles.toml`，同名 profile 覆盖全局。

## 分阶段计划

1. P0：ACP adapter、`skein profile`、`skein models`、`skein exec`、`skein doctor`。验收是 `skein profile test` 通过、`exec` 在 worktree 里真改一个文件，以及 `exec` 超时后 session 确实被取消。
2. P1：存储、supervisor、DAG、`run` 和 `task` 命令。验收是跑一个 3 任务的 race，中途杀掉 supervisor，重启后状态收敛。
3. P2：`skein mcp`。验收是从 Antigravity 和 Claude Code 各发起一次真实的 swarm。
4. P3：`claude -p` 和 `codex exec` adapter，以及 judge 角色。
