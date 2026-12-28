import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readProfilesFile, writeProfilesFile } from "../src/profiles.ts";
import { parseVerdict } from "../src/report.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("profiles file roundtrip", () => {
	it("writes and reads valid profiles.toml", () => {
		const dir = mkdtempSync(join(tmpdir(), "skein-profiles-"));
		tempDirs.push(dir);
		const file = join(dir, ".skein", "profiles.toml");

		writeProfilesFile(file, {
			worker: {
				adapter: "opencode",
				role: "worker",
				model: "magpie/qwen-token-plan/deepseek-v4.1-flash-1214",
				effort: "high",
				mcp: "none",
				permissions: "write",
			},
			advisor: {
				adapter: "claude",
				role: "advisor",
				model: "claude-opus-4",
				mcp: ["context7"],
				permissions: "readonly",
			},
		});

		const loaded = readProfilesFile(file);
		expect(loaded.worker).toEqual({
			adapter: "opencode",
			role: "worker",
			model: "magpie/qwen-token-plan/deepseek-v4.1-flash-1214",
			effort: "high",
			mcp: "none",
			permissions: "write",
		});
		expect(loaded.advisor).toEqual({
			adapter: "claude",
			role: "advisor",
			model: "claude-opus-4",
			mcp: ["context7"],
			permissions: "readonly",
		});
	});
});

describe("parseVerdict", () => {
	it("detects PASS, ISSUES, and BLOCKED headers", () => {
		expect(parseVerdict("PASS: all checks passed")).toBe("PASS");
		expect(parseVerdict("**ISSUES** - found 2 bugs")).toBe("ISSUES");
		expect(parseVerdict("## BLOCKED\nWaiting on credentials")).toBe("BLOCKED");
		expect(parseVerdict("I'll locate and read the file first.ISSUES: found edge case")).toBe(
			"ISSUES",
		);
		expect(parseVerdict("PONG")).toBeUndefined();
	});
});
