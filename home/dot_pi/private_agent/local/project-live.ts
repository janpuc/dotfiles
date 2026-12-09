// Write content-free live session telemetry to .agent/live.json (or .agent/tasks/<id>/live.json)
// so the Rex cockpit shows real-time agent phase, active tools, elapsed time and context usage
// without reading prompts, tool arguments or secrets.
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type LivePhase = "idle" | "thinking" | "tool" | "responding";

export type LiveStatus = {
	version: 1;
	pid: number;
	state: "idle" | "working";
	phase: LivePhase;
	startedAt?: string;
	updatedAt: string;
	activeTools?: string[];
	steps?: number;
	recentTools?: string[];
	model?: string;
	contextPercent?: number;
};

const KNOWN_TOOLS = new Set([
	"read", "edit", "write", "bash", "grep", "find", "ls",
	"codemode", "web_search", "fetch_content", "source_check", "get_search_content",
	"subagent", "memory_recall", "memory_remember", "memory_briefing", "memory_list",
	"memory_get", "memory_update", "memory_forget", "usage_status", "bg_wait",
]);

export function safeToolName(name: unknown): string {
	if (typeof name !== "string") return "tool";
	const clean = name.trim();
	return KNOWN_TOOLS.has(clean) ? clean : "other";
}

export function atomicWriteJson(target: string, value: LiveStatus) {
	mkdirSync(join(target, ".."), { recursive: true });
	const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
		renameSync(tmp, target);
	} finally {
		rmSync(tmp, { force: true });
	}
}

export function liveFilePath(env: NodeJS.ProcessEnv): string | undefined {
	const project = env.PI_PROJECT;
	const projectDir = env.PI_PROJECT_DIR;
	if (!project || !projectDir) return undefined;
	if (env.PI_SUBAGENT_CHILD === "1" || env.PI_SUBAGENTS_HERDR_BRIDGE === "1") return undefined;
	if (env.PI_TASK) {
		const taskState = env.PI_TASK_STATE_DIR || join(projectDir, ".agent", "tasks", env.PI_TASK);
		return join(taskState, "live.json");
	}
	return join(projectDir, ".agent", "live.json");
}

function modelLabel(ctx: ExtensionContext): string | undefined {
	const m = ctx.model as { provider?: string; id?: string } | undefined;
	if (!m?.id) return undefined;
	return m.provider ? `${m.provider}/${m.id}` : m.id;
}

function contextPct(ctx: ExtensionContext): number | undefined {
	try {
		const pct = ctx.getContextUsage?.()?.percent;
		if (typeof pct === "number" && Number.isFinite(pct)) {
			return Math.max(0, Math.min(100, Math.round(pct)));
		}
	} catch { /* ignore */ }
	return undefined;
}

export default function (pi: ExtensionAPI) {
	const target = liveFilePath(process.env);
	if (!target) return;

	let working = false;
	let phase: LivePhase = "idle";
	let startedAt: string | undefined;
	let steps = 0;
	const activeMap = new Map<string, string>();
	let recentTools: string[] = [];
	let lastWrite = 0;

	const flush = (ctx?: ExtensionContext, force = false) => {
		const now = Date.now();
		if (!force && now - lastWrite < 300) return;
		lastWrite = now;
		const status: LiveStatus = {
			version: 1,
			pid: process.pid,
			state: working ? "working" : "idle",
			phase: working ? phase : "idle",
			updatedAt: new Date(now).toISOString(),
		};
		if (working && startedAt) status.startedAt = startedAt;
		if (working && activeMap.size > 0) status.activeTools = [...new Set(activeMap.values())];
		if (working && steps > 0) status.steps = steps;
		if (working && recentTools.length > 0) status.recentTools = recentTools.slice(-8);
		if (ctx) {
			const m = modelLabel(ctx);
			if (m) status.model = m;
			const pct = contextPct(ctx);
			if (pct !== undefined) status.contextPercent = pct;
		}
		try {
			atomicWriteJson(target, status);
		} catch { /* telemetry must never interrupt Pi */ }
	};

	const resetIdle = (ctx?: ExtensionContext) => {
		working = false;
		phase = "idle";
		startedAt = undefined;
		steps = 0;
		activeMap.clear();
		recentTools = [];
		flush(ctx, true);
	};

	pi.on("session_start", (_event, ctx) => resetIdle(ctx));
	pi.on("model_select", (_event, ctx) => flush(ctx, true));
	pi.on("session_compact", (_event, ctx) => flush(ctx, true));
	pi.on("session_shutdown", () => resetIdle(undefined));

	pi.on("agent_start", (_event, ctx) => {
		working = true;
		phase = "thinking";
		startedAt = new Date().toISOString();
		steps = 0;
		activeMap.clear();
		recentTools = [];
		flush(ctx, true);
	});

	pi.on("turn_start", (_event, ctx) => {
		if (!working) {
			working = true;
			startedAt = new Date().toISOString();
		}
		if (activeMap.size === 0) phase = "thinking";
		flush(ctx, true);
	});

	pi.on("message_update", (event, ctx) => {
		if (!working || activeMap.size > 0) return;
		const kind = (event as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent?.type;
		const next: LivePhase = kind === "text_delta" || kind === "text_start" ? "responding" : "thinking";
		if (next !== phase) {
			phase = next;
			flush(ctx, true);
		}
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (!working) {
			working = true;
			startedAt = new Date().toISOString();
		}
		const name = safeToolName((event as { toolName?: string }).toolName);
		const id = String((event as { toolCallId?: string }).toolCallId ?? `t${steps}`);
		activeMap.set(id, name);
		steps++;
		recentTools.push(name);
		if (recentTools.length > 16) recentTools = recentTools.slice(-16);
		phase = "tool";
		flush(ctx, true);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const id = String((event as { toolCallId?: string }).toolCallId ?? "");
		activeMap.delete(id);
		if (working) {
			phase = activeMap.size > 0 ? "tool" : "thinking";
		}
		flush(ctx, true);
	});

	pi.on("agent_settled", (_event, ctx) => resetIdle(ctx));
}
