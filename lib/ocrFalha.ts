// Falhas da leitura automática (OCR) de documentos.
//
// Antes, quando a IA falhava, a rota process-document apanhava o erro, gravava
// o documento com todos os campos a null e respondia "sucesso" — ninguém sabia
// (ciclo 00031: faturas EDP de 05/12/2026 arquivadas vazias). Agora o resultado
// leva um aviso e o documento fica marcado para se poder listar e reprocessar.
//
// Marcador (sem alterar o schema): ocr_done = false E items_summary a começar
// por OCR_FALHOU_PREFIXO. O ocr_done = false sozinho não chega, porque os
// documentos manuais e os recibos de trabalhadores também nascem assim.
//
// Listar os documentos por reprocessar:
//   select id, original_name, items_summary from documents
//   where ocr_done = false and items_summary like 'Leitura automática falhou%';

export const OCR_FALHOU_PREFIXO = 'Leitura automática falhou'

// Campos que, se vierem todos vazios, querem dizer que a IA não leu nada.
const CAMPOS_ESSENCIAIS = ['doc_number', 'doc_date', 'amount', 'supplier_name'] as const

function vazio(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
}

export function extracaoVazia(extracted: Record<string, unknown> | null | undefined): boolean {
  if (!extracted || typeof extracted !== 'object') return true
  return CAMPOS_ESSENCIAIS.every(c => vazio(extracted[c]))
}

// Traduz o erro da IA numa frase curta para o ecrã. Decide pelo código HTTP
// do erro da API (o SDK põe-no em .status), não pelo texto da mensagem.
export function motivoDaFalha(e: unknown): string {
  const status = (e as { status?: unknown } | null)?.status
  if (typeof status === 'number') {
    if (status === 404) return 'modelo de IA indisponível (404); é preciso atualizar o modelo no código'
    if (status === 401 || status === 403) return `chave da API da Anthropic recusada (${status})`
    if (status === 429) return 'limite de pedidos da Anthropic atingido (429); tenta mais tarde'
    if (status === 529 || status >= 500) return `serviço da Anthropic indisponível (${status}); tenta mais tarde`
    if (status === 400) return 'pedido recusado pela Anthropic (400); pode ser falta de saldo ou ficheiro inválido'
    return `erro da API da Anthropic (${status})`
  }
  const msg = e instanceof Error ? e.message : String(e ?? '')
  return msg ? msg.slice(0, 200) : 'erro desconhecido'
}

export function resumoPorReprocessar(motivo: string): string {
  return `${OCR_FALHOU_PREFIXO}: ${motivo}. Documento por reprocessar.`.slice(0, 500)
}

// Os dois campos de documents que dizem se a leitura correu bem. Usado pela
// rota process-document ao gravar e pelo reprocessamento.
export function camposDeLeitura(
  ocrAviso: string | null,
  itemsSummary: string | null | undefined,
  tentouLer: boolean,
): { items_summary: string | null; ocr_done: boolean } {
  if (ocrAviso) return { items_summary: resumoPorReprocessar(ocrAviso), ocr_done: false }
  return { items_summary: itemsSummary ?? null, ocr_done: tentouLer }
}

export function estaPorReprocessar(doc: { ocr_done?: boolean | null; items_summary?: string | null }): boolean {
  return doc.ocr_done === false && (doc.items_summary ?? '').startsWith(OCR_FALHOU_PREFIXO)
}
