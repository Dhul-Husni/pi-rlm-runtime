// One persistent ipykernel per Pi session over ZMQ.
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Dealer, Subscriber } from "zeromq";

const PROTOCOL_VERSION = "5.3";
const DELIM = Buffer.from("<IDS|MSG>");
const HOST_TARGET = "pi-rlm-runtime.host";
const PORTS_RESOLVE_TIMEOUT_MS = 15_000;
const READY_TIMEOUT_MS = 15_000;
const IOPUB_SUBSCRIBE_DELAY_MS = 50;
const INTERRUPT_GRACE_MS = 1_000;
const INTERRUPT_REUSE_TIMEOUT_MS = 5_000;
const INTERRUPT_RETRY_MS = 500;
const HOST_REQUEST_CLOSE_TIMEOUT_MS = 5_000;
const GRACEFUL_SHUTDOWN_MS = 200;
const PROCESS_EXIT_TIMEOUT_MS = 1_000;
const MAX_CODE_BYTES = 256 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const TRUNCATED = "\n… output truncated …";
const TRUNCATED_BYTES = Buffer.byteLength(TRUNCATED);
const BOOTSTRAP = `%colors NoColor
from pi_rlm_runtime import agent_message, rlm`;

export interface KernelAttachment {
	mimeType: "image/png" | "image/jpeg";
	data: string;
}

export interface KernelError {
	ename: string;
	evalue: string;
	traceback: string[];
}

export interface KernelResult {
	status: "ok" | "error";
	durationMs: number;
	executionCount: number | null;
	stdout: string;
	stderr: string;
	result: string;
	display: string;
	attachments: KernelAttachment[];
	error?: KernelError;
}

export interface KernelUpdate {
	stream: "stdout" | "stderr";
	text: string;
}

export interface KernelHost {
	request(request: unknown, signal: AbortSignal): Promise<unknown>;
}

export interface KernelRuntimeOptions {
	cwd: string;
	runtimeDir: string;
}

interface ConnectionInfo {
	ip: string;
	transport: "tcp";
	shell_port: number;
	iopub_port: number;
	stdin_port: number;
	control_port: number;
	hb_port: number;
	signature_scheme: "hmac-sha256";
	key: string;
	kernel_name: string;
}

interface WireMessage {
	header: {
		msg_id: string;
		session: string;
		username: string;
		date: string;
		msg_type: string;
		version: string;
	};
	parent_header: Record<string, unknown>;
	metadata: Record<string, unknown>;
	content: Record<string, unknown>;
}

interface MessageReceiver {
	receive(): Promise<Buffer[]>;
}

interface ExecutionOwner {
	host: KernelHost;
	controller: AbortController;
}

interface ActiveExecution extends ExecutionOwner {
	requestMsgId: string;
	output: CellOutput;
	started: number;
	resolve: (result: KernelResult) => void;
	reject: (error: Error) => void;
	settled: boolean;
	idle: Promise<void>;
	markIdle: () => void;
}

interface HostComm {
	owner: ExecutionOwner | undefined;
	handled: boolean;
}

export function retainExecutionOwner(owners: Map<string, ExecutionOwner>, requestMsgId: string): void {
	for (const [id, owner] of owners) {
		if (id === requestMsgId) continue;
		owner.controller.abort();
		owners.delete(id);
	}
}

/** Shared kernel command and environment for one agent tree. */
export interface KernelRuntime {
	readonly cwd: string;
	readonly command: string;
	readonly commandArgs: readonly string[];
	readonly kernelEnv: NodeJS.ProcessEnv;
}

export function createKernelRuntime(options: KernelRuntimeOptions): KernelRuntime {
	const command = resolveKernelCommand();
	return {
		cwd: options.cwd,
		...command,
		kernelEnv: {
			...process.env,
			PYTHONDONTWRITEBYTECODE: "1",
			PYTHONPATH: [options.runtimeDir, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
		},
	};
}

/** One persistent IPython kernel for one Pi session. */
export class SessionKernel {
	private shell: Dealer | undefined;
	private iopub: Subscriber | undefined;
	private control: Dealer | undefined;
	private connection: ConnectionInfo | undefined;
	private tempDir: string | undefined;
	private kernel: ChildProcess | undefined;
	private iopubPump: Promise<void> | undefined;
	private startPromise: Promise<void> | undefined;
	private closePromise: Promise<void> | undefined;
	private disposePromise: Promise<void> | undefined;
	private shellReply = Promise.resolve();
	private controlQueue = Promise.resolve();
	private interruptPromise: Promise<void> | undefined;
	private sequence = Promise.resolve();
	private active: ActiveExecution | undefined;
	private readonly executionOwners = new Map<string, ExecutionOwner>();
	private readonly hostComms = new Map<string, HostComm>();
	private readonly hostRequests = new Set<Promise<void>>();
	private readonly session = randomUUID();
	private readonly username = "pi-rlm-runtime";
	private kernelStderr = "";
	private closed = false;
	private readonly runtime: KernelRuntime;

	constructor(runtime: KernelRuntime) {
		this.runtime = runtime;
	}

	execute(
		code: string,
		host: KernelHost,
		signal?: AbortSignal,
		onUpdate?: (update: KernelUpdate) => void,
	): Promise<KernelResult> {
		const run = this.sequence.then(() => this.executeCell(code, host, signal, onUpdate));
		this.sequence = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	dispose(): Promise<void> {
		this.closed = true;
		this.disposePromise ??= this.finishDispose();
		return this.disposePromise;
	}

	private async finishDispose(): Promise<void> {
		const start = this.startPromise;
		await this.closeKernel(new Error("IPython kernel shut down"));
		await start?.catch(() => undefined);
		await this.closeKernel(new Error("IPython kernel shut down"));
	}

	private async executeCell(
		code: string,
		host: KernelHost,
		signal?: AbortSignal,
		onUpdate?: (update: KernelUpdate) => void,
	): Promise<KernelResult> {
		if (this.closed) throw new Error("IPython kernel is closed");
		if (Buffer.byteLength(code) > MAX_CODE_BYTES) throw new Error("IPython cell is larger than 256 KiB");
		if (signal?.aborted) throw abortError();

		await this.start();
		await this.waitForIdle(signal);
		await this.shellReply;
		if (signal?.aborted) throw abortError();
		if (!this.shell || !this.connection) {
			throw new Error("IPython kernel connection is unavailable");
		}

		return this.runCell(code, host, signal, onUpdate, false);
	}

	private async runCell(
		code: string,
		host: KernelHost,
		signal: AbortSignal | undefined,
		onUpdate: ((update: KernelUpdate) => void) | undefined,
		silent: boolean,
	): Promise<KernelResult> {
		const conn = this.connection;
		const shell = this.shell;
		if (!conn || !shell) throw new Error("IPython kernel connection is unavailable");
		const started = performance.now();
		const output = new CellOutput(onUpdate);
		const controller = new AbortController();
		const msg = buildMessage(
			"execute_request",
			{
				code,
				silent,
				store_history: !silent,
				user_expressions: {},
				allow_stdin: false,
				stop_on_error: true,
			},
			this.session,
			this.username,
		);
		const requestMsgId = msg.header.msg_id;
		let markIdle = (): void => {};
		const idle = new Promise<void>((resolve) => {
			markIdle = resolve;
		});

		let abortTimer: ReturnType<typeof setTimeout> | undefined;
		let resolveResult!: (result: KernelResult) => void;
		let rejectResult!: (error: Error) => void;
		const result = new Promise<KernelResult>((resolve, reject) => {
			resolveResult = resolve;
			rejectResult = reject;
		});
		const execution: ActiveExecution = {
			host,
			controller,
			requestMsgId,
			output,
			started,
			resolve: resolveResult,
			reject: rejectResult,
			settled: false,
			idle,
			markIdle,
		};
		this.active = execution;
		this.executionOwners.set(requestMsgId, { host, controller });

		const forceAbort = (): void => {
			if (this.active !== execution || execution.settled) return;
			execution.settled = true;
			execution.reject(abortError());
		};
		const onAbort = (): void => {
			controller.abort();
			void this.interrupt().catch(() => undefined);
			abortTimer = setTimeout(forceAbort, INTERRUPT_GRACE_MS);
			abortTimer.unref?.();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();

		// Abort may settle the cell while ZeroMQ is still applying backpressure.
		void result.catch(() => undefined);
		let sent = false;
		try {
			await shell.send(encode(msg, conn.key));
			sent = true;
			const reply = receiveExecuteReply(shell, conn.key, requestMsgId);
			this.shellReply = reply;
			void reply.catch((error: unknown) => {
				if (this.shell === shell && !this.closePromise) {
					void this.closeKernel(new Error(`Kernel shell channel failed: ${errorMessage(error)}`));
				}
			});
			const cell = await result;
			await reply;
			return cell;
		} catch (error) {
			if (sent) throw error;
			if (execution.settled) return await result;
			this.releaseExecution(execution);
			this.executionOwners.delete(requestMsgId);
			controller.abort();
			execution.settled = true;
			throw new Error(`Failed to send execute_request: ${errorMessage(error)}`);
		} finally {
			if (abortTimer) clearTimeout(abortTimer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	private async start(): Promise<void> {
		if (this.closed) throw new Error("IPython kernel is closed");
		if (this.closePromise) await this.closePromise;
		if (this.closed) throw new Error("IPython kernel is closed");
		if (this.kernel && this.connection && this.shell && this.iopub && this.control) return;
		if (this.startPromise) return this.startPromise;

		const start = this.openKernel();
		this.startPromise = start;
		const clear = (): void => {
			if (this.startPromise === start) this.startPromise = undefined;
		};
		void start.then(clear, clear);
		return start;
	}

	private async openKernel(): Promise<void> {
		this.kernelStderr = "";
		const connection = makeConnection();
		this.tempDir = connection.tempDir;
		const proc = spawn(
			this.runtime.command,
			[...this.runtime.commandArgs, "-m", "ipykernel_launcher", "-f", connection.path],
			{
				cwd: this.runtime.cwd,
				env: this.runtime.kernelEnv,
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		this.kernel = proc;
		proc.stderr?.on("data", (buf: Buffer) => {
			this.kernelStderr = `${this.kernelStderr}${buf.toString()}`.slice(-16_384);
		});
		proc.once("error", (error) => this.kernelFailed(proc, `spawn error: ${error.message}`));
		proc.once("exit", (code, signal) =>
			this.kernelFailed(proc, `unexpected exit code=${String(code)} signal=${String(signal)}`),
		);

		try {
			const conn = await this.waitForResolvedConnection(connection.path, proc);
			if (this.closed || this.kernel !== proc) throw new Error("Kernel was closed during startup");
			this.connection = conn;
			this.shell = new Dealer();
			this.iopub = new Subscriber();
			this.control = new Dealer();
			this.shell.connect(`${conn.transport}://${conn.ip}:${conn.shell_port}`);
			this.iopub.connect(`${conn.transport}://${conn.ip}:${conn.iopub_port}`);
			this.control.connect(`${conn.transport}://${conn.ip}:${conn.control_port}`);
			this.iopub.subscribe(Buffer.alloc(0));
			await sleep(IOPUB_SUBSCRIBE_DELAY_MS);
			if (this.closed || this.kernel !== proc) throw new Error("Kernel was closed during startup");
			this.startIopubPump();
			await this.probeReady(proc);
			// Bootstrap pi-rlm-runtime into the user namespace.
			const bootstrap = await this.runCell(BOOTSTRAP, unavailableHost, undefined, undefined, true);
			if (bootstrap.status === "error") {
				throw new Error(bootstrap.error?.evalue ?? "IPython bootstrap failed");
			}
			if (this.closed || this.kernel !== proc) throw new Error("Kernel was closed during startup");
		} catch (error) {
			await this.closeKernel(new Error(errorMessage(error)));
			throw error;
		}
	}

	private kernelFailed(proc: ChildProcess, message: string): void {
		if (this.kernel !== proc || this.closePromise) return;
		this.kernelStderr += `[kernel] ${message}\n`;
		void this.closeKernel(new Error(`IPython kernel stopped.\n${this.stderrTail()}`));
	}

	private startIopubPump(): void {
		if (this.iopubPump || !this.iopub || !this.connection) return;
		const iopub = this.iopub;
		const key = this.connection.key;
		const pump = (async () => {
			try {
				for await (const frames of iopub) {
					const incoming = decode(frames, key);
					if (!incoming) continue;
					const type = incoming.header.msg_type;
					if (type === "comm_open" || type === "comm_msg" || type === "comm_close") {
						this.handleComm(incoming);
						continue;
					}
					this.handleExecutionMessage(incoming);
				}
			} catch (error) {
				if (this.iopub === iopub && !this.closePromise && !this.closed) {
					this.kernelStderr += `[kernel] iopub pump failed: ${errorMessage(error)}\n`;
					void this.closeKernel(new Error(`Kernel IOPub channel failed: ${errorMessage(error)}`));
				}
			}
		})();
		this.iopubPump = pump;
		const clear = (): void => {
			if (this.iopubPump === pump) this.iopubPump = undefined;
		};
		void pump.then(clear, clear);
	}

	private handleExecutionMessage(incoming: WireMessage): void {
		const active = this.active;
		const parentId = (incoming.parent_header as { msg_id?: string }).msg_id;
		if (!active || parentId !== active.requestMsgId) return;

		const type = incoming.header.msg_type;
		if (
			type === "stream" ||
			type === "execute_result" ||
			type === "display_data" ||
			type === "update_display_data" ||
			type === "clear_output" ||
			type === "error"
		) {
			active.output.accept({ header: { msg_type: incoming.header.msg_type }, content: incoming.content });
		} else if (type === "status") {
			const state = (incoming.content as { execution_state?: string }).execution_state;
			if (state === "idle") this.finishExecution(active);
		}
	}

	private finishExecution(execution: ActiveExecution): void {
		this.releaseExecution(execution);
		if (execution.controller.signal.aborted) {
			this.executionOwners.delete(execution.requestMsgId);
		} else {
			retainExecutionOwner(this.executionOwners, execution.requestMsgId);
		}
		if (execution.settled) return;
		execution.settled = true;
		if (execution.controller.signal.aborted) {
			execution.reject(abortError());
			return;
		}
		const result = execution.output.result(performance.now() - execution.started);
		execution.resolve(result);
	}

	private releaseExecution(execution: ActiveExecution): void {
		if (this.active === execution) this.active = undefined;
		execution.markIdle();
	}

	private handleComm(incoming: WireMessage): void {
		const type = incoming.header.msg_type;
		const content = incoming.content;
		const commId = content.comm_id;
		if (typeof commId !== "string") return;

		if (type === "comm_close") {
			this.hostComms.delete(commId);
			return;
		}
		if (type === "comm_open") {
			if (content.target_name !== HOST_TARGET) return;
			const parentId = (incoming.parent_header as { msg_id?: string }).msg_id;
			const comm: HostComm = {
				owner: typeof parentId === "string" ? this.executionOwners.get(parentId) : undefined,
				handled: false,
			};
			this.hostComms.set(commId, comm);
			this.startHostRequest(commId, comm, content.data);
			return;
		}
		const comm = this.hostComms.get(commId);
		if (type === "comm_msg" && comm) this.startHostRequest(commId, comm, content.data);
	}

	private startHostRequest(commId: string, comm: HostComm, data: unknown): void {
		if (comm.handled) return;
		comm.handled = true;
		const task = this.serveHostRequest(commId, comm.owner, data);
		this.hostRequests.add(task);
		const clear = (): void => {
			this.hostRequests.delete(task);
		};
		void task.then(clear, clear);
	}

	private async serveHostRequest(commId: string, owner: ExecutionOwner | undefined, data: unknown): Promise<void> {
		let reply: Record<string, unknown>;
		try {
			if (!owner) throw new Error("The IPython cell that opened this request is no longer available");
			const result = await owner.host.request(data, owner.controller.signal);
			reply = { status: "ok", result };
		} catch (error) {
			reply = { status: "error", error: errorMessage(error) };
		}
		try {
			await this.sendControlComm(commId, reply);
		} catch (error) {
			this.kernelStderr += `[kernel] host reply failed: ${errorMessage(error)}\n`;
		}
	}

	private async sendControlComm(commId: string, data: Record<string, unknown>): Promise<void> {
		await this.queueControl("comm_msg", { comm_id: commId, data });
	}

	private async waitForIdle(signal?: AbortSignal): Promise<void> {
		const execution = this.active;
		if (!execution) return;
		const deadline = performance.now() + INTERRUPT_REUSE_TIMEOUT_MS;
		while (this.active === execution) {
			if (signal?.aborted) throw abortError();
			if (this.closed) throw new Error("IPython kernel is closed");
			void this.interrupt().catch(() => undefined);
			const remaining = deadline - performance.now();
			if (remaining <= 0) {
				throw new Error("The previously interrupted IPython cell is still running");
			}
			await Promise.race([execution.idle, sleep(Math.min(INTERRUPT_RETRY_MS, remaining))]);
		}
	}

	private interrupt(): Promise<void> {
		if (!this.control || !this.connection) return Promise.resolve();
		if (this.interruptPromise) return this.interruptPromise;
		const interrupt = this.queueControl("interrupt_request", {}, "interrupt_reply");
		this.interruptPromise = interrupt;
		const clear = (): void => {
			if (this.interruptPromise === interrupt) this.interruptPromise = undefined;
		};
		void interrupt.then(clear, clear);
		return interrupt;
	}

	private queueControl(msgType: string, content: Record<string, unknown>, replyType?: string): Promise<void> {
		const control = this.control;
		const connection = this.connection;
		if (!control || !connection) return Promise.reject(new Error("control channel unavailable"));
		const message = buildMessage(msgType, content, this.session, this.username);
		const exchange = this.controlQueue.then(async () => {
			await control.send(encode(message, connection.key));
			if (replyType) {
				const reply = await receiveKernelReply(control, connection.key, message.header.msg_id, replyType);
				if (replyType === "interrupt_reply" && reply.content.status !== "ok") {
					throw new Error("Kernel returned an invalid interrupt_reply");
				}
			}
		});
		this.controlQueue = exchange.then(
			() => undefined,
			() => undefined,
		);
		return exchange;
	}

	private async waitForResolvedConnection(path: string, proc: ChildProcess): Promise<ConnectionInfo> {
		const started = Date.now();
		while (Date.now() - started < PORTS_RESOLVE_TIMEOUT_MS) {
			if (this.closed || this.kernel !== proc || proc.exitCode !== null || proc.signalCode !== null) {
				throw new Error(`Kernel exited before resolving ports.\n${this.stderrTail()}`);
			}
			const info = readConnectionInfo(path);
			if (info && hasResolvedPorts(info)) return info;
			await sleep(25);
		}
		throw new Error(`Kernel did not resolve ports within ${PORTS_RESOLVE_TIMEOUT_MS}ms.\n${this.stderrTail()}`);
	}

	private async probeReady(proc: ChildProcess): Promise<void> {
		const conn = this.connection;
		const shell = this.shell;
		if (!conn || !shell) throw new Error("IPython kernel connection is unavailable");
		const msg = buildMessage("kernel_info_request", {}, this.session, this.username);
		const id = msg.header.msg_id;
		await shell.send(encode(msg, conn.key));

		const started = Date.now();
		while (Date.now() - started < READY_TIMEOUT_MS) {
			if (this.closed || this.kernel !== proc || proc.exitCode !== null || proc.signalCode !== null) {
				throw new Error(`Kernel exited during startup.\n${this.stderrTail()}`);
			}
			const remaining = READY_TIMEOUT_MS - (Date.now() - started);
			const winner = await Promise.race([
				shell.receive().then((frames) => ({ kind: "frames" as const, frames })),
				sleep(remaining).then(() => ({ kind: "timeout" as const })),
			]);
			if (winner.kind === "timeout") break;
			const incoming = decode(winner.frames, conn.key);
			if (
				incoming?.header.msg_type === "kernel_info_reply" &&
				(incoming.parent_header as { msg_id?: string }).msg_id === id
			) {
				return;
			}
		}
		throw new Error(`Kernel did not answer kernel_info_request within ${READY_TIMEOUT_MS}ms.\n${this.stderrTail()}`);
	}

	private closeKernel(error: Error): Promise<void> {
		if (this.closePromise) return this.closePromise;
		const close = this.doCloseKernel(error);
		this.closePromise = close;
		const clear = (): void => {
			if (this.closePromise === close) this.closePromise = undefined;
		};
		void close.then(clear, clear);
		return close;
	}

	private async doCloseKernel(error: Error): Promise<void> {
		const active = this.active;
		if (active) {
			active.controller.abort();
			this.releaseExecution(active);
			if (!active.settled) {
				active.settled = true;
				active.reject(error);
			}
		}
		for (const owner of this.executionOwners.values()) owner.controller.abort();
		this.executionOwners.clear();

		const shell = this.shell;
		const iopub = this.iopub;
		const pump = this.iopubPump;
		shell?.close();
		iopub?.close();
		this.shell = undefined;
		this.iopub = undefined;
		await pump?.catch(() => undefined);
		await waitUntilSettled([...this.hostRequests], HOST_REQUEST_CLOSE_TIMEOUT_MS);

		const proc = this.kernel;
		this.kernel = undefined;
		const control = this.control;
		const connection = this.connection;
		if (proc && control && connection && proc.exitCode === null && proc.signalCode === null) {
			try {
				await Promise.race([
					this.queueControl("shutdown_request", { restart: false }),
					sleep(GRACEFUL_SHUTDOWN_MS, undefined, { ref: false }),
				]);
			} catch (shutdownError) {
				this.kernelStderr += `[kernel] graceful shutdown failed: ${errorMessage(shutdownError)}\n`;
			}
		}
		this.hostComms.clear();
		if (proc) await stopProcess(proc);
		control?.close();
		this.control = undefined;
		this.connection = undefined;
		this.controlQueue = Promise.resolve();
		this.interruptPromise = undefined;
		this.shellReply = Promise.resolve();

		const tempDir = this.tempDir;
		this.tempDir = undefined;
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	}

	private stderrTail(): string {
		const tail = this.kernelStderr.trim();
		return tail ? `stderr:\n${tail}` : "stderr: (empty)";
	}
}

// ---- wire format ---------------------------------------------------------

function buildMessage(
	msgType: string,
	content: Record<string, unknown>,
	session: string,
	username: string,
): WireMessage {
	return {
		header: {
			msg_id: randomUUID(),
			session,
			username,
			date: new Date().toISOString(),
			msg_type: msgType,
			version: PROTOCOL_VERSION,
		},
		parent_header: {},
		metadata: {},
		content,
	};
}

function sign(parts: Buffer[], key: string): Buffer {
	const hmac = createHmac("sha256", key);
	for (const part of parts) hmac.update(part);
	return Buffer.from(hmac.digest("hex"));
}

function encode(msg: WireMessage, key: string): Buffer[] {
	const parts = [
		Buffer.from(JSON.stringify(msg.header)),
		Buffer.from(JSON.stringify(msg.parent_header)),
		Buffer.from(JSON.stringify(msg.metadata)),
		Buffer.from(JSON.stringify(msg.content)),
	];
	return [DELIM, sign(parts, key), ...parts];
}

function decode(frames: Buffer[], key: string): WireMessage | null {
	let i = 0;
	while (i < frames.length && !frames[i]?.equals(DELIM)) i++;
	const signature = frames[i + 1];
	const header = frames[i + 2];
	const parent = frames[i + 3];
	const metadata = frames[i + 4];
	const content = frames[i + 5];
	if (!signature || !header || !parent || !metadata || !content) return null;
	if (key) {
		const expected = sign([header, parent, metadata, content], key);
		if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;
	}
	try {
		return {
			header: JSON.parse(header.toString()),
			parent_header: JSON.parse(parent.toString()),
			metadata: JSON.parse(metadata.toString()),
			content: JSON.parse(content.toString()),
		};
	} catch {
		return null;
	}
}

async function receiveKernelReply(
	channel: MessageReceiver,
	key: string,
	requestMsgId: string,
	msgType: string,
): Promise<WireMessage> {
	const incoming = decode(await channel.receive(), key);
	const parentId = (incoming?.parent_header as { msg_id?: string } | undefined)?.msg_id;
	if (incoming?.header.msg_type !== msgType || parentId !== requestMsgId) {
		throw new Error(`Kernel returned an invalid ${msgType}`);
	}
	return incoming;
}

export async function receiveExecuteReply(shell: MessageReceiver, key: string, requestMsgId: string): Promise<void> {
	const incoming = await receiveKernelReply(shell, key, requestMsgId, "execute_reply");
	const status = (incoming.content as { status?: string }).status;
	if (status !== "ok" && status !== "error" && status !== "aborted") {
		throw new Error("Kernel returned an invalid execute_reply");
	}
}

function makeConnection(): { path: string; tempDir: string } {
	const info: ConnectionInfo = {
		ip: "127.0.0.1",
		transport: "tcp",
		shell_port: 0,
		iopub_port: 0,
		stdin_port: 0,
		control_port: 0,
		hb_port: 0,
		signature_scheme: "hmac-sha256",
		key: randomBytes(16).toString("hex"),
		kernel_name: "python3",
	};
	const tempDir = mkdtempSync(join(tmpdir(), "pi-rlm-runtime-kernel-"));
	const path = join(tempDir, "connection.json");
	writeFileSync(path, JSON.stringify(info, null, 2), { mode: 0o600 });
	return { path, tempDir };
}

const PORT_KEYS = ["shell_port", "iopub_port", "stdin_port", "control_port", "hb_port"] as const;

function hasResolvedPorts(info: ConnectionInfo): boolean {
	return PORT_KEYS.every((key) => Number.isInteger(info[key]) && info[key] > 0);
}

function readConnectionInfo(path: string): ConnectionInfo | null {
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		if (value.ip !== "127.0.0.1" || value.transport !== "tcp") return null;
		if (value.signature_scheme !== "hmac-sha256" || typeof value.key !== "string") return null;
		const ports = PORT_KEYS.map((key) => value[key]);
		if (ports.some((port) => typeof port !== "number" || !Number.isInteger(port))) return null;
		return {
			ip: "127.0.0.1",
			transport: "tcp",
			shell_port: value.shell_port as number,
			iopub_port: value.iopub_port as number,
			stdin_port: value.stdin_port as number,
			control_port: value.control_port as number,
			hb_port: value.hb_port as number,
			signature_scheme: "hmac-sha256",
			key: value.key,
			kernel_name: typeof value.kernel_name === "string" ? value.kernel_name : "python3",
		};
	} catch {
		return null;
	}
}

// ---- output --------------------------------------------------------------

class CellOutput {
	private readonly stdout = new TextBuffer();
	private readonly stderr = new TextBuffer();
	private readonly value = new TextBuffer();
	private readonly display = new TextBuffer();
	private attachments: KernelAttachment[] = [];
	private imageBytes = 0;
	private clearOnOutput = false;
	private executionCount: number | null = null;
	private error?: KernelError;
	private readonly onUpdate: ((update: KernelUpdate) => void) | undefined;

	constructor(onUpdate?: (update: KernelUpdate) => void) {
		this.onUpdate = onUpdate;
	}

	accept(message: IOPubLike): void {
		const type = message.header.msg_type;
		const content = message.content;

		if (type === "clear_output") {
			if ((content as { wait?: boolean }).wait) this.clearOnOutput = true;
			else this.clear();
			return;
		}
		if (this.clearOnOutput) {
			this.clear();
			this.clearOnOutput = false;
		}

		if (type === "stream") {
			const name = (content as { name?: string }).name === "stderr" ? "stderr" : "stdout";
			const text = this[name].append(String((content as { text?: string }).text ?? ""));
			if (text) this.onUpdate?.({ stream: name, text });
			return;
		}
		if (type === "execute_result") {
			const c = content as { execution_count?: number; data?: Record<string, unknown> };
			if (typeof c.execution_count === "number") this.executionCount = c.execution_count;
			this.value.append(mimeText(c.data ?? {}));
			this.addImages(c.data ?? {});
			return;
		}
		if (type === "display_data" || type === "update_display_data") {
			const data = (content as { data?: Record<string, unknown> }).data ?? {};
			const text = mimeText(data);
			if (text) this.display.append(`${text}\n`);
			this.addImages(data);
			return;
		}
		if (type === "error") {
			const c = content as { ename?: string; evalue?: string; traceback?: string[] };
			this.error = {
				ename: String(c.ename ?? "Error"),
				evalue: String(c.evalue ?? ""),
				traceback: Array.isArray(c.traceback) ? c.traceback.map(String) : [],
			};
		}
	}

	result(durationMs: number): KernelResult {
		return {
			status: this.error ? "error" : "ok",
			durationMs,
			executionCount: this.executionCount,
			stdout: this.stdout.text,
			stderr: this.stderr.text,
			result: this.value.text,
			display: this.display.text,
			attachments: this.attachments,
			...(this.error ? { error: this.error } : {}),
		};
	}

	private addImages(data: Record<string, unknown>): void {
		for (const mimeType of ["image/png", "image/jpeg"] as const) {
			const image = data[mimeType];
			if (typeof image !== "string" || this.attachments.length >= MAX_IMAGES) continue;
			const bytes = Buffer.byteLength(image, "base64");
			if (this.imageBytes + bytes > MAX_IMAGE_BYTES) continue;
			this.imageBytes += bytes;
			this.attachments.push({ mimeType, data: image });
		}
	}

	private clear(): void {
		this.stdout.clear();
		this.stderr.clear();
		this.value.clear();
		this.display.clear();
		this.attachments = [];
		this.imageBytes = 0;
	}
}

interface IOPubLike {
	header: { msg_type: string };
	content: Record<string, unknown>;
}

class TextBuffer {
	private parts: string[] = [];
	private bytes = 0;
	private truncated = false;

	append(value: string): string {
		if (!value || this.truncated) return "";
		const available = MAX_TEXT_BYTES - TRUNCATED_BYTES - this.bytes;
		if (available <= 0) {
			this.truncated = true;
			return "";
		}
		const encoded = Buffer.from(value);
		const accepted = encoded.length <= available ? value : utf8Prefix(encoded, available);
		if (accepted) {
			this.parts.push(accepted);
			this.bytes += Buffer.byteLength(accepted);
		}
		if (encoded.length > available) this.truncated = true;
		return accepted;
	}

	clear(): void {
		this.parts = [];
		this.bytes = 0;
		this.truncated = false;
	}

	get text(): string {
		return `${this.parts.join("")}${this.truncated ? TRUNCATED : ""}`;
	}
}

function mimeText(data: Record<string, unknown>): string {
	for (const mime of ["text/plain", "text/markdown"] as const) {
		const value = data[mime];
		if (typeof value === "string") return value;
		if (Array.isArray(value)) return value.join("");
	}
	const json = data["application/json"];
	return json === undefined ? "" : JSON.stringify(json, null, 2);
}

function utf8Prefix(value: Buffer, limit: number): string {
	let end = Math.min(value.length, limit);
	while (end > 0 && end < value.length) {
		const byte = value[end];
		if (byte === undefined || (byte & 0xc0) !== 0x80) break;
		end--;
	}
	return value.subarray(0, end).toString();
}

export async function waitUntilSettled(tasks: readonly Promise<unknown>[], timeoutMs: number): Promise<boolean> {
	if (tasks.length === 0) return true;
	return Promise.race([Promise.allSettled(tasks).then(() => true), sleep(timeoutMs, false, { ref: false })]);
}

async function stopProcess(proc: ChildProcess): Promise<void> {
	if (proc.exitCode !== null || proc.signalCode !== null) return;
	const closed = once(proc, "close").then(
		() => true,
		() => true,
	);
	if (await Promise.race([closed, sleep(GRACEFUL_SHUTDOWN_MS).then(() => false)])) return;
	try {
		proc.kill("SIGTERM");
	} catch {
		return;
	}
	if (await Promise.race([closed, sleep(PROCESS_EXIT_TIMEOUT_MS).then(() => false)])) return;
	try {
		proc.kill("SIGKILL");
	} catch {
		return;
	}
	await closed;
}

// ---- python resolution ---------------------------------------------------

function resolveKernelCommand(): { command: string; commandArgs: readonly string[] } {
	const configured = process.env.PI_RLM_RUNTIME_PYTHON;
	if (configured) {
		if (!isAbsolute(configured)) throw new Error("PI_RLM_RUNTIME_PYTHON must be an absolute path");
		return { command: configured, commandArgs: [] };
	}
	return {
		command: "uv",
		commandArgs: ["run", "--quiet", "--no-project", "--python", "3.11", "--with", "ipykernel==7.2.0", "python"],
	};
}

function abortError(): Error {
	const error = new Error("IPython execution aborted");
	error.name = "AbortError";
	return error;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const unavailableHost: KernelHost = {
	request: async () => {
		throw new Error("Host requests are unavailable during IPython startup");
	},
};
