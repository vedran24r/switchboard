import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME = os.homedir();
export const STATE_DIR = process.env.SWITCHBOARD_STATE_DIR ?? path.join(HOME, ".switchboard");

export const expand = (p: string) => p.replace(/^~(?=\/|$)/, HOME);

export interface Config {
  /** Folders the dispatcher must never start sessions in (other accounts, client data). Prefix match; a trailing * matches any suffix. */
  blocked: string[];
  /** Folder prefix → Claude profile. The longest matching prefix wins; anything else uses "claude". */
  profiles: Record<string, string>;
  /** Profile name → CLAUDE_CONFIG_DIR ("" = the default ~/.claude). */
  configDirs: Record<string, string>;
  /** Profiles whose sessions `sb send` may type into (SendMessage only reaches the profile the dispatcher runs on). */
  sendProfiles: string[];
  /** Most sessions Switchboard itself may have alive at once. */
  maxLiveSpawned: number;
  /** Where new sessions start: "tmux" (our own, `tmux -L switchboard`) or "bg" (claude --bg). Any other value means tmux. */
  backend: "tmux" | "bg";
  /** Context window used for the %. */
  contextWindow: number;
  /** Context size (tokens) from which a session should be handed off or compacted: every turn re-reads all of it. */
  handoffTokens: number;
  /** Auto handoff is on by itself for every new session started through Switchboard (sb-* tmux); false = only where you turn it on. */
  autoHandoff: boolean;
  /** Auto handoff (a session's ⏱ toggle): hand it off once it's over handoffTokens and idle this many minutes. */
  autoHandoffIdleMinutes: number;
  /**
   * Answer "trust this folder" / "Adding a new directory" by itself on sessions Switchboard started (autoTrustTick), and
   * Continue on a Settings Warning about the organization's remote managed allow rules only (also on Switchboard itself).
   */
  autoTrust: boolean;
  /** An idle session with no activity for this many hours counts as stale. */
  staleHours: number;
  port: number;
  /** Tailscale logins (e.g. you@example.com) allowed in through `tailscale serve`; empty = only this Mac. */
  remoteLogins: string[];
  /** HTTPS port `sb remote on` publishes the map on, tailnet only. */
  remotePort: number;
  /** Folder prefix → look on the map; the longest match wins. A trailing * matches any suffix. */
  domains: { match: string; domain: string; icon: string; color: string }[];
  /** Per-session look, by session name: { "PZ": { "icon": "🧟", "color": "#16a34a" } }. */
  sessionStyles: Record<string, { icon?: string; color?: string }>;
  /** Words Whisper should spell right (names, jargon). Live session names are added automatically. */
  vocabulary: string;
  /** Fixes applied to every transcript, heard → meant (whole words, any case), e.g. {"meer za": "Mirza"}. */
  corrections: Record<string, string>;
  /** Where attached images are saved (a "switchboard" subfolder is used). Every session Switchboard starts gets it as an --add-dir. */
  uploadsDir: string;
  /** Delete Switchboard's own uploads older than this many days (0 = keep). */
  uploadKeepDays: number;
  /** A local model (llama.cpp server) for "🦙 Local" sessions: `command` starts Claude Code on it (e.g. claude-local, which
   *  takes the same arguments as claude), `url` is its server (health + chat page), `startHint` says how to start it. Empty = off. */
  localModel: { command: string; url: string; startHint?: string };
}

const DEFAULTS: Config = {
  // Personal values (blocked client folders, extra profiles, your folder layout) belong in
  // ~/.switchboard/config.json, not here: see config.example.json.
  blocked: [],
  profiles: {},
  configDirs: { claude: "" },
  sendProfiles: ["claude"],
  maxLiveSpawned: 5,
  backend: "tmux",
  contextWindow: 1_000_000,
  handoffTokens: 300_000,
  autoHandoff: true,
  autoHandoffIdleMinutes: 5,
  autoTrust: true,
  staleHours: 4,
  port: 8790,
  remoteLogins: [],
  remotePort: 8443,
  domains: [
    { match: "~/Projects", domain: "tools", icon: "🛠️", color: "#ea580c" },
    { match: "~", domain: "home", icon: "🏠", color: "#a16207" },
  ],
  sessionStyles: {},
  vocabulary: "Switchboard, Claude, hand off, worktree",
  corrections: {},
  uploadsDir: "~/.switchboard/uploads",
  uploadKeepDays: 7,
  localModel: { command: "", url: "" },
};

export function loadConfig(): Config {
  try {
    return { ...DEFAULTS, ...JSON.parse(readFileSync(path.join(STATE_DIR, "config.json"), "utf8")) };
  } catch {
    return DEFAULTS;
  }
}

/** Change one setting in config.json and keep the rest. A file that isn't valid JSON is left alone (throws). */
export function setConfigValue(key: keyof Config, value: unknown) {
  const file = path.join(STATE_DIR, "config.json");
  let current: Record<string, unknown> = {};
  if (existsSync(file)) {
    try { current = JSON.parse(readFileSync(file, "utf8")); }
    catch { throw new Error(`${file} isn't valid JSON, so nothing was changed. Fix it first.`); }
  }
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify({ ...current, [key]: value }, null, 2) + "\n");
}

export function profileFor(cwd: string, config: Config): string {
  let best = "", profile = "claude";
  for (const [prefix, name] of Object.entries(config.profiles)) {
    const p = expand(prefix);
    if ((cwd === p || cwd.startsWith(p + "/")) && p.length > best.length) [best, profile] = [p, name];
  }
  return profile;
}

/**
 * An explicitly asked-for profile (`sb spawn --profile`, the ＋ New profile filter) must be the one the folder maps to:
 * the profile always follows the folder, so a personal session can't land in a work or client folder, or a work one in
 * ~/Personal. Returns the profile to use.
 */
export function checkProfile(cwd: string, asked: string | undefined, config: Config): string {
  const profile = profileFor(cwd, config);
  const want = (asked ?? "").trim();
  if (!want || want === profile) return profile;
  if (!(want in config.configDirs)) throw new Error(`Unknown profile "${want}". Known: ${Object.keys(config.configDirs).join(", ")} (configDirs in ~/.switchboard/config.json).`);
  const homes = Object.entries(config.profiles).filter(([, name]) => name === want).map(([prefix]) => prefix);
  throw new Error(`PROFILE: ${cwd} runs on profile "${profile}", not "${want}".${homes.length ? ` ${want} sessions go in ${homes.join(" or ")}.` : ""}`);
}

export function isBlocked(cwd: string, config: Config): string | undefined {
  return config.blocked.find((rule) => {
    const p = expand(rule);
    return p.endsWith("*") ? cwd.startsWith(p.slice(0, -1)) : cwd === p || cwd.startsWith(p + "/");
  });
}

export function styleFor(name: string, cwd: string, config: Config) {
  let best = { match: "", domain: "other", icon: "💬", color: "#64748b" }, bestLen = -1;
  for (const d of config.domains) {
    const p = expand(d.match);
    const hit = p.endsWith("*") ? cwd.startsWith(p.slice(0, -1)) : cwd === p || cwd.startsWith(p + "/");
    if (hit && p.length > bestLen) [best, bestLen] = [d, p.length];
  }
  const own = config.sessionStyles[name] ?? {};
  return { domain: best.domain, icon: own.icon ?? best.icon, color: own.color ?? best.color };
}
