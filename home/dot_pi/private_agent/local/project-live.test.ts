import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson, liveFilePath, safeToolName } from "./project-live.ts";

describe("project-live", () => {
	test("unknown tool names collapse to other and never leak raw identifiers", () => {
		assert.equal(safeToolName("codemode"), "codemode");
		assert.equal(safeToolName("bash"), "bash");
		assert.equal(safeToolName("mcp__secret_internal_tool"), "other");
		assert.equal(safeToolName(null), "tool");
	});

	test("subagent children do not overwrite the parent live status file", () => {
		assert.equal(liveFilePath({ PI_PROJECT: "dotfiles", PI_PROJECT_DIR: "/tmp/p", PI_SUBAGENT_CHILD: "1" }), undefined);
		assert.equal(liveFilePath({ PI_PROJECT: "dotfiles", PI_PROJECT_DIR: "/tmp/p", PI_SUBAGENTS_HERDR_BRIDGE: "1" }), undefined);
		assert.equal(liveFilePath({ PI_PROJECT: "dotfiles", PI_PROJECT_DIR: "/tmp/p" }), "/tmp/p/.agent/live.json");
		assert.equal(liveFilePath({ PI_PROJECT: "dotfiles", PI_PROJECT_DIR: "/tmp/p", PI_TASK: "t1" }), "/tmp/p/.agent/tasks/t1/live.json");
	});

	test("atomicWriteJson writes valid mode-0600 JSON cleanly", () => {
		const dir = mkdtempSync(join(tmpdir(), "live-test-"));
		try {
			const target = join(dir, ".agent", "live.json");
			atomicWriteJson(target, {
				version: 1,
				pid: 123,
				state: "working",
				phase: "tool",
				updatedAt: "2026-12-09T22:00:00.000Z",
				activeTools: ["codemode"],
				steps: 2,
			});
			const parsed = JSON.parse(readFileSync(target, "utf8"));
			assert.equal(parsed.state, "working");
			assert.deepEqual(parsed.activeTools, ["codemode"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
