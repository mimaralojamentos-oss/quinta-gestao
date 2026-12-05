// Prompt de extração das faturas EDP (eletricidade).
//
// Partilhado pela rota /api/process-document (carregamento) e pelo
// reprocessamento de documentos (scripts/reprocessar-documentos.mjs), para os
// dois lerem as faturas da mesma maneira.
//
// Os três últimos campos (prestação, nota de crédito, fatura retificada) foram
// acrescentados no ciclo 00031: a EDP emite notas de crédito que anulam uma
// fatura e uma refaturação que a substitui. A rota ainda não os usa; servem
// para o reprocessamento e para a regra das notas de crédito, quando for
// decidida.
export const INSTRUCAO_SO_JSON = 'Responde APENAS com um objeto JSON válido. Não incluas markdown, não incluas ```json, não incluas nenhum texto antes ou depois do JSON.\n\n'

// Nota de crédito EDP: anula (ou corrige) uma fatura anterior. Não é consumo
// nem despesa nova: não cria leitura no quadro nem despesa, e o valor fica
// negativo. Reconhece-se pelo campo da IA ou pelo número ("NC2026 ...").
export function ehNotaCredito(extracted: { edp_is_nota_credito?: unknown; doc_number?: unknown } | null | undefined): boolean {
  if (!extracted) return false
  return extracted.edp_is_nota_credito === true || /^NC/i.test(String(extracted.doc_number ?? '').trim())
}

export const PROMPT_FATURA_EDP = `Extrai os seguintes dados desta fatura EDP em JSON (sem markdown, só JSON puro).

IMPORTANTE sobre o valor ("amount"):
- Muitas faturas EDP são do plano "Conta Certa" (prestações mensais fixas). Nessas, o destaque "Quanto tenho a pagar?" mostra 0 € porque o débito direto já foi cobrado, e existe uma linha "Valor já pago" negativa. NÃO uses esses valores.
- Nesse caso, o valor correto é o total da fatura, que aparece na secção "Prestações" como "Valor: X €" e corresponde à mensalidade com IVA incluído (ex: mensalidade 530,90 € + IVA 122,10 € = 653,00 €).
- Regra geral: "amount" é sempre o valor total da fatura com IVA, positivo, mesmo que já tenha sido pago.
- Muitos PDFs EDP juntam DUAS faturas: "Eletricidade" e "Contribuição Audiovisual", cada uma com o seu número e o seu "Valor". Nesse caso "amount" é a SOMA das duas, que é o "Quanto tenho a pagar?" (ex: 420,45 € + 3,02 € = 423,47 €). O "doc_number" é o da fatura de Eletricidade.

IMPORTANTE sobre a leitura ("edp_reading_value"):
- Se o contador mostrar vários registos (Vazio, Ponta, Cheias), usa SÓ o valor de Vazio. Não somes os registos: é o Vazio que fica guardado como leitura do quadro.

{
  "doc_number": "número da fatura",
  "supplier_name": "nome do fornecedor",
  "supplier_nif": "NIF do fornecedor (só números)",
  "buyer_name": "nome do comprador",
  "buyer_nif": "NIF do comprador (só números)",
  "amount": valor total da fatura com IVA (número positivo sem símbolo),
  "doc_date": "data de emissão no formato YYYY-MM-DD",
  "items_summary": "resumo em português, máximo 200 caracteres",
  "category": "edp",
  "edp_contract_number": "código de contrato EDP (ex: 160807307528), null se não existir",
  "edp_cpe": "CPE tal como aparece no documento, ex: PT0002000003480097WQ (pode vir com espaços)",
  "edp_meter_number": "número do contador",
  "edp_reading_value": valor numérico da leitura actual do contador (null se a fatura não tiver leitura, como nas de prestação),
  "edp_reading_date": "data da leitura no formato YYYY-MM-DD (null se não existir)",
  "edp_kwh_consumed": número total de kWh consumidos faturados (null se não existir),
  "edp_is_prestacao": true se for fatura de prestação/mensalidade do plano Conta Certa, false caso contrário,
  "edp_prestacao": "número da prestação tal como aparece, ex: 6 de 11 (null se não existir)",
  "edp_is_nota_credito": true se o documento for uma NOTA DE CRÉDITO (anula ou corrige uma fatura anterior), false caso contrário,
  "edp_fatura_retificada": "número da fatura que a nota de crédito anula/retifica, ex: FT2026 K3126/310002656130 (null se não for nota de crédito)"
}`
