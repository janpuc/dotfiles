// Watch the project inbox and the restart marker. Requests from other projects, replies and
// task folds reach the agent by themselves, one at a time and only when Pi is idle, so a
// run is never interrupted and nothing waits in a volatile follow-up queue. There is no prompt and no model call in
// this path. /inbox lists what arrived.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const POLL_MS = 30000;
const MESSAGE_POLL_MS = 2000;
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export type MessageMeta = {
	version?: number;
	sender?: "operator" | "coordinator";
	via?: "cockpit" | "cli";
	actionId?: string;
};

export type TakenMessage = {
	text: string;
	meta?: MessageMeta;
};

export type InboxItem = {
	id: string;
	from: string;
	to: string;
	text: string;
	created: string;
	status: string;
	inReplyTo?: string;
	kind?: string;
	task?: string;
};

export type InboxState = { delivered: Set<string>; promptOpen: boolean };

function atomicWrite(path: string, text: string) {
	const tmp = `${path}.tmp`;
	try {
		writeFileSync(tmp, text, { mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

function inbox(folder: string) {
	return join(folder, ".agent/inbox");
}

function readItem(path: string): InboxItem | null {
	try {
		const item = JSON.parse(readFileSync(path, "utf8")) as InboxItem;
		return typeof item?.id === "string" && typeof item.from === "string" && typeof item.to === "string"
			&& typeof item.text === "string" && typeof item.status === "string" ? item : null;
	} catch {
		return null;
	}
}

export function openItems(folder: string, project: string): InboxItem[] {
	let names: string[];
	try {
		names = readdirSync(inbox(folder)).filter((name) => name.endsWith(".json")).sort();
	} catch {
		return [];
	}
	return names.flatMap((name) => {
		const item = readItem(join(inbox(folder), name));
		return item && item.status === "new" && item.to === project ? [item] : [];
	});
}

export function recentItems(folder: string, project: string, count = 8): InboxItem[] {
	let names: string[];
	try {
		names = readdirSync(inbox(folder)).filter((name) => name.endsWith(".json")).sort();
	} catch {
		return [];
	}
	return names.flatMap((name) => {
		const item = readItem(join(inbox(folder), name));
		return item && item.to === project ? [item] : [];
	}).slice(-count);
}

function setStatus(folder: string, item: InboxItem, status: string) {
	const path = join(inbox(folder), `${item.id}.json`);
	if (!existsSync(path)) return false;
	atomicWrite(path, `${JSON.stringify({ ...item, status, handledAt: new Date().toISOString() }, null, 2)}\n`);
	return true;
}

function message(item: InboxItem, project: string) {
	if (item.kind === "exit") {
		return `Exit ${item.id} from task ${item.task}, which stopped before it closed and is not running now:\n\n${item.text}\n\nRestart it with agent task restart ${project} ${item.task}, or close it.`;
	}
	if (item.kind === "report") {
		return `Report ${item.id} from task ${item.task}, which finished the turn you started and is idle. Its last reply:\n\n${item.text}\n\nCheck it before relaying anything to Jan. Answer the task with agent task send ${project} ${item.task} <text>, or close it.`;
	}
	const head = item.inReplyTo
		? `Reply ${item.id} from ${item.from} to your request ${item.inReplyTo}.`
		: item.from === project ? `Fold ${item.id} from one of your tasks.` : `Request ${item.id} from ${item.from}.`;
	const tail = item.inReplyTo || item.from === project ? "" : `\n\nWhen done, answer with: agent reply ${project} ${item.id} <text>`;
	return `${head}\n\n${item.text}${tail}`;
}

/** Hand the oldest new item to an idle agent and mark it accepted. The next poll after the
 * run settles hands over the next one. */
export function deliverOpen(
	pi: Pick<ExtensionAPI, "sendUserMessage">,
	project: string,
	folder: string,
	ctx: ExtensionContext,
	state: InboxState,
) {
	if (state.promptOpen || !ctx.isIdle() || ctx.hasPendingMessages()) return;
	for (const item of openItems(folder, project)) {
		if (state.delivered.has(item.id)) continue;
		if (!setStatus(folder, item, "accepted")) continue;
		state.delivered.add(item.id);
		try {
			pi.sendUserMessage(message(item, project));
			return;
		} catch (error) {
			setStatus(folder, item, "new");
			state.delivered.delete(item.id);
			ctx.ui.notify(`inbox: could not hand ${item.id} to the agent: ${error}`, "error");
		}
	}
}

function readMeta(dir: string, name: string): MessageMeta | undefined {
	const metaName = `${name.slice(0, -3)}.meta.json`;
	const src = join(dir, metaName);
	if (!existsSync(src)) return undefined;
	const dst = join(dir, "delivered", metaName);
	try {
		renameSync(src, dst);
	} catch (error: any) {
		if (error?.code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const raw = JSON.parse(readFileSync(dst, "utf8")) as Record<string, unknown>;
		const meta: MessageMeta = {};
		if (raw.sender === "operator" || raw.sender === "coordinator") meta.sender = raw.sender;
		if (raw.via === "cockpit" || raw.via === "cli") meta.via = raw.via;
		if (typeof raw.actionId === "string" && ULID_PATTERN.test(raw.actionId)) meta.actionId = raw.actionId;
		return meta;
	} catch {
		return undefined;
	}
}

export function writeDeliveryReceipt(messagesRoot: string, actionId: string | undefined, status: "delivered" | "failed") {
	if (!actionId || !ULID_PATTERN.test(actionId)) return;
	try {
		const dir = join(messagesRoot, "receipts");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const target = join(dir, `${actionId}.json`);
		const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(tmp, JSON.stringify({ actionId, status, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
		renameSync(tmp, target);
	} catch { /* receipt failure must not block delivery */ }
}

// Direct project chat messages live in .agent/messages/ (and messages/steer/), separate from
// cross-project .agent/inbox/ requests. Each .md file moves to delivered/ before sending, and
// optional sidecar .meta.json carries trusted sender attribution.
export function takeProjectMessage(dir: string, list: (dir: string) => string[] = readdirSync): TakenMessage | undefined {
	if (!existsSync(dir)) return undefined;
	for (const next of list(dir).filter((name) => name.endsWith(".md")).sort()) {
		mkdirSync(join(dir, "delivered"), { recursive: true });
		const delivered = join(dir, "delivered", next);
		try {
			renameSync(join(dir, next), delivered);
		} catch (error: any) {
			if (error?.code === "ENOENT") continue;
			throw error;
		}
		const meta = readMeta(dir, next);
		return { text: readFileSync(delivered, "utf8").trim(), meta };
	}
	return undefined;
}

export function deliverProjectMessage(
	pi: Pick<ExtensionAPI, "sendUserMessage">,
	project: string,
	folder: string,
	ctx: ExtensionContext,
	state: InboxState,
): boolean {
	if (state.promptOpen) return false;
	const messagesRoot = join(folder, ".agent/messages");
	const busy = !ctx.isIdle();
	if (busy) {
		const taken = takeProjectMessage(join(messagesRoot, "steer"));
		if (!taken) return false;
		const body = taken.meta?.sender === "operator" && taken.meta?.via === "cockpit"
			? `Message from Jan via the cockpit, sent during your turn. Take it into account before your next step:\n\n${taken.text}`
			: `Message for ${project}, sent with --steer during your turn. Take it into account before your next step:\n\n${taken.text}`;
		try {
			pi.sendUserMessage(body, { deliverAs: "steer" });
			writeDeliveryReceipt(messagesRoot, taken.meta?.actionId, "delivered");
		} catch {
			writeDeliveryReceipt(messagesRoot, taken.meta?.actionId, "failed");
		}
		return true;
	}
	if (ctx.hasPendingMessages()) return false;
	const taken = takeProjectMessage(join(messagesRoot, "steer")) ?? takeProjectMessage(messagesRoot);
	if (!taken) return false;
	const body = taken.meta?.sender === "operator" && taken.meta?.via === "cockpit"
		? `Message from Jan via the cockpit:\n\n${taken.text}`
		: `Message for ${project}:\n\n${taken.text}`;
	try {
		pi.sendUserMessage(body);
		writeDeliveryReceipt(messagesRoot, taken.meta?.actionId, "delivered");
	} catch {
		writeDeliveryReceipt(messagesRoot, taken.meta?.actionId, "failed");
	}
	return true;
}

function requestRestart(project: string, folder: string, ctx: ExtensionContext, state: InboxState) {
	if (state.promptOpen) return false;
	if (ctx.mode !== "tui" || !ctx.hasUI) return false;
	if (!ctx.isIdle() || ctx.hasPendingMessages()) return false;
	const marker = join(folder, ".agent/restart-requested");
	if (!existsSync(marker)) return false;
	// The marker stays for the runner, which relaunches Pi on the same session and clears it.
	ctx.ui.notify("Restarting to load new config", "info");
	ctx.shutdown();
	return true;
}

export default function (pi: ExtensionAPI) {
	const project = process.env.PI_PROJECT;
	// A child inherits PI_PROJECT but must never answer for the project it runs in.
	if (!project || process.env.PI_TASK || process.env.PI_SUBAGENT_CHILD === "1" || process.env.PI_SUBAGENTS_HERDR_BRIDGE === "1") return;
	const folder = process.env.PI_PROJECT_DIR;
	if (!folder) throw new Error("PI_PROJECT_DIR is required for the project inbox");
	const state: InboxState = { delivered: new Set(), promptOpen: false };
	let timer: ReturnType<typeof setInterval> | undefined;
	let msgTimer: ReturnType<typeof setInterval> | undefined;

	let fetching = false;
	const pollMessages = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		if (requestRestart(project, folder, ctx, state)) return;
		deliverProjectMessage(pi, project, folder, ctx, state);
	};
	const poll = async (ctx: ExtensionContext) => {
		if (requestRestart(project, folder, ctx, state)) return;
		if (ctx.mode === "tui" && ctx.hasUI && deliverProjectMessage(pi, project, folder, ctx, state)) return;
		if (project === "work" && !fetching) {
			fetching = true;
			try {
				const result = await pi.exec(join(homedir(), ".local/bin/agent"), ["--fetch-replies"], { timeout: 20000 });
				if (result.code !== 0) ctx.ui.notify("Work reply fetch failed, check the restricted aether inbox key", "warning");
			} catch {
				ctx.ui.notify("Work reply fetch failed, replies remain on aether", "warning");
			} finally {
				fetching = false;
			}
		}
		deliverOpen(pi, project, folder, ctx, state);
	};

	pi.on("session_start", (_event, ctx) => {
		state.delivered.clear();
		state.promptOpen = false;
		if (timer) clearInterval(timer);
		if (msgTimer) clearInterval(msgTimer);
		timer = setInterval(() => poll(ctx), POLL_MS);
		timer.unref();
		msgTimer = setInterval(() => pollMessages(ctx), MESSAGE_POLL_MS);
		msgTimer.unref();
	});
	pi.on("session_shutdown", () => {
		if (timer) clearInterval(timer);
		if (msgTimer) clearInterval(msgTimer);
	});
	// Another extension's dialog blocks a restart and an inbox prompt until it closes.
	pi.on("ui_prompt_start", () => { state.promptOpen = true; });
	pi.on("ui_prompt_end", () => { state.promptOpen = false; });
	pi.on("agent_settled", (_event, ctx) => poll(ctx));
	pi.registerCommand("inbox", {
		description: "List recent cross-project requests, replies and folds",
		handler: async (_args, ctx) => {
			if (project === "work") await poll(ctx);
			const items = recentItems(folder, project);
			ctx.ui.notify(items.length
				? items.map((item) => `${item.id} ${item.inReplyTo ? "reply" : item.kind ?? "request"} from ${item.task ? `task ${item.task}` : item.from}: ${item.status}`).join("\n")
				: "Inbox is empty", "info");
		},
	});
}
