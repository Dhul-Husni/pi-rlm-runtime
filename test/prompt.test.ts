import assert from "node:assert/strict";
import test from "node:test";
import { buildPiRlmRuntimePrompt } from "../src/prompt.ts";

test("builds the truthful dynamic pi-rlm-runtime system prompt", () => {
	const prompt = buildPiRlmRuntimePrompt({
		cwd: "/work/project",
		messagesPath: "/sessions/root.jsonl",
		depth: 1,
		maxDepth: 2,
		parentName: "root",
		customPrompt: "Follow the user's release rules.",
		promptGuidelines: ["Prefer the repository's existing commands"],
		contextFiles: [{ path: "/work/project/AGENTS.md", content: "Run the smallest relevant check." }],
		skills: [
			{
				name: "review & repair",
				description: "Review <code> before editing.",
				filePath: "/skills/review/SKILL.md",
				baseDir: "/skills/review",
				sourceInfo: { path: "/skills/review/SKILL.md", source: "test", scope: "project", origin: "top-level" },
				disableModelInvocation: false,
			},
		],
		appendSystemPrompt: "Never publish without permission.",
	});

	assert.match(prompt, /ipython.*only direct tool/i);
	assert.match(prompt, /preloaded Python globals/);
	assert.match(prompt, /returns once its task is admitted and running/);
	assert.match(prompt, /rlm\.find_models/);
	assert.match(prompt, /You are a sub-agent spawned by root/);
	assert.match(prompt, /Follow the user's release rules/);
	assert.match(prompt, /<project_instructions path="\/work\/project\/AGENTS\.md">/);
	assert.match(prompt, /<name>review &#38; repair<\/name>/);
	assert.match(prompt, /Read a matching skill's file with Python/);
	assert.doesNotMatch(prompt, /read tool/i);
	assert.ok(prompt.endsWith("Never publish without permission."));
	assert.doesNotMatch(prompt, /agent_observe|refine\.run|rlm\.harness/);
});
