import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeAcpAgent, runAcpPrompt } from "../src/acp.ts";

const fakeAgentPath = resolve(import.meta.dirname, "fake-agent.ts");
const fakeCmd = { command: process.execPath, args: [fakeAgentPath] };

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("ACP client against fake agent", () => {
	it("probes capabilities and config options", async () => {
		const probe = await probeAcpAgent(fakeCmd);
		expect(probe.agentName).toBe("FakeAgent");
		expect(probe.modelCount).toBe(2);
		expect(probe.effortValues).toEqual(["low", "high"]);
		expect(probe.modeValues).toEqual(["build", "plan"]);
	});

	it("sets model and effort, streams text, parses verdict, and writes event log", async () => {
		const dir = mkdtempSync(join(tmpdir(), "skein-acp-"));
		tempDirs.push(dir);
		const eventsPath = join(dir, "events.jsonl");

		const result = await runAcpPrompt({
			profile: {
				name: "worker",
				adapter: "opencode",
				role: "worker",
				model: "fake/fast",
				effort: "high",
				mcp: "none",
				permissions: "write",
			},
			brief: "hello",
			cwd: dir,
			eventsPath,
			commandOverride: fakeCmd,
		});

		expect(result.status).toBe("ok");
		expect(result.verdict).toBe("PASS");
		expect(result.text).toBe("PASS: model=fake/fast effort=high mode=build");
		expect(result.usage.costUsd).toBe(0.00123);
		expect(existsSync(eventsPath)).toBe(true);
		const log = readFileSync(eventsPath, "utf8");
		expect(log).toContain("session_started");
		expect(log).toContain("usage_update");
	});

	it("auto-approves permission requests for write profiles and rejects for readonly", async () => {
		const writeRes = await runAcpPrompt({
			profile: {
				name: "writer",
				adapter: "opencode",
				role: "worker",
				model: "fake/default",
				mcp: "none",
				permissions: "write",
			},
			brief: "ASK_PERMISSION",
			cwd: process.cwd(),
			commandOverride: fakeCmd,
		});
		expect(writeRes.status).toBe("ok");
		expect(writeRes.text).toBe("mode=build perm=allow_1");

		const readonlyRes = await runAcpPrompt({
			profile: {
				name: "judge",
				adapter: "opencode",
				role: "worker",
				model: "fake/default",
				mcp: "none",
				permissions: "readonly",
			},
			brief: "ASK_PERMISSION",
			cwd: process.cwd(),
			commandOverride: fakeCmd,
		});
		expect(readonlyRes.status).toBe("ok");
		expect(readonlyRes.text).toBe("mode=plan perm=reject_1");
	});

	it("sends session/cancel when timeout expires", async () => {
		const result = await runAcpPrompt({
			profile: {
				name: "worker",
				adapter: "opencode",
				role: "worker",
				model: "fake/default",
				mcp: "none",
				permissions: "write",
			},
			brief: "HANG",
			cwd: process.cwd(),
			timeoutMs: 150,
			commandOverride: fakeCmd,
		});
		expect(result.status).toBe("cancelled");
		expect(result.stopReason).toBe("cancelled");
	});
});
