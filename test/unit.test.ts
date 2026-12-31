import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { makeFixture } from "./fixtures.ts";

// Point everything at a fake home BEFORE loading Switchboard (it reads HOME at import time).
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sb-unit-")));
const fx = makeFixture(home);
process.env.HOME = home;
process.env.SWITCHBOARD_STATE_DIR = fx.state;
// Never touch the real `tmux -L switchboard`: the whole suite uses its own tmux server, removed at the end.
const TEST_SOCKET = `sb-test-${process.pid}`;
process.env.SWITCHBOARD_TMUX_SOCKET = TEST_SOCKET;
const { listSessions } = await import("../src/sessions.ts");
const { dispatcherFeed, sendByName, sessionChat } = await import("../src/dispatcher.ts");
const { spawnSession } = await import("../src/spawn.ts");
const { isBlocked, profileFor, styleFor, loadConfig } = await import("../src/config.ts");
const { askFromText, askFromScreen, waitingOnYou, askFromQuestion, permissionKeys, TRUST_PROMPT } = await import("../src/asks.ts");
const { pressKey, sayTo, toolRow, noticeLine, replySession, cleanCommand } = await import("../src/dispatcher.ts");
const { approveKey, setAuto, listAuto, autoApproveTick } = await import("../src/auto.ts");
const { saveUpload, uploadFile, pruneUploads, uploadDir } = await import("../src/uploads.ts");
const { rerunLanguage, applyCorrections, toLatin } = await import("../src/voice.ts");
const { existsSync, writeFileSync, utimesSync, mkdirSync, readFileSync } = await import("node:fs");

const config = loadConfig();
const byName = Object.fromEntries(listSessions(config).map((s) => [s.name, s]));

test("finds every live session across profiles", () => {
  assert.deepEqual(Object.keys(byName).sort(), ["Beta", "Client", "Compacted", "Old", "Switchboard", "Waiting", "Zomb", "repo-abc-12-93"]);
  assert.equal(byName.Zomb.profile, "game");
});

test("one row per sessionId when the registry lists a session twice", async () => {
  const { rmSync } = await import("node:fs");
  const dup = `${home}/.claude/sessions/Beta-old.json`;
  writeFileSync(dup, JSON.stringify({ pid: process.pid, sessionId: "beta-0000-0000", cwd: fx.folders.b, kind: "interactive", name: "Beta old", updatedAt: Date.now() - 3_600_000 }));
  try {
    const rows = listSessions(config).filter((s) => s.sessionId === "beta-0000-0000");
    assert.deepEqual(rows.map((s) => s.name), ["Beta"]);
  } finally {
    rmSync(dup);
  }
});

test("a handoff note written since the last prompt replaces the hand-off flag", async () => {
  const { readFileSync } = await import("node:fs");
  const file = byName.Beta.transcript, before = readFileSync(file, "utf8");
  const note = `${home}/.switchboard/handoffs/beta-20261030.md`;
  const write = { type: "assistant", uuid: "h1", timestamp: new Date().toISOString(),
    message: { model: "claude-test", content: [{ type: "tool_use", id: "toolu_h1", name: "Write", input: { file_path: note, content: "x" } }], usage: { input_tokens: 10, cache_read_input_tokens: 400_000 } } };
  writeFileSync(file, before + JSON.stringify(write) + "\n");
  try {
    const beta = listSessions(config).find((s) => s.name === "Beta")!;
    assert.equal(beta.handoffNote, note);
    assert.equal(beta.needsHandoff, false);
  } finally {
    writeFileSync(file, before);
  }
});

test("context after /compact is the post-compact size", () => {
  assert.equal(byName.Compacted.contextTokens, 12_000);
  assert.equal(byName.Compacted.needsHandoff, false);
});

test("hand-off flag over the limit", () => {
  assert.equal(byName.Beta.contextTokens, 400_000);
  assert.equal(byName.Beta.needsHandoff, true);
});

test("states: working / needs-you / idle / stale", () => {
  assert.equal(byName.Beta.state, "working");
  assert.equal(byName.Waiting.state, "needs-you");
  assert.equal(byName.Compacted.state, "idle");
  assert.equal(byName.Old.state, "stale");
});

test("speech-bubble line: latest tool while working, first reply line otherwise (no markdown)", () => {
  assert.equal(byName.Beta.doing, "$ npm test");
  assert.equal(byName.Zomb.doing, "Inventory is full");
  assert.ok(byName.Zomb.lastReplyAt && byName.Zomb.lastReplyAt > Date.now() - 60_000);
});

test("look: area by folder, per-session override", () => {
  assert.equal(byName.Client.domain, "client");
  assert.equal(byName.Zomb.icon, "🎮");
  assert.equal(byName.Beta.icon, "🧪");
  assert.equal(styleFor("x", home, config).domain, "home");
});

test("blocked folders and profiles from config", () => {
  assert.ok(isBlocked(fx.folders.client, config));
  assert.equal(isBlocked(fx.folders.a, config), undefined);
  assert.equal(profileFor(fx.folders.game, config), "game");
  assert.equal(profileFor(fx.folders.a, config), "claude");
});

test("dispatcher feed: chat lines and routes (SendMessage, sb spawn, sb send; not subscriptions)", () => {
  const feed = dispatcherFeed(config);
  assert.equal(feed.running, true);
  assert.ok(feed.chat.some((c) => c.role === "you" && c.text === "question 0"));
  assert.deepEqual(feed.routes.map((r) => [r.kind, r.target]), [["send", "Beta"], ["spawn", "New one"], ["send", "Zomb"]]);
  const ids = feed.chat.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, "chat ids are unique");
  assert.deepEqual(dispatcherFeed(config).chat.map((c) => c.id), ids, "chat ids are stable between reads");
});

test("session chat for popups", () => {
  const d = sessionChat(byName.Beta.sessionId, config);
  assert.equal(d.canType, true);
  assert.equal(d.chat[0].text, "run the tests");
  assert.equal(sessionChat("nope", config).gone, true);
});

test("sb send guards", async () => {
  await assert.rejects(sendByName("Client", "hi", config), /BLOCKED/);
  await assert.rejects(sendByName("Zomb", "hi", config), /NOT ALLOWED: profile "game"/);
  await assert.rejects(sendByName("Nobody", "hi", config), /No live session called/);
  await assert.rejects(sendByName("Compacted", "hi", config), /doesn't run in tmux/);
  await assert.rejects(sendByName("Beta", "  ", config), /usage/);
});

test("sb spawn guards (refuse before starting anything)", async () => {
  await assert.rejects(spawnSession({ cwd: fx.folders.client, name: "x", prompt: "p" }, config), /BLOCKED/);
  await assert.rejects(spawnSession({ cwd: path.join(home, "missing"), name: "x", prompt: "p" }, config), /doesn't exist/);
  await assert.rejects(spawnSession({ cwd: fx.folders.a, name: "Beta", prompt: "p" }, config), /already called "Beta"/);
  await assert.rejects(spawnSession({ cwd: "/tmp", name: "x", prompt: "p" }, config), /inside/);
});

test("uploads: saved with our name pattern, other types refused, only our own old files pruned", () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const file = saveUpload(png, "image/png", config);
  assert.match(path.basename(file), /^switchboard-\d{8}-\d{6}-[0-9a-f]{6}\.png$/);
  assert.equal(path.dirname(file), path.join(home, "uploads", "switchboard"));
  assert.equal(uploadFile(path.basename(file), config), file);
  assert.equal(uploadFile("../../etc/passwd", config), undefined);
  assert.equal(uploadFile("phone-1.png", config), undefined);
  assert.throws(() => saveUpload(png, "image/bmp", config), /Only PNG/);
  assert.throws(() => saveUpload(Buffer.alloc(0), "image/png", config), /Empty/);
  const old = saveUpload(png, "image/png", config), foreign = path.join(uploadDir(config), "notes.txt");
  writeFileSync(foreign, "keep me");
  const longAgo = (Date.now() - 30 * 86_400_000) / 1000;
  utimesSync(old, longAgo, longAgo); utimesSync(foreign, longAgo, longAgo);
  const removed = pruneUploads(config);
  assert.deepEqual(removed, [path.basename(old)]);
  assert.ok(existsSync(file) && existsSync(foreign) && !existsSync(old));
});

test("asks: reading questions and choices from a message", () => {
  assert.deepEqual(askFromText('Found the cause. Reply "2" to file the ticket, or "1" to just fix it.')?.options.map((o) => o.send), ["2", "1"]);
  assert.deepEqual(askFromText("Which one?\n1. Rebuild local now\n2. Skip the rebuild\n3. Ask Sam")?.options.map((o) => o.label), ["1. Rebuild local now", "2. Skip the rebuild", "3. Ask Sam"]);
  assert.deepEqual(askFromText("Should I rebuild the local stack?")?.options.map((o) => o.send), ["yes", "no"]);
  assert.equal(askFromText("Done. All tests pass."), undefined);
  assert.equal(askFromText("Steps I took:\n1. Read the logs\n2. Fixed it\nAll good now."), undefined, "a numbered list that isn't a question");
});

test("asks: answers that make sense (real shapes: either/or, numbered questions, suggested replies)", () => {
  const sends = (t: string) => askFromText(t)?.options.map((o) => o.send);
  // A numbered list of questions is something to answer, not a menu; the real question is the either/or at the end.
  const checklist = "Logged it.\n\n- **Checklist:**\n  1. Can a personal tailnet run on it? Probably not.\n  2. Will the EDR allow launchd services?\n  3. Is Homebrew allowed?\n\nThe edit isn't committed. Want it committed, or left as a working note?";
  assert.deepEqual(sends(checklist), ["Committed", "Left as a working note"]);
  assert.deepEqual(askFromText("**Next:** I'd build a skill plus a hook. Want that, or should I start with the smaller, easier-to-measure CLAUDE.md trim?")?.options.map((o) => o.label),
    ["Yes, do that", "Start with the smaller, easier-to-measure…"]);
  // "Here's a reply you could post" is not an answer called "you"; the question just above it still counts.
  assert.deepEqual(sends("It's about 3 lines. Want me to make it?\n\nHere's a reply you could post under Sam's message:\n\n> yep, one-off."), ["yes", "no"]);
  // Several open questions: no buttons that just repeat them, a note instead.
  const several = askFromText("Before I install anything, please confirm:\n1. Is Tailscale allowed?\n2. Are launchd agents allowed?\n3. Which account?")!;
  assert.deepEqual([several.options, several.note], [[], "It asked 3 questions: answer them in the reply box."]);
  assert.deepEqual(several.fill, ["1. Is Tailscale allowed?", "2. Are launchd agents allowed?", "3. Which account?"]);
  // Fill-in questions without a "?" (a real shape, names swapped): a numbered block under "Numbers to fill in", followed by
  // a "Your call" list. Each item is answered in its own words, never offered as a button that sends its number.
  const fillIn = askFromText("Everything else is ready to paste.\n\n**Numbers to fill in (`[?]`):**\n1. How many QA people Acme has, and how many attend the guild (KR2.1).\n2. How many installs so far (KR1.2).\n3. How many Acme projects exist, for the audit in KR2.4. \"Month 1\" works if you don't know.\n4. Does auto-QA per PR already run anywhere besides ABC-12? If so, change the baseline.\n\n**Your call:**\n- **4 objectives may be too many.** Fold O4 into O3 if your manager wants 3.\n- **KR4.4 is my suggestion.** Drop it if it doesn't fit.")!;
  assert.deepEqual([fillIn.options, fillIn.fill?.length, fillIn.fill?.[1]], [[], 4, "2. How many installs so far (KR1.2)."]);
  assert.deepEqual(sends("Should I wait 10 minutes or so?"), ["yes", "no"], "'or so' isn't a choice");
  assert.deepEqual(sends("Should I keep it or not?"), ["yes", "no"]);
  assert.deepEqual(sends("Rebase onto main, or merge main in?"), ["Rebase onto main", "Merge main in"]);
  const findings = "Where the money goes:\n1. **Long sessions: ~$200.** Every token is re-sent.\n2. **Subagents on Opus: ~$70.** Most run on Opus.\n3. Smaller wins: line ranges.\n\n**Corrections:** the 36% is really 14%.\n\n**Next:** I'd build a skill plus a hook. Want that, or should I start with the CLAUDE.md trim?";
  assert.deepEqual(sends(findings), ["Yes, do that.", "Start with the CLAUDE.md trim"], "a list of findings isn't a menu");
  assert.deepEqual(sends("I can do it two ways:\n1. Patch the helper\n2. Rewrite the poller\nWhich one?"), ["1", "2"], "numbers named right after");
});

test("asks: Claude Code's permission dialog on screen → number keys", () => {
  const screen = " Bash command\n   docker compose up -d --build\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again for docker commands\n   3. No, and tell Claude what to do differently (esc)\n";
  const ask = askFromScreen(screen)!;
  assert.equal(ask.kind, "permission");
  assert.deepEqual(ask.options.map((o) => o.key), ["1", "2", "3"]);
  assert.equal(askFromScreen("just some output\n1. item"), undefined);
  assert.deepEqual([ask.tool, ask.detail, ask.question], ["Bash command", "docker compose up -d --build", "Do you want to proceed?"]);
});

test("asks: a permission dialog's title and command come from between its top rule and the question", () => {
  const screen = `⏺ Bash(tmux ls)\n${"─".repeat(80)}\n Bash command (unsandboxed)\n\n   tmux -L switchboard ls; \\\n     ps -p 1\n   List tmux sessions\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No, and tell Claude what to do differently (esc)\n\n Esc to cancel`;
  const ask = askFromScreen(screen)!;
  assert.deepEqual([ask.tool, ask.detail, ask.question], ["Bash command (unsandboxed)", "tmux -L switchboard ls; \\\n  ps -p 1\nList tmux sessions", "Do you want to proceed?"]);
  assert.deepEqual(permissionKeys(screen), ["1", "2"]);
  assert.deepEqual(permissionKeys("plain output"), []);
  // Claude Code 2.1.334's --add-dir prompt (captured 2026-12-03) and the first-run one both count as trust prompts.
  assert.ok(TRUST_PROMPT.test(" Adding a new directory:\n /Users/x/.switchboard/uploads\n ❯ No, exit\n   Yes, add it"));
  assert.ok(TRUST_PROMPT.test("Do you trust this folder?"));
});

test("dispatcher permission prompt: shown as its ask, answered only with an option on screen", async () => {
  const dialog = `${"─".repeat(40)}\n Bash command\n   sb ls --json\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n`;
  await withFakeTmux(async (log) => {
    await withExtraSession({ configDir: ".claude", name: "Disp", cwd: path.join(fx.state, "dispatcher"), tmux: "sb-claude-disp:@5.%5", status: "waiting" }, async (id) => {
      const d = listSessions(config).find((s) => s.sessionId === id)!;
      assert.deepEqual([d.ask?.tool, d.ask?.detail, d.ask?.options.map((o) => o.key)], ["Bash command", "sb ls --json", ["1", "2"]]);
      await pressKey(id, "1", config);
      assert.match(log(), /send-keys -t =sb-claude-disp: -l 1$/m);
      const sent = log();
      for (const k of ["3", "esc", "enter"]) await assert.rejects(pressKey(id, k, config), (e: any) => e.status === 409, k);
      assert.equal(log().split("send-keys").length, sent.split("send-keys").length, "nothing else typed into Switchboard");
    });
  }, { "sb-claude-disp": dialog });
});

test("blocked folder: a permission dialog's command stays off the page", async () => {
  await withFakeTmux(async () => {
    await withExtraSession({ configDir: ".claude", name: "Secret", cwd: fx.folders.client, tmux: "sb-claude-secret:@6.%6", status: "waiting" }, async (id) => {
      const s = listSessions(config).find((x) => x.sessionId === id)!;
      assert.deepEqual([s.ask?.kind, s.ask?.tool, s.ask?.detail, s.askBlocked], ["permission", undefined, undefined, true]);
    });
  }, { "sb-claude-secret": " Bash command\n   cat secrets.json\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n" });
});

test("auto mode: approveKey picks a plain Yes, never No or 'don't ask again', and only on a real permission dialog", () => {
  const ask = (opts: string[]): any => ({ kind: "permission", options: opts.map((l) => ({ label: l, key: l.match(/^(\d)/)?.[1] })) });
  assert.deepEqual(approveKey(ask(["1. Yes", "2. No"]))?.key, "1");
  // The plain Yes, not "Yes, and don't ask again" (that would change Claude's own settings).
  assert.deepEqual(approveKey(ask(["1. Yes", "2. Yes, and don't ask again for Bash", "3. No"]))?.key, "1");
  assert.deepEqual(approveKey(ask(["1. Yes, and don't ask again", "2. No"])), undefined, "won't press a 'don't ask again' as the only Yes");
  assert.deepEqual(approveKey(ask(["1. No", "2. No, tell Claude what to do"])), undefined, "no Yes to press");
  assert.equal(approveKey({ kind: "question", options: [], picker: true } as any), undefined, "never a question picker");
  assert.equal(approveKey(undefined), undefined);
});

test("auto mode: arming is refused for blocked folders, Switchboard, and non-tmux sessions; stale ids are pruned", () => {
  assert.throws(() => setAuto(byName.Client.sessionId, true, config), (e: any) => e.status === 403, "blocked folder");
  assert.throws(() => setAuto(byName.Switchboard.sessionId, true, config), (e: any) => e.status === 403, "the dispatcher");
  assert.throws(() => setAuto(byName.Waiting.sessionId, true, config), (e: any) => e.status === 409, "not in tmux");
  // A stale id (an ended session) left in the file is pruned by listAuto, not reported as armed.
  writeFileSync(path.join(fx.state, "auto-approve.json"), JSON.stringify({ "ended-9999-9999": Date.now() }));
  assert.ok(!listAuto(config).includes("ended-9999-9999"), "a stale id is pruned");
  writeFileSync(path.join(fx.state, "auto-approve.json"), "{}");
});

test("auto mode: an armed session's permission dialog is answered Yes once, logged; blocked/unarmed ones are left alone", async () => {
  const dialog = " Bash command\n   gh pr list\n Do you want to proceed?\n ❯ 1. Yes\n   2. No, tell Claude what to do (esc)\n";
  await withFakeTmux(async (log) => {
    await withExtraSession({ configDir: ".claude", name: "Vibe", cwd: fx.folders.a, tmux: "sb-claude-vibe:@8.%8", status: "waiting" }, async (id) => {
      setAuto(id, true, config);
      assert.ok(listAuto(config).includes(id));
      await autoApproveTick(config);
      assert.match(log(), /send-keys -t =sb-claude-vibe: -l 1$/m, "pressed 1 (Yes)");
      const pressed = log().split("send-keys").length;
      await autoApproveTick(config); // same dialog still on screen: pressed once, not again
      assert.equal(log().split("send-keys").length, pressed, "not pressed twice for the same dialog");
      const logged = readFileSync(path.join(fx.state, "auto-approve.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
      assert.deepEqual([logged.sessionId, logged.key, logged.tool], [id, "1", "Bash command"], "the approval is logged");
      setAuto(id, false, config);
      await autoApproveTick(config);
      assert.equal(log().split("send-keys").length, pressed, "nothing pressed once auto mode is off");
    });
  }, { "sb-claude-vibe": dialog });
});

test("auto mode: a dialog with no plain Yes is left for Vedran even when armed", async () => {
  await withFakeTmux(async (log) => {
    await withExtraSession({ configDir: ".claude", name: "Careful", cwd: fx.folders.a, tmux: "sb-claude-careful:@9.%9", status: "waiting" }, async (id) => {
      setAuto(id, true, config);
      await autoApproveTick(config);
      assert.ok(!/send-keys -t =sb-claude-careful:/.test(log()), "a 'don't ask again'-only dialog isn't auto-pressed");
      setAuto(id, false, config);
    });
  }, { "sb-claude-careful": " Edit file\n   big change\n Do you want to proceed?\n ❯ 1. Yes, and don't ask again this session\n   2. No\n" });
});

test("one session in two processes (a takeover and its original): the tmux one is the row, even when older", async () => {
  await withExtraSession({ configDir: ".claude", name: "Orig", cwd: fx.folders.a, sessionId: "dup-1111-2222", updatedAt: Date.now() }, async () => {
    await withExtraSession({ configDir: ".claude", name: "Copy", cwd: fx.folders.a, sessionId: "dup-1111-2222", tmux: "sb-claude-alpha-7:@7.%7", updatedAt: Date.now() - 60_000 }, async () => {
      const rows = listSessions(config).filter((s) => s.sessionId === "dup-1111-2222");
      assert.deepEqual(rows.map((r) => [r.name, r.tmux]), [["Copy", "sb-claude-alpha-7:@7.%7"]]);
    });
  });
});

test("asks on sessions: waiting / asking ones get options, blocked folders flagged, dispatcher never", () => {
  assert.deepEqual(byName.Waiting.ask?.options.map((o) => o.send), ["yes", "no"]);
  assert.equal(byName.Waiting.askBlocked, false);
  assert.ok(byName.Client.ask && byName.Client.askBlocked === true);
  assert.equal(byName.Compacted.ask, undefined);
  assert.equal(byName.Beta.ask, undefined, "working sessions aren't asking");
  assert.equal(byName.Switchboard.ask, undefined, "never for the dispatcher");
});

test("quick-reply guards: blocked folders, dispatcher, unknown keys", async () => {
  await assert.rejects(sayTo(byName.Client.sessionId, "yes", config, { quick: true }), /Quick replies are off/);
  await assert.rejects(pressKey(byName.Client.sessionId, "1", config), /Quick replies are off/);
  await assert.rejects(pressKey(byName.Switchboard.sessionId, "1", config), /doesn't run in tmux/);
  await assert.rejects(sayTo(byName.Switchboard.sessionId, "yes", config), /main chat/);
  await assert.rejects(pressKey(byName.Beta.sessionId, "rm -rf", config), /unknown key/);
  await assert.rejects(pressKey(byName.Waiting.sessionId, "1", config), /doesn't run in tmux/);
});

test("voice language: only English or Bosnian (BCMS); anything else is transcribed again", () => {
  assert.equal(rerunLanguage("english", { en: 0.98 }, "check the tests"), undefined);
  assert.equal(rerunLanguage("croatian", { hr: 0.9, bs: 0.05 }, "pitaj ga"), undefined);
  assert.equal(rerunLanguage("bosnian", { bs: 0.9 }, "pitaj ga"), undefined);
  assert.equal(rerunLanguage("russian", { ru: 0.6, sr: 0.2, bs: 0.1, en: 0.05 }, "Пиши"), "bs", "BCMS likelier than English → Bosnian");
  assert.equal(rerunLanguage("bulgarian", { bg: 0.7, en: 0.2, hr: 0.05 }, "x"), "en", "English likelier → English");
  assert.equal(rerunLanguage("russian", { ru: 0.999 }, "x"), "en", "no hint at all → English");
  assert.equal(rerunLanguage("serbian", { sr: 0.9 }, "Питај га"), "bs", "Serbian in Cyrillic → again in Latin");
  assert.equal(rerunLanguage("serbian", { sr: 0.9 }, "Pitaj ga"), undefined);
  assert.equal(toLatin("Питај Мирзу да ли је пилот спреман, Џеко."), "Pitaj Mirzu da li je pilot spreman, Džeko.");
  assert.equal(toLatin("check ABC-12 ok"), "check ABC-12 ok");
});

test("voice corrections: heard → meant, whole words, any case, longest first", () => {
  const fix = { "meer za": "Mirza", "meer za smith": "Mirzet", "pull": "PR" };
  assert.equal(applyCorrections("Ask Meer  Za about it", fix), "Ask Mirza about it");
  assert.equal(applyCorrections("ask meer za smith now", fix), "ask Mirzet now");
  assert.equal(applyCorrections("pull 123, but not pulled", fix), "PR 123, but not pulled");
  assert.equal(applyCorrections("unchanged", {}), "unchanged");
  assert.deepEqual(loadConfig().corrections, { "work tree": "worktree", "meer za": "Mirza" });
});

test("chat: tool calls become quiet rows, notices and replies know their session", () => {
  assert.deepEqual(toolRow("Bash", { command: "sb ls\necho" }), { name: "Bash", icon: "🔧", label: "$ sb ls", detail: "sb ls\necho" });
  assert.equal(toolRow("Bash", { command: `sb send "Zomb" "check it"` }).session, "Zomb");
  assert.equal(toolRow("SendMessage", { to: "Beta [3fa9c1]", message: "hi" }).label, "Message to Beta");
  assert.equal(toolRow("Read", { file_path: "/a/b/c.ts" }).label, "Read b/c.ts");
  assert.equal(toolRow("mcp__claude_ai_Linear__get_issue", { id: 1 }).label, "get_issue");
  assert.deepEqual(noticeLine('[Cross-session idle notice] "Misc", which you asked to be notified about, is idle now — it finished a turn at 19:15. Its harness reports: «Permission to rebuild». This is an automated notice.'),
    { session: "Misc", text: "Finished at 19:15: Permission to rebuild" });
  assert.equal(replySession("＋ KSP mod research (~/Projects/ksp) started"), "KSP mod research");
  assert.equal(replySession("→ Misc: asked it"), "Misc");
  assert.equal(replySession("All done."), undefined);
  const chat = dispatcherFeed(config).chat;
  assert.ok(chat.some((c) => c.role === "tool" && c.session === "Zomb" && c.tool?.icon === "💬"), "sb send row");
  assert.ok(chat.some((c) => c.role === "notice" && c.session === "Beta" && c.text.includes("Tests pass")), "notice from Beta");
  assert.ok(chat.some((c) => c.role === "switchboard" && c.session === "Beta"), "→ Beta reply");
});

// Three real "waiting on you" replies that showed no "?" (names and links swapped for placeholders).
const BACKLOG_PICK = `Both tickets are fixed on pilot, but I haven't moved them yet. You asked that I check with you directly before any status change, and a relayed request doesn't count.

**Move [ABC-1571](https://example.com/ABC-1571) and [ABC-1381](https://example.com/ABC-1381) from Backlog to Done?** It's a status change only: no comments and no other edits.

- **ABC-1571:** Swagger now marks two fields as nullable.
- **ABC-1381:** the test skips when its data is missing.`;
const BACKLOG_PICK_PROPOSED = "Both tickets are fixed on pilot, but I haven't moved them yet. You asked that I check with you directly before any ticket status change.\n\nProposed: ABC-1571 Backlog -> Done and ABC-1381 Backlog -> Done.";
const MISC = "The PR is open and the stack is back on the nightly build.\n\n**Decision for you:** should I drop `[UNVERIFIED]` from the ABC-1593 title? The bug reproduced on local.\n\n- **Not run:** the Playwright specs.\n- **Footer:** changing the commit means a force-push, so I left it. Say if you want it gone.";
const MISC_EARLIER = "The fix is ready in its worktree. I still need your own yes here before I touch the local stack: rebuilding it stops the other session's run.";
const PS_TOKENS = "I haven't created the ticket yet.\n\nThe Switchboard session says you approved option 2, but a decision passed along from another session isn't one I can treat as your sign-off. Reply **2** here and I'll file it straight away: QA project, In Progress, Low priority.";

test("asks: waiting on you without a final question (real examples)", () => {
  const sends = (t) => askFromText(t)?.options.map((o) => o.send);
  assert.deepEqual(sends(BACKLOG_PICK), ["yes", "no"], "Backlog pick: bold question mid-reply");
  assert.deepEqual(sends(BACKLOG_PICK_PROPOSED), ["yes", "no"], "Backlog pick: haven't moved them yet + Proposed:");
  assert.deepEqual(sends(MISC), ["yes", "no"], "Misc: Decision for you");
  assert.deepEqual(sends(MISC_EARLIER), ["yes", "no"], "Misc: I still need your own yes");
  assert.deepEqual(sends(PS_TOKENS), ["2"], "PS Tokens: Reply **2** here");
  assert.deepEqual(sends("Permission to Rebuild Local"), ["yes", "no"]);
  assert.deepEqual(sends("Done. Waiting for your go before I push."), ["yes", "no"]);
});

test("asks: reports that only mention approvals stay quiet", () => {
  assert.equal(waitingOnYou("PR is open. Tickets: untouched; I didn't comment on or move any. CI: I'll report when the checks finish."), false);
  assert.equal(waitingOnYou("I haven't pushed the docs yet; they go out with the next release."), false, "not-yet alone");
  assert.equal(waitingOnYou("This change doesn't need your approval, it's local only."), false);
  assert.equal(askFromText("You asked me to wait for approvals on tickets. All three are now Done, as you said."), undefined);
  assert.equal(askFromText("Fixed it. **Tests:** all green."), undefined);
});

test("access: this Mac, or an allowed Tailscale login through tailscale serve", async () => {
  const { checkAccess, sameOrigin } = await import("../src/access.ts");
  const req = (host: string, headers: Record<string, string> = {}, ip = "127.0.0.1") => ({ headers: { host, ...headers }, socket: { remoteAddress: ip } }) as any;
  const logins = ["me@example.com"];
  const ts = "mac.tail123.ts.net:8443";
  assert.deepEqual(checkAccess(req("127.0.0.1:8790"), 8790, []), { ok: true, remote: false, origin: "http://127.0.0.1:8790" });
  assert.equal(checkAccess(req("evil.example:8790"), 8790, logins).ok, false); // DNS rebinding
  assert.deepEqual(checkAccess(req("127.0.0.1:9000"), 8790, []), { ok: true, remote: false, origin: "http://127.0.0.1:9000" }); // ssh -L 9000:127.0.0.1:8790
  assert.equal(checkAccess(req("localhost:9000"), 8790, []).ok, true);
  assert.equal(checkAccess(req("127.0.0.1.evil.example:8790"), 8790, []).ok, false);
  assert.equal(checkAccess(req("127.0.0.1:8790", {}, "100.1.2.3"), 8790, logins).ok, false); // not via loopback
  assert.equal(checkAccess(req(ts), 8790, logins).ok, false); // no Tailscale identity (funnel or forged host)
  assert.equal(checkAccess(req(ts, { "tailscale-user-login": "other@example.com" }), 8790, logins).ok, false);
  assert.equal(checkAccess(req(ts, { "tailscale-user-login": "me@example.com" }), 8790, []).ok, false); // nobody allowed by default
  assert.equal(checkAccess(req(ts, { "tailscale-user-login": "Me@Example.com" }, "100.1.2.3"), 8790, logins).ok, false);
  const ok = checkAccess(req(ts, { "tailscale-user-login": "Me@Example.com" }), 8790, logins);
  assert.deepEqual(ok, { ok: true, remote: true, origin: "https://mac.tail123.ts.net:8443", login: "me@example.com" });
  if (!ok.ok) return;
  assert.equal(sameOrigin({ headers: { origin: "https://mac.tail123.ts.net:8443" } } as any, ok), true);
  assert.equal(sameOrigin({ headers: { origin: "http://127.0.0.1:8790" } } as any, ok), false);
  assert.equal(sameOrigin({ headers: { origin: "https://evil.example" } } as any, ok), false);
  assert.equal(checkAccess(req("mac.tail123.ts.net", { "tailscale-user-login": "me@example.com" }), 8790, logins).ok && true, true);
});

test("typeOnce: a retry with the same id after a lost response types nothing twice; a failed try can be retried", async () => {
  const { typeOnce } = await import("../src/server.ts");
  let typedCount = 0;
  const type = async () => { typedCount++; };
  const first = await typeOnce("msg-abc123", type);
  assert.deepEqual({ ...first, at: 0 }, { ok: true, at: 0 }); assert.ok(Math.abs(first.at - Date.now()) < 5000, "the Mac's time");
  assert.deepEqual(await typeOnce("msg-abc123", type), { ok: true, at: first.at, duplicate: true }, "the retry gets the first try's time");
  assert.equal(typedCount, 1);
  await assert.rejects(typeOnce("msg-fail01", async () => { throw new Error("dispatcher not running"); }));
  assert.equal((await typeOnce("msg-fail01", type)).duplicate, undefined, "failed first try isn't remembered");
  await typeOnce(undefined, type); await typeOnce(undefined, type);
  assert.equal(typedCount, 4, "no id (curl, sb say): always typed");
});

test("tool rows: Bash labels show the real command (no cd prefix, folder as .), or the call's description", () => {
  const cwd = `${home}/work/repo-ABC-12`;
  assert.equal(cleanCommand(`cd ${cwd}; git log --oneline -5`, cwd), "git log --oneline -5");
  assert.equal(cleanCommand(`cd ${cwd} && cd web && npm test`, cwd), "npm test");
  assert.equal(cleanCommand(`cd "${cwd}" && cat ${cwd}/src/a.ts`, cwd), "cat src/a.ts");
  assert.equal(cleanCommand(`ls ${home}/Projects`, ""), "ls ~/Projects");
  assert.equal(toolRow("Bash", { command: `cd ${cwd}; npm test`, description: "Run the unit tests" }, cwd).label, "Run the unit tests");
  assert.equal(toolRow("Bash", { command: `cd ${cwd}; npm test` }, cwd).label, "$ npm test");
});

test("display names: automatic names show the ticket or folder; given names stay", async () => {
  const { displayName } = await import("../src/sessions.ts");
  assert.equal(displayName("repo-abc-12-93", "/x/repo-ABC-12", true), "ABC-12");
  assert.equal(displayName("repo-ABC-12", "/x/repo-ABC-12", false), "ABC-12");
  assert.equal(displayName("client-notes-57", "/x/client-notes", true), "client-notes");
  assert.equal(displayName("repo-abc-15-7d", "/x/repo-ABC-15", true), "ABC-15", "hex suffix");
  assert.equal(displayName("Misc", "/x/repo", true), "Misc");
  assert.equal(displayName("repo", "/x/repo", false), "repo");
});

test("AskUserQuestion: a card in the chat with its answer; waiting on you while open (number keys)", () => {
  const one = askFromQuestion({ questions: [{ question: "Which fix?", header: "Fix", multiSelect: false, options: [{ label: "Patch it" }, { label: "Rewrite it", description: "bigger" }] }] })!;
  assert.deepEqual(one, { kind: "permission", picker: true, question: "Which fix?", options: [{ label: "1. Patch it", key: "1" }, { label: "2. Rewrite it", key: "2" }],
    questions: [{ question: "Which fix?", header: "Fix", options: [{ label: "Patch it" }, { label: "Rewrite it", description: "bigger" }] }] });
  const many = askFromQuestion({ questions: [{ question: "A?", options: [] }, { question: "B?", multiSelect: true, options: [{ label: "x" }] }] })!;
  assert.deepEqual([many.options, /2 questions/.test(many.note!), many.questions], [[], true, [{ question: "A?", options: [] }, { question: "B?", multiSelect: true, options: [{ label: "x" }] }]]);
  const s = byName["repo-abc-12-93"];
  assert.equal(s.display, "ABC-12");
  const chat = sessionChat(s.sessionId).chat;
  const cards = chat.filter((c) => c.role === "ask");
  assert.equal(cards.length, 2, "two AskUserQuestion cards");
  assert.deepEqual(cards[0].answers, { "Which branch?": "main" }, "answered one has its answer");
  assert.equal(cards[1].answers, undefined, "open one has none");
  assert.ok(!chat.some((c) => c.role === "tool" && c.tool?.name === "AskUserQuestion"), "no tool row for it");
  assert.deepEqual(s.ask?.options.map((o) => o.key), ["1", "2"], "open question → number keys");
  assert.equal(s.ask?.question, "Ship it now?");
});

test("typing into a session: straight into our tmux, any name (uppercase too); ended sessions say so", async () => {
  const { chmodSync, readFileSync: read } = await import("node:fs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-type-"));
  // A fake tmux that logs its arguments.
  const bin = path.join(dir, "bin"); mkdirSync(bin);
  const log = path.join(dir, "tmux.log");
  writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\n`); chmodSync(path.join(bin, "tmux"), 0o755);
  const oldPath = process.env.PATH; process.env.PATH = `${bin}:${oldPath}`;
  try {
    await sayTo(byName.Beta.sessionId, "lowercase", config);
    await sayTo(byName["repo-abc-12-93"].sessionId, "both 1", config);
    const typed = read(log, "utf8");
    assert.match(typed, /-f \S+ send-keys -t =sb-claude-beta: -l -- lowercase/);
    assert.match(typed, /-f \S+ send-keys -t =sb-claude-repo-ABC-12: -l -- both 1/, "typed into our tmux");
    assert.match(typed, /send-keys -t =sb-claude-repo-ABC-12: Enter/);
    await pressKey(byName["repo-abc-12-93"].sessionId, "1", config);
    assert.match(read(log, "utf8"), /send-keys -t =sb-claude-repo-ABC-12: -l 1/);
    await assert.rejects(sayTo("no-such-session", "hi", config), (e: any) => e.gone === true && /isn't running any more/.test(e.message));
  } finally { process.env.PATH = oldPath; }
});

test("quick keys: page names → tmux key names; nothing else is a key", async () => {
  const { tmuxKeyArgs } = await import("../src/dispatcher.ts");
  const map = Object.fromEntries(["esc", "enter", "up", "down", "left", "right", "space", "tab", "stab", "ctrlc", "bksp", "1", "5", "9", "y"].map((k) => [k, tmuxKeyArgs(k)]));
  assert.deepEqual(map, { esc: ["Escape"], enter: ["Enter"], up: ["Up"], down: ["Down"], left: ["Left"], right: ["Right"], space: ["Space"], tab: ["Tab"], stab: ["BTab"], ctrlc: ["C-c"], bksp: ["BSpace"],
    1: ["-l", "1"], 5: ["-l", "5"], 9: ["-l", "9"], y: ["-l", "y"] });
  for (const bad of ["C-c", "Escape", "constructor", "toString", "__proto__", "rm -rf", "", "10", "a"]) assert.throws(() => tmuxKeyArgs(bad), /unknown key/, bad);
});

/**
 * A fake tmux on PATH that logs its arguments; capture-pane answers for sb-claude-beta, and for each name in `screens`
 * with that text. Never the real server.
 */
async function withFakeTmux(fn: (log: () => string) => Promise<void>, screens: Record<string, string> = {}) {
  const { chmodSync, readFileSync: read, rmSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-tmux-")), bin = path.join(dir, "bin"), log = path.join(dir, "tmux.log");
  mkdirSync(bin); writeFileSync(log, "");
  const extra = Object.entries(screens).map(([name, text], i) => (writeFileSync(path.join(dir, `screen${i}`), text), `  *capture-pane*=${name}:*) cat ${path.join(dir, `screen${i}`)} ;;\n`)).join("");
  writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\necho "$@" >> ${log}\ncase "$*" in\n  *capture-pane*=sb-claude-beta:*) printf '\\033[1;31mred\\033[0m <b>&amp;\\n\\n\\n' ;;\n${extra}  *capture-pane*) exit 1 ;;\nesac\n`);
  chmodSync(path.join(bin, "tmux"), 0o755);
  const oldPath = process.env.PATH; process.env.PATH = `${bin}:${oldPath}`;
  try { await fn(() => read(log, "utf8")); } finally { process.env.PATH = oldPath; }
}

test("quick keys: pressed in the session's own tmux; guards kept (blocked, dispatcher, not in tmux, unknown)", async () => {
  await withFakeTmux(async (log) => {
    const OWN = `-L ${TEST_SOCKET} -f ${path.join(import.meta.dirname, "..", "tmux.conf")}`;
    for (const k of ["up", "down", "left", "right", "space", "tab", "stab", "ctrlc", "esc", "enter", "3", "7"]) await pressKey(byName.Beta.sessionId, k, config);
    const lines = log().trim().split("\n");
    assert.deepEqual(lines, ["Up", "Down", "Left", "Right", "Space", "Tab", "BTab", "C-c", "Escape", "Enter", "-l 3", "-l 7"].map((k) => `${OWN} send-keys -t =sb-claude-beta: ${k}`));
    await assert.rejects(pressKey(byName.Client.sessionId, "ctrlc", config), /Quick replies are off/);
    await assert.rejects(pressKey(byName.Switchboard.sessionId, "esc", config), /doesn't run in tmux/);
    await assert.rejects(pressKey(byName.Waiting.sessionId, "stab", config), /doesn't run in tmux/);
    await assert.rejects(pressKey(byName.Beta.sessionId, "C-c", config), /unknown key/);
    await assert.rejects(pressKey("no-such-session", "esc", config), (e: any) => e.gone === true);
    assert.equal(log().trim().split("\n").length, lines.length, "no refused key reached tmux");
  });
});

test("terminal view: capture-pane -e of the session's pane; refused for blocked folders without touching tmux", async () => {
  const { sessionScreen } = await import("../src/dispatcher.ts");
  await withFakeTmux(async (log) => {
    assert.deepEqual(sessionScreen(byName.Beta.sessionId, config), { screen: "\x1b[1;31mred\x1b[0m <b>&amp;" }, "colours kept, trailing blank lines trimmed");
    assert.match(log(), /^-L \S+ -f \S+ capture-pane -e -p -t =sb-claude-beta:$/m);
    assert.throws(() => sessionScreen(byName.Client.sessionId, config), (e: any) => e.status === 403 && e.blocked === true && /off for this folder \(blocked\)/.test(e.message));
    assert.throws(() => sessionScreen(byName.Switchboard.sessionId, config), (e: any) => e.status === 403);
    assert.throws(() => sessionScreen(byName.Waiting.sessionId, config), (e: any) => e.status === 409 && /doesn't run in tmux/.test(e.message));
    assert.throws(() => sessionScreen(byName.Zomb.sessionId, config), (e: any) => e.gone === true, "pane gone");
    assert.throws(() => sessionScreen("no-such-session", config), (e: any) => e.gone === true);
    assert.doesNotMatch(log(), /client/, "the blocked session's pane was never captured");
  });
});

test("shell commands and /commands you typed show as your own lines, with their output", () => {
  const chat = sessionChat(byName["repo-abc-12-93"].sessionId).chat.filter((c) => c.role === "shell");
  assert.deepEqual(chat.map((c) => [c.text, c.output]), [["! ls src", "a.ts\nb.ts"], ["/rename Ticket work", "Session renamed"]]);
});

test("a message typed while the session was busy (taken in mid-turn) shows as your own line, once; task notifications don't", async () => {
  const { readChat } = await import("../src/dispatcher.ts");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-queued-")), file = path.join(dir, "t.jsonl"), t0 = Date.parse("2026-11-02T15:02:00Z");
  const at = (s: number) => new Date(t0 + s * 1000).toISOString();
  const attach = (uuid: string, s: number, prompt: string, kind = "human") => ({ type: "attachment", uuid, timestamp: at(s),
    attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind }, humanTurn: kind === "human" } });
  const text = "also the input is cut off at the bottom\n[image: /tmp/x.png]";
  writeFileSync(file, [
    { type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: "fix the picker for Sam" } },
    { type: "queue-operation", operation: "enqueue", timestamp: at(10), content: text },
    attach("q1", 11, text),
    attach("q2", 12, "<task-notification><task-id>a1</task-id><status>completed</status></task-notification>", "task"),
    { type: "assistant", uuid: "a1", timestamp: at(20), message: { role: "assistant", content: [{ type: "text", text: "Found it." }] } },
    attach("q3", 30, "and the same again later"),
    { type: "user", uuid: "u2", timestamp: at(31), message: { role: "user", content: "and the same again later" } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const you = readChat(file).chat.filter((c) => c.role === "you");
  assert.deepEqual(you.map((c) => [c.id, c.text, c.queued]), [["u1", "fix the picker for Sam", undefined], ["q1", text, true], ["q3", "and the same again later", undefined]]);
});

test("a prompt a hook blocked (context guard) becomes a 'blocked' line with the prompt and the reason", async () => {
  const { readChat } = await import("../src/dispatcher.ts");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-blocked-")), file = path.join(dir, "t.jsonl"), at = (s: number) => new Date(Date.parse("2026-11-18T16:24:00Z") + s * 1000).toISOString();
  const reason = "Context guard: this session is ~412k tokens and has been idle 2.3 h, so the cache expired.\nTo continue anyway, send the prompt again (it goes through the second time).";
  // The shape Claude Code 2.1.316 writes (captured 2026-11-18 with a block-once hook).
  writeFileSync(file, [{ type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: "fix it for Sam" } },
    { type: "system", subtype: "informational", uuid: "b1", timestamp: at(60), isMeta: false, level: "warning", preventContinuation: true,
      content: `UserPromptSubmit operation blocked by hook:\n${reason}\n\nOriginal prompt: and the tests\ntoo`,
      promptSubmitEnding: { ending: { kind: "blocked_by_hook", reason }, promptKept: false } },
    { type: "system", subtype: "informational", uuid: "s2", timestamp: at(61), content: "something else" },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  assert.deepEqual(readChat(file).chat.map((c) => [c.role, c.text, c.reason]), [["you", "fix it for Sam", undefined], ["blocked", "and the tests\ntoo", reason]]);
});

test("the summary written after a /compact isn't shown as your message", async () => {
  const { readChat } = await import("../src/dispatcher.ts");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-compact-")), file = path.join(dir, "t.jsonl"), at = (s: number) => new Date(Date.parse("2026-11-04T15:00:00Z") + s * 1000).toISOString();
  writeFileSync(file, [{ type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: "fix it for Sam" } },
    { type: "assistant", uuid: "a1", timestamp: at(3), message: { role: "assistant", content: [{ type: "text", text: "Fixed." }] } },
    { type: "system", subtype: "compact_boundary", uuid: "c0", timestamp: at(60) },
    { type: "user", uuid: "c1", timestamp: at(61), isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued from a previous conversation…" } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  assert.deepEqual(readChat(file).chat.map((c) => [c.role, c.text]), [["you", "fix it for Sam"], ["switchboard", "Fixed."]]);
});

test("chat survives a screenshot in the transcript: one huge line doesn't push every message out of the tail", async () => {
  const { readChat } = await import("../src/dispatcher.ts");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-bigline-")), file = path.join(dir, "t.jsonl"), at = (s: number) => new Date(Date.parse("2026-11-02T15:00:00Z") + s * 1000).toISOString();
  const image = { type: "user", uuid: "img", timestamp: at(2), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_r", content: [{ type: "image", source: { type: "base64", data: "A".repeat(700 * 1024) } }] }] } };
  writeFileSync(file, [{ type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: "here's a screenshot for Mirza" } }, image,
    { type: "assistant", uuid: "a1", timestamp: at(3), message: { role: "assistant", content: [{ type: "text", text: "I see it." }] } }].map((x) => JSON.stringify(x)).join("\n") + "\n");
  assert.deepEqual(readChat(file).chat.map((c) => c.role), ["you", "switchboard"]);
});

test("spawn without Pocket: our own tmux, through a login shell, name sb-<profile>-<folder>, prompt quoted safely", async () => {
  const { chmodSync, readFileSync: read, rmSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  assert.equal(OWN_TMUX[1], TEST_SOCKET, "tests run on their own tmux server");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-spawn-")), bin = path.join(dir, "bin"), log = path.join(dir, "claude.log");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nfor a in "$@"; do echo "[$a]"; done > ${log}\necho "cfg=$CLAUDE_CONFIG_DIR" >> ${log}\nsleep 20\n`);
  chmodSync(path.join(bin, "claude"), 0o755);
  const oldPath = process.env.PATH, oldShell = process.env.SHELL;
  process.env.SWITCHBOARD_CLAUDE_BIN = path.join(bin, "claude"); process.env.SHELL = "/bin/sh";
  try {
    const r = await spawnSession({ cwd: "~/Projects/alpha", name: "Try it", prompt: "say $(whoami) and 'hi'" }, { ...config, backend: "tmux" });
    assert.equal(r.backend, "tmux");
    assert.match(r.attach, /^sb attach sb-claude-alpha$/);
    for (let i = 0; i < 40 && !existsSync(log); i++) await new Promise((res) => setTimeout(res, 100));
    const args = read(log, "utf8");
    assert.match(args, /\[-n\]\n\[Try it\]/);
    assert.match(args, /\[--\]\n\[say \$\(whoami\) and 'hi'\]/, "the prompt arrives as written, nothing expanded");
    execFileSync("tmux", [...OWN_TMUX, "has-session", "-t", "=sb-claude-alpha:"]);
    // No first prompt: it starts idle, with no "--" and nothing after --add-dir's folder.
    rmSync(log, { force: true });
    const idle = await spawnSession({ cwd: "~/Projects/alpha", name: "Idle one", prompt: "  " }, { ...config, backend: "tmux" });
    assert.match(idle.attach, /^sb attach sb-claude-alpha-2$/);
    for (let i = 0; i < 40 && !existsSync(log); i++) await new Promise((res) => setTimeout(res, 100));
    const idleArgs = read(log, "utf8");
    assert.match(idleArgs, /\[-n\]\n\[Idle one\]\n\[--add-dir\]\n\[[^\]]+uploads\]\ncfg=/);
  } finally {
    delete process.env.SWITCHBOARD_CLAUDE_BIN; process.env.SHELL = oldShell;
  }
});

after(async () => {
  const { execFileSync } = await import("node:child_process");
  try { execFileSync("tmux", ["-L", TEST_SOCKET, "kill-server"], { stdio: "ignore" }); } catch {}
});

test("running agents: foreground until its result, background until its finish notice; read incrementally", async () => {
  const { runningAgents } = await import("../src/agents.ts");
  const { appendFileSync } = await import("node:fs");
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "sb-ag-")), "t.jsonl");
  const ts = new Date().toISOString();
  const line = (o: object) => appendFileSync(file, JSON.stringify({ timestamp: ts, ...o }) + "\n");
  const use = (id: string, description: string) => line({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Agent", input: { description, prompt: "p" } }] } });
  const result = (id: string, r?: object) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, ...(r ? { toolUseResult: r } : {}) });
  const notice = (taskId: string, status: string) => line({ type: "attachment", attachment: { type: "queued_command", prompt: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>${status}</status>\n</task-notification>` } });
  use("t1", "Search the logs"); use("t2", "Build the terminal view"); use("t3", "Quick look");
  writeFileSync(file + ".x", ""); // nothing
  assert.deepEqual(runningAgents(file).map((a) => a.description), ["Search the logs", "Build the terminal view", "Quick look"], "three in flight");
  result("t1", { isAsync: true, status: "async_launched", agentId: "a1", description: "Search the logs" });
  result("t2", { isAsync: true, status: "async_launched", agentId: "a2", description: "Build the terminal view" });
  result("t3"); // a foreground agent that finished
  assert.deepEqual(runningAgents(file).map((a) => [a.id, a.background]), [["a1", true], ["a2", true]]);
  notice("a1", "completed");
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", content: "<task-notification><task-id>a2</task-id><status>completed</status>" }] } }); // quoted in a tool output: not a notice
  assert.deepEqual(runningAgents(file).map((a) => a.id), ["a2"], "a1 done; a2 still running");
  line({ type: "user", message: { role: "user", content: "<task-notification>\n<task-id>a2</task-id>\n<status>completed</status>" } });
  assert.deepEqual(runningAgents(file), [], "all done");
  assert.deepEqual(runningAgents(path.join(os.tmpdir(), "missing.jsonl")), []);
});

/** A live registry entry for one test only (this process's pid, so it counts as alive); removed afterwards. */
async function withExtraSession(entry: { configDir: string; name: string; cwd: string; tmux?: string; kind?: string; status?: string; sessionId?: string; updatedAt?: number; pid?: number; procStart?: string; startedAt?: number }, fn: (id: string) => Promise<void>) {
  const { rmSync } = await import("node:fs");
  const file = path.join(home, entry.configDir, "sessions", `${entry.name}.json`), sessionId = entry.sessionId ?? `${entry.name.toLowerCase()}-1111-2222`;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ pid: entry.pid ?? process.pid, procStart: entry.procStart, startedAt: entry.startedAt, sessionId, cwd: entry.cwd, kind: entry.kind ?? "interactive", name: entry.name, status: entry.status ?? "idle", tmux: entry.tmux, updatedAt: entry.updatedAt ?? Date.now() }));
  try { await fn(sessionId); } finally { rmSync(file, { force: true }); }
}

/** A fake `claude` (SWITCHBOARD_CLAUDE_BIN) that writes its arguments and CLAUDE_CONFIG_DIR to a log, then waits. */
async function withFakeClaude(fn: (log: () => string) => Promise<void>) {
  const { chmodSync, readFileSync: read, rmSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-claude-")), bin = path.join(dir, "claude"), log = path.join(dir, "claude.log");
  writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do echo "[$a]"; done > ${log}\necho "cfg=$CLAUDE_CONFIG_DIR" >> ${log}\nsleep 20\n`);
  chmodSync(bin, 0o755);
  const oldShell = process.env.SHELL;
  process.env.SWITCHBOARD_CLAUDE_BIN = bin; process.env.SHELL = "/bin/sh";
  try { await fn(() => (existsSync(log) ? read(log, "utf8") : "")); }
  finally { delete process.env.SWITCHBOARD_CLAUDE_BIN; process.env.SHELL = oldShell; }
}
const waitFor = async (cond: () => boolean) => { for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 100)); };

test("new session folders: recent first (live + spawned), then project folders; deduped; blocked and the dispatcher never listed", async () => {
  const { listFolders } = await import("../src/actions.ts");
  const { appendFileSync } = await import("node:fs");
  mkdirSync(path.join(home, "WebstormProjects", "web-one"), { recursive: true });
  mkdirSync(path.join(home, "Projects", ".hidden"), { recursive: true });
  writeFileSync(path.join(home, "Projects", "notes.txt"), "not a folder");
  appendFileSync(path.join(fx.state, "spawned.jsonl"), JSON.stringify({ name: "x", cwd: fx.folders.client, at: Date.now() }) + "\n");
  const folders = listFolders(config), paths = folders.map((f) => f.path);
  const recent = folders.filter((f) => f.recent).map((f) => f.path);
  assert.deepEqual([...recent].sort(), [fx.folders.a, fx.folders.b, fx.folders.game, fx.folders.ticket].sort(), "live sessions' folders are recent");
  assert.ok(folders.findIndex((f) => !f.recent) >= recent.length, "recent ones come first");
  assert.ok(paths.includes(path.join(home, "WebstormProjects", "web-one")), "children of WebstormProjects");
  assert.equal(new Set(paths).size, paths.length, "no duplicates (alpha is live and a child of ~/Projects)");
  assert.ok(!paths.some((p) => /client-x|\.hidden|notes\.txt|dispatcher/.test(p)), "no blocked, hidden, file or dispatcher entries");
  assert.equal(folders.find((f) => f.path === fx.folders.a)?.label, "~/Projects/alpha");
});

test("new session from the page: spawnSession's guards answer (blocked, prompt, limit); no name → the folder's, made unique", async () => {
  const { startFromPage } = await import("../src/actions.ts");
  const refused = (re: RegExp) => (e: any) => e.status === 400 && re.test(e.message);
  await assert.rejects(startFromPage({ cwd: fx.folders.client, prompt: "p" }, config), refused(/BLOCKED/));
  await assert.rejects(startFromPage({ cwd: fx.folders.a, prompt: "  " }, config), refused(/A prompt is required for a claude --bg/));
  await assert.rejects(startFromPage({ cwd: "", prompt: "p" }, config), refused(/Pick a folder/));
  await assert.rejects(startFromPage({ cwd: fx.folders.a, prompt: "p" }, { ...config, maxLiveSpawned: 0 }), refused(/LIMIT/));
  await assert.rejects(startFromPage({ cwd: fx.folders.a, name: "Beta", prompt: "p" }, config), refused(/already called "Beta"/));
  mkdirSync(path.join(home, "Projects", "Waiting"), { recursive: true });
  await withFakeClaude(async (log) => {
    const r = await startFromPage({ cwd: path.join(home, "Projects", "Waiting"), name: " ", prompt: "check ABC-12 for Sam" }, { ...config, backend: "tmux" });
    assert.equal(r.name, "Waiting-2", "a live session is already called Waiting");
    await waitFor(() => /check ABC-12/.test(log()));
    assert.match(log(), /\[-n\]\n\[Waiting-2\]/);
    assert.match(log(), /\[--\]\n\[check ABC-12 for Sam\]/);
  });
});

test("personal profile: the folder decides (~/Personal → personal), --profile only checks; blocked first; listed in ＋ New", async () => {
  const { checkProfile } = await import("../src/config.ts");
  const { listFolders, startFromPage } = await import("../src/actions.ts");
  const { execFileSync } = await import("node:child_process");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const cfg = { ...config, backend: "tmux" as const, profiles: { ...config.profiles, "~/Personal": "personal" }, configDirs: { ...config.configDirs, personal: "~/.claude-personal" } };
  const mods = path.join(home, "Personal", "oblivion");
  mkdirSync(mods, { recursive: true });
  assert.equal(checkProfile(mods, "personal", cfg), "personal");
  assert.equal(checkProfile(mods, undefined, cfg), "personal", "no --profile: the folder's");
  assert.equal(checkProfile(fx.folders.a, "claude", cfg), "claude");
  assert.throws(() => checkProfile(fx.folders.a, "personal", cfg), /PROFILE: .*alpha runs on profile "claude", not "personal"\. personal sessions go in ~\/Personal/);
  assert.throws(() => checkProfile(fx.folders.game, "personal", cfg), /runs on profile "game"/);
  assert.throws(() => checkProfile(mods, "claude", cfg), /runs on profile "personal", not "claude"/, "work never lands in ~/Personal either");
  assert.throws(() => checkProfile(mods, "nope", cfg), /Unknown profile "nope"/);
  // Blocked (client) folders are refused before the profile is even looked at, on every profile.
  await assert.rejects(spawnSession({ cwd: fx.folders.client, name: "x", profile: "personal" }, cfg), /BLOCKED/);
  await assert.rejects(spawnSession({ cwd: fx.folders.a, name: "x", profile: "personal" }, cfg), /PROFILE/);
  await assert.rejects(startFromPage({ cwd: fx.folders.a, profile: "personal" }, cfg), (e: any) => e.status === 400 && /PROFILE/.test(e.message));
  await withFakeClaude(async (log) => {
    const r = await spawnSession({ cwd: "~/Personal/oblivion", name: "Mods", profile: "personal" }, cfg);
    assert.equal(r.profile, "personal");
    assert.equal(r.attach, "sb attach sb-personal-oblivion");
    await waitFor(() => /cfg=/.test(log()));
    assert.match(log(), new RegExp(`cfg=${home}/\\.claude-personal$`, "m"), "runs with the personal CLAUDE_CONFIG_DIR");
  });
  try { execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", "=sb-personal-oblivion:"], { stdio: "ignore" }); } catch {}
  const folders = listFolders(cfg), of = (p: string) => folders.find((f) => f.path === p)?.profile;
  assert.equal(of(path.join(home, "Personal")), "personal", "~/Personal itself is offered");
  assert.equal(of(mods), "personal");
  assert.equal(of(fx.folders.a), "claude");
  assert.equal(of(fx.folders.game), "game");
  assert.ok(!folders.some((f) => /client-x/.test(f.path)));
});

test("local model: status from /v1/models; spawn --local runs localModel.command in our own tmux, refused when off or down", async () => {
  const http = await import("node:http");
  const { chmodSync, readFileSync: read, rmSync } = await import("node:fs");
  const { localStatus } = await import("../src/local.ts");
  const srv = http.createServer((req, res) => {
    if (req.url === "/locked/v1/models") { res.writeHead(401); res.end(); return; } // llama-server with --api-key
    res.writeHead(req.url === "/v1/models" ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "gemma-test" }] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-local-")), bin = path.join(dir, "claude-local"), log = path.join(dir, "local.log");
  writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do echo "[$a]"; done > ${log}\nsleep 20\n`);
  chmodSync(bin, 0o755);
  const oldShell = process.env.SHELL; process.env.SHELL = "/bin/sh";
  try {
    assert.deepEqual(await localStatus({ ...config, localModel: { command: "", url: "" } }), { configured: false, up: false });
    const up = { ...config, backend: "bg" as const, localModel: { command: bin, url: url + "/", startHint: "Start it on the PC." } };
    assert.deepEqual(await localStatus(up), { configured: true, up: true, model: "gemma-test", chatUrl: url, startHint: "Start it on the PC." });
    const locked = await localStatus({ ...config, localModel: { command: bin, url: url + "/locked" } });
    assert.equal(locked.up, true, "a password (401) still means it's up"); assert.equal(locked.model, undefined);
    await assert.rejects(spawnSession({ cwd: fx.folders.a, name: "L", prompt: "p", local: true }, { ...config, localModel: { command: "", url: "" } }), /No local model set up/);
    const down = { ...up, localModel: { ...up.localModel, url: "http://127.0.0.1:9" } };
    await assert.rejects(spawnSession({ cwd: fx.folders.a, name: "L", prompt: "p", local: true }, down), /isn't answering at http:\/\/127\.0\.0\.1:9 .*Start it on the PC\./);
    await assert.rejects(spawnSession({ cwd: fx.folders.client, name: "L", prompt: "p", local: true }, up), /BLOCKED/, "the usual guards still apply");
    // backend "bg" on purpose: a local session always goes to our own tmux.
    const r = await spawnSession({ cwd: fx.folders.a, name: "Llama run", prompt: "check $(disk) 'space'", local: true }, up);
    assert.equal(r.backend, "tmux"); assert.equal(r.local, true); assert.match(r.attach, /^sb attach sb-claude-/);
    await waitFor(() => existsSync(log) && /check/.test(read(log, "utf8")));
    assert.match(read(log, "utf8"), /\[-n\]\n\[Llama run\]\n\[--add-dir\]\n.*\n\[--\]\n\[check \$\(disk\) 'space'\]/, "same arguments as claude, prompt as written");
    const last = read(path.join(fx.state, "spawned.jsonl"), "utf8").trim().split("\n").pop()!;
    assert.equal(JSON.parse(last).local, true);
  } finally { process.env.SHELL = oldShell; srv.close(); }
});

test("rename: types /rename <name> into its tmux; refused when blocked, not in tmux, empty, the dispatcher or gone", async () => {
  const { renameSession } = await import("../src/actions.ts");
  await withFakeTmux(async (log) => {
    assert.deepEqual(await renameSession(byName.Beta.sessionId, "  Sam's\nrun $(x)  ", config), { name: "Sam's run $(x)" });
    assert.match(log(), /-f \S+ send-keys -t =sb-claude-beta: -l -- \/rename Sam's run \$\(x\)\n/, "typed literally, newline flattened");
    assert.match(log(), /send-keys -t =sb-claude-beta: Enter/);
    const before = log();
    await assert.rejects(renameSession(byName.Client.sessionId, "x", config), (e: any) => e.status === 403 && e.blocked === true);
    await assert.rejects(renameSession(byName.Compacted.sessionId, "x", config), (e: any) => e.status === 409 && /doesn't run in tmux/.test(e.message));
    await assert.rejects(renameSession(byName.Beta.sessionId, " \n ", config), (e: any) => e.status === 400);
    await assert.rejects(renameSession(byName.Switchboard.sessionId, "x", config), (e: any) => e.status === 403);
    await assert.rejects(renameSession("no-such-session", "x", config), (e: any) => e.gone === true);
    assert.equal(log(), before, "nothing refused reached tmux");
  });
});

test("end: kill-session only for sb-* (our socket); anything else refused before tmux", async () => {
  const { endSession, ENDABLE } = await import("../src/actions.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  for (const ok of ["sb-claude-alpha", "sb-claude-repo-ABC-12"]) assert.ok(ENDABLE.test(ok), ok);
  for (const bad of ["switchboard", "work", "sb-", "pk-claude-beta", "sb-x;rm", "sb-a b", "xsb-a", "-L"]) assert.ok(!ENDABLE.test(bad), bad);
  await withFakeTmux(async (log) => {
    assert.deepEqual(endSession(byName.Beta.sessionId, config), { ended: "sb-claude-beta" });
    assert.match(log(), /^-L \S+ -f \S+ kill-session -t =sb-claude-beta:$/m);
    await withExtraSession({ configDir: ".claude", name: "Mirza", cwd: fx.folders.a, tmux: "sb-claude-alpha:@1.%1" }, async (id) => {
      assert.deepEqual(endSession(id, config), { ended: "sb-claude-alpha" });
      assert.ok(log().includes(`${OWN_TMUX.join(" ")} kill-session -t =sb-claude-alpha:`), "our own socket");
    });
    const before = log();
    await withExtraSession({ configDir: ".claude", name: "Other", cwd: fx.folders.a, tmux: "work:@1.%1" }, async (id) => {
      assert.throws(() => endSession(id, config), (e: any) => e.status === 403 && /isn't a Switchboard/.test(e.message));
    });
    assert.throws(() => endSession(byName.Compacted.sessionId, config), (e: any) => e.status === 409);
    assert.throws(() => endSession(byName.Switchboard.sessionId, config), (e: any) => e.status === 403);
    assert.throws(() => endSession("no-such-session", config), (e: any) => e.gone === true);
    assert.equal(log(), before, "nothing refused reached tmux");
  });
});

test("end: also closes the claude in a plain terminal (alone, or the original of a takeover); never a process that isn't it", async () => {
  const { endSession } = await import("../src/actions.ts");
  const { spawn, execFileSync } = await import("node:child_process");
  const fake = () => {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    const exited = new Promise<string | null>((r) => child.on("exit", (_code, signal) => r(signal)));
    const procStart = execFileSync("ps", ["-o", "lstart=", "-p", String(child.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
    return { child, exited, pid: child.pid!, procStart };
  };
  const a = fake(), b = fake(), c = fake();
  try {
    await withFakeTmux(async (log) => {
      await withExtraSession({ configDir: ".claude", name: "Plain", cwd: fx.folders.a, pid: a.pid, procStart: a.procStart }, async (id) => {
        assert.deepEqual(endSession(id, config), { ended: "Plain" });
        assert.equal(await a.exited, "SIGTERM");
      });
      await withExtraSession({ configDir: ".claude", name: "First", cwd: fx.folders.a, sessionId: "twice-1111-2222", pid: b.pid, procStart: b.procStart }, async (id) => {
        await withExtraSession({ configDir: ".claude", name: "Taken", cwd: fx.folders.a, sessionId: id, tmux: "sb-claude-alpha:@1.%1" }, async () => {
          assert.deepEqual(endSession(id, config), { ended: "sb-claude-alpha" });
          assert.match(log(), /kill-session -t =sb-claude-alpha:/);
          assert.equal(await b.exited, "SIGTERM", "the original too, or the row comes back as Take over");
        });
      });
      // The pid now belongs to something else (its start time differs): never signalled, and it says so.
      await withExtraSession({ configDir: ".claude", name: "Reused", cwd: fx.folders.a, sessionId: "reused-1111-2222", pid: c.pid, procStart: "Mon Jan  5 10:00:00 2026" }, async (id) => {
        assert.throws(() => endSession(id, config), (e: any) => e.status === 409 && /own terminal/.test(e.message));
        await withExtraSession({ configDir: ".claude", name: "Copy", cwd: fx.folders.a, sessionId: id, tmux: "sb-claude-alpha:@1.%1" }, async () => {
          assert.deepEqual(endSession(id, config), { ended: "sb-claude-alpha", left: 1 });
        });
        assert.equal(c.child.exitCode ?? c.child.signalCode, null, "still running");
      });
      await withExtraSession({ configDir: ".claude", name: "Bg", cwd: fx.folders.a, kind: "bg" }, async (id) => {
        assert.throws(() => endSession(id, config), (e: any) => e.status === 409 && /background/.test(e.message));
      });
    });
  } finally { for (const p of [a, b, c]) p.child.kill("SIGKILL"); }
});

test("take over: claude --resume <id> in our tmux, in its folder, with its profile's config dir; refused when blocked or already in tmux", async () => {
  const { takeOver } = await import("../src/actions.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const { execFileSync } = await import("node:child_process");
  assert.throws(() => takeOver(byName.Client.sessionId, config), (e: any) => e.status === 403 && e.blocked === true && /BLOCKED/.test(e.message));
  assert.throws(() => takeOver(byName.Beta.sessionId, config), (e: any) => e.status === 409 && /already runs in tmux/.test(e.message));
  assert.throws(() => takeOver(byName.Switchboard.sessionId, config), (e: any) => e.status === 403);
  await withExtraSession({ configDir: ".claude", name: "Bg", cwd: fx.folders.a, kind: "bg" }, async (id) => {
    assert.throws(() => takeOver(id, config), (e: any) => e.status === 409 && /background/.test(e.message));
  });
  await withExtraSession({ configDir: ".claude", name: "Hidden", cwd: fx.folders.client }, async (id) => {
    assert.throws(() => takeOver(id, config), (e: any) => e.blocked === true, "blocked even when not in tmux");
  });
  await withFakeClaude(async (log) => {
    const r = takeOver(byName.Compacted.sessionId, config);
    assert.match(r.tmux, /^sb-claude-alpha(-\d+)?$/);
    await waitFor(() => /--resume/.test(log()));
    assert.match(log(), /^\[--resume\]\n\[compacted-0000-0000\]\n\[--add-dir\]\n\[[^\]]+\/uploads\]\ncfg=$/m, "default profile: no CLAUDE_CONFIG_DIR");
    const cwd = execFileSync("tmux", [...OWN_TMUX, "display-message", "-p", "-t", `=${r.tmux}:`, "#{pane_current_path}"], { encoding: "utf8" }).trim();
    assert.equal(cwd, fx.folders.a, "started in the session's folder");
    const logged = readFileSync(path.join(fx.state, "spawned.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    assert.deepEqual([logged.takeover, logged.attach], ["compacted-0000-0000", `sb attach ${r.tmux}`], "logged, so a trust prompt shows as a Trust it row");
    assert.throws(() => takeOver(byName.Compacted.sessionId, config), (e: any) => e.status === 409 && /already being taken over/.test(e.message), "no second copy while the first starts");
    assert.equal(listSessions(config).find((s) => s.name === "Compacted")?.spawnedBy, undefined, "a takeover didn't start it");
    execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", `=${r.tmux}:`]);
  });
  await withExtraSession({ configDir: ".claude-game", name: "Loot", cwd: fx.folders.game }, async (id) => {
    // Its transcript sits in another project folder (the session changed directory): still a conversation to resume.
    const moved = path.join(home, ".claude-game", "projects", "-elsewhere");
    mkdirSync(moved, { recursive: true });
    writeFileSync(path.join(moved, `${id}.jsonl`), "{}\n");
    await withFakeClaude(async (log) => {
      const r = takeOver(id, config);
      assert.match(r.tmux, /^sb-game-zomb/);
      await waitFor(() => /cfg=/.test(log()));
      assert.match(log(), new RegExp(`\\[--resume\\]\\n\\[${id}\\][\\s\\S]*cfg=${home}/\\.claude-game$`, "m"), "game profile's config dir");
    });
  });
});

test("take over a session nobody typed into yet: started fresh under the same id (--resume would exit: no conversation), and its row becomes the tmux one", async () => {
  const { takeOver } = await import("../src/actions.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const { execFileSync } = await import("node:child_process");
  await withExtraSession({ configDir: ".claude", name: "Untouched", cwd: fx.folders.a }, async (id) => {
    await withFakeClaude(async (log) => {
      const r = takeOver(id, config);
      try {
        await waitFor(() => /cfg=/.test(log()));
        assert.match(log(), new RegExp(`^\\[--session-id\\]\\n\\[${id}\\]\\n\\[-n\\]\\n\\[Untouched\\]\\n\\[--add-dir\\]`));
        assert.doesNotMatch(log(), /--resume/);
        // What Claude Code registers once the startup prompts are answered: the same id, now in tmux.
        await withExtraSession({ configDir: ".claude", name: "Untouched copy", cwd: fx.folders.a, sessionId: id, tmux: `${r.tmux}:@1.%1` }, async () => {
          assert.deepEqual(listSessions(config).filter((s) => s.sessionId === id).map((s) => s.tmux), [`${r.tmux}:@1.%1`], "one row, typeable");
        });
      } finally { try { execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", `=${r.tmux}:`], { stdio: "ignore" }); } catch {} }
    });
  });
});

test("changes: git status of the session's folder, one file's diff (untracked = all new); only listed paths; blocked refused before git", async () => {
  const { sessionChanges, sessionDiff, parseStatus, MAX_DIFF } = await import("../src/changes.ts");
  const { makeRepo } = await import("./fixtures.ts");
  const { chmodSync, readFileSync: read, rmSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  makeRepo(fx.folders.b);
  const ch = sessionChanges(byName.Beta.sessionId, config);
  assert.deepEqual([ch.repo, ch.branch, ch.total], [true, "main", 4]);
  assert.deepEqual(ch.files.map((f) => [f.status, f.path]).sort(), [["??", "new.html"], ["??", "sub dir/odd name.md"], ["D", "gone.txt"], ["M", "a.ts"]]);
  const a = sessionDiff(byName.Beta.sessionId, "a.ts", config);
  assert.match(a.diff, /^-const b = 2;$/m); assert.match(a.diff, /^\+const b = 3;$/m); assert.equal(a.cut, false);
  assert.match(sessionDiff(byName.Beta.sessionId, "gone.txt", config).diff, /^-bye$/m);
  const untracked = sessionDiff(byName.Beta.sessionId, "new.html", config);
  assert.match(untracked.diff, /new file mode/); assert.match(untracked.diff, /^\+<script>window.__pwned = 1<\/script>$/m);
  assert.match(sessionDiff(byName.Beta.sessionId, "sub dir/odd name.md", config).diff, /^\+# ABC-12$/m, "spaces in paths");
  for (const bad of ["../../etc/passwd", "/etc/passwd", ".git/config", "a.ts ", "", "sub dir"]) {
    assert.throws(() => sessionDiff(byName.Beta.sessionId, bad, config), (e: any) => e.status === 404, bad);
  }
  writeFileSync(path.join(fx.folders.b, "big.txt"), "x".repeat(MAX_DIFF + 5000));
  const big = sessionDiff(byName.Beta.sessionId, "big.txt", config);
  assert.ok(big.cut && big.diff.length === MAX_DIFF, "capped");
  assert.deepEqual(sessionChanges(byName.Compacted.sessionId, config).repo, false, "alpha isn't a repo");
  assert.deepEqual(parseStatus("R  new.ts\0old.ts\0 M a b.ts\0"), [{ path: "new.ts", status: "R" }, { path: "a b.ts", status: "M" }]);
  // Blocked (client) folder: refused, and git never runs. A logging git on PATH proves it.
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-git-")), log = path.join(dir, "git.log"), realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(dir, "git"), `#!/bin/sh\necho "$@" >> ${log}\nexec ${realGit} "$@"\n`); chmodSync(path.join(dir, "git"), 0o755);
  const oldPath = process.env.PATH; process.env.PATH = `${dir}:${oldPath}`;
  try {
    sessionChanges(byName.Beta.sessionId, config);
    assert.ok(existsSync(log), "the logging git is the one used");
    const before = read(log, "utf8");
    assert.throws(() => sessionChanges(byName.Client.sessionId, config), (e: any) => e.status === 403 && e.blocked === true);
    assert.throws(() => sessionDiff(byName.Client.sessionId, "a.ts", config), (e: any) => e.status === 403 && e.blocked === true);
    assert.throws(() => sessionChanges(byName.Switchboard.sessionId, config), (e: any) => e.status === 403);
    assert.throws(() => sessionChanges("no-such-session", config), (e: any) => e.gone === true);
    assert.equal(read(log, "utf8"), before, "no git for refused sessions");
  } finally { process.env.PATH = oldPath; }
});

test("trust prompt: a spawned session waiting at it is listed (not when blocked or registered) and Trust it presses Down, Enter", async () => {
  const { waitingForTrust, trustSession } = await import("../src/actions.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const { execFileSync } = await import("node:child_process");
  const { appendFileSync, readFileSync } = await import("node:fs");
  const log = path.join(fx.state, "spawned.jsonl");
  const before = existsSync(log) ? readFileSync(log, "utf8") : "";
  const keys = path.join(home, "trust-keys.txt");
  // A pane that prints the prompt, then records what is typed into it.
  const pane = `printf 'Do you trust this folder?\\n'; stty -echo; cat > ${keys}`;
  for (const t of ["sb-claude-alpha-9", "sb-claude-client-x-9"]) execFileSync("tmux", [...OWN_TMUX, "new-session", "-d", "-s", t, "sh", "-c", pane]);
  const at = Date.now();
  appendFileSync(log, [
    { name: "Alpha new", cwd: fx.folders.a, profile: "claude", attach: "sb attach sb-claude-alpha-9", at },
    { name: "Client new", cwd: fx.folders.client, profile: "claude", attach: "sb attach sb-claude-client-x-9", at },
    { name: "Old one", cwd: fx.folders.a, profile: "claude", attach: "sb attach sb-claude-alpha-9", at: at - 7 * 3_600_000 },
    { name: "Beta", cwd: fx.folders.b, profile: "claude", attach: "sb attach sb-claude-beta", at },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  try {
    await waitFor(() => waitingForTrust(config).length > 0);
    assert.deepEqual(waitingForTrust(config).map((w) => [w.name, w.tmux]), [["Alpha new", "sb-claude-alpha-9"]]);
    assert.throws(() => trustSession("sb-claude-client-x-9", config), (e: any) => e.status === 404, "blocked: never typed into");
    assert.throws(() => trustSession("sb-claude-beta", config), (e: any) => e.status === 404, "registered: not waiting");
    assert.deepEqual(trustSession("sb-claude-alpha-9", config), { trusted: "Alpha new" });
    await waitFor(() => existsSync(keys) && readFileSync(keys, "utf8").length > 0);
    assert.match(readFileSync(keys, "utf8"), /\x1b(\[|O)B/, "Down arrow sent");
    // Auto trust: off → nothing; on → only the unblocked one, once per prompt, logged.
    const { autoTrustTick } = await import("../src/actions.ts");
    assert.deepEqual(autoTrustTick({ ...config, autoTrust: false }), []);
    assert.deepEqual(autoTrustTick({ ...config, autoTrust: true }), ["sb-claude-alpha-9"]);
    assert.deepEqual(autoTrustTick({ ...config, autoTrust: true }), [], "pressed once per prompt");
    assert.match(readFileSync(path.join(fx.state, "auto-trust.log"), "utf8"), /sb-claude-alpha-9/);
  } finally {
    for (const t of ["sb-claude-alpha-9", "sb-claude-client-x-9"]) try { execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", `=${t}:`], { stdio: "ignore" }); } catch {}
    writeFileSync(log, before);
  }
});

test("startup prompts: the external-imports dialog (game folders) is listed as imports and answered Yes; unknown dialogs get no keys", async () => {
  const { waitingForTrust, trustSession, startupPrompt } = await import("../src/actions.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const { execFileSync } = await import("node:child_process");
  const { appendFileSync, readFileSync } = await import("node:fs");
  // Captured from a real game-profile spawn in ~/GameProjects (Claude Code, 2026-11-23).
  const IMPORTS = `${"─".repeat(60)}
  Allow external CLAUDE.md file imports?

  This project's CLAUDE.md or .claude/rules imports files outside the current working directory. Never allow this for
  third-party repositories.

  External imports:
    /Users/x/.claude/vedran.local.md

  ❯ No, disable external imports
    Yes, allow external imports

  Enter to confirm · Esc to cancel`;
  assert.deepEqual(startupPrompt(IMPORTS), { kind: "imports", title: "Allow external CLAUDE.md file imports?" });
  assert.equal(startupPrompt("Some new question?\n❯ 1. A\nEnter to confirm · Esc to cancel")?.kind, "other");
  assert.equal(startupPrompt("> working on it"), undefined);
  // Shape from Claude Code 2.1.316's InvalidSettingsDialog (title, error list, explanation, Select). Not a live capture.
  const SETTINGS = (title: string, opts: string) => `${"─".repeat(60)}
  ${title}

  /Users/x/repo/.claude/settings.json
   └ permissions.allow[3]: "Bash(npm *" is not a valid permission rule

  The values listed above were skipped; the rest of the file is in effect.

${opts}

  Enter to confirm · Esc to cancel`;
  const WARN = SETTINGS("Settings Warning", "  ❯ 1. Continue\n    2. Fix with Claude\n    3. Exit and fix manually");
  const w = startupPrompt(WARN);
  assert.equal(w?.kind, "settings");
  assert.match(w?.detail ?? "", /settings\.json └ permissions\.allow\[3\]: "Bash\(npm \*" is not a valid permission rule$/);
  assert.equal(startupPrompt(SETTINGS("Settings Error", "  ❯ 1. Fix with Claude\n    2. Exit and fix manually\n    3. Continue without these settings"))?.kind, "other");
  const log = path.join(fx.state, "spawned.jsonl");
  const before = existsSync(log) ? readFileSync(log, "utf8") : "";
  const keys = path.join(home, "imports-keys.txt"), keys2 = path.join(home, "other-keys.txt"), keys3 = path.join(home, "settings-keys.txt");
  const panes: Record<string, string> = {
    "sb-game-alpha-9": `printf 'Allow external CLAUDE.md file imports?\\nEnter to confirm\\n'; stty -echo; cat > ${keys}`,
    "sb-game-alpha-8": `printf 'Pick a theme\\nEnter to confirm\\n'; stty -echo; cat > ${keys2}`,
    "sb-game-alpha-7": `printf 'Settings Warning\\nbad rule\\n\\342\\235\\257 1. Continue\\n  2. Fix with Claude\\nEnter to confirm\\n'; stty -echo; cat > ${keys3}`,
  };
  for (const [t, pane] of Object.entries(panes)) execFileSync("tmux", [...OWN_TMUX, "new-session", "-d", "-s", t, "sh", "-c", pane]);
  const at = Date.now();
  appendFileSync(log, [
    { name: "Game new", cwd: fx.folders.a, profile: "game", attach: "sb attach sb-game-alpha-9", at },
    { name: "Odd one", cwd: fx.folders.a, profile: "game", attach: "sb attach sb-game-alpha-8", at },
    { name: "Bad settings", cwd: fx.folders.a, profile: "game", attach: "sb attach sb-game-alpha-7", at },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  try {
    await waitFor(() => waitingForTrust(config).length === 3);
    assert.deepEqual(waitingForTrust(config).map((w) => [w.name, w.kind]).sort(), [["Bad settings", "settings"], ["Game new", "imports"], ["Odd one", "other"]]);
    assert.deepEqual(trustSession("sb-game-alpha-7", config), { trusted: "Bad settings" });
    await waitFor(() => existsSync(keys3) && readFileSync(keys3, "utf8").length > 0);
    assert.match(readFileSync(keys3, "utf8"), /^[\r\n]$/, "only Enter (on 1. Continue)");
    assert.throws(() => trustSession("sb-game-alpha-8", config), (e: any) => e.status === 409 && /sb attach sb-game-alpha-8/.test(e.message));
    assert.deepEqual(trustSession("sb-game-alpha-9", config), { trusted: "Game new" });
    await waitFor(() => existsSync(keys) && readFileSync(keys, "utf8").length > 0);
    assert.match(readFileSync(keys, "utf8"), /\x1b(\[|O)B/, "Down arrow sent (Yes, allow external imports)");
    assert.ok(!existsSync(keys2) || readFileSync(keys2, "utf8") === "", "nothing typed into the unknown dialog");
  } finally {
    for (const t of Object.keys(panes)) try { execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", `=${t}:`], { stdio: "ignore" }); } catch {}
    writeFileSync(log, before);
  }
});

// ---- AskUserQuestion picker. Screens are real `capture-pane -p` captures of Claude Code 2.1.300 (2026-10-30), names swapped. ----
const RULE = "─".repeat(60);
const PICKER_FIRST = `❯ Ask me a few things for ABC-12.
${RULE}
←  ☐ Colour  ☐ Extras  ☐ Size  ✔ Submit  →

Which colour should Sam use?

❯ 1. Red
     Warm, bold red
  2. Green
     Cool, natural green
  3. Blue
     Calm, classic blue
  4. Type something.
${RULE}
  5. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel`;
const PICKER_MULTI = `${RULE}
←  ☒ Colour  ☒ Extras  ☐ Size  ✔ Submit  →

Which extras does Mirza want?

  1. [✔] Cheese
         Melted cheese topping
  2. [ ] Olives
         Sliced black or green olives
  3. [✔] Basil
         Fresh basil leaves
❯ 4. [✔] Mushrooms
     Next
${RULE}
  5. Chat about this

Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to cancel`;
const PICKER_REVIEW = `${RULE}
←  ☒ Colour  ☒ Extras  ☒ Size  ✔ Submit  →

Review your answers

 ● Which colour should Sam use?
   → Green
 ● Which extras does Mirza want?
   → Cheese, Basil, Mushrooms
 ● Which size?
   → Medium please

Ready to submit your answers?

❯ 1. Submit answers
  2. Cancel`;
const PICKER_ONE = `${RULE}
 ☐ Plan

Which plan for ABC-12?

❯ 1. Alpha
     The first plan option
  2. Beta
     The second plan option
  3. Type something.
${RULE}
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel`;

// A long question wraps inside a "│ " quote box (shape of a real 4-question capture, 2026-11-02, text swapped).
const PICKER_BOXED = `${RULE}
←  ☐ Job home  ☐ New item  ☐ Recipients  ☐ Go  ✔ Submit  →

│ D1: Where should the daily job for ABC-12 run? The list and the 'team → its members' roll-up both live in
│ the first service.

❯ 1. First service (Recommended)
     Reuses the existing roll-up query; the mail service still sends the email
  2. Second service (as the ticket says)
     Would need a copy of the roll-up query
  3. Type something.
${RULE}
  4. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel`;

// Real capture (2.1.316, 46×28 pane, 2026-11-12): the picker is taller than the pane, so the tab bar and the start of
// the question are off screen, with nothing in scrollback.
const PICKER_CUT = `│ (the hook-guard) running before every
│ Read/Grep/Glob. How should the starter kit
│ part handle that?

❯ 1. No hooks (Recommended)
     Ship the setup script and the CLAUDE.md
     note only. It runs only when Claude or you
     call it, so the rule holds.
  2. Hooks, opt-in extra
     Default install has no hooks; a separate
     hooks template you add by hand
     (documented in the README).
  3. Hooks on, note exception
     Keep hooks in the default install and add
     a line to the guide naming it as the one
     third-party exception.
  4. Type something.
──────────────────────────────────────────────
  5. Chat about this

Enter to select · ↑/↓ to navigate · Esc to
cancel
`;

test("picker screens: tabs, question, rows, boxes, highlighted row, the review step (real captures)", async () => {
  const { parsePicker } = await import("../src/asks.ts");
  const first = parsePicker(PICKER_FIRST)!;
  assert.deepEqual(first.tabs, [{ label: "Colour", done: false }, { label: "Extras", done: false }, { label: "Size", done: false }]);
  assert.equal(first.title, "Which colour should Sam use?");
  assert.deepEqual(first.rows.map((r) => [r.n, r.label, r.checked, r.cursor]),
    [[1, "Red", undefined, true], [2, "Green", undefined, false], [3, "Blue", undefined, false], [4, "Type something.", undefined, false], [5, "Chat about this", undefined, false]], "descriptions aren't rows");
  const multi = parsePicker(PICKER_MULTI)!;
  assert.deepEqual(multi.rows.map((r) => [r.n, r.label, r.checked, r.cursor]),
    [[1, "Cheese", true, false], [2, "Olives", false, false], [3, "Basil", true, false], [4, "Mushrooms", true, true], [undefined, "Next", undefined, false], [5, "Chat about this", undefined, false]]);
  const review = parsePicker(PICKER_REVIEW)!;
  assert.deepEqual([review.review, review.incomplete, review.answers, review.rows.find((r) => r.cursor)?.label], [true, false, ["Green", "Cheese, Basil, Mushrooms", "Medium please"], "Submit answers"]);
  assert.equal(parsePicker(PICKER_REVIEW.replace("Review your answers\n", "Review your answers\n\n⚠ You have not answered all questions\n"))!.incomplete, true);
  const boxed = parsePicker(PICKER_BOXED)!;
  assert.equal(boxed.title, "D1: Where should the daily job for ABC-12 run? The list and the 'team → its members' roll-up both live in the first service.", "quote box: gutter dropped, wrapped lines joined");
  assert.deepEqual(boxed.rows.map((r) => [r.n, r.cursor]), [[1, true], [2, false], [3, false], [4, false]]);
  assert.deepEqual(parsePicker(PICKER_ONE)!.tabs, [{ label: "Plan", done: false }], "one question: no arrows, no Submit tab");
  assert.equal(parsePicker(" Do you want to proceed?\n ❯ 1. Yes\n   2. No\n"), undefined, "a permission dialog isn't a picker");
  assert.equal(parsePicker("- ☐ write the tests\n- ☒ ship it\n"), undefined, "a checklist in a reply isn't one either");
  assert.deepEqual([askFromScreen(PICKER_FIRST)?.picker, askFromScreen(PICKER_FIRST)?.options], [true, []], "on screen: waiting on you");
  const cut = parsePicker(PICKER_CUT)!;
  assert.deepEqual([cut.cut, cut.tabs, cut.review, cut.title], [true, [], false, "(the hook-guard) running before every Read/Grep/Glob. How should the starter kit part handle that?"], "top off screen: the visible end of the question");
  assert.deepEqual(cut.rows.map((r) => [r.n, r.label, r.cursor]), [[1, "No hooks (Recommended)", true], [2, "Hooks, opt-in extra", false], [3, "Hooks on, note exception", false], [4, "Type something.", false], [5, "Chat about this", false]]);
  assert.equal(parsePicker(PICKER_CUT.split("\n").slice(4).join("\n"))?.title, "", "none of the question showing");
  assert.equal(parsePicker(PICKER_CUT.replace(/Enter to select.*\n/, "")), undefined, "no picker footer: not a picker");
  const cutReview = parsePicker(PICKER_REVIEW.split("\n").slice(7).join("\n"))!;
  assert.deepEqual([cutReview.cut, cutReview.review, cutReview.answers, cutReview.rows.find((r) => r.cursor)?.label], [true, true, ["Cheese, Basil, Mushrooms", "Medium please"], "Submit answers"], "review step with its top off screen");
  assert.equal(parsePicker(" Do you want to proceed?\n ❯ 1. Yes\n   2. No\n   3. Type something.\n\n Esc to cancel\n"), undefined, "a permission dialog still isn't one");
});

// Real captures of the redrawn picker (2.1.347 and 2.1.358, 2026-12-30), text swapped.
const ASK_ONE = `⏺ One decision is yours:

${RULE}
  Ask · Rollout

  │ The fix for ABC-12 is built and tested, but not pushed. Every install stays open until the maintainer
  │ merges and releases. How should I open it?
  ❯ 1. PR, short text (Recommended)
       Open the PR now with a neutral description.
    2. PR with the full write-up
       Most transparent, 1. but it spells everything out.
    3. Contact Mirza first
       Don't push yet.
    4. Type something else

  ↑/↓ to navigate · enter to select · esc to cancel
${RULE.slice(8)} ABC-12 ─`;
const ASK_MULTI = `${RULE}
  Ask  Colour ✔   Sizes ✔   Extras   Submit

  Which sizes?
    1. [✔] Small
           s
    2. [ ] Medium
           m
    3. [✔] Extra 3 big
  ❯    Next

  ↑/↓ to navigate · enter to confirm · esc to cancel`;
const ASK_REVIEW = `${"─".repeat(48)}
  Ask  Storage type ✔   Rollout plan ✔
   Notify team ✔   Clean up old ✔   Submit

  Storage type:  Yes
  Rollout plan:  Yes
  Notify team:   Yes
  Clean up old:  a rather long answer of my
                 own that needs several lines
                 in this very narrow pane

  ❯ 1. Submit answers
    2. Cancel

  enter to select · esc to cancel`;
const ASK_CUT = `  │ storage of all the session records in the
  │ new version of the tool?
    1. Keep everything in one single file on
       the disk (Recommended)
       Simple to back up and to read by hand
    2. Use a small embedded database with an
       index
  ❯ 3. my own fairly long answer that will
       not fit on one line of this pane at
       all
 ↑ 4 more lines
  enter to submit · ctrl+g to edit in Vim ·
  esc to cancel`;

test("picker screens, redrawn (2.1.347+): header, tabs that wrap, rows, boxes, review with wrapped answers, top cut off (real captures)", async () => {
  const { parsePicker } = await import("../src/asks.ts");
  const one = parsePicker(ASK_ONE)!;
  assert.deepEqual([one.tabs, one.title, one.review, one.cut], [[{ label: "Rollout", done: false }],
    "The fix for ABC-12 is built and tested, but not pushed. Every install stays open until the maintainer merges and releases. How should I open it?", false, undefined]);
  assert.deepEqual(one.rows.map((r) => [r.n, r.label, r.cursor]), [[1, "PR, short text (Recommended)", true], [2, "PR with the full write-up", false], [3, "Contact Mirza first", false], [4, "Type something else", false]]);
  assert.equal(askFromScreen(ASK_ONE)?.picker, true, "on screen: waiting on you");
  const multi = parsePicker(ASK_MULTI)!;
  assert.deepEqual(multi.tabs, [{ label: "Colour", done: true }, { label: "Sizes", done: true }, { label: "Extras", done: false }]);
  assert.deepEqual(multi.rows.map((r) => [r.n, r.label, r.checked, r.cursor]), [[1, "Small", true, false], [2, "Medium", false, false], [3, "Extra 3 big", true, false], [undefined, "Next", undefined, true]]);
  const review = parsePicker(ASK_REVIEW)!;
  assert.deepEqual([review.review, review.incomplete, review.tabs.map((t) => t.label), review.answers], [true, false, ["Storage type", "Rollout plan", "Notify team", "Clean up old"],
    ["Yes", "Yes", "Yes", "a rather long answer of my own that needs several lines in this very narrow pane"]]);
  assert.equal(parsePicker(ASK_REVIEW.replace("Notify team:   Yes", "Notify team:   Not answered"))!.incomplete, true);
  const cut = parsePicker(ASK_CUT)!;
  assert.deepEqual([cut.cut, cut.title, cut.rows.map((r) => [r.n, r.cursor])], [true, "storage of all the session records in the new version of the tool?", [[1, false], [2, false], [3, true]]]);
  const cutReview = parsePicker(ASK_REVIEW.split("\n").slice(6).join("\n").replace("    2. Cancel\n", " ↑ 6 more lines"))!;
  assert.deepEqual([cutReview.cut, cutReview.review, cutReview.answers.length], [true, true, 2]);
  assert.equal(parsePicker("  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n\n  enter to select · esc to cancel"), undefined, "a permission dialog isn't a picker");
  assert.equal(parsePicker("  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n\n  enter to select · ctrl+g to edit in Vim · esc to cancel"), undefined, "nor one with an editor hint");
  assert.equal(parsePicker(ASK_ONE + "\n⏺ Answered Claude's questions:\n  ⎿  · Which? → Yes\n\n❯ \n\n\n  Opus\n  auto mode on"), undefined, "scrolled up and answered: not open any more");
});

test("picker answers: checked against the questions before any key (one per question, real options, text cleaned)", async () => {
  const { checkAnswers } = await import("../src/picker.ts");
  const qs = [{ question: "A?", header: "A", options: [{ label: "x" }, { label: "y" }] }, { question: "B?", multiSelect: true, options: [{ label: "p" }, { label: "q" }] }];
  assert.deepEqual(checkAnswers(qs, [{ picks: [1] }, { picks: [1, 0], other: " own\x1b[31m text\n" }]), [{ picks: [1] }, { picks: [0, 1], other: "own [31m text" }]);
  for (const [bad, why] of [[[{ picks: [0] }], /One answer per question/], [[{ picks: [2] }, { picks: [0] }], /isn't in the question/], [[{ picks: [0, 1] }, { picks: [0] }], /takes one answer/],
    [[{ picks: [] }, { picks: [0] }], /Answer “A” first/], [[{ picks: [0] }, { picks: [], other: "  " }], /untick Other/], [[{ picks: ["0"] }, { picks: [0] }], /isn't in the question/], ["x", /One answer/]] as const)
    assert.throws(() => checkAnswers(qs, bad), (e: any) => e.status === 400 && why.test(e.message), JSON.stringify(bad));
});

test("picker driving: every flow presses the right keys and checks the screen after each one (scripted picker)", async () => {
  const { drivePicker } = await import("../src/picker.ts");
  const { newPicker, press, render } = await import("./fake-picker.ts");
  const run = async (qs: any[], answers: any[], extra = {}) => {
    const st = newPicker(qs, extra);
    let captures = 0;
    const io = { screen: () => (captures++, render(st)), press: (a: string[]) => press(st, a) };
    try { return { texts: await drivePicker(io, qs, answers, { timeoutMs: 200, pollMs: 10 }), keys: st.keys, closed: st.closed, answers: st.answers, captures }; }
    catch (e: any) { return { error: e.message, detail: e.detail, keys: st.keys, closed: st.closed }; }
  };
  const colour = { question: "Which colour should Sam use?", header: "Colour", options: [{ label: "Red", description: "Warm, bold red" }, { label: "Green" }, { label: "Blue" }] };
  const extras = { question: "Which extras does Mirza want?", header: "Extras", multiSelect: true, options: [{ label: "Cheese" }, { label: "Olives" }, { label: "Basil" }] };
  const size = { question: "Which size?", header: "Size", options: [{ label: "Small" }, { label: "Large" }] };
  // One question: the pick is sent by its Enter (no review step).
  const one = await run([colour], [{ picks: [1] }]);
  assert.deepEqual([one.keys, one.closed, one.texts], [["Down", "Enter"], "submitted", ["Green"]]);
  const first = await run([colour], [{ picks: [0] }]);
  assert.deepEqual(first.keys, ["Enter"], "already highlighted: just Enter");
  // One question, your own text on the Type something row.
  const own = await run([colour], [{ picks: [], other: "Teal, -dark" }]);
  assert.deepEqual([own.keys, own.closed, own.texts], [["Down", "Down", "Down", "-l -- Teal, -dark", "Enter"], "submitted", ["Teal, -dark"]]);
  // Several questions, multiSelect with Other, then the review step and Submit.
  const many = await run([colour, extras, size], [{ picks: [1] }, { picks: [2, 0], other: "Mushrooms" }, { picks: [], other: "Medium please" }]);
  assert.deepEqual(many.keys, ["Down", "Enter", "Space", "Down", "Down", "Space", "Down", "-l -- Mushrooms", "Down", "Enter", "Down", "Down", "-l -- Medium please", "Enter", "Enter"]);
  assert.deepEqual([many.closed, many.texts], ["submitted", ["Green", "Cheese, Basil, Mushrooms", "Medium please"]]);
  // Four long questions (each wraps inside a "│ " quote box), as in the 2026-11-02 bug: answered, not refused.
  const long = (n: number, tail: string) => ({ question: `D${n}: ${"Where should the daily job for ABC-12 run, given that Sam and Mirza both own parts of it? ".repeat(2)}${tail}`,
    header: `Q${n}`, options: [{ label: "Go", description: "Write failing tests first, then build" }, { label: "Change the plan first" }] });
  const boxedQs = [long(1, "One?"), long(2, "Two?"), long(3, "Three?"), long(4, "spec + test. Go?")];
  assert.ok(render(newPicker(boxedQs)).includes("│ D1: Where should"), "the fake draws the quote box");
  const boxedRun = await run(boxedQs, [{ picks: [0] }, { picks: [1] }, { picks: [0] }, { picks: [0] }]);
  assert.deepEqual([boxedRun.error, boxedRun.keys, boxedRun.closed], [undefined, ["Enter", "Down", "Enter", "Enter", "Enter", "Enter"], "submitted"]);
  // A multiSelect question on its own still has the review step.
  const ms = await run([extras], [{ picks: [1] }]);
  assert.deepEqual([ms.keys, ms.closed], [["Down", "Space", "Down", "Down", "Down", "Enter", "Enter"], "submitted"]);
  // Mismatches stop at once and leave the picker as it is (never Esc):
  const moved = await run([colour, extras], [{ picks: [0] }, { picks: [0] }], { startTab: 1 });
  assert.deepEqual([moved.error, moved.keys, moved.closed], ["Couldn't answer automatically, use the Terminal tab", [], ""], "someone already moved on: no keys at all");
  // The screen shows a different question (or other options) than the transcript's: nothing pressed.
  for (const shown of [[size], [{ ...colour, options: [{ label: "Red" }, { label: "Purple" }, { label: "Blue" }] }]]) {
    const st = newPicker(shown);
    const r = await drivePicker({ screen: () => render(st), press: (a) => press(st, a) }, [colour], [{ picks: [1] }], { timeoutMs: 100, pollMs: 10 }).catch((e) => e);
    assert.deepEqual([r.message, st.keys], ["Couldn't answer automatically, use the Terminal tab", []], shown[0].question);
  }
  // A picker taller than its pane (2026-11-12: long question and descriptions in a phone-sized pane): the tab bar and
  // the start of the question are off screen. Answered from what shows (the question's end, every label), not refused.
  const tall = { ...long(1, "How should the starter kit part handle that?"), options: [{ label: "No hooks", description: "Ship the setup script only" }, { label: "Hooks, opt-in extra" }, { label: "Hooks on, note exception" }] };
  const st22 = newPicker([tall], { height: 12 });
  assert.ok(!render(st22).includes("☐") && render(st22).includes("│ "), "the fake cuts the top, part of the question still shows");
  const tallRun = await run([tall], [{ picks: [1] }], { height: 12 });
  assert.deepEqual([tallRun.error, tallRun.keys, tallRun.closed, tallRun.texts], [undefined, ["Down", "Enter"], "submitted", ["Hooks, opt-in extra"]]);
  const tallOwn = await run([tall], [{ picks: [], other: "Ask the team" }], { height: 9 });
  assert.deepEqual([tallOwn.error, tallOwn.keys, tallOwn.closed], [undefined, ["Down", "Down", "Down", "-l -- Ask the team", "Enter"], "submitted"], "none of the question showing, labels unique: still answered");
  const tallMany = await run([tall, { ...tall, question: "Something else entirely?" }], [{ picks: [0] }, { picks: [0] }], { height: 12 });
  assert.deepEqual([tallMany.error, tallMany.keys], [undefined, ["Enter", "Enter", "Enter"]], "several questions, each told apart by the end of its text");
  const twins = await run([tall, { ...tall, header: "Q2" }], [{ picks: [0] }, { picks: [0] }], { height: 9 });
  assert.deepEqual([twins.error, twins.keys], ["Couldn't answer automatically, use the Terminal tab", []], "no question text showing and two questions with the same labels: can't tell which, nothing pressed");
  const wrongEnd = newPicker([{ ...tall, question: tall.question.replace("starter kit", "other") }], { height: 12 });
  const we = await drivePicker({ screen: () => render(wrongEnd), press: (a) => press(wrongEnd, a) }, [tall], [{ picks: [1] }], { timeoutMs: 100, pollMs: 10 }).catch((e) => e);
  assert.deepEqual([we.message, wrongEnd.keys], ["Couldn't answer automatically, use the Terminal tab", []], "visible end of a different question: nothing pressed");
  const rowsCut = await run([tall], [{ picks: [1] }], { height: 6 });
  assert.deepEqual([rowsCut.error, rowsCut.keys], ["Couldn't answer automatically, use the Terminal tab", []], "option rows off screen too: refused before any key");
  const missed = await run([colour, size], [{ picks: [2] }, { picks: [0] }], { drop: 1 });
  assert.deepEqual([missed.error, missed.keys, missed.closed], ["Couldn't answer automatically, use the Terminal tab", ["Down", "Down"], ""], "a key that didn't land: stops right after it");
  assert.match(missed.detail, /row 3 highlighted/);
  const ticked = await run([extras], [{ picks: [0] }], {});
  assert.equal(ticked.closed, "submitted");
  const pre = newPicker([extras]); press(pre, ["Space"]); pre.keys = [];
  const preTicked = await drivePicker({ screen: () => render(pre), press: (a) => press(pre, a) }, [extras], [{ picks: [1] }], { timeoutMs: 100, pollMs: 10 }).catch((e) => e);
  assert.deepEqual([preTicked.message, pre.keys], ["Couldn't answer automatically, use the Terminal tab", []], "a box already ticked in the terminal: nothing pressed");
});

test("picker driving, redrawn (2.1.347+): same keys, one multiSelect question has no review step, tall panes, mismatches still stop", async () => {
  const { drivePicker } = await import("../src/picker.ts");
  const { newPicker, press, render } = await import("./fake-picker.ts");
  const run = async (qs: any[], answers: any[], extra = {}) => {
    const st = newPicker(qs, { redrawn: true, ...extra });
    const error = await drivePicker({ screen: () => render(st), press: (a) => press(st, a) }, qs, answers, { timeoutMs: 200, pollMs: 10 }).then(() => undefined, (e) => e.message);
    return [error, st.keys, st.closed];
  };
  const MISMATCH = "Couldn't answer automatically, use the Terminal tab";
  const colour = { question: "Which colour should Sam use?", header: "Colour", options: [{ label: "Red", description: "Warm, bold red" }, { label: "Green" }, { label: "Blue" }] };
  const extras = { question: "Which extras does Mirza want?", header: "Extras", multiSelect: true, options: [{ label: "Cheese" }, { label: "Olives" }, { label: "Basil" }] };
  const long = { ...colour, header: "Plan", question: "Where should the daily job for ABC-12 run, given that Sam and Mirza both own parts of it? ".repeat(3) + "Go?" };
  assert.deepEqual(await run([long], [{ picks: [1] }]), [undefined, ["Down", "Enter"], "submitted"], "a long question in a quote box");
  assert.deepEqual(await run([colour], [{ picks: [], other: "Teal, -dark" }]), [undefined, ["Down", "Down", "Down", "-l -- Teal, -dark", "Enter"], "submitted"]);
  assert.deepEqual(await run([extras], [{ picks: [1] }]), [undefined, ["Down", "Space", "Down", "Down", "Down", "Enter"], "submitted"], "sent by its Submit row: no second Enter into the session");
  assert.deepEqual(await run([colour, long, extras], [{ picks: [1] }, { picks: [0] }, { picks: [2, 0], other: "Mushrooms, " + "and more of them ".repeat(8).trim() }]),
    [undefined, ["Down", "Enter", "Enter", "Space", "Down", "Down", "Space", "Down", "-l -- Mushrooms, " + "and more of them ".repeat(8).trim(), "Down", "Enter", "Enter"], "submitted"], "Next on the last question, then review");
  assert.deepEqual(await run([long], [{ picks: [1] }], { height: 9 }), [undefined, ["Down", "Enter"], "submitted"], "top off screen");
  assert.deepEqual(await run([long], [{ picks: [], other: "Ask the team" }], { height: 9 }), [undefined, ["Down", "Down", "Down", "-l -- Ask the team", "Enter"], "submitted"], "typing with the top off screen");
  assert.deepEqual(await run([long], [{ picks: [1] }], { height: 5 }), [MISMATCH, [], ""], "rows off screen: nothing pressed");
  assert.deepEqual(await run([colour, extras], [{ picks: [0] }, { picks: [0] }], { startTab: 1 }), [MISMATCH, [], ""], "someone already moved on");
  assert.deepEqual(await run([colour, extras], [{ picks: [2] }, { picks: [0] }], { drop: 1 }), [MISMATCH, ["Down", "Down"], ""], "a key that didn't land");
});

test("answerPicker: keys go to the session's own tmux pane, checked by capture-pane each step; guards refuse before tmux", async () => {
  const { answerPicker } = await import("../src/picker.ts");
  const { newPicker } = await import("./fake-picker.ts");
  const { chmodSync, readFileSync: read, rmSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "sb-picker-")), bin = path.join(dir, "bin"), file = path.join(dir, "picker.json");
  mkdirSync(bin);
  // A fake tmux that IS the scripted picker (test/fake-picker.ts), showing the fixture's open question.
  writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${path.join(import.meta.dirname, "fake-picker.ts")}" "$@"\n`);
  chmodSync(path.join(bin, "tmux"), 0o755);
  const s = byName["repo-abc-12-93"];
  const ship = { question: "Ship it now?", header: "Ship", multiSelect: false, options: [{ label: "Yes, ship" }, { label: "Wait for review" }] };
  writeFileSync(file, JSON.stringify(newPicker([ship])));
  const state = () => JSON.parse(read(file, "utf8"));
  const oldPath = process.env.PATH; process.env.PATH = `${bin}:${oldPath}`; process.env.FAKE_PICKER_STATE = file;
  const opts = { timeoutMs: 1500, pollMs: 20 };
  try {
    assert.deepEqual(await answerPicker(s.sessionId, ["Ship it now?"], [{ picks: [1] }], config, opts), { ok: true, answers: ["Wait for review"] });
    const st = state();
    assert.deepEqual([st.keys, st.closed], [["Down", "Enter"], "submitted"]);
    assert.ok(st.calls.every((c: string) => c.startsWith(`-L ${TEST_SOCKET} `) && c.includes("-t =sb-claude-repo-ABC-12:")), "only its own pane, on our socket");
    assert.ok(st.calls.filter((c: string) => c.includes("capture-pane -p")).length >= 3, "the screen was checked between keys");
    // The transcript still says it's asking, but the picker is gone: refused, nothing pressed.
    await assert.rejects(answerPicker(s.sessionId, ["Ship it now?"], [{ picks: [0] }], config, { timeoutMs: 200, pollMs: 20 }), (e: any) => e.status === 409 && e.message === "Couldn't answer automatically, use the Terminal tab");
    assert.equal(state().keys.length, 2, "no key after a mismatch");
    const calls = state().calls.length;
    await assert.rejects(answerPicker(byName.Client.sessionId, ["x"], [{ picks: [0] }], config, opts), (e: any) => e.status === 403 && e.blocked === true);
    await assert.rejects(answerPicker(byName.Waiting.sessionId, ["x"], [{ picks: [0] }], config, opts), (e: any) => e.status === 409 && /doesn't run in tmux/.test(e.message));
    await assert.rejects(answerPicker(byName.Switchboard.sessionId, ["x"], [{ picks: [0] }], config, opts), (e: any) => e.status === 403);
    await assert.rejects(answerPicker(byName.Beta.sessionId, ["x"], [{ picks: [0] }], config, opts), /isn't asking anything/);
    await assert.rejects(answerPicker(s.sessionId, ["Ship it later?"], [{ picks: [0] }], config, opts), /isn't waiting any more/);
    await assert.rejects(answerPicker(s.sessionId, ["Ship it now?"], [{ picks: [5] }], config, opts), (e: any) => e.status === 400);
    await assert.rejects(answerPicker("no-such-session", [], [], config, opts), (e: any) => e.gone === true);
    assert.equal(state().calls.length, calls, "refused ones never reached tmux");
  } finally { process.env.PATH = oldPath; delete process.env.FAKE_PICKER_STATE; }
});

test("waiting on you: an open AskUserQuestion marks the session needs-you even when the registry says idle", async () => {
  const id = "asker-1111-2222", cwd = fx.folders.a;
  const transcript = path.join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`);
  writeFileSync(transcript, JSON.stringify({ type: "assistant", uuid: "q1", timestamp: new Date().toISOString(), message: { model: "claude-test",
    content: [{ type: "tool_use", id: "toolu_q1", name: "AskUserQuestion", input: { questions: [{ question: "A?", header: "A", options: [{ label: "x" }] }, { question: "B?", header: "B", multiSelect: true, options: [{ label: "y" }] }] } }],
    usage: { input_tokens: 10 } } }) + "\n");
  try {
    await withExtraSession({ configDir: ".claude", name: "Asker", cwd, tmux: "sb-claude-alpha:@1.%1" }, async () => {
      const s = listSessions(config).find((x) => x.name === "Asker")!;
      assert.deepEqual([s.state, s.ask?.picker, s.ask?.options, /2 questions/.test(s.ask?.note ?? "")], ["needs-you", true, [], true]);
    });
  } finally { const { rmSync } = await import("node:fs"); rmSync(transcript, { force: true }); }
});

test("handoff: guards (blocked, busy, not in tmux, Switchboard) refuse before anything is typed", async () => {
  const { startHandoff } = await import("../src/handoff.ts");
  await withFakeTmux(async (log) => {
    await assert.rejects(startHandoff(byName.Client.sessionId, config), (e: any) => e.status === 403 && e.blocked === true);
    await assert.rejects(startHandoff(byName.Beta.sessionId, config), (e: any) => e.status === 409 && /working/.test(e.message));
    await assert.rejects(startHandoff(byName.Waiting.sessionId, config), (e: any) => e.status === 409);
    await assert.rejects(startHandoff(byName.Switchboard.sessionId, config), (e: any) => e.status === 403);
    await assert.rejects(startHandoff("no-such-session", config), (e: any) => e.gone === true);
    assert.doesNotMatch(log(), /send-keys/, "nothing typed");
  });
});

test("handoff: /handoff → (turn over, file on disk) /clear → (new sessionId, same process) Read <file> and continue", async () => {
  const { startHandoff, handoffTick, listHandoffs, readHandoffTurn } = await import("../src/handoff.ts");
  const { appendFileSync, rmSync } = await import("node:fs");
  const slug = fx.folders.a.replace(/[^a-zA-Z0-9]/g, "-"), dir = path.join(home, ".claude", "projects", slug);
  const transcript = path.join(dir, "handy-1111-2222.jsonl"), note = path.join(home, ".claude", "handoffs", "alpha-handy.md");
  const at = (ms = Date.now()) => new Date(ms).toISOString();
  const add = (...entries: any[]) => appendFileSync(transcript, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(transcript, "");
  // An older handoff in the same transcript (before this button press) must not count.
  add({ type: "user", timestamp: at(Date.now() - 60_000), message: { role: "user", content: "<command-name>/handoff</command-name>" } },
    { type: "assistant", timestamp: at(Date.now() - 59_000), message: { content: [{ type: "text", text: "Handoff written: /old/handoffs/old.md" }] } },
    { type: "system", subtype: "turn_duration", timestamp: at(Date.now() - 59_000) });
  const typed = (log: string) => [...log.matchAll(/send-keys -t =sb-claude-handy: -l -- (.+)$/gm)].map((m) => m[1]);
  try {
    await withFakeTmux(async (log) => {
      await withExtraSession({ configDir: ".claude", name: "Handy", cwd: fx.folders.a, tmux: "sb-claude-handy:@7.%7", status: "idle" }, async (id) => {
        const job = await startHandoff(id, config);
        assert.deepEqual(typed(log()), ["/handoff"]);
        await assert.rejects(startHandoff(id, config), /already being handed off/);
        await handoffTick(config);
        assert.equal(listHandoffs().find((j) => j.sessionId === id)?.step, "writing", "not picked up yet: waits");
        // The skill's turn: the command line, a Write to the handoffs folder, its closing line, the end-of-turn marker.
        mkdirSync(path.dirname(note), { recursive: true }); writeFileSync(note, "# handoff\n");
        add({ type: "user", timestamp: at(), message: { role: "user", content: "<command-message>handoff</command-message>\n<command-name>/handoff</command-name>\n<command-args></command-args>" } },
          { type: "assistant", timestamp: at(), message: { content: [{ type: "tool_use", id: "w1", name: "Write", input: { file_path: note, content: "x" } }] } });
        assert.deepEqual(readHandoffTurn(transcript, job.offset), { begun: true, ended: false, file: note }, "mid-turn: not over yet");
        await handoffTick(config);
        assert.deepEqual(typed(log()), ["/handoff"], "no /clear while the turn is still going");
        add({ type: "assistant", timestamp: at(), message: { content: [{ type: "text", text: `Handoff written: ${note}\n\nRun /clear, then: Read ${note} and continue.` }] } },
          { type: "system", subtype: "turn_duration", timestamp: at() });
        await handoffTick(config);
        assert.deepEqual(typed(log()), ["/handoff", "/clear"]);
        await handoffTick(config);
        assert.deepEqual(typed(log()), ["/handoff", "/clear"], "waits for the fresh conversation; /clear typed once");
        // /clear: same process and pane, new sessionId.
        writeFileSync(path.join(home, ".claude", "sessions", "Handy.json"), JSON.stringify({ pid: process.pid, sessionId: "handy-3333-4444", cwd: fx.folders.a, kind: "interactive", name: "Handy", status: "idle", tmux: "sb-claude-handy:@7.%7", updatedAt: Date.now() }));
        await handoffTick(config);
        assert.deepEqual(typed(log()), ["/handoff", "/clear", `Read ${note} and continue.`]);
        const done = listHandoffs().find((j) => j.sessionId === id)!;
        assert.deepEqual([done.step, done.newSessionId, done.file], ["done", "handy-3333-4444", note]);
      });
    });
  } finally { rmSync(transcript, { force: true }); rmSync(note, { force: true }); }
});

test("handoff: a turn that ends without a handoff file stops the job; nothing is cleared", async () => {
  const { startHandoff, handoffTick, listHandoffs } = await import("../src/handoff.ts");
  const { appendFileSync, rmSync } = await import("node:fs");
  const slug = fx.folders.a.replace(/[^a-zA-Z0-9]/g, "-");
  const transcript = path.join(home, ".claude", "projects", slug, "nofile-1111-2222.jsonl");
  writeFileSync(transcript, "");
  try {
    await withFakeTmux(async (log) => {
      await withExtraSession({ configDir: ".claude", name: "Nofile", cwd: fx.folders.a, tmux: "sb-claude-nofile:@6.%6", status: "idle" }, async (id) => {
        await startHandoff(id, config);
        appendFileSync(transcript, [
          { type: "user", message: { content: "<command-name>/handoff</command-name>" } },
          { type: "assistant", message: { content: [{ type: "text", text: "I couldn't decide where to put it." }] } },
          { type: "system", subtype: "turn_duration" },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n");
        await handoffTick(config);
        const job = listHandoffs().find((j) => j.sessionId === id)!;
        assert.equal(job.step, "failed");
        assert.match(job.error!, /without naming a handoff file/);
        assert.doesNotMatch(log(), /\/clear/);
      });
    });
  } finally { rmSync(transcript, { force: true }); }
});

test("auto handoff: starts only when armed, over the limit and idle long enough; follows the new id; a failure disarms", async () => {
  const { setAutoHandoff, listAutoHandoff, autoHandoffTick, handoffTick, listHandoffs } = await import("../src/handoff.ts");
  const { appendFileSync, rmSync } = await import("node:fs");
  const slug = fx.folders.a.replace(/[^a-zA-Z0-9]/g, "-");
  const transcript = path.join(home, ".claude", "projects", slug, "bigone-1111-2222.jsonl");
  const big = (at: number) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { model: "claude-test", content: [{ type: "text", text: "done" }], usage: { input_tokens: 10, cache_read_input_tokens: 400_000 } } }) + "\n";
  const typed = (log: string) => [...log.matchAll(/send-keys -t =sb-claude-bigone: -l -- (.+)$/gm)].map((m) => m[1]);
  const old = Date.now() - 10 * 60_000;
  try {
    await withFakeTmux(async (log) => {
      // Recent activity: armed and over the limit, but not idle long enough yet.
      writeFileSync(transcript, big(Date.now()));
      await withExtraSession({ configDir: ".claude", name: "Bigone", cwd: fx.folders.a, tmux: "sb-claude-bigone:@5.%5", status: "idle" }, async (id) => {
        assert.throws(() => setAutoHandoff(byName.Client.sessionId, true, config), (e: any) => e.status === 403);
        await autoHandoffTick(config);
        assert.deepEqual(typed(log()), [], "not armed: nothing");
        setAutoHandoff(id, true, config);
        assert.ok(listAutoHandoff(config).includes(id));
        await autoHandoffTick(config);
        assert.deepEqual(typed(log()), [], "idle only seconds: waits");
      });
      // Idle 10 minutes (transcript and registry both old): it starts.
      writeFileSync(transcript, big(old)); utimesSync(transcript, old / 1000, old / 1000);
      await withExtraSession({ configDir: ".claude", name: "Bigone", cwd: fx.folders.a, tmux: "sb-claude-bigone:@5.%5", status: "idle", updatedAt: old }, async (id) => {
        await autoHandoffTick(config);
        assert.deepEqual(typed(log()), ["/handoff"]);
        await autoHandoffTick(config);
        assert.deepEqual(typed(log()), ["/handoff"], "one job at a time");
        // The turn ends with no file: the job fails, and the next pass turns auto handoff off.
        appendFileSync(transcript, ['{"type":"user","message":{"content":"<command-name>/handoff</command-name>"}}', '{"type":"system","subtype":"turn_duration"}'].join("\n") + "\n");
        await handoffTick(config);
        assert.equal(listHandoffs().find((j) => j.sessionId === id)?.step, "failed");
        await autoHandoffTick(config);
        assert.ok(!listAutoHandoff(config).includes(id), "disarmed after the failure");
      });
    });
    // The arm moves to the new sessionId when a handoff finished (done job with newSessionId).
    await withExtraSession({ configDir: ".claude", name: "Moved", cwd: fx.folders.a, tmux: "sb-claude-moved:@4.%4", status: "idle", sessionId: "moved-new-0000" }, async () => {
      writeFileSync(path.join(fx.state, "handoff-auto.json"), JSON.stringify({ "moved-old-0000": Date.now() }));
      writeFileSync(path.join(fx.state, "handoff-jobs.json"), JSON.stringify([{ sessionId: "moved-old-0000", newSessionId: "moved-new-0000", pid: process.pid, tmux: "sb-claude-moved", name: "Moved", transcript: "", offset: 0, startedAt: Date.now(), step: "done", stepAt: Date.now() }]));
      assert.deepEqual(listAutoHandoff(config), ["moved-new-0000"]);
    });
  } finally { rmSync(transcript, { force: true }); writeFileSync(path.join(fx.state, "handoff-auto.json"), "{}"); writeFileSync(path.join(fx.state, "handoff-jobs.json"), "[]"); }
});

test("handoff: unsent text in the input box blocks it (Claude's dim suggestion doesn't); an unchanged file still counts", async () => {
  const { inputDraft, startHandoff, handoffTick, listHandoffs } = await import("../src/handoff.ts");
  const { appendFileSync, rmSync } = await import("node:fs");
  const rule = "\x1b[38;5;244m" + "─".repeat(40) + "\n";
  const box = (inner: string) => `\x1b[38;5;246m✻ Baked for 4s\x1b[39m\n${rule}\x1b[39m❯ ${inner}\n${rule}\x1b[39m  \x1b[2m\x1b[36mOpus 5.5\x1b[0m\n`;
  // Shapes captured from Claude Code 2.1.316 (capture-pane -e).
  assert.equal(inputDraft(box("\x1b[2m/clear\x1b[0m")), "", "grey suggestion");
  assert.equal(inputDraft(box("")), "", "empty box");
  assert.equal(inputDraft(box("draft words here")), "draft words here");
  assert.equal(inputDraft(`${rule}\x1b[39m❯ line one\n  line two\n${rule}`), "line one\n  line two", "multi-line draft");
  assert.equal(inputDraft("no prompt on screen\n"), "");
  const slug = fx.folders.a.replace(/[^a-zA-Z0-9]/g, "-");
  const transcript = path.join(home, ".claude", "projects", slug, "drafty-1111-2222.jsonl"), note = path.join(home, ".claude", "handoffs", "drafty.md");
  writeFileSync(transcript, "");
  mkdirSync(path.dirname(note), { recursive: true }); writeFileSync(note, "# old but current\n");
  const old = Date.now() / 1000 - 3600; utimesSync(note, old, old);
  try {
    await withFakeTmux(async (log) => {
      await withExtraSession({ configDir: ".claude", name: "Drafty", cwd: fx.folders.a, tmux: "sb-claude-drafty:@3.%3", status: "idle" }, async (id) => {
        await assert.rejects(startHandoff(id, config), (e: any) => e.status === 409 && /unsent text.*so anything we need/.test(e.message));
        assert.doesNotMatch(log(), /send-keys/, "nothing typed onto the draft");
      });
    }, { "sb-claude-drafty": box("so anything we need to add?") });
    await withFakeTmux(async (log) => {
      await withExtraSession({ configDir: ".claude", name: "Drafty", cwd: fx.folders.a, tmux: "sb-claude-drafty:@3.%3", status: "idle" }, async (id) => {
        await startHandoff(id, config);
        appendFileSync(transcript, [
          { type: "user", message: { content: "<command-message>handoff</command-message>\n<command-name>/handoff</command-name>" } },
          { type: "assistant", message: { content: [{ type: "text", text: `It's current, nothing to rewrite.\n\n+ Handoff written: ${note}\n+ Run /clear, then: Read ${note} and continue.` }] } },
          { type: "system", subtype: "turn_duration" },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n");
        await handoffTick(config);
        assert.equal(listHandoffs().find((j) => j.sessionId === id)?.step, "clearing", "an unchanged handoff file is fine");
        assert.match(log(), /-l -- \/clear$/m);
      });
    }, { "sb-claude-drafty": box("\x1b[2mRead the handoff\x1b[0m") });
  } finally { rmSync(transcript, { force: true }); rmSync(note, { force: true }); writeFileSync(path.join(fx.state, "handoff-jobs.json"), "[]"); }
});

test("dispatcher: say() refuses while a startup dialog (Settings Warning, trust prompt) is on its screen", async () => {
  const { startupDialogOnScreen } = await import("../src/asks.ts");
  const { say } = await import("../src/dispatcher.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const { execFileSync } = await import("node:child_process");
  const WARN = "Settings Warning\n\nremote managed settings\n └ permissions.allow: Invalid permission rule \"mcp__*\" was skipped\n\n❯ 1. Continue\n  2. Fix with Claude\n  3. Exit and fix manually\n";
  const RULE = "─".repeat(40);
  assert.equal(startupDialogOnScreen(WARN), "settings");
  assert.equal(startupDialogOnScreen("Settings Error\n\nFiles with errors are skipped entirely\n❯ 1. Exit and fix manually\n"), "settings");
  assert.equal(startupDialogOnScreen("Adding a new directory: ~/.switchboard/uploads\n❯ No, exit\n  Yes, add it\n"), "trust");
  // A reply that only mentions the prompt, with the input box below it: not a dialog.
  assert.equal(startupDialogOnScreen(`⏺ If it asks "Do you trust this folder?", press Trust it.\n\n${RULE}\n❯ \n${RULE}\n  ⏵⏵ auto mode on\n`), undefined);
  assert.equal(startupDialogOnScreen(`⏺ Done.\n${RULE}\n❯ \n${RULE}\n`), undefined);
  // The dispatcher's own tmux (fixture's dispatcher has none, so say() falls back to the "switchboard" session) shows the warning.
  const keys = path.join(home, "say-keys.txt");
  execFileSync("tmux", [...OWN_TMUX, "new-session", "-d", "-s", "switchboard", "sh", "-c", `printf 'Settings Warning\\n\\nremote managed settings\\n\\342\\235\\257 1. Continue\\n  2. Fix with Claude\\n  3. Exit and fix manually\\n'; stty -echo; cat > ${keys}`]);
  try {
    await waitFor(() => { try { return /Exit and fix/.test(execFileSync("tmux", [...OWN_TMUX, "capture-pane", "-p", "-t", "=switchboard:"], { encoding: "utf8" })); } catch { return false; } });
    await assert.rejects(say("hello there", config), /startup settings dialog.*sb attach switchboard/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(existsSync(keys) ? readFileSync(keys, "utf8") : "", "", "nothing typed into the dialog");
  } finally {
    try { execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", "=switchboard:"], { stdio: "ignore" }); } catch {}
  }
});

test("input box leftovers: typing onto one is refused; Discard clears exactly that text; Handoff clears a hook-blocked one", async () => {
  const { sayTo, clearInput } = await import("../src/dispatcher.ts");
  const { startHandoff } = await import("../src/handoff.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  // A registered session in our own tmux whose pane is a tiny fake of Claude's input box (backspace, Enter = submit).
  const sid = "dddddddd-0000-4000-8000-00000000d1af", tmux = "sb-claude-drafty", cwd = fx.folders.a;
  const proj = path.join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(proj, { recursive: true });
  const transcript = path.join(proj, `${sid}.jsonl`);
  const blockedLine = { type: "system", uuid: "blk-1", timestamp: new Date().toISOString(), promptSubmitEnding: { ending: { kind: "blocked_by_hook", reason: "Context guard: idle" } }, content: "UserPromptSubmit operation blocked by hook:\nContext guard\nOriginal prompt: start the local AI on PC" };
  writeFileSync(transcript, JSON.stringify(blockedLine) + "\n");
  const cleanTranscript = () => rmSync(transcript, { force: true });
  const reg = path.join(home, ".claude", "sessions", "Drafty.json");
  writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: sid, cwd, kind: "interactive", name: "Drafty", status: "idle", tmux: `${tmux}:@1.%1`, startedAt: Date.now(), updatedAt: Date.now() - 1000, statusUpdatedAt: Date.now() - 1000, transcriptPath: transcript }));
  const submits = path.join(home, "drafty-submits.txt"), fake = path.join(home, "fake-input.mjs");
  writeFileSync(fake, `import fs from "node:fs"; let d = process.argv[2] || ""; const rule = "─".repeat(40);
const draw = () => process.stdout.write("\\x1b[2J\\x1b[H⏺ earlier reply\\n" + rule + "\\n❯ " + d + "\\n" + rule + "\\n");
process.stdin.setRawMode(true); draw();
process.stdin.on("data", (b) => { for (const c of b) { if (c === 0x7f || c === 8) d = d.slice(0, -1); else if (c === 13) { fs.appendFileSync(${JSON.stringify(submits)}, "SUBMIT:" + d + "\\n"); d = ""; } else d += String.fromCharCode(c); } draw(); });`);
  execFileSync("tmux", [...OWN_TMUX, "new-session", "-d", "-s", tmux, "-x", "100", "-y", "20", process.execPath, fake, "start the local AI on PC"]);
  const pane = () => execFileSync("tmux", [...OWN_TMUX, "capture-pane", "-p", "-t", `=${tmux}:`], { encoding: "utf8" });
  const subs = () => (existsSync(submits) ? readFileSync(submits, "utf8") : "");
  try {
    const { listSessions } = await import("../src/sessions.ts");
    assert.ok(listSessions(config).some((x) => x.sessionId === sid), "fake session registered");
    await waitFor(() => /❯ start the local AI/.test(pane()));
    await assert.rejects(sayTo(sid, ".", config), (e: any) => e.status === 409 && /unsent text.*start the local AI/.test(e.message));
    assert.equal(subs(), "", "nothing glued on or sent");
    await assert.rejects(clearInput(sid, "something else", config), (e: any) => e.status === 409 && /something else now/.test(e.message));
    assert.deepEqual(await clearInput(sid, "start the local AI on PC", config), { cleared: true });
    assert.deepEqual(await clearInput(sid, "start the local AI on PC", config), { cleared: false }, "already empty");
    await sayTo(sid, "hello", config);
    await waitFor(() => /SUBMIT:hello/.test(subs()));
    // Handoff straight after a block: the blocked prompt (the transcript's last line) is cleared, then /handoff typed.
    execFileSync("tmux", [...OWN_TMUX, "send-keys", "-t", `=${tmux}:`, "-l", "--", "start the local AI on PC"]);
    await waitFor(() => /❯ start the local AI/.test(pane()));
    await startHandoff(sid, config);
    await waitFor(() => /SUBMIT:\/handoff/.test(subs()));
    assert.doesNotMatch(subs(), /local AI/, "the blocked text was cleared, not sent");
    // Text that isn't the blocked prompt (typed in the terminal) still stops the handoff.
    execFileSync("tmux", [...OWN_TMUX, "send-keys", "-t", `=${tmux}:`, "-l", "--", "my own draft"]);
    await waitFor(() => /❯ my own draft/.test(pane()));
    rmSync(path.join(fx.state, "handoff-jobs.json"), { force: true });
    await assert.rejects(startHandoff(sid, config), (e: any) => e.status === 409 && /unsent text/.test(e.message));
  } finally {
    try { execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", `=${tmux}:`], { stdio: "ignore" }); } catch {}
    rmSync(reg, { force: true }); cleanTranscript(); rmSync(path.join(fx.state, "handoff-jobs.json"), { force: true });
  }
});

test("auto trust: Continue on a Settings Warning only about the organization's managed allow rules (spawns and Switchboard itself); nothing else", async () => {
  const { managedAllowWarning } = await import("../src/asks.ts");
  const { autoTrustTick } = await import("../src/actions.ts");
  const { OWN_TMUX } = await import("../src/tmux.ts");
  const { execFileSync } = await import("node:child_process");
  const { appendFileSync, renameSync } = await import("node:fs");
  // Real capture, Claude Code 2.1.347 (1upHealth's managed settings).
  const MANAGED_WARNING = `${"─".repeat(60)}
  Settings Warning

  remote managed settings
   └ permissions.allow: Invalid permission rule "mcp__*" was skipped: Wildcard tool name "mcp__*" is not supported in
     allow rules. An allow pattern must name the scope it widens ? globs are permitted only in the tool position after
     a literal mcp__<server>__ prefix. Deny and ask rules accept wildcards anywhere

  The values listed above were skipped; the rest of the file is in effect.

  ❯ 1. Continue
    2. Fix with Claude
    3. Exit and fix manually

  enter to confirm · esc to cancel
`;
  const OWN_FILE = MANAGED_WARNING.replace("  remote managed settings\n", "  /Users/x/repo/.claude/settings.json\n");
  assert.equal(managedAllowWarning(MANAGED_WARNING), true);
  assert.equal(managedAllowWarning(MANAGED_WARNING.replace("\n\n  The values", "\n  /Users/x/repo/.claude/settings.json\n   └ permissions.allow: Invalid permission rule \"x\" was skipped\n\n  The values")), false, "your own file listed too");
  assert.equal(managedAllowWarning(OWN_FILE), false, "only your own file");
  assert.equal(managedAllowWarning(MANAGED_WARNING.replace("permissions.allow", "permissions.deny")), false, "a deny rule");
  assert.equal(managedAllowWarning(MANAGED_WARNING.replace("❯ 1. Continue\n    2. Fix", "  1. Continue\n  ❯ 2. Fix")), false, "cursor on option 2");
  assert.equal(managedAllowWarning(MANAGED_WARNING.replace("Settings Warning", "Settings Error")), false, "Settings Error");

  // Real panes on the test socket: each shows a screen, then records what's typed.
  const log = path.join(fx.state, "spawned.jsonl"), before = existsSync(log) ? readFileSync(log, "utf8") : "";
  const reg = path.join(home, ".claude", "sessions", "Switchboard.json"), regAway = reg + ".away";
  const panes: Record<string, string> = { "sb-claude-alpha-7": MANAGED_WARNING, "sb-claude-alpha-8": OWN_FILE, switchboard: MANAGED_WARNING };
  const keysOf = (t: string) => path.join(home, `mw-keys-${t}.txt`);
  const keys = (t: string) => (existsSync(keysOf(t)) ? readFileSync(keysOf(t), "utf8") : "");
  for (const [t, screenText] of Object.entries(panes)) {
    const file = path.join(home, `mw-screen-${t}.txt`); writeFileSync(file, screenText);
    execFileSync("tmux", [...OWN_TMUX, "new-session", "-d", "-s", t, "-x", "150", "-y", "30", "sh", "-c", `cat ${file}; stty -echo; cat > ${keysOf(t)}`]);
  }
  const at = Date.now();
  appendFileSync(log, [
    { name: "Managed", cwd: fx.folders.a, profile: "claude", attach: "sb attach sb-claude-alpha-7", at },
    { name: "Own file", cwd: fx.folders.a, profile: "claude", attach: "sb attach sb-claude-alpha-8", at },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const pane = (t: string) => execFileSync("tmux", [...OWN_TMUX, "capture-pane", "-p", "-t", `=${t}:`], { encoding: "utf8" });
  try {
    await waitFor(() => Object.keys(panes).every((t) => /enter to confirm/.test(pane(t))));
    assert.deepEqual(autoTrustTick({ ...config, autoTrust: false }), [], "off: nothing");
    // Switchboard is registered (fixture): its tmux is left alone; the spawn with the managed warning gets Enter.
    assert.deepEqual(autoTrustTick({ ...config, autoTrust: true }), ["sb-claude-alpha-7"]);
    await waitFor(() => keys("sb-claude-alpha-7").length > 0);
    assert.equal(keys("sb-claude-alpha-7"), "\n", "exactly one Enter, no Down");
    assert.deepEqual(autoTrustTick({ ...config, autoTrust: true }), [], "not pressed again on the next tick");
    assert.equal(keys("sb-claude-alpha-8"), "", "a warning about your own file waits for you");
    assert.equal(keys("switchboard"), "", "Switchboard registered: not starting, not pressed");
    // Switchboard still starting (not in the registry): its own managed warning is continued too.
    renameSync(reg, regAway);
    try {
      assert.deepEqual(autoTrustTick({ ...config, autoTrust: true }), ["switchboard"]);
      await waitFor(() => keys("switchboard").length > 0);
      assert.equal(keys("switchboard"), "\n");
    } finally { renameSync(regAway, reg); }
    assert.equal(keys("sb-claude-alpha-8"), "", "still nothing for your own file");
  } finally {
    for (const t of Object.keys(panes)) try { execFileSync("tmux", [...OWN_TMUX, "kill-session", "-t", `=${t}:`], { stdio: "ignore" }); } catch {}
    writeFileSync(log, before);
  }
});

test("auto handoff by default: new sb-* sessions are on, older and blocked ones aren't; off is remembered; agents hold it back", async () => {
  const { setAutoHandoff, listAutoHandoff, autoHandoffTick } = await import("../src/handoff.ts");
  const { loadConfig: load, setConfigValue } = await import("../src/config.ts");
  const { rmSync } = await import("node:fs");
  const now = Date.now(), old = now - 10 * 60_000;
  const defaults = path.join(fx.state, "handoff-default.json"), configFile = path.join(fx.state, "config.json"), before = readFileSync(configFile, "utf8");
  const slug = fx.folders.a.replace(/[^a-zA-Z0-9]/g, "-");
  const transcript = (id: string) => path.join(home, ".claude", "projects", slug, `${id}.jsonl`);
  const fresh = { configDir: ".claude", name: "Fresh", cwd: fx.folders.a, tmux: "sb-claude-fresh:@6.%6", updatedAt: old, startedAt: now - 20 * 60_000 };
  const big = JSON.stringify({ type: "assistant", timestamp: new Date(old).toISOString(), message: { model: "claude-test", content: [{ type: "text", text: "done" }], usage: { input_tokens: 10, cache_read_input_tokens: 400_000 } } }) + "\n";
  const agent = JSON.stringify({ type: "assistant", timestamp: new Date(old).toISOString(), message: { model: "claude-test", content: [{ type: "tool_use", id: "toolu_ag", name: "Agent", input: { description: "dig", prompt: "x" } }], usage: { input_tokens: 10, cache_read_input_tokens: 400_000 } } }) + "\n";
  const put = (id: string, text: string) => { writeFileSync(transcript(id), text); utimesSync(transcript(id), old / 1000, old / 1000); };
  const reset = () => { writeFileSync(defaults, JSON.stringify({ since: now - 60 * 60_000, off: [] })); writeFileSync(path.join(fx.state, "handoff-auto.json"), "{}"); writeFileSync(path.join(fx.state, "handoff-jobs.json"), "[]"); };
  try {
    reset();
    assert.equal(config.autoHandoff, true, "on when the config doesn't say");
    await withFakeTmux(async (log) => {
      const typed = () => [...log().matchAll(/send-keys -t =sb-claude-fresh: -l -- (.+)$/gm)].map((m) => m[1]);
      put("agents-1111-2222", big + agent);
      await withExtraSession({ ...fresh, sessionId: "agents-1111-2222" }, async (id) => {
        assert.equal(listSessions(config).find((s) => s.sessionId === id)?.agents.length, 1);
        assert.ok(listAutoHandoff(config).includes(id));
        await autoHandoffTick(config);
        assert.deepEqual(typed(), [], "an agent is still running: waits");
      });
      put("fresh-1111-2222", big);
      await withExtraSession(fresh, async (id) => {
        assert.ok(!listAutoHandoff({ ...config, autoHandoff: false }).includes(id), "the setting turns it off");
        setAutoHandoff(id, false, config);
        await autoHandoffTick(config);
        assert.deepEqual(typed(), [], "turned off for this one");
        setAutoHandoff(id, true, config); setAutoHandoff(id, false, config);
      });
      await withExtraSession({ ...fresh, sessionId: "cleared-1111-2222" }, async (id) => {
        assert.ok(!listAutoHandoff(config).includes(id), "still off after a /clear by hand (same process, new sessionId)");
        setAutoHandoff(id, true, config);
        assert.ok(listAutoHandoff(config).includes(id));
      });
      reset();
      await withExtraSession(fresh, async () => { await autoHandoffTick(config); assert.deepEqual(typed(), ["/handoff"], "no setup needed"); });
    });
    reset();
    await withExtraSession({ ...fresh, startedAt: now - 2 * 60 * 60_000 }, async (id) => assert.ok(!listAutoHandoff(config).includes(id), "open before the default came in"));
    await withExtraSession({ ...fresh, cwd: fx.folders.client }, async (id) => assert.ok(!listAutoHandoff(config).includes(id), "blocked folder"));
    await withExtraSession({ ...fresh, tmux: undefined }, async (id) => assert.ok(!listAutoHandoff(config).includes(id), "not in our tmux"));
    setConfigValue("autoHandoff", false);
    assert.equal(load().autoHandoff, false);
    assert.deepEqual({ ...JSON.parse(readFileSync(configFile, "utf8")), autoHandoff: undefined }, { ...JSON.parse(before), autoHandoff: undefined }, "the other settings stay");
    writeFileSync(configFile, "{ broken");
    assert.throws(() => setConfigValue("autoHandoff", true), /isn't valid JSON/);
    assert.equal(readFileSync(configFile, "utf8"), "{ broken");
  } finally {
    writeFileSync(configFile, before); reset(); rmSync(defaults, { force: true });
    for (const id of ["agents-1111-2222", "fresh-1111-2222"]) rmSync(transcript(id), { force: true });
  }
});
