import { z } from "zod";

export const AdapterKindSchema = z.enum(["opencode"]);
export type AdapterKind = z.infer<typeof AdapterKindSchema>;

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
