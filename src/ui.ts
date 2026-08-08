import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionRuntime } from "./session.ts";
import type { ActiveSubagent } from "./subagent.ts";

const SUBAGENTS_WIDGET = "pi-rlm-runtime-subagents";
const MAX_VISIBLE_SUBAGENTS = 12;

interface SubagentRow {
	prefix: string;
	subagent: ActiveSubagent;
}

export function subagentTreeView(
	subagents: readonly ActiveSubagent[],
	limit = MAX_VISIBLE_SUBAGENTS,
): { rows: SubagentRow[]; running: number; total: number } {
	const rows: SubagentRow[] = [];
	let running = 0;
	let total = 0;

	const visit = (siblings: readonly ActiveSubagent[], ancestors: readonly boolean[]): void => {
		for (const [index, subagent] of siblings.entries()) {
			const last = index === siblings.length - 1;
			total++;
			if (subagent.status === "running") running++;
			if (rows.length < limit) {
				const indentation = ancestors.map((ancestorWasLast) => (ancestorWasLast ? "   " : "│  ")).join("");
				rows.push({ prefix: `${indentation}${last ? "└─" : "├─"} `, subagent });
			}
			visit(subagent.subagents, [...ancestors, last]);
		}
	};

	visit(subagents, []);
	return { rows, running, total };
}

export function showSubagents(ctx: ExtensionContext, runtime: SessionRuntime | undefined, expanded: boolean): void {
	if (!ctx.hasUI) return;
	const view = subagentTreeView(runtime?.listActiveSubagents() ?? []);
	if (!view.total) {
		ctx.ui.setWidget(SUBAGENTS_WIDGET, undefined);
		return;
	}

	const header = `${expanded ? "▾" : "▸"} Sub-agents · ${view.running} running · ${view.total} active`;
	const lines = [ctx.ui.theme.fg("muted", `${header}  Ctrl+Alt+A`)];
	if (expanded) {
		lines.push(...view.rows.map(({ prefix, subagent }) => formatSubagent(ctx, prefix, subagent)));
		if (view.rows.length < view.total) lines.push(ctx.ui.theme.fg("dim", `   … ${view.total - view.rows.length} more`));
	}
	ctx.ui.setWidget(SUBAGENTS_WIDGET, lines);
}

function formatSubagent(ctx: ExtensionContext, prefix: string, subagent: ActiveSubagent): string {
	const state =
		subagent.status === "running" ? ctx.ui.theme.fg("success", "● running") : ctx.ui.theme.fg("muted", "idle");
	return `${ctx.ui.theme.fg("dim", prefix)}${ctx.ui.theme.fg("text", subagent.name)} ${ctx.ui.theme.fg("dim", "·")} ${state}`;
}
