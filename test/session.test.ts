import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { KernelRuntime } from "../src/kernel.ts";
import { findModelMatches, SessionRuntime } from "../src/session.ts";
import { SUBAGENT_ENTRY } from "../src/state.ts";

test("restores, exposes, deletes, and closes a sub-agent", async () => {
	const branch: SessionEntry[] = [
		{
			type: "custom",
			id: "1",
			parentId: null,
			timestamp: "2026-08-08T00:00:00.000Z",
			customType: SUBAGENT_ENTRY,
			data: {
				version: 1,
				ownerSessionId: "root",
				action: "create",
				subagent: {
					sessionId: "reviewer-id",
					name: "reviewer",
					sessionFile: "/tmp/reviewer/session.jsonl",
					model: "test/model",
				},
			},
		},
	];
	const appended: Array<{ type: string; data: unknown }> = [];
	const pi = {
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: "/work",
		isIdle: () => true,
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "root",
			getSessionName: () => "main",
		},
	} as unknown as ExtensionContext;
	const runtime = new SessionRuntime({
		pi,
		ctx,
		depth: 0,
		maxDepth: 4,
		agentDir: "/agent",
		runtimeDir: "/runtime",
		runtime: {
			cwd: ctx.cwd,
			command: process.execPath,
			commandArgs: [],
			kernelEnv: process.env,
		} satisfies KernelRuntime,
		makeExtension: () => {
			throw new Error("unexpected sub-agent start");
		},
	});
	const signal = new AbortController().signal;

	assert.deepEqual(await runtime.request({ type: "rlm.list_subagents" }, signal), [
		{
			id: "reviewer-id",
			name: "reviewer",
			session_dir: "/tmp/reviewer",
			model: "test/model",
			status: "dormant",
		},
	]);
	assert.deepEqual(await runtime.request({ type: "agent_message.list_agents" }, signal), {
		current: { id: "root", name: "main", depth: 0 },
		entries: [
			{
				relationship: "subagent",
				name: "reviewer",
				id: "reviewer-id",
				depth: 1,
				status: "dormant",
			},
		],
	});
	await runtime.request({ type: "rlm.delete_subagent", target: "reviewer" }, signal);
	assert.deepEqual(appended, [
		{
			type: SUBAGENT_ENTRY,
			data: { version: 1, ownerSessionId: "root", action: "delete", subagentSessionId: "reviewer-id" },
		},
	]);
	assert.deepEqual(await runtime.request({ type: "rlm.list_subagents" }, signal), []);

	await runtime.dispose();
	await assert.rejects(runtime.request({ type: "rlm.list_subagents" }, signal), /session is closed/);
});

test("filters models without changing Pi's order", () => {
	const models = [
		{ provider: "test", id: "super-fast", name: "Super Fast" },
		{ provider: "test", id: "fast", name: "Fast" },
		{ provider: "test", id: "slow", name: "Slow" },
		{ provider: "test", id: "faster", name: "Faster" },
	] as Model<Api>[];

	assert.deepEqual(
		findModelMatches("FAST", models, 2).map(({ selector }) => selector),
		["test/super-fast", "test/fast"],
	);
});
