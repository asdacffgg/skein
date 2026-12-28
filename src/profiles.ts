import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { type Profile, type ProfileInput, ProfilesFileSchema } from "./schema.ts";

export function globalProfilesPath(): string {
	return join(homedir(), ".config", "skein", "profiles.toml");
}

export function repoProfilesPath(cwd = process.cwd()): string {
	return join(resolve(cwd), ".skein", "profiles.toml");
}

export function readProfilesFile(filePath: string): Record<string, ProfileInput> {
	if (!existsSync(filePath)) return {};
	const raw = readFileSync(filePath, "utf8");
	if (raw.trim().length === 0) return {};
	const parsed = parseToml(raw);
	const validated = ProfilesFileSchema.parse(parsed);
	return validated.profiles;
}

export function writeProfilesFile(filePath: string, profiles: Record<string, ProfileInput>): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const clean: Record<string, Record<string, unknown>> = {};
	for (const [name, p] of Object.entries(profiles).sort(([a], [b]) => a.localeCompare(b))) {
		const entry: Record<string, unknown> = {
			adapter: p.adapter,
			role: p.role,
			model: p.model,
			mcp: p.mcp,
			permissions: p.permissions,
		};
		if (p.effort !== undefined) entry.effort = p.effort;
		clean[name] = entry;
	}
	const content = stringifyToml({ profiles: clean });
	const tmp = `${filePath}.${process.pid}.tmp`;
	writeFileSync(tmp, `${content}\n`, "utf8");
	renameSync(tmp, filePath);
}

export function loadMergedProfiles(cwd = process.cwd()): Profile[] {
	const globalPath = globalProfilesPath();
	const repoPath = repoProfilesPath(cwd);
	const merged = new Map<string, Profile>();

	for (const [name, input] of Object.entries(readProfilesFile(globalPath))) {
		merged.set(name, { ...input, name, source: "global" });
	}
	for (const [name, input] of Object.entries(readProfilesFile(repoPath))) {
		merged.set(name, { ...input, name, source: "repo" });
	}
	return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveProfile(name: string, cwd = process.cwd()): Profile {
	const profile = loadMergedProfiles(cwd).find((p) => p.name === name);
	if (!profile) {
		throw new Error(
			`Profile "${name}" not found. Run "skein profile add ${name}" or "skein profile ls".`,
		);
	}
	return profile;
}

export function saveProfile(
	name: string,
	input: ProfileInput,
	scope: "global" | "repo",
	cwd = process.cwd(),
): string {
	const filePath = scope === "repo" ? repoProfilesPath(cwd) : globalProfilesPath();
	const existing = readProfilesFile(filePath);
	existing[name] = input;
	writeProfilesFile(filePath, existing);
	return filePath;
}

export function removeProfile(
	name: string,
	scope: "global" | "repo",
	cwd = process.cwd(),
): boolean {
	const filePath = scope === "repo" ? repoProfilesPath(cwd) : globalProfilesPath();
	const existing = readProfilesFile(filePath);
	if (!(name in existing)) return false;
	delete existing[name];
	writeProfilesFile(filePath, existing);
	return true;
}
