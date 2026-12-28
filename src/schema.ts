import { z } from "zod";

export const AdapterKindSchema = z.enum(["opencode", "claude", "codex"]);
export type AdapterKind = z.infer<typeof AdapterKindSchema>;

export const ProfileRoleSchema = z.enum(["worker", "advisor"]);
export type ProfileRole = z.infer<typeof ProfileRoleSchema>;

export const McpPolicySchema = z.union([
	z.literal("none"),
	z.literal("inherit"),
	z.array(z.string()),
]);
export type McpPolicy = z.infer<typeof McpPolicySchema>;

export const PermissionPolicySchema = z.enum(["write", "readonly"]);
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

export const ProfileInputSchema = z.object({
	adapter: AdapterKindSchema.default("opencode"),
	role: ProfileRoleSchema.default("worker"),
	model: z.string().min(1),
	effort: z.string().min(1).optional(),
	mcp: McpPolicySchema.default("none"),
	permissions: PermissionPolicySchema.default("write"),
});

export type ProfileInput = z.infer<typeof ProfileInputSchema>;

export type Profile = ProfileInput & {
	name: string;
	source?: "global" | "repo";
};

export const ProfilesFileSchema = z.object({
	profiles: z.record(z.string(), ProfileInputSchema).default({}),
});

export type ProfilesFile = z.infer<typeof ProfilesFileSchema>;

export const ReportVerdictSchema = z.enum(["PASS", "ISSUES", "BLOCKED"]);
export type ReportVerdict = z.infer<typeof ReportVerdictSchema>;

export const UsageSchema = z.object({
	inputTokens: z.number().optional(),
	outputTokens: z.number().optional(),
	thoughtTokens: z.number().optional(),
	cachedReadTokens: z.number().optional(),
	totalTokens: z.number().optional(),
	costUsd: z.number().optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

export const ExecResultSchema = z.object({
	status: z.enum(["ok", "cancelled", "failed"]),
	verdict: ReportVerdictSchema.optional(),
	stopReason: z.string().optional(),
	sessionId: z.string().optional(),
	profile: z.string(),
	adapter: AdapterKindSchema,
	model: z.string(),
	effort: z.string().optional(),
	cwd: z.string(),
	worktree: z.string().optional(),
	branch: z.string().optional(),
	durationMs: z.number(),
	text: z.string(),
	usage: UsageSchema,
	eventsPath: z.string().optional(),
	error: z.string().optional(),
});
export type ExecResult = z.infer<typeof ExecResultSchema>;

export const RunShapeSchema = z.enum(["partition", "race"]);
export type RunShape = z.infer<typeof RunShapeSchema>;

export const RunSelectSchema = z.enum(["first-pass", "rank-all", "best-of"]);
export type RunSelect = z.infer<typeof RunSelectSchema>;

export const WorkspaceModeSchema = z.enum(["worktree", "shared", "readonly"]);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

export const TaskStateSchema = z.enum([
	"pending",
	"ready",
	"running",
	"pass",
	"issues",
	"blocked",
	"failed",
	"cancelled",
]);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const RunSpecSchema = z.object({
	id: z.string().min(1),
	objective: z.string().min(1),
	shape: RunShapeSchema.default("partition"),
	select: RunSelectSchema.optional(),
	done: z.string().default("All tasks finish with PASS"),
	maxWorkers: z.number().int().min(1).max(32).default(4),
	cwd: z.string().min(1),
	createdAt: z.string(),
});
export type RunSpec = z.infer<typeof RunSpecSchema>;

export const TaskSpecSchema = z.object({
	id: z.string().min(1),
	runId: z.string().min(1),
	brief: z.string().min(1),
	profile: z.string().min(1),
	deps: z.array(z.string()).default([]),
	workspace: WorkspaceModeSchema.default("shared"),
	timeoutMs: z.number().int().positive().optional(),
	createdAt: z.string(),
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export const AttemptMetaSchema = z.object({
	n: z.number().int().min(1),
	pid: z.number().int().positive().optional(),
	startedAt: z.string(),
	worktree: z.string().optional(),
	branch: z.string().optional(),
});
export type AttemptMeta = z.infer<typeof AttemptMetaSchema>;

export const SupervisorInfoSchema = z.object({
	pid: z.number().int().positive(),
	startedAt: z.string(),
	heartbeatAt: z.string(),
});
export type SupervisorInfo = z.infer<typeof SupervisorInfoSchema>;
