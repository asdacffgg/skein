import { describe, expect, it } from "vitest";
import { buildOpencodeConfigContent, stripJsonComments } from "../src/opencode.ts";

describe("stripJsonComments", () => {
	it("strips line and block comments without breaking URLs inside strings", () => {
		const input = `{
			// top comment
			"url": "https://example.com/api", /* inline */
			"name": "ok"
		}`;
		const parsed = JSON.parse(stripJsonComments(input)) as { url: string; name: string };
		expect(parsed.url).toBe("https://example.com/api");
		expect(parsed.name).toBe("ok");
	});
});

describe("buildOpencodeConfigContent", () => {
	it("disables all configured MCP servers when policy is none", () => {
		const raw = buildOpencodeConfigContent("none", ["rea", "github"]);
		expect(raw).toBeDefined();
		expect(JSON.parse(raw ?? "{}")).toEqual({
			mcp: {
				servers: {
					rea: { disabled: true },
					github: { disabled: true },
				},
			},
		});
	});

	it("returns undefined when policy is inherit", () => {
		expect(buildOpencodeConfigContent("inherit", ["rea", "github"])).toBeUndefined();
	});

	it("disables only non-allowlisted servers when policy is an array", () => {
		const raw = buildOpencodeConfigContent(["context7"], ["context7", "rea", "github"]);
		expect(JSON.parse(raw ?? "{}")).toEqual({
			mcp: {
				servers: {
					rea: { disabled: true },
					github: { disabled: true },
				},
			},
		});
	});
});
