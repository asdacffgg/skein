import { resolve } from "node:path";
import * as clack from "@clack/prompts";
import { Command } from "@commander-js/extra-typings";
import { probeAcpAgent, resolveAdapterCommand, runAcpPrompt } from "./acp.ts";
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
import type { McpPolicy, PermissionPolicy, ProfileInput } from "./schema.ts";
import { createExecWorktree } from "./worktree.ts";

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
	.option("--adapter <adapter>", "Adapter name", "opencode")
	.option("--model <model>", "Model ID (provider/model)")
	.option("--effort <effort>", "Effort level (low, high, max, etc.)")
	.option("--mcp <policy>", "MCP policy: none, inherit, or comma-separated allowlist", "none")
	.option("--permissions <policy>", "Permission policy: write or readonly", "write")
	.option("--repo", "Save to repository .skein/profiles.toml instead of global config", false)
	.option("--json", "Output JSON", false)
	.action(async (argName, opts) => {
		try {
			if (opts.adapter !== "opencode") {
				exitWithError(`Unsupported adapter: ${opts.adapter}`, opts.json, EXIT_USAGE);
			}
			if (opts.permissions !== "write" && opts.permissions !== "readonly") {
				exitWithError(`Invalid --permissions: ${opts.permissions}`, opts.json, EXIT_USAGE);
			}

			let name = argName;
			let model = opts.model;
			let effort = opts.effort;
			let mcp = parseMcpFlag(opts.mcp);
			let permissions: PermissionPolicy = opts.permissions;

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
				adapter: "opencode",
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
					`${p.name.padEnd(12)} ${p.adapter.padEnd(10)} ${p.model}  effort=${effortText}  mcp=${mcpText}  perm=${p.permissions}  (${p.source})\n`,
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

program.parseAsync().catch((err) => {
	process.stderr.write(`error: ${formatError(err)}\n`);
	process.exit(EXIT_FAILED);
});
