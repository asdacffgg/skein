import type { ReportVerdict } from "./schema.ts";

const LINE_VERDICT_RE = /^\s*(?:#+\s*)?(?:\*\*)?(PASS|ISSUES|BLOCKED)(?:\*\*)?(?:\s*[:—-]|$)/im;
const INLINE_VERDICT_RE = /(?:\*\*)?(PASS|ISSUES|BLOCKED)(?:\*\*)?\s*:/i;

export function parseVerdict(text: string): ReportVerdict | undefined {
	const head = text.slice(0, 600);
	const match = LINE_VERDICT_RE.exec(head) ?? INLINE_VERDICT_RE.exec(head);
	if (!match) return undefined;
	const token = match[1]?.toUpperCase();
	if (token === "PASS" || token === "ISSUES" || token === "BLOCKED") return token;
	return undefined;
}
