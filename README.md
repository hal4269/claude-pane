# claude-pane

A Claude Code mod (plugin name `agent-pane`) that docks a pane on the right side of the session.

**Header card**
- Who you are signed in as: email, plan (e.g. `Max 20x`) and the session's model.
- Your 5-hour and 1-week rate-limit windows as bars, with a sparkline of how they moved this session and time until reset.
- The main session's context fill and cost.

**System card**
- CPU and memory as bars with sparklines (btop style), plus a per-core row.
- Polled every 30 s in the background: PowerShell CIM on Windows, `/proc` on Linux/WSL, `top` on macOS.

**Activity card**
- Per-minute sparklines of tokens and tool calls over the last ~40-60 minutes, across the main session and all agents.
- Tokens per minute (last 15 min), the peak minute, and an estimated cost per hour at the current pace.

**Agents**: one card per subagent / teammate
- Status, type, model, running time and an **estimated cost** (priced per request by the model that answered).
- **What it is doing right now**: the running tool and its argument (`▸ Grep "TODO" in src`, `▸ Bash Run the tests`).
- Live context fill bar.
- **Click** an agent (or Enter on it) to expand: context-growth sparkline, token breakdown (input / cached / written / output), request and tool counts, its last 8 tool calls, and buttons:
  - **View** shows that agent's transcript in the main view.
  - **Stop** stops it (`TaskStop`), and from then on refuses its tool calls so it wraps up.
- **Filter** with the `active` / `all` / `done` buttons (hotkeys `a`, `l`, `d` while the pane has focus).

Costs are estimates from public per-token API prices; on a subscription they show relative spend, not what you are billed.

The pane opens automatically when the terminal is wide enough (≥144 columns);
otherwise run `/agent-pane` to open it at any width.

## Install

```
/plugin marketplace add hal4269/claude-pane
/plugin install agent-pane@claude-pane
```

Or for local development:

```
claude --plugin-dir /path/to/claude-pane
```

## Notes

- Rate-limit windows appear after the first API response that reports them
  (subscription accounts only).
- Per-agent context % is measured against the main session's context window.

## Right-hand column needs the fullscreen layout

Claude Code docks panes beside the transcript only in its fullscreen
(alternate-screen) layout, from 110 columns wide. On the classic main-screen
layout (and inside tmux by default) every pane is placed above the prompt.
Start Claude Code with fullscreen rendering on:

```powershell
$env:CLAUDE_CODE_NO_FLICKER = "1"; claude
```

or set it permanently in `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_NO_FLICKER": "1" } }
```
