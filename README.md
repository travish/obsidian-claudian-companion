# Claudian Companion

A companion plugin for [Claudian](https://github.com/YishenTu/claudian) that lets you watch your Claude Code agents work, live, inside Obsidian.

Claudian runs Claude Code through the Agent SDK, so every chat is written as a normal Claude Code transcript under `~/.claude/projects/<vault-folder>/`. Claudian Companion reads those transcripts (read-only, nothing leaves your machine, no Claude calls) and shows:

- **Sessions board**: every recent session grouped by state: *Needs you*, *Working*, *Your turn*, *Idle*, *Done*. Each card shows the title, the current tool, output tokens (⚡), sub-agents (👥), and indicators: ⏳ tool running over a minute, 💤 quiet mid-turn, ✗ failed tool calls, ♻ repeating the same call.
- **Live call**: the session as a call. The lead agent and its sub-agents appear as tiles in a tree, and whoever is talking gets the spotlight. A *shared screen* shows the current tool: terminal output for Bash/PowerShell, a diff for Edit/Write, file contents for Read, the todo list for TodoWrite. File paths in the vault are clickable. Below it, a ticker shows what was said.
- **Agent inspector**: click an agent tile's ⓘ button (or double-click the tile) to open a detail panel:
  - its model, start time, duration, output tokens and context use (e.g. 143k of 1M);
  - its **brief** (the task it was given; for the lead, your latest prompt) and its **report** (a sub-agent's final result; for the lead, its last message), both rendered as Markdown in sections you can expand;
  - the tools it used, with counts and failed calls, and its recent tool calls. Click one to show it on the shared screen, then **Back to live** to return.

  A sub-agent's full report is kept (up to 100,000 characters) even when tool output is limited.
- **Context gauge**: each tile shows `ctx NN%`, how full the agent's context window is, with a thin bar that turns amber above 70% and red above 90%, so you can see compaction coming. Current Claude models have a 1M-token window, older ones 200K. If an agent uses more than its model's listed window, a 1M window is assumed (this covers 1M-context variants). You can override any model in settings.
- **Status bar**: live counts, which turn red when a session needs you.
- **Notifications**: when a session starts needing you, a notice says which one and why (a question, a plan to approve, a likely permission prompt, or a turn that ended with a question). Click it, or use its **Open live call** button (reachable with the keyboard), to open that session in the live call. When Obsidian isn't the focused window you also get a desktop notification; clicking it brings Obsidian to the front, restoring it if minimized. Each session alerts once per wait, and quiet hours can silence alerts.

CLI sessions started in the vault folder show up too.

## Commands

- *Claudian Companion: Open sessions board*
- *Claudian Companion: Open live call*
- *Claudian Companion: Refresh sessions now*
- *Claudian Companion: Send a test notification*

## Settings

Claude folder (default `$CLAUDE_CONFIG_DIR` or `~/.claude`), show every project, look-back window, follow newest session, idle threshold, refresh interval, status bar, lead agent name.

**Notifications:** on/off, desktop notifications (on), quiet hours (off; 22:00–07:00 by default), and a button to send a test notification.

**Context gauge:** per-model window overrides, one per line, e.g. `claude-opus-4-5 = 1m` (also `400k` or `400000`). Lines starting with `#` are ignored, and unreadable lines are flagged.

**Text limits:** feed preview length (300) and lines (3), stored message length (2000) and stored tool output length (6000); 0 means no limit.

## How state is worked out

- **Needs you**: AskUserQuestion / ExitPlanMode is waiting, a normally instant tool has had no result for 10s+ (likely a permission prompt), or the turn ended with a question.
- **Working**: a tool is running, the model is answering, or there was activity in the last 20s. Live CLI sessions also report `busy` in `~/.claude/sessions/`.
- **Your turn**: the turn ended recently.
- **Idle / Done**: quiet for the idle threshold / an hour.

## Development

```sh
npm install
npm test          # vitest unit tests
npm run build     # typecheck + bundle main.js
npm run deploy    # build and copy into <vault>/.obsidian/plugins/claudian-companion
npm run dev       # watch, redeploying on every rebuild
```

`deploy` assumes the repo lives at `<vault>/.dev/obsidian-claudian-companion`; set `OBSIDIAN_PLUGIN_DIR` to deploy elsewhere.

## Credits

Inspired by [Agent Standup](https://github.com/Atoll92/agent-standup) (MIT) by DoubleGeste, a VS Code extension that shows Claude Code sessions as a live team call. This plugin is an independent rewrite for Obsidian. It uses none of Agent Standup's name, logo or character art, and is not affiliated with Agent Standup, Claudian or Anthropic.
