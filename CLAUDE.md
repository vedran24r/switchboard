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

## How it works
- No build, no dependencies: Node 26 runs the `.ts` files directly. Page = `web/index.html` (one file), server = `src/server.ts`,
  http://127.0.0.1:8790, launchd `ai.switchboard.map`, log `~/.switchboard/map.log`. Config: `~/.switchboard/config.json`.
- `src/sessions.ts`: live sessions from `<config dir>/sessions/<pid>.json` (Claude Code's registry) for every `~/.claude*`
  profile; context, last ask/reply from the transcript tail. No hooks, no daemon.
- `src/dispatcher.ts`: the dispatcher is an interactive session "Switchboard" in tmux; the page types into it and reads its
  transcript. Also typing/keys/screen for any session (`typeInto`, `pressKey`, `sessionScreen`).
- `src/spawn.ts`: guarded spawn into our own tmux (`tmux -L switchboard`, names `sb-<profile>-<folder>`), or `claude --bg`.
  `bin/sb-run` = `sb run`, which `claude()` in ~/.zshrc calls. Leftover `pk-*` sessions live on `tmux -L pocket` (`socketFor`).
- `src/asks.ts` reads screens (pickers, permission dialogs, trust/settings prompts, input box); `src/picker.ts` drives pickers;
  `src/actions.ts` End/Take over/Trust/＋ New; `src/auto.ts` auto-approve; `src/handoff.ts` ↻ Handoff; `src/access.ts` phone access.
- Tests: `SWITCHBOARD_TEST_PORT=8798 npm test > <scratchpad>/t.log 2>&1`, then grep. Unit tests use fake tmux/claude
  (`SWITCHBOARD_TMUX_SOCKET`, `SWITCHBOARD_CLAUDE_BIN`, `test/fake-picker.ts`); browser tests are `test/web/test.html`.

## Decisions & pitfalls
The full list, one bullet per past bug with the why, is in **`docs/pitfalls.md`**. Read the bullets for the area you touch
(grep it for the function name) before changing it. The ones that bite most:
- Safety guards: `blocked` folders (client data) are checked before tmux/git is ever called; POSTs need same-origin +
  `x-switchboard: 1` + JSON; never bind a LAN address (phone goes through `tailscale serve`). Don't widen the dispatcher's
  pre-allowed `sb` commands without his OK.
- Pickers: **never press Esc** (cancels the whole picker). `drivePicker` only moves down and verifies after every key.
- Typing: `typeInto` refuses while the input box holds text (`inputDraft`), and `say()` while a startup dialog shows.
  `tmux send-keys -l` text goes after `--`.
- The page: only touch the DOM when content changed (rebuilds swallow clicks); never resize the textarea via `height: auto`;
  async handlers that redraw `#p-actions` must re-check `selected`; the list stays in start order (never re-sort).
  A `*/` inside a comment or `</script>` in a string breaks the whole script: `node --check` the extracted script.
- Transcripts: skip `isCompactSummary` lines; mid-turn messages are `queued_command` attachments; screenshots are huge lines
  (`readChat` widens its window); `/clear` gives a new sessionId on the same pid.
- Context % uses a 1M window; the handoff flag is absolute (`handoffTokens`, 300k).
- Browser tests stub `/api/spawn` and `/api/session/takeover` (the real ones start real claudes).
