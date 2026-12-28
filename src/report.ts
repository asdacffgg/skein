import type { ReportVerdict } from "./schema.ts";

const VERDICT_RE = /^\s*(?:#+\s*)?(?:\*\*)?(PASS|ISSUES|BLOCKED)(?:\*\*)?(?:\s*[:—-]|$)/im;

export function parseVerdict(text: string): ReportVerdict | undefined {
	const head = text.slice(0, 600);
	const match = VERDICT_RE.exec(head);
	if (!match) return undefined;
	const token = match[1]?.toUpperCase();
	if (token === "PASS" || token === "ISSUES" || token === "BLOCKED") return token;
	return undefined;
}
