import assert from "node:assert/strict";
import test from "node:test";
import type { ActiveSubagent } from "../src/subagent.ts";
import { subagentTreeView } from "../src/ui.ts";

test("formats and caps the active sub-agent tree", () => {
	const tree: ActiveSubagent[] = [
		{
			id: "reviewer",
			name: "reviewer",
			status: "running",
			subagents: [
				{ id: "tests", name: "tests", status: "idle", subagents: [] },
				{ id: "docs", name: "docs", status: "running", subagents: [] },
			],
		},
		{ id: "builder", name: "builder", status: "idle", subagents: [] },
	];

	const view = subagentTreeView(tree, 3);

	assert.equal(view.total, 4);
	assert.equal(view.running, 2);
	assert.deepEqual(
		view.rows.map(({ prefix, subagent }) => `${prefix}${subagent.name}`),
		["├─ reviewer", "│  ├─ tests", "│  └─ docs"],
	);
});
