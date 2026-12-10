# The personal Claude profile

A second Claude Code login, for personal things only: Oblivion mods, the car, coffee, shopping, life questions,
homelab-adjacent personal stuff. Work (and Switchboard's dispatcher) stays on the company account (`~/.claude`).

| | Company (`claude`) | Personal (`personal`) |
|---|---|---|
| Config folder | `~/.claude` | `~/.claude-personal` |
| Login | company account | your personal plan |
| Folders | everything else | `~/Personal` and below |
| Memory, MCPs, connectors | work ones | its own (none to start with) |

The folder picks the profile: anything under `~/Personal` runs on the personal login, everything else on the
company one. `sb spawn --profile personal` in any other folder is refused, and blocked/client folders are refused
on every profile.

## One-time login (you do this yourself)
```bash
mkdir -p ~/Personal
cd ~/Personal
CLAUDE_CONFIG_DIR=~/.claude-personal claude
```
Inside that Claude session:
1. Type `/login` and sign in with the **personal** account (not the company one).
2. Accept "trust this folder" and, if asked, "Allow external CLAUDE.md file imports?" (it imports `~/.claude/vedran.md`).
3. Check with `/status`: the account shown must be the personal one. Then `/exit`.

Only once. After that every session with `CLAUDE_CONFIG_DIR=~/.claude-personal` uses that login.

## Using it without Claude or Switchboard
```bash
cd ~/Personal && CLAUDE_CONFIG_DIR=~/.claude-personal claude      # a personal session (inside Switchboard's tmux if claude = sb run)
CLAUDE_CONFIG_DIR=~/.claude-personal command claude                # same, bypassing Switchboard
```
Optional alias for `~/.zshrc`: `alias claude-personal='CLAUDE_CONFIG_DIR=~/.claude-personal claude'`.

## Through Switchboard
- Ask the dispatcher about a personal topic: it starts the session with
  `sb spawn --profile personal --cwd ~/Personal --name "..." "..."`.
- On the page: ＋ New → the **personal** chip → pick `~/Personal` (or a subfolder).
- Rows on the personal account carry a small `personal` tag; `sb ls` shows `[personal]`.
- The dispatcher reaches them with `sb send "<name>" "<text>"` (they don't show in its `ListAgents`).

## What's in `~/.claude-personal`
- `CLAUDE.md`: imports `~/.claude/vedran.md` (who you are, how to talk to you) and says this is the personal account.
  `vedran.local.md` (real work names) is **not** imported.
- `settings.json`: theme, voice, status line, and the harmless local hooks (keep-awake, tab title, done chime, context guard).
  No work permissions, no autoMode work environment, no MCP servers, no Slack/Linear/Microsoft connectors.
- `skills/handoff` → a link to the same handoff skill (generic).

Nothing from work memory or work MCP tokens is copied. If you add MCPs here later, add them with
`CLAUDE_CONFIG_DIR=~/.claude-personal claude mcp add …` so they stay on this profile.

## Undo
Remove `personal` from `profiles`, `configDirs` and `sendProfiles` in `~/.switchboard/config.json`, then
`rm -rf ~/.claude-personal` if you want the login gone too.
