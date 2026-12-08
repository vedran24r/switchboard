import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STATE_DIR, isBlocked, loadConfig, type Config } from "./config.ts";
import { askFromScreen, captureScreen, type Ask } from "./asks.ts";
import { isDispatcher, pressKey } from "./dispatcher.ts";
import { listSessions, type Session } from "./sessions.ts";

/**
 * Auto mode: a session Vedran arms here has its permission dialogs answered "Yes" for him, without a click, as long as
 * it's on. It only ever presses a plain "Yes" on a real permission dialog (never a picker, never "No", never a "don't
 * ask again" that would change Claude's own settings); a dialog it doesn't recognise a Yes on is left for him. It's
 * off for blocked (client) folders and for Switchboard itself, and every press is logged to `auto-approve.log`.
 *
 * This removes the human check on that session: whatever it asks to run gets a Yes. It's for the local, harmless-but-
 * noisy prompts Vedran would click Yes on anyway; the log is the trail of what was approved unattended.
 */

const FILE = () => path.join(STATE_DIR, "auto-approve.json");
const LOG = () => path.join(STATE_DIR, "auto-approve.log");
const refuse = (message: string, status: number) => Object.assign(new Error(message), { status });

/** Armed sessionIds → when turned on. Persisted so it survives a server restart and is shared across tabs. */
function load(): Record<string, number> {
  try { const d = JSON.parse(readFileSync(FILE(), "utf8")); return d && typeof d === "object" ? d : {}; } catch { return {}; }
}
function save(map: Record<string, number>) {
  try { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(FILE(), JSON.stringify(map)); } catch {}
}

/** Turn auto mode on or off for a session. Never for blocked folders, Switchboard itself, or a session not in tmux. */
export function setAuto(sessionId: string, on: boolean, config: Config = loadConfig()): { auto: boolean } {
  const s = listSessions(config).find((x) => x.sessionId === sessionId);
  if (!s) throw refuse("That session isn't running any more", 410);
  if (on) {
    if (isBlocked(s.cwd, config)) throw refuse("Auto Approve Permissions is off for this folder (blocked). Answer it in its own terminal.", 403);
    if (isDispatcher(s)) throw refuse("Not for Switchboard itself.", 403);
    if (!s.tmux) throw refuse(`${s.name} doesn't run in tmux, so there's nothing to answer from here.`, 409);
  }
  const map = load();
  if (on) map[sessionId] = Date.now(); else delete map[sessionId];
  save(map);
  return { auto: on };
}

/** Armed sessionIds that are still live; stale ones (ended sessions) are pruned on the way. */
export function listAuto(config: Config = loadConfig(), sessions: Session[] = listSessions(config)): string[] {
  const map = load(), live = new Set(sessions.map((s) => s.sessionId));
  let changed = false;
  for (const id of Object.keys(map)) if (!live.has(id)) { delete map[id]; changed = true; }
  if (changed) save(map);
  return Object.keys(map).filter((id) => live.has(id));
}

/**
 * The option to press to approve: a plain "Yes" (and never a "No"/reject, nor a "don't ask again"/"always" that would
 * change Claude's settings beyond this one prompt). Undefined when the dialog offers no such option, so auto mode
 * stays its hand and leaves it for Vedran.
 */
export function approveKey(ask: Ask | undefined): { key: string; label: string } | undefined {
  if (!ask || ask.kind !== "permission" || ask.picker) return;
  const yes = ask.options.filter((o) => o.key && /\byes\b/i.test(o.label) && !/don'?t ask|\bno\b|reject|cancel|\besc\b/i.test(o.label));
  const plain = yes.find((o) => !/don'?t ask|always|every|all /i.test(o.label)) ?? yes[0];
  return plain ? { key: plain.key!, label: plain.label } : undefined;
}

const sigOf = (ask: Ask) => [ask.tool, ask.detail, ask.question].join("\u0001");
// Per session, the dialog we last pressed Yes on, so it's pressed once per prompt: capture-pane still shows the dialog
// for a moment after the keystroke, until Claude moves on. Cleared when a tick finds no dialog, so an identical
// command asked again later is approved afresh.
const lastApproved = new Map<string, string>();

/**
 * One pass over the armed sessions: each live, unblocked tmux one showing a permission dialog with a Yes gets it
 * pressed once. Driven by a server interval (serve()), so it works with no browser tab open. Resilient per session.
 */
export async function autoApproveTick(config: Config = loadConfig()): Promise<void> {
  const sessions = listSessions(config);
  const armed = new Set(listAuto(config, sessions));
  for (const s of sessions) {
    if (!armed.has(s.sessionId)) { lastApproved.delete(s.sessionId); continue; }
    try {
      if (isBlocked(s.cwd, config) || isDispatcher(s) || !s.tmux) continue;
      const ask = askFromScreen(captureScreen(s.tmux));
      if (!ask || ask.kind !== "permission" || ask.picker) { lastApproved.delete(s.sessionId); continue; }
      const approve = approveKey(ask);
      if (!approve) continue; // a dialog with no recognisable Yes: leave it for Vedran
      const sig = sigOf(ask);
      if (lastApproved.get(s.sessionId) === sig) continue; // already pressed for this exact dialog
      await pressKey(s.sessionId, approve.key, config);
      lastApproved.set(s.sessionId, sig);
      try {
        mkdirSync(STATE_DIR, { recursive: true });
        appendFileSync(LOG(), JSON.stringify({ at: Date.now(), sessionId: s.sessionId, name: s.name, cwd: s.cwd, key: approve.key, label: approve.label, tool: ask.tool, detail: ask.detail, question: ask.question }) + "\n");
      } catch {}
    } catch { /* ended, tmux gone, or pressKey refused: next tick tries again */ }
  }
}
