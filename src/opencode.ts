import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { McpPolicy } from "./schema.ts";

/**
 * Resolve the native OpenCode binary directly so Windows never spawns
 * `opencode.cmd` / `opencode.ps1` shims (which break quoting and hang pipelines).
 */
export function resolveOpencodeBinary(env: NodeJS.ProcessEnv = process.env): string {
	if (env.SKEIN_OPENCODE_BIN && existsSync(env.SKEIN_OPENCODE_BIN)) {
		return env.SKEIN_OPENCODE_BIN;
	}

	const locator = process.platform === "win32" ? "where.exe" : "which";
	const res = spawnSync(locator, ["opencode"], { encoding: "utf8", env });
	if (res.status === 0 && res.stdout) {
		const candidates = res.stdout
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);

		for (const candidate of candidates) {
			if (process.platform === "win32") {
				if (candidate.toLowerCase().endsWith(".exe") && existsSync(candidate)) {
					return candidate;
				}
				const exeFromShim = join(
					dirname(candidate),
					"node_modules",
					"@opencode",
					"cli",
					"bin",
					"opencode.exe",
				);
				if (existsSync(exeFromShim)) return exeFromShim;
			} else if (existsSync(candidate)) {
				return candidate;
			}
		}
	}

	if (process.platform === "win32") {
		const fallbacks = [
			join(env.APPDATA ?? "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
			join(
				"D:",
				"ProgramFiles",
				"nodejs",
				"node_modules",
				"@opencode",
				"cli",
				"bin",
				"opencode.exe",
			),
		];
		for (const fallback of fallbacks) {
			if (fallback && existsSync(fallback)) return fallback;
		}
	}

	throw new Error(
		"Could not locate opencode binary. Ensure opencode is installed or set SKEIN_OPENCODE_BIN.",
	);
}

export function stripJsonComments(input: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		const next = input[i + 1];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < input.length && input[i] !== "\n") i++;
			out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
			i++;
			continue;
		}
		out += ch;
	}
	return out;
}

export function readConfiguredMcpServerNames(
	configDir = join(homedir(), ".config", "opencode"),
): string[] {
	const names = new Set<string>();
	for (const file of ["opencode.json", "opencode.jsonc"]) {
		const fullPath = join(configDir, file);
		if (!existsSync(fullPath)) continue;
		try {
			const stripped = stripJsonComments(readFileSync(fullPath, "utf8"));
			const parsed = JSON.parse(stripped) as { mcp?: { servers?: Record<string, unknown> } };
			const servers = parsed.mcp?.servers;
			if (servers && typeof servers === "object") {
				for (const name of Object.keys(servers)) {
					names.add(name);
				}
			}
		} catch {
			// Skip unreadable or malformed user config files rather than crashing discovery.
		}
	}
	return [...names].sort();
}

export function buildOpencodeConfigContent(
	policy: McpPolicy,
	configuredServers = readConfiguredMcpServerNames(),
): string | undefined {
	if (policy === "inherit") return undefined;
	const allow = policy === "none" ? new Set<string>() : new Set(policy);
	const disabledServers: Record<string, { disabled: true }> = {};
	for (const name of configuredServers) {
		if (!allow.has(name)) {
			disabledServers[name] = { disabled: true };
		}
	}
	if (Object.keys(disabledServers).length === 0) return undefined;
	return JSON.stringify({ mcp: { servers: disabledServers } });
}

export function listOpencodeModels(exe = resolveOpencodeBinary()): string[] {
	const res = spawnSync(exe, ["models"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 15_000,
	});
	if (res.status !== 0) {
		const stderr = res.stderr?.trim();
		throw new Error(`"opencode models" failed (exit ${res.status}): ${stderr || "unknown error"}`);
	}
	return res.stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && l.includes("/"));
}
