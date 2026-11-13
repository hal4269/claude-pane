# claude-pane

A Claude Code mod (plugin name `agent-pane`) that docks a pane on the right side of the session showing:

- **Usage (top):** your 5-hour and 1-week rate-limit windows as bars with percentage
  used and time until reset, plus the main session's context fill and cost.
- **Agents:** every subagent / teammate in the session: status, type, model, elapsed
  time, live context fill (prompt size of its last request), cumulative input /
  output tokens, request count, tool calls and the last tool used. Running agents
  are listed first, followed by the most recently finished ones.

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
