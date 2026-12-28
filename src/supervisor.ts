import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { type AcpCommand, runAcpPrompt } from "./acp.ts";
import { resolveProfile } from "./profiles.ts";
import type { AttemptMeta, ExecResult, TaskSpec } from "./schema.ts";
import {
	attemptDir,
	attemptEventsPath,
	attemptMetaPath,
	attemptResultPath,
	deriveRunStatus,
	deriveTaskStatuses,
	isProcessAlive,
	isTaskCancelRequested,
	isTerminalState,
	listAttemptNumbers,
	readAttemptMeta,
	readAttemptResult,
	readRun,
	readSupervisorInfo,
	requestTaskCancel,
	writeJsonAtomic,
	writeSupervisorInfo,
} from "./store.ts";
import { createTaskWorktree, isWorktreeUnchanged, removeWorktree } from "./worktree.ts";

export type SupervisorOptions = {
	storeCwd?: string;
	pollMs?: number;
	commandOverride?: AcpCommand;
};

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function reconcileStaleAttempts(runId: string, storeCwd = process.cwd()): number {
	const run = readRun(runId, storeCwd);
	const statuses = deriveTaskStatuses(runId, storeCwd);
	let reconciled = 0;

	for (const view of statuses) {
		const attempts = listAttemptNumbers(runId, view.spec.id, storeCwd);
		for (const attempt of attempts) {
			const existingResult = readAttemptResult(runId, view.spec.id, attempt, storeCwd);
			if (existingResult) continue;
			const meta = readAttemptMeta(runId, view.spec.id, attempt, storeCwd);
			if (meta && isProcessAlive(meta.pid)) continue;

			const stale: ExecResult = {
				status: "failed",
				profile: view.spec.profile,
				adapter: "opencode",
				model: "unknown",
				cwd: run.cwd,
				worktree: meta?.worktree,
				branch: meta?.branch,
				durationMs: 0,
				text: "",
				usage: {},
				eventsPath: attemptEventsPath(runId, view.spec.id, attempt, storeCwd),
				error: "stale attempt (previous supervisor exited before writing result.json)",
			};
			writeJsonAtomic(attemptResultPath(runId, view.spec.id, attempt, storeCwd), stale);
			reconciled++;
		}
	}

	return reconciled;
}

function writeSyntheticResult(
	runCwd: string,
	spec: TaskSpec,
	status: "cancelled" | "failed",
	error: string,
	attempt: number,
	storeCwd: string,
): void {
	const result: ExecResult = {
		status,
		profile: spec.profile,
		adapter: "opencode",
		model: "unknown",
		cwd: runCwd,
		durationMs: 0,
		text: "",
		usage: {},
		error,
	};
	writeJsonAtomic(attemptResultPath(spec.runId, spec.id, attempt, storeCwd), result);
}

export async function runSupervisor(
	runId: string,
	options: SupervisorOptions = {},
): Promise<{ alreadyRunning: boolean; reconciled: number }> {
	const storeCwd = options.storeCwd ?? process.cwd();
	const pollMs = options.pollMs ?? 150;
	const existing = readSupervisorInfo(runId, storeCwd);
	if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
		return { alreadyRunning: true, reconciled: 0 };
	}

	const startedAt = new Date().toISOString();
	writeSupervisorInfo(runId, { pid: process.pid, startedAt, heartbeatAt: startedAt }, storeCwd);

	const reconciled = reconcileStaleAttempts(runId, storeCwd);
	const inFlight = new Map<string, { controller: AbortController; promise: Promise<void> }>();

	const launchTask = (spec: TaskSpec, runCwd: string) => {
		const attempts = listAttemptNumbers(runId, spec.id, storeCwd);
		const nextAttempt = (attempts.at(-1) ?? 0) + 1;
		mkdirSync(attemptDir(runId, spec.id, nextAttempt, storeCwd), { recursive: true });

		// Write meta.json before potentially slow worktree setup so status polling
		// never observes an attempt directory without a live pid.
		const initialMeta: AttemptMeta = {
			n: nextAttempt,
			pid: process.pid,
			startedAt: new Date().toISOString(),
		};
		writeJsonAtomic(attemptMetaPath(runId, spec.id, nextAttempt, storeCwd), initialMeta);

		let taskCwd = runCwd;
		let worktree: string | undefined;
		let branch: string | undefined;
		let wtRepoRoot: string | undefined;
		let wtBaseSha: string | undefined;
		if (spec.workspace === "worktree") {
			const wt = createTaskWorktree(runCwd, runId, spec.id, nextAttempt);
			taskCwd = wt.worktreeDir;
			worktree = wt.worktreeDir;
			branch = wt.branch;
			wtRepoRoot = wt.repoRoot;
			wtBaseSha = wt.baseSha;
			writeJsonAtomic(attemptMetaPath(runId, spec.id, nextAttempt, storeCwd), {
				...initialMeta,
				worktree,
				branch,
			});
		}

		const controller = new AbortController();
		const eventsPath = attemptEventsPath(runId, spec.id, nextAttempt, storeCwd);

		const promise = (async () => {
			try {
				const profile = resolveProfile(spec.profile, storeCwd);
				const effectiveProfile =
					spec.workspace === "readonly"
						? { ...profile, permissions: "readonly" as const }
						: profile;

				const result = await runAcpPrompt({
					profile: effectiveProfile,
					brief: spec.brief,
					cwd: taskCwd,
					worktree,
					branch,
					timeoutMs: spec.timeoutMs,
					abortSignal: controller.signal,
					eventsPath,
					commandOverride: options.commandOverride,
				});
				writeJsonAtomic(attemptResultPath(runId, spec.id, nextAttempt, storeCwd), result);
			} catch (err) {
				writeSyntheticResult(
					taskCwd,
					spec,
					controller.signal.aborted ? "cancelled" : "failed",
					err instanceof Error ? err.message : String(err),
					nextAttempt,
					storeCwd,
				);
			} finally {
				if (worktree && wtRepoRoot && wtBaseSha && isWorktreeUnchanged(worktree, wtBaseSha)) {
					try {
						removeWorktree(wtRepoRoot, worktree, { deleteBranch: true, branch });
					} catch {
						// Best-effort cleanup; remaining worktrees can be cleared with `skein gc`.
					}
				}
				inFlight.delete(spec.id);
			}
		})();

		inFlight.set(spec.id, { controller, promise });
	};

	for (;;) {
		writeSupervisorInfo(
			runId,
			{ pid: process.pid, startedAt, heartbeatAt: new Date().toISOString() },
			storeCwd,
		);

		const status = deriveRunStatus(runId, storeCwd);
		const byId = new Map(status.tasks.map((t) => [t.spec.id, t]));

		// Race first-pass: once a task passes, cancel all remaining non-terminal tasks.
		if (status.run.shape === "race" && status.run.select === "first-pass" && status.winner) {
			for (const task of status.tasks) {
				if (task.spec.id === status.winner) continue;
				if (isTerminalState(task.state)) continue;
				if (!isTaskCancelRequested(runId, task.spec.id, storeCwd)) {
					requestTaskCancel(runId, task.spec.id, storeCwd);
				}
			}
		}

		// Propagate cancellation to in-flight tasks and mark pending tasks with failed deps cancelled.
		for (const task of status.tasks) {
			const running = inFlight.get(task.spec.id);
			if (running && isTaskCancelRequested(runId, task.spec.id, storeCwd)) {
				running.controller.abort();
				continue;
			}
			if (task.state === "pending" && !running) {
				const blockedDep = task.spec.deps.find((depId) => {
					const dep = byId.get(depId);
					return dep && isTerminalState(dep.state) && dep.state !== "pass";
				});
				if (blockedDep) {
					requestTaskCancel(runId, task.spec.id, storeCwd);
				}
			}
		}

		// Re-derive after propagating cancellations, then launch ready tasks up to maxWorkers.
		const latest = deriveRunStatus(runId, storeCwd);
		for (const task of latest.tasks) {
			if (inFlight.size >= latest.run.maxWorkers) break;
			if (task.state !== "ready") continue;
			if (inFlight.has(task.spec.id)) continue;
			if (task.cancelRequested) continue;
			launchTask(task.spec, latest.run.cwd);
		}

		if (inFlight.size === 0) {
			const check = deriveRunStatus(runId, storeCwd);
			const hasLaunchable = check.tasks.some((t) => t.state === "ready" && !t.cancelRequested);
			if (!hasLaunchable) {
				break;
			}
		}

		await sleep(pollMs);
	}

	return { alreadyRunning: false, reconciled };
}

export function spawnSupervisorDetached(
	runId: string,
	cliEntry = process.argv[1],
	storeCwd = process.cwd(),
): number | undefined {
	if (!cliEntry) {
		throw new Error("Could not determine CLI entry path to spawn supervisor.");
	}
	const child = spawn(process.execPath, [cliEntry, "_supervise", runId], {
		cwd: storeCwd,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	child.unref();
	return child.pid;
}
