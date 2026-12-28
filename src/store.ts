import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
	type AttemptMeta,
	AttemptMetaSchema,
	type ExecResult,
	ExecResultSchema,
	type RunSelect,
	type RunShape,
	type RunSpec,
	RunSpecSchema,
	type SupervisorInfo,
	SupervisorInfoSchema,
	type TaskSpec,
	TaskSpecSchema,
	type TaskState,
	type WorkspaceMode,
} from "./schema.ts";

export function skeinRoot(cwd = process.cwd()): string {
	return join(resolve(cwd), ".skein");
}

export function runsDir(cwd = process.cwd()): string {
	return join(skeinRoot(cwd), "runs");
}

export function runDir(runId: string, cwd = process.cwd()): string {
	return join(runsDir(cwd), runId);
}

export function runJsonPath(runId: string, cwd = process.cwd()): string {
	return join(runDir(runId, cwd), "run.json");
}

export function supervisorJsonPath(runId: string, cwd = process.cwd()): string {
	return join(runDir(runId, cwd), "supervisor.json");
}

export function tasksDir(runId: string, cwd = process.cwd()): string {
	return join(runDir(runId, cwd), "tasks");
}

export function taskDir(runId: string, taskId: string, cwd = process.cwd()): string {
	return join(tasksDir(runId, cwd), taskId);
}

export function taskSpecPath(runId: string, taskId: string, cwd = process.cwd()): string {
	return join(taskDir(runId, taskId, cwd), "spec.json");
}

export function taskCancelPath(runId: string, taskId: string, cwd = process.cwd()): string {
	return join(taskDir(runId, taskId, cwd), "cancel");
}

export function attemptsDir(runId: string, taskId: string, cwd = process.cwd()): string {
	return join(taskDir(runId, taskId, cwd), "attempts");
}

export function attemptDir(
	runId: string,
	taskId: string,
	attempt: number,
	cwd = process.cwd(),
): string {
	return join(attemptsDir(runId, taskId, cwd), String(attempt));
}

export function attemptMetaPath(
	runId: string,
	taskId: string,
	attempt: number,
	cwd = process.cwd(),
): string {
	return join(attemptDir(runId, taskId, attempt, cwd), "meta.json");
}

export function attemptEventsPath(
	runId: string,
	taskId: string,
	attempt: number,
	cwd = process.cwd(),
): string {
	return join(attemptDir(runId, taskId, attempt, cwd), "events.jsonl");
}

export function attemptResultPath(
	runId: string,
	taskId: string,
	attempt: number,
	cwd = process.cwd(),
): string {
	return join(attemptDir(runId, taskId, attempt, cwd), "result.json");
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
	const dir = join(filePath, "..");
	mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	renameSync(tmp, filePath);
}

function readJson<T>(filePath: string, parse: (data: unknown) => T): T | undefined {
	if (!existsSync(filePath)) return undefined;
	return parse(JSON.parse(readFileSync(filePath, "utf8")));
}

export function generateRunId(): string {
	const stamp = new Date().toISOString().replaceAll(":", "").replaceAll("-", "").slice(0, 15);
	const rand = Math.random().toString(36).slice(2, 6);
	return `run-${stamp}-${rand}`;
}

export function isProcessAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

export function isTerminalState(state: TaskState): boolean {
	return (
		state === "pass" ||
		state === "issues" ||
		state === "blocked" ||
		state === "failed" ||
		state === "cancelled"
	);
}

export function createRun(
	input: {
		id?: string;
		objective: string;
		shape?: RunShape;
		select?: RunSelect;
		done?: string;
		maxWorkers?: number;
		cwd?: string;
	},
	storeCwd = process.cwd(),
): RunSpec {
	const id = input.id ?? generateRunId();
	const run: RunSpec = RunSpecSchema.parse({
		id,
		objective: input.objective,
		shape: input.shape ?? "partition",
		select: input.select ?? (input.shape === "race" ? "first-pass" : undefined),
		done: input.done ?? "All tasks finish with PASS",
		maxWorkers: input.maxWorkers ?? 4,
		cwd: resolve(input.cwd ?? storeCwd),
		createdAt: new Date().toISOString(),
	});
	mkdirSync(tasksDir(id, storeCwd), { recursive: true });
	writeJsonAtomic(runJsonPath(id, storeCwd), run);
	return run;
}

export function readRun(runId: string, storeCwd = process.cwd()): RunSpec {
	const run = readJson(runJsonPath(runId, storeCwd), (d) => RunSpecSchema.parse(d));
	if (!run) {
		throw new Error(`Run "${runId}" not found.`);
	}
	return run;
}

export function listRuns(storeCwd = process.cwd()): RunSpec[] {
	const dir = runsDir(storeCwd);
	if (!existsSync(dir)) return [];
	const items: RunSpec[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const run = readJson(runJsonPath(entry.name, storeCwd), (d) => RunSpecSchema.parse(d));
		if (run) items.push(run);
	}
	return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function addTask(
	input: {
		runId: string;
		id: string;
		brief: string;
		profile: string;
		deps?: string[];
		workspace?: WorkspaceMode;
		timeoutMs?: number;
	},
	storeCwd = process.cwd(),
): TaskSpec {
	readRun(input.runId, storeCwd);
	if (existsSync(taskSpecPath(input.runId, input.id, storeCwd))) {
		throw new Error(`Task "${input.id}" already exists in run "${input.runId}".`);
	}
	const spec = TaskSpecSchema.parse({
		...input,
		deps: input.deps ?? [],
		workspace: input.workspace ?? "shared",
		createdAt: new Date().toISOString(),
	});
	mkdirSync(attemptsDir(input.runId, input.id, storeCwd), { recursive: true });
	writeJsonAtomic(taskSpecPath(input.runId, input.id, storeCwd), spec);
	return spec;
}

export function listTaskSpecs(runId: string, storeCwd = process.cwd()): TaskSpec[] {
	const dir = tasksDir(runId, storeCwd);
	if (!existsSync(dir)) return [];
	const items: TaskSpec[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const spec = readJson(taskSpecPath(runId, entry.name, storeCwd), (d) =>
			TaskSpecSchema.parse(d),
		);
		if (spec) items.push(spec);
	}
	return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function readTaskSpec(runId: string, taskId: string, storeCwd = process.cwd()): TaskSpec {
	const spec = readJson(taskSpecPath(runId, taskId, storeCwd), (d) => TaskSpecSchema.parse(d));
	if (!spec) {
		throw new Error(`Task "${taskId}" not found in run "${runId}".`);
	}
	return spec;
}

export function listAttemptNumbers(
	runId: string,
	taskId: string,
	storeCwd = process.cwd(),
): number[] {
	const dir = attemptsDir(runId, taskId, storeCwd);
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
		.map((e) => Number(e.name))
		.sort((a, b) => a - b);
}

export function readAttemptMeta(
	runId: string,
	taskId: string,
	attempt: number,
	storeCwd = process.cwd(),
): AttemptMeta | undefined {
	return readJson(attemptMetaPath(runId, taskId, attempt, storeCwd), (d) =>
		AttemptMetaSchema.parse(d),
	);
}

export function readAttemptResult(
	runId: string,
	taskId: string,
	attempt: number,
	storeCwd = process.cwd(),
): ExecResult | undefined {
	return readJson(attemptResultPath(runId, taskId, attempt, storeCwd), (d) =>
		ExecResultSchema.parse(d),
	);
}

export function isTaskCancelRequested(
	runId: string,
	taskId: string,
	storeCwd = process.cwd(),
): boolean {
	return existsSync(taskCancelPath(runId, taskId, storeCwd));
}

export function requestTaskCancel(runId: string, taskId: string, storeCwd = process.cwd()): void {
	const dir = taskDir(runId, taskId, storeCwd);
	mkdirSync(dir, { recursive: true });
	writeFileSync(taskCancelPath(runId, taskId, storeCwd), `${new Date().toISOString()}\n`, "utf8");
}

export function clearTaskCancel(runId: string, taskId: string, storeCwd = process.cwd()): void {
	rmSync(taskCancelPath(runId, taskId, storeCwd), { force: true });
}

export function writeSupervisorInfo(
	runId: string,
	info: SupervisorInfo,
	storeCwd = process.cwd(),
): void {
	writeJsonAtomic(supervisorJsonPath(runId, storeCwd), info);
}

export function readSupervisorInfo(
	runId: string,
	storeCwd = process.cwd(),
): SupervisorInfo | undefined {
	return readJson(supervisorJsonPath(runId, storeCwd), (d) => SupervisorInfoSchema.parse(d));
}

export type TaskStatusView = {
	spec: TaskSpec;
	state: TaskState;
	latestAttempt?: number;
	meta?: AttemptMeta;
	result?: ExecResult;
	cancelRequested: boolean;
};

function resultToState(result: ExecResult): TaskState {
	if (result.status === "cancelled") return "cancelled";
	if (result.status === "failed") return "failed";
	if (result.verdict === "PASS") return "pass";
	if (result.verdict === "ISSUES") return "issues";
	if (result.verdict === "BLOCKED") return "blocked";
	return "pass";
}

export function deriveTaskStatuses(runId: string, storeCwd = process.cwd()): TaskStatusView[] {
	const specs = listTaskSpecs(runId, storeCwd);
	const rawStates = new Map<string, TaskState>();
	const views: TaskStatusView[] = [];

	for (const spec of specs) {
		const attempts = listAttemptNumbers(runId, spec.id, storeCwd);
		const latestAttempt = attempts.at(-1);
		const cancelRequested = isTaskCancelRequested(runId, spec.id, storeCwd);
		const meta = latestAttempt
			? readAttemptMeta(runId, spec.id, latestAttempt, storeCwd)
			: undefined;
		const result = latestAttempt
			? readAttemptResult(runId, spec.id, latestAttempt, storeCwd)
			: undefined;

		let state: TaskState;
		if (result) {
			state = resultToState(result);
		} else if (cancelRequested && !latestAttempt) {
			state = "cancelled";
		} else if (latestAttempt && meta && isProcessAlive(meta.pid)) {
			state = "running";
		} else if (latestAttempt) {
			state = "failed";
		} else {
			state = "pending";
		}

		rawStates.set(spec.id, state);
		views.push({ spec, state, latestAttempt, meta, result, cancelRequested });
	}

	// Second pass: promote pending tasks whose deps are all satisfied (passed) to ready.
	for (const view of views) {
		if (view.state !== "pending") continue;
		const depsSatisfied = view.spec.deps.every((dep) => {
			const depState = rawStates.get(dep);
			return depState === "pass";
		});
		if (depsSatisfied) {
			view.state = "ready";
		}
	}

	return views;
}

export type RunStatusView = {
	run: RunSpec;
	supervisor?: SupervisorInfo;
	supervisorAlive: boolean;
	tasks: TaskStatusView[];
	done: boolean;
	winner?: string;
};

export function deriveRunStatus(runId: string, storeCwd = process.cwd()): RunStatusView {
	const run = readRun(runId, storeCwd);
	const supervisor = readSupervisorInfo(runId, storeCwd);
	const supervisorAlive = isProcessAlive(supervisor?.pid);
	const tasks = deriveTaskStatuses(runId, storeCwd);
	const winner = run.shape === "race" ? tasks.find((t) => t.state === "pass")?.spec.id : undefined;
	const done =
		tasks.length > 0 &&
		(tasks.every((t) => isTerminalState(t.state)) ||
			(run.shape === "race" && run.select === "first-pass" && winner !== undefined));
	return { run, supervisor, supervisorAlive, tasks, done, winner };
}
