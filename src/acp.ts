import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { resolveExternalAcpBinary } from "./advisor.ts";
import { buildOpencodeConfigContent, resolveOpencodeBinary } from "./opencode.ts";
import { parseVerdict } from "./report.ts";
import type { ExecResult, PermissionPolicy, Profile, Usage } from "./schema.ts";

export type AcpCommand = {
	command: string;
	args: string[];
	env?: NodeJS.ProcessEnv;
};

export type AcpProbeResult = {
	protocolVersion: number;
	agentName?: string;
	agentVersion?: string;
	modelCount: number;
	effortValues: string[];
	modeValues: string[];
	durationMs: number;
};

export type RunAcpOptions = {
	profile: Profile;
	brief: string;
	cwd: string;
	timeoutMs?: number;
	cancelGraceMs?: number;
	abortSignal?: AbortSignal;
	eventsPath?: string;
	worktree?: string;
	branch?: string;
	commandOverride?: AcpCommand;
	onTextChunk?: (text: string) => void;
};

export function resolveAdapterCommand(profile: Profile): AcpCommand {
	if (profile.adapter === "opencode") {
		const exe = resolveOpencodeBinary();
		const configContent = buildOpencodeConfigContent(profile.mcp);
		const env: NodeJS.ProcessEnv = { ...process.env };
		if (configContent !== undefined) {
			env.OPENCODE_CONFIG_CONTENT = configContent;
		}
		return { command: exe, args: ["acp"], env };
	}
	if (profile.adapter === "claude" || profile.adapter === "codex") {
		const bin = resolveExternalAcpBinary(profile.adapter);
		return { command: bin.command, args: bin.args, env: { ...process.env } };
	}
	throw new Error(`Unsupported adapter: ${String(profile.adapter)}`);
}

function killProcessTree(pid: number | undefined): void {
	if (!pid) return;
	if (process.platform === "win32") {
		spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
			stdio: "ignore",
		});
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Process already exited.
	}
}

function selectPermissionOption(
	options: acp.PermissionOption[],
	policy: PermissionPolicy,
): acp.RequestPermissionResponse {
	if (policy === "write") {
		const allow =
			options.find((o) => o.kind === "allow_once") ??
			options.find((o) => o.kind.startsWith("allow"));
		if (allow) {
			return { outcome: { outcome: "selected", optionId: allow.optionId } };
		}
		return { outcome: { outcome: "cancelled" } };
	}
	const reject =
		options.find((o) => o.kind === "reject_once") ??
		options.find((o) => o.kind.startsWith("reject"));
	if (reject) {
		return { outcome: { outcome: "selected", optionId: reject.optionId } };
	}
	return { outcome: { outcome: "cancelled" } };
}

function appendEvent(eventsPath: string | undefined, event: Record<string, unknown>): void {
	if (!eventsPath) return;
	appendFileSync(eventsPath, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

function extractSelectValues(
	configOptions: acp.SessionConfigOption[] | null | undefined,
	id: string,
): string[] {
	const opt = configOptions?.find((o) => o.id === id);
	if (opt?.type !== "select" || !("options" in opt)) return [];
	return opt.options.flatMap((item) => {
		if ("value" in item && typeof item.value === "string") return [item.value];
		if ("options" in item && Array.isArray(item.options)) {
			return item.options
				.map((sub) => ("value" in sub && typeof sub.value === "string" ? sub.value : undefined))
				.filter((v): v is string => v !== undefined);
		}
		return [];
	});
}

function toNodeStream(child: ReturnType<typeof spawn>): acp.Stream {
	if (!child.stdin || !child.stdout) {
		throw new Error("Agent process did not expose stdin/stdout pipes.");
	}
	return acp.ndJsonStream(
		Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
		Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
	);
}

async function waitForExit(child: ReturnType<typeof spawn>, graceMs = 3000): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.stdin?.end();
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			killProcessTree(child.pid);
			resolve();
		}, graceMs);
		timer.unref();
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

export async function probeAcpAgent(cmd: AcpCommand, cwd = process.cwd()): Promise<AcpProbeResult> {
	const t0 = Date.now();
	const child = spawn(cmd.command, cmd.args, {
		cwd,
		env: cmd.env ?? process.env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const stderrChunks: string[] = [];
	child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d.toString("utf8")));

	const stream = toNodeStream(child);
	const app = acp.client({ name: "skein-doctor" });
	app.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }));

	try {
		return await app.connectWith(stream, async (agent) => {
			const init = await agent.request("initialize", {
				protocolVersion: acp.PROTOCOL_VERSION,
				clientCapabilities: {},
				clientInfo: { name: "skein", version: "0.1.0" },
			});
			const session = await agent.buildSession(cwd).start();
			const configOptions = session.newSessionResponse.configOptions;
			return {
				protocolVersion: init.protocolVersion,
				agentName: init.agentInfo?.name,
				agentVersion: init.agentInfo?.version,
				modelCount: extractSelectValues(configOptions, "model").length,
				effortValues: extractSelectValues(configOptions, "effort"),
				modeValues: extractSelectValues(configOptions, "mode"),
				durationMs: Date.now() - t0,
			};
		});
	} catch (err) {
		const stderr = stderrChunks.join("").trim();
		const detail = stderr ? ` (stderr: ${stderr.slice(0, 400)})` : "";
		throw new Error(`${err instanceof Error ? err.message : String(err)}${detail}`);
	} finally {
		await waitForExit(child);
	}
}

export async function runAcpPrompt(options: RunAcpOptions): Promise<ExecResult> {
	const t0 = Date.now();
	const cmd = options.commandOverride ?? resolveAdapterCommand(options.profile);
	if (options.eventsPath) {
		mkdirSync(dirname(options.eventsPath), { recursive: true });
	}

	const child = spawn(cmd.command, cmd.args, {
		cwd: options.cwd,
		env: cmd.env ?? process.env,
		stdio: ["pipe", "pipe", "pipe"],
	});

	const stderrChunks: string[] = [];
	child.stderr?.on("data", (d: Buffer) => {
		const chunk = d.toString("utf8");
		stderrChunks.push(chunk);
		appendEvent(options.eventsPath, { type: "stderr", text: chunk });
	});

	const effectivePermissions: PermissionPolicy =
		options.profile.role === "advisor" ? "readonly" : options.profile.permissions;

	const stream = toNodeStream(child);
	const app = acp.client({ name: "skein" });
	app.onRequest("session/request_permission", (cx) => {
		const response = selectPermissionOption(cx.params.options, effectivePermissions);
		appendEvent(options.eventsPath, {
			type: "permission",
			policy: effectivePermissions,
			toolCall: cx.params.toolCall.title ?? cx.params.toolCall.toolCallId,
			outcome: response.outcome,
		});
		return response;
	});

	const usage: Usage = {};
	let text = "";
	let sessionId: string | undefined;
	let stopReason: string | undefined;
	let timedOut = false;

	let cancelledByCaller = false;
	const cancelGraceMs = options.cancelGraceMs ?? 5000;
	let timeoutHandle: NodeJS.Timeout | undefined;
	let killHandle: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;

	try {
		await app.connectWith(stream, async (agent) => {
			await agent.request("initialize", {
				protocolVersion: acp.PROTOCOL_VERSION,
				clientCapabilities: {},
				clientInfo: { name: "skein", version: "0.1.0" },
			});

			const session = await agent.buildSession(options.cwd).start();
			sessionId = session.sessionId;
			appendEvent(options.eventsPath, {
				type: "session_started",
				sessionId,
				cwd: options.cwd,
				model: options.profile.model,
				effort: options.profile.effort,
				permissions: options.profile.permissions,
			});

			const configOptions = session.newSessionResponse.configOptions;
			const modeValues = extractSelectValues(configOptions, "mode");
			if (effectivePermissions === "readonly" && modeValues.includes("plan")) {
				await agent.request("session/set_config_option", {
					sessionId,
					configId: "mode",
					value: "plan",
				});
			}

			const modelValues = extractSelectValues(configOptions, "model");
			if (modelValues.length > 0 && !modelValues.includes(options.profile.model)) {
				throw new Error(
					`Model "${options.profile.model}" is not advertised by ${options.profile.adapter}. Run "skein models".`,
				);
			}
			if (configOptions?.some((o) => o.id === "model")) {
				await agent.request("session/set_config_option", {
					sessionId,
					configId: "model",
					value: options.profile.model,
				});
			}

			if (options.profile.effort && configOptions?.some((o) => o.id === "effort")) {
				await agent.request("session/set_config_option", {
					sessionId,
					configId: "effort",
					value: options.profile.effort,
				});
			}

			if (options.abortSignal?.aborted) {
				cancelledByCaller = true;
				timedOut = true;
				stopReason = "cancelled";
				appendEvent(options.eventsPath, { type: "abort_cancel", sessionId });
				return;
			}

			const pump = (async () => {
				for (;;) {
					const msg = await session.nextUpdate();
					if (msg.kind === "stop") {
						return;
					}
					const update = msg.update;
					if (update.sessionUpdate === "agent_message_chunk") {
						if (update.content.type === "text") {
							text += update.content.text;
							options.onTextChunk?.(update.content.text);
						}
						continue;
					}
					if (update.sessionUpdate === "agent_thought_chunk") {
						continue;
					}
					if (update.sessionUpdate === "usage_update") {
						if (update.cost?.amount !== undefined) {
							usage.costUsd = update.cost.amount;
						}
					}
					appendEvent(options.eventsPath, { type: "session_update", update });
				}
			})().catch(() => {});

			const triggerCancel = (reason: "timeout_cancel" | "abort_cancel") => {
				if (cancelledByCaller) return;
				cancelledByCaller = true;
				timedOut = true;
				appendEvent(options.eventsPath, { type: reason, sessionId });
				void agent.notify("session/cancel", { sessionId: session.sessionId }).catch(() => {});
				killHandle = setTimeout(() => {
					appendEvent(options.eventsPath, { type: "timeout_force_kill", sessionId });
					killProcessTree(child.pid);
				}, cancelGraceMs);
				killHandle.unref();
			};

			if (options.abortSignal) {
				onAbort = () => triggerCancel("abort_cancel");
				options.abortSignal.addEventListener("abort", onAbort, { once: true });
			}

			if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
				timeoutHandle = setTimeout(() => triggerCancel("timeout_cancel"), options.timeoutMs);
				timeoutHandle.unref();
			}

			const response = await session.prompt(options.brief);
			stopReason = response.stopReason;
			const rawUsage = (response as { usage?: Record<string, unknown> }).usage;
			if (rawUsage && typeof rawUsage === "object") {
				if (typeof rawUsage.inputTokens === "number") usage.inputTokens = rawUsage.inputTokens;
				if (typeof rawUsage.outputTokens === "number") usage.outputTokens = rawUsage.outputTokens;
				if (typeof rawUsage.thoughtTokens === "number")
					usage.thoughtTokens = rawUsage.thoughtTokens;
				if (typeof rawUsage.cachedReadTokens === "number") {
					usage.cachedReadTokens = rawUsage.cachedReadTokens;
				}
				if (typeof rawUsage.totalTokens === "number") usage.totalTokens = rawUsage.totalTokens;
			}
			appendEvent(options.eventsPath, { type: "stop", stopReason, usage });
			await pump.catch(() => {});
		});

		const cancelled = stopReason === "cancelled" || timedOut;
		const verdict = cancelled ? undefined : parseVerdict(text);
		return {
			status: cancelled ? "cancelled" : "ok",
			verdict,
			stopReason,
			sessionId,
			profile: options.profile.name,
			adapter: options.profile.adapter,
			model: options.profile.model,
			effort: options.profile.effort,
			cwd: options.cwd,
			worktree: options.worktree,
			branch: options.branch,
			durationMs: Date.now() - t0,
			text,
			usage,
			eventsPath: options.eventsPath,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const stderr = stderrChunks.join("").trim();
		const fullError = stderr ? `${message} (stderr: ${stderr.slice(0, 400)})` : message;
		appendEvent(options.eventsPath, { type: "error", error: fullError });
		return {
			status: timedOut ? "cancelled" : "failed",
			stopReason,
			sessionId,
			profile: options.profile.name,
			adapter: options.profile.adapter,
			model: options.profile.model,
			effort: options.profile.effort,
			cwd: options.cwd,
			worktree: options.worktree,
			branch: options.branch,
			durationMs: Date.now() - t0,
			text,
			usage,
			eventsPath: options.eventsPath,
			error: fullError,
		};
	} finally {
		if (onAbort && options.abortSignal) {
			options.abortSignal.removeEventListener("abort", onAbort);
		}
		if (timeoutHandle) clearTimeout(timeoutHandle);
		if (killHandle) clearTimeout(killHandle);
		await waitForExit(child);
	}
}
