/**
 * O que o medidor guarda durante a sessão.
 */
export type Medidor = {
  /** % semanal na primeira leitura da sessão (o "ponto de partida"). */
  inicio: number | null
  /** % semanal na leitura mais recente. */
  atual: number | null
  /** Quando a semana zera (ISO), da leitura mais recente. */
  zeraEm: string | null
  /** % que a sessão gastou numa semana que já virou (se a semana virou no meio). */
  guardado: number
  /** Tokens somados de todas as respostas (incluindo subagentes). */
  tokens: number
}

declare module 'claude-code' {
  interface PluginState {
    'medidor-de-uso': { medidor: Medidor }
  }
}
