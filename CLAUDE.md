# switchboard
Voice-first dispatcher plus a one-page dashboard (chat | session list | the open session) for every Claude Code session on this Mac. Kind: personal tool. Launch: `cd ~/Projects/switchboard && claude`.
Personal preferences load from `~/.claude/vedran.md`.

This file is for *developing* Switchboard. The dispatcher's own rules are in `dispatcher/CLAUDE.md`
(`sb up` runs it from `~/.switchboard/dispatcher/`, symlinked, so the two never mix).

## Ship every change at once (standing rule)
Vedran is the only developer here and wants every change live everywhere right away. No need to ask:
after a change passes `npm test`, commit on `main` and `git push origin main`, then restart the map
(`launchctl kickstart -k gui/$UID/ai.switchboard.map`) so the running page has it too. Don't push a red test run;
fix it first, or say what's failing. Destructive git (force-push, reset --hard, deleting branches) still needs his OK.
No branches or PRs, even when a task or pasted brief asks for one (or says "don't merge"): commit straight to `main` and
push. He said so 2026-12-16 ("no need to open PRs, just directly push to main always").

## How it works / how to run
- `src/sessions.ts`: live sessions from `<config dir>/sessions/<pid>.json` (Claude Code's own registry,
  also used by cross-session messaging) for every `~/.claude*` profile, and context and last ask/reply
  from the transcript tail. No hooks, no daemon.
- `src/spawn.ts`: guarded spawn. Pocket (`POST /api/sessions` with `name`/`prompt`, auth via
  `~/.pocket-sessions/access-key`) when it's running, else `claude --bg -n`. Logs to `~/.switchboard/spawned.jsonl`.
- `src/dispatcher.ts`: the dispatcher is an interactive session named "Switchboard" in `~/.switchboard/dispatcher`,
  in tmux (Pocket's when it runs, else `tmux -L switchboard`). The map types into it (Pocket `/api/sessions/<tmux>/send`,
  typed not pasted so it counts as Vedran's input) and reads its transcript for the chat panel and the routes:
  `SendMessage` and `sb spawn` tool calls flash that session's row (`updateRoutes`).
- `src/server.ts` + `web/index.html`: the page (no build step, no deps; still called "the map": `sb map`, launchd label). `sb map` → http://127.0.0.1:8790, kept
  alive by launchd (`scripts/install-launchd.sh`, label `ai.switchboard.map`, log `~/.switchboard/map.log`).
  POSTs need same-origin + `x-switchboard: 1` + JSON, so other websites can't type into the dispatcher.
- No build: Node 26 runs the `.ts` files directly. No dependencies.

## Decisions & pitfalls
- Context % uses a 1M window. Opus sessions here run well past 200k. The handoff flag is absolute
  (`handoffTokens`, default 300k), because cost grows with tokens re-read per turn, not with %.
- `claude agents --json` is in the docs but not in CLI 2.1.300 ("unknown option"), so read the registry.
- Pocket's tmux socket is `-L pocket`. Pocket needs `name`/`prompt` support in `startSession`
  (added 2026-10-21 in pocket-sessions `server/server.ts`).
- A never-opened folder shows Claude's trust prompt first. The spawned session isn't in the registry
  (or in the list) until someone accepts it in the terminal or on the phone.
  `waitingForTrust` (actions.ts) finds those: spawns from the last 6 h whose sb-*/pk-* tmux is alive, unregistered, and shows the
  prompt (blocked folders skipped before the pane is read). `/api/state` `trustWaits` → grey rows; "Trust it" = Down, Enter, only for a listed one.
  Same rows for "Allow external CLAUDE.md file imports?" (`kind: "imports"`, button "Allow imports" = Down, Enter): a game spawn in
  ~/GameProjects (its CLAUDE.md imports ~/.claude/vedran.local.md) sat there with nothing on the page (2026-11-23). Any other
  "Enter to confirm" dialog → `kind: "other"`, no button, the row says `sb attach <tmux>`. Only spawns from the last 6 h.
  "Settings Warning" (Claude Code's InvalidSettingsDialog for invalid-but-skipped values, options `❯ 1. Continue / 2. Fix with
  Claude / 3. Exit`) → `kind: "settings"`, button "Continue" = Enter, only while `❯ 1. Continue` is on screen; the row shows the
  invalid entries (`detail`) so the settings file can be fixed. "Settings Error" (whole files skipped) stays `other`.
- The first prompt is optional (＋ New, `sb spawn`): without one claude starts idle. Backend "bg" still needs one.
- `ListAgents` may not list `game`-profile sessions, so the dispatcher can't message those.
- The dispatcher's model is set in `dispatcher/settings.json` (`"model": "sonnet"`), because Pocket's start API has no model field.
- Rebuilding notice/chat HTML on every poll swallows clicks: only touch the DOM when the content changed.
- Voice: the browser records WAV (ScriptProcessor, downsampled to 16 kHz), posts it to `/api/transcribe`, and the server
  forwards it to `whisper-server` (8791, started on demand by `src/voice.ts`). Web Speech API isn't in Firefox and fn-fn is
  bound to emoji on this Mac, so don't rely on either. Recording WAV in the browser avoids needing ffmpeg.
- `SendMessage` only sees sessions on the dispatcher's own profile. `sb send` covers the rest (game) by typing into tmux,
  guarded by `sendProfiles` + `blocked`. The dispatcher's settings.json pre-allows `sb ls/spawn/send/pulse` (his call; don't widen it without his OK).
- Hands-free VAD: 64–85 ms blocks, threshold max(0.012, 3×noise floor), 900 ms silence ends a piece, pieces under
  200 ms of speech are dropped (350 ms dropped a real "Send it"). Test without a mic: feed `say -o x.wav --data-format=LEI16@16000`
  audio through `hfBlock()` from devtools with `sayText` stubbed.
- Context after /compact: a `system`/`compact_boundary` entry after the last reply carries `compactMetadata.postTokens`;
  use that, or Dev/Misc stay "758k" and red until their next reply.
- Noise gate test (synthetic, 2026-10-21): background 12 dB under the voice passed at sensitivity 14, blocked at 8 → default 10.
- Scroll jumps: never resize the textarea via `height: auto` (it briefly grows the log and the browser clamps scrollTop);
  measure on a hidden mirror. Status lines under the input have fixed heights. Each log has a ResizeObserver that keeps
  the bottom if you were there, else restores scrollTop.

- Whisper with a `prompt` can keep writing Cyrillic even when the language is forced; the re-run retries without the prompt, then `toLatin`. Language odds come from `verbose_json` `language_probabilities` (top entries only).
- Phone access (`src/access.ts`): the server stays on 127.0.0.1; `tailscale serve` (HTTPS 8443) proxies from loopback with
  `Host: <mac>.<tailnet>.ts.net:8443` and `Tailscale-User-Login`. Trust that header only on a loopback socket + ts.net host +
  `remoteLogins`. POST origin is then `https://<host>`. Pocket already owns serve's `/` on 443, so don't touch that.
- Two layouts, one page: `body.deck` (wider than 700px: three grid columns, `#panel` static in column 3, `#settings` under
  `#list`) and `body.phone` (≤700px, tabs; `#settings` moves into the Settings tab), both set by `setPhone`. The bubble map,
  hover popups and the layout switch were removed 2026-11-04 (Vedran: bubbles that move and hover are finicky); `nodes` is
  now just sessionId → `{ s }`. On the desk nothing opens, closes or switches the pane by itself: routes and `sb pulse`
  flash the row (`flashRow`), and with nothing selected `renderList` opens the first row.
  Grid columns need `minmax(0, 1fr)` or long lines widen the page. Headless Chrome windows can't go under ~500px:
  screenshot phone size through a 390px iframe.

- Access modes: local, SSH tunnel (any loopback port: `LOCAL_HOST` in access.ts) and Tailscale. Never bind a LAN address.
  This Mac has Remote Login off. Test tunnels with a reverse one: `ssh -f -N -R 9000:127.0.0.1:8790 winpc`, then curl on winpc.
- Connection loss: `request()` = fetch + timeout, network errors get `.net`. Only `.net` failures auto-retry (on reconnect
  in `setOnline`, or `online`). Outbox `sb-outbox` holds sending/failed messages. The server's `typeOnce` dedupes by message id
  (10 min). `transcribeWav` waits for the connection instead of dropping audio. Tests stub `window.fetch` in the phone frame.
- Quick replies (`askFromText`): numbered items that are questions aren't choices (2+ → `note`, no buttons). "A, or B?" → the two
  answers (`eitherOr`). Unquoted "reply X" only for short answer words (`BARE_ANSWER`). Test shapes come from real replies, with names swapped.
- Tool grouping is in the page, not the server: `makeLog` puts groupable rows (`role tool`, no `session`) into the last `.tgroup`
  (`addToGroup`/`refreshGroup`); st.els maps ids to the rows inside groups, so redraw/drop still work. `aside details` has
  margins, and rows inside the popup need `margin: 0` or each row is 32px tall.
- AskUserQuestion: `readChat` turns it into `role: "ask"` cards with answers from `toolUseResult.answers` (multiSelect and
  Other come back as one string, "Cheese, Ham": picked labels in option order, then your text). `readTranscript` sets
  `question` while its tool_use has no tool_result (the tool_use is written before the picker shows); that also makes the
  session needs-you. The registry says `status: "waiting"`, `waitingFor: "input needed"` while a picker is up.
- The real picker (Claude Code 2.1.300, studied on a private tmux 2026-10-30; `parsePicker` in asks.ts, `drivePicker` in picker.ts):
  tab bar `←  ☐ A  ☒ B  ✔ Submit  →` (one single-select question: just ` ☐ A`, no review step), the current tab is only
  colour (so check the question text), rows `❯ 1. label` / `  2. label` at column 0 with descriptions indented under them,
  then `N. Type something.`; multiSelect rows are `[ ]`/`[✔]` plus a `Next` (last question: `Submit`) row. The cursor
  starts on 1 on every question (also when revisiting; a picked single answer then shows `label ✔`). ↓/↑ move; single:
  Enter picks and moves on, a number key picks and moves on; multi: Space or Enter toggles, a number toggles without
  moving. Typing on the Type something row writes there at once (no Enter first) and ticks it in multi; digits typed there
  are text. ←/→ and Tab switch tabs. Review: `Review your answers`, ` ● question` / `   → answer`, `⚠ You have not answered
  all questions` if any is empty, `❯ 1. Submit answers` / `2. Cancel`. **Esc cancels the whole picker**: never press it.
- `Ask.questions` (asks.ts) carries the whole open picker, so the "Waiting on you" card can draw the same form (`askFormHtml`);
  its submit finds the session from the card's `data-sid`. Cards are kept per session (`renderNeeds`): only `.ntop` is redrawn,
  so a half-filled form survives the polls.
- Numbered questions without a "?" ("2. How many installs so far (KR1.2).") count as questions when they start with a
  question word (`ASKS`) or sit under a fill-in heading (`FILL_CUE`); 2+ of them give `Ask.fill` (a text box each in the
  card), never number buttons. Typed text is one line (control chars become spaces), so answers go out as "Answers: 1. …; 3. …".
- `settlePending`: a session's chat is only its last 80 lines, so a busy session can push your message out of the window.
  When even the oldest returned line is newer than its `typedAt`, it counts as taken (2026-11-04, a mid-turn message stayed
  "Not picked up yet" for hours).
- `drivePicker` only moves down, verifies the whole question (title, every label, boxes, the one highlighted row, other tabs'
  ☐/☒) after every key, and stops on the first surprise (409 "Couldn't answer automatically…", `detail` says which step).
  Tests: `test/fake-picker.ts` is a scripted picker drawn like the real captures; run as a script it's a fake `tmux`
  (state in `$FAKE_PICKER_STATE`). The browser tests route `pk-claude-repo-ABC-12` to it.
- A long question is drawn wrapped inside a `│ ` quote box (`│ D1: Where should…` / `│ …rest`); `parsePicker` drops the gutter
  and joins the lines, and `same()` ignores spaces (a wrap may split a word). Without that every long question got
  "Couldn't answer automatically" before a key was pressed (2026-11-02). The fake picker draws the box for questions > 96 chars.
- A picker taller than its pane (long question + descriptions; Pocket's phone view resizes panes to the phone, `fitToPhone`)
  is drawn with the tab bar and the start of the question scrolled off, and capture-pane has no scrollback of it. `parsePicker`
  then returns `cut: true` (found by footer + rows; review by "Ready to submit your answers?"), and `looksRight` checks the
  visible end of the question (`sameEnd`) and every label instead of the tabs. Rows off screen too → still refused (2026-11-12).
- A message typed while a session is busy is taken in mid-turn and recorded only as an `attachment` `queued_command`
  (`commandMode: "prompt"`, `origin.kind: "human"`), never as a user line. `readChat` makes it a `you` line (`queued`);
  task notifications use the same attachment but start with `<`. Without it such messages stayed "Not picked up".
- A screenshot Claude read is one 600 KB+ transcript line, so `readChat` widens its tail window (512 KB ×4, up to 16 MB)
  until it has enough chat lines. A fixed 512 KB tail could hold no chat at all.
- `tmux send-keys -l "-x"` fails ("unknown flag -x"): typed text goes after `-l --`.
- `display` (sessions.ts `displayName`): auto = lowercase folder + optional `-<hex>`; a cased name like "Beta" is someone's.
- Pocket's API rejects session names with uppercase (`SESSION_RE` `^(pk|ro)-[a-z0-9._-]+$`, "bad session"), yet names sessions
  after the folder (`pk-claude-repo-ABC-12`). `POCKET_NAME` in dispatcher.ts sends those straight to `tmux -L pocket` instead.
  Ended targets throw `GoneError` → HTTP 410 `{gone}` → the page shows "<name> isn't running any more" with no Retry.
- `!cmd` is recorded as a user line `<bash-input> cmd</bash-input>` then `<bash-stdout>…</bash-stdout><bash-stderr>…`; /commands as
  `<command-name>/x</command-name>…<command-args>…` then `<local-command-stdout>`. `readChat` makes them `role: "shell"` (with
  `output`) so pending "!…"/"/…" messages settle. Unmatched ones turn "untracked" after 15 s idle (/clear starts a new transcript).
- `sb run` = `bin/sb-run` (bash, a port of `pocket run`): `tmux -L switchboard -f tmux.conf`, names `sb-<profile>-<folder>`
  (lowercase), env handed over, destroy-unattached on attach. `bin/sb` routes run/attach/sessions there. Spawn backend "tmux"
  (`auto` without Pocket) starts `$SHELL -lic "exec command claude …"` with `shQuote`d args. Tests set `SWITCHBOARD_TMUX_SOCKET`
  (and `SWITCHBOARD_CLAUDE_BIN` for spawn) so they never touch the real server; a login shell rebuilds PATH, so a fake
  `claude` on PATH isn't enough. When running *inside* tmux (like this dev session), `sb run` execs claude directly: test with `env -u TMUX`.
- Running agents (`src/agents.ts`): incremental per-transcript scan (offset + carry-over partial line). Foreground = Agent/Task
  tool_use without tool_result; background = tool_result `toolUseResult.isAsync` + `agentId` until a `<task-notification>`
  (queued_command attachment or user text, NOT text quoted inside a tool_result) with a final status. Stale ones age out (6 h / 24 h).
- Terminal view (`sessionScreen`, `GET /api/session/screen`): `capture-pane -e -p` on `socketFor(name)`; blocked folders get
  403 `{blocked}` before tmux is ever called. The page converts ANSI itself (`ansiToHtml`: every text run through `esc()`,
  styles built only from numbers) and polls 1 s only while the Terminal view shows and `!document.hidden` (`termRun` token);
  400 ms while `dialogOnScreen` sees a picker/permission footer or a `❯ 1.` row (`termFast`). The keys row wraps (no
  sideways scroll on a phone). Type text posts `/api/session/say` with `quick: true` and its own id, not via `sayToSession`
  (text typed into a picker never shows up as a "you" line, so a pending line would turn "not picked up").
- Keys: `KEYS` in dispatcher.ts is a Map (an object would accept "constructor"). Page names match Pocket's (`stab`, `ctrlc`);
  keys Pocket's API doesn't know (6–9, or an older Pocket answering "unknown key") go straight to tmux.
- Browser tests: the test server's PATH has a tmux wrapper (test/browser.ts) that answers `-L pocket` capture-pane for
  pk-claude-beta and swallows send-keys, so fixture pk-* sessions never hit the real Pocket server. In test.html, a
  `</script>` inside a string ends the test page's own script: write `<\/script>`. The `/test/` route used to crash the
  server on a missing file (headers already sent); it now 404s.
- Counting fetches around `dispatchEvent("visibilitychange")`: the listener runs synchronously, so read the count first.
- Duplicate registry entries (same sessionId under two pids/cwds, e.g. ticket worktrees) are deduped in `listSessions`, newest
  `updatedAt` wins. A `Write` to `…/handoffs/*.md` or `…/_handoffs/*.md` since the last prompt sets `handoffNote` and clears `needsHandoff`.
- ＋ New (`src/actions.ts`): `listFolders` filters with config's `isBlocked`, `startFromPage` only fills in a default name and
  calls `spawnSession`, so every guard stays in one place. Browser tests stub `/api/spawn` for the success path: the test
  server's backend is "bg", which would start a real `claude --bg`. The real route is only hit with a blocked folder.
  The tmux spawn path is `startInOwnTmux` (spawn.ts), shared with take-over. Browser test port: `SWITCHBOARD_TEST_PORT`
  (8797 clashes when two worktrees run `npm test` at once).
- Session actions (actions.ts): End kills only `ENDABLE` names (`sb-*` on `socketFor`, `pk-*` on `-L pocket`), via execFile args.
  End also SIGTERMs every claude outside tmux with the same sessionId (`processesOf`), or a taken-over row falls back to the
  original terminal and says Take over again. Only if `ps` (UTC) gives the registry's `procStart`, so a reused pid is never signalled.
  Take over is `claude --resume <id>` (not `--fork-session` like Pocket's), so the confirm tells you to close the original
  first; its CLAUDE_CONFIG_DIR is `configDirs[profile]`, else the registry's own dir (unset for `~/.claude`). Browser tests stub
  `/api/session/takeover` (the real one would start a real claude); the tmux wrapper logs `kill-session` for `-L pocket`.
  A session with no transcript yet (opened, never typed into) is started with `--session-id <id> -n <name>` instead: `--resume`
  exits with "No conversation found" right after the startup prompts, the tmux session closes and the row says Take over again.
- Changes view (`src/changes.ts`): `git --no-optional-locks -c core.fsmonitor=false` (a session may be committing; no repo
  hooks), status paths are relative to the repo root, so diff from `rev-parse --show-toplevel`. `file` must equal a path
  status returned, else 404. Untracked = `diff --no-index /dev/null` (exits 1 on a difference). Blocked → 403 before git.
  The page loads it on open and ↻ only (no polling). Tests build the repo with `makeRepo` (fixtures.ts, hooks/signing off).
- After a /compact (or auto-compact) Claude Code writes its summary as a `user` line with `isCompactSummary: true`. `readChat` and
  `parseTranscript` skip it, or it shows up as Vedran's last message and hides the reply before it (2026-11-04).
- 🦙 Local (`src/local.ts`, `localModel` in config): `GET /api/local` → `/v1/models` on the llama.cpp server (3 s timeout; 401/403 = up with a password, no model name).
  `spawnSession({ local })` checks it first and always uses our own tmux with `startInOwnTmux(..., command)`; Pocket can only
  start `claude`. The launcher takes claude's arguments. The page marks rows whose transcript `model` isn't `claude*`/`<synthetic>`
  (`isLocal`). The button stays hidden while `localModel` is unset (the test server has none; the browser test stubs `/api/local`).
- Every claude we start gets `--add-dir ~/.switchboard/uploads`, and Claude Code 2.1.33x asks "Adding a new directory … ❯ No,
  exit / Yes, add it" for it each session, before it registers. `TRUST_PROMPT` (asks.ts) covers it and "trust this folder";
  a takeover is logged to spawned.jsonl (`takeover: <id>`, skipped by `spawnLog`) so it gets a Trust it row, and a second
  takeover of the same id is refused while one is alive (2026-12-03: three stuck copies, "isn't in tmux" for good).
  `listSessions` dedupe prefers the registry entry with `tmux` over a newer one without it (the original keeps running).
- Permission dialogs: `askFromScreen` takes `tool` (title) and `detail` (command) from the lines between the dialog's top
  rule and "Do you want…"; blocked folders drop both. The dispatcher gets permission asks only (`feed.ask`, drawn in
  `#notice`), and `pressKey` on it only accepts a key the dialog on its screen offers now (`permissionKeys`).
- Auto mode (`src/auto.ts`, armed sessionIds in `~/.switchboard/auto-approve.json`): a `setInterval` in `serve()` (not in
  tests) runs `autoApproveTick` every 1.5 s — for each armed, live, unblocked tmux session it reads the screen, and if
  `askFromScreen` is a permission dialog with a plain "Yes" (`approveKey`: never "No", never a "don't ask again"/"always"
  that would change Claude's settings), it `pressKey`s it, works with no tab open. Pressed once per dialog (`lastApproved`
  sig = tool+detail+question; cleared when a tick sees no dialog, so an identical command later is approved afresh). Off
  for blocked folders and the dispatcher; every press is appended to `auto-approve.log`. `/api/state` carries
  `autoApprove` (live armed ids), `POST /api/session/auto {sessionId,on}` arms it (origin-guarded). Page: ⚡ row mark,
  a ⚡ Auto on/off toggle in `#p-actions` (its key includes `isAuto`), a confirm on arming, an `autobanner` in the quick
  replies while a dialog is about to be auto-pressed. This removes the human check on that session on purpose — it's for
  the local, harmless-but-noisy prompts Vedran would hit Yes on anyway; the log is the trail.
- ↻ Handoff (`src/handoff.ts`, jobs in `~/.switchboard/handoff-jobs.json`, steps in `handoff.log`): types `/handoff`, waits for
  that turn's `system`/`turn_duration` and the file (the reply's "Handoff written: <path>", else a Write to `*/handoffs/*.md`;
  must exist; it may be unchanged when the session judged it current), types `/clear`, then `Read <file> and continue.` `/clear` keeps the pid and tmux
  pane but gives a NEW sessionId (checked on 2.1.316), so a job follows pid + tmux name, and the page re-selects
  `newSessionId`. Driven by `handoffTick` in the same 1.5 s interval as auto mode; only from idle, unblocked tmux sessions;
  anything odd stops it before `/clear`. Real run: ~7 s on Haiku.
  Refused while the input box holds unsent text (`inputDraft`: the `❯` line under a rule, dim ESC[2m = Claude's grey
  suggestion, ignored): typed onto a draft, "<draft>/handoff" went out as one plain message (2026-12-09).
  ⏱ Auto handoff (armed ids in `handoff-auto.json`, `autoHandoffTick`): starts the same job once an armed session is
  idle/stale, over `handoffTokens` and quiet for `autoHandoffIdleMinutes` (default 5, so never mid-thought). The arm moves
  to the new sessionId after /clear (via the done job); a failed handoff since arming disarms it (no retry loop).
- Async click handlers that redraw `#p-actions` must check `selected` after their await (Auto's redrew Beta's buttons into
  the next session's sheet).
- The session list is in start order (`Session.startedAt`, the registry's `startedAt`), never re-sorted by state: Vedran
  found rows jumping around mid-use confusing (2026-11-04). Marks and the "Waiting on you" cards show who needs him.
- The sheet's chips/keys/type bar (`#p-tools`) is behind a "⌨ Keys" toggle (`toolsOpen`, closed on every load; open it covered
  much of a phone screen, 2026-11-17). Browser tests' HELPERS set `toolsOpen = true`; the toggle has its own check. ⌫ = `bksp` → tmux `BSpace`.
  Phone header: `.close` (Back) sits inside `.phead`, which is a two-line flex row on phone (Details is a dropdown there, like the desk).
- Pocket dropped (2026-11-18): `~/.switchboard/config.json` `backend: "tmux"`, `claude()` in ~/.zshrc is `sb run`, launchd
  `ai.pocket-sessions` booted out + disabled (`launchctl enable … && launchctl bootstrap gui/$UID ~/Library/LaunchAgents/ai.pocket-sessions.plist`
  to undo). Leftover `pk-*` sessions on `tmux -L pocket` still work: with Pocket down, typing/keys go straight to that tmux
  (multi-line text is flattened to one line there). The Pocket code paths stay for now.
- A UserPromptSubmit hook that blocks (the context guard, `~/.claude/hooks/context-guard.py`, blocks the first prompt after
  1 h idle at 150k+) writes only a `system` line with `promptSubmitEnding.ending.kind: "blocked_by_hook"` (+ `reason`;
  `content` ends "Original prompt: …") and puts the text back in the input box. `readChat` makes it `role: "blocked"`
  (never drawn as a row); `settlePending` marks the pending bubble `blocked` with the reason. Resend presses Enter
  (`/api/session/key`): typing the text again would double it. Shape captured 2026-11-18 (2.1.316, block-once hook).
- Personal profile (2026-12-10): `~/Personal` → `personal` → `~/.claude-personal` (his personal Claude plan; setup and
  login in `docs/personal-profile.md`). The folder always decides the profile (`profileFor`); `sb spawn --profile P` and
  the page's `profile` field only go through `checkProfile` (config.ts), which refuses a mismatch (PROFILE), so a personal
  session can't start in a work/client folder or vice versa. Blocked is checked first. ＋ New lists `config.profiles` roots
  (and their children) with each folder's `profile`, and shows profile chips when 2+ profiles appear. Rows tag non-claude
  profiles (`profileTag`, an `<em>`: `.nsf > i` is the "recent" mark).
- Auto trust (`autoTrustTick`, actions.ts; config `autoTrust`, default on, 2026-12-15): kind "trust" rows (trust this folder,
  the uploads --add-dir prompt) get Down, Enter from the 1.5 s interval, once per prompt title per 15 s, logged to
  `auto-trust.log`. Only spawns Switchboard logged and unblocked folders (it reuses `waitingForTrust`); imports/settings/other still wait.
  Exception: a Settings Warning listing only `permissions.allow` values from "remote managed settings" (`managedAllowWarning`, asks.ts;
  1upHealth's `mcp__*` rule, shown on every start) gets Enter on Continue, also on the dispatcher while it starts (`dispatcherStartup`).
  Your own settings files, deny rules, hooks and Settings Error still wait for you.
- Settings Warning on the dispatcher (2026-12-15, 2.1.334, a remote managed `mcp__*` allow rule skipped): the dialog has no
  "Enter to confirm" footer and swallows typed text (the Enter picked Continue, the page said "Sent"). `say()` now refuses while
  `startupDialogOnScreen` (asks.ts: trust/add-dir or Settings Warning/Error in the last 25 lines and no input box) sees one; the
  error fails the bubble (not `.net`, so no auto-retry). `dispatcherFeed.startupDialog` drives the header/notice. Spawned
  sessions on it already get a `kind: "settings"` row with Continue (`startupPrompt`).
- Input box leftovers (2026-12-15): a hook-blocked prompt stays in the box; Discard used to drop only the bubble, and the
  next message (".") was typed onto it, so both went out at full price. Now `typeInto` refuses (409) while `inputDraft`
  (moved to asks.ts) sees text in the box; Discard on a `blocked` bubble posts `/api/session/clear` (`clearInput`: only
  when the box holds exactly that text, spaces ignored; BSpace × n, never Ctrl+C); `startHandoff` clears the box itself
  when it holds the transcript's last blocked prompt. Unit test drives a tiny fake input box (node, raw stdin) in own tmux.
- Settling a sent message (2026-12-17: an 8 kB brief that arrived stayed "Not picked up yet"): `typeOnce` returns `at` (the
  Mac's clock when typing started) and the page keeps it as `p.serverAt`, so transcript times are never compared with a
  browser clock. Text matches with all whitespace removed (`sameMessage`; typing flattens newlines, the transcript can hold
  no-break spaces), and a message over 300 chars by its first 300.
