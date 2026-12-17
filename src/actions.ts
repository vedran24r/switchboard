import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { HOME, STATE_DIR, expand, isBlocked, loadConfig, profileFor, type Config } from "./config.ts";
import { GoneError, dispatcherStartup, isDispatcher, sayTo } from "./dispatcher.ts";
import { ON_CONTINUE, SETTINGS_WARNING, TRUST_PROMPT, managedAllowWarning } from "./asks.ts";
import { listSessions, processesOf, type Session } from "./sessions.ts";
import { spawnSession, startInOwnTmux, type SpawnResult } from "./spawn.ts";
import { socketFor, uniqueName } from "./tmux.ts";

/**
 * What the map and the phone can do to sessions beyond typing into them: start a new one in a folder you pick,
 * rename one, end one, or take over one that isn't in tmux. Spawning keeps every guard in spawnSession (the CLI's too).
 */

/** A refusal the page shows as it is (HTTP status; `blocked` for blocked folders). */
const refuse = (message: string, status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status, ...extra });

function findSession(sessionId: string, config: Config): Session {
  const s = listSessions(config).find((x) => x.sessionId === sessionId);
  if (!s) throw new GoneError("That session isn't running any more");
  if (isDispatcher(s)) throw refuse("Not for Switchboard itself", 403);
  return s;
}

/** Folders whose immediate children are offered when starting a session (only the ones that exist). */
export const PROJECT_ROOTS = ["Projects", "WebstormProjects", "GameProjects"];

export interface Folder { path: string; label: string; recent: boolean; profile: string }

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/**
 * Folders for "＋ New": where sessions run now and where Switchboard started them (most recent first), then the
 * project folders under PROJECT_ROOTS (most recently changed first). Deduped; blocked folders and the dispatcher's
 * own folder are never offered; only folders inside the home folder (spawnSession refuses anything else).
 */
export function listFolders(config: Config = loadConfig()): Folder[] {
  const recent: { path: string; at: number }[] = [];
  for (const s of listSessions(config)) if (!isDispatcher(s)) recent.push({ path: s.cwd, at: s.lastActivity });
  try {
    for (const line of readFileSync(path.join(STATE_DIR, "spawned.jsonl"), "utf8").split("\n")) {
      try { const e = JSON.parse(line); if (typeof e.cwd === "string") recent.push({ path: e.cwd, at: Number(e.at) || 0 }); } catch {}
    }
  } catch {}
  recent.sort((a, b) => b.at - a.at);
  const children: { path: string; at: number }[] = [];
  // Folders that pick a profile (config.profiles, e.g. ~/Personal → personal) are offered too, themselves and their children.
  const projectRoots = PROJECT_ROOTS.map((root) => path.join(HOME, root));
  const profileRoots = Object.keys(config.profiles).map(expand).filter((p) => (p + "/").startsWith(HOME + "/") && !projectRoots.includes(p));
  for (const p of profileRoots) if (isDir(p)) children.push({ path: p, at: statSync(p).mtimeMs });
  for (const dir of [...projectRoots, ...profileRoots]) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const p = path.join(dir, name);
      if (name.startsWith(".") || !isDir(p)) continue;
      children.push({ path: p, at: statSync(p).mtimeMs });
    }
  }
  children.sort((a, b) => b.at - a.at);
  const seen = new Set<string>(), out: Folder[] = [];
  const dispatcherDir = path.join(STATE_DIR, "dispatcher");
  for (const [list, isRecent] of [[recent, true], [children, false]] as const) {
    for (const { path: p } of list) {
      if (seen.has(p) || p === dispatcherDir || !(p + "/").startsWith(HOME + "/") || isBlocked(p, config) || !isDir(p)) continue;
      seen.add(p);
      out.push({ path: p, label: "~" + p.slice(HOME.length), recent: isRecent, profile: profileFor(p, config) });
    }
  }
  return out.slice(0, 300);
}

/**
 * "＋ New" on the map or phone: a folder, an optional name and a first prompt, through spawnSession and all its guards.
 * Without a name the session is named after the folder (with -2, -3… while a live one already has that name).
 */
export async function startFromPage(body: { cwd?: unknown; name?: unknown; prompt?: unknown; local?: unknown; profile?: unknown }, config: Config = loadConfig()): Promise<SpawnResult> {
  const cwd = String(body.cwd ?? "").trim(), prompt = String(body.prompt ?? "");
  // Control characters (a pasted newline) never go into a name.
  let name = String(body.name ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 60);
  if (!cwd) throw Object.assign(new Error("Pick a folder first"), { status: 400 });
  if (!name) {
    const live = new Set(listSessions(config).map((s) => s.name));
    const base = path.basename(cwd) || "session";
    name = base;
    for (let n = 2; live.has(name); n++) name = `${base}-${n}`;
  }
  try {
    return await spawnSession({ cwd, name, prompt, local: body.local === true, ...(typeof body.profile === "string" ? { profile: body.profile } : {}) }, config);
  } catch (error: any) {
    throw Object.assign(error, { status: error.status ?? 400 }); // a guard said no: show its text as it is
  }
}

/** Rename: types `/rename <name>` into the session, through the normal typing path. tmux sessions only, never blocked folders. */
export async function renameSession(sessionId: string, name: unknown, config: Config = loadConfig()): Promise<{ name: string }> {
  const clean = String(name ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 60);
  if (!clean) throw refuse("Give it a name", 400);
  const s = findSession(sessionId, config);
  if (isBlocked(s.cwd, config)) throw refuse("Renaming is off for this folder (blocked): it types into the session. Rename it in its own terminal.", 403, { blocked: true });
  if (!s.tmux) throw refuse(`${s.name} doesn't run in tmux, so it can't be renamed from here. Take it over first, or use /rename in its terminal.`, 409);
  await sayTo(sessionId, `/rename ${clean}`, config);
  return { name: clean };
}

/** tmux sessions End may close: ours (sb-*, `tmux -L switchboard`) and Pocket's (pk-*, `tmux -L pocket`). Nothing else. */
export const ENDABLE = /^(sb|pk)-[A-Za-z0-9._-]+$/;

/**
 * Asks a claude outside tmux to exit (SIGTERM: it leaves cleanly and its terminal is back at the shell). Only when the
 * process started exactly when the registry says (`procStart`, UTC), so a reused pid is never signalled.
 */
function stopProcess(p: { pid: number; procStart?: string }): boolean {
  const same = (t: string) => t.trim().replace(/\s+/g, " ");
  try {
    const started = execFileSync("ps", ["-o", "lstart=", "-p", String(p.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] });
    if (!p.procStart || same(started) !== same(p.procStart)) return false;
    process.kill(p.pid, "SIGTERM");
    return true;
  } catch { return false; }
}

/**
 * End: closes the session everywhere it runs, or its row would fall back to the copy that's left. Its tmux session is
 * killed (sb-* and pk-* only) and a claude in a plain terminal (never taken over, or the original of a takeover) is asked
 * to exit. The conversation stays resumable. `left`: copies it couldn't close.
 */
export function endSession(sessionId: string, config: Config = loadConfig()): { ended: string; left?: number } {
  const s = findSession(sessionId, config);
  const name = s.tmux?.split(":")[0];
  if (name && !ENDABLE.test(name)) throw refuse(`"${name}" isn't a Switchboard (sb-*) or Pocket (pk-*) session, so it isn't ended from here.`, 403);
  if (!name && s.kind === "bg") throw refuse(`${s.name} is a background session: end it with claude stop.`, 409);
  if (name) {
    try {
      execFileSync("tmux", [...socketFor(name), "kill-session", "-t", `=${name}:`], { stdio: ["ignore", "ignore", "pipe"] });
    } catch {
      throw new GoneError(`${s.name}'s tmux session isn't there any more`);
    }
  }
  const plain = processesOf(sessionId).filter((p) => !p.tmux && p.kind !== "bg");
  const left = plain.filter((p) => !stopProcess(p)).length;
  if (!name && left) throw refuse(`Couldn't confirm which process ${s.name} is: end it in its own terminal (/exit).`, 409);
  return { ended: name ?? s.name, ...(left ? { left } : {}) };
}

/** Whether Claude Code has saved anything for this session: in its folder's project dir, or another one (its cwd changed). */
function hasConversation(s: Session): boolean {
  if (existsSync(s.transcript)) return true;
  const projects = path.dirname(path.dirname(s.transcript));
  try { return readdirSync(projects).some((d) => existsSync(path.join(projects, d, `${s.sessionId}.jsonl`))); } catch { return false; }
}

/**
 * Take over: a session started outside tmux (plain `claude`) can only be read from here. This resumes its conversation
 * (`claude --resume <id>`) in our own tmux, in its folder and with its profile's CLAUDE_CONFIG_DIR, so it can be typed
 * into. The original terminal should be closed first: two processes appending to one transcript mix it up (the page's
 * confirm says so). Never in blocked folders.
 * A session nobody has typed into yet has no transcript, and `--resume` on it exits with "No conversation found" once the
 * startup prompts are answered. That one is started fresh under the same id (and name), so it still replaces its row.
 */
export function takeOver(sessionId: string, config: Config = loadConfig()): { tmux: string; attach: string } {
  const s = findSession(sessionId, config);
  const blocked = isBlocked(s.cwd, config);
  if (blocked) throw refuse(`BLOCKED: ${s.cwd} matches "${blocked}". Continue it in its own terminal.`, 403, { blocked: true });
  if (s.tmux) throw refuse(`${s.name} already runs in tmux: type into it directly.`, 409);
  if (s.kind === "bg") throw refuse(`${s.name} is a background session: open it with claude attach.`, 409);
  if (!/^[A-Za-z0-9-]+$/.test(s.sessionId)) throw refuse("That session id doesn't look right", 400);
  // The profile's config dir from config, else the one its registry entry lives in (<dir>/projects/<slug>/<id>.jsonl).
  const own = path.dirname(path.dirname(path.dirname(s.transcript)));
  const configDir = s.profile in config.configDirs ? expand(config.configDirs[s.profile]) : own === path.join(HOME, ".claude") ? "" : own;
  // An earlier takeover still starting (usually at a trust prompt): answer that one instead of starting another.
  const pending = recentSpawns().find((e) => e.takeover === s.sessionId && tmuxAlive(e.tmux));
  if (pending) throw refuse(`${s.name} is already being taken over in ${pending.tmux}: press Trust it on its grey row, or sb attach ${pending.tmux}.`, 409);
  const tname = uniqueName(s.profile, s.cwd);
  startInOwnTmux(tname, s.cwd, configDir, hasConversation(s) ? ["--resume", s.sessionId] : ["--session-id", s.sessionId, "-n", s.name], [], config);
  // Logged like a spawn, so a trust prompt it stops at shows as a grey "Trust it" row (waitingForTrust).
  mkdirSync(STATE_DIR, { recursive: true });
  appendFileSync(path.join(STATE_DIR, "spawned.jsonl"), JSON.stringify({ name: s.name, backend: "tmux", profile: s.profile, cwd: s.cwd, attach: `sb attach ${tname}`, takeover: s.sessionId, at: Date.now() }) + "\n");
  return { tmux: tname, attach: `sb attach ${tname}` };
}

/**
 * A session Switchboard started that isn't in the registry yet because it sits at one of Claude's startup prompts:
 * "trust this folder", "Allow external CLAUDE.md file imports?" (a folder whose CLAUDE.md imports files outside it, like
 * ~/GameProjects importing ~/.claude/vedran.local.md, on a profile that hasn't answered it yet), or any other
 * "Enter to confirm" dialog (kind "other": no button, the row says to answer it in the terminal).
 */
export interface TrustWait { name: string; tmux: string; cwd: string; profile: string; at: number; kind: "trust" | "imports" | "settings" | "other"; title: string; detail?: string }

// TRUST_PROMPT (asks.ts): "trust this folder" and the --add-dir "Adding a new directory" prompt.
const IMPORTS_PROMPT = /Allow external CLAUDE\.md file imports/i;
const STARTUP_DIALOG = /Enter to confirm/i;
// SETTINGS_WARNING (asks.ts): Continue = start with the invalid values skipped (they're already ignored). "Settings Error"
// (files skipped) stays "other".
const tmuxOf = (attach: unknown) => String(attach ?? "").match(/(?:attach -t|sb attach) (\S+)$/)?.[1];
const tmuxAlive = (tmux: string) => {
  try { execFileSync("tmux", [...socketFor(tmux), "has-session", "-t", `=${tmux}:`], { stdio: "ignore" }); return true; } catch { return false; }
};
/** spawned.jsonl entries from the last 6 h that ran in our or Pocket's tmux (ENDABLE names), oldest first. */
type SpawnEntry = Omit<TrustWait, "kind" | "title"> & { takeover?: string };
function recentSpawns(): SpawnEntry[] {
  const out: SpawnEntry[] = [];
  try {
    for (const line of readFileSync(path.join(STATE_DIR, "spawned.jsonl"), "utf8").split("\n")) {
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      const tmux = tmuxOf(e.attach);
      if (!tmux || !ENDABLE.test(tmux) || !(Date.now() - Number(e.at) < 6 * 3_600_000)) continue;
      out.push({ name: String(e.name ?? tmux), tmux, cwd: String(e.cwd ?? ""), profile: String(e.profile ?? ""), at: Number(e.at), ...(e.takeover ? { takeover: String(e.takeover) } : {}) });
    }
  } catch {}
  return out;
}
const paneText = (tmux: string) => {
  try {
    return execFileSync("tmux", [...socketFor(tmux), "capture-pane", "-p", "-t", `=${tmux}:`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; } // ended, or its tmux server isn't running
};
/** Which startup prompt a pane shows, if any, and its first line of text (the dialog's title). */
export function startupPrompt(text: string): { kind: TrustWait["kind"]; title: string } | undefined {
  const kind = TRUST_PROMPT.test(text) ? "trust" : IMPORTS_PROMPT.test(text) ? "imports"
    : SETTINGS_WARNING.test(text) && /Fix with Claude/.test(text) ? "settings" : STARTUP_DIALOG.test(text) ? "other" : undefined;
  if (!kind) return;
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !/^[─━-]+$/.test(l));
  const title = lines[0] ?? "";
  if (kind !== "settings") return { kind, title: title.slice(0, 120) };
  // What's invalid: the lines between the title and the explanation/options, so you can fix the file for good.
  const end = lines.findIndex((l) => /^(The (values|hooks) listed above|Files with errors|❯|\d+\.)/.test(l));
  const detail = lines.slice(lines.indexOf(title) + 1, end < 0 ? undefined : end).join(" ").replace(/\s+/g, " ");
  return { kind, title: title.slice(0, 120), ...(detail ? { detail: detail.slice(0, 300) } : {}) };
}

/**
 * Spawns from the last 6 h (`spawned.jsonl`) whose tmux session is alive, matches no registered session, and shows a
 * startup prompt. Blocked folders are skipped before their pane is read. The newest spawn wins when two share a tmux name.
 */
export function waitingForTrust(config: Config = loadConfig(), sessions: Session[] = listSessions(config)): TrustWait[] {
  const registered = new Set(sessions.map((s) => s.tmux?.split(":")[0]).filter(Boolean));
  const byTmux = new Map<string, Omit<TrustWait, "kind" | "title">>();
  for (const { takeover, ...w } of recentSpawns()) byTmux.set(w.tmux, w);
  const out: TrustWait[] = [];
  for (const w of byTmux.values()) {
    if (registered.has(w.tmux) || isBlocked(w.cwd, config)) continue;
    const p = startupPrompt(paneText(w.tmux));
    if (p) out.push({ ...w, ...p });
  }
  return out;
}

/**
 * "Trust it" / "Allow imports" / "Continue" (settings warning) on a waiting session: picks the second option ("Yes, I trust this folder" / "Yes, add it" /
 * "Yes, allow external imports"), like acceptTrust for the dispatcher. Other dialogs are never answered from here.
 */
export function trustSession(tmux: string, config: Config = loadConfig()): { trusted: string } {
  const w = waitingForTrust(config).find((x) => x.tmux === tmux);
  if (!w) throw refuse("No trust prompt showing there any more", 404);
  if (w.kind === "other") throw refuse(`${w.name} waits at a prompt Switchboard doesn't answer ("${w.title}"). Answer it in its terminal: sb attach ${w.tmux}`, 409);
  if (w.kind === "settings") {
    // Enter only while the cursor is on "1. Continue" (never "Fix with Claude" or "Exit").
    if (!ON_CONTINUE.test(paneText(tmux))) throw refuse(`${w.name}'s settings dialog doesn't have "Continue" selected. Answer it in its terminal: sb attach ${w.tmux}`, 409);
    execFileSync("tmux", [...socketFor(tmux), "send-keys", "-t", `=${tmux}:`, "Enter"]);
    return { trusted: w.name };
  }
  execFileSync("tmux", [...socketFor(tmux), "send-keys", "-t", `=${tmux}:`, "Down", "Enter"]);
  return { trusted: w.name };
}

// Per tmux name, the prompt title last auto-trusted and when: capture-pane still shows the dialog for a moment after the
// keys, and a second Down, Enter there could land on whatever comes next.
const autoTrusted = new Map<string, { title: string; at: number }>();
const AUTO_TRUST_LOG = () => path.join(STATE_DIR, "auto-trust.log");

/**
 * Auto trust (config `autoTrust`, default on): a session Switchboard itself started that sits at "trust this folder" or
 * the --add-dir "Adding a new directory" prompt gets Trust it pressed, so it starts without a click. One exception besides
 * kind "trust": a Settings Warning listing only allow rules from the organization's remote managed settings
 * (`managedAllowWarning`, e.g. 1upHealth's `mcp__*`, shown on every start) gets Enter on Continue, on those sessions and
 * on Switchboard itself while it starts (`dispatcherStartup`). Imports, other settings warnings (your own files, deny
 * rules, hooks), Settings Error and other dialogs still wait for Vedran. Blocked folders never show up in
 * waitingForTrust. Each press is logged to auto-trust.log. Driven by the same 1.5 s interval as auto approve.
 */
export function autoTrustTick(config: Config = loadConfig()): string[] {
  if (!config.autoTrust) return [];
  const now = Date.now(), done: string[] = [];
  for (const [t, v] of autoTrusted) if (now - v.at > 15_000) autoTrusted.delete(t);
  const sessions = listSessions(config), disp = dispatcherStartup(sessions);
  const own = disp && managedAllowWarning(disp.screen) ? [{ name: "Switchboard", tmux: disp.tmux, cwd: path.join(STATE_DIR, "dispatcher"), kind: "settings", title: "Settings Warning" }] : [];
  for (const w of [...waitingForTrust(config, sessions), ...own]) {
    if (autoTrusted.get(w.tmux)?.title === w.title) continue;
    if (w.kind !== "trust" && !(w.kind === "settings" && managedAllowWarning(paneText(w.tmux)))) continue;
    try {
      execFileSync("tmux", [...socketFor(w.tmux), "send-keys", "-t", `=${w.tmux}:`, ...(w.kind === "trust" ? ["Down", "Enter"] : ["Enter"])]);
      autoTrusted.set(w.tmux, { title: w.title, at: now });
      done.push(w.tmux);
      try { mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(AUTO_TRUST_LOG(), JSON.stringify({ at: now, name: w.name, tmux: w.tmux, cwd: w.cwd, title: w.title }) + "\n"); } catch {}
    } catch { /* tmux gone: next tick */ }
  }
  return done;
}
