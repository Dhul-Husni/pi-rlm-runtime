import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadRecursion, loadSubagents, subagentCreated } from "../src/state.ts";

function entry(id: string, customType: string, data: unknown): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: id === "1" ? null : String(Number(id) - 1),
		timestamp: `2026-08-07T00:00:0${id}.000Z`,
		customType,
		data,
	};
}

test("persists subagent metadata without the live session", () => {
	const subagent = {
		sessionId: "subagent",
		name: "reviewer",
		sessionFile: "/tmp/subagent.jsonl",
		model: "test/model",
		agent: { live: true },
	};

	assert.deepEqual(subagentCreated("root", subagent), {
		version: 1,
		ownerSessionId: "root",
		action: "create",
		subagent: {
			sessionId: "subagent",
			name: "reviewer",
			sessionFile: "/tmp/subagent.jsonl",
			model: "test/model",
		},
	});
});

test("loads the subagents owned by the selected Pi session", () => {
	const branch = [
		entry("1", "pi-rlm-runtime.subagent", {
			version: 1,
			ownerSessionId: "root",
			action: "create",
			subagent: { sessionId: "old", name: "old-subagent", sessionFile: "/tmp/old.jsonl", model: "test/model" },
		}),
		entry("2", "pi-rlm-runtime.subagent", {
			version: 1,
			ownerSessionId: "other-root",
			action: "create",
			subagent: { sessionId: "foreign", name: "foreign-subagent", model: "test/model" },
		}),
		entry("3", "pi-rlm-runtime.subagent", {
			version: 1,
			ownerSessionId: "root",
			action: "delete",
			subagentSessionId: "old",
		}),
		entry("4", "pi-rlm-runtime.subagent", {
			version: 1,
			ownerSessionId: "root",
			action: "create",
			subagent: { sessionId: "current", name: "current-subagent", model: "test/model" },
		}),
	];

	assert.deepEqual(
		[...loadSubagents(branch, "root")],
		[["current", { sessionId: "current", name: "current-subagent", model: "test/model" }]],
	);
});

test("restores recursion only for the matching Pi session", () => {
	const branch = [
		entry("1", "pi-rlm-runtime.node", { version: 1, sessionId: "subagent", depth: 1, maxDepth: 4 }),
		entry("2", "pi-rlm-runtime.node", { version: 1, sessionId: "subagent", depth: 2, maxDepth: 6 }),
	];

	assert.deepEqual(loadRecursion(branch, "subagent", { depth: 1, maxDepth: 4 }), { depth: 2, maxDepth: 6 });
	assert.deepEqual(loadRecursion(branch, "root", { depth: 0, maxDepth: 4 }), { depth: 0, maxDepth: 4 });
});

test("missing subagent metadata keeps the expected depth", () => {
	assert.deepEqual(loadRecursion([], "subagent", { depth: 3, maxDepth: 6 }), { depth: 3, maxDepth: 6 });
});
