import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const SUBAGENT_ENTRY = "pi-rlm-runtime.subagent";
export const NODE_ENTRY = "pi-rlm-runtime.node";
export const MAX_DEPTH = 16;

export interface Recursion {
	depth: number;
	maxDepth: number;
}

export interface SavedSubagent {
	sessionId: string;
	name: string;
	sessionFile?: string;
	model: string;
}

type SubagentChange =
	| {
			version: 1;
			ownerSessionId: string;
			action: "create";
			subagent: SavedSubagent;
	  }
	| {
			version: 1;
			ownerSessionId: string;
			action: "delete";
			subagentSessionId: string;
	  };

interface NodeData extends Recursion {
	version: 1;
	sessionId: string;
}

export function loadSubagents(entries: readonly SessionEntry[], ownerSessionId: string): Map<string, SavedSubagent> {
	const subagents = new Map<string, SavedSubagent>();

	for (const entry of entries) {
		if (
			entry.type !== "custom" ||
			entry.customType !== SUBAGENT_ENTRY ||
			!entry.data ||
			typeof entry.data !== "object"
		) {
			continue;
		}
		const change = entry.data as Partial<SubagentChange>;
		if (change.version !== 1 || change.ownerSessionId !== ownerSessionId) continue;

		if (change.action === "delete" && typeof change.subagentSessionId === "string") {
			subagents.delete(change.subagentSessionId);
		} else if (change.action === "create" && subagentRecord(change.subagent)) {
			subagents.set(change.subagent.sessionId, change.subagent);
		}
	}

	return subagents;
}

export function loadRecursion(entries: readonly SessionEntry[], sessionId: string, fallback: Recursion): Recursion {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "custom" || entry.customType !== NODE_ENTRY || !entry.data || typeof entry.data !== "object") {
			continue;
		}
		const node = entry.data as Partial<NodeData>;
		const { depth, maxDepth } = node;
		if (
			node.version === 1 &&
			node.sessionId === sessionId &&
			typeof depth === "number" &&
			typeof maxDepth === "number" &&
			Number.isInteger(depth) &&
			Number.isInteger(maxDepth) &&
			depth >= 0 &&
			maxDepth >= depth &&
			maxDepth <= MAX_DEPTH
		) {
			return { depth, maxDepth };
		}
	}

	return fallback;
}

export function subagentCreated(ownerSessionId: string, subagent: SavedSubagent): SubagentChange {
	return {
		version: 1,
		ownerSessionId,
		action: "create",
		subagent: {
			sessionId: subagent.sessionId,
			name: subagent.name,
			...(subagent.sessionFile ? { sessionFile: subagent.sessionFile } : {}),
			model: subagent.model,
		},
	};
}

export function subagentDeleted(ownerSessionId: string, subagentSessionId: string): SubagentChange {
	return { version: 1, ownerSessionId, action: "delete", subagentSessionId };
}

function subagentRecord(value: unknown): value is SavedSubagent {
	if (!value || typeof value !== "object") return false;
	const subagent = value as Partial<SavedSubagent>;
	return (
		typeof subagent.sessionId === "string" &&
		typeof subagent.name === "string" &&
		typeof subagent.model === "string" &&
		(subagent.sessionFile === undefined || typeof subagent.sessionFile === "string")
	);
}
