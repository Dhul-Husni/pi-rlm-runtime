import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import {
	createKernelRuntime,
	type KernelHost,
	type KernelResult,
	type KernelRuntime,
	type KernelUpdate,
	SessionKernel,
} from "./kernel.ts";
import { loadSubagents, type SavedSubagent, SUBAGENT_ENTRY, subagentCreated, subagentDeleted } from "./state.ts";
import {
	type ActiveSubagent,
	type Agent,
	type AgentList,
	type AgentRelationship,
	type AgentStatus,
	type ParentLink,
	type RelatedAgent,
	type StartedSubagent,
	type StopPiRlmRuntime,
	type SubagentSetup,
	startSubagent,
} from "./subagent.ts";

const AGENT_MESSAGE_TYPE = "pi-rlm-runtime.message";
const OUT_OF_REACH = "can only message parent, siblings, and direct subagents";
const MAX_NAME = 64;
const MAX_MESSAGE = 16_384;
const MAX_PROMPT = 256 * 1024;
const MAX_MODEL_SELECTOR = 512;
const MAX_PENDING_MESSAGES = 20;
const MAX_MODEL_SEARCH_LIMIT = 20;

interface Options {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	depth: number;
	maxDepth: number;
	parent?: ParentLink;
	agentDir: string;
	runtimeDir: string;
	runtime?: KernelRuntime;
	subagentsChanged?: () => void;
	makeExtension(setup: SubagentSetup, registerStop: (stop: StopPiRlmRuntime) => void): InlineExtension;
}

interface Subagent extends SavedSubagent {
	agent?: StartedSubagent;
	opening?: Promise<StartedSubagent>;
	run?: { finished: Promise<void>; replied: boolean; replyTo?: string };
	subagents?: readonly ActiveSubagent[];
	unsubscribe?: () => void;
}

export interface SubagentInfo {
	id: string;
	name: string;
	session_dir: string | null;
	model: string;
	status: AgentStatus;
}

type Request =
	| { type: "rlm.run"; prompt: unknown; name?: unknown; model?: unknown }
	| { type: "rlm.find_models"; query: unknown; limit: unknown }
	| { type: "rlm.list_subagents" }
	| { type: "rlm.delete_subagent"; target: unknown }
	| { type: "agent_message.send"; message: unknown; receiver_role: unknown; receiver_name?: unknown }
	| { type: "agent_message.list_agents" };

export class SessionRuntime implements KernelHost {
	private readonly options: Options;
	private ctx: ExtensionContext;
	private readonly kernels: KernelRuntime;
	private kernel: SessionKernel | undefined;
	private readonly subagents = new Map<string, Subagent>();
	private readonly starting = new Set<Promise<SubagentInfo>>();
	private readonly reservedNames = new Set<string>();
	private tempDir: string | undefined;
	private closed = false;

	constructor(options: Options) {
		this.options = options;
		this.ctx = options.ctx;
		this.kernels = options.runtime ?? createKernelRuntime({ cwd: options.ctx.cwd, runtimeDir: options.runtimeDir });
		for (const [id, saved] of loadSubagents(options.ctx.sessionManager.getBranch(), this.sessionId)) {
			this.subagents.set(id, { ...saved });
		}
	}

	get sessionId(): string {
		return this.ctx.sessionManager.getSessionId();
	}
	get depth(): number {
		return this.options.depth;
	}
	get maxDepth(): number {
		return this.options.maxDepth;
	}

	updateContext(ctx: ExtensionContext): void {
		this.ctx = ctx;
	}

	listSubagents(): SubagentInfo[] {
		return sortedSubagents(this.subagents.values()).map(subagentInfo);
	}

	listActiveSubagents(): ActiveSubagent[] {
		const active: ActiveSubagent[] = [];
		for (const subagent of sortedSubagents(this.subagents.values())) {
			const currentStatus = status(subagent);
			if (currentStatus === "dormant") continue;
			active.push({
				id: subagent.sessionId,
				name: subagent.name,
				status: currentStatus,
				subagents: subagent.subagents ?? [],
			});
		}
		return active;
	}

	async refresh(ctx: ExtensionContext): Promise<void> {
		this.open();
		this.ctx = ctx;
		const saved = loadSubagents(ctx.sessionManager.getBranch(), this.sessionId);
		const removed: Subagent[] = [];

		for (const [id, subagent] of this.subagents) {
			if (saved.has(id)) continue;
			this.subagents.delete(id);
			subagent.unsubscribe?.();
			removed.push(subagent);
		}
		for (const [id, subagent] of saved) {
			const live = this.subagents.get(id);
			if (!live) {
				this.subagents.set(id, { ...subagent });
				continue;
			}
			live.name = subagent.name;
			live.model = subagent.model;
			if (subagent.sessionFile) live.sessionFile = subagent.sessionFile;
			else delete live.sessionFile;
		}

		this.notifySubagents();
		await Promise.allSettled(
			removed.map(async (subagent) => {
				await subagent.opening?.catch(() => undefined);
				await subagent.agent?.close();
			}),
		);
	}

	execute(code: string, signal?: AbortSignal, onUpdate?: (update: KernelUpdate) => void): Promise<KernelResult> {
		this.open();
		this.kernel ??= new SessionKernel(this.kernels);
		return this.kernel.execute(code, this, signal, onUpdate);
	}

	async request(value: unknown, signal: AbortSignal): Promise<unknown> {
		this.open();
		if (signal.aborted) throw abortErr();
		if (!value || typeof value !== "object") throw new Error("Invalid pi-rlm-runtime request");
		const req = value as Request;
		switch (req.type) {
			case "rlm.run": {
				const starting = this.spawn(
					text(req.prompt, "prompt", MAX_PROMPT),
					req.name == null ? undefined : agentName(req.name, "name"),
					req.model == null ? undefined : text(req.model, "model", MAX_MODEL_SELECTOR),
					signal,
				);
				this.starting.add(starting);
				try {
					return await starting;
				} finally {
					this.starting.delete(starting);
				}
			}
			case "rlm.find_models": {
				if (typeof req.query !== "string") throw new Error("query must be a string");
				const query = req.query.trim();
				const limit = req.limit;
				if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_MODEL_SEARCH_LIMIT) {
					throw new Error(`limit must be an integer from 1 to ${MAX_MODEL_SEARCH_LIMIT}`);
				}
				await this.ctx.modelRegistry.refresh({ signal });
				return findModelMatches(query, sessionModels(this.ctx), limit);
			}
			case "rlm.list_subagents":
				return this.listSubagents();
			case "rlm.delete_subagent":
				return this.drop(text(req.target, "subagent", MAX_NAME));
			case "agent_message.send":
				return this.send(req);
			case "agent_message.list_agents":
				return this.listAgents();
			default:
				throw new Error("Unsupported pi-rlm-runtime request");
		}
	}

	async dispose(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.kernel?.dispose().catch(() => undefined);
		this.kernel = undefined;
		await Promise.allSettled(this.starting);
		await Promise.allSettled(
			[...this.subagents.values()].map(async (subagent) => {
				subagent.unsubscribe?.();
				await subagent.opening?.catch(() => undefined);
				await subagent.agent?.close();
				delete subagent.agent;
			}),
		);
		if (this.tempDir) rmSync(this.tempDir, { recursive: true, force: true });
	}

	// --- spawn / delete ---

	private async spawn(
		prompt: string,
		subagentName: string | undefined,
		modelSelector: string | undefined,
		signal: AbortSignal,
	): Promise<SubagentInfo> {
		if (this.depth >= this.maxDepth) throw new Error(`Sub-agent depth limit reached (${this.depth}/${this.maxDepth})`);
		let model = this.ctx.model;
		if (modelSelector) {
			await this.ctx.modelRegistry.refresh({ signal });
			model = sessionModels(this.ctx).find(({ provider, id }) => `${provider}/${id}` === modelSelector);
			if (!model) throw new Error(`Sub-agent model is unavailable: ${modelSelector}`);
		}
		if (!model) throw new Error("Select a Pi model before creating a sub-agent");
		if (subagentName && (this.findSubagent(subagentName) || this.reservedNames.has(subagentName))) {
			throw new Error(`A direct sub-agent named ${JSON.stringify(subagentName)} already exists`);
		}
		if (subagentName) this.reservedNames.add(subagentName);

		let started: StartedSubagent | undefined;
		try {
			started = await startSubagent({
				cwd: this.ctx.cwd,
				agentDir: this.options.agentDir,
				subagentDir: this.subagentDir(),
				projectTrusted: this.ctx.isProjectTrusted(),
				model,
				...(this.ctx.thinkingLevel ? { thinkingLevel: this.ctx.thinkingLevel } : {}),
				runtime: this.kernels,
				depth: this.depth + 1,
				maxDepth: this.maxDepth,
				parent: this.parentLink(),
				...(subagentName ? { name: subagentName } : {}),
				task: prompt,
				signal,
				makeExtension: this.options.makeExtension,
			});
			if (signal.aborted) throw abortErr();
			if (this.closed) throw new Error("Parent session closed while sub-agent was starting");

			const subagent: Subagent = {
				sessionId: started.sessionId,
				name: started.name,
				...(started.sessionFile ? { sessionFile: started.sessionFile } : {}),
				model: started.model,
				agent: started,
			};
			this.subagents.set(subagent.sessionId, subagent);
			this.attach(subagent, started);

			const run = started.prompt(prompt, signal);
			const subagentRun = { finished: run.finished, replied: false };
			subagent.run = subagentRun;
			void run.finished.catch(() => undefined);
			await run.accepted;
			if (signal.aborted) throw abortErr();
			if (this.closed) throw new Error("Parent session closed while sub-agent was starting");
			this.options.pi.appendEntry(SUBAGENT_ENTRY, subagentCreated(this.sessionId, subagent));
			this.watch(subagent, subagentRun);
			return subagentInfo(subagent);
		} catch (error) {
			if (started) {
				const subagent = this.subagents.get(started.sessionId);
				if (subagent?.agent === started) subagent.unsubscribe?.();
				this.subagents.delete(started.sessionId);
				await started.close().catch(() => undefined);
				if (started.sessionFile) rmSync(started.sessionFile, { force: true });
				this.notifySubagents();
			}
			throw error;
		} finally {
			if (subagentName) this.reservedNames.delete(subagentName);
		}
	}

	private async drop(target: string): Promise<SubagentInfo> {
		const subagent = this.require(target);
		const view = subagentInfo(subagent);
		this.options.pi.appendEntry(SUBAGENT_ENTRY, subagentDeleted(this.sessionId, subagent.sessionId));
		this.subagents.delete(subagent.sessionId);
		subagent.unsubscribe?.();
		this.notifySubagents();
		await subagent.opening?.catch(() => undefined);
		await subagent.agent?.close().catch(() => undefined);
		return view;
	}

	// --- messages ---

	private async send(req: Extract<Request, { type: "agent_message.send" }>): Promise<void> {
		const message = text(req.message, "message", MAX_MESSAGE);
		const role = roleOf(req.receiver_role);

		if (role === "parent") {
			if (req.receiver_name != null) throw new Error("receiver_name must be omitted for parent messages");
			if (!this.options.parent) throw new Error("This session has no parent");
			return this.options.parent.send(message, this.me(), "parent");
		}
		if (role === "sibling") {
			if (!this.options.parent) throw new Error(OUT_OF_REACH);
			return this.options.parent.send(message, this.me(), { sibling: agentName(req.receiver_name) });
		}
		return this.toSubagent(this.require(agentName(req.receiver_name)), message, this.me(), "parent");
	}

	private listAgents(): AgentList {
		const me = this.me();
		const entries: RelatedAgent[] = [];
		if (this.options.parent) entries.push(...this.options.parent.list(me));
		for (const subagent of sortedSubagents(this.subagents.values())) {
			entries.push({
				relationship: "subagent",
				name: subagent.name,
				id: subagent.sessionId,
				depth: this.depth + 1,
				status: status(subagent),
			});
		}
		return { current: me, entries };
	}

	private parentLink(): ParentLink {
		return {
			name: this.me().name,
			send: (message, from, to) => this.fromSubagent(message, from, to),
			list: (forSubagent) => this.listFor(forSubagent),
			updateSubagents: (from, subagents) => this.updateSubagents(from, subagents),
		};
	}

	private updateSubagents(from: Agent, subagents: readonly ActiveSubagent[]): void {
		if (this.closed) return;
		const subagent = this.subagents.get(from.id);
		if (!subagent) return;
		subagent.subagents = subagents;
		this.notifySubagents();
	}

	private async fromSubagent(message: string, from: Agent, to: "parent" | { sibling: string }): Promise<void> {
		this.open();
		const subagent = this.subagents.get(from.id);
		if (!subagent) throw new Error(OUT_OF_REACH);

		if (to === "parent") {
			this.here(message, from);
			if (subagent.run && subagent.run.replyTo === undefined) subagent.run.replied = true;
			return;
		}

		const sibling = this.require(to.sibling);
		if (sibling.sessionId === from.id) throw new Error("Cannot message yourself");
		await this.toSubagent(sibling, message, from, "sibling");
		if (subagent.run?.replyTo === sibling.sessionId) subagent.run.replied = true;
	}

	private listFor(forSubagent: Agent): RelatedAgent[] {
		if (!this.subagents.has(forSubagent.id)) throw new Error(OUT_OF_REACH);
		const entries: RelatedAgent[] = [
			{
				relationship: "parent",
				name: this.me().name,
				id: this.sessionId,
				depth: this.depth,
				status: this.ctx.isIdle() ? "idle" : "running",
			},
		];
		for (const subagent of sortedSubagents(this.subagents.values())) {
			if (subagent.sessionId === forSubagent.id) continue;
			entries.push({
				relationship: "sibling",
				name: subagent.name,
				id: subagent.sessionId,
				depth: this.depth + 1,
				status: status(subagent),
			});
		}
		return entries;
	}

	private async toSubagent(
		subagent: Subagent,
		message: string,
		from: Agent,
		fromRelationship: AgentRelationship,
	): Promise<void> {
		const agent = subagent.agent ?? (await this.reopen(subagent));
		if (this.closed || this.subagents.get(subagent.sessionId) !== subagent) {
			await agent.close().catch(() => undefined);
			delete subagent.agent;
			throw new Error(`Sub-agent ${JSON.stringify(subagent.name)} is no longer available`);
		}
		if (agent.session.pendingMessageCount >= MAX_PENDING_MESSAGES) {
			throw new Error(`Sub-agent ${JSON.stringify(subagent.name)} already has ${MAX_PENDING_MESSAGES} queued messages`);
		}

		const queued = agent.session.isStreaming;
		const label =
			fromRelationship === "sibling" ? `Message from sibling ${from.name}` : `Message from parent ${from.name}`;
		const sending = agent.session.sendCustomMessage(
			{
				customType: AGENT_MESSAGE_TYPE,
				content: `${label}:\n\n${message}`,
				display: true,
				details: { from, fromRelationship, to: { id: subagent.sessionId, name: subagent.name } },
			},
			queued ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: true },
		);

		if (queued) await sending;
		else {
			const run = {
				finished: sending,
				replied: false,
				...(fromRelationship === "sibling" ? { replyTo: from.id } : {}),
			};
			subagent.run = run;
			this.watch(subagent, run);
		}
	}

	private here(message: string, from: Agent): void {
		this.open();
		const queued = !this.ctx.isIdle();
		const me = this.me();
		this.options.pi.sendMessage(
			{
				customType: AGENT_MESSAGE_TYPE,
				content: `Message from sub-agent ${from.name}:\n\n${message}`,
				display: true,
				details: { from, fromRelationship: "subagent", to: me },
			},
			queued ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: true },
		);
	}

	// --- reopen saved subagent ---

	private reopen(subagent: Subagent): Promise<StartedSubagent> {
		subagent.opening ??= this.openSaved(subagent).finally(() => {
			delete subagent.opening;
		});
		return subagent.opening;
	}

	private async openSaved(subagent: Subagent): Promise<StartedSubagent> {
		if (!subagent.sessionFile || !existsSync(subagent.sessionFile)) {
			throw new Error(`Sub-agent ${JSON.stringify(subagent.name)} has no saved Pi session`);
		}
		const agent = await startSubagent({
			cwd: this.ctx.cwd,
			agentDir: this.options.agentDir,
			subagentDir: this.subagentDir(),
			projectTrusted: this.ctx.isProjectTrusted(),
			model: modelOf(this.ctx, subagent.model),
			runtime: this.kernels,
			depth: this.depth + 1,
			maxDepth: this.maxDepth,
			parent: this.parentLink(),
			name: subagent.name,
			sessionFile: subagent.sessionFile,
			makeExtension: this.options.makeExtension,
		});
		if (this.closed || this.subagents.get(subagent.sessionId) !== subagent) {
			await agent.close().catch(() => undefined);
			throw new Error(`Sub-agent ${JSON.stringify(subagent.name)} is no longer available`);
		}
		this.attach(subagent, agent);
		return agent;
	}

	private attach(subagent: Subagent, agent: StartedSubagent): void {
		subagent.unsubscribe?.();
		subagent.agent = agent;
		subagent.subagents = [];
		subagent.unsubscribe = agent.session.subscribe((event) => {
			if (event.type === "agent_start" || event.type === "agent_settled") this.notifySubagents();
		});
		this.notifySubagents();
	}

	private watch(subagent: Subagent, run: NonNullable<Subagent["run"]>): void {
		void run.finished
			.then(
				() => this.subagentFinished(subagent, run),
				(error: unknown) => this.subagentFinished(subagent, run, errorMessage(error)),
			)
			.catch(() => undefined);
	}

	private async subagentFinished(
		subagent: Subagent,
		run: NonNullable<Subagent["run"]>,
		failure?: string,
	): Promise<void> {
		if (subagent.run !== run) return;
		delete subagent.run;
		if (this.closed || this.subagents.get(subagent.sessionId) !== subagent) return;

		const agent = subagent.agent;
		try {
			if (!run.replied) {
				const result = lastAssistant(agent?.session);
				const error = failure ?? result.error;
				const message = (
					error ? `Task failed: ${error}` : result.text ? `Task finished:\n\n${result.text}` : "Task finished."
				).slice(0, MAX_MESSAGE);
				this.here(message, { id: subagent.sessionId, name: subagent.name, depth: this.depth + 1 });
			}
		} finally {
			if (agent && subagent.agent === agent && this.subagents.get(subagent.sessionId) === subagent) {
				subagent.unsubscribe?.();
				delete subagent.unsubscribe;
				const closing = agent.close();
				delete subagent.agent;
				delete subagent.subagents;
				this.notifySubagents();
				await closing.catch(() => undefined);
			}
		}
	}

	private me(): Agent {
		return {
			id: this.sessionId,
			name: this.ctx.sessionManager.getSessionName() ?? this.sessionId,
			depth: this.depth,
		};
	}

	private subagentDir(): string {
		if (this.ctx.sessionManager.getSessionFile()) {
			return join(this.ctx.sessionManager.getSessionDir(), ".pi-rlm-runtime", this.sessionId);
		}
		this.tempDir ??= mkdtempSync(join(tmpdir(), "pi-rlm-runtime-"));
		return this.tempDir;
	}

	private findSubagent(requestedName: string): Subagent | undefined {
		for (const subagent of this.subagents.values()) if (subagent.name === requestedName) return subagent;
	}

	private require(target: string): Subagent {
		const subagent = this.subagents.get(target) ?? this.findSubagent(target);
		if (!subagent) throw new Error(`No agent matches ${JSON.stringify(target)}`);
		return subagent;
	}

	private open(): void {
		if (this.closed) throw new Error("pi-rlm-runtime session is closed");
	}

	private notifySubagents(): void {
		this.options.subagentsChanged?.();
		this.options.parent?.updateSubagents(this.me(), this.listActiveSubagents());
	}
}

function subagentInfo(subagent: Subagent): SubagentInfo {
	return {
		id: subagent.sessionId,
		name: subagent.name,
		session_dir: subagent.sessionFile ? dirname(subagent.sessionFile) : null,
		model: subagent.model,
		status: status(subagent),
	};
}

function status(subagent: Subagent): AgentStatus {
	return subagent.agent ? (subagent.agent.session.isStreaming ? "running" : "idle") : "dormant";
}

function sortedSubagents(subagents: Iterable<Subagent>): Subagent[] {
	return [...subagents].sort((left, right) => left.name.localeCompare(right.name));
}

export function findModelMatches(query: string, models: Model<Api>[], limit: number) {
	const needle = query.toLowerCase();
	return models
		.filter((model) => !needle || `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(needle))
		.slice(0, limit)
		.map((model) => ({
			provider: model.provider,
			id: model.id,
			name: model.name,
			selector: `${model.provider}/${model.id}`,
		}));
}

function sessionModels(ctx: ExtensionContext): Model<Api>[] {
	return ctx.scopedModels.length ? ctx.scopedModels.map(({ model }) => model) : ctx.modelRegistry.getAvailable();
}

function modelOf(ctx: ExtensionContext, selector: string): Model<Api> {
	const slash = selector.indexOf("/");
	if (slash < 1) throw new Error(`Stored sub-agent model is invalid: ${selector}`);
	const model = ctx.modelRegistry.find(selector.slice(0, slash), selector.slice(slash + 1));
	if (!model) throw new Error(`Sub-agent model is unavailable: ${selector}`);
	return model;
}

function roleOf(value: unknown): AgentRelationship {
	if (value === "parent" || value === "sibling" || value === "subagent") return value;
	throw new Error('receiver_role must be "parent", "sibling", or "subagent"');
}

function agentName(value: unknown, label = "receiver_name"): string {
	const parsed = text(value, label, MAX_NAME);
	for (const character of parsed) {
		const codePoint = character.codePointAt(0);
		if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
			throw new Error("Names cannot contain control characters");
		}
	}
	return parsed;
}

function lastAssistant(session: StartedSubagent["session"] | undefined): { text: string; error?: string } {
	if (!session) return { text: "" };
	for (let index = session.agent.state.messages.length - 1; index >= 0; index--) {
		const message = session.agent.state.messages[index];
		if (message?.role !== "assistant") continue;
		const text = message.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			return { text, error: message.errorMessage || `Agent stopped: ${message.stopReason}` };
		}
		return { text };
	}
	return { text: "" };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function text(value: unknown, label: string, max: number): string {
	if (typeof value !== "string") throw new Error(`${label} must be a string`);
	const parsed = value.trim();
	if (!parsed) throw new Error(`${label} must not be empty`);
	if (parsed.length > max) throw new Error(`${label} must be at most ${max} characters`);
	return parsed;
}

function abortErr(): Error {
	const e = new Error("Operation aborted");
	e.name = "AbortError";
	return e;
}
