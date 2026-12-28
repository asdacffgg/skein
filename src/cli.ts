import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import * as clack from "@clack/prompts";
import { Command } from "@commander-js/extra-typings";
import { probeAcpAgent, resolveAdapterCommand, runAcpPrompt } from "./acp.ts";
import { buildAdvisorBrief, readGitDiff } from "./advisor.ts";
import { startMcpStdioServer } from "./mcp.ts";
import {
	buildOpencodeConfigContent,
	listOpencodeModels,
	readConfiguredMcpServerNames,
	resolveOpencodeBinary,
} from "./opencode.ts";
import {
	EXIT_FAILED,
	EXIT_OK,
	EXIT_USAGE,
	formatDuration,
	formatError,
	writeJson,
} from "./output.ts";
import {
	globalProfilesPath,
	loadMergedProfiles,
	removeProfile,
	repoProfilesPath,
	resolveProfile,
	saveProfile,
} from "./profiles.ts";
import type {
	AdapterKind,
	McpPolicy,
	PermissionPolicy,
	ProfileInput,
	ProfileRole,
	RunSelect,
	RunShape,
	WorkspaceMode,
} from "./schema.ts";
import {
	addTask,
	attemptEventsPath,
	clearTaskCancel,
	createRun,
	deriveRunStatus,
	deriveTaskStatuses,
	isTerminalState,
	listAttemptNumbers,
	listRuns,
	readRun,
	requestTaskCancel,
} from "./store.ts";
import { runSupervisor, spawnSupervisorDetached } from "./supervisor.ts";
import {
	collectGarbage,
	createExecWorktree,
	findRepoRoot,
	listRepoWorktrees,
	removeWorktree,
	resolveWorktreeRoot,
} from "./worktree.ts";

function parseMcpFlag(raw: string | undefined): McpPolicy {
	if (!raw || raw === "none") return "none";
	if (raw === "inherit") return "inherit";
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

function exitWithError(err: unknown, json: boolean, code = EXIT_FAILED): never {
	const message = formatError(err);
	if (json) {
		writeJson({ ok: false, error: message });
	} else {
		process.stderr.write(`error: ${message}\n`);
	}
	process.exit(code);
}

const program = new Command()
	.name("skein")
	.description("Daemonless agent dispatcher powered by ACP.")
	.version("0.1.0");

program
	.command("doctor")
	.description("Check OpenCode binary, ACP handshake, and configured profiles.")
	.option("--json", "Output JSON", false)
	.action(async (opts) => {
		const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
		let exe: string | undefined;
		try {
			exe = resolveOpencodeBinary();
			checks.push({ name: "opencode.binary", ok: true, detail: exe });
		} catch (err) {
			checks.push({ name: "opencode.binary", ok: false, detail: formatError(err) });
		}

		const mcpServers = readConfiguredMcpServerNames();
		checks.push({
			name: "opencode.mcp",
			ok: true,
			detail:
				mcpServers.length === 0
					? "none configured"
					: `${mcpServers.length} configured (disabled by default: ${mcpServers.join(", ")})`,
		});

		if (exe) {
			try {
				const configContent = buildOpencodeConfigContent("none", mcpServers);
				const env: NodeJS.ProcessEnv = { ...process.env };
				if (configContent) env.OPENCODE_CONFIG_CONTENT = configContent;
				const probe = await probeAcpAgent({ command: exe, args: ["acp"], env });
				checks.push({
					name: "opencode.acp",
					ok: true,
					detail: `${probe.agentName ?? "agent"} ${probe.agentVersion ?? ""} protocol=v${probe.protocolVersion} models=${probe.modelCount} efforts=[${probe.effortValues.join(",")}] modes=[${probe.modeValues.join(",")}] (${formatDuration(probe.durationMs)})`,
				});
			} catch (err) {
				checks.push({ name: "opencode.acp", ok: false, detail: formatError(err) });
			}
		}

		const profiles = loadMergedProfiles();
		checks.push({
			name: "profiles",
			ok: true,
			detail:
				profiles.length === 0
					? `0 configured (${globalProfilesPath()})`
					: `${profiles.length} configured: ${profiles.map((p) => `${p.name}(${p.source})`).join(", ")}`,
		});

		const allOk = checks.every((c) => c.ok);
		if (opts.json) {
			writeJson({ ok: allOk, checks });
		} else {
			for (const c of checks) {
				process.stdout.write(`${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(18)} ${c.detail}\n`);
			}
		}
		process.exit(allOk ? EXIT_OK : EXIT_FAILED);
	});

program
	.command("models")
	.description("List available models for an adapter.")
	.option("--adapter <adapter>", "Adapter name", "opencode")
	.option("--json", "Output JSON", false)
	.action((opts) => {
		try {
			if (opts.adapter !== "opencode") {
				exitWithError(`Unsupported adapter: ${opts.adapter}`, opts.json, EXIT_USAGE);
			}
			const models = listOpencodeModels();
			if (opts.json) {
				writeJson({ adapter: opts.adapter, models });
			} else {
				for (const m of models) {
					process.stdout.write(`${m}\n`);
				}
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

const profileCmd = program.command("profile").description("Manage model profiles.");

profileCmd
	.command("add")
	.argument("[name]", "Profile name")
	.description("Add or update a profile (interactive when --model is omitted).")
	.option("--adapter <adapter>", "Adapter name: opencode, claude, or codex", "opencode")
	.option("--role <role>", "Profile role: worker or advisor", "worker")
	.option("--model <model>", "Model ID (provider/model)")
	.option("--effort <effort>", "Effort level (low, high, max, etc.)")
	.option("--mcp <policy>", "MCP policy: none, inherit, or comma-separated allowlist", "none")
	.option("--permissions <policy>", "Permission policy: write or readonly")
	.option("--repo", "Save to repository .skein/profiles.toml instead of global config", false)
	.option("--json", "Output JSON", false)
	.action(async (argName, opts) => {
		try {
			if (opts.adapter !== "opencode" && opts.adapter !== "claude" && opts.adapter !== "codex") {
				exitWithError(`Unsupported adapter: ${opts.adapter}`, opts.json, EXIT_USAGE);
			}
			if (opts.role !== "worker" && opts.role !== "advisor") {
				exitWithError(`Invalid --role: ${opts.role}`, opts.json, EXIT_USAGE);
			}
			if (opts.permissions && opts.permissions !== "write" && opts.permissions !== "readonly") {
				exitWithError(`Invalid --permissions: ${opts.permissions}`, opts.json, EXIT_USAGE);
			}

			let name = argName;
			let model = opts.model;
			let effort = opts.effort;
			let mcp = parseMcpFlag(opts.mcp);
			const role: ProfileRole = opts.role;
			let permissions: PermissionPolicy =
				(opts.permissions as PermissionPolicy | undefined) ??
				(role === "advisor" ? "readonly" : "write");

			if (!name || !model) {
				if (!process.stdin.isTTY) {
					exitWithError(
						"Profile name and --model are required in non-interactive mode.",
						opts.json,
						EXIT_USAGE,
					);
				}
				clack.intro("skein profile add");

				if (!name) {
					const val = await clack.text({
						message: "Profile name",
						placeholder: "worker",
						validate: (v) => (!v?.trim() ? "Required" : undefined),
					});
					if (clack.isCancel(val)) process.exit(EXIT_USAGE);
					name = val.trim();
				}

				if (!model) {
					const models = listOpencodeModels();
					const val = await clack.select({
						message: "Model",
						options: models.map((m) => ({ value: m, label: m })),
					});
					if (clack.isCancel(val)) process.exit(EXIT_USAGE);
					model = val;
				}

				if (!effort) {
					const val = await clack.select({
						message: "Effort",
						options: [
							{ value: "", label: "default (adapter default)" },
							{ value: "low", label: "low" },
							{ value: "high", label: "high" },
							{ value: "max", label: "max" },
						],
					});
					if (clack.isCancel(val)) process.exit(EXIT_USAGE);
					effort = val || undefined;
				}

				const mcpVal = await clack.select({
					message: "MCP servers",
					options: [
						{ value: "none", label: "none (recommended, faster and cheaper)" },
						{ value: "inherit", label: "inherit all configured MCPs" },
					],
				});
				if (clack.isCancel(mcpVal)) process.exit(EXIT_USAGE);
				mcp = mcpVal as McpPolicy;

				const permVal = await clack.select({
					message: "Permissions",
					options: [
						{ value: "write", label: "write (auto-approve tool calls)" },
						{ value: "readonly", label: "readonly (plan mode + reject edits)" },
					],
				});
				if (clack.isCancel(permVal)) process.exit(EXIT_USAGE);
				permissions = permVal as PermissionPolicy;
			}

			const input: ProfileInput = {
				adapter: opts.adapter as AdapterKind,
				role,
				model,
				effort,
				mcp,
				permissions,
			};
			const scope = opts.repo ? "repo" : "global";
			const filePath = saveProfile(name, input, scope);

			if (opts.json) {
				writeJson({ ok: true, name, scope, path: filePath, profile: input });
			} else if (!process.stdin.isTTY) {
				process.stdout.write(`Saved profile "${name}" to ${filePath}\n`);
			} else {
				clack.outro(`Saved profile "${name}" to ${filePath}`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

profileCmd
	.command("ls")
	.description("List merged profiles (repo overrides global).")
	.option("--json", "Output JSON", false)
	.action((opts) => {
		try {
			const profiles = loadMergedProfiles();
			if (opts.json) {
				writeJson({
					globalPath: globalProfilesPath(),
					repoPath: repoProfilesPath(),
					profiles,
				});
				return;
			}
			if (profiles.length === 0) {
				process.stdout.write("No profiles configured. Run: skein profile add\n");
				return;
			}
			for (const p of profiles) {
				const mcpText = Array.isArray(p.mcp) ? p.mcp.join(",") : p.mcp;
				const effortText = p.effort ?? "default";
				process.stdout.write(
					`${p.name.padEnd(12)} ${p.role.padEnd(8)} ${p.adapter.padEnd(10)} ${p.model}  effort=${effortText}  mcp=${mcpText}  perm=${p.permissions}  (${p.source})\n`,
				);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

profileCmd
	.command("show")
	.argument("<name>", "Profile name")
	.option("--json", "Output JSON", false)
	.action((name, opts) => {
		try {
			const profile = resolveProfile(name);
			if (opts.json) {
				writeJson(profile);
			} else {
				process.stdout.write(`${JSON.stringify(profile, null, 2)}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

profileCmd
	.command("rm")
	.argument("<name>", "Profile name")
	.option("--repo", "Remove from repository .skein/profiles.toml", false)
	.option("--json", "Output JSON", false)
	.action((name, opts) => {
		try {
			const scope = opts.repo ? "repo" : "global";
			const removed = removeProfile(name, scope);
			if (opts.json) {
				writeJson({ ok: removed, name, scope });
			} else if (removed) {
				process.stdout.write(`Removed profile "${name}" from ${scope} config.\n`);
			} else {
				process.stderr.write(`Profile "${name}" not found in ${scope} config.\n`);
			}
			process.exit(removed ? EXIT_OK : EXIT_FAILED);
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

profileCmd
	.command("test")
	.argument("<name>", "Profile name")
	.description("Verify a profile by running a PONG prompt over ACP.")
	.option("--timeout <seconds>", "Timeout in seconds", "60")
	.option("--json", "Output JSON", false)
	.action(async (name, opts) => {
		try {
			const profile = resolveProfile(name);
			const timeoutMs = Number(opts.timeout) * 1000;
			const result = await runAcpPrompt({
				profile,
				brief: "Reply with exactly: PONG",
				cwd: process.cwd(),
				timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 60_000,
			});
			const pongOk = result.status === "ok" && result.text.trim().includes("PONG");
			if (opts.json) {
				writeJson({ ok: pongOk, result });
			} else {
				const cost =
					result.usage.costUsd !== undefined ? ` cost=$${result.usage.costUsd.toFixed(6)}` : "";
				process.stdout.write(
					`${pongOk ? "PASS" : "FAIL"}  ${name}  ${profile.model}  ${formatDuration(result.durationMs)}${cost}  session=${result.sessionId ?? "-"}\n`,
				);
				if (!pongOk) {
					process.stdout.write(`reply: ${result.text.trim() || "(empty)"}\n`);
					if (result.error) process.stdout.write(`error: ${result.error}\n`);
				}
			}
			process.exit(pongOk ? EXIT_OK : EXIT_FAILED);
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

program
	.command("exec")
	.description("Run a single prompt using a configured profile (no run/DAG).")
	.requiredOption("-p, --profile <name>", "Profile name")
	.argument("<brief>", "Prompt to send to the agent")
	.option("--cwd <dir>", "Working directory")
	.option("--worktree", "Run inside a new git worktree", false)
	.option("--timeout <seconds>", "Timeout in seconds")
	.option("--events <path>", "Write JSONL event log to path")
	.option("--json", "Output JSON", false)
	.action(async (brief, opts) => {
		try {
			const profile = resolveProfile(opts.profile);
			let cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
			let worktree: string | undefined;
			let branch: string | undefined;

			if (opts.worktree) {
				const wt = createExecWorktree(cwd, profile.name);
				cwd = wt.worktreeDir;
				worktree = wt.worktreeDir;
				branch = wt.branch;
			}

			const timeoutMs = opts.timeout !== undefined ? Number(opts.timeout) * 1000 : undefined;
			const cmd = resolveAdapterCommand(profile);

			const result = await runAcpPrompt({
				profile,
				brief,
				cwd,
				worktree,
				branch,
				timeoutMs: timeoutMs !== undefined && Number.isFinite(timeoutMs) ? timeoutMs : undefined,
				eventsPath: opts.events ? resolve(opts.events) : undefined,
				commandOverride: cmd,
				onTextChunk: opts.json ? undefined : (chunk) => process.stdout.write(chunk),
			});

			if (opts.json) {
				writeJson(result);
			} else {
				if (result.text && !result.text.endsWith("\n")) process.stdout.write("\n");
				const cost =
					result.usage.costUsd !== undefined ? ` cost=$${result.usage.costUsd.toFixed(6)}` : "";
				const wtInfo = worktree ? ` worktree=${worktree} branch=${branch}` : "";
				process.stderr.write(
					`[skein] status=${result.status} stop=${result.stopReason ?? "-"} duration=${formatDuration(result.durationMs)}${cost} session=${result.sessionId ?? "-"}${wtInfo}\n`,
				);
				if (result.error) {
					process.stderr.write(`[skein] error: ${result.error}\n`);
				}
			}

			const ok =
				result.status === "ok" && result.verdict !== "ISSUES" && result.verdict !== "BLOCKED";
			process.exit(ok ? EXIT_OK : EXIT_FAILED);
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

const runCmd = program.command("run").description("Manage multi-task runs.");

runCmd
	.command("create")
	.description("Create a new run in .skein/runs/.")
	.requiredOption("--objective <text>", "Run objective")
	.option("--id <id>", "Custom run ID")
	.option("--shape <shape>", "Run shape: partition or race", "partition")
	.option("--select <rule>", "Race selection rule: first-pass, rank-all, or best-of")
	.option("--done <text>", "Done predicate", "All tasks finish with PASS")
	.option("--max-workers <n>", "Max concurrent workers", "4")
	.option("--cwd <dir>", "Working directory for tasks")
	.option("--json", "Output JSON", false)
	.action((opts) => {
		try {
			if (opts.shape !== "partition" && opts.shape !== "race") {
				exitWithError(`Invalid --shape: ${opts.shape}`, opts.json, EXIT_USAGE);
			}
			const select = opts.select as RunSelect | undefined;
			if (select && select !== "first-pass" && select !== "rank-all" && select !== "best-of") {
				exitWithError(`Invalid --select: ${select}`, opts.json, EXIT_USAGE);
			}
			const run = createRun({
				id: opts.id,
				objective: opts.objective,
				shape: opts.shape as RunShape,
				select,
				done: opts.done,
				maxWorkers: Number(opts.maxWorkers),
				cwd: opts.cwd,
			});
			if (opts.json) {
				writeJson(run);
			} else {
				process.stdout.write(`${run.id}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

runCmd
	.command("start")
	.argument("<run>", "Run ID")
	.description("Start a detached supervisor process for the run.")
	.option("--json", "Output JSON", false)
	.action((runId, opts) => {
		try {
			readRun(runId);
			const pid = spawnSupervisorDetached(runId);
			if (opts.json) {
				writeJson({ ok: true, runId, supervisorPid: pid });
			} else {
				process.stdout.write(`Started supervisor for ${runId} (pid=${pid ?? "-"})\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

runCmd
	.command("ls")
	.description("List runs in .skein/runs/.")
	.option("--json", "Output JSON", false)
	.action((opts) => {
		try {
			const runs = listRuns().map((r) => deriveRunStatus(r.id));
			if (opts.json) {
				writeJson(runs);
				return;
			}
			if (runs.length === 0) {
				process.stdout.write("No runs found.\n");
				return;
			}
			for (const view of runs) {
				const counts = view.tasks.reduce<Record<string, number>>((acc, t) => {
					acc[t.state] = (acc[t.state] ?? 0) + 1;
					return acc;
				}, {});
				const summary = Object.entries(counts)
					.map(([k, v]) => `${k}=${v}`)
					.join(" ");
				process.stdout.write(
					`${view.run.id.padEnd(26)} ${view.run.shape.padEnd(10)} ${view.done ? "DONE" : view.supervisorAlive ? "RUNNING" : "IDLE".padEnd(7)}  ${summary || "no tasks"}  ${view.run.objective}\n`,
				);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

runCmd
	.command("show")
	.argument("<run>", "Run ID")
	.option("--json", "Output JSON", false)
	.action((runId, opts) => {
		try {
			const view = deriveRunStatus(runId);
			if (opts.json) {
				writeJson(view);
				return;
			}
			process.stdout.write(
				`Run:        ${view.run.id} (${view.run.shape}${view.run.select ? `/${view.run.select}` : ""})\n`,
			);
			process.stdout.write(`Objective:  ${view.run.objective}\n`);
			process.stdout.write(
				`Supervisor: ${view.supervisorAlive ? `alive (pid=${view.supervisor?.pid})` : "stopped"}\n`,
			);
			if (view.winner) {
				process.stdout.write(`Winner:     ${view.winner}\n`);
			}
			process.stdout.write("\nTasks:\n");
			for (const t of view.tasks) {
				const cost =
					t.result?.usage.costUsd !== undefined ? ` $${t.result.usage.costUsd.toFixed(6)}` : "";
				const dur = t.result ? ` ${formatDuration(t.result.durationMs)}` : "";
				const att = t.latestAttempt ? ` a${t.latestAttempt}` : "";
				process.stdout.write(
					`  ${t.spec.id.padEnd(16)} ${t.state.padEnd(10)} ${t.spec.profile.padEnd(10)}${att}${dur}${cost}\n`,
				);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

runCmd
	.command("cancel")
	.argument("<run>", "Run ID")
	.description("Request cancellation for all non-terminal tasks in a run.")
	.option("--json", "Output JSON", false)
	.action((runId, opts) => {
		try {
			const tasks = deriveTaskStatuses(runId);
			const cancelled: string[] = [];
			for (const t of tasks) {
				if (!isTerminalState(t.state)) {
					requestTaskCancel(runId, t.spec.id);
					cancelled.push(t.spec.id);
				}
			}
			if (opts.json) {
				writeJson({ ok: true, runId, cancelled });
			} else {
				process.stdout.write(
					`Requested cancel for ${cancelled.length} task(s): ${cancelled.join(", ") || "none"}\n`,
				);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

const taskCmd = program.command("task").description("Manage tasks within a run.");

taskCmd
	.command("add")
	.argument("<run>", "Run ID")
	.requiredOption("--id <id>", "Task ID")
	.requiredOption("-p, --profile <name>", "Profile name")
	.requiredOption("--brief <text>", "Task prompt")
	.option("--deps <ids>", "Comma-separated dependency task IDs")
	.option("--workspace <mode>", "Workspace mode: worktree, shared, or readonly", "shared")
	.option("--timeout <seconds>", "Task timeout in seconds")
	.option("--json", "Output JSON", false)
	.action((runId, opts) => {
		try {
			if (
				opts.workspace !== "worktree" &&
				opts.workspace !== "shared" &&
				opts.workspace !== "readonly"
			) {
				exitWithError(`Invalid --workspace: ${opts.workspace}`, opts.json, EXIT_USAGE);
			}
			const deps = opts.deps
				? opts.deps
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean)
				: [];
			const timeoutMs =
				opts.timeout !== undefined ? Math.round(Number(opts.timeout) * 1000) : undefined;
			const spec = addTask({
				runId,
				id: opts.id,
				profile: opts.profile,
				brief: opts.brief,
				deps,
				workspace: opts.workspace as WorkspaceMode,
				timeoutMs: timeoutMs && Number.isFinite(timeoutMs) ? timeoutMs : undefined,
			});
			if (opts.json) {
				writeJson(spec);
			} else {
				process.stdout.write(`Added task "${spec.id}" to ${runId}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

taskCmd
	.command("ls")
	.argument("<run>", "Run ID")
	.option("--json", "Output JSON", false)
	.action((runId, opts) => {
		try {
			const tasks = deriveTaskStatuses(runId);
			if (opts.json) {
				writeJson(tasks);
				return;
			}
			for (const t of tasks) {
				process.stdout.write(
					`${t.spec.id.padEnd(16)} ${t.state.padEnd(10)} ${t.spec.profile.padEnd(10)} deps=[${t.spec.deps.join(",")}]\n`,
				);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

taskCmd
	.command("show")
	.argument("<run>", "Run ID")
	.argument("<task>", "Task ID")
	.option("--json", "Output JSON", false)
	.action((runId, taskId, opts) => {
		try {
			const view = deriveTaskStatuses(runId).find((t) => t.spec.id === taskId);
			if (!view) {
				exitWithError(`Task "${taskId}" not found in run "${runId}".`, opts.json);
			}
			if (opts.json) {
				writeJson(view);
			} else {
				process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

taskCmd
	.command("retry")
	.argument("<run>", "Run ID")
	.argument("<task>", "Task ID")
	.description("Clear cancel flag so the supervisor launches a fresh attempt.")
	.option("--json", "Output JSON", false)
	.action((runId, taskId, opts) => {
		try {
			clearTaskCancel(runId, taskId);
			const pid = spawnSupervisorDetached(runId);
			if (opts.json) {
				writeJson({ ok: true, runId, taskId, supervisorPid: pid });
			} else {
				process.stdout.write(
					`Cleared cancel for "${taskId}" and ensured supervisor (pid=${pid ?? "-"}).\n`,
				);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

taskCmd
	.command("cancel")
	.argument("<run>", "Run ID")
	.argument("<task>", "Task ID")
	.option("--json", "Output JSON", false)
	.action((runId, taskId, opts) => {
		try {
			requestTaskCancel(runId, taskId);
			if (opts.json) {
				writeJson({ ok: true, runId, taskId });
			} else {
				process.stdout.write(`Requested cancel for "${taskId}" in ${runId}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

program
	.command("logs")
	.argument("<run>", "Run ID")
	.argument("<task>", "Task ID")
	.description("Print JSONL event logs for the latest attempt of a task.")
	.option("-f, --follow", "Follow log output until task finishes", false)
	.action(async (runId, taskId, opts) => {
		try {
			const attempts = listAttemptNumbers(runId, taskId);
			const latest = attempts.at(-1);
			if (!latest) {
				exitWithError(`No attempts yet for "${taskId}" in ${runId}.`, false);
			}
			const eventsPath = attemptEventsPath(runId, taskId, latest);
			let offset = 0;

			const flush = () => {
				if (!existsSync(eventsPath)) return;
				const size = statSync(eventsPath).size;
				if (size <= offset) return;
				const buf = readFileSync(eventsPath);
				const slice = buf.subarray(offset);
				process.stdout.write(slice);
				offset = buf.length;
			};

			flush();
			if (!opts.follow) return;

			for (;;) {
				await new Promise((r) => setTimeout(r, 250));
				flush();
				const view = deriveTaskStatuses(runId).find((t) => t.spec.id === taskId);
				if (view && isTerminalState(view.state)) {
					flush();
					break;
				}
			}
		} catch (err) {
			exitWithError(err, false);
		}
	});

program
	.command("wait")
	.argument("<run>", "Run ID")
	.description("Block until all tasks (or any task with --any) reach a terminal state.")
	.option("--any", "Return as soon as any task reaches a terminal state", false)
	.option("--timeout <seconds>", "Maximum seconds to wait")
	.option("--json", "Output JSON", false)
	.action(async (runId, opts) => {
		try {
			const deadline =
				opts.timeout !== undefined ? Date.now() + Number(opts.timeout) * 1000 : undefined;
			const initialTerminal = new Set(
				deriveTaskStatuses(runId)
					.filter((t) => isTerminalState(t.state))
					.map((t) => t.spec.id),
			);

			for (;;) {
				const view = deriveRunStatus(runId);
				const hasNewTerminal =
					opts.any &&
					view.tasks.some((t) => isTerminalState(t.state) && !initialTerminal.has(t.spec.id));
				if (view.done || hasNewTerminal) {
					if (opts.json) {
						writeJson(view);
					} else {
						process.stdout.write(
							`${view.done ? "DONE" : "EVENT"}  ${runId}${view.winner ? ` winner=${view.winner}` : ""}\n`,
						);
						for (const t of view.tasks) {
							process.stdout.write(`  ${t.spec.id.padEnd(16)} ${t.state}\n`);
						}
					}
					const allOk = view.winner !== undefined || view.tasks.every((t) => t.state === "pass");
					process.exit(allOk ? EXIT_OK : EXIT_FAILED);
				}
				if (deadline !== undefined && Date.now() >= deadline) {
					exitWithError(`Timed out waiting for run "${runId}".`, opts.json);
				}
				await new Promise((r) => setTimeout(r, 200));
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

program
	.command("advise")
	.description("Run a read-only Advisor review (MiniMax Code / Judge style).")
	.requiredOption("-p, --profile <name>", "Advisor profile name")
	.argument("<question>", "What to review or advise on")
	.option("--cwd <dir>", "Working directory")
	.option("--diff [base]", "Attach git diff (optionally against base ref)")
	.option("--timeout <seconds>", "Timeout in seconds")
	.option("--json", "Output JSON", false)
	.action(async (question, opts) => {
		try {
			const baseProfile = resolveProfile(opts.profile);
			const profile = {
				...baseProfile,
				role: "advisor" as const,
				permissions: "readonly" as const,
			};
			const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
			const diff =
				opts.diff === undefined
					? undefined
					: readGitDiff(cwd, typeof opts.diff === "string" ? opts.diff : undefined);
			const brief = buildAdvisorBrief({ question, diff });
			const timeoutMs = opts.timeout !== undefined ? Number(opts.timeout) * 1000 : undefined;
			const result = await runAcpPrompt({
				profile,
				brief,
				cwd,
				timeoutMs: timeoutMs !== undefined && Number.isFinite(timeoutMs) ? timeoutMs : undefined,
				onTextChunk: opts.json ? undefined : (chunk) => process.stdout.write(chunk),
			});

			if (opts.json) {
				writeJson(result);
			} else {
				if (result.text && !result.text.endsWith("\n")) process.stdout.write("\n");
				const cost =
					result.usage.costUsd !== undefined ? ` cost=$${result.usage.costUsd.toFixed(6)}` : "";
				process.stderr.write(
					`[skein advisor] status=${result.status} verdict=${result.verdict ?? "-"} duration=${formatDuration(result.durationMs)}${cost} session=${result.sessionId ?? "-"}\n`,
				);
			}

			const ok =
				result.status === "ok" && result.verdict !== "ISSUES" && result.verdict !== "BLOCKED";
			process.exit(ok ? EXIT_OK : EXIT_FAILED);
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

const worktreeCmd = program.command("worktree").description("Inspect and remove skein worktrees.");

worktreeCmd
	.command("ls")
	.description("List skein-managed worktrees for the current repository.")
	.option("--cwd <dir>", "Repository directory")
	.option("--json", "Output JSON", false)
	.action((opts) => {
		try {
			const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
			const root = resolveWorktreeRoot();
			const worktrees = listRepoWorktrees(cwd, root);
			if (opts.json) {
				writeJson({ worktreeRoot: root, worktrees });
				return;
			}
			if (worktrees.length === 0) {
				process.stdout.write(`No skein worktrees found (root=${root}).\n`);
				return;
			}
			for (const wt of worktrees) {
				const flags = [wt.dirty ? "dirty" : "clean", wt.merged ? "merged" : "unmerged"].join(",");
				process.stdout.write(`${flags.padEnd(16)} ${(wt.branch ?? "-").padEnd(36)} ${wt.path}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

worktreeCmd
	.command("rm")
	.argument("<target>", "Run ID or worktree path")
	.description("Remove skein worktrees matching a run ID or exact path.")
	.option("--cwd <dir>", "Repository directory")
	.option("--force", "Remove even if uncommitted changes exist", false)
	.option("--delete-branch", "Delete branch when already merged", false)
	.option("--json", "Output JSON", false)
	.action((target, opts) => {
		try {
			const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
			const repoRoot = findRepoRoot(cwd);
			const all = listRepoWorktrees(repoRoot);
			const matches = all.filter(
				(wt) =>
					resolve(wt.path).toLowerCase() === resolve(target).toLowerCase() ||
					(wt.branch?.startsWith(`skein/${target}/`) ?? false) ||
					wt.path.includes(target),
			);
			if (matches.length === 0) {
				exitWithError(`No skein worktree matches "${target}".`, opts.json);
			}
			const results = matches.map((wt) => {
				if (wt.dirty && !opts.force) {
					return { path: wt.path, branch: wt.branch, removed: false, skipped: "dirty" };
				}
				const out = removeWorktree(repoRoot, wt.path, {
					force: opts.force,
					deleteBranch: opts.deleteBranch,
					branch: wt.branch,
				});
				return { path: wt.path, branch: wt.branch, ...out };
			});
			if (opts.json) {
				writeJson({ ok: true, results });
				return;
			}
			for (const r of results) {
				const status = r.removed ? "REMOVED" : "SKIPPED";
				process.stdout.write(`${status}  ${r.path}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

program
	.command("gc")
	.description("Remove unchanged, merged, or old skein worktrees and prune git metadata.")
	.option("--cwd <dir>", "Repository directory")
	.option("--dry-run", "Show what would be removed without deleting", false)
	.option("--older-than <days>", "Also remove worktrees older than N days")
	.option("--delete-branches", "Delete branches that are already merged", false)
	.option("--force", "Also remove dirty worktrees", false)
	.option("--json", "Output JSON", false)
	.action((opts) => {
		try {
			const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
			const olderThanDays = opts.olderThan !== undefined ? Number(opts.olderThan) : undefined;
			const actions = collectGarbage(cwd, {
				dryRun: opts.dryRun,
				olderThanDays:
					olderThanDays !== undefined && Number.isFinite(olderThanDays) ? olderThanDays : undefined,
				deleteBranches: opts.deleteBranches,
				force: opts.force,
			});
			if (opts.json) {
				writeJson({ dryRun: opts.dryRun, actions });
				return;
			}
			if (actions.length === 0) {
				process.stdout.write("Nothing to clean.\n");
				return;
			}
			for (const a of actions) {
				const verb = opts.dryRun ? "WOULD_REMOVE" : a.removed ? "REMOVED" : "SKIPPED";
				const extra = a.skippedReason
					? ` (${a.skippedReason})`
					: a.branchDeleted
						? " (branch deleted)"
						: "";
				process.stdout.write(`${verb.padEnd(13)} ${a.reason.padEnd(11)} ${a.path}${extra}\n`);
			}
		} catch (err) {
			exitWithError(err, opts.json);
		}
	});

program
	.command("mcp")
	.description("Start the stdio MCP server for any harness to coordinate runs.")
	.option("--cwd <dir>", "Working directory for .skein/ store")
	.action(async (opts) => {
		try {
			await startMcpStdioServer(opts.cwd ? resolve(opts.cwd) : process.cwd());
		} catch (err) {
			process.stderr.write(`mcp error: ${formatError(err)}\n`);
			process.exit(EXIT_FAILED);
		}
	});

program
	.command("_supervise", { hidden: true })
	.argument("<run>", "Run ID")
	.action(async (runId) => {
		try {
			await runSupervisor(runId);
		} catch (err) {
			process.stderr.write(`supervisor error: ${formatError(err)}\n`);
			process.exit(EXIT_FAILED);
		}
	});

program.parseAsync().catch((err) => {
	process.stderr.write(`error: ${formatError(err)}\n`);
	process.exit(EXIT_FAILED);
});
