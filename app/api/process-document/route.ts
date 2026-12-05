import { createClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { createHash } from 'crypto'
import { recusaPorRegressao } from '@/lib/readingValidation'
import { requireRole } from '@/lib/require-role'
import { checkFileSize } from '@/lib/fileUpload'
import { meterReadingExists } from '@/lib/meterReadings'
import { findUnlinkedExpenseByAmount } from '@/lib/expenseDuplicates'
import { createExpense } from '@/lib/createExpense'
import { extractWaterInvoice, importWaterInvoiceReading, waterInvoiceMediaBlock, type WaterReadingImportResult } from '@/lib/waterInvoiceExtraction'
import { extrairLinhasDaFatura, type ResultadoExtracao } from '@/lib/purchaseItemsExtraction'
import { buildAliasMap, resolveSupplier } from '@/lib/suppliers'
import { AI_MODEL, textoDaResposta } from '@/lib/aiModel'
import { camposDeLeitura, extracaoVazia, motivoDaFalha } from '@/lib/ocrFalha'
import { INSTRUCAO_SO_JSON, PROMPT_FATURA_EDP, ehNotaCredito } from '@/lib/ocrPrompts'
import { encontrarQuadro } from '@/lib/meterMatch'

export async function POST(request: Request) {
  const auth = await requireRole(['admin', 'coadmin', 'electrician'])
  if (auth.error) return auth.error

  // Esta rota usa a service role, que ignora as regras de segurança da base de
  // dados (RLS). Por isso as permissões têm de ser aplicadas AQUI à mão.
  // O eletricista pode carregar faturas de luz, mas não pode criar despesas,
  // receitas nem mexer no fundo de maneio — isso é exclusivo de admin/coadmin.
  const role = auth.profile?.role
  const canWriteFinance = role === 'admin' || role === 'coadmin'

  try {
    const formData = await request.formData()
    const file = formData.get('file') as File
    let tipo = formData.get('tipo') as string ?? 'fatura'
    const tipoCustom = formData.get('tipo_custom') as string ?? null
    const force = formData.get('force') === 'true'
    // Um eletricista nunca gera despesas/receitas, independentemente do que peça.
    const skipExpense = formData.get('skip_expense') === 'true' || !canWriteFinance
    const createIncome = formData.get('create_income') === 'true' && canWriteFinance

    if (!file) return NextResponse.json({ error: 'Ficheiro não encontrado' }, { status: 400 })
    const sizeError = checkFileSize(file)
    if (sizeError) return sizeError

    const bytes = await file.arrayBuffer()
    const buffer = Buffer.from(bytes)
    const fileHash = createHash('sha256').update(buffer).digest('hex')

    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    )

    // Verificar duplicado
    if (!force) {
      const { data: existing } = await supabase
        .from('documents')
        .select('id, file_path, supplier_name, doc_date, amount, tipo')
        .eq('file_hash', fileHash)
        .single()
      if (existing) {
        return NextResponse.json({ duplicate: true, existing, message: 'Este ficheiro já foi carregado anteriormente' })
      }
    }

    // Detetar método de pagamento pelo nome do ficheiro
    function detectPaymentMethod(fileName: string): string {
      const upper = fileName.toUpperCase()
      if (upper.includes('(D)') || upper.includes('(D).PDF')) return 'dinheiro'
      if (upper.includes('(B)') || upper.includes('(B).PDF')) return 'banco'
      return 'banco'
    }

    // OCR com Claude AI
    let extracted: any = {}
    // Preenchido quando a leitura automática falha: vai na resposta (aviso no
    // ecrã) e marca o documento como "por reprocessar" (lib/ocrFalha.ts).
    let ocrAviso: string | null = null
    const isPdf = file.type === 'application/pdf'
    const isImage = file.type.startsWith('image/')
    const isAutomatic = tipo === 'automatico'

    if (isPdf || isImage) {
      try {
        const base64 = buffer.toString('base64')
        const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })

        const jsonOnlyInstruction = INSTRUCAO_SO_JSON

        const promptAuto = jsonOnlyInstruction + `Analisa este documento e extrai os dados em JSON (sem markdown, só JSON puro).
Primeiro identifica o tipo de documento e depois extrai os campos correspondentes.

Atenção especial ao tipo "transferencia_interna": usa este tipo quando o documento for um comprovativo/recibo emitido por um banco (ex: Crédito Agrícola) referente a um depósito em numerário, entrega de valores ao banco ou transferência entre contas próprias. Estes documentos tipicamente têm termos como "Dep. Numerário", "Entrega para Depósito" ou "Total Depositado", indicam um valor depositado em euros e o nome do depositante.

ATENÇÃO CRÍTICA — dinheiro a entrar vs. dinheiro a sair:
Nem toda a fatura de eletricidade é uma despesa. Existem dois casos opostos:
 (a) COMPRA de energia — o titular consome e paga ao comercializador (EDP Comercial, Galp, Iberdrola...). É DESPESA → doc_type "fatura_luz".
 (b) VENDA/PRODUÇÃO de energia — o titular tem painéis solares e VENDE a energia produzida. O comercializador (frequentemente "SU Eletricidade", que é o comprador de último recurso) emite uma AUTOFATURA em nome do produtor. É RECEITA → doc_type "receita".
Sinais de (b): as palavras "autofatura", "auto-faturação", "produção", "energia produzida", "venda de energia", "UPAC", "produtor"; o titular aparece como FORNECEDOR e não como cliente; o documento indica energia injetada na rede.
Se for o caso (b), usa doc_type "receita" e mete "is_venda_energia": true.

{
  "doc_type": "um de: fatura, fatura_luz, fatura_agua, receita, registo_predial, carta, transferencia_interna, outro",
  "is_venda_energia": true se for autofatura de venda/produção de energia (dinheiro a ENTRAR), false caso contrário,
  "doc_number": "número do documento/fatura se existir",
  "supplier_name": "nome do fornecedor/entidade emissora",
  "supplier_nif": "NIF do fornecedor (só números, null se não existir)",
  "buyer_name": "nome do comprador/destinatário",
  "buyer_nif": "NIF do comprador (só números, null se não existir)",
  "amount": valor numérico total sem símbolo (null se não existir),
  "doc_date": "data no formato YYYY-MM-DD (null se não existir)",
  "items_summary": "resumo do conteúdo em português, máximo 200 caracteres",
  "category": "uma de: obras, edp, agua, pessoal, contabilidade, manutencao, outros (agua para faturas de água/saneamento)",
  "edp_contract_number": "código de contrato EDP se for fatura de luz (ex: 160807307528), null caso contrário",
  "edp_reading_value": valor numérico da leitura do contador se for fatura de luz (null caso contrário),
  "edp_reading_date": "data da leitura se for fatura de luz no formato YYYY-MM-DD (null caso contrário)",
  "edp_kwh_consumed": número de kWh consumidos se for fatura de luz (null caso contrário)
}`

        const promptEdp = jsonOnlyInstruction + PROMPT_FATURA_EDP

        const promptNormal = jsonOnlyInstruction + `Extrai os seguintes dados deste documento em JSON (sem markdown, só JSON puro):
{
  "doc_number": "número do documento/fatura se existir",
  "supplier_name": "nome do fornecedor/entidade emissora",
  "supplier_nif": "NIF do fornecedor (só números, null se não existir)",
  "buyer_name": "nome do comprador/destinatário",
  "buyer_nif": "NIF do comprador (só números, null se não existir)",
  "amount": valor numérico total sem símbolo (null se não existir),
  "doc_date": "data no formato YYYY-MM-DD (null se não existir)",
  "items_summary": "resumo do conteúdo em português, máximo 200 caracteres",
  "category": "uma de: obras, edp, agua, pessoal, contabilidade, manutencao, outros (agua para faturas de água/saneamento)"
}`

        const promptTransferenciaInterna = jsonOnlyInstruction + `Extrai os seguintes dados deste documento de transferência interna (do Fundo de Maneio para o banco) em JSON (sem markdown, só JSON puro):
{
  "amount": valor numérico da transferência sem símbolo (null se não existir),
  "doc_date": "data da transferência no formato YYYY-MM-DD (null se não existir)",
  "items_summary": "descrição breve da transferência em português, ex: Transferência para banco (máximo 200 caracteres)"
}`

        const prompt = isAutomatic ? promptAuto : (tipo === 'fatura_luz' ? promptEdp : tipo === 'transferencia_interna' ? promptTransferenciaInterna : promptNormal)

        const response = await anthropic.messages.create({
          model: AI_MODEL,
          // Folga para o raciocínio do modelo: com 1000 a resposta podia
          // ficar cortada a meio do JSON.
          max_tokens: 4000,
          messages: [{
            role: 'user',
            content: [
              isPdf ? {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: base64 }
              } : {
                type: 'image',
                source: { type: 'base64', media_type: file.type as any, data: base64 }
              },
              { type: 'text', text: prompt }
            ] as any
          }]
        })

        const text = textoDaResposta(response)
        const clean = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim()

        try {
          extracted = JSON.parse(clean)
        } catch {
          throw new Error(`Resposta da IA não é JSON válido (${response.stop_reason}): ${clean.slice(0, 150)}`)
        }

        // JSON válido mas sem nada lá dentro é tão falha como um erro.
        if (extracaoVazia(extracted)) {
          throw new Error('a IA não encontrou número, data, valor nem fornecedor no documento')
        }

        // Se for automático, usar o tipo detetado pela IA
        if (isAutomatic && extracted.doc_type) {
          tipo = extracted.doc_type
        }

        // Rede de segurança: mesmo que a IA falhe a distinção, estas
        // expressões só aparecem em documentos de VENDA de energia, nunca
        // numa fatura de consumo. Um erro aqui criaria uma despesa a partir
        // de dinheiro que na verdade entrou.
        const textoParaAnalise = [
          file.name, extracted.items_summary, extracted.supplier_name,
        ].filter(Boolean).join(' ').toLowerCase()

        const sinaisDeVenda = [
          'autofatura', 'auto-fatura', 'autofaturação', 'auto-faturação',
          'produção de energia', 'energia produzida', 'venda de energia',
          'upac', 'energia injetada',
        ]

        if (extracted.is_venda_energia === true || sinaisDeVenda.some(s => textoParaAnalise.includes(s))) {
          tipo = 'receita'
          extracted.category = 'energia_solar'
        }

      } catch (e) {
        console.error('OCR falhou:', e)
        extracted = {}
        ocrAviso = motivoDaFalha(e)
        if (isAutomatic) tipo = 'fatura'
      }
    } else {
      if (isAutomatic) tipo = 'fatura'
    }

    // Nota de crédito da luz: valor negativo, sem leitura no quadro e sem
    // despesa. A fatura que ela anula tem de ser tratada à mão (ver ciclo 00031).
    const notaCredito = tipo === 'fatura_luz' && ehNotaCredito(extracted)
    if (notaCredito && extracted.amount != null) extracted.amount = -Math.abs(Number(extracted.amount))

    // Tal como a fatura de luz fica sempre em 'edp' (promptEdp), a de água
    // fica sempre em 'agua' — não depende de a IA acertar na categoria.
    if (tipo === 'fatura_agua') extracted.category = 'agua'

    // Procurar proprietário pelo NIF
    let ownerName = 'N/D'
    if (extracted.buyer_nif) {
      const { data: ownerData } = await supabase.from('owners').select('name').eq('nif', extracted.buyer_nif).single()
      if (ownerData?.name) ownerName = ownerData.name
    }

    // Guardar ficheiro no bucket
    const cleanName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
    const fileName = `${tipo}/${Date.now()}_${cleanName}`
    const { error: uploadErr } = await supabase.storage.from('documents').upload(fileName, buffer, { contentType: file.type })
    if (uploadErr) return NextResponse.json({ error: uploadErr.message }, { status: 400 })

    // Guardar na tabela documents
    const { data: doc, error } = await supabase.from('documents').insert({
      file_path: fileName,
      file_hash: fileHash,
      original_name: file.name,
      tipo,
      tipo_custom: tipoCustom,
      supplier_name: extracted.supplier_name ?? null,
      supplier_nif: extracted.supplier_nif ?? null,
      buyer_name: extracted.buyer_name ?? null,
      buyer_nif: extracted.buyer_nif ?? null,
      amount: extracted.amount ?? null,
      doc_date: extracted.doc_date ?? null,
      doc_number: extracted.doc_number ?? null,
      category: extracted.category ?? 'outros',
      owner: ownerName,
      ...camposDeLeitura(ocrAviso, extracted.items_summary, isPdf || isImage),
      status: 'ativo',
    }).select().single()

    if (error) return NextResponse.json({ error: error.message }, { status: 400 })

    // ── FATURA LUZ: ligar ao quadro elétrico correspondente ──
    //
    // Notas sobre o matching (aprendido com as faturas reais):
    //  - O CPE vem frequentemente com espaços no PDF ("PT 0002 000 067 478 355 HS")
    //    mas está gravado sem espaços na tabela meters. Por isso comparamos
    //    sempre as versões normalizadas (sem espaços, maiúsculas).
    //  - As faturas de prestação (Conta Certa) NÃO trazem leitura de contador.
    //    Nesses casos usamos a data do documento e deixamos a leitura vazia,
    //    para que a fatura fique na mesma associada ao quadro.
    let meterReadingCreated = false
    let meterMatchReason: string | null = null
    let meterReadingSkipped: string | null = null

    if (tipo === 'fatura_luz' && !notaCredito) {
      const { data: allMeters } = await supabase.from('meters').select('id, name, contract_number, cpe')
      const encontrado = encontrarQuadro(allMeters ?? [], extracted, file.name)
      const meter: any = encontrado?.meter ?? null
      meterMatchReason = encontrado?.motivo ?? null

      if (meter) {
        // Faturas de prestação não têm leitura: usamos a data do documento.
        const readingDate = extracted.edp_reading_date ?? extracted.doc_date ?? null

        if (readingDate) {
          const jaExiste = await meterReadingExists(supabase, meter.id, readingDate, extracted.doc_number)

          // Um contador não anda para trás: uma leitura menor do que a
          // anterior é leitura mal lida pelo OCR. O documento fica arquivado
          // na mesma (e a despesa criada); só a leitura é que não entra.
          if (!jaExiste && extracted.edp_reading_value != null) {
            meterReadingSkipped = await recusaPorRegressao(supabase, {
              tabela: 'meter_readings', coluna: 'meter_id', id: meter.id,
              dataISO: readingDate, novoValor: Number(extracted.edp_reading_value),
              unidade: 'kWh', zeroEhSemLeitura: true,
            })
          }

          if (!jaExiste && !meterReadingSkipped) {
            // reading_value é NOT NULL na base: antes ia null nas faturas de
            // prestação, a inserção falhava em silêncio e o ecrã dizia
            // "Leitura criada". 0 = sem leitura (o mesmo que "Importar
            // existentes" grava e que recusaPorRegressao trata como tal).
            const { error: readingError } = await supabase.from('meter_readings').insert({
              meter_id: meter.id,
              reading_date: readingDate,
              reading_value: extracted.edp_reading_value ?? 0,
              invoice_amount: extracted.amount ?? null,
              invoice_number: extracted.doc_number ?? null,
              notes: extracted.edp_reading_date
                ? `Importado automaticamente do documento ${file.name}`
                : `Fatura de prestação (sem leitura) — ${file.name}`,
            })
            if (readingError) {
              console.error('Leitura do quadro não criada:', readingError)
              meterReadingSkipped = `Leitura não criada no quadro ${meter.name}: ${readingError.message}`
            } else {
              meterReadingCreated = true
            }
          }
        }
      }
    }

    // ── FATURA ÁGUA: criar a leitura no contador geral de água ──
    //
    // A extração genérica de cima só tira os dados de documento (nº, valor,
    // data). Os dados de contador vêm da extração dedicada da água
    // (lib/waterInvoiceExtraction.ts — a mesma de /api/extract-water-meter),
    // e a leitura só é criada se houver um contador que corresponda. Se não
    // houver, o documento fica arquivado na mesma e o resultado avisa.
    let waterReading: WaterReadingImportResult | null = null

    if (tipo === 'fatura_agua' && doc && (isPdf || isImage)) {
      try {
        const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })
        const waterData = await extractWaterInvoice(anthropic, waterInvoiceMediaBlock(buffer.toString('base64'), file.type))

        waterReading = waterData
          ? await importWaterInvoiceReading(supabase, {
              data: waterData,
              documentId: doc.id,
              docNumber: doc.doc_number,
              docDate: doc.doc_date,
              amount: doc.amount,
              fileName: file.name,
            })
          : { status: 'error', error: 'Não foi possível ler os dados de contador desta fatura' }
      } catch (e: any) {
        console.error('Leitura de água falhou:', e)
        waterReading = { status: 'error', error: e?.message ?? 'erro desconhecido' }
      }
    }

    // ── TRANSFERÊNCIA INTERNA: criar movimento de saída no Fundo de Maneio ──
    // Só admin/coadmin mexem no fundo de maneio.
    let cashMovementCreated = false
    if (canWriteFinance && tipo === 'transferencia_interna' && doc && extracted.amount && extracted.doc_date) {
      await supabase.from('cash_fund_movements').insert({
        movement_date: extracted.doc_date,
        description: `Transferência para banco - ${extracted.doc_date}`,
        amount: -Math.abs(extracted.amount),
        type: 'saida',
        source: 'documento',
        source_id: doc.id,
        notes: 'Criado automaticamente a partir de documento de transferência interna',
      })
      cashMovementCreated = true
    }

    // ── CRIAR DESPESA automaticamente para faturas ──
    const isFatura = ['fatura', 'fatura_luz', 'fatura_agua'].includes(tipo)
    let autoExpense = false
    let expenseId = null
    // Antes, uma falha a criar a despesa (ex: categoria recusada pela
    // constraint da base de dados) desaparecia em silêncio — agora vai na
    // resposta e aparece no resultado do upload.
    let expenseError: string | null = null

    if (!skipExpense && isFatura && !notaCredito && doc && extracted.amount && extracted.doc_date) {
      const paymentMethod = detectPaymentMethod(file.name)

      // "Órfã" = ainda não ligada a nenhum documento via documents.expense_id
      // (o link oficial) — não usa expenses.invoice_id, que ficou por escrever.
      const existingExpense = await findUnlinkedExpenseByAmount(supabase, extracted.amount, extracted.doc_date, 1)

      if (existingExpense) {
        await supabase.from('expenses').update({ payment_method: paymentMethod }).eq('id', existingExpense.id)
        await supabase.from('documents').update({ expense_id: existingExpense.id }).eq('id', doc.id)
        expenseId = existingExpense.id
      } else {
        // Fluxo automático — sem aviso de duplicado (já usa
        // findUnlinkedExpenseByAmount acima para reaproveitar em vez de duplicar).
        const { expense: newExpense, error: createExpenseError } = await createExpense(supabase, {
          expense_date: extracted.doc_date,
          category: extracted.category ?? 'outros',
          type: 'pontual',
          description: extracted.items_summary ?? extracted.supplier_name ?? 'Fatura',
          amount: extracted.amount,
          payment_method: paymentMethod as 'dinheiro' | 'banco',
          supplier: extracted.supplier_name ?? null,
          notes: `Criado automaticamente a partir do documento ${extracted.doc_number ?? ''}`.trim(),
          documentId: doc.id,
          cashMovementDescription: `💸 ${extracted.items_summary ?? extracted.supplier_name ?? 'Fatura'}`,
          cashMovementNotes: null,
        })

        if (newExpense) {
          expenseId = newExpense.id
          autoExpense = true
        } else {
          console.error('Despesa automática não criada:', createExpenseError)
          expenseError = createExpenseError ?? 'erro desconhecido'
        }
      }
    }

    // ── CRIAR RECEITA automaticamente para documentos do tipo receita ──
    // Quando a venda de energia é detetada automaticamente, a receita é criada
    // sem esperar pela opção do formulário — o utilizador pediu uma fatura e o
    // que existe é dinheiro a entrar, seria estranho não ficar registado.
    let autoIncome = false
    const criarReceita = tipo === 'receita' && (createIncome || extracted.is_venda_energia === true || extracted.category === 'energia_solar')

    if (criarReceita && doc && extracted.amount && extracted.doc_date && canWriteFinance) {
      const { data: newIncome } = await supabase.from('income_records').insert({
        description: extracted.items_summary ?? extracted.supplier_name ?? 'Receita',
        amount: Math.abs(extracted.amount),
        income_date: extracted.doc_date,
        category: extracted.category ?? 'energia_solar',
        document_id: doc.id,
        notes: extracted.doc_number ? `Documento nº ${extracted.doc_number}` : null,
      }).select().single()
      if (newIncome) autoIncome = true
    }

    // ── LINHAS DE COMPRA: catálogo de itens (Extras → Compras) ──
    //
    // Só faturas de compras: as de luz e de água são consumos, não itens.
    // O ficheiro já está em memória, por isso não há nada a descarregar.
    // A gravação é a substituição em bloco, logo isto nunca duplica linhas.
    let purchaseItems: ResultadoExtracao | null = null
    // Sem leitura (ocrAviso) a extração de linhas falharia pela mesma razão.
    if (tipo === 'fatura' && doc && (isPdf || isImage) && !ocrAviso) {
      try {
        const { data: aliases } = await supabase.from('supplier_aliases').select('*')
        const supplierName = extracted.supplier_name
          ? resolveSupplier(extracted.supplier_name, buildAliasMap(aliases ?? []))
          : null

        let projectId: string | null = null
        if (expenseId) {
          const { data: despesa } = await supabase.from('expenses').select('project_id').eq('id', expenseId).maybeSingle()
          projectId = despesa?.project_id ?? null
        }

        const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })
        purchaseItems = await extrairLinhasDaFatura(anthropic, supabase, {
          documentId: doc.id,
          base64: buffer.toString('base64'),
          mediaType: isPdf ? 'application/pdf' : file.type,
          purchaseDate: extracted.doc_date ?? null,
          supplierName,
          projectId,
        })
      } catch (e: any) {
        // Nunca impedir o upload por causa do catálogo de compras: a fatura
        // fica guardada e pode ser processada depois na página Compras.
        console.error('[process-document] linhas de compra:', e)
        purchaseItems = { status: 'erro', linhas: 0, erro: e?.message ?? 'erro desconhecido' }
      }
    }

    return NextResponse.json({ success: true, document: doc, autoExpense, expenseError, autoIncome, duplicate: false, expenseId, meterReadingCreated, meterReadingSkipped, meterMatchReason, waterReading, purchaseItems, cashMovementCreated, detectedTipo: tipo, ocrFalhou: ocrAviso !== null, ocrAviso, notaCredito: notaCredito ? { anula: extracted.edp_fatura_retificada ?? null } : null })

  } catch (e: any) {
    console.error(e)
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}

// https://quinta-gestao.vercel.app/documentos
