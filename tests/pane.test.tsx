import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'agent-pane',
  component: 'Pane',
  requestId: 'agent-pane',
  props: {
    title: 'Agents',
    isFocused: false,
    bodyColumns: 44,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('the pane shows 5h / 1w usage and a running agent with its tokens', async ($, on) => {
  on('clock.now', () => ({ value: Date.parse('2098-12-31T22:00:00Z') }))
  on('clock.every', () => ({ value: { cancel: () => {} } }))
  on('command.register', () => ({ value: { command: 'agent-pane' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200000 }, rateLimits: [] },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('agent.list', () => ({
    value: [{ id: 'a1', description: 'Search the repo', type: 'Explore', status: 'running' }],
  }))
  on('tool.call', () => ({ result: {} }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    context: { window: 200000, tokens: 50000, percent: 25 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 42, resetsAt: '2099-01-01T00:00:00Z' },
      { kind: 'seven_day', percentUsed: 12.5 },
    ],
    cost: { usd: 1.23 },
    changed: ['context', 'rateLimits', 'cost'],
  })
  await $.tool.call({ tool: 'Grep', pattern: 'x', tool_use_id: 't1', agentId: 'a1' } as never)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /5h/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /1w/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /42%/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Search the repo/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /1 tools \(Grep\)/ })).toBeTruthy()
    await ui.unmount()
  }
})

test('an empty session draws placeholders', async ($, on) => {
  on('clock.now', () => ({ value: Date.parse('2098-12-31T22:00:00Z') }))
  on('clock.every', () => ({ value: { cancel: () => {} } }))
  on('agent.list', () => ({ value: [] }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /No agents yet/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /No rate-limit reading yet/ })).toBeTruthy()
  await ui.unmount()
})
