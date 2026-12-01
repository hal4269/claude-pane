export type Activity = {
  id: string
  tool: string
  /** A short summary of the call's input: a command, a file, a pattern. */
  detail: string
  at: number
  state: 'running' | 'done' | 'failed'
}

export type AgentStat = {
  id: string
  model?: string
  steps: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Estimated USD, priced per request by the model that answered it. */
  costUsd: number
  /** Prompt size of the agent's last request: its live context fill. */
  contextTokens: number
  /** Context fill after each request, newest last (at most 24). */
  contextHistory: number[]
  toolCalls: number
  /** The latest tool calls, newest last (at most 8). */
  activity: Activity[]
  firstSeenAt: number
  lastSeenAt: number
}

export type RateWindow = { kind: string; percentUsed: number; resetsAt?: string }

export type UsageSnapshot = {
  rateLimits: RateWindow[]
  contextTokens?: number
  contextWindow: number
  contextPercent?: number
  costUsd?: number
}

/** One reading of the rate-limit windows, for the history sparklines. */
export type UsageSample = { at: number; windows: Record<string, number> }

/** Who the session is signed in as, from identity() or the login record. */
export type AccountInfo = {
  kind?: string
  name?: string
  email?: string
  organization?: string
  plan?: string
  tier?: string
  model?: string
}

/** One minute of activity across the main session and every agent. */
export type ActivityBucket = { at: number; tokens: number; tools: number; requests: number; cost: number }

/** One reading of the machine's CPU and memory. */
export type SystemSample = {
  at: number
  /** Whole-machine CPU busy, 0-100. */
  cpu: number
  /** Per-core CPU busy, 0-100, when the platform reports it. */
  cores?: number[]
  memUsed: number
  memTotal: number
}

export type AgentFilter = 'active' | 'all' | 'done'

declare module 'claude-code' {
  interface PluginState {
    'agent-pane': {
      agents: Shaped<Record<string, AgentStat>>
      usage: Shaped<UsageSnapshot | null>
      history: Shaped<UsageSample[]>
      filter: Shaped<AgentFilter>
      expanded: Shaped<string | null>
      stopped: Shaped<Record<string, number>>
      account: Shaped<AccountInfo | null>
      timeline: Shaped<ActivityBucket[]>
      system: Shaped<SystemSample[]>
      tick: number
    }
  }
}
