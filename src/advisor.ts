import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { TaskStatusView } from "./store.ts";

export function resolveExternalAcpBinary(
	adapter: "claude" | "codex",
	env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } {
	const envKey = adapter === "claude" ? "SKEIN_CLAUDE_ACP_BIN" : "SKEIN_CODEX_ACP_BIN";
	const override = env[envKey];
	if (override && existsSync(override)) {
		return { command: override, args: [] };
	}

	const binName = adapter === "claude" ? "claude-code-acp" : "codex-acp";
	const pkgName =
		adapter === "claude" ? "@zed-industries/claude-code-acp" : "@zed-industries/codex-acp";
	const locator = process.platform === "win32" ? "where.exe" : "which";
	const res = spawnSync(locator, [binName], { encoding: "utf8", env });
	if (res.status === 0 && res.stdout) {
		const candidate = res.stdout
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find((l) => l.length > 0 && existsSync(l));
		if (candidate) {
			return { command: candidate, args: [] };
		}
	}

	throw new Error(`Could not locate "${binName}". Install "${pkgName}" or set ${envKey}.`);
}

export function buildAdvisorBrief(params: {
	question: string;
	targetTask?: TaskStatusView;
	diff?: string;
}): string {
	const sections: string[] = [
		"You are an Advisor (read-only reviewer). Do not edit files or run destructive commands.",
		"Evaluate the work critically using concrete evidence (file paths, lines, command output).",
		"Start your reply with exactly one verdict line: PASS:, ISSUES:, or BLOCKED: followed by a short summary.",
		"",
		`## Review Request\n${params.question}`,
	];

	if (params.targetTask) {
		const t = params.targetTask;
		sections.push(
			"",
			`## Target Task: ${t.spec.id} (state=${t.state}, profile=${t.spec.profile})`,
			`Brief: ${t.spec.brief}`,
		);
		if (t.result?.text) {
			sections.push("", "### Worker Output", t.result.text.slice(0, 8000));
		}
		if (t.result?.error) {
			sections.push("", "### Worker Error", t.result.error);
		}
		if (t.meta?.branch) {
			sections.push("", `Branch: ${t.meta.branch}`);
		}
	}

	if (params.diff?.trim()) {
		sections.push("", "## Diff", "```diff", params.diff.slice(0, 12000), "```");
	}

	return sections.join("\n");
}

export function readGitDiff(cwd: string, base?: string): string {
	const args = base ? ["diff", `${base}..HEAD`] : ["diff"];
	const res = spawnSync("git", args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr?.trim() || `exit ${res.status}`}`);
	}
	return res.stdout;
}
