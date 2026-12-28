# skein

skein 是一个无 daemon 的 agent 调度器。它用 CLI 配置模型 profile，无头地启动 agent CLI，并通过 MCP 把任务交给任意 harness 里的调度者。首批只支持 OpenCode。

设计和决策见 [docs/DESIGN.md](docs/DESIGN.md)。
