import { mkdirSync, rmSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSessionFromServices,
	createAgentSessionServices,
	type InlineExtension,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { KernelRuntime } from "./kernel.ts";
import { loadRecursion, NODE_ENTRY } from "./state.ts";

export const SUBAGENT_EXTENSION_NAME = "pi-rlm-runtime-subagent";

export type AgentRelationship = "parent" | "sibling" | "subagent";
export type AgentStatus = "running" | "idle" | "dormant";

export interface Agent {
	id: string;
	name: string;
	depth: number;
}

export interface RelatedAgent {
	relationship: AgentRelationship;
	name: string;
	id: string;
	depth: number;
	status: AgentStatus;
}

export interface AgentList {
	current: Agent;
	entries: RelatedAgent[];
}

export interface ActiveSubagent {
	id: string;
	name: string;
	status: "running" | "idle";
	subagents: readonly ActiveSubagent[];
}

export interface ParentLink {
	name: string;
	send(message: string, from: Agent, to: "parent" | { sibling: string }): Promise<void>;
	list(forSubagent: Agent): RelatedAgent[];
	updateSubagents(from: Agent, subagents: readonly ActiveSubagent[]): void;
}

export interface SubagentSetup {
	runtime: KernelRuntime;
	depth: number;
	maxDepth: number;
	parent: ParentLink;
}

export type StopPiRlmRuntime = () => Promise<void>;

interface StartSubagentOptions extends SubagentSetup {
	cwd: string;
	agentDir: string;
	subagentDir: string;
	projectTrusted: boolean;
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	name?: string;
	task?: string;
	sessionFile?: string;
	signal?: AbortSignal;
	makeExtension(setup: SubagentSetup, registerStop: (stop: StopPiRlmRuntime) => void): InlineExtension;
}

export interface StartedSubagent {
	session: AgentSession;
	sessionId: string;
	sessionFile?: string;
	name: string;
	model: string;
	prompt(text: string, signal?: AbortSignal): { accepted: Promise<void>; finished: Promise<void> };
	close(): Promise<void>;
}

export async function startSubagent(options: StartSubagentOptions): Promise<StartedSubagent> {
	if (options.signal?.aborted) throw aborted();
	mkdirSync(options.subagentDir, { recursive: true });

	const isNew = options.sessionFile === undefined;
	const sessions = options.sessionFile
		? SessionManager.open(options.sessionFile)
		: SessionManager.create(options.cwd, options.subagentDir);
	const sessionId = sessions.getSessionId();
	const name = options.name ?? defaultName(options.task ?? "subagent", sessionId);
	const recursion = isNew
		? { depth: options.depth, maxDepth: options.maxDepth }
		: loadRecursion(sessions.getBranch(), sessionId, { depth: options.depth, maxDepth: options.maxDepth });

	if (isNew) {
		sessions.appendSessionInfo(name);
		sessions.appendCustomEntry(NODE_ENTRY, {
			version: 1,
			sessionId,
			depth: recursion.depth,
			maxDepth: recursion.maxDepth,
		});
	}

	let stop: StopPiRlmRuntime | undefined;
	const extension = options.makeExtension(
		{
			runtime: options.runtime,
			depth: recursion.depth,
			maxDepth: recursion.maxDepth,
			parent: options.parent,
		},
		(fn) => {
			stop = fn;
		},
	);

	let session: AgentSession | undefined;
	let bound = false;
	try {
		const services = await createAgentSessionServices({
			cwd: options.cwd,
			agentDir: options.agentDir,
			settingsManager: SettingsManager.create(options.cwd, options.agentDir, {
				projectTrusted: options.projectTrusted,
			}),
			...(options.signal ? { modelRuntimeSignal: options.signal } : {}),
			resourceLoaderOptions: { extensionFactories: [extension] },
		});
		if (options.signal?.aborted) throw aborted();

		const errors = services.diagnostics.filter((d) => d.type === "error");
		if (errors.length) throw new Error(errors.map((e) => e.message).join("; "));
		const model = services.modelRuntime.getModel(options.model.provider, options.model.id);
		if (!model) throw new Error(`Model unavailable: ${options.model.provider}/${options.model.id}`);

		session = (
			await createAgentSessionFromServices({
				services,
				sessionManager: sessions,
				model,
				...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
				tools: ["ipython"],
				sessionStartEvent: { type: "session_start", reason: "startup" },
			})
		).session;
		await session.bindExtensions({ mode: "print" });
		bound = true;
		if (options.signal?.aborted) throw aborted();

		const live = session;
		let closed = false;
		return {
			session: live,
			sessionId,
			...(live.sessionFile ? { sessionFile: live.sessionFile } : {}),
			name,
			model: `${model.provider}/${model.id}`,
			prompt(text, signal) {
				return runPrompt(live, `[task from parent]\n\n${text}`, signal);
			},
			async close() {
				if (closed) return;
				closed = true;
				await shutdown(live, stop, true);
			},
		};
	} catch (error) {
		if (session) await shutdown(session, stop, bound).catch(() => undefined);
		else await stop?.().catch(() => undefined);
		if (isNew) {
			const file = sessions.getSessionFile();
			if (file) rmSync(file, { force: true });
		}
		throw error;
	}
}

async function shutdown(session: AgentSession, stop: StopPiRlmRuntime | undefined, bound: boolean): Promise<void> {
	try {
		await session.abort().catch(() => undefined);
		if (bound) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		else await stop?.();
	} finally {
		session.dispose();
	}
}

function runPrompt(
	session: AgentSession,
	prompt: string,
	signal?: AbortSignal,
): { accepted: Promise<void>; finished: Promise<void> } {
	if (signal?.aborted) {
		const stopped = Promise.reject<void>(aborted());
		return { accepted: stopped, finished: stopped };
	}

	let settled = false;
	let accept!: () => void;
	let reject!: (error: unknown) => void;
	let unsubscribe = (): void => undefined;
	const accepted = new Promise<void>((resolve, rejectPromise) => {
		accept = resolve;
		reject = rejectPromise;
	});
	const settle = (finish: () => void): void => {
		if (settled) return;
		settled = true;
		signal?.removeEventListener("abort", onAbort);
		unsubscribe();
		finish();
	};
	const onAbort = (): void => settle(() => reject(aborted()));

	unsubscribe = session.subscribe((event) => {
		if (event.type === "agent_start") settle(accept);
	});
	signal?.addEventListener("abort", onAbort, { once: true });

	const finished = session
		.prompt(prompt, {
			expandPromptTemplates: false,
			source: "extension",
		})
		.then(() => settle(() => reject(new Error("Sub-agent stopped before starting"))))
		.catch((error: unknown) => {
			settle(() => reject(error));
			throw error;
		});

	return { accepted, finished };
}

function defaultName(prompt: string, sessionId: string): string {
	const slug = prompt
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/g, "");
	return `${slug || "subagent"}-${sessionId.replace(/[^A-Za-z0-9]/g, "").slice(-8)}`;
}

function aborted(): Error {
	const e = new Error("Sub-agent creation aborted");
	e.name = "AbortError";
	return e;
}
