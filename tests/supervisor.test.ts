import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveProfile } from "../src/profiles.ts";
import {
	addTask,
	attemptDir,
	attemptMetaPath,
	createRun,
	deriveRunStatus,
	writeJsonAtomic,
} from "../src/store.ts";
import { reconcileStaleAttempts, runSupervisor } from "../src/supervisor.ts";

const fakeAgentPath = resolve(import.meta.dirname, "fake-agent.ts");
const fakeCmd = { command: process.execPath, args: [fakeAgentPath] };

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function setupTempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "skein-p1-"));
	tempDirs.push(dir);
	saveProfile(
		"fake",
		{
			adapter: "opencode",
			role: "worker",
			model: "fake/fast",
			effort: "high",
			mcp: "none",
			permissions: "write",
		},
		"repo",
		dir,
	);
	return dir;
}

describe("P1 supervisor and store", () => {
	it("runs DAG tasks respecting deps", async () => {
		const dir = setupTempRepo();
		const run = createRun({ objective: "dag test", cwd: dir }, dir);
		addTask({ runId: run.id, id: "t1", profile: "fake", brief: "first" }, dir);
		addTask({ runId: run.id, id: "t2", profile: "fake", brief: "second", deps: ["t1"] }, dir);

		await runSupervisor(run.id, { storeCwd: dir, pollMs: 30, commandOverride: fakeCmd });
		const view = deriveRunStatus(run.id, dir);
		expect(view.done).toBe(true);
		const byId = new Map(view.tasks.map((t) => [t.spec.id, t]));
		expect(byId.get("t1")?.state).toBe("pass");
		expect(byId.get("t2")?.state).toBe("pass");
	});

	it("cancels losing tasks in a 3-task first-pass race", async () => {
		const dir = setupTempRepo();
		const run = createRun(
			{ objective: "race test", shape: "race", select: "first-pass", maxWorkers: 3, cwd: dir },
			dir,
		);
		addTask({ runId: run.id, id: "slow-a", profile: "fake", brief: "HANG" }, dir);
		addTask({ runId: run.id, id: "fast", profile: "fake", brief: "win fast" }, dir);
		addTask({ runId: run.id, id: "slow-b", profile: "fake", brief: "HANG" }, dir);

		await runSupervisor(run.id, { storeCwd: dir, pollMs: 30, commandOverride: fakeCmd });
		const view = deriveRunStatus(run.id, dir);
		expect(view.done).toBe(true);
		expect(view.winner).toBe("fast");
		const byId = new Map(view.tasks.map((t) => [t.spec.id, t]));
		expect(byId.get("fast")?.state).toBe("pass");
		expect(byId.get("slow-a")?.state).toBe("cancelled");
		expect(byId.get("slow-b")?.state).toBe("cancelled");
	});

	it("reconciles stale attempts left by a crashed supervisor", async () => {
		const dir = setupTempRepo();
		const run = createRun({ objective: "stale test", cwd: dir }, dir);
		addTask({ runId: run.id, id: "crashed", profile: "fake", brief: "boom" }, dir);
		addTask({ runId: run.id, id: "next", profile: "fake", brief: "after" }, dir);

		// Simulate a supervisor crash mid-attempt (dead PID, no result.json).
		mkdirSync(attemptDir(run.id, "crashed", 1, dir), { recursive: true });
		writeJsonAtomic(attemptMetaPath(run.id, "crashed", 1, dir), {
			n: 1,
			pid: 999_999,
			startedAt: new Date().toISOString(),
		});

		const count = reconcileStaleAttempts(run.id, dir);
		expect(count).toBe(1);

		await runSupervisor(run.id, { storeCwd: dir, pollMs: 30, commandOverride: fakeCmd });
		const view = deriveRunStatus(run.id, dir);
		expect(view.done).toBe(true);
		const byId = new Map(view.tasks.map((t) => [t.spec.id, t]));
		expect(byId.get("crashed")?.state).toBe("failed");
		expect(byId.get("crashed")?.result?.error).toContain("stale attempt");
		expect(byId.get("next")?.state).toBe("pass");
	});
});
