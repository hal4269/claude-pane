import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type {
  AccountInfo,
  Activity,
  ActivityBucket,
  AgentFilter,
  AgentStat,
  RateWindow,
  SystemSample,
  UsageSample,
} from '../types'

const PANE = 'agent-pane'
const TITLE = 'Agents'
const DOCK_COLUMNS = 50
const TICK_MS = 5000
const HISTORY_MAX = 48
const ACTIVITY_MAX = 8
const CTX_HISTORY_MAX = 24

// Bump a shape tag when that value's fields change: it declines what an
// earlier version stored, which outlives a reload.
const agents = atom({ plugin: 'agent-pane', key: 'agents' } as const, {}, { shape: 'agents-2' })
const usage = atom({ plugin: 'agent-pane', key: 'usage' } as const, null, { shape: 'usage-1' })
const history = atom({ plugin: 'agent-pane', key: 'history' } as const, [], { shape: 'history-1' })
const filter = atom({ plugin: 'agent-pane', key: 'filter' } as const, 'active', { shape: 'filter-1' })
const expanded = atom({ plugin: 'agent-pane', key: 'expanded' } as const, null, { shape: 'expanded-1' })
const stopped = atom({ plugin: 'agent-pane', key: 'stopped' } as const, {}, { shape: 'stopped-1' })
const account = atom({ plugin: 'agent-pane', key: 'account' } as const, null, { shape: 'account-1' })
const timeline = atom({ plugin: 'agent-pane', key: 'timeline' } as const, [], { shape: 'timeline-1' })
const system = atom({ plugin: 'agent-pane', key: 'system' } as const, [], { shape: 'system-1' })
const tick = atom({ plugin: 'agent-pane', key: 'tick' } as const, 0)

const MINUTE = 60_000
const TIMELINE_MAX = 60

/** Adds to the current minute's bucket of the activity timeline. */
const bump = async ($: EngineInterface, add: Partial<Omit<ActivityBucket, 'at'>>) => {
  try {
    const now = await $.clock.now()
    const at = Math.floor(now / MINUTE) * MINUTE
    await update($, timeline, list => {
      const last = list.at(-1)
      const cur: ActivityBucket = last && last.at === at ? { ...last } : { at, tokens: 0, tools: 0, requests: 0, cost: 0 }
      cur.tokens += add.tokens ?? 0
      cur.tools += add.tools ?? 0
      cur.requests += add.requests ?? 0
      cur.cost += add.cost ?? 0
      const rest = last && last.at === at ? list.slice(0, -1) : list
      return [...rest, cur].filter(b => b.at > at - TIMELINE_MAX * MINUTE)
    })
  } catch {
    // bookkeeping only
  }
}

/** The last `n` minutes up to `now`, quiet minutes as zero. */
export const minutes = (list: readonly ActivityBucket[], now: number, n: number): ActivityBucket[] => {
  const end = Math.floor(now / MINUTE) * MINUTE
  const by = new Map(list.map(b => [b.at, b]))
  return Array.from({ length: n }, (_, i) => {
    const at = end - (n - 1 - i) * MINUTE
    return by.get(at) ?? { at, tokens: 0, tools: 0, requests: 0, cost: 0 }
  })
}

// ---------- system (CPU / memory), polled every SYSTEM_MS ----------

const SYSTEM_MS = 30_000
const SYSTEM_MAX = 40

const WIN_QUERY =
  '$p=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor | Select-Object Name,PercentProcessorTime;' +
  '$o=Get-CimInstance Win32_OperatingSystem;' +
  '@{p=$p;t=$o.TotalVisibleMemorySize;f=$o.FreePhysicalMemory} | ConvertTo-Json -Compress'

type Reading = Omit<SystemSample, 'at'>

/** Windows: per-core busy from the perf counters, memory in KiB. */
export const parseWindows = (stdout: string): Reading | null => {
  const j = JSON.parse(stdout) as { p?: { Name: string; PercentProcessorTime: number }[]; t?: number; f?: number }
  if (!j.p || !j.t) return null
  const total = j.p.find(c => c.Name === '_Total')
  const cores = j.p
    .filter(c => /^\d+$/.test(c.Name))
    .sort((a, b) => Number(a.Name) - Number(b.Name))
    .map(c => c.PercentProcessorTime)
  const cpu = total?.PercentProcessorTime ?? (cores.length ? cores.reduce((s, v) => s + v, 0) / cores.length : 0)
  return { cpu, cores, memTotal: j.t * 1024, memUsed: (j.t - (j.f ?? 0)) * 1024 }
}

/** Jiffies per CPU line of /proc/stat: [busy, total]. */
type Jiffies = Record<string, [number, number]>

export const procJiffies = (stat: string): Jiffies => {
  const out: Jiffies = {}
  for (const line of stat.split('\n')) {
    const m = line.match(/^(cpu\d*)\s+(.*)$/)
    if (!m) continue
    const v = m[2]!.trim().split(/\s+/).map(Number)
    const idle = (v[3] ?? 0) + (v[4] ?? 0)
    const total = v.slice(0, 8).reduce((s, x) => s + (x || 0), 0)
    out[m[1]!] = [total - idle, total]
  }
  return out
}

/** Linux: busy share between two /proc/stat readings, memory from /proc/meminfo. */
export const parseLinux = (text: string, prev: Jiffies | undefined): { reading: Reading | null; jiffies: Jiffies } => {
  const jiffies = procJiffies(text)
  const kb = (k: string) => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? NaN) * 1024
  const memTotal = kb('MemTotal')
  const memUsed = memTotal - kb('MemAvailable')
  // With no earlier reading the first share is the average since boot.
  if (!jiffies.cpu || !Number.isFinite(memTotal)) return { reading: null, jiffies }
  const pct = (k: string) => {
    const [b, t] = jiffies[k]!
    const [pb, pt] = prev?.[k] ?? [0, 0]
    return t > pt ? Math.min(100, Math.max(0, ((b - pb) / (t - pt)) * 100)) : 0
  }
  const cores = Object.keys(jiffies)
    .filter(k => k !== 'cpu')
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
    .map(pct)
  return { reading: { cpu: pct('cpu'), cores, memTotal, memUsed }, jiffies }
}

const UNITS: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }

/** macOS: the second `top -l 2` sample (the first is since boot) and hw.memsize. */
export const parseMac = (top: string, memsize: string): Reading | null => {
  const idle = [...top.matchAll(/CPU usage:.*?([\d.]+)% idle/g)].at(-1)?.[1]
  const used = [...top.matchAll(/PhysMem:\s+([\d.]+)([BKMGT]) used/g)].at(-1)
  const memTotal = Number(memsize.trim())
  if (idle === undefined || !used || !memTotal) return null
  return { cpu: 100 - Number(idle), memTotal, memUsed: Number(used[1]) * (UNITS[used[2]!] ?? 1) }
}

let jiffies: Jiffies | undefined
let sampling = false

const sampleSystem = async ($: EngineInterface) => {
  if (sampling) return
  sampling = true
  try {
    const { platform, isHosted } = await $.session.info()
    if (isHosted) return
    let reading: Reading | null = null
    if (platform === 'windows') {
      const r = await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', WIN_QUERY], {
        timeoutMs: 20_000,
      })
      if (r.exitCode === 0) reading = parseWindows(r.stdout)
    } else if (platform === 'linux' || platform === 'wsl') {
      const r = await $.process.run(['cat', '/proc/stat', '/proc/meminfo'], { timeoutMs: 5_000 })
      if (r.exitCode === 0) {
        const parsed = parseLinux(r.stdout, jiffies)
        jiffies = parsed.jiffies
        reading = parsed.reading
      }
    } else if (platform === 'macos') {
      const [top, mem] = await Promise.all([
        $.process.run(['top', '-l', '2', '-n', '0', '-s', '1'], { timeoutMs: 10_000 }),
        $.process.run(['sysctl', '-n', 'hw.memsize'], { timeoutMs: 5_000 }),
      ])
      if (top.exitCode === 0 && mem.exitCode === 0) reading = parseMac(top.stdout, mem.stdout)
    }
    if (!reading) return
    const at = await $.clock.now()
    await update($, system, list => [...list, { at, ...reading }].slice(-SYSTEM_MAX))
  } catch {
    // no reading this round
  } finally {
    sampling = false
  }
}

export const fmtBytes = (n: number): string => {
  const g = n / 1024 ** 3
  return g >= 10 ? `${g.toFixed(0)}G` : g >= 1 ? `${g.toFixed(1)}G` : `${(n / 1024 ** 2).toFixed(0)}M`
}

const PLAN_NAMES: Record<string, string> = {
  claude_pro: 'Pro',
  claude_max: 'Max',
  claude_team: 'Team',
  claude_enterprise: 'Enterprise',
  claude_free: 'Free',
}

export const planName = (type?: string, tier?: string): string | undefined => {
  if (!type) return undefined
  const base = PLAN_NAMES[type] ?? type.replace(/^claude_/, '').replace(/_/g, ' ')
  const mult = tier?.match(/(\d+)x/)?.[1]
  return mult ? `${base} ${mult}x` : base
}

/** The login record Claude Code keeps: `.claude.json` in the config dir or home. */
type LoginRecord = {
  oauthAccount?: {
    emailAddress?: string
    displayName?: string
    fullName?: string
    organizationName?: string
    organizationType?: string
    organizationRateLimitTier?: string
    userRateLimitTier?: string
  }
}

export const accountFromRecord = (rec: LoginRecord): AccountInfo | null => {
  const a = rec.oauthAccount
  if (!a) return null
  const tier = a.userRateLimitTier ?? a.organizationRateLimitTier
  return {
    kind: 'claude.ai',
    name: a.displayName ?? a.fullName,
    email: a.emailAddress,
    organization: a.organizationName,
    plan: planName(a.organizationType, tier),
    tier,
  }
}

// ---------- pricing (USD per million tokens: input, output, cache read) ----------
// Cache writes are priced at 1.25x input (5-minute cache). Estimates only.

type Price = { input: number; output: number; cacheRead: number }
const PRICES: [RegExp, Price][] = [
  [/(fable|mythos)-5-2/, { input: 8, output: 40, cacheRead: 0.2 }],
  [/(fable|mythos)-5/, { input: 10, output: 50, cacheRead: 1 }],
  [/opus-5-5/, { input: 4, output: 20, cacheRead: 0.2 }],
  [/opus-(5|4-[5-9])/, { input: 5, output: 25, cacheRead: 0.5 }],
  [/opus/, { input: 15, output: 75, cacheRead: 1.5 }],
  [/sonnet-5-5/, { input: 2, output: 10, cacheRead: 0.1 }],
  [/sonnet-5/, { input: 2, output: 10, cacheRead: 0.2 }],
  [/sonnet/, { input: 3, output: 15, cacheRead: 0.3 }],
  [/haiku-5-5/, { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  [/haiku-4-5/, { input: 1, output: 5, cacheRead: 0.1 }],
  [/haiku/, { input: 0.8, output: 4, cacheRead: 0.08 }],
]

export const priceOf = (model: string | undefined): Price | undefined =>
  model ? PRICES.find(([re]) => re.test(model))?.[1] : undefined

export const costOf = (
  model: string | undefined,
  u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number },
): number => {
  const p = priceOf(model)
  if (!p) return 0
  return (
    (u.input_tokens * p.input +
      u.output_tokens * p.output +
      u.cache_read_input_tokens * p.cacheRead +
      u.cache_creation_input_tokens * p.input * 1.25) /
    1_000_000
  )
}

// ---------- formatting ----------

export const fmtTokens = (n: number | undefined): string => {
  if (n === undefined) return '–'
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

export const fmtUsd = (n: number): string =>
  n === 0 ? '$0' : n < 0.01 ? '<$0.01' : n < 10 ? `$${n.toFixed(2)}` : `$${n.toFixed(1)}`

export const bar = (pct: number, width: number): string => {
  const w = Math.max(4, width)
  const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * w)
  return '━'.repeat(filled) + '─'.repeat(w - filled)
}

const SPARK = '▁▂▃▄▅▆▇█'
/** Values drawn as a sparkline, scaled to `max` (or their own peak). */
export const sparkline = (values: number[], width: number, max?: number): string => {
  const vs = values.slice(-width)
  const top = max ?? Math.max(1, ...vs)
  return vs
    .map(v => SPARK[Math.min(SPARK.length - 1, Math.max(0, Math.round((v / top) * (SPARK.length - 1))))])
    .join('')
}

const levelColor = (pct: number) => (pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'success')

export const fmtDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 0) ms = 0
  const m = Math.floor(ms / 60000)
  if (m < 1) return `${Math.floor(ms / 1000)}s`
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h${String(m % 60).padStart(2, '0')}`
  return `${Math.floor(h / 24)}d${h % 24}h`
}

const windowLabel = (kind: string) =>
  kind === 'five_hour'
    ? '5h'
    : kind === 'seven_day'
      ? '1w'
      : kind.startsWith('seven_day_')
        ? `1w·${kind.slice('seven_day_'.length)}`
        : kind.replace(/_/g, ' ')

const windowOrder = (k: string) => (k === 'five_hour' ? 0 : k === 'seven_day' ? 1 : 2)

const shortModel = (model?: string) =>
  model ? model.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '') : '…'

const isActive = (s: AgentInfo['status']) =>
  s === 'running' || s === 'pending' || s === 'waiting' || s === 'idle'

const statusColor = (s: AgentInfo['status']) =>
  s === 'running'
    ? 'success'
    : s === 'failed' || s === 'killed'
      ? 'error'
      : s === 'completed'
        ? 'inactive'
        : 'warning'

const statusGlyph = (s: AgentInfo['status']) =>
  s === 'running' ? '●' : s === 'completed' ? '✓' : s === 'failed' || s === 'killed' ? '✗' : '◌'

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + '…' : s)

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p

/** A few words on what a tool call is doing, from its input. */
export const describeCall = (tool: string, input: Record<string, unknown>): string => {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined)
  const one = (v: string | undefined) => (v ?? '').replace(/\s+/g, ' ').trim()
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      return one(s('description') ?? s('command'))
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return baseName(s('file_path') ?? s('notebook_path') ?? '')
    case 'Grep':
    case 'Glob':
      return `"${one(s('pattern'))}"${s('path') ? ` in ${baseName(s('path')!)}` : ''}`
    case 'WebFetch':
      return one(s('url')).replace(/^https?:\/\//, '')
    case 'WebSearch':
      return `"${one(s('query'))}"`
    case 'Agent':
    case 'Task':
      return one(s('description'))
    default:
      return one(s('description') ?? s('command') ?? s('query') ?? s('file_path') ?? s('url') ?? s('pattern'))
  }
}

const toWindows = (r: readonly SessionRateLimit[]): RateWindow[] =>
  r.map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt }))

const blank = (id: string, now: number): AgentStat => ({
  id,
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  contextTokens: 0,
  contextHistory: [],
  toolCalls: 0,
  activity: [],
  firstSeenAt: now,
  lastSeenAt: now,
})

// ---------- hooks ----------

const openPane = ($: EngineInterface, focus?: true) =>
  $.ui.open({ id: PANE, title: TITLE, columns: DOCK_COLUMNS, ...(focus ? { focus } : {}) })

const record = async (
  $: EngineInterface,
  rateLimits: readonly SessionRateLimit[],
  context: { tokens?: number; window: number; percent?: number },
  cost: number | undefined,
) => {
  const now = await $.clock.now()
  await update($, usage, () => ({
    rateLimits: toWindows(rateLimits),
    contextTokens: context.tokens,
    contextWindow: context.window,
    contextPercent: context.percent,
    costUsd: cost,
  }))
  if (rateLimits.length > 0) {
    const sample: UsageSample = {
      at: now,
      windows: Object.fromEntries(rateLimits.map(r => [r.kind, r.percentUsed])),
    }
    await update($, history, list => [...list, sample].slice(-HISTORY_MAX))
  }
}


export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'agent-pane',
      description: 'Show the agents pane (running agents, cost, context, 5h / 1w usage)',
    })
    void openPane($)

    // Who is signed in: identity() answers managed mods; others read the
    // person's own login record, which is what identity() reads too.
    try {
      let info: AccountInfo | null = null
      const id = await $.session.identity().catch(() => undefined)
      if (id && !id.deny && id.email) {
        info = { kind: id.kind, email: id.email, plan: planName(id.organizationType) }
      } else {
        const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
        if (dir) {
          const text = await $.fs.read(`${dir.replace(/[\\/]+$/, '')}/.claude.json`).catch(() => undefined)
          if (text) info = accountFromRecord(JSON.parse(text) as LoginRecord)
        }
        if (!info && id && !id.deny) info = { kind: id.kind }
      }
      const model = await $.session.model().catch(() => undefined)
      await update($, account, () => (info || model ? { ...(info ?? {}), model } : null))
    } catch {
      // no account to show
    }

    try {
      const u = await $.session.usage()
      await record($, u.rateLimits, u.context, u.cost?.usd)
    } catch {
      // the session may not be bound yet; session.measure fills it in
    }

    // Redraw periodically so statuses and elapsed times stay fresh.
    $.clock.every(TICK_MS, () => {
      void update($, tick, n => n + 1)
    })

    // CPU and memory: infrequent, in the background (a Windows poll takes ~2s).
    void sampleSystem($)
    $.clock.every(SYSTEM_MS, () => void sampleSystem($))

    return next(e)
  })

  on('command.run', { command: 'agent-pane' }, async $ => {
    await openPane($, true)
    return { text: 'Agents pane opened.' }
  })

  on('session.measure', async ($, e, next) => {
    try {
      await record($, e.rateLimits, e.context, e.cost?.usd)
    } catch {
      // bookkeeping only
    }
    return next(e)
  })

  // Every model request of a subagent: count its tokens, cost and live context.
  on('turn.step', async function* ($, e, next) {
    const res = yield* next(e)
    const id = e.agentId
    if (res.usage) {
      const u = res.usage
      await bump($, {
        tokens: u.input_tokens + u.output_tokens + u.cache_creation_input_tokens,
        requests: 1,
        cost: costOf(u.model ?? e.model, u),
      })
    }
    if (id === undefined) return res
    try {
      const u = res.usage
      const now = await $.clock.now()
      await update($, agents, all => {
        const prev = all[id] ?? blank(id, now)
        const model = u?.model ?? e.model ?? prev.model
        const stat: AgentStat = { ...prev, model, steps: prev.steps + 1, lastSeenAt: now }
        if (u) {
          const ctx = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
          stat.inputTokens += u.input_tokens
          stat.outputTokens += u.output_tokens
          stat.cacheReadTokens += u.cache_read_input_tokens
          stat.cacheWriteTokens += u.cache_creation_input_tokens
          stat.costUsd += costOf(model, u)
          stat.contextTokens = ctx
          stat.contextHistory = [...prev.contextHistory, ctx].slice(-CTX_HISTORY_MAX)
        }
        return { ...all, [id]: stat }
      })
    } catch {
      // bookkeeping only
    }
    return res
  })

  // Tool calls made inside a subagent: what it is doing, and the stop gate.
  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    await bump($, { tools: 1 })
    if (id === undefined) return next(e)

    const halted = await read($, stopped).catch(() => ({}) as Record<string, number>)
    if (halted[id] !== undefined) {
      return {
        deny: 'This agent was stopped by the user from the agents pane. Do not call more tools; reply now with a short report of what you have so far.',
      }
    }

    const callId = e.tool_use_id ?? `${e.tool}-${Math.random().toString(36).slice(2)}`
    const mark = async (state: Activity['state']) => {
      try {
        const now = await $.clock.now()
        await update($, agents, all => {
          const prev = all[id] ?? blank(id, now)
          if (state === 'running') {
            const act: Activity = {
              id: callId,
              tool: e.tool,
              detail: describeCall(e.tool, e as unknown as Record<string, unknown>),
              at: now,
              state,
            }
            return {
              ...all,
              [id]: {
                ...prev,
                toolCalls: prev.toolCalls + 1,
                activity: [...prev.activity, act].slice(-ACTIVITY_MAX),
                lastSeenAt: now,
              },
            }
          }
          return {
            ...all,
            [id]: { ...prev, activity: prev.activity.map(a => (a.id === callId ? { ...a, state } : a)) },
          }
        })
      } catch {
        // bookkeeping only: never stand in the tool call's way
      }
    }

    await mark('running')
    try {
      const ran = await next(e)
      await mark(ran && 'isError' in ran && ran.isError ? 'failed' : 'done')
      return ran
    } catch (err) {
      await mark('failed')
      throw err
    }
  }).catch(($, e, next) => (next.called ? Promise.reject(new Error('agent-pane failed after the call')) : next(e)))

  // ---------- drawing ----------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    await read($, tick)
    const [stats, snap, hist, mode, open, halted, who, tl, sys] = await Promise.all([
      read($, agents),
      read($, usage),
      read($, history),
      read($, filter),
      read($, expanded),
      read($, stopped),
      read($, account),
      read($, timeline),
      read($, system),
    ])
    let list: AgentInfo[] = []
    try {
      list = await $.agent.list()
    } catch {
      list = []
    }
    const now = await $.clock.now()
    const cols = Math.max(26, e.props.bodyColumns ?? 44)
    const inner = cols - 4 // inside a rounded card with one column of padding
    const barW = Math.max(8, Math.min(28, inner - 14))
    const ctxWindow = snap?.contextWindow || 200_000

    const windows = [...(snap?.rateLimits ?? [])].sort((a, b) => windowOrder(a.kind) - windowOrder(b.kind))
    const active = list.filter(a => isActive(a.status))
    const finished = list.filter(a => !isActive(a.status))
    const shown =
      mode === 'active' ? active : mode === 'done' ? [...finished].reverse() : [...active, ...[...finished].reverse()]
    const agentsCost = Object.values(stats).reduce((s, a) => s + a.costUsd, 0)

    const setFilter = (f: AgentFilter) => () => void update($, filter, () => f)
    const toggle = (id: string) => () => void update($, expanded, cur => (cur === id ? null : id))
    const view = (id: string) => () => void $.ui.view({ agentId: id })
    const stop = (id: string, label: string) => async () => {
      const at = await $.clock.now()
      await update($, stopped, s => ({ ...s, [id]: at }))
      try {
        const r = await $.tool.call({ tool: 'TaskStop', task_id: id })
        if (r && 'deny' in r && r.deny) $.ui.toast(`Blocking ${clip(label, 30)}'s tools (TaskStop: ${clip(r.deny, 40)})`)
        else $.ui.toast(`Stopped ${clip(label, 40)}`)
      } catch {
        $.ui.toast(`Blocking ${clip(label, 40)}'s tools so it wraps up`)
      }
    }

    const usageCard = (
      <Box flexDirection="column" borderStyle="round" borderColor="claude" paddingX={1} marginBottom={1}>
        {who && (
          <Box flexDirection="column" marginBottom={1}>
            <Box justifyContent="space-between">
              <Text bold wrap="truncate-end">
                {clip(who.email ?? who.kind ?? 'Signed in', inner - 12)}
              </Text>
              {who.plan && (
                <Text bold color="claude">
                  {` ${who.plan} `}
                </Text>
              )}
            </Box>
            {who.model && <Text dimColor>{shortModel(who.model)}</Text>}
          </Box>
        )}
        <Box justifyContent="space-between">
          <Text bold color="claude">
            Usage
          </Text>
          {snap?.costUsd !== undefined && <Text dimColor>session {fmtUsd(snap.costUsd)}</Text>}
        </Box>
        {windows.length === 0 && <Text dimColor>Waiting for a rate-limit reading…</Text>}
        {windows.map(w => {
          const series = hist.map(s => s.windows[w.kind]).filter((v): v is number => v !== undefined)
          const reset = w.resetsAt ? Date.parse(w.resetsAt) - now : undefined
          return (
            <Box flexDirection="column">
              <Text>
                <Text bold>{windowLabel(w.kind).padEnd(3)}</Text>{' '}
                <Text color={levelColor(w.percentUsed)}>{bar(w.percentUsed, barW)}</Text>{' '}
                <Text bold color={levelColor(w.percentUsed)}>
                  {`${w.percentUsed.toFixed(0)}%`.padStart(4)}
                </Text>
              </Text>
              <Text dimColor>
                {'    '}
                {series.length > 1 ? sparkline(series, Math.max(4, barW - 2), 100) : ''}
                {reset !== undefined ? `${series.length > 1 ? '  ' : ''}↻ ${fmtDuration(reset)}` : ''}
              </Text>
            </Box>
          )
        })}
        {snap && (
          <Text>
            <Text bold>ctx</Text>{' '}
            <Text color={levelColor(snap.contextPercent ?? 0)}>{bar(snap.contextPercent ?? 0, barW)}</Text>{' '}
            <Text bold>{`${snap.contextPercent ?? 0}%`.padStart(4)}</Text>
          </Text>
        )}
        {snap && (
          <Text dimColor>
            {'    '}
            {fmtTokens(snap.contextTokens)} / {fmtTokens(snap.contextWindow)} tokens
          </Text>
        )}
      </Box>
    )

    const last = sys.at(-1)
    const memPct = last ? (last.memUsed / last.memTotal) * 100 : 0
    const sysSpan = Math.max(4, barW)
    const cores = (last?.cores ?? []).slice(0, inner - 4)
    const systemCard = (
      <Box flexDirection="column" borderStyle="round" borderColor="claude" borderDimColor paddingX={1} marginBottom={1}>
        <Box justifyContent="space-between">
          <Text bold color="claude">
            System
          </Text>
          <Text dimColor>
            {last
              ? `${last.cores?.length ? `${last.cores.length} cores · ` : ''}${fmtDuration(now - last.at)} ago`
              : ''}
          </Text>
        </Box>
        {!last ? (
          <Text dimColor>Reading CPU and memory…</Text>
        ) : (
          <Box flexDirection="column">
            <Text>
              <Text bold>cpu</Text> <Text color={levelColor(last.cpu)}>{bar(last.cpu, barW)}</Text>{' '}
              <Text bold color={levelColor(last.cpu)}>
                {`${last.cpu.toFixed(0)}%`.padStart(4)}
              </Text>
            </Text>
            {sys.length > 1 && (
              <Text dimColor>
                {'    '}
                {sparkline(sys.map(x => x.cpu), sysSpan, 100)}
              </Text>
            )}
            {cores.length > 0 && (
              <Text>
                {'    '}
                {cores.map(c => (
                  <Text color={levelColor(c)}>{sparkline([c], 1, 100)}</Text>
                ))}
              </Text>
            )}
            <Text>
              <Text bold>mem</Text> <Text color={levelColor(memPct)}>{bar(memPct, barW)}</Text>{' '}
              <Text bold color={levelColor(memPct)}>
                {`${memPct.toFixed(0)}%`.padStart(4)}
              </Text>
            </Text>
            <Text dimColor wrap="truncate-end">
              {'    '}
              {sys.length > 1 ? `${sparkline(sys.map(x => (x.memUsed / x.memTotal) * 100), Math.max(4, barW - 14), 100)}  ` : ''}
              {fmtBytes(last.memUsed)} / {fmtBytes(last.memTotal)}
            </Text>
          </Box>
        )}
      </Box>
    )

    const span = Math.min(TIMELINE_MAX, Math.max(10, inner - 6))
    const mins = minutes(tl, now, span)
    const tokSeries = mins.map(b => b.tokens)
    const toolSeries = mins.map(b => b.tools)
    const last15 = mins.slice(-15)
    const tokPerMin = last15.reduce((s, b) => s + b.tokens, 0) / last15.length
    const costPerHour = (last15.reduce((s, b) => s + b.cost, 0) / last15.length) * 60
    const peakTok = Math.max(0, ...tokSeries)
    const activityCard = (
      <Box flexDirection="column" borderStyle="round" borderColor="claude" borderDimColor paddingX={1} marginBottom={1}>
        <Box justifyContent="space-between">
          <Text bold color="claude">
            Activity
          </Text>
          <Text dimColor>last {span}m</Text>
        </Box>
        {tl.length === 0 ? (
          <Text dimColor>No activity yet.</Text>
        ) : (
          <Box flexDirection="column">
            <Text>
              <Text dimColor>tok </Text>
              <Text color="claude">{sparkline(tokSeries, span)}</Text>
            </Text>
            <Text>
              <Text dimColor>tool </Text>
              <Text color="suggestion">{sparkline(toolSeries, span)}</Text>
            </Text>
            <Text dimColor wrap="truncate-end">
              {clip(
                `${fmtTokens(Math.round(tokPerMin))}/min · peak ${fmtTokens(peakTok)} · ~${fmtUsd(costPerHour)}/h`,
                inner,
              )}
            </Text>
          </Box>
        )}
      </Box>
    )

    const filterBar = (
      <Box justifyContent="space-between" marginBottom={1}>
        <Text>
          <Text bold color="claude">
            Agents
          </Text>
          <Text dimColor>
            {'  '}
            {active.length} active · {fmtUsd(agentsCost)}
          </Text>
        </Text>
        <Box gap={1}>
          {(['active', 'all', 'done'] as const).map(f => (
            <Button
              key={`filter:${f}`}
              plain
              dimColor={mode !== f}
              hotkey={f === 'active' ? 'a' : f === 'all' ? 'l' : 'd'}
              label={mode === f ? `[${f}]` : f}
              onPress={setFilter(f)}
            />
          ))}
        </Box>
      </Box>
    )

    const card = (a: AgentInfo) => {
      const s = stats[a.id]
      const isOpen = open === a.id
      const isHalted = halted[a.id] !== undefined
      const ctxPct = s ? Math.min(100, Math.round((s.contextTokens / ctxWindow) * 100)) : 0
      const label = a.name ?? (a.description || a.type)
      const age = s ? fmtDuration((isActive(a.status) ? now : s.lastSeenAt) - s.firstSeenAt) : ''
      const current = s?.activity.at(-1)
      const doing =
        current && isActive(a.status)
          ? `${current.state === 'running' ? '▸' : '·'} ${current.tool}${current.detail ? ` ${current.detail}` : ''}`
          : a.status === 'completed'
            ? 'finished'
            : isHalted
              ? 'stopping…'
              : a.status === 'running'
                ? 'thinking…'
                : a.status
      return (
        <Box
          key={`card:${a.id}`}
          flexDirection="column"
          borderStyle="round"
          borderColor={isOpen ? 'claude' : statusColor(a.status)}
          borderDimColor={!isOpen && !isActive(a.status)}
          paddingX={1}
        >
          <Box justifyContent="space-between">
            <Button key={`agent:${a.id}`} plain onPress={toggle(a.id)}>
              <Text color={statusColor(a.status)}>{statusGlyph(a.status)} </Text>
              <Text bold>{clip(label, inner - 12)}</Text>
            </Button>
            <Text bold color={s && s.costUsd >= 1 ? 'warning' : undefined}>
              {s ? fmtUsd(s.costUsd) : ''}
            </Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {clip(`${a.type} · ${shortModel(s?.model)}${age ? ` · ${age}` : ''}`, inner)}
          </Text>
          <Text color={current?.state === 'failed' ? 'error' : isActive(a.status) ? 'suggestion' : undefined} dimColor={!isActive(a.status)} wrap="truncate-end">
            {clip(doing, inner)}
          </Text>
          {s && s.steps > 0 && (
            <Text>
              <Text color={levelColor(ctxPct)}>{bar(ctxPct, Math.max(6, inner - 14))}</Text>
              <Text dimColor> {fmtTokens(s.contextTokens)} ctx</Text>
            </Text>
          )}
          {isOpen && s && (
            <Box flexDirection="column" marginTop={1}>
              {s.contextHistory.length > 1 && (
                <Text dimColor>ctx {sparkline(s.contextHistory, Math.max(4, inner - 4), ctxWindow)}</Text>
              )}
              <Text dimColor>
                ↑ {fmtTokens(s.inputTokens)} in · {fmtTokens(s.cacheReadTokens)} cached · {fmtTokens(s.cacheWriteTokens)} written
              </Text>
              <Text dimColor>
                ↓ {fmtTokens(s.outputTokens)} out · {s.steps} req · {s.toolCalls} tools
              </Text>
              {s.activity.length > 0 && <Text bold>Recent</Text>}
              {[...s.activity].reverse().map(act => (
                <Text
                  color={act.state === 'failed' ? 'error' : act.state === 'running' ? 'suggestion' : undefined}
                  dimColor={act.state === 'done'}
                  wrap="truncate-end"
                >
                  {clip(
                    `${act.state === 'running' ? '▸' : act.state === 'failed' ? '✗' : '✓'} ${act.tool} ${act.detail}  ${fmtDuration(now - act.at)}`,
                    inner,
                  )}
                </Text>
              ))}
            </Box>
          )}
          {isOpen && (
            <Box gap={1} marginTop={1}>
              <Button key={`view:${a.id}`} variant="primary" onPress={view(a.id)}>
                View
              </Button>
              {isActive(a.status) && !isHalted && (
                <Button key={`stop:${a.id}`} onPress={stop(a.id, label)}>
                  Stop
                </Button>
              )}
              <Button key={`close:${a.id}`} dimColor onPress={toggle(a.id)}>
                Close
              </Button>
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {usageCard}
        {systemCard}
        {activityCard}
        {filterBar}
        {shown.length === 0 && (
          <Text dimColor>
            {mode === 'active' && list.length > 0 ? 'No active agents. Press l for all.' : 'No agents yet.'}
          </Text>
        )}
        {shown.slice(0, 12).map(card)}
      </Box>
    )
  })
}
