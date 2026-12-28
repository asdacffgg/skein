import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createSkeinMcpServer } from "../src/mcp.ts";
import { saveProfile } from "../src/profiles.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function parseToolJson(result: unknown): Record<string, unknown> {
	const r = result as { content: Array<{ type: string; text: string }> };
	return JSON.parse(r.content[0].text) as Record<string, unknown>;
}

describe("skein MCP server", () => {
	it("lists tools and drives profiles, run_create, task_add, run_show, task_cancel", async () => {
		const dir = mkdtempSync(join(tmpdir(), "skein-mcp-"));
		tempDirs.push(dir);
		saveProfile(
			"worker",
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

		const server = createSkeinMcpServer(dir);
		const client = new Client({ name: "test-client", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name).sort();
		expect(names).toEqual([
			"advisor_review",
			"profiles_list",
			"run_create",
			"run_show",
			"run_start",
			"task_add",
			"task_cancel",
			"task_result",
			"wait",
		]);

		const profiles = parseToolJson(await client.callTool({ name: "profiles_list", arguments: {} }));
		expect(Array.isArray(profiles.profiles)).toBe(true);

		const run = parseToolJson(
			await client.callTool({
				name: "run_create",
				arguments: { objective: "mcp smoke", shape: "partition" },
			}),
		);
		const runId = String(run.id);

		await client.callTool({
			name: "task_add",
			arguments: {
				runId,
				tasks: [{ id: "t1", profile: "worker", brief: "do work" }],
			},
		});

		const shown = parseToolJson(await client.callTool({ name: "run_show", arguments: { runId } }));
		expect((shown.tasks as Array<{ spec: { id: string } }>)[0].spec.id).toBe("t1");

		const cancelled = parseToolJson(
			await client.callTool({ name: "task_cancel", arguments: { runId, taskId: "t1" } }),
		);
		expect(cancelled.ok).toBe(true);

		const task = parseToolJson(
			await client.callTool({ name: "task_result", arguments: { runId, taskId: "t1" } }),
		);
		expect(task.state).toBe("cancelled");

		const advise = parseToolJson(
			await client.callTool({
				name: "advisor_review",
				arguments: { runId, taskId: "t1", profile: "worker", question: "Check safety" },
			}),
		);
		const advisorTask = advise.advisorTask as {
			id: string;
			deps: string[];
			workspace: string;
			brief: string;
		};
		expect(advisorTask.id).toBe("advise-t1");
		expect(advisorTask.deps).toEqual(["t1"]);
		expect(advisorTask.workspace).toBe("readonly");
		expect(advisorTask.brief).toContain("Check safety");

		await client.close();
		await server.close();
	});
});
