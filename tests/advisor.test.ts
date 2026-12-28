import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runAcpPrompt } from "../src/acp.ts";
import { buildAdvisorBrief } from "../src/advisor.ts";

const fakeAgentPath = resolve(import.meta.dirname, "fake-agent.ts");
const fakeCmd = { command: process.execPath, args: [fakeAgentPath] };

describe("advisor role", () => {
	it("formats advisor review briefs with task context and diff", () => {
		const brief = buildAdvisorBrief({
			question: "Verify error handling",
			targetTask: {
				spec: {
					id: "t1",
					runId: "r1",
					brief: "Fix parser",
					profile: "worker",
					deps: [],
					workspace: "shared",
					createdAt: "2026-12-28T00:00:00Z",
				},
				state: "pass",
				cancelRequested: false,
				result: {
					status: "ok",
					verdict: "PASS",
					profile: "worker",
					adapter: "opencode",
					model: "fake/fast",
					cwd: ".",
					durationMs: 100,
					text: "PASS: updated parser",
					usage: {},
				},
			},
			diff: "+return ok;\n",
		});
		expect(brief).toContain("Advisor (read-only reviewer)");
		expect(brief).toContain("Verify error handling");
		expect(brief).toContain("PASS: updated parser");
		expect(brief).toContain("+return ok;");
	});

	it("forces readonly permissions and plan mode for advisor profiles", async () => {
		const res = await runAcpPrompt({
			profile: {
				name: "advisor",
				adapter: "opencode",
				role: "advisor",
				model: "fake/default",
				mcp: "none",
				permissions: "write",
			},
			brief: "ASK_PERMISSION",
			cwd: process.cwd(),
			commandOverride: fakeCmd,
		});
		expect(res.status).toBe("ok");
		expect(res.text).toBe("mode=plan perm=reject_1");
	});
});
