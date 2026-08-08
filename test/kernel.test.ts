import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type KernelHost,
	type KernelRuntime,
	receiveExecuteReply,
	retainExecutionOwner,
	SessionKernel,
	waitUntilSettled,
} from "../src/kernel.ts";

const host: KernelHost = {
	request: async () => {
		throw new Error("unexpected host request");
	},
};

test("a failed kernel start can be retried", async () => {
	const runtime: KernelRuntime = {
		cwd: process.cwd(),
		command: process.execPath,
		commandArgs: ["-e", "process.exit(1)", "--"],
		kernelEnv: process.env,
	};
	const kernel = new SessionKernel(runtime);

	await assert.rejects(kernel.execute("1", host), /Kernel exited before resolving ports/);
	await assert.rejects(kernel.execute("1", host), /Kernel exited before resolving ports/);
	await kernel.dispose();
});

test("disposing a starting kernel waits for the process to exit", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-rlm-runtime-kernel-test-"));
	const pidPath = join(dir, "pid");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const runtime: KernelRuntime = {
		cwd: process.cwd(),
		command: process.execPath,
		commandArgs: [
			"-e",
			'const fs=require("node:fs"); fs.writeFileSync(process.env.PI_RLM_RUNTIME_TEST_PID,String(process.pid)); setInterval(()=>{},1000)',
			"--",
		],
		kernelEnv: { ...process.env, PI_RLM_RUNTIME_TEST_PID: pidPath },
	};
	const kernel = new SessionKernel(runtime);

	const execution = kernel.execute("1", host);
	const stopped = assert.rejects(execution, /Kernel (?:exited|was closed)|shut down/);
	const pid = await readPid(pidPath);
	await kernel.dispose();
	await stopped;

	assert.equal(isRunning(pid), false);
});

test("a delayed host request keeps the cell that created it", () => {
	const first = { host, controller: new AbortController() };
	const second = { host, controller: new AbortController() };
	const owners = new Map([
		["first", first],
		["second", second],
	]);

	assert.equal(owners.get("first"), first);
	retainExecutionOwner(owners, "second");

	assert.equal(first.controller.signal.aborted, true);
	assert.equal(second.controller.signal.aborted, false);
	assert.equal(owners.get("first"), undefined);
	assert.equal(owners.get("second"), second);
});

test("waiting for host requests is bounded", async () => {
	const pending = new Promise<void>(() => {});

	assert.equal(await waitUntilSettled([pending], 10), false);
	assert.equal(await waitUntilSettled([Promise.resolve()], 10), true);
});

test("execute replies must match the cell and HMAC", async () => {
	const key = "secret";
	const frames = executeReply("cell-1", key);

	await receiveExecuteReply({ receive: async () => frames }, key, "cell-1");
	await assert.rejects(receiveExecuteReply({ receive: async () => frames }, key, "cell-2"), /invalid execute_reply/);
	const tampered = [...frames];
	tampered[5] = Buffer.from('{"status":"error"}');
	await assert.rejects(receiveExecuteReply({ receive: async () => tampered }, key, "cell-1"), /invalid execute_reply/);
});

async function readPid(path: string): Promise<number> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (existsSync(path)) return Number(readFileSync(path, "utf8"));
		await sleep(10);
	}
	throw new Error("test kernel did not start");
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return !(error instanceof Error && (error as NodeJS.ErrnoException).code === "ESRCH");
	}
}

function executeReply(requestMsgId: string, key: string): Buffer[] {
	const parts = [
		Buffer.from('{"msg_type":"execute_reply"}'),
		Buffer.from(JSON.stringify({ msg_id: requestMsgId })),
		Buffer.from("{}"),
		Buffer.from('{"status":"ok"}'),
	];
	const signature = Buffer.from(createHmac("sha256", key).update(Buffer.concat(parts)).digest("hex"));
	return [Buffer.from("<IDS|MSG>"), signature, ...parts];
}
