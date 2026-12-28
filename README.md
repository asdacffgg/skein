# skein

skein is a daemonless agent dispatcher. Configure model profiles with a CLI, run headless agents over ACP (OpenCode first), and coordinate runs from any harness over MCP.

Design and roadmap: [docs/DESIGN.md](docs/DESIGN.md).

## Requirements

- Node.js >= 24
- pnpm 11
- OpenCode CLI (`opencode` on `PATH`, or set `SKEIN_OPENCODE_BIN`)

## Development

```bash
pnpm install
pnpm check
```

## P0 usage

```bash
node dist/cli.mjs doctor
node dist/cli.mjs models
node dist/cli.mjs profile add worker
node dist/cli.mjs profile test worker
node dist/cli.mjs exec -p worker --worktree "Create hello.txt containing hi"
```

All commands accept `--json`.
