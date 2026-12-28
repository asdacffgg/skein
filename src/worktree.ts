import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export type WorktreeInfo = {
	repoRoot: string;
	worktreeDir: string;
	branch: string;
	baseSha: string;
};

export type ManagedWorktree = {
	path: string;
	head: string;
	branch?: string;
	dirty: boolean;
	merged: boolean;
	ageMs: number;
};

export type GcAction = {
	path: string;
	branch?: string;
	reason: "merged" | "unchanged" | "older-than";
	removed: boolean;
	branchDeleted: boolean;
	skippedReason?: string;
};

function runGitRaw(args: string[], cwd: string) {
	return spawnSync("git", args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] });
}

function runGit(args: string[], cwd: string): string {
	const res = runGitRaw(args, cwd);
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr?.trim() || `exit ${res.status}`}`);
	}
	return res.stdout.trim();
}

export function resolveWorktreeRoot(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.SKEIN_WORKTREE_ROOT?.trim();
	if (configured) return resolve(configured);
	return join(homedir(), ".skein", "worktrees");
}

export function repoWorktreeBucket(repoRoot: string, worktreeRoot = resolveWorktreeRoot()): string {
	const normalized = resolve(repoRoot);
	const hash = createHash("sha1").update(normalized.toLowerCase()).digest("hex").slice(0, 6);
	const name = basename(normalized).replace(/[^a-zA-Z0-9._-]/g, "-") || "repo";
	return join(worktreeRoot, `${name}-${hash}`);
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
	const baseDir = join(repoWorktreeBucket(repoRoot), "exec");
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
	const baseDir = join(repoWorktreeBucket(repoRoot), runId);
	mkdirSync(baseDir, { recursive: true });
	const worktreeDir = join(baseDir, `${taskId}-a${attempt}`);

	runGit(["worktree", "add", "-b", branch, worktreeDir, baseSha], repoRoot);
	return { repoRoot, worktreeDir, branch, baseSha };
}

export function gitStatusShort(cwd: string): string {
	return runGit(["status", "--short"], cwd);
}

export function isWorktreeDirty(worktreeDir: string): boolean {
	if (!existsSync(worktreeDir)) return false;
	const res = runGitRaw(["status", "--porcelain"], worktreeDir);
	if (res.status !== 0) return true;
	return res.stdout.trim().length > 0;
}

export function isWorktreeUnchanged(worktreeDir: string, baseSha: string): boolean {
	if (!existsSync(worktreeDir)) return true;
	if (isWorktreeDirty(worktreeDir)) return false;
	const head = runGitRaw(["rev-parse", "HEAD"], worktreeDir);
	if (head.status !== 0) return false;
	return head.stdout.trim() === baseSha;
}

export function isBranchMerged(repoRoot: string, branch: string): boolean {
	const res = runGitRaw(["merge-base", "--is-ancestor", branch, "HEAD"], repoRoot);
	return res.status === 0;
}

export function pruneWorktrees(repoRoot: string): void {
	runGitRaw(["worktree", "prune"], repoRoot);
}

export function removeWorktree(
	repoRoot: string,
	worktreeDir: string,
	options: { force?: boolean; deleteBranch?: boolean; branch?: string } = {},
): { removed: boolean; branchDeleted: boolean } {
	const args = ["worktree", "remove"];
	if (options.force) args.push("--force");
	args.push(worktreeDir);

	let removed = false;
	if (existsSync(worktreeDir)) {
		runGit(args, repoRoot);
		removed = true;
	}
	pruneWorktrees(repoRoot);

	let branchDeleted = false;
	if (options.deleteBranch && options.branch) {
		if (isBranchMerged(repoRoot, options.branch)) {
			const res = runGitRaw(["branch", "-d", options.branch], repoRoot);
			branchDeleted = res.status === 0;
		}
	}
	return { removed, branchDeleted };
}

function isManagedBranch(branch: string | undefined): boolean {
	return branch?.startsWith("skein/") ?? false;
}

export function listRepoWorktrees(
	cwd = process.cwd(),
	worktreeRoot = resolveWorktreeRoot(),
): ManagedWorktree[] {
	const repoRoot = findRepoRoot(cwd);
	const bucket = repoWorktreeBucket(repoRoot, worktreeRoot).toLowerCase();
	const raw = runGit(["worktree", "list", "--porcelain"], repoRoot);
	const blocks = raw
		.split(/\r?\n\r?\n/)
		.map((b) => b.trim())
		.filter(Boolean);

	const results: ManagedWorktree[] = [];
	const mainPath = resolve(repoRoot).toLowerCase();

	for (const block of blocks) {
		let wtPath = "";
		let head = "";
		let branch: string | undefined;
		for (const line of block.split(/\r?\n/)) {
			if (line.startsWith("worktree ")) wtPath = resolve(line.slice("worktree ".length));
			if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
			if (line.startsWith("branch refs/heads/")) {
				branch = line.slice("branch refs/heads/".length).trim();
			}
		}
		if (!wtPath) continue;
		const lower = wtPath.toLowerCase();
		if (lower === mainPath) continue;
		if (!isManagedBranch(branch) && !lower.startsWith(bucket)) continue;

		const dirty = isWorktreeDirty(wtPath);
		const merged = branch ? isBranchMerged(repoRoot, branch) : false;
		const ageMs = existsSync(wtPath) ? Math.max(0, Date.now() - statSync(wtPath).mtimeMs) : 0;
		results.push({ path: wtPath, head, branch, dirty, merged, ageMs });
	}
	return results;
}

export function collectGarbage(
	cwd = process.cwd(),
	options: {
		dryRun?: boolean;
		olderThanDays?: number;
		deleteBranches?: boolean;
		force?: boolean;
		worktreeRoot?: string;
	} = {},
): GcAction[] {
	const repoRoot = findRepoRoot(cwd);
	const mainHead = runGit(["rev-parse", "HEAD"], repoRoot);
	const worktrees = listRepoWorktrees(repoRoot, options.worktreeRoot);
	const actions: GcAction[] = [];

	for (const wt of worktrees) {
		const isUnchanged = !wt.dirty && wt.head === mainHead;
		const isOlder =
			options.olderThanDays !== undefined &&
			wt.ageMs >= options.olderThanDays * 24 * 60 * 60 * 1000;

		let reason: GcAction["reason"] | undefined;
		if (isUnchanged) reason = "unchanged";
		else if (wt.merged) reason = "merged";
		else if (isOlder) reason = "older-than";
		if (!reason) continue;

		if (wt.dirty && !options.force) {
			actions.push({
				path: wt.path,
				branch: wt.branch,
				reason,
				removed: false,
				branchDeleted: false,
				skippedReason: "dirty (use --force to remove)",
			});
			continue;
		}

		if (options.dryRun) {
			actions.push({
				path: wt.path,
				branch: wt.branch,
				reason,
				removed: false,
				branchDeleted: false,
			});
			continue;
		}

		const outcome = removeWorktree(repoRoot, wt.path, {
			force: options.force,
			deleteBranch: options.deleteBranches,
			branch: wt.branch,
		});
		actions.push({
			path: wt.path,
			branch: wt.branch,
			reason,
			removed: outcome.removed,
			branchDeleted: outcome.branchDeleted,
		});
	}

	if (!options.dryRun) {
		pruneWorktrees(repoRoot);
	}
	return actions;
}
