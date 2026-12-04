import { atom, read, update } from 'claude-code'
import type { Register, SessionRateLimit, TurnUsage } from 'claude-code'

import type { Medidor } from '../types'

const VAZIO: Medidor = { inicio: null, atual: null, zeraEm: null, guardado: 0, tokens: 0 }
const medidor = atom({ plugin: 'medidor-de-uso', key: 'medidor' } as const, VAZIO)

const DIA = 24 * 60 * 60 * 1000

const semanal = (limites: readonly SessionRateLimit[]) =>
  limites.find(l => l.kind === 'seven_day')

/** Junta uma leitura nova do limite semanal ao que já temos. */
const anotar = (m: Medidor, leitura: SessionRateLimit | undefined): Medidor => {
  if (!leitura) return m
  const agora = leitura.percentUsed
  const zeraEm = leitura.resetsAt ?? m.zeraEm

  if (m.inicio === null) return { ...m, inicio: agora, atual: agora, zeraEm }

  const anterior = m.atual ?? m.inicio
  const zeraMudou =
    leitura.resetsAt !== undefined &&
    m.zeraEm !== null &&
    Date.parse(leitura.resetsAt) - Date.parse(m.zeraEm) > DIA
  // A semana virou no meio da sessão: guarda o que foi gasto na semana velha.
  if (zeraMudou || agora + 1 < anterior) {
    const gastoVelho = Math.max(0, anterior - m.inicio)
    return { ...m, guardado: m.guardado + gastoVelho, inicio: 0, atual: agora, zeraEm }
  }

  return { ...m, atual: agora, zeraEm }
}

const somaTokens = (u: TurnUsage | undefined) =>
  u
    ? u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
    : 0

const virgula = (n: number, casas: number) => n.toFixed(casas).replace('.', ',')

const porcento = (n: number) => (n < 0.1 ? 'menos de 0,1%' : `${virgula(n, 1)}%`)

const tokensBR = (n: number) =>
  n >= 1_000_000 ? `${virgula(n / 1_000_000, 1)} mi` : n >= 1000 ? `${Math.round(n / 1000)} mil` : `${n}`

/** A linha que aparece no fim de cada resposta e acima da caixa de texto. */
export const linha = (m: Medidor) => {
  const tokens = `${tokensBR(m.tokens)} tokens`
  if (m.inicio === null || m.atual === null) {
    return `📊 Sessão até agora: ${tokens} · % semanal ainda sem leitura`
  }
  const gasto = m.guardado + Math.max(0, m.atual - m.inicio)

  return `📊 Sessão até agora: ${porcento(gasto)} da semana · ${tokens} · semana toda: ${virgula(m.atual, 0)}%`
}

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    await update($, medidor, m => anotar(m, semanal(e.rateLimits)))

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    const uso = await $.session.usage()
    const m = await update($, medidor, v => ({
      ...anotar(v, semanal(uso.rateLimits)),
      tokens: v.tokens + somaTokens(e.usage),
    }))

    // Só escreve embaixo das respostas da conversa principal (não de subagentes).
    if (e.agentId !== undefined || e.reason !== 'answer') return r

    return { ...r, text: linha(m) }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const m = await read($, medidor)
    if (e.props.hasSurvey || (m.tokens === 0 && m.inicio === null)) return next(e)
    const { Text } = $.ui.resolve(e)

    return <Text dimColor>{linha(m)}</Text>
  })
}
