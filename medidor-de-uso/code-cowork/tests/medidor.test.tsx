import { expect, test } from 'claude-code/testing'

const uso = (pct: number | null) => ({
  startedAt: 0,
  context: { window: 200000 },
  rateLimits:
    pct === null ? [] : [{ kind: 'seven_day', percentUsed: pct, resetsAt: '2026-12-08T10:00:00Z' }],
})

const resposta = (tokens: number, agentId?: string) => ({
  answer: 'ok',
  durationMs: 1000,
  isAborted: false,
  turnId: `t${Math.random()}`,
  reason: 'answer' as const,
  ...(agentId ? { agentId } : {}),
  usage: {
    input_tokens: tokens,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    model: 'x',
  },
})

const BAND = {
  plugin: 'medidor-de-uso',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

test('soma o gasto da sessão e escreve a linha embaixo da resposta', async ($, on) => {
  let pct = 34
  on('session.usage', () => ({ value: uso(pct) }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  const r1 = await $.turn.complete(resposta(120_000))
  expect(r1.text).toBe('📊 Sessão até agora: menos de 0,1% da semana · 120 mil tokens · semana toda: 34%')

  pct = 34.6
  await $.turn.complete(resposta(500_000, 'sub1'))
  pct = 34.8
  const r3 = await $.turn.complete(resposta(600_000))
  expect(r3.text).toBe('📊 Sessão até agora: 0,8% da semana · 1,2 mi tokens · semana toda: 35%')

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const t = await ui.find({ type: 'Text', text: /Sessão até agora/ })
    expect(t?.text).toBe('📊 Sessão até agora: 0,8% da semana · 1,2 mi tokens · semana toda: 35%')
    await ui.unmount()
  }
})

test('não escreve nada embaixo de resposta de subagente', async ($, on) => {
  on('session.usage', () => ({ value: uso(10) }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const r = await $.turn.complete(resposta(1000, 'sub1'))
  expect(r.text).toBe('ok')
})

test('sem leitura do limite (fora da assinatura) ainda mostra os tokens', async ($, on) => {
  on('session.usage', () => ({ value: uso(null) }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const r = await $.turn.complete(resposta(800))
  expect(r.text).toBe('📊 Sessão até agora: 800 tokens · % semanal ainda sem leitura')
})

test('semana que vira no meio da sessão não zera o que já foi gasto', async ($, on) => {
  let leitura = { kind: 'seven_day', percentUsed: 90, resetsAt: '2026-12-08T10:00:00Z' }
  on('session.usage', () => ({ value: { ...uso(0), rateLimits: [leitura] } }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.turn.complete(resposta(1000))
  leitura = { ...leitura, percentUsed: 92 }
  await $.turn.complete(resposta(1000))
  leitura = { kind: 'seven_day', percentUsed: 0.5, resetsAt: '2026-12-15T10:00:00Z' }
  const r = await $.turn.complete(resposta(1000))
  expect(r.text).toBe('📊 Sessão até agora: 2,5% da semana · 3 mil tokens · semana toda: 1%')
})

test('a barra fica quieta antes da primeira resposta', async ($, on) => {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Sessão/ })).toBe(undefined)
  await ui.unmount()
})
