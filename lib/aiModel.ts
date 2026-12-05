import type Anthropic from '@anthropic-ai/sdk'

// Modelo de IA usado em toda a app (OCR de faturas, extratos, contratos, emails).
//
// Um só sítio de propósito: o 'claude-sonnet-4-5' foi retirado pela Anthropic a
// 30/11/2026 e a API passou a responder 404 em todas as rotas que o tinham
// escrito à mão. As faturas carregadas depois disso ficaram arquivadas sem
// dados (ciclo 00031). Quando este modelo for retirado, muda-se aqui.
export const AI_MODEL = 'claude-sonnet-5-5'

// Texto da resposta da IA. Os modelos atuais podem pôr um bloco de raciocínio
// ('thinking') antes do texto, por isso não se pode ler só content[0].
export function textoDaResposta(response: Anthropic.Messages.Message): string {
  return response.content
    .map(b => (b.type === 'text' ? b.text : ''))
    .join('')
}
