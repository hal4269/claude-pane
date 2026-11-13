import { atom, read, update } from 'claude-code'
import type { AgentInfo, Register, SessionRateLimit } from 'claude-code'

import type { AgentStat, RateWindow, UsageSnapshot } from '../types'

const PANE = 'agent-pane'
const TITLE = 'Agents'
const TICK_MS = 5000

// Bump a shape tag when that value's fields change: it declines what an
// earlier version stored, which outlives a reload.
const agents = atom({ plugin: 'agent-pane', key: 'agents' } as const, {}, {
  shape: 'agents-1',
})
const usage = atom({ plugin: 'agent-pane', key: 'usage' } as const, null, {
  shape: 'usage-1',
})
const tick = atom({ plugin: 'agent-pane', key: 'tick' } as const, 0)

// ---------- formatting ----------

export const fmtTokens = (n: number | undefined): string => {
  if (n === undefined) return '–'
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

export const bar = (pct: number, width: number): string => {
  const w = Math.max(4, width)
  const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * w)
  return '█'.repeat(filled) + '░'.repeat(w - filled)
}

const levelColor = (pct: number) =>
  pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'success'

export const fmtDuration = (ms: number): string => {
  if (ms < 0) ms = 0
  const m = Math.floor(ms / 60000)
  if (m < 1) return `${Math.floor(ms / 1000)}s`
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

const windowLabel = (kind: string) =>
  kind === 'five_hour'
    ? '5h'
    : kind === 'seven_day'
      ? '1w'
      : kind.startsWith('seven_day_')
        ? `1w ${kind.slice('seven_day_'.length)}`
        : kind.replace(/_/g, ' ')

const shortModel = (model?: string) =>
  model
    ? model.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '')
    : '?'

const statusColor = (s: AgentInfo['status']) =>
  s === 'running' ? 'success' : s === 'failed' || s === 'killed' ? 'error' : s === 'completed' ? 'inactive' : 'warning'

const statusGlyph = (s: AgentInfo['status']) =>
  s === 'running' ? '●' : s === 'completed' ? '✓' : s === 'failed' || s === 'killed' ? '✗' : '○'

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + '…' : s)

const toWindows = (r: readonly SessionRateLimit[]): RateWindow[] =>
  r.map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt }))

const blank = (id: string, now: number): AgentStat => ({
  id,
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  contextTokens: 0,
  toolCalls: 0,
  firstSeenAt: now,
  lastSeenAt: now,
})

// ---------- hooks ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'agent-pane',
      description: 'Show the agents pane (running agents, context, 5h / 1w usage)',
    })
    void $.ui.open({ id: PANE, title: TITLE, columns: 46 })

    try {
      const u = await $.session.usage()
      await update($, usage, () => ({
        rateLimits: toWindows(u.rateLimits),
        contextTokens: u.context.tokens,
        contextWindow: u.context.window,
        contextPercent: u.context.percent,
        costUsd: u.cost?.usd,
      }))
    } catch {
      // the session may not be bound yet; session.measure fills it in
    }

    // Redraw periodically so statuses and elapsed times stay fresh.
    $.clock.every(TICK_MS, () => {
      void update($, tick, n => n + 1)
    })

    return next(e)
  })

  on('command.run', { command: 'agent-pane' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE, focus: true, columns: 46 })
    return { text: 'Agents pane opened.' }
  })

  on('session.measure', async ($, e, next) => {
    await update($, usage, () => ({
      rateLimits: toWindows(e.rateLimits),
      contextTokens: e.context.tokens,
      contextWindow: e.context.window,
      contextPercent: e.context.percent,
      costUsd: e.cost?.usd,
    }))
    return next(e)
  })

  // Every model request of a subagent: count its tokens and live context.
  on('turn.step', async function* ($, e, next) {
    const res = yield* next(e)
    const id = e.agentId
    if (id === undefined) return res
    const u = res.usage
    try {
    const now = await $.clock.now()
    await update($, agents, all => {
      const prev: AgentStat = all[id] ?? blank(id, now)
      const stat: AgentStat = {
        ...prev,
        model: u?.model ?? e.model ?? prev.model,
        steps: prev.steps + 1,
        lastSeenAt: now,
      }
      if (u) {
        stat.inputTokens += u.input_tokens
        stat.outputTokens += u.output_tokens
        stat.cacheReadTokens += u.cache_read_input_tokens
        stat.cacheWriteTokens += u.cache_creation_input_tokens
        stat.contextTokens =
          u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
      }
      return { ...all, [id]: stat }
    })
    } catch {
      // bookkeeping only
    }
    return res
  })

  // Tool calls made inside a subagent.
  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    if (id !== undefined) {
      try {
        const now = await $.clock.now()
        await update($, agents, all => {
          const prev = all[id] ?? blank(id, now)
          return { ...all, [id]: { ...prev, toolCalls: prev.toolCalls + 1, lastTool: e.tool, lastSeenAt: now } }
        })
      } catch {
        // bookkeeping only: never stand in the tool call's way
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // ---------- drawing ----------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    await read($, tick)
    const stats = await read($, agents)
    const snap = await read($, usage)
    let list: AgentInfo[] = []
    try {
      list = await $.agent.list()
    } catch {
      list = []
    }
    const now = await $.clock.now()
    const cols = Math.max(24, e.props.bodyColumns ?? 40)
    const barW = Math.max(6, Math.min(30, cols - 18))

    const windows = [...(snap?.rateLimits ?? [])].sort((a, b) => {
      const order = (k: string) => (k === 'five_hour' ? 0 : k === 'seven_day' ? 1 : 2)
      return order(a.kind) - order(b.kind)
    })

    const running = list.filter(a => a.status === 'running' || a.status === 'pending' || a.status === 'waiting')
    const done = list.filter(a => !running.includes(a))
    const ordered = [...running, ...done.slice(-Math.max(0, 8 - running.length))]
    const ctxWindow = snap?.contextWindow ?? 200_000

    return (
      <Box flexDirection="column">
        <Text bold>Usage</Text>
        {windows.length === 0 && <Text dimColor>No rate-limit reading yet.</Text>}
        {windows.map(w => (
          <Box flexDirection="column">
            <Text>
              <Text bold>{windowLabel(w.kind).padEnd(4)}</Text>
              <Text color={levelColor(w.percentUsed)}>{bar(w.percentUsed, barW)}</Text>
              <Text> {w.percentUsed.toFixed(0).padStart(3)}%</Text>
            </Text>
            {w.resetsAt && (
              <Text dimColor>
                {'    '}resets in {fmtDuration(Date.parse(w.resetsAt) - now)}
              </Text>
            )}
          </Box>
        ))}
        {snap && (
          <Text>
            <Text bold>{'ctx '}</Text>
            <Text color={levelColor(snap.contextPercent ?? 0)}>{bar(snap.contextPercent ?? 0, barW)}</Text>
            <Text> {String(snap.contextPercent ?? 0).padStart(3)}%</Text>
          </Text>
        )}
        {snap && (
          <Text dimColor>
            {'    '}
            {fmtTokens(snap.contextTokens)} / {fmtTokens(snap.contextWindow)}
            {snap.costUsd !== undefined ? `  ·  $${snap.costUsd.toFixed(2)}` : ''}
          </Text>
        )}

        <Text> </Text>
        <Text bold>
          Agents <Text dimColor>({running.length} active, {list.length} total)</Text>
        </Text>
        {ordered.length === 0 && <Text dimColor>No agents yet.</Text>}
        {ordered.map(a => {
          const s = stats[a.id]
          const ctxPct = s && ctxWindow > 0 ? Math.round((s.contextTokens / ctxWindow) * 100) : 0
          const label = a.name ?? a.description ?? a.type
          const age = s ? fmtDuration((a.status === 'running' ? now : s.lastSeenAt) - s.firstSeenAt) : ''
          return (
            <Box flexDirection="column" marginBottom={1}>
              <Text>
                <Text color={statusColor(a.status)}>{statusGlyph(a.status)} </Text>
                <Text bold dimColor={a.status === 'completed'}>{clip(label, cols - 3)}</Text>
              </Text>
              <Text dimColor>
                {'  '}
                {clip(`${a.type} · ${shortModel(s?.model)} · ${a.status}${age ? ` · ${age}` : ''}`, cols - 2)}
              </Text>
              {s && (
                <Text>
                  {'  '}
                  <Text color={levelColor(ctxPct)}>{bar(ctxPct, Math.max(4, barW - 4))}</Text>
                  <Text dimColor> {fmtTokens(s.contextTokens)} ctx</Text>
                </Text>
              )}
              {s && (
                <Text dimColor>
                  {'  '}
                  {clip(
                    `↑${fmtTokens(s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens)} ↓${fmtTokens(s.outputTokens)} · ${s.steps} req · ${s.toolCalls} tools${s.lastTool ? ` (${s.lastTool})` : ''}`,
                    cols - 2,
                  )}
                </Text>
              )}
            </Box>
          )
        })}
      </Box>
    )
  })
}
