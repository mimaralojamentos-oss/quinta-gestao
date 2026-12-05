// Que quadro elétrico (tabela meters) corresponde a uma fatura EDP.
//
// Saiu da rota /api/process-document (ciclo 00031) para o reprocessamento de
// documentos usar exatamente o mesmo critério. Por ordem:
//  1. nº de contrato EDP;
//  2. CPE — vem muitas vezes com espaços no PDF ("PT 0002 000 067 478 355 HS")
//     e está gravado sem espaços em meters, por isso compara-se normalizado;
//     é o que liga as faturas de prestação do 9005, que não trazem contrato;
//  3. nome do quadro no nome do ficheiro (ex: "EDP 9005" → "Quadro 9005 - painéis");
//  4. só o número do quadro no nome do ficheiro (ex: "9005").

export interface QuadroEletrico {
  id: string
  name: string
  contract_number: string | null
  cpe: string | null
}

export type MotivoDoQuadro = 'contrato' | 'CPE' | 'nome do ficheiro' | 'número do quadro'

export const normalizarCodigo = (v: unknown) => String(v ?? '').replace(/[\s.\-]/g, '').toUpperCase()

export function encontrarQuadro<M extends QuadroEletrico>(
  meters: M[],
  extracted: { edp_contract_number?: unknown; edp_cpe?: unknown },
  fileName: string,
): { meter: M; motivo: MotivoDoQuadro } | null {
  if (extracted.edp_contract_number) {
    const alvo = normalizarCodigo(extracted.edp_contract_number)
    const m = meters.find(q => q.contract_number && normalizarCodigo(q.contract_number) === alvo)
    if (m) return { meter: m, motivo: 'contrato' }
  }

  if (extracted.edp_cpe) {
    const alvo = normalizarCodigo(extracted.edp_cpe)
    const m = meters.find(q => q.cpe && normalizarCodigo(q.cpe) === alvo)
    if (m) return { meter: m, motivo: 'CPE' }
  }

  const ficheiro = fileName.toLowerCase().replace(/\s+/g, '')
  for (const m of meters) {
    const nome = m.name.toLowerCase().replace(/^quadro/, '').replace(/\s+/g, '')
    if (nome && ficheiro.includes(nome)) return { meter: m, motivo: 'nome do ficheiro' }
  }

  for (const m of meters) {
    const num = m.name.match(/\d{3,}/)?.[0]
    if (num && new RegExp(`edp.{0,3}${num}`).test(ficheiro)) return { meter: m, motivo: 'número do quadro' }
  }

  return null
}
