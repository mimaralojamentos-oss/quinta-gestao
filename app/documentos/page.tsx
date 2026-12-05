'use client'

import AppLayout from '@/components/layout/AppLayout'
import Link from 'next/link'
import { useEffect, useState, useRef } from 'react'
import { supabase } from '@/lib/supabase'
import { formatCurrency, formatDate, formatDateTime, normalizeText, getTenantName, getSpaceRef, openStorageDocument, deleteExpenseSafely } from '@/lib/utils'
import { meterReadingExists } from '@/lib/meterReadings'
import { EXPENSE_CATEGORIES } from '@/lib/expenseCategories'
import { createExpense } from '@/lib/createExpense'
import { findSimilarExpenses } from '@/lib/expenseDuplicates'
import { Search, FileText, Eye, FolderOpen, Trash2, X, Plus, Upload, Loader2, CheckCircle, AlertCircle, Edit2, Filter, ChevronDown, ChevronUp, Zap } from 'lucide-react'
import { useAuth } from '@/lib/auth-context'
import { logAccess } from '@/lib/logAccess'
import { useFileDrop, mergeUniqueFiles } from '@/lib/useFileDrop'
import SelectedFilesList from '@/components/SelectedFilesList'
import ManualDocumentModal from '@/components/ManualDocumentModal'
import SortIcon from '@/components/SortIcon'
import { useSort } from '@/lib/useSort'
import { estaPorReprocessar } from '@/lib/ocrFalha'

interface Document {
  id: string
  file_path: string
  original_name: string | null
  tipo: string
  tipo_custom: string | null
  supplier_name: string | null
  amount: number | null
  doc_date: string | null
  doc_number: string | null
  items_summary: string | null
  category: string | null
  owner: string | null
  expense_id: string | null
  ocr_done: boolean
  status: string
  created_at: string
}

interface Contrato {
  id: string
  contract_file_path: string
  start_date: string | null
  tenant: any
  space: any
}

// ------------------------------------------------------------ associação bancária
// Ver o topo do pedido original para o modelo completo — a ligação
// documento ↔ banco não vive na tabela documents, vive do lado do banco
// (bank_transactions.confirmed_*) e em tabelas intermédias (expenses,
// income_records, cash_fund_movements). Estes tipos só têm os campos que
// precisamos para calcular o estado de cada documento.

/** Uma transação bancária já confirmada, ligada a documento, despesa ou receita. */
interface BankTxAssoc {
  id: string
  bank_id: string
  transaction_date: string
  description: string
  amount: number
  confirmed_document_id: string | null
  confirmed_expense_id: string | null
  confirmed_income_id: string | null
}

interface ExpenseLite {
  id: string
  payment_method: string | null
  bank_transaction_id: string | null
}

interface IncomeLite {
  id: string
  document_id: string | null
}

interface CashMovLite {
  source_id: string
  bank_transaction_id: string | null
}

type BankStatusValue = 'banco' | 'numerario' | 'sem' | 'na'

interface BankStatus {
  estado: BankStatusValue
  tx?: BankTxAssoc
}

interface DeleteConfirm {
  doc: Document
  hasExpense: boolean
}

interface Meter {
  id: string
  name: string
  contract_number: string | null
  location: string | null
}

interface UploadResult {
  fileName: string
  status: 'pending' | 'processing' | 'success' | 'error' | 'duplicate' | 'skipped'
  error?: string
  autoExpense?: boolean
  expenseError?: string
  cashMovementCreated?: boolean
  duplicate?: any
  detectedTipo?: string
  /** Só em faturas de água: o que aconteceu ao criar a leitura no contador geral. */
  waterReading?: { status: 'created' | 'duplicate' | 'no_meter' | 'no_date' | 'regressao' | 'error'; meterName?: string; matchReason?: string; error?: string } | null
  /** Faturas da luz: a leitura não foi criada por ser menor do que a anterior. */
  meterReadingSkipped?: string | null
  /** A leitura automática (OCR) falhou: o documento ficou guardado sem dados, marcado por reprocessar. */
  ocrAviso?: string | null
  /** Nota de crédito da luz: não criou leitura nem despesa. */
  notaCredito?: { anula: string | null } | null
}

type SortField = 'tipo' | 'nome' | 'associado' | 'data' | 'valor' | 'despesa' | 'banco' | 'carregado' | null
type SortDir = 'asc' | 'desc'

// Ordem de "importância" do estado bancário, para a coluna ser ordenável.
// "Sem associação" primeiro — é o que se quer encontrar mais depressa.
const bankStatusRank: Record<BankStatusValue, number> = { sem: 0, numerario: 1, na: 2, banco: 3 }

const bankStatusLabels: Record<BankStatusValue, string> = {
  banco: '✅ Banco',
  numerario: '💵 Numerário',
  sem: '⚠ Não',
  na: '—',
}

const tipoLabels: Record<string, string> = {
  fatura: '🧾 Fatura',
  fatura_luz: '⚡ Fatura Luz',
  fatura_agua: '💧 Fatura Água',
  registo_predial: '🏠 Registo Predial',
  carta: '✉️ Carta',
  outro: '📦 Outro',
  contrato: '📄 Contrato',
  transferencia_interna: '🔄 Transferência Interna',
  receita: '💰 Receita',
}

const tipoColors: Record<string, string> = {
  fatura: 'bg-orange-100 text-orange-700',
  fatura_luz: 'bg-yellow-100 text-yellow-700',
  fatura_agua: 'bg-blue-100 text-blue-700',
  registo_predial: 'bg-purple-100 text-purple-700',
  carta: 'bg-gray-100 text-gray-700',
  outro: 'bg-gray-100 text-gray-600',
  contrato: 'bg-blue-100 text-blue-700',
  transferencia_interna: 'bg-indigo-100 text-indigo-700',
  receita: 'bg-emerald-100 text-emerald-700',
}

export default function DocumentosPage() {
  const { isAdmin, isCoAdmin } = useAuth()
  const [documents, setDocuments] = useState<Document[]>([])
  const [contracts, setContracts] = useState<Contrato[]>([])
  const [loading, setLoading] = useState(true)

  // Dados para calcular a associação bancária de cada documento (ver getBankStatus).
  const [bankTransactions, setBankTransactions] = useState<BankTxAssoc[]>([])
  const [expensesLite, setExpensesLite] = useState<ExpenseLite[]>([])
  const [incomeRecordsLite, setIncomeRecordsLite] = useState<IncomeLite[]>([])
  const [cashMovementsLite, setCashMovementsLite] = useState<CashMovLite[]>([])

  const [search, setSearch] = useState('')
  const [filterTipo, setFilterTipo] = useState('all')
  const [filterDateStart, setFilterDateStart] = useState('')
  const [filterDateEnd, setFilterDateEnd] = useState('')
  const [filterValueMin, setFilterValueMin] = useState('')
  const [filterValueMax, setFilterValueMax] = useState('')
  const [filterDespesa, setFilterDespesa] = useState('all')
  const [filterBanco, setFilterBanco] = useState('all')
  const [showFilters, setShowFilters] = useState(false)

  const { sortField, sortDir, handleSort } = useSort<SortField>('carregado', 'desc')

  const [showUpload, setShowUpload] = useState(false)
  const [showManualModal, setShowManualModal] = useState(false)
  const [uploadTipo, setUploadTipo] = useState('automatico')
  const [uploadTipoCustom, setUploadTipoCustom] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadDone, setUploadDone] = useState(false)
  const [uploadResults, setUploadResults] = useState<UploadResult[]>([])
  const [skipExpense, setSkipExpense] = useState(false)
  const [createIncome, setCreateIncome] = useState(true)
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirm | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [forceDuplicate, setForceDuplicate] = useState<{ file: File; index: number } | null>(null)
  const [editDoc, setEditDoc] = useState<Document | null>(null)
  const [editForm, setEditForm] = useState<any>({})
  const [saving, setSaving] = useState(false)

  // Mudança de tipo de um documento, feita a partir da etiqueta da lista
  const [mudarTipo, setMudarTipo] = useState<{ doc: Document; novoTipo: string; apagarDespesa: boolean } | null>(null)
  const [aGuardarTipo, setAGuardarTipo] = useState(false)
  const [erroTipo, setErroTipo] = useState('')

  const [linkDoc, setLinkDoc] = useState<Document | null>(null)
  const [meters, setMeters] = useState<Meter[]>([])
  const [selectedMeterId, setSelectedMeterId] = useState('')
  const [linkingToQuadro, setLinkingToQuadro] = useState(false)
  const [linkDone, setLinkDone] = useState<'success' | 'duplicate' | null>(null)
  const [createExpenseConfirm, setCreateExpenseConfirm] = useState<Document | null>(null)
  const [creatingExpense, setCreatingExpense] = useState(false)

  const remainingFiles = useRef<{ file: File; index: number }[]>([])

  // Nomes dos documentos já guardados — assinala repetições antes de carregar.
  const existingDocNames = documents.map(d => d.original_name ?? '').filter(Boolean)

  function addUploadFiles(incoming: File[]) {
    setFiles(prev => {
      const { files: merged, ignored } = mergeUniqueFiles(prev, incoming)
      if (ignored.length > 0) {
        alert(`Ficheiro(s) já selecionado(s), ignorado(s):\n\n${ignored.join('\n')}`)
      }
      return merged
    })
  }

  const uploadDrop = useFileDrop({
    accept: ['.pdf', '.jpg', '.jpeg', '.png'],
    multiple: true,
    onFiles: addUploadFiles,
  })

  /**
   * Arrastar para QUALQUER ponto da página abre o mesmo fluxo do botão
   * "Carregar Documento", já com os ficheiros escolhidos — incluindo a
   * leitura por IA e a revisão antes de confirmar.
   */
  const pageDrop = useFileDrop({
    accept: ['.pdf', '.jpg', '.jpeg', '.png'],
    multiple: true,
    onWindow: true,
    disabled: uploading,
    onFiles: incoming => { addUploadFiles(incoming); setShowUpload(true) },
  })

  useEffect(() => { fetchAll() }, [])

  async function fetchAll() {
    setLoading(true)
    const [docsRes, leasesRes, bankTxRes, expensesRes, incomeRes, cashRes] = await Promise.all([
      supabase.from('documents').select('*').eq('status', 'ativo').order('created_at', { ascending: false }),
      supabase.from('leases').select('id, contract_file_path, start_date, tenant:tenants(name), space:spaces(ref)').not('contract_file_path', 'is', null),
      // Só as transações já ligadas a um documento, despesa ou receita — mesmo
      // padrão de consulta já usado em components/BankMatchModal.tsx.
      supabase.from('bank_transactions')
        .select('id, bank_id, transaction_date, description, amount, confirmed_document_id, confirmed_expense_id, confirmed_income_id')
        .or('confirmed_document_id.not.is.null,confirmed_expense_id.not.is.null,confirmed_income_id.not.is.null'),
      supabase.from('expenses').select('id, payment_method, bank_transaction_id'),
      supabase.from('income_records').select('id, document_id').not('document_id', 'is', null),
      supabase.from('cash_fund_movements').select('source_id, bank_transaction_id').eq('source', 'documento'),
    ])
    setDocuments(docsRes.data ?? [])
    setContracts((leasesRes.data ?? []) as Contrato[])
    setBankTransactions(bankTxRes.data ?? [])
    setExpensesLite(expensesRes.data ?? [])
    setIncomeRecordsLite(incomeRes.data ?? [])
    setCashMovementsLite(cashRes.data ?? [])
    setLoading(false)
  }

  async function handleCreateExpense(doc: Document) {
    setCreatingExpense(true)
    const expense_date = doc.doc_date ?? new Date().toISOString().slice(0, 10)
    const amount = doc.amount ?? 0

    const similares = await findSimilarExpenses(supabase, amount, expense_date)
    if (similares.length > 0) {
      const lista = similares.map(s => `• ${formatDate(s.expense_date)} — ${s.description} (${formatCurrency(s.amount)})`).join('\n')
      if (!confirm(`Já existe uma despesa parecida (mesmo valor, data próxima):\n\n${lista}\n\nCriar mesmo assim?`)) {
        setCreatingExpense(false)
        setCreateExpenseConfirm(null)
        return
      }
    }

    const { expense: newExpense } = await createExpense(supabase, {
      expense_date,
      category: doc.category ?? 'outros',
      type: 'pontual',
      description: doc.items_summary ?? doc.supplier_name ?? doc.original_name ?? 'Despesa',
      amount,
      payment_method: 'banco',
      supplier: doc.supplier_name ?? null,
      notes: doc.doc_number ? `Criado manualmente — Documento nº ${doc.doc_number}` : 'Criado manualmente a partir de documento',
      documentId: doc.id,
    })
    if (newExpense) await fetchAll()
    setCreatingExpense(false)
    setCreateExpenseConfirm(null)
  }

  function openEditModal(doc: Document) {
    setEditDoc(doc)
    setEditForm({
      original_name: doc.original_name ?? '',
      tipo: doc.tipo,
      tipo_custom: doc.tipo_custom ?? '',
      supplier_name: doc.supplier_name ?? '',
      amount: doc.amount != null ? String(doc.amount) : '',
      doc_date: doc.doc_date ?? '',
      doc_number: doc.doc_number ?? '',
      items_summary: doc.items_summary ?? '',
      category: doc.category ?? 'outros',
    })
  }

async function handleSaveEdit() {
  if (!editDoc) return
  setSaving(true)
  await supabase.from('documents').update({
    original_name: editForm.original_name || null,
    tipo: editForm.tipo,
    tipo_custom: editForm.tipo_custom || null,
    supplier_name: editForm.supplier_name || null,
    amount: editForm.amount ? parseFloat(editForm.amount) : null,
    doc_date: editForm.doc_date || null,
    doc_number: editForm.doc_number || null,
    items_summary: editForm.items_summary || null,
    category: editForm.category || null,
  }).eq('id', editDoc.id)

  // Mudou de fatura para receita: o documento afinal é dinheiro a ENTRAR.
  // Apaga a despesa criada por engano e cria o registo de receita.
  const passouAReceita = editForm.tipo === 'receita' && editDoc.tipo !== 'receita'
  if (passouAReceita) {
    const valor = editForm.amount ? Math.abs(parseFloat(editForm.amount)) : null

    if (editDoc.expense_id) {
      const apagar = window.confirm(
        'Este documento tinha uma despesa associada, criada automaticamente.\n\n' +
        'Como agora é uma receita, essa despesa deixa de fazer sentido. Queres apagá-la?'
      )
      if (apagar) {
        await deleteExpenseSafely(supabase, editDoc.expense_id)
      }
    }

    if (valor && editForm.doc_date) {
      const { data: jaExiste } = await supabase.from('income_records')
        .select('id').eq('document_id', editDoc.id).maybeSingle()

      if (!jaExiste) {
        await supabase.from('income_records').insert({
          description: editForm.items_summary || editForm.supplier_name || 'Receita',
          amount: valor,
          income_date: editForm.doc_date,
          category: editForm.category || 'energia_solar',
          document_id: editDoc.id,
          notes: editForm.doc_number ? `Documento nº ${editForm.doc_number}` : 'Convertido de despesa para receita',
        })
        alert('✅ Receita criada. Podes ajustar a origem em Financeiro → Receitas Extraordinárias.')
      }
    }
  }

  // Se o documento tem uma despesa associada, atualiza também a categoria da despesa
  if (!passouAReceita && editDoc.expense_id && editForm.category) {
    await supabase.from('expenses').update({
      category: editForm.category,
    }).eq('id', editDoc.expense_id)
  }

  // Transferência interna: criar movimento de saída no Fundo de Maneio se ainda não existir
  if (editForm.tipo === 'transferencia_interna' && editForm.amount && editForm.doc_date) {
    const { data: existingMovement } = await supabase.from('cash_fund_movements')
      .select('id').eq('source', 'documento').eq('source_id', editDoc.id).maybeSingle()
    if (!existingMovement) {
      await supabase.from('cash_fund_movements').insert({
        movement_date: editForm.doc_date,
        description: `Transferência para banco - ${editForm.doc_date}`,
        amount: -Math.abs(parseFloat(editForm.amount)),
        type: 'saida',
        source: 'documento',
        source_id: editDoc.id,
        notes: 'Criado automaticamente a partir de documento de transferência interna',
      })
    }
  }

  await logAccess({ action: 'editar', page: '/documentos', details: `Editou documento "${editDoc.original_name ?? editDoc.file_path}"` })

  setSaving(false)
  setEditDoc(null)
  fetchAll()
}

  async function openLinkModal(doc: Document) {
    const { data } = await supabase.from('meters').select('id, name, contract_number, location').eq('active', true).order('name')
    setMeters(data ?? [])
    setSelectedMeterId(data?.[0]?.id ?? '')
    setLinkDone(null)
    setLinkDoc(doc)
  }

  async function confirmLink() {
    if (!linkDoc || !selectedMeterId) return
    setLinkingToQuadro(true)
    const readingDate = linkDoc.doc_date
    if (!readingDate) { setLinkingToQuadro(false); return }
    const jaExiste = await meterReadingExists(supabase, selectedMeterId, readingDate, linkDoc.doc_number)
    if (jaExiste) { setLinkDone('duplicate'); setLinkingToQuadro(false); return }
    const { error: insertErr } = await supabase.from('meter_readings').insert({
      meter_id: selectedMeterId,
      reading_date: readingDate,
      reading_value: 0,
      invoice_amount: linkDoc.amount ?? null,
      invoice_number: linkDoc.doc_number ?? null,
      notes: `Ligado manualmente: ${linkDoc.original_name ?? ''}`,
    })
    if (insertErr) { alert(`Erro ao ligar: ${insertErr.message}`); setLinkingToQuadro(false); return }
    setLinkDone('success')
    setLinkingToQuadro(false)
  }

  async function processFile(file: File, index: number, force = false) {
    setUploadResults(prev => prev.map((r, i) => i === index ? { ...r, status: 'processing' } : r))
    const formData = new FormData()
    formData.append('file', file)
    formData.append('tipo', uploadTipo)
    if (uploadTipoCustom) formData.append('tipo_custom', uploadTipoCustom)
    if (force) formData.append('force', 'true')
    if (skipExpense) formData.append('skip_expense', 'true')
    if (uploadTipo === 'receita' && createIncome) formData.append('create_income', 'true')
    const res = await fetch('/api/process-document', { method: 'POST', body: formData })
    const data = await res.json()
    if (data.duplicate && !force) {
      setUploadResults(prev => prev.map((r, i) => i === index ? { ...r, status: 'duplicate', duplicate: data.existing } : r))
      return 'duplicate'
    }
    if (data.error) {
      setUploadResults(prev => prev.map((r, i) => i === index ? { ...r, status: 'error', error: data.error } : r))
    } else {
      setUploadResults(prev => prev.map((r, i) => i === index ? { ...r, status: 'success', autoExpense: data.autoExpense, expenseError: data.expenseError, cashMovementCreated: data.cashMovementCreated, detectedTipo: data.detectedTipo, waterReading: data.waterReading, meterReadingSkipped: data.meterReadingSkipped, ocrAviso: data.ocrFalhou ? data.ocrAviso : null, notaCredito: data.notaCredito } : r))
      await logAccess({ action: 'criar', page: '/documentos', details: `Carregou documento "${file.name}"` })
    }
    return 'done'
  }

  async function handleUpload() {
    if (files.length === 0) return
    setUploading(true); setUploadDone(false)
    const results: UploadResult[] = files.map(f => ({ fileName: f.name, status: 'pending' }))
    setUploadResults(results)
    for (let i = 0; i < files.length; i++) {
      const result = await processFile(files[i], i)
      if (result === 'duplicate') {
        remainingFiles.current = files.slice(i + 1).map((f, j) => ({ file: f, index: i + 1 + j }))
        setForceDuplicate({ file: files[i], index: i })
        setUploading(false)
        return
      }
    }
    setUploading(false); setUploadDone(true)
    fetchAll()
  }

  async function handleForceDuplicate() {
    if (!forceDuplicate) return
    setForceDuplicate(null); setUploading(true)
    await processFile(forceDuplicate.file, forceDuplicate.index, true)
    await continueUpload()
  }

  async function handleSkipDuplicate() {
    if (!forceDuplicate) return
    setUploadResults(prev => prev.map((r, i) => i === forceDuplicate.index ? { ...r, status: 'skipped' } : r))
    setForceDuplicate(null); setUploading(true)
    await continueUpload()
  }

  async function continueUpload() {
    for (const { file, index } of remainingFiles.current) {
      const result = await processFile(file, index)
      if (result === 'duplicate') {
        const remaining = remainingFiles.current.filter(r => r.index > index)
        remainingFiles.current = remaining
        setForceDuplicate({ file, index })
        setUploading(false)
        return
      }
    }
    remainingFiles.current = []
    setUploading(false); setUploadDone(true)
    fetchAll()
  }

  async function openDoc(path: string) {
    await openStorageDocument(supabase, path)
  }

  async function handleDeleteConfirm(deleteExpense: boolean) {
    if (!deleteConfirm) return
    setDeleting(true)
    const { doc } = deleteConfirm
    try {
      if (deleteExpense && doc.expense_id) {
        await deleteExpenseSafely(supabase, doc.expense_id)
      }
      if (doc.tipo === 'transferencia_interna') {
        await supabase.from('cash_fund_movements').delete().eq('source', 'documento').eq('source_id', doc.id)
      }
      if (doc.file_path) await supabase.storage.from('documents').remove([doc.file_path])
      await supabase.from('documents').delete().eq('id', doc.id)
      await logAccess({ action: 'apagar', page: '/documentos', details: `Apagou documento "${doc.original_name ?? doc.file_path}"${deleteExpense ? ' e despesa associada' : ''}` })
    } catch (e: any) { console.error('Erro ao apagar:', e) }
    setDeleting(false); setDeleteConfirm(null); fetchAll()
  }

  async function deleteContract(lease: Contrato) {
    if (!confirm(`Apagar o contrato de ${getTenantName(lease.tenant)}?`)) return
    if (lease.contract_file_path) await supabase.storage.from('documents').remove([lease.contract_file_path])
    await supabase.from('leases').update({ contract_file_path: null }).eq('id', lease.id)
    await logAccess({ action: 'apagar', page: '/documentos', details: `Apagou contrato de ${getTenantName(lease.tenant)}` })
    fetchAll()
  }

  function handleClose() {
    setShowUpload(false); setFiles([]); setUploadResults([])
    setUploadDone(false); setForceDuplicate(null)
    remainingFiles.current = []
  }

  function clearFilters() {
    setSearch(''); setFilterTipo('all'); setFilterDateStart('')
    setFilterDateEnd(''); setFilterValueMin(''); setFilterValueMax('')
    setFilterDespesa('all'); setFilterBanco('all')
  }

  // ------------------------------------------------------------ mudar tipo
  function abrirMudarTipo(doc: Document) {
    setMudarTipo({ doc, novoTipo: doc.tipo, apagarDespesa: false })
    setErroTipo('')
  }

  async function confirmarMudarTipo() {
    if (!mudarTipo) return
    const { doc, novoTipo, apagarDespesa } = mudarTipo
    if (novoTipo === doc.tipo) { setMudarTipo(null); return }

    setAGuardarTipo(true); setErroTipo('')

    const { error } = await supabase.from('documents').update({ tipo: novoTipo }).eq('id', doc.id)
    if (error) { setErroTipo(error.message); setAGuardarTipo(false); return }

    // A despesa associada só é tocada se o utilizador tiver dito que sim.
    if (apagarDespesa && doc.expense_id) {
      const erroDespesa = await deleteExpenseSafely(supabase, doc.expense_id)
      if (erroDespesa) { setErroTipo(`Tipo alterado, mas a despesa não foi apagada: ${erroDespesa}`); setAGuardarTipo(false); return }
    }

    await logAccess({
      action: 'editar',
      page: '/documentos',
      details: `Mudou o tipo do documento "${doc.original_name ?? doc.file_path}" de ${tipoLabels[doc.tipo] ?? doc.tipo} para ${tipoLabels[novoTipo] ?? novoTipo}`
        + (apagarDespesa && doc.expense_id ? ' e apagou a despesa associada' : ''),
    })

    setAGuardarTipo(false)
    setMudarTipo(null)
    await fetchAll()
  }

  const hasActiveFilters = !!(search || filterTipo !== 'all' || filterDateStart || filterDateEnd || filterValueMin || filterValueMax || filterDespesa !== 'all' || filterBanco !== 'all')

  // ------------------------------------------------------------ associação bancária
  // Mapas construídos a partir dos dados já carregados — o estado de cada
  // documento fica um simples lookup, sem mais nenhuma consulta à base de dados.
  const bankTxById = new Map(bankTransactions.map(t => [t.id, t]))
  const bankTxByDocId = new Map(bankTransactions.filter(t => t.confirmed_document_id).map(t => [t.confirmed_document_id as string, t]))
  const bankTxByExpenseId = new Map(bankTransactions.filter(t => t.confirmed_expense_id).map(t => [t.confirmed_expense_id as string, t]))
  const bankTxByIncomeId = new Map(bankTransactions.filter(t => t.confirmed_income_id).map(t => [t.confirmed_income_id as string, t]))
  const expenseById = new Map(expensesLite.map(e => [e.id, e]))
  const incomeIdByDocId = new Map(incomeRecordsLite.filter(r => r.document_id).map(r => [r.document_id as string, r.id]))
  const cashMovByDocId = new Map(cashMovementsLite.filter(m => m.bank_transaction_id).map(m => [m.source_id, m]))

  /**
   * Estado de associação bancária de um documento. A ligação não vive na
   * tabela documents — vive do lado do banco (bank_transactions.confirmed_*)
   * e em tabelas intermédias (expenses, income_records, cash_fund_movements).
   * Ordem de verificação, da ligação mais direta para a mais indireta:
   *   1. bank_transactions.confirmed_document_id aponta para este documento
   *   2. o documento tem despesa, e essa despesa está ligada a um movimento
   *   3. (receitas) o documento gerou um income_record já confirmado no banco
   *   4. (transferências internas) o movimento de caixa já foi confirmado no banco
   */
  function getBankStatus(doc: Document): BankStatus {
    // Cartas e registos prediais nunca têm contrapartida financeira; sem
    // valor não há nada para reconciliar.
    if (doc.tipo === 'carta' || doc.tipo === 'registo_predial') return { estado: 'na' }
    if (doc.amount == null) return { estado: 'na' }

    // 1. Ligação direta documento → transação bancária
    const direta = bankTxByDocId.get(doc.id)
    if (direta) return { estado: 'banco', tx: direta }

    // 2. Via despesa associada ao documento
    if (doc.expense_id) {
      const viaDespesa = bankTxByExpenseId.get(doc.expense_id)
      if (viaDespesa) return { estado: 'banco', tx: viaDespesa }

      const despesa = expenseById.get(doc.expense_id)
      if (despesa?.bank_transaction_id) {
        return { estado: 'banco', tx: bankTxById.get(despesa.bank_transaction_id) }
      }
      if (despesa?.payment_method === 'dinheiro') return { estado: 'numerario' }
    }

    // 3. Receita — via income_records
    if (doc.tipo === 'receita') {
      const incomeId = incomeIdByDocId.get(doc.id)
      if (incomeId) {
        const viaReceita = bankTxByIncomeId.get(incomeId)
        if (viaReceita) return { estado: 'banco', tx: viaReceita }
      }
    }

    // 4. Transferência interna — via movimento de caixa já confirmado no banco
    if (doc.tipo === 'transferencia_interna') {
      const movimento = cashMovByDocId.get(doc.id)
      if (movimento?.bank_transaction_id) {
        return { estado: 'banco', tx: bankTxById.get(movimento.bank_transaction_id) }
      }
    }

    return { estado: 'sem' }
  }

  const allDocs = [
    ...contracts.map(c => ({
      _tipo: 'contrato', _id: c.id,
      _nome: c.contract_file_path?.split('/').pop() ?? '—',
      _associado: `${getTenantName(c.tenant)} · ${getSpaceRef(c.space)}`,
      _data: c.start_date, _path: c.contract_file_path ?? '',
      _amount: null as number | null, _expense_id: null,
      _doc: null as Document | null, _contrato: c,
      _descricao: '', _created_at: '',
      _bankEstado: 'na' as BankStatusValue, _bankTx: undefined as BankTxAssoc | undefined,
    })),
    ...documents.map(d => {
      const banco = getBankStatus(d)
      return {
        _tipo: d.tipo, _id: d.id,
        _nome: d.original_name ?? d.file_path.split('/').pop() ?? '—',
        _associado: d.supplier_name ?? d.items_summary ?? '—',
        _data: d.doc_date, _path: d.file_path,
        _amount: d.amount, _expense_id: d.expense_id,
        _doc: d, _contrato: null,
        _descricao: d.items_summary ?? '',
        _created_at: d.created_at,
        _bankEstado: banco.estado, _bankTx: banco.tx,
      }
    }),
  ]

  const filtered = allDocs.filter(d => {
    if (search) {
      const s = normalizeText(search)
      if (!normalizeText(d._nome).includes(s) && !normalizeText(d._associado).includes(s) && !normalizeText(d._descricao).includes(s)) return false
    }
    if (filterTipo !== 'all' && d._tipo !== filterTipo) return false
    if (filterDateStart && d._data && d._data < filterDateStart) return false
    if (filterDateEnd && d._data && d._data > filterDateEnd) return false
    if (filterValueMin && (d._amount == null || d._amount < parseFloat(filterValueMin))) return false
    if (filterValueMax && (d._amount == null || d._amount > parseFloat(filterValueMax))) return false
    if (filterDespesa === 'sim' && !d._expense_id) return false
    if (filterDespesa === 'nao' && d._expense_id) return false
    if (filterBanco === 'sim' && d._bankEstado !== 'banco') return false
    if (filterBanco === 'nao' && d._bankEstado !== 'sem') return false
    if (filterBanco === 'numerario' && d._bankEstado !== 'numerario') return false
    return true
  }).sort((a, b) => {
    const dir = sortDir === 'asc' ? 1 : -1
    if (sortField === 'tipo') return dir * a._tipo.localeCompare(b._tipo)
    if (sortField === 'nome') return dir * a._nome.localeCompare(b._nome)
    if (sortField === 'associado') return dir * a._associado.localeCompare(b._associado)
    if (sortField === 'data') {
      if (!a._data) return 1; if (!b._data) return -1
      return dir * a._data.localeCompare(b._data)
    }
    if (sortField === 'valor') return dir * ((a._amount ?? 0) - (b._amount ?? 0))
    if (sortField === 'despesa') return dir * ((a._expense_id ? 1 : 0) - (b._expense_id ? 1 : 0))
    if (sortField === 'banco') return dir * (bankStatusRank[a._bankEstado] - bankStatusRank[b._bankEstado])
    if (sortField === 'carregado') {
      if (!a._created_at) return 1; if (!b._created_at) return -1
      return dir * a._created_at.localeCompare(b._created_at)
    }
    if (!a._created_at) return 1; if (!b._created_at) return -1
    return b._created_at.localeCompare(a._created_at)
  })

  const countByTipo = (tipo: string) => allDocs.filter(d => d._tipo === tipo).length

  const tipoCards = [
    { tipo: 'all', emoji: '📁', label: 'Todos', color: 'text-gray-600' },
    { tipo: 'contrato', emoji: '📄', label: 'Contratos', color: 'text-blue-600' },
    { tipo: 'fatura', emoji: '🧾', label: 'Faturas', color: 'text-orange-600' },
    { tipo: 'fatura_luz', emoji: '⚡', label: 'Luz', color: 'text-yellow-600' },
    { tipo: 'fatura_agua', emoji: '💧', label: 'Água', color: 'text-blue-500' },
    { tipo: 'registo_predial', emoji: '🏠', label: 'Prediais', color: 'text-purple-600' },
    { tipo: 'carta', emoji: '✉️', label: 'Cartas', color: 'text-gray-600' },
    { tipo: 'outro', emoji: '📦', label: 'Outros', color: 'text-gray-500' },
    { tipo: 'transferencia_interna', emoji: '🔄', label: 'Transferências', color: 'text-indigo-600' },
    { tipo: 'receita', emoji: '💰', label: 'Receitas', color: 'text-emerald-600' },
  ]

  return (
    <AppLayout>
      <div className="p-4 md:p-8">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Documentos</h1>
            <p className="text-sm text-gray-500 mt-1">{allDocs.length} ficheiros guardados</p>
          </div>
          {(isAdmin || isCoAdmin) && (
            <div className="flex gap-2">
              <button className="btn-secondary" onClick={() => setShowManualModal(true)}>
                <Plus className="w-4 h-4" /> Documento Manual
              </button>
              <button className="btn-primary" onClick={() => setShowUpload(true)}>
                <Plus className="w-4 h-4" /> Carregar Documento
              </button>
            </div>
          )}
        </div>

        <div className="flex gap-2 mb-6 flex-wrap">
          {tipoCards.map(({ tipo, emoji, label, color }) => (
            <button key={tipo} onClick={() => setFilterTipo(tipo)}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-sm font-medium transition-colors ${filterTipo === tipo ? 'border-emerald-400 bg-emerald-50 text-emerald-700' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}>
              <span>{emoji}</span>
              <span>{label}</span>
              <span className={`text-xs font-bold ${filterTipo === tipo ? 'text-emerald-600' : color}`}>
                {tipo === 'all' ? allDocs.length : countByTipo(tipo)}
              </span>
            </button>
          ))}
        </div>

        <div className="bg-white border border-gray-100 rounded-xl shadow-sm p-4 mb-6">
          <div className="flex gap-3 items-center">
            <div className="relative flex-1 min-w-0">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <input className="input pl-9 w-full" placeholder="Pesquisar por nome, fornecedor ou descrição..."
                value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            <button onClick={() => setShowFilters(!showFilters)}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-sm font-medium transition-colors flex-shrink-0 ${showFilters || filterDateStart || filterDateEnd || filterValueMin || filterValueMax || filterDespesa !== 'all' || filterBanco !== 'all' ? 'bg-blue-50 border-blue-200 text-blue-700' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>
              <Filter className="w-4 h-4" />
              Filtros
              {showFilters ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            {hasActiveFilters && (
              <button onClick={clearFilters} className="text-xs text-red-500 hover:underline whitespace-nowrap flex-shrink-0">
                Limpar tudo
              </button>
            )}
          </div>

          {showFilters && (
            <div className="mt-4 pt-4 border-t border-gray-100 grid grid-cols-3 gap-4">
              <div>
                <label className="text-xs font-medium text-gray-500 block mb-1.5">Data do documento — de</label>
                <input type="date" className="input text-sm w-full" value={filterDateStart} onChange={e => setFilterDateStart(e.target.value)} />
              </div>
              <div>
                <label className="text-xs font-medium text-gray-500 block mb-1.5">Data do documento — até</label>
                <input type="date" className="input text-sm w-full" value={filterDateEnd} onChange={e => setFilterDateEnd(e.target.value)} />
              </div>
              <div>
                <label className="text-xs font-medium text-gray-500 block mb-1.5">Despesa associada</label>
                <select className="input text-sm w-full" value={filterDespesa} onChange={e => setFilterDespesa(e.target.value)}>
                  <option value="all">Todas</option>
                  <option value="sim">✅ Com despesa</option>
                  <option value="nao">⚠ Sem despesa</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-medium text-gray-500 block mb-1.5">Associação bancária</label>
                <select className="input text-sm w-full" value={filterBanco} onChange={e => setFilterBanco(e.target.value)}>
                  <option value="all">Todas</option>
                  <option value="sim">✅ Com associação</option>
                  <option value="nao">⚠ Sem associação</option>
                  <option value="numerario">💵 Pagos em numerário</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-medium text-gray-500 block mb-1.5">Valor mínimo (€)</label>
                <input type="number" step="0.01" placeholder="ex: 10" className="input text-sm w-full"
                  value={filterValueMin} onChange={e => setFilterValueMin(e.target.value)} />
              </div>
              <div>
                <label className="text-xs font-medium text-gray-500 block mb-1.5">Valor máximo (€)</label>
                <input type="number" step="0.01" placeholder="ex: 1000" className="input text-sm w-full"
                  value={filterValueMax} onChange={e => setFilterValueMax(e.target.value)} />
              </div>
            </div>
          )}

          {hasActiveFilters && (
            <div className="mt-3 flex items-center gap-2 flex-wrap">
              <span className="text-xs text-gray-500">{filtered.length} resultado(s)</span>
              {search && <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">"{search}"</span>}
              {filterTipo !== 'all' && <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">{tipoLabels[filterTipo] ?? filterTipo}</span>}
            </div>
          )}
        </div>

        {loading ? (
          <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-emerald-600" /></div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center py-16 text-gray-400">
            <FolderOpen className="w-12 h-12 mb-3" />
            <p className="text-sm">Nenhum documento encontrado</p>
            {hasActiveFilters && <button onClick={clearFilters} className="mt-2 text-xs text-blue-500 hover:underline">Limpar filtros</button>}
          </div>
        ) : (
          <div className="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
            <table className="w-full">
              <thead className="bg-gray-50 border-b border-gray-100">
                <tr>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('tipo')}>Tipo <SortIcon field="tipo" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('nome')}>Ficheiro <SortIcon field="nome" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('associado')}>Associado a <SortIcon field="associado" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('data')}>Data doc. <SortIcon field="data" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('carregado')}>Carregado em <SortIcon field="carregado" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('valor')}>Valor <SortIcon field="valor" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('despesa')}>Despesa <SortIcon field="despesa" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header cursor-pointer select-none hover:text-gray-700" onClick={() => handleSort('banco')}>Banco <SortIcon field="banco" sortField={sortField} sortDir={sortDir} /></th>
                  <th className="table-header"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {filtered.map((doc, i) => (
                  <tr key={`${doc._tipo}-${doc._id}-${i}`} className="hover:bg-gray-50 transition-colors">
                    <td className="table-cell">
                      {(isAdmin || isCoAdmin) && doc._doc ? (
                        <button
                          onClick={() => abrirMudarTipo(doc._doc!)}
                          title="Clica para mudar o tipo deste documento"
                          className={`text-xs px-2 py-1 rounded-full font-medium hover:ring-2 hover:ring-offset-1 hover:ring-gray-300 transition-all cursor-pointer ${tipoColors[doc._tipo] ?? 'bg-gray-100 text-gray-700'}`}>
                          {tipoLabels[doc._tipo] ?? doc._tipo}
                        </button>
                      ) : (
                        <span className={`text-xs px-2 py-1 rounded-full font-medium ${tipoColors[doc._tipo] ?? 'bg-gray-100 text-gray-700'}`}>
                          {tipoLabels[doc._tipo] ?? doc._tipo}
                        </span>
                      )}
                    </td>
                    <td className="table-cell">
                      <div className="flex items-center gap-2">
                        <FileText className="w-4 h-4 text-gray-400 flex-shrink-0" />
                        <div>
                          <span className="text-sm text-gray-700 truncate max-w-xs block">{doc._nome}</span>
                          {doc._descricao && <span className={`text-xs truncate max-w-xs block ${doc._doc && estaPorReprocessar(doc._doc) ? 'text-red-600 font-medium' : 'text-gray-400'}`}>{doc._descricao}</span>}
                        </div>
                      </div>
                    </td>
                    <td className="table-cell text-sm text-gray-600">{doc._associado}</td>
                    <td className="table-cell text-sm text-gray-500">{doc._data ? formatDate(doc._data) : '—'}</td>
                    <td className="table-cell">
                      {doc._created_at ? <span className="text-xs text-gray-500">{formatDateTime(doc._created_at)}</span> : <span className="text-gray-300 text-xs">—</span>}
                    </td>
                    <td className="table-cell text-sm font-medium text-red-600">{doc._amount ? formatCurrency(doc._amount) : '—'}</td>
                    <td className="table-cell">
                      {doc._expense_id ? (
                        <Link href={`/despesas?expense_id=${doc._expense_id}`}
                          className="text-xs text-emerald-600 font-medium hover:underline">
                          ✅ Sim
                        </Link>
                      ) : doc._tipo === 'contrato' ? <span className="text-xs text-gray-400">—</span>
                        : ['receita', 'transferencia_interna'].includes(doc._tipo) ? <span className="text-xs text-gray-400">—</span>
                        : (isAdmin || isCoAdmin) && doc._doc ? (
                          <button onClick={() => setCreateExpenseConfirm(doc._doc!)}
                            title="Clica para criar despesa"
                            className="text-xs text-yellow-600 hover:text-yellow-800 hover:underline cursor-pointer">
                            ⚠ Não
                          </button>
                        ) : <span className="text-xs text-yellow-600">⚠ Não</span>}
                    </td>
                    <td className="table-cell">
                      {doc._bankEstado === 'banco' && doc._bankTx ? (
                        <Link href={`/financeiro/bancos/${doc._bankTx.bank_id}`}
                          title={`${formatDate(doc._bankTx.transaction_date)} · ${doc._bankTx.description} · ${formatCurrency(doc._bankTx.amount)}`}
                          className="text-xs text-emerald-600 font-medium hover:underline">
                          {bankStatusLabels.banco}
                        </Link>
                      ) : doc._bankEstado === 'numerario' ? (
                        <span className="text-xs text-gray-500" title="Pago em dinheiro — nunca aparece no extrato bancário">
                          {bankStatusLabels.numerario}
                        </span>
                      ) : doc._bankEstado === 'sem' ? (
                        <span className="text-xs text-yellow-600 font-medium">{bankStatusLabels.sem}</span>
                      ) : (
                        <span className="text-xs text-gray-400">{bankStatusLabels.na}</span>
                      )}
                    </td>
                    <td className="table-cell">
                      <div className="flex items-center gap-2">
                        <button onClick={() => openDoc(doc._path)}
                          className="flex items-center gap-1 text-xs text-emerald-600 hover:underline font-medium">
                          <Eye className="w-3.5 h-3.5" /> Abrir
                        </button>
                        {(isAdmin || isCoAdmin) && doc._tipo === 'fatura_luz' && doc._doc && (
                          <button onClick={() => openLinkModal(doc._doc!)} className="text-gray-400 hover:text-yellow-500 transition-colors" title="Ligar a Quadro Elétrico">
                            <Zap className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {(isAdmin || isCoAdmin) && doc._doc && (
                          <button onClick={() => openEditModal(doc._doc!)} className="text-gray-400 hover:text-blue-500 transition-colors">
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {(isAdmin || isCoAdmin) && (
                          <button onClick={() => doc._contrato ? deleteContract(doc._contrato) : setDeleteConfirm({ doc: doc._doc!, hasExpense: !!doc._expense_id })}
                            className="text-gray-300 hover:text-red-500 transition-colors">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal Editar */}
      {editDoc && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-lg p-6 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between mb-5">
              <h2 className="font-semibold text-lg text-gray-900">Editar Documento</h2>
              <button onClick={() => setEditDoc(null)}><X className="w-5 h-5 text-gray-400" /></button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="label">Nome do ficheiro</label>
                <input className="input" value={editForm.original_name}
                  onChange={e => setEditForm((f: any) => ({ ...f, original_name: e.target.value }))} />
              </div>
              <div>
                <label className="label">Tipo de Documento</label>
                <select className="input" value={editForm.tipo} onChange={e => setEditForm((f: any) => ({ ...f, tipo: e.target.value }))}>
                  <option value="fatura">🧾 Fatura</option>
                  <option value="fatura_luz">⚡ Fatura da Luz</option>
                  <option value="fatura_agua">💧 Fatura da Água</option>
                  <option value="receita">💰 Receita</option>
                  <option value="registo_predial">🏠 Registo Predial</option>
                  <option value="carta">✉️ Carta</option>
                  <option value="outro">📦 Outro</option>
                  <option value="transferencia_interna">🔄 Transferência Interna</option>
                </select>
              </div>
              {editForm.tipo === 'outro' && (
                <div>
                  <label className="label">Descrição do tipo</label>
                  <input className="input" placeholder="ex: Seguro, Licença..." value={editForm.tipo_custom}
                    onChange={e => setEditForm((f: any) => ({ ...f, tipo_custom: e.target.value }))} />
                </div>
              )}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="label">Data</label>
                  <input type="date" className="input" value={editForm.doc_date}
                    onChange={e => setEditForm((f: any) => ({ ...f, doc_date: e.target.value }))} />
                </div>
                <div>
                  <label className="label">Valor (€)</label>
                  <input type="number" step="0.01" className="input" value={editForm.amount}
                    onChange={e => setEditForm((f: any) => ({ ...f, amount: e.target.value }))} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="label">Fornecedor</label>
                  <input className="input" value={editForm.supplier_name}
                    onChange={e => setEditForm((f: any) => ({ ...f, supplier_name: e.target.value }))} />
                </div>
                <div>
                  <label className="label">Nº Documento</label>
                  <input className="input" value={editForm.doc_number}
                    onChange={e => setEditForm((f: any) => ({ ...f, doc_number: e.target.value }))} />
                </div>
              </div>
              <div>
                <label className="label">Categoria</label>
                <select className="input" value={editForm.category} onChange={e => setEditForm((f: any) => ({ ...f, category: e.target.value }))}>
                  {EXPENSE_CATEGORIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                </select>
              </div>
              <div>
                <label className="label">Resumo / Descrição</label>
                <textarea className="input" rows={3} value={editForm.items_summary}
                  onChange={e => setEditForm((f: any) => ({ ...f, items_summary: e.target.value }))} />
              </div>
            </div>
            <div className="flex justify-end gap-3 mt-6">
              <button className="btn-secondary" onClick={() => setEditDoc(null)}>Cancelar</button>
              <button className="btn-primary" onClick={handleSaveEdit} disabled={saving}>
                {saving ? 'A guardar...' : 'Guardar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sobreposição do arrastar para a página */}
      {pageDrop.isDragging && (
        <div className="fixed inset-0 z-[60] bg-emerald-900/30 flex items-center justify-center p-6 pointer-events-none">
          <div className="bg-white border-2 border-dashed border-emerald-500 rounded-2xl shadow-xl px-10 py-8 text-center">
            <p className="text-lg font-semibold text-emerald-700">Larga aqui para carregar os documentos</p>
            <p className="text-sm text-gray-500 mt-1">PDF, JPG ou PNG — podes largar vários de uma vez</p>
          </div>
        </div>
      )}

      {/* Modal Upload */}
      {showUpload && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div {...uploadDrop.dropProps} className="bg-white rounded-xl shadow-xl w-full max-w-lg p-6 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between mb-5">
              <h2 className="font-semibold text-lg text-gray-900">Carregar Documento</h2>
              <button onClick={handleClose}><X className="w-5 h-5 text-gray-400" /></button>
            </div>
            {!uploading && !uploadDone && !forceDuplicate && uploadResults.length === 0 && (
              <div className="space-y-4">
                <div>
                  <label className="label">Tipo de Documento *</label>
                  <select className="input" value={uploadTipo} onChange={e => setUploadTipo(e.target.value)}>
                    <option value="automatico">🤖 Automático (detetado pela IA)</option>
                    <option value="fatura">🧾 Fatura</option>
                    <option value="fatura_luz">⚡ Fatura da Luz</option>
                    <option value="fatura_agua">💧 Fatura da Água</option>
                    <option value="receita">💰 Receita</option>
                    <option value="registo_predial">🏠 Registo Predial</option>
                    <option value="carta">✉️ Carta</option>
                    <option value="outro">📦 Outro</option>
                    <option value="transferencia_interna">🔄 Transferência Interna</option>
                  </select>
                  {uploadTipo === 'automatico' && (
                    <p className="text-xs text-blue-600 mt-1.5">✨ A IA vai identificar automaticamente se é fatura, fatura de luz, água, etc.</p>
                  )}
                </div>
                {uploadTipo === 'outro' && (
                  <div>
                    <label className="label">Descrição do tipo</label>
                    <input className="input" placeholder="ex: Seguro, Licença..." value={uploadTipoCustom}
                      onChange={e => setUploadTipoCustom(e.target.value)} />
                  </div>
                )}
                <div>
                  <label className="label">
                    Ficheiros
                    <span className="text-xs text-emerald-600 font-normal ml-2">✨ OCR automático com IA</span>
                  </label>
                  <label
                    {...uploadDrop.dropProps}
                    className={`flex flex-col items-center gap-3 border-2 border-dashed rounded-xl p-6 cursor-pointer transition-colors ${
                      uploadDrop.isDragging ? 'border-emerald-500 bg-emerald-50' : 'border-gray-200 hover:border-emerald-400'
                    }`}>
                    <Upload className={`w-8 h-8 ${uploadDrop.isDragging ? 'text-emerald-500' : 'text-gray-300'}`} />
                    <div className="text-center">
                      <p className="font-medium text-gray-700 text-sm">
                        {uploadDrop.isDragging
                          ? 'Larga aqui os ficheiros'
                          : files.length > 0 ? `${files.length} ficheiro(s) selecionado(s)` : 'Arrasta para aqui ou clica para selecionar'}
                      </p>
                      <p className="text-xs text-gray-400 mt-1">PDF, JPG, PNG — duplicados são detetados automaticamente</p>
                    </div>
                    <input type="file" accept=".pdf,.jpg,.jpeg,.png" multiple className="hidden"
                      onChange={e => { addUploadFiles(Array.from(e.target.files ?? [])); e.target.value = '' }} />
                  </label>
                  <SelectedFilesList
                    files={files}
                    knownNames={existingDocNames}
                    onRemove={i => setFiles(prev => prev.filter((_, idx) => idx !== i))}
                    onClear={() => setFiles([])}
                  />
                  {['fatura', 'fatura_luz', 'fatura_agua', 'automatico'].includes(uploadTipo) && (
                    <label className="flex items-center gap-2 mt-3 cursor-pointer select-none">
                      <input type="checkbox" checked={!skipExpense} onChange={e => setSkipExpense(!e.target.checked)} className="accent-emerald-600 w-4 h-4" />
                      <span className="text-sm text-gray-700">Criar despesa automaticamente</span>
                    </label>
                  )}
                  {uploadTipo === 'receita' && (
                    <label className="flex items-center gap-2 mt-3 cursor-pointer select-none">
                      <input type="checkbox" checked={createIncome} onChange={e => setCreateIncome(e.target.checked)} className="accent-emerald-600 w-4 h-4" />
                      <span className="text-sm text-gray-700">Criar receita automaticamente</span>
                    </label>
                  )}
                </div>
              </div>
            )}
            {forceDuplicate && !uploading && (
              <div className="space-y-4">
                {uploadResults.filter(r => r.status !== 'pending').length > 0 && (
                  <div className="space-y-1 max-h-40 overflow-y-auto mb-2">
                    {uploadResults.map((r, i) => (
                      r.status !== 'pending' && (
                        <div key={i} className={`flex items-center gap-2 p-2 rounded-lg text-xs ${r.status === 'success' ? 'bg-emerald-50' : r.status === 'error' ? 'bg-red-50' : r.status === 'skipped' ? 'bg-gray-50' : 'bg-yellow-50'}`}>
                          {r.status === 'success' && <CheckCircle className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />}
                          {r.status === 'error' && <AlertCircle className="w-3.5 h-3.5 text-red-600 flex-shrink-0" />}
                          {r.status === 'skipped' && <span className="text-gray-400 flex-shrink-0">—</span>}
                          {r.status === 'duplicate' && <AlertCircle className="w-3.5 h-3.5 text-yellow-600 flex-shrink-0" />}
                          <span className="truncate text-gray-700">{r.fileName}</span>
                        </div>
                      )
                    ))}
                  </div>
                )}
                <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 space-y-3">
                  <p className="text-sm text-yellow-800 font-medium">⚠ Este ficheiro já foi carregado anteriormente!</p>
                  <p className="text-xs text-yellow-700">Ficheiro: <strong>{forceDuplicate.file.name}</strong></p>
                  <div className="flex gap-2">
                    <button onClick={handleForceDuplicate} className="flex-1 py-2 rounded-lg bg-yellow-500 text-white text-sm font-medium hover:bg-yellow-600">
                      Sim, carregar na mesma
                    </button>
                    <button onClick={handleSkipDuplicate} className="flex-1 py-2 rounded-lg border border-gray-200 text-gray-600 text-sm font-medium hover:bg-gray-50">
                      Saltar este ficheiro
                    </button>
                  </div>
                </div>
              </div>
            )}
            {(uploading || uploadDone) && !forceDuplicate && (
              <div className="space-y-2">
                {!uploadDone && <p className="text-sm text-gray-600 mb-3">A processar com IA...</p>}
                {uploadDone && <p className="text-sm font-medium text-gray-700 mb-3">Processamento concluído!</p>}
                {uploadResults.map((r, i) => (
                  <div key={i} className={`flex items-center gap-3 p-3 rounded-lg ${r.status === 'success' ? 'bg-emerald-50' : r.status === 'error' ? 'bg-red-50' : r.status === 'duplicate' ? 'bg-yellow-50' : r.status === 'skipped' ? 'bg-gray-50' : r.status === 'processing' ? 'bg-blue-50' : 'bg-gray-50'}`}>
                    {r.status === 'success' && <CheckCircle className="w-4 h-4 text-emerald-600 flex-shrink-0" />}
                    {r.status === 'error' && <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0" />}
                    {r.status === 'duplicate' && <AlertCircle className="w-4 h-4 text-yellow-600 flex-shrink-0" />}
                    {r.status === 'skipped' && <span className="text-gray-400 text-xs flex-shrink-0">—</span>}
                    {r.status === 'processing' && <Loader2 className="w-4 h-4 animate-spin text-blue-600 flex-shrink-0" />}
                    {r.status === 'pending' && <div className="w-4 h-4 rounded-full border-2 border-gray-300 flex-shrink-0" />}
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-gray-800 truncate">{r.fileName}</p>
                      {r.status === 'success' && r.notaCredito && (
                        <p className="text-xs text-amber-600">⚠ Nota de crédito (anula {r.notaCredito.anula ?? 'fatura não identificada'}): sem leitura no quadro nem despesa. Trata a fatura anulada à mão.</p>
                      )}
                      {r.status === 'success' && r.ocrAviso && (
                        <p className="text-xs text-red-600 font-medium">⚠ Leitura automática falhou: {r.ocrAviso}. O documento ficou guardado sem dados e marcado &quot;por reprocessar&quot;.</p>
                      )}
                      {r.status === 'success' && r.detectedTipo && uploadTipo === 'automatico' && !r.ocrAviso && (
                        <p className="text-xs text-blue-600">🤖 Detetado: {tipoLabels[r.detectedTipo] ?? r.detectedTipo}</p>
                      )}
                      {r.status === 'success' && r.autoExpense && <p className="text-xs text-emerald-600">✓ Despesa criada automaticamente</p>}
                      {r.status === 'success' && r.expenseError && <p className="text-xs text-red-600">⚠ Despesa não criada: {r.expenseError}</p>}
                      {r.status === 'success' && r.waterReading?.status === 'created' && (
                        <p className="text-xs text-emerald-600">✓ Leitura criada no contador &quot;{r.waterReading.meterName}&quot; (por {r.waterReading.matchReason})</p>
                      )}
                      {r.status === 'success' && r.waterReading?.status === 'duplicate' && (
                        <p className="text-xs text-gray-500">ℹ A leitura desta fatura já existia no contador &quot;{r.waterReading.meterName}&quot;</p>
                      )}
                      {r.status === 'success' && r.waterReading?.status === 'no_meter' && (
                        <p className="text-xs text-amber-600">⚠ Sem contador de água correspondente — documento arquivado, leitura não criada</p>
                      )}
                      {r.status === 'success' && r.waterReading?.status === 'no_date' && (
                        <p className="text-xs text-amber-600">⚠ A fatura não tem data de leitura — leitura não criada</p>
                      )}
                      {r.status === 'success' && r.waterReading?.status === 'regressao' && (
                        <p className="text-xs text-amber-600">⚠ Leitura não criada no contador &quot;{r.waterReading.meterName}&quot;: é menor do que a anterior. Confirma a fatura e registo-a à mão.</p>
                      )}
                      {r.status === 'success' && r.waterReading?.status === 'error' && (
                        <p className="text-xs text-red-600">⚠ Leitura de água não criada: {r.waterReading.error}</p>
                      )}
                      {r.status === 'success' && r.meterReadingSkipped && (
                        <p className="text-xs text-amber-600">⚠ Leitura não criada no quadro: é menor do que a anterior. Confirma a fatura e registo-a à mão.</p>
                      )}
                      {r.status === 'success' && (r as any).autoIncome && <p className="text-xs text-emerald-600">✓ Receita criada automaticamente</p>}
                      {r.status === 'success' && r.cashMovementCreated && <p className="text-xs text-emerald-600">✓ Movimento criado no Fundo de Maneio</p>}
                      {r.status === 'success' && !r.autoExpense && !r.cashMovementCreated && !r.detectedTipo && <p className="text-xs text-gray-500">✓ Documento guardado</p>}
                      {r.status === 'skipped' && <p className="text-xs text-gray-500">Saltado</p>}
                      {r.error && <p className="text-xs text-red-600">{r.error}</p>}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-3 mt-6">
              <button className="btn-secondary" onClick={handleClose}>{uploadDone ? 'Fechar' : 'Cancelar'}</button>
              {!uploadDone && !uploading && !forceDuplicate && uploadResults.length === 0 && (
                <button className="btn-primary" onClick={handleUpload} disabled={files.length === 0}>
                  <FileText className="w-4 h-4" />
                  Carregar {files.length > 0 ? `${files.length} ficheiro(s)` : ''}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal apagar */}
      {deleteConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-semibold text-lg text-gray-900">Apagar Documento</h2>
              <button onClick={() => setDeleteConfirm(null)}><X className="w-5 h-5 text-gray-400" /></button>
            </div>
            <p className="text-sm text-gray-600 mb-2">Tens a certeza que queres apagar:</p>
            <p className="font-medium text-gray-900 mb-4">{deleteConfirm.doc.original_name ?? deleteConfirm.doc.file_path}</p>
            {deleteConfirm.hasExpense ? (
              <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4">
                <p className="text-sm text-yellow-800 font-medium mb-3">💸 Este documento tem uma despesa associada. O que queres fazer?</p>
                <div className="flex flex-col gap-2">
                  <button onClick={() => handleDeleteConfirm(true)} disabled={deleting}
                    className="w-full py-2.5 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-50">
                    {deleting ? 'A apagar...' : '🗑️ Apagar documento e despesa'}
                  </button>
                  <button onClick={() => handleDeleteConfirm(false)} disabled={deleting}
                    className="w-full py-2.5 rounded-lg bg-orange-500 text-white text-sm font-medium hover:bg-orange-600 disabled:opacity-50">
                    {deleting ? 'A apagar...' : '📄 Apagar só o documento'}
                  </button>
                  <button onClick={() => setDeleteConfirm(null)} className="w-full py-2.5 rounded-lg border border-gray-200 text-gray-600 text-sm">Cancelar</button>
                </div>
              </div>
            ) : (
              <div className="flex justify-end gap-3">
                <button className="btn-secondary" onClick={() => setDeleteConfirm(null)}>Cancelar</button>
                <button onClick={() => handleDeleteConfirm(false)} disabled={deleting}
                  className="px-4 py-2 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-50">
                  {deleting ? 'A apagar...' : 'Apagar'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal Criar Despesa a partir de Documento */}
      {createExpenseConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-semibold text-lg text-gray-900">Criar Despesa</h2>
              <button onClick={() => setCreateExpenseConfirm(null)}><X className="w-5 h-5 text-gray-400" /></button>
            </div>
            <p className="text-sm text-gray-600 mb-4">Queres criar uma despesa a partir deste documento?</p>
            <div className="bg-gray-50 rounded-lg p-4 space-y-2 mb-5 text-sm">
              <p className="font-medium text-gray-900 truncate">{createExpenseConfirm.original_name}</p>
              {createExpenseConfirm.supplier_name && <p className="text-gray-600">🏪 {createExpenseConfirm.supplier_name}</p>}
              {createExpenseConfirm.doc_date && <p className="text-gray-600">📅 {formatDate(createExpenseConfirm.doc_date)}</p>}
              {createExpenseConfirm.amount != null && (
                <p className="text-gray-900 font-semibold">💶 {formatCurrency(createExpenseConfirm.amount)}</p>
              )}
              {!createExpenseConfirm.amount && (
                <p className="text-yellow-600 text-xs">⚠ Sem valor extraído — a despesa será criada com 0€. Edita depois.</p>
              )}
            </div>
            <div className="flex gap-3">
              <button className="btn-secondary flex-1" onClick={() => setCreateExpenseConfirm(null)}>Cancelar</button>
              <button className="btn-primary flex-1" onClick={() => handleCreateExpense(createExpenseConfirm)} disabled={creatingExpense}>
                {creatingExpense ? 'A criar...' : 'Criar Despesa'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Ligar Fatura ao Quadro Elétrico */}
      {linkDoc && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-5">
              <h2 className="font-semibold text-lg text-gray-900">Ligar Fatura ao Quadro</h2>
              <button onClick={() => setLinkDoc(null)}><X className="w-5 h-5 text-gray-400" /></button>
            </div>
            {!linkDone ? (
              <>
                <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3 mb-4">
                  <p className="text-sm font-medium text-gray-800 truncate">{linkDoc.original_name}</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {linkDoc.doc_date ? formatDate(linkDoc.doc_date) : 'Sem data'} {linkDoc.amount ? '· ' + formatCurrency(linkDoc.amount) : ''}
                  </p>
                </div>
                {!linkDoc.doc_date && (
                  <p className="text-xs text-red-600 mb-3">Este documento nao tem data. Edita o documento primeiro.</p>
                )}
                <div className="mb-5">
                  <label className="label">Quadro Eletrico</label>
                  <select className="input" value={selectedMeterId} onChange={e => setSelectedMeterId(e.target.value)}>
                    {meters.length === 0 && <option value="">Sem quadros disponiveis</option>}
                    {meters.map(m => (
                      <option key={m.id} value={m.id}>{m.name}{m.location ? ' - ' + m.location : ''}</option>
                    ))}
                  </select>
                </div>
                <div className="flex justify-end gap-3">
                  <button className="btn-secondary" onClick={() => setLinkDoc(null)}>Cancelar</button>
                  <button className="btn-primary" onClick={confirmLink}
                    disabled={linkingToQuadro || !selectedMeterId || !linkDoc.doc_date}>
                    {linkingToQuadro ? <><Loader2 className="w-4 h-4 animate-spin inline mr-1" />A ligar...</> : <><Zap className="w-4 h-4 inline mr-1" />Ligar</>}
                  </button>
                </div>
              </>
            ) : linkDone === 'success' ? (
              <div className="text-center py-4">
                <CheckCircle className="w-10 h-10 text-emerald-500 mx-auto mb-3" />
                <p className="font-medium text-gray-900">Ligado com sucesso!</p>
                <p className="text-sm text-gray-500 mt-1">A leitura foi criada no Quadro Eletrico.</p>
                <button className="btn-secondary mt-4" onClick={() => setLinkDoc(null)}>Fechar</button>
              </div>
            ) : (
              <div className="text-center py-4">
                <AlertCircle className="w-10 h-10 text-yellow-500 mx-auto mb-3" />
                <p className="font-medium text-gray-900">Ja existe uma leitura nesta data</p>
                <p className="text-sm text-gray-500 mt-1">Ja ha uma leitura registada para este quadro na data da fatura.</p>
                <button className="btn-secondary mt-4" onClick={() => setLinkDoc(null)}>Fechar</button>
              </div>
            )}
          </div>
        </div>
      )}
      {/* Modal Documento Manual */}
      {showManualModal && (
        <ManualDocumentModal
          onClose={() => setShowManualModal(false)}
          onSaved={() => { setShowManualModal(false); fetchAll() }}
        />
      )}

      {/* Mudar o tipo de um documento */}
      {mudarTipo && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md">
            <div className="flex items-center justify-between p-5 border-b border-gray-100">
              <h2 className="font-semibold text-lg text-gray-900">Mudar o tipo do documento</h2>
              <button onClick={() => setMudarTipo(null)}><X className="w-5 h-5 text-gray-400" /></button>
            </div>

            <div className="p-5 space-y-4">
              <div>
                <p className="text-xs text-gray-500 mb-1">Documento</p>
                <p className="text-sm text-gray-800 bg-gray-50 rounded-lg px-3 py-2 break-words">
                  {mudarTipo.doc.original_name ?? mudarTipo.doc.file_path}
                </p>
              </div>

              <div>
                <label className="label">Tipo</label>
                <div className="flex items-center gap-2 text-sm mb-2">
                  <span className={`text-xs px-2 py-1 rounded-full font-medium ${tipoColors[mudarTipo.doc.tipo] ?? 'bg-gray-100'}`}>
                    {tipoLabels[mudarTipo.doc.tipo] ?? mudarTipo.doc.tipo}
                  </span>
                  <span className="text-gray-400">passa a</span>
                  <span className={`text-xs px-2 py-1 rounded-full font-medium ${tipoColors[mudarTipo.novoTipo] ?? 'bg-gray-100'}`}>
                    {tipoLabels[mudarTipo.novoTipo] ?? mudarTipo.novoTipo}
                  </span>
                </div>
                <select className="input" value={mudarTipo.novoTipo}
                  onChange={e => setMudarTipo(m => m && ({ ...m, novoTipo: e.target.value }))}>
                  {Object.entries(tipoLabels).map(([valor, etiqueta]) => (
                    <option key={valor} value={valor}>{etiqueta}</option>
                  ))}
                </select>
              </div>

              {mudarTipo.doc.expense_id ? (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-2.5">
                  <p className="text-sm text-amber-800 font-medium">
                    ⚠ Este documento tem uma despesa associada
                  </p>
                  <p className="text-xs text-amber-700">
                    Se deixou de ser uma fatura, essa despesa provavelmente também não deve existir.
                    Escolhe o que fazer:
                  </p>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="radio" name="despesa" className="accent-emerald-600 mt-0.5"
                      checked={!mudarTipo.apagarDespesa}
                      onChange={() => setMudarTipo(m => m && ({ ...m, apagarDespesa: false }))} />
                    <span className="text-sm text-gray-700">
                      <strong>Manter a despesa</strong>
                      <span className="block text-xs text-gray-500">Só muda o tipo. As contas ficam iguais.</span>
                    </span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="radio" name="despesa" className="accent-red-600 mt-0.5"
                      checked={mudarTipo.apagarDespesa}
                      onChange={() => setMudarTipo(m => m && ({ ...m, apagarDespesa: true }))} />
                    <span className="text-sm text-gray-700">
                      <strong className="text-red-600">Apagar a despesa</strong>
                      <span className="block text-xs text-gray-500">
                        Apaga também a saída no fundo de maneio, se existir. Não se pode desfazer.
                      </span>
                    </span>
                  </label>
                </div>
              ) : (
                <p className="text-xs text-gray-500 bg-gray-50 rounded-lg px-3 py-2">
                  Este documento não tem despesa associada — só muda a etiqueta.
                </p>
              )}

              {erroTipo && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{erroTipo}</p>}
            </div>

            <div className="flex justify-end gap-3 p-4 border-t border-gray-100">
              <button className="btn-secondary" onClick={() => setMudarTipo(null)}>Cancelar</button>
              <button
                className={mudarTipo.apagarDespesa
                  ? 'px-4 py-2 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-50'
                  : 'btn-primary'}
                onClick={confirmarMudarTipo}
                disabled={aGuardarTipo || mudarTipo.novoTipo === mudarTipo.doc.tipo}>
                {aGuardarTipo ? 'A guardar...'
                  : mudarTipo.novoTipo === mudarTipo.doc.tipo ? 'Escolhe um tipo diferente'
                  : mudarTipo.apagarDespesa ? 'Mudar e apagar a despesa'
                  : 'Confirmar mudança'}
              </button>
            </div>
          </div>
        </div>
      )}
    </AppLayout>
  )
}

// https://quinta-gestao.vercel.app/documentos
