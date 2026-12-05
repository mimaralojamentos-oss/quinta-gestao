// Reprocessa documentos cuja leitura automática (OCR) falhou — ciclo 00031.
//
//   node --env-file=.env.local scripts/reprocessar-documentos.mjs            (ensaio: não grava nada)
//   node --env-file=.env.local scripts/reprocessar-documentos.mjs --nc=A     (ensaio com a proposta A da nota de crédito)
//   node --env-file=.env.local scripts/reprocessar-documentos.mjs --aplicar --nc=A   (grava; só depois de aprovado)
//
// O que faz, para cada documento:
//   1. descarrega o ficheiro que já está no bucket "documents" (não o volta a
//      enviar, não mexe em file_path nem em file_hash);
//   2. volta a ler a fatura com a IA (modelo e prompt de lib/, os mesmos da
//      rota /api/process-document);
//   3. diz o que faria em documents, meter_readings e expenses.
//
// Com --aplicar grava, por esta ordem de segurança:
//   · antes de qualquer escrita, guarda em .programador/backup_ciclo_00031.json
//     as linhas que vai tocar (documents, meter_readings, expenses);
//   · usa a leitura da IA guardada pelo ensaio (.programador/reprocessamento_ciclo_00031.json),
//     para gravar exatamente o que foi aprovado e não uma leitura nova;
//   · é idempotente: correr duas vezes não duplica leituras (meterReadingExists)
//     nem despesas (o documento já ligado a uma despesa é saltado).
//
// Nota de crédito e refaturação (julho de 2026, 9005): sem --nc=A não se cria
// leitura nem despesa para nenhuma das duas; só se preenchem os dados do
// documento. Ver a proposta no relatório do ciclo 00031.
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(raiz, 'package.json'))
const { createJiti } = require('jiti')
const jiti = createJiti(import.meta.url, { alias: { '@': raiz } })

const { AI_MODEL, textoDaResposta } = await jiti.import('../lib/aiModel.ts')
const { INSTRUCAO_SO_JSON, PROMPT_FATURA_EDP, ehNotaCredito } = await jiti.import('../lib/ocrPrompts.ts')
const { extracaoVazia, motivoDaFalha, camposDeLeitura } = await jiti.import('../lib/ocrFalha.ts')
const { encontrarQuadro } = await jiti.import('../lib/meterMatch.ts')
const { meterReadingExists } = await jiti.import('../lib/meterReadings.ts')
const { recusaPorRegressao } = await jiti.import('../lib/readingValidation.ts')
const { findUnlinkedExpenseByAmount, findSimilarExpenses } = await jiti.import('../lib/expenseDuplicates.ts')
const { createExpense } = await jiti.import('../lib/createExpense.ts')
const Anthropic = require('@anthropic-ai/sdk').default
const { createClient } = require('@supabase/supabase-js')

const args = process.argv.slice(2)
const APLICAR = args.includes('--aplicar')
const OPCAO_NC = args.find(a => a.startsWith('--nc='))?.slice(5) ?? null
const FICHEIRO_PLANO = path.join(raiz, '.programador', 'reprocessamento_ciclo_00031.json')
const FICHEIRO_BACKUP = path.join(raiz, '.programador', 'backup_ciclo_00031.json')
const MARCA = 'reprocessado no ciclo 00031'

// Os 8 documentos de 05/12/2026, pela ordem pedida: setembro a novembro,
// depois julho/agosto/nota de crédito, depois 9002 e Monte Trigo.
const DOCUMENTOS = [
  '3824decc-91cb-4584-b57a-eed178643efc', // 20260923 EDP 9005 Setembro
  'e5418359-54fb-488d-93e4-7152d2f7b803', // 20261022 EDP 9005 Outubro
  '4bd6182d-9b10-42fb-9ff6-7f6bcb61d662', // 20261124 EDP 9005 Novembro
  '49752d73-4e02-42c1-8772-0c80ed312c2a', // 20260804 EDP 9005 Julho refaturação
  '021b0784-8f06-4947-983d-a1a2f82e1d96', // 20260824 EDP 9005 Agosto
  '2a45ce68-44b5-4dd9-8cc3-6edc865ed23d', // 20260730 EDP 9005 Julho nota de crédito
  'a9beb2de-c0b4-4b9c-a32f-414c9cf3acd5', // 20261204 EDP 9002 Dezembro
  'b282f03f-e751-49a7-a12d-86a734f8cdc2', // 20261123 EDP Monte Trigo
]

if (APLICAR && OPCAO_NC && OPCAO_NC !== 'A') { console.error('Só existe a opção --nc=A.'); process.exit(1) }

const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
const projeto = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).host.split('.')[0]
if (projeto !== 'szjwtccjrljprettcfxm') { console.error(`Base errada (${projeto}): este reprocessamento é só da Quinta.`); process.exit(1) }

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
const euro = v => v == null ? '—' : `${Number(v).toFixed(2).replace('.', ',')} €`
// "Prestação 4 de 11" (texto livre) ou "4 de 11" / "4/11" (campo edp_prestacao) → "4 de 11".
const prestacaoDe = txt => {
  const t = String(txt ?? '')
  const m = t.match(/presta[çc][ãa]o\s*(?:n\.?º\s*)?(\d+)\s*(?:de|\/)\s*(\d+)/i) ?? t.match(/^\s*(\d+)\s*(?:de|\/)\s*(\d+)\s*$/)
  return m ? `${m[1]} de ${m[2]}` : null
}

async function lerComIA(doc) {
  const { data: blob, error } = await supabase.storage.from('documents').download(doc.file_path)
  if (error) throw new Error(`download falhou: ${error.message}`)
  const buffer = Buffer.from(await blob.arrayBuffer())
  const isPdf = doc.file_path.toLowerCase().endsWith('.pdf')
  const response = await anthropic.messages.create({
    model: AI_MODEL,
    max_tokens: 4000,
    messages: [{ role: 'user', content: [
      isPdf
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } }
        : { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: buffer.toString('base64') } },
      { type: 'text', text: INSTRUCAO_SO_JSON + PROMPT_FATURA_EDP },
    ] }],
  })
  const clean = textoDaResposta(response).replace(/```json\n?/g, '').replace(/```\n?/g, '').trim()
  let ex
  try { ex = JSON.parse(clean) } catch { throw new Error(`Resposta da IA não é JSON válido (${response.stop_reason}): ${clean.slice(0, 150)}`) }
  if (extracaoVazia(ex)) throw new Error('a IA não encontrou número, data, valor nem fornecedor no documento')
  return ex
}

// ── 1. Ler (ou reaproveitar a leitura aprovada) ──────────────────────────
const { data: docsAntes, error: errDocs } = await supabase.from('documents').select('*').in('id', DOCUMENTOS)
if (errDocs) { console.error(errDocs.message); process.exit(1) }
const porId = new Map(docsAntes.map(d => [d.id, d]))

let leituras = {}
if (APLICAR) {
  if (!existsSync(FICHEIRO_PLANO)) { console.error('Falta o ensaio aprovado (corre primeiro sem --aplicar).'); process.exit(1) }
  leituras = JSON.parse(readFileSync(FICHEIRO_PLANO, 'utf-8')).leituras
} else {
  for (const id of DOCUMENTOS) {
    const doc = porId.get(id)
    if (!doc) { leituras[id] = { erro: 'documento não encontrado' }; continue }
    try { leituras[id] = { extraido: await lerComIA(doc) } }
    catch (e) { leituras[id] = { erro: motivoDaFalha(e) } }
  }
}

// ── 2. Planear ────────────────────────────────────────────────────────────
const { data: meters } = await supabase.from('meters').select('id, name, contract_number, cpe')

// Nota de crédito → fatura anulada → refaturação (mesmo quadro, mesma prestação).
const anulacoes = []
for (const id of DOCUMENTOS) {
  const ex = leituras[id]?.extraido
  if (!ex || !ehNotaCredito(ex) || !ex.edp_fatura_retificada) continue
  const { data: anulada } = await supabase.from('documents').select('id, doc_number, doc_date, amount, expense_id, items_summary').eq('doc_number', ex.edp_fatura_retificada).maybeSingle()
  const quadro = encontrarQuadro(meters, ex, porId.get(id).original_name ?? '')?.meter ?? null
  const { data: leituraAnulada } = quadro ? await supabase.from('meter_readings').select('*').eq('meter_id', quadro.id).eq('invoice_number', ex.edp_fatura_retificada).maybeSingle() : { data: null }
  const prestacao = prestacaoDe(anulada?.items_summary)
  const refat = DOCUMENTOS.find(o => {
    const eo = leituras[o]?.extraido
    if (!eo || o === id || ehNotaCredito(eo)) return false
    const qo = encontrarQuadro(meters, eo, porId.get(o).original_name ?? '')?.meter
    return qo && quadro && qo.id === quadro.id && prestacao && prestacaoDe(eo.edp_prestacao ?? eo.items_summary) === prestacao
  }) ?? null
  anulacoes.push({ notaCredito: id, faturaAnulada: anulada, leituraAnulada, prestacao, refaturacao: refat, quadro })
}
const emDecisao = new Set(anulacoes.flatMap(a => [a.notaCredito, a.refaturacao].filter(Boolean)))

const planos = []
for (const id of DOCUMENTOS) {
  const doc = porId.get(id)
  const plano = { id, ficheiro: doc?.original_name, antes: doc && { tipo: doc.tipo, doc_number: doc.doc_number, doc_date: doc.doc_date, amount: doc.amount, expense_id: doc.expense_id, file_hash: doc.file_hash }, riscos: [] }
  planos.push(plano)
  const leitura = leituras[id]
  if (!doc || leitura?.erro) { plano.erro = leitura?.erro ?? 'documento não encontrado'; continue }
  const ex = leitura.extraido
  const nc = ehNotaCredito(ex)
  const amount = ex.amount == null ? null : (nc ? -Math.abs(Number(ex.amount)) : Number(ex.amount))

  let owner = doc.owner ?? 'N/D'
  if (ex.buyer_nif) {
    const { data: o } = await supabase.from('owners').select('name').eq('nif', ex.buyer_nif).maybeSingle()
    if (o?.name) owner = o.name
  }
  const anulacao = anulacoes.find(a => a.notaCredito === id || a.refaturacao === id)
  let resumo = ex.items_summary ?? null
  if (nc) resumo = `Nota de crédito: anula a fatura ${ex.edp_fatura_retificada ?? '?'}. ${resumo ?? ''}`.trim().slice(0, 300)
  else if (anulacao) resumo = `Refaturação de ${anulacao.faturaAnulada?.doc_number ?? '?'} (anulada pela nota de crédito). ${resumo ?? ''}`.trim().slice(0, 300)

  plano.documento = {
    tipo: 'fatura_luz', category: 'edp',
    doc_number: ex.doc_number ?? null, doc_date: ex.doc_date ?? null, amount,
    supplier_name: ex.supplier_name ?? null, supplier_nif: ex.supplier_nif ?? null,
    buyer_name: ex.buyer_name ?? null, buyer_nif: ex.buyer_nif ?? null, owner,
    ...camposDeLeitura(null, resumo, true),
    // As faturas da luz não entram no catálogo de compras (as outras 33 estão a null).
    purchase_items_status: null, purchase_items_motivo: null, purchase_items_extracted_at: null,
  }
  plano.extra = { prestacao: ex.edp_prestacao ?? null, nota_credito: nc, fatura_retificada: ex.edp_fatura_retificada ?? null, cpe: ex.edp_cpe ?? null, contrato: ex.edp_contract_number ?? null, leitura_contador: ex.edp_reading_value ?? null }

  if (ex.doc_number) {
    const { data: iguais } = await supabase.from('documents').select('id, original_name').eq('doc_number', ex.doc_number).neq('id', id)
    if (iguais?.length) plano.riscos.push(`doc_number ${ex.doc_number} já existe noutro documento: ${iguais.map(d => d.original_name).join('; ')}`)
  }

  // Quadro e leitura
  const enc = encontrarQuadro(meters, ex, doc.original_name ?? '')
  plano.quadro = enc ? `${enc.meter.name} (por ${enc.motivo})` : null
  const readingDate = ex.edp_reading_date ?? ex.doc_date ?? null
  if (anulacao && OPCAO_NC !== 'A') {
    plano.leitura = { acao: 'aguarda decisão', detalhe: 'nota de crédito / refaturação: ver proposta' }
  } else if (anulacao && nc) {
    plano.leitura = { acao: 'nenhuma', detalhe: 'nota de crédito não é consumo; a leitura da fatura anulada passa a apontar para a refaturação' }
  } else if (anulacao && !nc) {
    const la = anulacao.leituraAnulada
    plano.leitura = la
      ? { acao: la.invoice_number === ex.doc_number ? 'já feito' : 'substituir', id: la.id, detalhe: `leitura de ${la.reading_date} (${euro(la.invoice_amount)}) fica com invoice_number ${ex.doc_number}; data mantida, para julho continuar com uma só prestação`, update: { invoice_number: ex.doc_number, invoice_amount: amount, notes: `Refaturação ${ex.doc_number} de ${ex.doc_date} (substitui ${anulacao.faturaAnulada?.doc_number}, anulada pela nota de crédito) — ${MARCA}` } }
      : enc && await meterReadingExists(supabase, enc.meter.id, readingDate ?? '1900-01-01', ex.doc_number)
        ? { acao: 'já feito', detalhe: `a leitura do quadro já aponta para ${ex.doc_number}` }
        : { acao: 'sem leitura da fatura anulada', detalhe: 'não há nada a substituir' }
  } else if (!enc) {
    plano.leitura = { acao: 'nenhuma', detalhe: 'sem quadro correspondente' }
    plano.riscos.push('nenhum quadro corresponde (contrato, CPE, nome do ficheiro)')
  } else if (!readingDate) {
    plano.leitura = { acao: 'nenhuma', detalhe: 'sem data' }
  } else if (await meterReadingExists(supabase, enc.meter.id, readingDate, ex.doc_number)) {
    plano.leitura = { acao: 'já existe', detalhe: `${enc.meter.name} ${readingDate}` }
  } else {
    const valor = ex.edp_reading_value ?? 0
    const recusa = ex.edp_reading_value != null
      ? await recusaPorRegressao(supabase, { tabela: 'meter_readings', coluna: 'meter_id', id: enc.meter.id, dataISO: readingDate, novoValor: Number(valor), unidade: 'kWh', zeroEhSemLeitura: true })
      : null
    plano.leitura = recusa
      ? { acao: 'recusada', detalhe: recusa }
      : { acao: 'criar', detalhe: `${enc.meter.name} ${readingDate} leitura ${valor || 'sem leitura (0)'} ${euro(amount)}`, insert: {
          meter_id: enc.meter.id, reading_date: readingDate, reading_value: valor,
          invoice_amount: amount, invoice_number: ex.doc_number ?? null,
          notes: ex.edp_reading_date ? `Importado automaticamente do documento ${doc.original_name} — ${MARCA}` : `Fatura de prestação (sem leitura) — ${doc.original_name} — ${MARCA}`,
        } }
  }

  // Despesa
  if (doc.expense_id) {
    plano.despesa = { acao: 'já ligada', detalhe: doc.expense_id }
  } else if (anulacao && OPCAO_NC !== 'A') {
    plano.despesa = { acao: 'aguarda decisão', detalhe: 'nota de crédito / refaturação: ver proposta' }
  } else if (anulacao && nc) {
    plano.despesa = { acao: 'nenhuma', detalhe: `a despesa da fatura anulada (${anulacao.faturaAnulada?.expense_id ?? 'sem despesa'}) fica como a despesa da prestação ${anulacao.prestacao}` }
  } else if (anulacao && !nc) {
    const e = anulacao.faturaAnulada?.expense_id
    plano.despesa = e
      ? { acao: 'ligar à existente', detalhe: `liga o documento à despesa ${e} (653 € da prestação ${anulacao.prestacao}, já reconciliada com o débito de 06/08); não cria despesa nova`, expenseId: e }
      : { acao: 'nenhuma', detalhe: 'a fatura anulada não tem despesa' }
  } else if (!amount || amount <= 0 || !ex.doc_date) {
    plano.despesa = { acao: 'nenhuma', detalhe: 'sem valor positivo ou sem data' }
  } else {
    const orfa = await findUnlinkedExpenseByAmount(supabase, amount, ex.doc_date, 1)
    const parecidas = await findSimilarExpenses(supabase, amount, ex.doc_date, 3)
    if (orfa) {
      plano.despesa = { acao: 'reutilizar órfã', detalhe: orfa.id, expenseId: orfa.id }
    } else if (parecidas.length) {
      plano.despesa = { acao: 'não criar (há parecida)', detalhe: parecidas.map(p => `${p.expense_date} ${euro(p.amount)} ${p.description?.slice(0, 40)}`).join('; ') }
      plano.riscos.push('despesa parecida já existe: confirmar à mão')
    } else {
      plano.despesa = { acao: 'criar', detalhe: `${ex.doc_date} ${euro(amount)} edp, banco`, input: {
        expense_date: ex.doc_date, category: 'edp', type: 'pontual',
        description: ex.items_summary ?? ex.supplier_name ?? 'Fatura EDP', amount, payment_method: 'banco',
        supplier: ex.supplier_name ?? null,
        notes: `Criado automaticamente a partir do documento ${ex.doc_number ?? ''} — ${MARCA}`.trim(),
        documentId: id,
      } }
    }
  }
}

// ── 3. Mostrar ────────────────────────────────────────────────────────────
console.log(`\n${APLICAR ? 'APLICAR' : 'ENSAIO (nada é gravado)'} | modelo ${AI_MODEL} | opção nota de crédito: ${OPCAO_NC ?? 'nenhuma'}\n`)
for (const p of planos) {
  console.log(`■ ${p.ficheiro}`)
  if (p.erro) { console.log(`   ERRO: ${p.erro}\n`); continue }
  const d = p.documento
  console.log(`   documento: tipo ${p.antes.tipo} → ${d.tipo} | ${d.doc_number} | ${d.doc_date} | ${euro(d.amount)} | ${d.supplier_name}`)
  console.log(`   extra: prestação ${p.extra.prestacao ?? '—'} | nota de crédito ${p.extra.nota_credito ? 'SIM (anula ' + p.extra.fatura_retificada + ')' : 'não'} | CPE ${p.extra.cpe ?? '—'} | contrato ${p.extra.contrato ?? '—'} | leitura ${p.extra.leitura_contador ?? '—'}`)
  console.log(`   quadro: ${p.quadro ?? '—'}`)
  console.log(`   leitura: ${p.leitura.acao} — ${p.leitura.detalhe}`)
  console.log(`   despesa: ${p.despesa.acao} — ${p.despesa.detalhe}`)
  console.log(`   file_hash: mantém-se (${p.antes.file_hash?.slice(0, 12)}…)`)
  if (p.riscos.length) console.log(`   RISCOS: ${p.riscos.join(' | ')}`)
  console.log('')
}
for (const a of anulacoes) {
  console.log(`Nota de crédito ${porId.get(a.notaCredito)?.original_name}`)
  console.log(`   anula ${a.faturaAnulada?.doc_number ?? '?'} de ${a.faturaAnulada?.doc_date ?? '?'} (${euro(a.faturaAnulada?.amount)}, prestação ${a.prestacao ?? '?'}, despesa ${a.faturaAnulada?.expense_id ?? 'nenhuma'}, leitura ${a.leituraAnulada?.id ?? 'nenhuma'})`)
  console.log(`   refaturação: ${a.refaturacao ? porId.get(a.refaturacao)?.original_name : 'não encontrada no lote'}\n`)
}

if (!APLICAR) {
  writeFileSync(FICHEIRO_PLANO, JSON.stringify({ geradoEm: new Date().toISOString(), modelo: AI_MODEL, leituras }, null, 2))
  console.log(`Leitura da IA guardada em ${path.relative(raiz, FICHEIRO_PLANO)} (é esta que --aplicar grava).`)
  process.exit(0)
}

// ── 4. Aplicar ────────────────────────────────────────────────────────────
const comErro = planos.filter(p => p.erro || p.riscos.some(r => r.startsWith('doc_number')))
if (comErro.length) { console.error('Há documentos com erro ou doc_number repetido; nada foi gravado:', comErro.map(p => p.ficheiro)); process.exit(1) }

// Backup antes de qualquer escrita (só se ainda não existir: o primeiro é o estado original).
if (!existsSync(FICHEIRO_BACKUP)) {
  const idsLeituras = planos.map(p => p.leitura?.id).filter(Boolean)
  const idsDespesas = [...new Set(planos.map(p => p.despesa?.expenseId).filter(Boolean))]
  const meterIds = [...new Set(meters.map(m => m.id))]
  const { data: leiturasAntes } = await supabase.from('meter_readings').select('*').in('meter_id', meterIds)
  const { data: despesasAntes } = idsDespesas.length ? await supabase.from('expenses').select('*').in('id', idsDespesas) : { data: [] }
  writeFileSync(FICHEIRO_BACKUP, JSON.stringify({
    ciclo: '00031', geradoEm: new Date().toISOString(), base: projeto,
    nota: 'Estado antes do reprocessamento. Reverter: repor estes documents; apagar meter_readings e expenses criados com notes contendo "reprocessado no ciclo 00031"; repor as leituras/despesas alteradas listadas aqui.',
    documents: docsAntes, meter_readings_alteradas: (leiturasAntes ?? []).filter(l => idsLeituras.includes(l.id)), meter_readings_todas: leiturasAntes, expenses_tocadas: despesasAntes,
  }, null, 2))
  console.log(`Backup gravado em ${path.relative(raiz, FICHEIRO_BACKUP)}`)
}

for (const p of planos) {
  const r = []
  const { error: eDoc } = await supabase.from('documents').update(p.documento).eq('id', p.id)
  r.push(eDoc ? `documento ERRO ${eDoc.message}` : 'documento ok')
  if (p.leitura.insert) {
    const { error } = await supabase.from('meter_readings').insert(p.leitura.insert)
    r.push(error ? `leitura ERRO ${error.message}` : 'leitura criada')
  } else if (p.leitura.update && p.leitura.acao === 'substituir') {
    const { error } = await supabase.from('meter_readings').update(p.leitura.update).eq('id', p.leitura.id)
    r.push(error ? `leitura ERRO ${error.message}` : 'leitura substituída')
  }
  if (p.despesa.input) {
    const { expense, error } = await createExpense(supabase, p.despesa.input)
    r.push(expense ? `despesa criada ${expense.id}` : `despesa ERRO ${error}`)
  } else if (p.despesa.expenseId) {
    const { error } = await supabase.from('documents').update({ expense_id: p.despesa.expenseId }).eq('id', p.id)
    r.push(error ? `ligação ERRO ${error.message}` : `ligado à despesa ${p.despesa.expenseId}`)
  }
  console.log(`✔ ${p.ficheiro}: ${r.join(' | ')}`)
}
