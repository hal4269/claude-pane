import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { AgentInfo } from 'claude-code'

import { costOf, describeCall, fmtBytes, minutes, parseLinux, parseMac, parseWindows, planName, sparkline } from '../hooks/register'

const PANE = {
  plugin: 'agent-pane',
  component: 'Pane',
  requestId: 'agent-pane',
  props: {
    title: 'Agents',
    isFocused: false,
    bodyColumns: 48,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const LOGIN = JSON.stringify({
  oauthAccount: {
    displayName: 'Test User',
    emailAddress: 'test@example.com',
    organizationName: 'Example Org',
    organizationType: 'claude_max',
    userRateLimitTier: 'default_claude_max_20x',
  },
})

const WIN_OUT = JSON.stringify({
  t: 16 * 1024 * 1024,
  f: 4 * 1024 * 1024,
  p: [
    { Name: '1', PercentProcessorTime: 90 },
    { Name: '0', PercentProcessorTime: 10 },
    { Name: '_Total', PercentProcessorTime: 50 },
  ],
})

const AGENTS: AgentInfo[] = [
  { id: 'a1', description: 'Search the repo', type: 'Explore', status: 'running' },
  { id: 'a2', description: 'Write the docs', type: 'general-purpose', status: 'completed' },
]

// Stand in for the engine beneath the plugin.
const engine = (on: Parameters<TestBody>[1], calls: string[] = [], agents: AgentInfo[] = AGENTS) => {
  on('clock.now', () => ({ value: Date.parse('2098-12-31T22:00:00Z') }))
  on('clock.every', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'agent-pane' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.identity', () => ({ value: { deny: 'not a managed mod' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('env.get', (_, e) => ({ value: (e as { name: string }).name === 'USERPROFILE' ? 'C:/Users/test' : undefined }))
  on('fs.read', () => ({ value: LOGIN }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200000 }, rateLimits: [] },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('agent.list', () => ({ value: agents }))
  on('session.info', () => ({ value: { platform: 'windows', isHosted: false, transcriptPath: '' } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: WIN_OUT, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('tool.call', (_, e) => {
    calls.push((e as { tool: string }).tool)
    return { result: {} }
  })
}

const start = async ($: Parameters<TestBody>[0]) => {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const pct of [30, 42]) {
    await $.session.measure({
      context: { window: 200000, tokens: 50000, percent: 25 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: pct, resetsAt: '2099-01-01T00:00:00Z' },
        { kind: 'seven_day', percentUsed: 12.5 },
      ],
      cost: { usd: 1.23 },
      changed: ['context', 'rateLimits', 'cost'],
    })
  }
}

test('header shows the signed-in account, usage and history', async ($, on) => {
  engine(on)
  await start($)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Max 20x/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /test@example\.com/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^opus-5-5$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Example Org|Test User/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /42%/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /↻ 2h00/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /[▁▂▃▄▅▆▇█]{2}/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^System$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /2 cores/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /75%/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /12G \/ 16G/ })).toBeTruthy()
    await ui.unmount()
  }
})

test('an agent shows what it is doing; filter, expand and stop work', async ($, on) => {
  const calls: string[] = []
  engine(on, calls)
  await start($)
  await $.tool.call({ tool: 'Grep', pattern: 'TODO', tool_use_id: 't1', agentId: 'a1' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Grep "TODO"/ })).toBeTruthy()
  // The tool call landed in this minute's activity bucket.
  expect(await ui.find({ type: 'Text', text: /^Activity$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /█$/ })).toBeTruthy()
  // Active filter hides the finished agent.
  expect(await ui.find({ type: 'Text', text: /Write the docs/ })).toBeUndefined()

  await ui.press({ key: 'filter:all' })
  expect(await ui.find({ type: 'Text', text: /Write the docs/ })).toBeTruthy()

  await ui.press({ key: 'agent:a1' })
  expect(await ui.find({ key: 'stop:a1' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /1 tools/ })).toBeTruthy()

  await ui.press({ key: 'stop:a1' })
  expect(calls).toContain('TaskStop')
  // After a stop, the agent's next tool call is refused.
  const r = await $.tool.call({ tool: 'Read', file_path: 'x', tool_use_id: 't2', agentId: 'a1' } as never)
  expect('deny' in (r as object) && (r as { deny?: string }).deny).toBeTruthy()
  await ui.unmount()
})

test('helpers: cost, plan, call summary, sparkline', () => {
  const u = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  expect(costOf('claude-opus-5-5', u).toFixed(4)).toBe('6.0000')
  expect(costOf('claude-haiku-5-5', u).toFixed(4)).toBe('0.1500')
  expect(costOf('claude-sonnet-5-5', u).toFixed(4)).toBe('3.0000')
  expect(planName('claude_pro', 'default_claude_ai')).toBe('Pro')
  expect(describeCall('Bash', { command: 'ls -la', description: 'List files' })).toBe('List files')
  expect(describeCall('Read', { file_path: 'C:\\a\\b\\c.ts' })).toBe('c.ts')
  expect(sparkline([0, 50, 100], 3, 100)).toBe('▁▅█')
  const filled = minutes([{ at: 120_000, tokens: 5, tools: 1, requests: 1, cost: 0 }], 185_000, 3)
  expect(filled.map(b => b.tokens).join(',')).toBe('0,5,0')
})

test('system parsers: windows, linux, macos', () => {
  const w = parseWindows(WIN_OUT)!
  expect(w.cpu).toBe(50)
  expect(w.cores!.join(',')).toBe('10,90')
  expect(Math.round((w.memUsed / w.memTotal) * 100)).toBe(75)

  const mem = 'MemTotal:       8000000 kB\nMemAvailable:   2000000 kB\n'
  const a = parseLinux('cpu  100 0 100 800 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0\n' + mem, undefined)
  const b = parseLinux('cpu  200 0 200 1400 0 0 0 0\ncpu0 200 0 200 1400 0 0 0 0\n' + mem, a.jiffies)
  expect(Math.round(b.reading!.cpu)).toBe(25)
  expect(b.reading!.cores!.map(Math.round).join(',')).toBe('25')
  expect(b.reading!.memUsed).toBe(6000000 * 1024)

  const top =
    'CPU usage: 1% user, 1% sys, 98% idle\nPhysMem: 9G used\nCPU usage: 10.0% user, 20.0% sys, 70.0% idle\nPhysMem: 12G used (2G wired), 4G unused.'
  const m = parseMac(top, '17179869184\n')!
  expect(m.cpu).toBe(30)
  expect(fmtBytes(m.memUsed)).toBe('12G')
})

test('an empty session draws placeholders', async ($, on) => {
  engine(on, [], [])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /No agents yet/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Waiting for a rate-limit reading/ })).toBeTruthy()
  await ui.unmount()
})
