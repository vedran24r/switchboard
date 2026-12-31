import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STATE_DIR, isBlocked, loadConfig, type Config } from "./config.ts";
import { GoneError, clearInput, isDispatcher, readChat, sayTo } from "./dispatcher.ts";
import { inputDraft } from "./asks.ts";
import { listSessions, type Session } from "./sessions.ts";
import { OWN_TMUX } from "./tmux.ts";

/**
 * One-button handoff: types `/handoff` into a session, waits for that turn to end and finds the handoff file it wrote,
 * types `/clear`, waits for the fresh conversation (same process, new sessionId), then types
 * `Read <file> and continue.` Driven by a server interval (serve()), like auto mode, so it finishes with no tab open.
 *
 * A job follows the session by pid + tmux name, because /clear gives it a new sessionId. Jobs live in
 * `handoff-jobs.json` (a server restart picks them up again); every step is appended to `handoff.log`.
 */

export type Step = "writing" | "clearing" | "done" | "failed";
export interface HandoffJob {
  /** The sessionId it started on (the page's key); `newSessionId` is the one after /clear. */
  sessionId: string;
  newSessionId?: string;
  pid: number;
  tmux: string;
  name: string;
  transcript: string;
  /** Transcript size when /handoff was typed: only what comes after it is read. */
  offset: number;
  startedAt: number;
  step: Step;
  stepAt: number;
  file?: string;
  error?: string;
}

const FILE = () => path.join(STATE_DIR, "handoff-jobs.json");
const AUTO_FILE = () => path.join(STATE_DIR, "handoff-auto.json");
const LOG = () => path.join(STATE_DIR, "handoff.log");
const refuse = (message: string, status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status, ...extra });

/** How long each wait may take before the job gives up and says what to do by hand. */
export const LIMITS = { pickup: 60_000, writing: 20 * 60_000, clearing: 45_000, keepFinished: 10 * 60_000 };

function load(): HandoffJob[] {
  try { const d = JSON.parse(readFileSync(FILE(), "utf8")); return Array.isArray(d) ? d : []; } catch { return []; }
}
function save(jobs: HandoffJob[]) {
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(FILE(), JSON.stringify(jobs)); } catch {}
}
function log(job: HandoffJob, what: string) {
  try { mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(LOG(), JSON.stringify({ at: Date.now(), sessionId: job.sessionId, name: job.name, step: job.step, file: job.file, what }) + "\n"); } catch {}
}

const tmuxName = (s: Session) => s.tmux?.split(":")[0] ?? "";
const active = (j: HandoffJob) => j.step === "writing" || j.step === "clearing";

/** Jobs to show on the page: running ones, and finished ones for a few minutes (so the result can be read). */
export function listHandoffs(): HandoffJob[] {
  const jobs = load(), now = Date.now();
  const keep = jobs.filter((j) => active(j) || now - j.stepAt < LIMITS.keepFinished);
  if (keep.length !== jobs.length) save(keep);
  return keep;
}

/**
 * The Handoff button. Only for a session that's idle in tmux (a busy one would queue /handoff mid-turn, and one waiting
 * on Vedran needs its answer first), never a blocked folder or Switchboard itself, and one job per session at a time.
 */
export async function startHandoff(sessionId: string, config: Config = loadConfig()): Promise<HandoffJob> {
  const s = listSessions(config).find((x) => x.sessionId === sessionId);
  if (!s) throw new GoneError("That session isn't running any more");
  if (isDispatcher(s)) throw refuse("Not for Switchboard itself.", 403);
  if (isBlocked(s.cwd, config)) throw refuse("Handoff is off for this folder (blocked): it types into the session. Run /handoff in its own terminal.", 403, { blocked: true });
  if (!s.tmux) throw refuse(`${s.name} doesn't run in tmux, so it can't be handed off from here. Take it over first.`, 409);
  if (s.state === "working") throw refuse(`${s.name} is working. Hand it off when it's done.`, 409);
  if (s.state === "needs-you") throw refuse(`${s.name} is waiting on you. Answer it first, then hand it off.`, 409);
  let draft = paneDraft(tmuxName(s));
  // The context guard blocks a prompt and says "/handoff" is cheaper; the blocked text then sits in the box. That exact
  // text (it's in the transcript) is cleared first, so Handoff works straight after a block.
  const blocked = draft && readChat(s.transcript, s.cwd, 40).chat.findLast((c) => c.role === "blocked" || c.role === "you");
  if (blocked?.role === "blocked" && blocked.text.replace(/\s+/g, "") === draft.replace(/\s+/g, "")) {
    await clearInput(s.sessionId, blocked.text, config);
    draft = paneDraft(tmuxName(s));
  }
  if (draft) throw refuse(`${s.name} has unsent text in its input box (“${draft.length > 60 ? draft.slice(0, 60) + "…" : draft}”). Send or clear it first, then hand it off.`, 409);
  const jobs = listHandoffs();
  if (jobs.some((j) => active(j) && j.pid === s.pid && j.tmux === tmuxName(s))) throw refuse(`${s.name} is already being handed off.`, 409);
  let offset = 0;
  try { offset = statSync(s.transcript).size; } catch {}
  const now = Date.now();
  const job: HandoffJob = { sessionId, pid: s.pid, tmux: tmuxName(s), name: s.name, transcript: s.transcript, offset, startedAt: now, step: "writing", stepAt: now };
  await sayTo(sessionId, "/handoff", config);
  save([...jobs.filter((j) => j.sessionId !== sessionId), job]);
  log(job, "typed /handoff");
  return job;
}

/*
 * Auto handoff: an armed session is handed off by itself once it's over `handoffTokens` and has been idle (not working,
 * not waiting on Vedran) for `autoHandoffIdleMinutes`, so it never clears while he's still reading its last reply.
 * The arm follows the session to its new sessionId after /clear. A handoff that fails disarms it (no retry loops).
 *
 * With `autoHandoff` in the config (default true) every session started through Switchboard since that default came in
 * is armed without being in the map. "Off" is remembered in `handoff-default.json`, by sessionId (a resume keeps it)
 * and by process + tmux name (a /clear by hand gives a new sessionId, and must not switch it back on).
 */
interface AutoDefault { since: number; off: { sessionId: string; pid: number; tmux: string; at: number }[] }
const DEFAULT_FILE = () => path.join(STATE_DIR, "handoff-default.json");
function saveDefault(d: AutoDefault) {
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(DEFAULT_FILE(), JSON.stringify(d)); } catch {}
}
/** `since` is set the first time this runs, so sessions already open then keep what they had. */
function loadDefault(): AutoDefault {
  try {
    const d = JSON.parse(readFileSync(DEFAULT_FILE(), "utf8"));
    if (Number.isFinite(d?.since) && Array.isArray(d.off)) return d;
  } catch {}
  const fresh = { since: Date.now(), off: [] };
  saveDefault(fresh);
  return fresh;
}
const sameOff = (o: AutoDefault["off"][number], s: Session) =>
  o.sessionId === s.sessionId || (o.pid === s.pid && o.tmux === tmuxName(s) && o.at >= s.startedAt);
const onByDefault = (s: Session, d: AutoDefault, config: Config) =>
  config.autoHandoff && /^sb-/.test(tmuxName(s)) && s.startedAt >= d.since && !isDispatcher(s) && !isBlocked(s.cwd, config) && !d.off.some((o) => sameOff(o, s));

function loadAuto(): Record<string, number> {
  try { const d = JSON.parse(readFileSync(AUTO_FILE(), "utf8")); return d && typeof d === "object" ? d : {}; } catch { return {}; }
}
function saveAuto(map: Record<string, number>) {
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(AUTO_FILE(), JSON.stringify(map)); } catch {}
}

/** Arm or disarm auto handoff. Same guards as the button, except it may be armed while the session works. */
export function setAutoHandoff(sessionId: string, on: boolean, config: Config = loadConfig()): { autoHandoff: boolean } {
  const s = listSessions(config).find((x) => x.sessionId === sessionId);
  if (!s) throw new GoneError("That session isn't running any more");
  if (on) {
    if (isDispatcher(s)) throw refuse("Not for Switchboard itself.", 403);
    if (isBlocked(s.cwd, config)) throw refuse("Auto handoff is off for this folder (blocked).", 403, { blocked: true });
    if (!s.tmux) throw refuse(`${s.name} doesn't run in tmux, so it can't be handed off from here.`, 409);
  }
  const map = loadAuto();
  if (on) map[sessionId] = Date.now(); else delete map[sessionId];
  saveAuto(map);
  const d = loadDefault(), off = d.off.filter((o) => !sameOff(o, s) && Date.now() - o.at < 90 * 86_400_000);
  if (!on) off.push({ sessionId, pid: s.pid, tmux: tmuxName(s), at: Date.now() });
  saveDefault({ ...d, off });
  return { autoHandoff: on };
}

/** Armed sessionIds that are live, by hand or by default (ended ones are pruned; a job's old id moves to its new one after /clear). */
export function listAutoHandoff(config: Config = loadConfig(), sessions: Session[] = listSessions(config)): string[] {
  const map = loadAuto(), live = new Set(sessions.map((s) => s.sessionId));
  let changed = false;
  for (const j of load()) {
    if (j.newSessionId && j.sessionId in map) { map[j.newSessionId] = map[j.sessionId]; delete map[j.sessionId]; changed = true; }
  }
  // While /clear runs the old id is gone and the new one isn't known yet: keep the arms of running jobs.
  const running = new Set(load().filter(active).map((j) => j.sessionId));
  for (const id of Object.keys(map)) if (!live.has(id) && !running.has(id)) { delete map[id]; changed = true; }
  if (changed) saveAuto(map);
  const d = loadDefault();
  return sessions.filter((s) => s.sessionId in map || onByDefault(s, d, config)).map((s) => s.sessionId);
}

/** One pass: start a handoff for each armed session that's over the limit and has sat idle long enough. */
export async function autoHandoffTick(config: Config = loadConfig()): Promise<void> {
  const sessions = listSessions(config), armed = new Set(listAutoHandoff(config, sessions));
  if (!armed.size) return;
  const jobs = load(), arms = loadAuto(), now = Date.now(), idleMs = config.autoHandoffIdleMinutes * 60_000;
  for (const s of sessions) {
    if (!armed.has(s.sessionId)) continue;
    const mine = jobs.filter((j) => j.pid === s.pid && j.tmux === tmuxName(s));
    if (mine.some(active)) continue;
    // A failed handoff since it was armed: stop, or it would try again every pass.
    const failed = mine.find((j) => j.step === "failed" && j.sessionId === s.sessionId && j.stepAt >= (arms[s.sessionId] ?? 0));
    if (failed) { setAutoHandoff(s.sessionId, false, config); log(failed, "auto handoff turned off after a failed handoff"); continue; }
    if (s.agents.length) continue; // idle on screen, but its background agents are still working
    if ((s.state !== "idle" && s.state !== "stale") || s.contextTokens < config.handoffTokens || now - s.lastActivity < idleMs) continue;
    try { const job = await startHandoff(s.sessionId, config); log(job, `auto handoff: ${Math.round(s.contextTokens / 1000)}k, idle ${Math.round((now - s.lastActivity) / 60_000)} min`); }
    catch { /* refused this time (it just got busy, …): the next pass looks again */ }
  }
}

export { inputDraft };

function paneDraft(tmux: string): string {
  try { return inputDraft(execFileSync("tmux", [...OWN_TMUX, "capture-pane", "-e", "-p", "-t", `=${tmux}:`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); }
  catch { return ""; } // can't read it: sayTo will say what's wrong
}

/** What the transcript says since /handoff was typed: did it start, did its turn end, which file did it write. */
export function readHandoffTurn(transcript: string, offset: number): { begun: boolean; ended: boolean; file?: string } {
  let text = "";
  try {
    const fd = openSync(transcript, "r");
    try {
      const size = statSync(transcript).size, len = Math.min(Math.max(0, size - offset), 32 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally { closeSync(fd); }
  } catch { return { begun: false, ended: false }; }
  let begun = false, ended = false, said: string | undefined, wrote: string | undefined;
  for (const line of text.split("\n")) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain) continue;
    const content = e.message?.content;
    if (e.type === "user" && typeof content === "string" && content.includes("<command-name>/handoff</command-name>")) { begun = true; ended = false; continue; }
    if (!begun) continue;
    // Claude Code writes one of these when a turn is over (a finished reply, or an interrupted one).
    if (e.type === "system" && (e.subtype === "turn_duration" || e.subtype === "stop_hook_summary")) ended = true;
    if (e.type === "assistant" && Array.isArray(content)) {
      for (const b of content) {
        if (b.type === "text") said = String(b.text).match(/Handoff written:\s*`?([^\s`]+\.md)`?/)?.[1] ?? said;
        if (b.type === "tool_use" && (b.name === "Write" || b.name === "Edit") && /\/_?handoffs\/[^/]+\.md$/.test(b.input?.file_path ?? "")) wrote = b.input.file_path;
      }
    }
  }
  return { begun, ended, file: said ?? wrote };
}

/** The session a job follows: same process and tmux pane (its sessionId changes on /clear). */
const follow = (job: HandoffJob, sessions: Session[]) => sessions.find((s) => s.pid === job.pid && tmuxName(s) === job.tmux);

/**
 * One pass over the running jobs. Each moves at most one step: writing → (turn over, file on disk) type /clear →
 * clearing → (new sessionId on the same process, idle) type "Read <file> and continue." → done. Anything unexpected
 * stops the job as failed with what to do by hand; nothing is retried blindly.
 */
export async function handoffTick(config: Config = loadConfig()): Promise<void> {
  const jobs = load();
  if (!jobs.some(active)) return;
  const sessions = listSessions(config), now = Date.now();
  let changed = false;
  const fail = (job: HandoffJob, error: string) => { job.step = "failed"; job.error = error; job.stepAt = now; changed = true; log(job, error); };
  for (const job of jobs) {
    if (!active(job)) continue;
    try {
      const s = follow(job, sessions);
      if (!s) { fail(job, `${job.name} isn't running any more.`); continue; }
      if (job.step === "writing") {
        const turn = readHandoffTurn(job.transcript, job.offset);
        if (!turn.begun) {
          if (now - job.startedAt > LIMITS.pickup) fail(job, `${job.name} didn't pick up /handoff. Is the handoff skill on its profile?`);
          continue;
        }
        if (!turn.ended || s.state === "working") {
          if (now - job.startedAt > LIMITS.writing) fail(job, `${job.name} is still on /handoff after 20 minutes. Nothing was cleared.`);
          continue;
        }
        if (s.state === "needs-you") continue; // it asked something at the end: wait for Vedran
        if (!turn.file) { fail(job, `${job.name} finished /handoff without naming a handoff file. Nothing was cleared.`); continue; }
        // It may name a file it left as it was (it judged it current, 2026-12-09): fine, as long as it's there.
        if (!existsSync(turn.file)) { fail(job, `The handoff file isn't there (${turn.file}). Nothing was cleared.`); continue; }
        job.file = turn.file;
        await sayTo(s.sessionId, "/clear", config);
        job.step = "clearing"; job.stepAt = now; changed = true;
        log(job, "typed /clear");
      } else if (job.step === "clearing") {
        if (s.sessionId !== job.sessionId && s.state !== "working") {
          await sayTo(s.sessionId, `Read ${job.file} and continue.`, config);
          job.newSessionId = s.sessionId; job.step = "done"; job.stepAt = now; changed = true;
          log(job, "typed Read … and continue");
        } else if (now - job.stepAt > LIMITS.clearing) {
          fail(job, `/clear didn't start a fresh conversation. The handoff is in ${job.file}: run /clear, then "Read ${job.file} and continue."`);
        }
      }
    } catch (error: any) {
      fail(job, `${error?.message ?? error}${job.file ? ` The handoff is in ${job.file}.` : ""}`);
    }
  }
  // Merge into what's on disk now: a job started while this pass ran must not be lost.
  if (changed) {
    const byKey = new Map(jobs.map((j) => [`${j.sessionId}@${j.startedAt}`, j]));
    save(load().map((j) => byKey.get(`${j.sessionId}@${j.startedAt}`) ?? j));
  }
}
