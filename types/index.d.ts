export type AgentStat = {
  id: string
  model?: string
  steps: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Prompt size of the agent's last request: its live context fill. */
  contextTokens: number
  toolCalls: number
  lastTool?: string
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

declare module 'claude-code' {
  interface PluginState {
    'agent-pane': {
      agents: Shaped<Record<string, AgentStat>>
      usage: Shaped<UsageSnapshot | null>
      tick: number
    }
  }
}
