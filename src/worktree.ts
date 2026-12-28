import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export type WorktreeInfo = {
	repoRoot: string;
	worktreeDir: string;
	branch: string;
	baseSha: string;
};

function runGit(args: string[], cwd: string): string {
	const res = spawnSync("git", args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr?.trim() || `exit ${res.status}`}`);
	}
	return res.stdout.trim();
}

export function findRepoRoot(cwd: string): string {
	return runGit(["rev-parse", "--show-toplevel"], resolve(cwd));
}

export function createExecWorktree(cwd: string, label = "exec"): WorktreeInfo {
	const repoRoot = findRepoRoot(cwd);
	const baseSha = runGit(["rev-parse", "HEAD"], repoRoot);
	const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
	const slug = `${label}-${stamp}`;
	const branch = `skein/${slug}`;
	const baseDir = join(repoRoot, ".skein", "worktrees");
	mkdirSync(baseDir, { recursive: true });
	const worktreeDir = join(baseDir, slug);

	runGit(["worktree", "add", "-b", branch, worktreeDir, baseSha], repoRoot);
	return { repoRoot, worktreeDir, branch, baseSha };
}

export function createTaskWorktree(
	cwd: string,
	runId: string,
	taskId: string,
	attempt: number,
): WorktreeInfo {
	const repoRoot = findRepoRoot(cwd);
	const baseSha = runGit(["rev-parse", "HEAD"], repoRoot);
	const branch = `skein/${runId}/${taskId}-a${attempt}`;
	const baseDir = join(repoRoot, ".skein", "worktrees", runId);
	mkdirSync(baseDir, { recursive: true });
	const worktreeDir = join(baseDir, `${taskId}-a${attempt}`);

	runGit(["worktree", "add", "-b", branch, worktreeDir, baseSha], repoRoot);
	return { repoRoot, worktreeDir, branch, baseSha };
}

export function gitStatusShort(cwd: string): string {
	return runGit(["status", "--short"], cwd);
}
