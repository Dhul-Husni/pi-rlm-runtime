import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { KernelResult, KernelUpdate } from "./kernel.ts";
import { buildPiRlmRuntimePrompt } from "./prompt.ts";
import { SessionRuntime } from "./session.ts";
import { loadRecursion, MAX_DEPTH } from "./state.ts";
import { type StopPiRlmRuntime, SUBAGENT_EXTENSION_NAME, type SubagentSetup } from "./subagent.ts";
import { showSubagents } from "./ui.ts";

const IPYTHON_TOOL = "ipython";
const RUNTIME_FLAG = "rlm-runtime";
const MAX_DEPTH_FLAG = "rlm-runtime-max-depth";
const DEFAULT_MAX_DEPTH = 4;
const UPDATE_INTERVAL_MS = 100;
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeDir = join(packageRoot, "python");

const ipythonParameters = Type.Object(
	{
		code: Type.String({
			minLength: 1,
			maxLength: 262_144,
			description:
				"Python scratchpad code or `%%bash` shell cells to execute in the agent kernel. Use the target project's own environment for project imports, tests, scripts, CLIs, and dependency checks instead of direct kernel imports.",
		}),
	},
	{ additionalProperties: false },
);

interface IpythonDetails {
	status: "running" | "ok";
	durationMs?: number;
	executionCount?: number | null;
}

function createPiRlmRuntimeExtension(
	subagent?: SubagentSetup,
	registerStop?: (stop: StopPiRlmRuntime) => void,
): InlineExtension {
	return {
		name: subagent ? SUBAGENT_EXTENSION_NAME : "pi-rlm-runtime",
		hidden: subagent !== undefined,
		factory: (pi) => bindExtension(pi, subagent, registerStop),
	};
}

function bindExtension(
	pi: ExtensionAPI,
	subagent?: SubagentSetup,
	registerStop?: (stop: StopPiRlmRuntime) => void,
): void {
	if (!subagent) {
		pi.registerFlag(RUNTIME_FLAG, {
			description: "Run this Pi session with pi-rlm-runtime",
			type: "boolean",
			default: false,
		});
		pi.registerFlag(MAX_DEPTH_FLAG, {
			description: "Maximum rlm() sub-agent depth (0-16)",
			type: "string",
			default: String(DEFAULT_MAX_DEPTH),
		});
	}

	let runtime: SessionRuntime | undefined;
	let uiContext: ExtensionContext | undefined;
	let toolRegistered = false;
	let subagentsExpanded = false;
	const enabled = (): boolean => subagent !== undefined || pi.getFlag(RUNTIME_FLAG) === true;

	const stopRuntime = async (): Promise<void> => {
		const current = runtime;
		runtime = undefined;
		await current?.dispose();
	};
	registerStop?.(stopRuntime);

	const runtimeFor = (ctx: ExtensionContext): SessionRuntime => {
		uiContext = ctx;
		if (runtime) {
			runtime.updateContext(ctx);
			return runtime;
		}
		const recursion =
			subagent ??
			loadRecursion(ctx.sessionManager.getBranch(), ctx.sessionManager.getSessionId(), {
				depth: 0,
				maxDepth: configuredMaxDepth(pi),
			});
		runtime = new SessionRuntime({
			pi,
			ctx,
			depth: recursion.depth,
			maxDepth: recursion.maxDepth,
			...(subagent ? { parent: subagent.parent } : {}),
			agentDir: getAgentDir(),
			runtimeDir,
			...(subagent ? { runtime: subagent.runtime } : {}),
			subagentsChanged: () => {
				if (runtime && uiContext) showSubagents(uiContext, runtime, subagentsExpanded);
			},
			makeExtension: createPiRlmRuntimeExtension,
		});
		showSubagents(ctx, runtime, subagentsExpanded);
		return runtime;
	};

	if (!subagent) {
		const toggleSubagents = (ctx: ExtensionContext): void => {
			if (!runtime?.listActiveSubagents().length) {
				ctx.ui.notify("No active sub-agents", "info");
				return;
			}
			subagentsExpanded = !subagentsExpanded;
			showSubagents(ctx, runtime, subagentsExpanded);
		};
		pi.registerCommand("subagents", {
			description: "Toggle the active sub-agent tree",
			handler: async (_args, ctx) => toggleSubagents(ctx),
		});
		pi.registerShortcut("ctrl+alt+a", {
			description: "Toggle the active sub-agent tree",
			handler: toggleSubagents,
		});
	}

	const registerIpythonTool = (): void => {
		if (toolRegistered) return;
		if (!subagent && pi.getAllTools().some((tool) => tool.name === IPYTHON_TOOL)) {
			throw new Error("Another extension already registered an ipython tool");
		}
		pi.registerTool({
			name: IPYTHON_TOOL,
			label: "ipython",
			description:
				"Execute Python scratchpad code and `%%bash` shell cells in a persistent IPython kernel. Variables, imports, and loaded data persist across calls. Project imports, tests, scripts, CLIs, and dependency checks should run through the target project's own environment.",
			promptSnippet: "ipython - persistent agent notebook for Python scratchpad code and %%bash orchestration",
			parameters: ipythonParameters,
			executionMode: "sequential",
			async execute(_toolCallId, { code }, signal, onUpdate, ctx) {
				const live = runtimeFor(ctx);
				let timer: ReturnType<typeof setTimeout> | undefined;
				let update: ((chunk: KernelUpdate) => void) | undefined;

				if (onUpdate) {
					let stdout = "";
					let stderr = "";
					let lastUpdate = 0;
					const flush = (): void => {
						timer = undefined;
						lastUpdate = Date.now();
						onUpdate({
							content: textContent(formatStreams(stdout, stderr)),
							details: { status: "running" } satisfies IpythonDetails,
						});
					};
					update = (chunk) => {
						if (chunk.stream === "stdout") stdout += chunk.text;
						else stderr += chunk.text;
						if (timer) return;
						const wait = UPDATE_INTERVAL_MS - (Date.now() - lastUpdate);
						if (wait <= 0) flush();
						else timer = setTimeout(flush, wait);
					};
				}

				try {
					const result = await live.execute(code, signal, update);
					if (result.status === "error") throw kernelError(result);
					return {
						content: resultContent(result),
						details: {
							status: "ok",
							durationMs: result.durationMs,
							executionCount: result.executionCount,
						} satisfies IpythonDetails,
					};
				} finally {
					if (timer) clearTimeout(timer);
				}
			},
		});
		toolRegistered = true;
	};

	const useIpython = (): void => {
		if (!enabled()) return;
		const tools = pi.getActiveTools();
		if (tools.length !== 1 || tools[0] !== IPYTHON_TOOL) pi.setActiveTools([IPYTHON_TOOL]);
	};

	if (subagent) registerIpythonTool();

	pi.on("session_start", (_event, ctx) => {
		if (!enabled()) return;
		registerIpythonTool();
		useIpython();
		runtimeFor(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!enabled()) return;
		registerIpythonTool();
		useIpython();
		const live = runtimeFor(ctx);
		return {
			systemPrompt: buildPiRlmRuntimePrompt({
				...event.systemPromptOptions,
				cwd: ctx.cwd,
				messagesPath: ctx.sessionManager.getSessionFile() ?? "not persisted",
				depth: live.depth,
				maxDepth: live.maxDepth,
				...(subagent ? { parentName: subagent.parent.name } : {}),
			}),
		};
	});

	pi.on("turn_start", useIpython);
	pi.on("session_tree", async (_event, ctx) => {
		uiContext = ctx;
		if (runtime) await runtime.refresh(ctx);
		else showSubagents(ctx, undefined, subagentsExpanded);
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		await stopRuntime();
		showSubagents(ctx, undefined, subagentsExpanded);
	});
}

function configuredMaxDepth(pi: ExtensionAPI): number {
	const value = Number(pi.getFlag(MAX_DEPTH_FLAG) ?? DEFAULT_MAX_DEPTH);
	if (!Number.isInteger(value) || value < 0 || value > MAX_DEPTH) {
		throw new Error(`--${MAX_DEPTH_FLAG} must be an integer from 0 to ${MAX_DEPTH}`);
	}
	return value;
}

function resultContent(result: KernelResult): Array<TextContent | ImageContent> {
	const text = formatResult(result) || (result.attachments.length ? "" : "(no output)");
	return [
		...(text ? [{ type: "text" as const, text }] : []),
		...result.attachments.map((attachment) => ({
			type: "image" as const,
			data: attachment.data,
			mimeType: attachment.mimeType,
		})),
	];
}

function kernelError(result: KernelResult): Error {
	const output = formatResult(result);
	const failure =
		result.error?.traceback.join("\n") ||
		[result.error?.ename, result.error?.evalue].filter(Boolean).join(": ") ||
		"IPython execution failed";
	return new Error(output ? `${output}\n\n${failure}` : failure);
}

function formatResult(result: KernelResult): string {
	return [result.stdout, result.stderr && `[stderr]\n${result.stderr}`, result.display, result.result]
		.filter(Boolean)
		.join("\n");
}

function formatStreams(stdout: string, stderr: string): string {
	return [stdout, stderr && `[stderr]\n${stderr}`].filter(Boolean).join("\n");
}

function textContent(text: string): TextContent[] {
	return text ? [{ type: "text", text }] : [];
}

export default function piRlmRuntime(pi: ExtensionAPI): void {
	bindExtension(pi);
}
