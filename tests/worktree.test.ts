import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	collectGarbage,
	createTaskWorktree,
	listRepoWorktrees,
	repoWorktreeBucket,
	resolveWorktreeRoot,
} from "../src/worktree.ts";

const tempDirs: string[] = [];
const prevRoot = process.env.SKEIN_WORKTREE_ROOT;

afterEach(() => {
	if (prevRoot === undefined) {
		delete process.env.SKEIN_WORKTREE_ROOT;
	} else {
		process.env.SKEIN_WORKTREE_ROOT = prevRoot;
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function initGitRepo(): { repoDir: string; wtRoot: string } {
	const base = mkdtempSync(join(tmpdir(), "skein-wt-"));
	tempDirs.push(base);
	const repoDir = join(base, "repo");
	const wtRoot = join(base, "external-worktrees");
	spawnSync("git", ["init", "-q", "-b", "main", repoDir], { stdio: "ignore" });
	spawnSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
	spawnSync("git", ["-C", repoDir, "config", "user.email", "t@example.com"], { stdio: "ignore" });
	writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
	spawnSync("git", ["-C", repoDir, "add", "README.md"], { stdio: "ignore" });
	spawnSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"], { stdio: "ignore" });
	return { repoDir, wtRoot };
}

describe("external worktree root and gc", () => {
	it("resolves SKEIN_WORKTREE_ROOT and builds a repo bucket outside the repo", () => {
		const root = resolveWorktreeRoot({ SKEIN_WORKTREE_ROOT: "D:/custom-wt" });
		expect(root).toBe(resolve("D:/custom-wt"));
		const bucket = repoWorktreeBucket("D:/workspace/demo", root);
		expect(bucket.startsWith(root)).toBe(true);
		expect(bucket).toMatch(/demo-[0-9a-f]{6}$/);
	});

	it("creates worktrees outside repo and cleans unchanged ones while keeping dirty ones", () => {
		const { repoDir, wtRoot } = initGitRepo();
		process.env.SKEIN_WORKTREE_ROOT = wtRoot;

		const cleanWt = createTaskWorktree(repoDir, "run-1", "clean", 1);
		const dirtyWt = createTaskWorktree(repoDir, "run-1", "dirty", 1);

		expect(cleanWt.worktreeDir.startsWith(resolve(wtRoot))).toBe(true);
		expect(cleanWt.worktreeDir.startsWith(resolve(repoDir))).toBe(false);

		writeFileSync(join(dirtyWt.worktreeDir, "edit.txt"), "wip\n", "utf8");

		const listed = listRepoWorktrees(repoDir, wtRoot);
		expect(listed.length).toBe(2);

		const dryRun = collectGarbage(repoDir, { dryRun: true, worktreeRoot: wtRoot });
		const dryClean = dryRun.find((a) => a.path === cleanWt.worktreeDir);
		const dryDirty = dryRun.find((a) => a.path === dirtyWt.worktreeDir);
		expect(dryClean?.reason).toBe("unchanged");
		expect(dryClean?.skippedReason).toBeUndefined();
		expect(dryDirty?.skippedReason).toContain("dirty");
		expect(existsSync(cleanWt.worktreeDir)).toBe(true);

		const realRun = collectGarbage(repoDir, { deleteBranches: true, worktreeRoot: wtRoot });
		const realClean = realRun.find((a) => a.path === cleanWt.worktreeDir);
		const realDirty = realRun.find((a) => a.path === dirtyWt.worktreeDir);
		expect(realClean?.removed).toBe(true);
		expect(realClean?.branchDeleted).toBe(true);
		expect(realDirty?.removed).toBe(false);
		expect(realDirty?.skippedReason).toContain("dirty");
		expect(existsSync(cleanWt.worktreeDir)).toBe(false);
		expect(existsSync(dirtyWt.worktreeDir)).toBe(true);
	});
});
