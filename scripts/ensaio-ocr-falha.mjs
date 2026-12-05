// Ensaio do ciclo 00031: leitura automática (OCR) que falha não pode ficar em silêncio.
//
// Corre com:  node --env-file=.env.local scripts/ensaio-ocr-falha.mjs
// (sem .env.local corre na mesma, mas salta o caso com a API real)
//
// Usa as funções verdadeiras de lib/ocrFalha.ts e lib/aiModel.ts (o Node 24
// lê TypeScript diretamente). O caso "API real" faz um pedido mínimo, só de
// texto, ao modelo retirado, para confirmar que o erro verdadeiro do SDK é
// classificado como deve ser.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import {
  OCR_FALHOU_PREFIXO, extracaoVazia, motivoDaFalha, resumoPorReprocessar,
  camposDeLeitura, estaPorReprocessar,
} from '../lib/ocrFalha.ts'
import { AI_MODEL, textoDaResposta } from '../lib/aiModel.ts'
import { ehNotaCredito } from '../lib/ocrPrompts.ts'

let ok = 0
async function caso(nome, fn) {
  try { await fn(); ok++; console.log('  OK  ', nome) }
  catch (e) { console.log('  FALHA', nome, '\n       ', e.message); process.exitCode = 1 }
}

console.log('Ensaio OCR: falhas visíveis e documento por reprocessar')

await caso('o modelo já não é o retirado', () => {
  assert.notEqual(AI_MODEL, 'claude-sonnet-4-5')
})

await caso('texto lido mesmo com bloco de raciocínio antes', () => {
  const r = { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"amount":1}' }] }
  assert.equal(textoDaResposta(r), '{"amount":1}')
})

await caso('resposta só com raciocínio dá texto vazio (vai falhar no JSON)', () => {
  assert.equal(textoDaResposta({ content: [{ type: 'thinking', thinking: '' }] }), '')
})

await caso('extração vazia: tudo null', () => {
  assert.equal(extracaoVazia({ doc_number: null, doc_date: null, amount: null, supplier_name: null, items_summary: 'x' }), true)
  assert.equal(extracaoVazia({}), true)
  assert.equal(extracaoVazia(null), true)
  assert.equal(extracaoVazia({ supplier_name: '  ' }), true)
})

await caso('extração com dados não é vazia', () => {
  assert.equal(extracaoVazia({ amount: 653 }), false)
  assert.equal(extracaoVazia({ doc_number: 'FT2026 K3126/310003463144' }), false)
  assert.equal(extracaoVazia({ amount: 0 }), false) // 0 é um valor lido, não vazio
})

await caso('erro 404 (modelo retirado) explica o motivo', () => {
  assert.match(motivoDaFalha({ status: 404 }), /modelo de IA indisponível/)
})

await caso('outros erros da API', () => {
  assert.match(motivoDaFalha({ status: 401 }), /chave/)
  assert.match(motivoDaFalha({ status: 429 }), /limite/)
  assert.match(motivoDaFalha({ status: 529 }), /indisponível/)
  assert.match(motivoDaFalha({ status: 400 }), /saldo/)
})

await caso('JSON inválido e resultado vazio passam a mensagem', () => {
  assert.match(motivoDaFalha(new Error('Resposta da IA não é JSON válido (max_tokens): {"a"')), /JSON válido/)
  assert.match(motivoDaFalha(new Error('a IA não encontrou número, data, valor nem fornecedor no documento')), /não encontrou/)
  assert.equal(motivoDaFalha(undefined), 'erro desconhecido')
})

await caso('leitura falhada: documento marcado por reprocessar', () => {
  const campos = camposDeLeitura(motivoDaFalha({ status: 404 }), null, true)
  assert.equal(campos.ocr_done, false)
  assert.ok(campos.items_summary.startsWith(OCR_FALHOU_PREFIXO))
  assert.equal(estaPorReprocessar(campos), true)
})

await caso('leitura boa: nada marcado', () => {
  const campos = camposDeLeitura(null, 'Fatura EDP prestação 6/11', true)
  assert.deepEqual(campos, { items_summary: 'Fatura EDP prestação 6/11', ocr_done: true })
  assert.equal(estaPorReprocessar(campos), false)
})

await caso('ficheiro que não é PDF nem imagem: sem leitura, sem marcador', () => {
  const campos = camposDeLeitura(null, null, false)
  assert.equal(campos.ocr_done, false)
  assert.equal(estaPorReprocessar(campos), false)
})

await caso('documentos manuais (ocr_done=false) não contam como por reprocessar', () => {
  assert.equal(estaPorReprocessar({ ocr_done: false, items_summary: 'Pagamento ao trabalhador' }), false)
  assert.equal(estaPorReprocessar({ ocr_done: false, items_summary: null }), false)
})

await caso('nota de crédito reconhecida pelo campo da IA ou pelo número', () => {
  assert.equal(ehNotaCredito({ edp_is_nota_credito: true, doc_number: 'X' }), true)
  assert.equal(ehNotaCredito({ doc_number: 'NC2026 K2626/260000065296' }), true)
  assert.equal(ehNotaCredito({ doc_number: ' nc2026 1' }), true)
})

await caso('fatura normal não é nota de crédito', () => {
  assert.equal(ehNotaCredito({ doc_number: 'FT2026 K3126/310002814443', edp_is_nota_credito: false }), false)
  assert.equal(ehNotaCredito(null), false)
  assert.equal(ehNotaCredito({}), false)
})

await caso('resumo cabe no campo', () => {
  assert.ok(resumoPorReprocessar('x'.repeat(1000)).length <= 500)
})

if (process.env.ANTHROPIC_API_KEY) {
  const require = createRequire(import.meta.url)
  const Anthropic = require('@anthropic-ai/sdk').default
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

  await caso('API real: o modelo retirado dá 404 e o aviso diz porquê', async () => {
    let erro = null
    try {
      await anthropic.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 5, messages: [{ role: 'user', content: 'ok' }] })
    } catch (e) { erro = e }
    assert.ok(erro, 'esperava um erro da API')
    assert.equal(erro.status, 404)
    const campos = camposDeLeitura(motivoDaFalha(erro), null, true)
    assert.equal(estaPorReprocessar(campos), true)
    assert.match(campos.items_summary, /404/)
  })

  await caso(`API real: o modelo novo (${AI_MODEL}) responde`, async () => {
    const r = await anthropic.messages.create({ model: AI_MODEL, max_tokens: 200, messages: [{ role: 'user', content: 'Responde só: {"ok":true}' }] })
    assert.match(textoDaResposta(r), /ok/)
  })
} else {
  console.log('  (sem ANTHROPIC_API_KEY: casos com a API real saltados)')
}

console.log(`\n${ok} casos aprovados${process.exitCode ? ', HÁ FALHAS' : ''}`)
