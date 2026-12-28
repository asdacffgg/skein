import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { buildAdvisorBrief } from "./advisor.ts";
import { loadMergedProfiles } from "./profiles.ts";
import { RunSelectSchema, RunShapeSchema, WorkspaceModeSchema } from "./schema.ts";
import {
	addTask,
	createRun,
	deriveRunStatus,
	deriveTaskStatuses,
	isTerminalState,
	readRun,
	requestTaskCancel,
} from "./store.ts";
import { spawnSupervisorDetached } from "./supervisor.ts";

function jsonContent(value: unknown) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
	};
}

export function createSkeinMcpServer(storeCwd = process.cwd()): McpServer {
	const server = new McpServer({
		name: "skein",
		version: "0.1.0",
	});

	server.registerTool(
		"profiles_list",
		{
			description: "List merged skein model profiles (repository config overrides global).",
			inputSchema: {
				cwd: z.string().optional().describe("Optional working directory for repo-level profiles."),
			},
		},
		async ({ cwd }) => jsonContent({ profiles: loadMergedProfiles(cwd ?? storeCwd) }),
	);

	server.registerTool(
		"run_create",
		{
			description: "Create a new swarm run directory under .skein/runs/.",
			inputSchema: {
				objective: z.string().min(1).describe("Goal of this run."),
				shape: RunShapeSchema.optional().describe("partition (default) or race."),
				select: RunSelectSchema.optional().describe(
					"Race selection rule: first-pass, rank-all, or best-of.",
				),
				done: z.string().optional().describe("Done predicate description."),
				maxWorkers: z.number().int().min(1).max(32).optional().describe("Max concurrent workers."),
				cwd: z.string().optional().describe("Working directory for tasks in this run."),
			},
		},
		async (args) => {
			const run = createRun(
				{
					objective: args.objective,
					shape: args.shape,
					select: args.select,
					done: args.done,
					maxWorkers: args.maxWorkers,
					cwd: args.cwd ?? storeCwd,
				},
				storeCwd,
			);
			return jsonContent(run);
		},
	);

	server.registerTool(
		"task_add",
		{
			description: "Add one or more tasks to an existing run.",
			inputSchema: {
				runId: z.string().min(1).describe("Run ID."),
				tasks: z
					.array(
						z.object({
							id: z.string().min(1).describe("Unique task ID within the run."),
							profile: z.string().min(1).describe("Profile name from profiles_list."),
							brief: z.string().min(1).describe("Standalone prompt for the worker."),
							deps: z.array(z.string()).optional().describe("Task IDs that must PASS first."),
							workspace: WorkspaceModeSchema.optional().describe(
								"worktree, shared (default), or readonly.",
							),
							timeoutSeconds: z.number().positive().optional().describe("Optional timeout."),
						}),
					)
					.min(1),
			},
		},
		async ({ runId, tasks }) => {
			const added = tasks.map((t) =>
				addTask(
					{
						runId,
						id: t.id,
						profile: t.profile,
						brief: t.brief,
						deps: t.deps,
						workspace: t.workspace,
						timeoutMs:
							t.timeoutSeconds !== undefined ? Math.round(t.timeoutSeconds * 1000) : undefined,
					},
					storeCwd,
				),
			);
			return jsonContent({ runId, added });
		},
	);

	server.registerTool(
		"run_start",
		{
			description: "Start a detached supervisor process to execute ready tasks in the run.",
			inputSchema: {
				runId: z.string().min(1).describe("Run ID."),
			},
		},
		async ({ runId }) => {
			readRun(runId, storeCwd);
			const supervisorPid = spawnSupervisorDetached(runId, process.argv[1], storeCwd);
			return jsonContent({ ok: true, runId, supervisorPid });
		},
	);

	server.registerTool(
		"run_show",
		{
			description: "Get the current derived status of a run and all its tasks.",
			inputSchema: {
				runId: z.string().min(1).describe("Run ID."),
			},
		},
		async ({ runId }) => jsonContent(deriveRunStatus(runId, storeCwd)),
	);

	server.registerTool(
		"wait",
		{
			description:
				"Block until all tasks reach a terminal state (or mode='any' returns when one finishes).",
			inputSchema: {
				runId: z.string().min(1).describe("Run ID."),
				mode: z.enum(["all", "any"]).optional().describe("Wait for all (default) or any task."),
				timeoutSeconds: z.number().positive().optional().describe("Max seconds to wait."),
			},
		},
		async ({ runId, mode, timeoutSeconds }) => {
			const deadline =
				timeoutSeconds !== undefined ? Date.now() + timeoutSeconds * 1000 : undefined;
			const initialTerminal = new Set(
				deriveTaskStatuses(runId, storeCwd)
					.filter((t) => isTerminalState(t.state))
					.map((t) => t.spec.id),
			);

			for (;;) {
				const view = deriveRunStatus(runId, storeCwd);
				const hasNewTerminal =
					mode === "any" &&
					view.tasks.some((t) => isTerminalState(t.state) && !initialTerminal.has(t.spec.id));
				if (view.done || hasNewTerminal) {
					return jsonContent(view);
				}
				if (deadline !== undefined && Date.now() >= deadline) {
					return jsonContent({ timedOut: true, ...view });
				}
				await new Promise((r) => setTimeout(r, 200));
			}
		},
	);

	server.registerTool(
		"task_result",
		{
			description: "Inspect a task's current state, latest attempt metadata, and result.",
			inputSchema: {
				runId: z.string().min(1).describe("Run ID."),
				taskId: z.string().min(1).describe("Task ID."),
			},
		},
		async ({ runId, taskId }) => {
			const task = deriveTaskStatuses(runId, storeCwd).find((t) => t.spec.id === taskId);
			if (!task) {
				throw new Error(`Task "${taskId}" not found in run "${runId}".`);
			}
			return jsonContent(task);
		},
	);

	server.registerTool(
		"task_cancel",
		{
			description:
				"Request cancellation for a task, or omit taskId to cancel all non-terminal tasks in the run.",
			inputSchema: {
				runId: z.string().min(1).describe("Run ID."),
				taskId: z.string().min(1).optional().describe("Optional task ID."),
			},
		},
		async ({ runId, taskId }) => {
			if (taskId) {
				requestTaskCancel(runId, taskId, storeCwd);
				return jsonContent({ ok: true, runId, cancelled: [taskId] });
			}
			const cancelled: string[] = [];
			for (const t of deriveTaskStatuses(runId, storeCwd)) {
				if (!isTerminalState(t.state)) {
					requestTaskCancel(runId, t.spec.id, storeCwd);
					cancelled.push(t.spec.id);
				}
			}
			return jsonContent({ ok: true, runId, cancelled });
		},
	);

	server.registerTool(
		"advisor_review",
		{
			description:
				"Attach a read-only Advisor task (MiniMax Code / Judge style) to review a target task with concrete evidence.",
			inputSchema: {
				runId: z.string().min(1).describe("Run ID."),
				taskId: z.string().min(1).describe("Target task ID to review."),
				profile: z.string().min(1).describe("Advisor profile name."),
				advisorTaskId: z
					.string()
					.min(1)
					.optional()
					.describe("Optional task ID (default: advise-<taskId>)."),
				question: z.string().optional().describe("Specific review question or criteria."),
			},
		},
		async ({ runId, taskId, profile, advisorTaskId, question }) => {
			const target = deriveTaskStatuses(runId, storeCwd).find((t) => t.spec.id === taskId);
			if (!target) {
				throw new Error(`Task "${taskId}" not found in run "${runId}".`);
			}
			const brief = buildAdvisorBrief({
				question:
					question ??
					"Review the worker's output and evidence. Flag bugs, missing checks, or risks with concrete citations.",
				targetTask: target,
			});
			const spec = addTask(
				{
					runId,
					id: advisorTaskId ?? `advise-${taskId}`,
					profile,
					brief,
					deps: [taskId],
					workspace: "readonly",
				},
				storeCwd,
			);
			return jsonContent({ ok: true, runId, advisorTask: spec });
		},
	);

	return server;
}

export async function startMcpStdioServer(storeCwd = process.cwd()): Promise<void> {
	const server = createSkeinMcpServer(storeCwd);
	const transport = new StdioServerTransport();
	await server.connect(transport);
}
