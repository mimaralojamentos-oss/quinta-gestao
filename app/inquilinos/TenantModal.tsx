'use client'
import { useState, useEffect } from 'react'
import { supabase } from '@/lib/supabase'
import { Tenant } from '@/lib/types'
import { X, User, Home, FileText, Plus, Trash2, Pencil, ChevronRight, ChevronLeft, Upload, Loader2, Sparkles, Printer, ReceiptText, Banknote, Mail } from 'lucide-react'
import EmailComposer from '@/components/EmailComposer'
import { formatCurrency, formatDate, getCurrentMonth, getMonthLabel } from '@/lib/utils'
import { logAccess } from '@/lib/logAccess'
import { useFileDrop } from '@/lib/useFileDrop'
import DestinoPagamentoPicker from '@/components/DestinoPagamentoPicker'
import {
  buildRentPaymentPlan, applyRentPaymentPlan, buildManualPlanItems, buildPlanFromManualItems, validateManualPlan,
  type DestinoPagamento, type RentPaymentPlan, type ManualPlanItem,
} from '@/lib/rentPaymentPlan'
import ManualAllocationEditor from '@/components/ManualAllocationEditor'
import { consumeAdvances, releaseAdvance, describeAdvanceTarget, buildAppliedAdvanceMap } from '@/lib/advanceCredit'
import { planearReversaoPagamento, reverterPagamento, textoConfirmacao } from '@/lib/paymentReversal'
import { getDebtRemaining } from '@/lib/debts'
import { getMonthlyRentStatus, rendaMensalDoInquilino, ehRenda, ehRendaSemData, validarRendaComData } from '@/lib/rentShortfall'
import { totalEmDivida, ficaEmPorPagar } from '@/lib/tenantDebt'
import { getDepositShortfall } from '@/lib/depositShortfall'

interface Props {
  tenant: Tenant | null
  onClose: () => void
  onSaved: () => void
  initialTab?: 'dados' | 'espacos' | 'conta'
}

const tipoConfig = {
  renda:  { label: '🏠 Renda' },
  caucao: { label: '🔒 Caução' },
  extra:  { label: '➕ Extra' },
  luz:    { label: '⚡ Luz' },
  adiantamento: { label: '💰 Adiantamento' },
  divida: { label: '⚠️ Dívida' },
  eletricidade: { label: '⚡ Eletricidade' },
  agua: { label: '💧 Água' },
}

interface PaymentRow {
  id?: string
  lease_id?: string
  /** Só nos registos feitos depois da migração dos grupos de recebimento. */
  receipt_group_id?: string | null
  reference_month: string
  amount: number
  payment_date: string | null
  payment_method: string | null
  tipo: string
  notes?: string | null
  used?: boolean
  lease?: any
  isMissing?: boolean
  isManualDebt?: boolean
  isElecCharge?: boolean
  isWaterCharge?: boolean
  isDeposit?: boolean
  /**
   * Renda gravada na base SEM data de pagamento. Não conta como paga nem
   * como dívida: é um registo por corrigir (pôr a data ou apagar). A dívida
   * desse mês está na linha "em falta" do próprio mês.
   */
  semDataDePagamento?: boolean
  isPartialElec?: boolean
  isPartialWater?: boolean
  remainingAmount?: number
  /** Destino de um adiantamento já consumido ('renda' | 'eletricidade' | 'agua'). */
  applied_to_type?: string | null
  /** Mês da renda a que o adiantamento foi aplicado. */
  applied_to_month?: string | null
  /** Adiantamento que ajudou a pagar esta renda (só para efeitos de apresentação). */
  advanceApplied?: number
  /** Valor a mostrar na linha — dinheiro + adiantamento. Não entra nos totais. */
  displayAmount?: number
  /** Linha de renda coberta apenas por adiantamento (não existe pagamento em dinheiro). */
  isAdvanceOnly?: boolean
  /**
   * Este pagamento já aparece como sub-linha dentro do cartão do mês em
   * falta a que pertence — continua no array `payments` (para os totais e
   * as impressões não mudarem), mas não é desenhado como cartão à parte.
   */
  absorbedIntoShortfall?: boolean
  /**
   * Histórico dos pagamentos parciais já feitos contra esta rubrica (data +
   * valor explícitos). `date: null` só acontece quando não existe nenhum
   * registo datado desse pagamento (ex.: eletricidade paga pelo banco antes
   * de haver rasto na tabela de movimentos de caixa) — nesse caso mostra-se
   * o valor sem inventar uma data.
   */
  partialPayments?: { amount: number; date: string | null; method: string | null }[]
}

export default function TenantModal({ tenant, onClose, onSaved, initialTab }: Props) {
  const isNew = !tenant

  const [createMode, setCreateMode] = useState<'escolha' | 'manual' | 'ocr'>('escolha')
  const [step, setStep] = useState<1 | 2>(1)
  const [newTenantId, setNewTenantId] = useState<string | null>(null)
  const [tab, setTab] = useState<'dados' | 'espacos' | 'conta'>(initialTab ?? 'dados')

  const [form, setForm] = useState({
    name: tenant?.name ?? '',
    phone: tenant?.phone ?? '',
    email: tenant?.email ?? '',
    nif: tenant?.nif ?? '',
    notes: tenant?.notes ?? '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const [contractFile, setContractFile] = useState<File | null>(null)
  const [processingOCR, setProcessingOCR] = useState(false)
  const [ocrDone, setOcrDone] = useState(false)
  const [ocrError, setOcrError] = useState('')

  const [spaces, setSpaces] = useState<any[]>([])
  const [contractForm, setContractForm] = useState({
    space_id: '', monthly_rent: '', deposit: '', start_date: '', end_date: '', notes: '', status: 'ativo', skip: false,
  })
  const [savingContract, setSavingContract] = useState(false)
  const [contractError, setContractError] = useState('')

  const [allSpaces, setAllSpaces] = useState<any[]>([])
  const [assignedSpaces, setAssignedSpaces] = useState<string[]>([])
  const [savingSpaces, setSavingSpaces] = useState(false)
  // Contrato ativo de cada espaço: esses espaços seguem o contrato, não se mexem à mão
  const [contratoPorEspaco, setContratoPorEspaco] = useState<Record<string, { tenant_id: string; tenant_name: string | null }>>({})

  const [payments, setPayments] = useState<PaymentRow[]>([])
  const [leases, setLeases] = useState<any[]>([])
  const [loadingPayments, setLoadingPayments] = useState(false)
  // Só apresentação: dura enquanto o modal está aberto.
  const [filtroConta, setFiltroConta] = useState<'todos' | 'por_pagar'>('todos')
  const [showPaymentForm, setShowPaymentForm] = useState(false)
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null)
  const [paymentForm, setPaymentForm] = useState({
    lease_id: '', reference_month: getCurrentMonth().slice(0, 7), amount: '',
    payment_date: new Date().toISOString().slice(0, 10), payment_method: 'dinheiro',
    tipo: 'renda', notes: '', is_debt: false,
  })
  const [savingPayment, setSavingPayment] = useState(false)
  const [paymentError, setPaymentError] = useState('')

  const [showEmailModal, setShowEmailModal] = useState(false)

  const [showRecebimentoForm, setShowRecebimentoForm] = useState(false)
  const [recebimentoForm, setRecebimentoForm] = useState<{
    date: string; amount: string; method: string; destino: DestinoPagamento; note: string
  }>({
    date: new Date().toISOString().slice(0, 10),
    amount: '',
    method: 'dinheiro',
    destino: 'auto',
    note: '',
  })
  const [savingRecebimento, setSavingRecebimento] = useState(false)
  // Distribuição deste recebimento em concreto — calculada pelo motor único
  // (lib/rentPaymentPlan.ts), à medida que o valor é escrito.
  const [recebimentoPlan, setRecebimentoPlan] = useState<RentPaymentPlan | null>(null)
  const [recebimentoPlanLoading, setRecebimentoPlanLoading] = useState(false)
  // Destino "Manual" — lista de rubricas em aberto (lib/rentPaymentPlan.ts)
  // e os valores que o utilizador escolhe para cada uma.
  const [manualItems, setManualItems] = useState<ManualPlanItem[]>([])
  const [manualValues, setManualValues] = useState<Record<string, number>>({})
  const [applyingAdvanceKey, setApplyingAdvanceKey] = useState<string | null>(null)
  const [releasingAdvanceId, setReleasingAdvanceId] = useState<string | null>(null)

  useEffect(() => {
    async function loadSpaces() {
      const { data } = await supabase.from('spaces').select('*').order('ref')
      setSpaces(data ?? [])
      setAllSpaces(data ?? [])
    }
    loadSpaces()
    if (tenant) { fetchSpaces(); fetchPayments() }
  }, [tenant])

  async function fetchSpaces() {
    const [{ data }, { data: ativos }] = await Promise.all([
      supabase.from('spaces').select('id, ref, status, tenant_id').order('ref'),
      supabase.from('leases').select('space_id, tenant_id, tenant:tenants(name)').eq('status', 'ativo'),
    ])
    const porEspaco: Record<string, { tenant_id: string; tenant_name: string | null }> = {}
    for (const l of (ativos ?? []) as any[]) {
      if (l.space_id && !porEspaco[l.space_id]) porEspaco[l.space_id] = { tenant_id: l.tenant_id, tenant_name: l.tenant?.name ?? null }
    }
    setContratoPorEspaco(porEspaco)
    setAllSpaces(data ?? [])
    const assigned = (data ?? []).filter(s => s.tenant_id === tenant?.id).map(s => s.id)
    setAssignedSpaces(assigned)
  }

  async function fetchPayments() {
    if (!tenant) return
    setLoadingPayments(true)
    const { data: leasesData } = await supabase
      .from('leases').select('id, space:spaces(ref), monthly_rent, deposit, status, start_date, end_date')
      .eq('tenant_id', tenant.id)
    setLeases(leasesData ?? [])

    const leaseIds = (leasesData ?? []).map(l => l.id)
    const activeLease = (leasesData ?? []).find(l => l.status === 'ativo')
    if (activeLease) setPaymentForm(f => ({ ...f, lease_id: activeLease.id, amount: String(activeLease.monthly_rent) }))

    // Histórico de rendas (para calcular renda correta por mês)
    const { data: rentHistoryRaw } = leaseIds.length > 0
      ? await supabase.from('lease_rent_history').select('*').in('lease_id', leaseIds).order('effective_date', { ascending: true })
      : { data: [] }
    const rentHistoryAll = rentHistoryRaw ?? []

    // Pagamentos normais
    const { data: pays } = leaseIds.length > 0
      ? await supabase.from('rent_payments').select('*').in('lease_id', leaseIds).order('reference_month', { ascending: false })
      : { data: [] }

    const enriched: PaymentRow[] = (pays ?? []).map(p => ({
      ...p, lease: (leasesData ?? []).find(l => l.id === p.lease_id), isMissing: false, isManualDebt: false, isElecCharge: false,
      semDataDePagamento: ehRendaSemData(p),
    }))

    // Adiantamentos que já foram formalmente aplicados a rendas.
    // Contam como pagamento do mês, mas o valor continua na linha do adiantamento
    // (por isso NÃO são somados a p.amount — os totais mantêm-se inalterados).
    const advanceByRentMonth = buildAppliedAdvanceMap(pays)

    // Rendas em falta
    const missingRows: PaymentRow[] = []
    for (const lease of (leasesData ?? []).filter(l => l.status === 'ativo')) {
      const meses = getMonthlyRentStatus({
        lease, payments: enriched, rentHistory: rentHistoryAll, appliedAdvances: advanceByRentMonth,
      })
      for (const m of meses) {
        const { monthStr, rentForMonth, monthPayments, totalPaidThisMonth, advanceThisMonth, hasPayment } = m
        const totalCovered = parseFloat((totalPaidThisMonth + advanceThisMonth).toFixed(2))

        // A renda foi paga só com crédito, sem nenhum pagamento em dinheiro:
        // é preciso uma linha para o mês não ficar em branco.
        if (advanceThisMonth > 0 && monthPayments.length === 0) {
          missingRows.push({
            reference_month: monthStr + '-01', amount: 0,
            displayAmount: advanceThisMonth, advanceApplied: advanceThisMonth, isAdvanceOnly: true,
            payment_date: null, payment_method: null, tipo: 'renda', lease,
            isMissing: false, isManualDebt: false, isElecCharge: false,
          })
        } else if (advanceThisMonth > 0) {
          // Junta o adiantamento à última renda paga do mês, para aparecer numa só linha.
          const paidRows = monthPayments.filter(p => !!p.payment_date)
          const target = paidRows.sort((a, b) => (a.payment_date ?? '').localeCompare(b.payment_date ?? '')).at(-1)
          if (target) {
            target.advanceApplied = advanceThisMonth
            target.displayAmount = parseFloat(((target.amount ?? 0) + advanceThisMonth).toFixed(2))
          }
        }

        if (!hasPayment) {
          missingRows.push({
            reference_month: monthStr + '-01', amount: rentForMonth,
            payment_date: null, payment_method: null, tipo: 'renda', lease, isMissing: true, isManualDebt: false, isElecCharge: false
          })
        } else if (totalCovered < rentForMonth - 0.01) {
          const shortfall = parseFloat((rentForMonth - totalCovered).toFixed(2))
          const pagamentosDatados = monthPayments
            .filter(p => !!p.payment_date)
            .sort((a, b) => (a.payment_date ?? '').localeCompare(b.payment_date ?? ''))
          // Continuam no array enriched (para os totais e as impressões não
          // mudarem) — só deixam de ser desenhados como cartão à parte.
          for (const p of pagamentosDatados) { p.absorbedIntoShortfall = true }
          missingRows.push({
            reference_month: monthStr + '-01', amount: shortfall,
            payment_date: null, payment_method: null, tipo: 'renda', lease, isMissing: true, isManualDebt: false, isElecCharge: false,
            notes: `Pagamento parcial — faltam ${formatCurrency(shortfall)}`,
            partialPayments: pagamentosDatados.map(p => ({ amount: p.amount ?? 0, date: p.payment_date ?? null, method: p.payment_method ?? null })),
          })
        }
      }
    }

    // Caução em falta (só contratos com início a partir de 2026-09-01 — ver lib/depositShortfall.ts)
    const depositRows: PaymentRow[] = []
    for (const lease of (leasesData ?? []).filter(l => l.status === 'ativo')) {
      const falta = getDepositShortfall(lease, enriched)
      if (falta >= 0.01) {
        depositRows.push({
          lease_id: lease.id,
          reference_month: lease.start_date,
          amount: falta,
          payment_date: null,
          payment_method: null,
          tipo: 'caucao',
          lease,
          isMissing: false,
          isManualDebt: false,
          isElecCharge: false,
          isDeposit: true,
        })
      }
    }

    // Dívidas manuais
    const { data: debtsData } = await supabase.from('debts').select('*, payments:debt_payments(*)').eq('tenant_id', tenant.id).order('reference_date', { ascending: false })
    const manualDebtRows: PaymentRow[] = (debtsData ?? []).map(d => {
      const remaining = getDebtRemaining(d)
      const pagamentos = (d.payments ?? []) as { amount: number; payment_date: string; payment_method: string | null }[]
      return {
        id: d.id,
        reference_month: d.reference_date,
        amount: d.original_amount,
        remainingAmount: remaining,
        payment_date: remaining === 0 ? 'liquidada' : null,
        payment_method: null,
        tipo: 'divida',
        notes: d.description,
        isMissing: false,
        isManualDebt: true,
        isElecCharge: false,
        // debt_payments já guarda data e valor de cada parcial — nunca falta aqui.
        partialPayments: remaining > 0 && pagamentos.length > 0
          ? [...pagamentos].sort((a, b) => (a.payment_date ?? '').localeCompare(b.payment_date ?? ''))
            .map(p => ({ amount: p.amount, date: p.payment_date, method: p.payment_method }))
          : undefined,
      }
    })

    // Cobranças de eletricidade (pagas e por pagar)
    const elecChargeRows: PaymentRow[] = []
    if (leaseIds.length > 0) {
      const { data: elecData } = await supabase
        .from('electricity_charges')
        .select('id, lease_id, amount, amount_paid, charge_date, reference_month, paid, payment_date, payment_method')
        .in('lease_id', leaseIds)

      // A cobrança só guarda o acumulado (amount_paid) — não existe uma
      // tabela de eventos por parcial. O único rasto datado que sobrevive
      // por transação é o movimento de caixa criado nos pagamentos em
      // dinheiro (lib/rentPaymentPlan.ts); pagamentos por banco, ou em
      // dinheiro anteriores a existir fundo de maneio, não deixam esse
      // rasto — por isso o fallback "pago até agora" sem data, nunca uma
      // data inventada.
      const partialChargeIds = (elecData ?? []).filter(ec => !ec.paid && (ec.amount_paid ?? 0) > 0).map(ec => ec.id)
      const cfmByCharge = new Map<string, { amount: number; date: string }[]>()
      if (partialChargeIds.length > 0) {
        const { data: cfm } = await supabase
          .from('cash_fund_movements')
          .select('source_id, amount, movement_date')
          .eq('source', 'eletricidade')
          .in('source_id', partialChargeIds)
          .order('movement_date', { ascending: true })
        for (const m of cfm ?? []) {
          const lista = cfmByCharge.get(m.source_id) ?? []
          lista.push({ amount: m.amount, date: m.movement_date })
          cfmByCharge.set(m.source_id, lista)
        }
      }

      for (const ec of elecData ?? []) {
        const lease = (leasesData ?? []).find(l => l.id === ec.lease_id)
        const refDate = ec.charge_date ?? ec.reference_month ?? new Date().toISOString().slice(0, 10)
        const amountPaid = ec.amount_paid ?? 0
        const remaining = Math.max(0, ec.amount - amountPaid)
        const isPartial = !ec.paid && amountPaid > 0

        let partialPayments: PaymentRow['partialPayments']
        if (isPartial) {
          const eventos = cfmByCharge.get(ec.id) ?? []
          const somaDatada = parseFloat(eventos.reduce((s, e) => s + e.amount, 0).toFixed(2))
          partialPayments = eventos.map(e => ({ amount: e.amount, date: e.date, method: 'dinheiro' }))
          const semRasto = parseFloat((amountPaid - somaDatada).toFixed(2))
          if (semRasto > 0.01) partialPayments.push({ amount: semRasto, date: null, method: null })
        }

        elecChargeRows.push({
          id: ec.id,
          lease_id: ec.lease_id,
          reference_month: refDate,
          amount: ec.amount,
          remainingAmount: ec.paid ? 0 : remaining,
          payment_date: ec.paid ? ec.payment_date : null,
          payment_method: ec.paid ? ec.payment_method : null,
          tipo: 'eletricidade',
          notes: ec.paid
            ? 'Cobrança de eletricidade paga'
            : isPartial
              ? `Cobrança de eletricidade — pago parcialmente (${formatCurrency(amountPaid)} de ${formatCurrency(ec.amount)})`
              : 'Cobrança de eletricidade por pagar',
          lease,
          isMissing: false,
          isManualDebt: false,
          isElecCharge: true,
          isPartialElec: isPartial,
          partialPayments,
        })
      }
    }

    // Cobranças de água (pagas e por pagar) — mesmo tratamento da eletricidade.
    const waterChargeRows: PaymentRow[] = []
    if (leaseIds.length > 0) {
      const { data: waterData } = await supabase
        .from('water_charges')
        .select('id, lease_id, amount, amount_paid, charge_date, reference_month, paid, payment_date, payment_method')
        .in('lease_id', leaseIds)

      const partialWaterChargeIds = (waterData ?? []).filter(wc => !wc.paid && (wc.amount_paid ?? 0) > 0).map(wc => wc.id)
      const cfmByWaterCharge = new Map<string, { amount: number; date: string }[]>()
      if (partialWaterChargeIds.length > 0) {
        const { data: cfm } = await supabase
          .from('cash_fund_movements')
          .select('source_id, amount, movement_date')
          .eq('source', 'agua')
          .in('source_id', partialWaterChargeIds)
          .order('movement_date', { ascending: true })
        for (const m of cfm ?? []) {
          const lista = cfmByWaterCharge.get(m.source_id) ?? []
          lista.push({ amount: m.amount, date: m.movement_date })
          cfmByWaterCharge.set(m.source_id, lista)
        }
      }

      for (const wc of waterData ?? []) {
        const lease = (leasesData ?? []).find(l => l.id === wc.lease_id)
        const refDate = wc.charge_date ?? wc.reference_month ?? new Date().toISOString().slice(0, 10)
        const amountPaid = wc.amount_paid ?? 0
        const remaining = Math.max(0, wc.amount - amountPaid)
        const isPartial = !wc.paid && amountPaid > 0

        let partialPayments: PaymentRow['partialPayments']
        if (isPartial) {
          const eventos = cfmByWaterCharge.get(wc.id) ?? []
          const somaDatada = parseFloat(eventos.reduce((s, e) => s + e.amount, 0).toFixed(2))
          partialPayments = eventos.map(e => ({ amount: e.amount, date: e.date, method: 'dinheiro' }))
          const semRasto = parseFloat((amountPaid - somaDatada).toFixed(2))
          if (semRasto > 0.01) partialPayments.push({ amount: semRasto, date: null, method: null })
        }

        waterChargeRows.push({
          id: wc.id,
          lease_id: wc.lease_id,
          reference_month: refDate,
          amount: wc.amount,
          remainingAmount: wc.paid ? 0 : remaining,
          payment_date: wc.paid ? wc.payment_date : null,
          payment_method: wc.paid ? wc.payment_method : null,
          tipo: 'agua',
          notes: wc.paid
            ? 'Cobrança de água paga'
            : isPartial
              ? `Cobrança de água — pago parcialmente (${formatCurrency(amountPaid)} de ${formatCurrency(wc.amount)})`
              : 'Cobrança de água por pagar',
          lease,
          isMissing: false,
          isManualDebt: false,
          isElecCharge: false,
          isWaterCharge: true,
          isPartialWater: isPartial,
          partialPayments,
        })
      }
    }

    const allRows = [...enriched, ...missingRows, ...depositRows, ...manualDebtRows, ...elecChargeRows, ...waterChargeRows]
      .sort((a, b) => {
        // 1. Mês descendente
        const monthDiff = b.reference_month.localeCompare(a.reference_month)
        if (monthDiff !== 0) return monthDiff
        // 2. Dentro do mesmo mês: em dívida/por pagar primeiro, pago depois
        const aIsPaid = !a.isMissing && !!a.payment_date
        const bIsPaid = !b.isMissing && !!b.payment_date
        if (aIsPaid !== bIsPaid) return aIsPaid ? 1 : -1
        return 0
      })

    setPayments(allRows)
    setLoadingPayments(false)
  }

  const tenantContractDrop = useFileDrop({
    accept: ['.pdf'],
    onFiles: dropped => { if (dropped[0]) handleOCR(dropped[0]) },
    disabled: processingOCR,
  })

  async function handleOCR(file: File) {
    setContractFile(file); setOcrDone(false); setOcrError(''); setProcessingOCR(true)
    try {
      const formData = new FormData()
      formData.append('file', file)
      const res = await fetch('/api/process-contract', { method: 'POST', body: formData })
      const result = await res.json()
      if (result.error) { setOcrError('Erro no OCR: ' + result.error); setProcessingOCR(false); return }
      const d = result.data
      setForm(f => ({ ...f, name: d.tenant_name ?? f.name, nif: d.tenant_nif ?? f.nif, phone: d.tenant_phone ?? f.phone, email: d.tenant_email ?? f.email }))
      setContractForm(f => ({ ...f, monthly_rent: d.monthly_rent ? String(d.monthly_rent) : f.monthly_rent, deposit: d.deposit ? String(d.deposit) : f.deposit, start_date: d.start_date ?? f.start_date, end_date: d.end_date ?? f.end_date, notes: d.notes ?? f.notes }))
      setOcrDone(true); setStep(2)
    } catch (e: any) { setOcrError('Erro: ' + e.message) }
    setProcessingOCR(false)
  }

  /**
   * Devolve o id do inquilino criado/editado diretamente (em vez de só
   * confiar no estado `newTenantId`) — quem chama a seguir pode passá-lo já
   * ao handleSaveContract sem esperar por um novo render. Ver nota no botão
   * "Guardar tudo" do fluxo OCR.
   */
  async function handleSaveStep1(): Promise<string | null> {
    if (!form.name.trim()) { setError('O nome é obrigatório'); return null }
    setSaving(true); setError('')
    const payload = { name: form.name.trim(), phone: form.phone || null, email: form.email || null, nif: form.nif || null, notes: form.notes || null }
    if (isNew) {
      const { data, error: err } = await supabase.from('tenants').insert(payload).select().single()
      setSaving(false)
      if (err) { setError(err.message); return null }
      await logAccess({ action: 'criar', page: '/inquilinos', details: `Criou inquilino "${form.name.trim()}"` })
      setNewTenantId(data.id); setStep(2)
      return data.id
    } else {
      const { error: err } = await supabase.from('tenants').update(payload).eq('id', tenant!.id)
      setSaving(false)
      if (err) { setError(err.message); return null }
      await logAccess({ action: 'editar', page: '/inquilinos', details: `Editou inquilino "${form.name.trim()}"` })
      onSaved()
      return tenant!.id
    }
  }

  async function handleSaveContract(tenantIdOverride?: string) {
    if (contractForm.skip) { onSaved(); return }
    if (!contractForm.space_id || !contractForm.monthly_rent || !contractForm.start_date) { setContractError('Espaço, renda e data de início são obrigatórios'); return }
    const tenantId = tenantIdOverride ?? newTenantId
    if (!tenantId) { setContractError('Não foi possível identificar o inquilino — tenta guardar de novo.'); return }
    setSavingContract(true); setContractError('')
    let contractPath = null
    if (contractFile) {
      const cleanName = contractFile.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filename = `contracts/${tenantId}/${Date.now()}_${cleanName}`
      const bytes = await contractFile.arrayBuffer()
      await supabase.storage.from('documents').upload(filename, bytes, { contentType: 'application/pdf' })
      contractPath = filename
    }
    const { error: err } = await supabase.from('leases').insert({
      space_id: contractForm.space_id, tenant_id: tenantId,
      monthly_rent: parseFloat(contractForm.monthly_rent),
      deposit: contractForm.deposit ? parseFloat(contractForm.deposit) : null,
      start_date: contractForm.start_date, end_date: contractForm.end_date || null,
      notes: contractForm.notes || null, status: contractForm.status, contract_file_path: contractPath,
    })
    // Só um contrato ativo ocupa o espaço (um contrato já terminado não o deve marcar como arrendado).
    if (!err && contractForm.status === 'ativo') await supabase.from('spaces').update({ status: 'arrendado', tenant_id: tenantId }).eq('id', contractForm.space_id)
    setSavingContract(false)
    if (err) { setContractError(err.message); return }
    const space = spaces.find(s => s.id === contractForm.space_id)
    await logAccess({ action: 'criar', page: '/inquilinos', details: `Criou contrato para "${form.name}" no espaço ${space?.ref ?? ''} (${formatCurrency(parseFloat(contractForm.monthly_rent))}/mês)` })
    onSaved()
  }

  async function handleToggleSpace(spaceId: string) {
    if (!tenant) return
    const isAssigned = assignedSpaces.includes(spaceId)
    const space = allSpaces.find(s => s.id === spaceId)

    // Os contratos mandam na ocupação. Confirma na base de dados (não só no
    // que está no ecrã) se o espaço tem contrato ativo antes de mexer à mão.
    const { data: ativos, error: erroContratos } = await supabase
      .from('leases').select('tenant_id, tenant:tenants(name)')
      .eq('space_id', spaceId).eq('status', 'ativo')
    if (erroContratos) { alert(`Não foi possível confirmar os contratos do espaço: ${erroContratos.message}`); return }
    const contrato = (ativos ?? [])[0] as any
    if (contrato && isAssigned) {
      alert(`O espaço ${space?.ref ?? ''} tem um contrato ativo — termina o contrato em vez de desassociar.\n\n(Inquilinos → botão "Contrato" → Estado: Terminado)`)
      return
    }
    if (contrato && contrato.tenant_id !== tenant.id) {
      alert(`O espaço ${space?.ref ?? ''} tem um contrato ativo de ${contrato.tenant?.name ?? 'outro inquilino'} — não pode ser associado a ${tenant.name}.`)
      return
    }

    setSavingSpaces(true)
    if (isAssigned) {
      await supabase.from('spaces').update({ tenant_id: null, status: 'disponivel' }).eq('id', spaceId)
      setAssignedSpaces(prev => prev.filter(id => id !== spaceId))
      await logAccess({ action: 'editar', page: '/inquilinos', details: `Desassociou espaço ${space?.ref ?? ''} de "${tenant.name}"` })
    } else {
      await supabase.from('spaces').update({ tenant_id: tenant.id, status: 'arrendado' }).eq('id', spaceId)
      setAssignedSpaces(prev => [...prev, spaceId])
      await logAccess({ action: 'editar', page: '/inquilinos', details: `Associou espaço ${space?.ref ?? ''} a "${tenant.name}"` })
    }
    setSavingSpaces(false)
    await fetchSpaces()
  }

  function handleEditPayment(p: PaymentRow) {
    setEditingPaymentId(p.id ?? null)
    // Uma renda sem data abre com a data EM BRANCO e como "já foi pago": a
    // app não inventa o dia de hoje — quem corrige é que sabe quando entrou.
    const rendaPorCorrigir = !!p.semDataDePagamento
    setPaymentForm({ lease_id: p.lease_id ?? leases[0]?.id ?? '', reference_month: p.reference_month?.slice(0, 7) ?? '', amount: String(p.amount), payment_date: rendaPorCorrigir ? '' : (p.payment_date ?? new Date().toISOString().slice(0, 10)), payment_method: p.payment_method ?? 'dinheiro', tipo: p.tipo ?? 'renda', notes: p.notes ?? '', is_debt: rendaPorCorrigir ? false : !p.payment_date })
    setShowPaymentForm(true); setPaymentError('')
  }

  function handleNewPayment() {
    setEditingPaymentId(null)
    const activeLease = leases.find(l => l.status === 'ativo')
    setPaymentForm({ lease_id: activeLease?.id ?? '', reference_month: getCurrentMonth().slice(0, 7), amount: String(activeLease?.monthly_rent ?? ''), payment_date: new Date().toISOString().slice(0, 10), payment_method: 'dinheiro', tipo: 'renda', notes: '', is_debt: false })
    setShowPaymentForm(true); setPaymentError('')
  }

  async function handleSavePayment() {
    if (!paymentForm.lease_id) { setPaymentError('Seleciona um contrato'); return }
    if (!paymentForm.amount) { setPaymentError('O valor é obrigatório'); return }
    if (!paymentForm.is_debt && !paymentForm.payment_date) { setPaymentError('A data é obrigatória'); return }
    // Uma renda nunca fica sem data de pagamento, nem a criar nem a editar.
    const erroRenda = validarRendaComData({
      tipo: paymentForm.tipo,
      payment_date: paymentForm.is_debt ? null : paymentForm.payment_date,
    })
    if (erroRenda) { setPaymentError(erroRenda); return }
    setSavingPayment(true); setPaymentError('')
    const payload = { lease_id: paymentForm.lease_id, reference_month: paymentForm.reference_month + '-01', payment_date: paymentForm.is_debt ? null : paymentForm.payment_date, amount: parseFloat(paymentForm.amount), payment_method: paymentForm.is_debt ? null : paymentForm.payment_method, tipo: paymentForm.tipo, notes: paymentForm.notes || null }
    let err
    if (editingPaymentId) {
      ;({ error: err } = await supabase.from('rent_payments').update(payload).eq('id', editingPaymentId))
    } else {
      ;({ error: err } = await supabase.from('rent_payments').insert(payload))
    }
    setSavingPayment(false)
    if (err) { setPaymentError(err.message); return }
    const tipoLabel = tipoConfig[paymentForm.tipo as keyof typeof tipoConfig]?.label ?? paymentForm.tipo
    await logAccess({
      action: editingPaymentId ? 'editar' : 'criar',
      page: '/inquilinos',
      details: `${editingPaymentId ? 'Editou' : 'Registou'} ${tipoLabel} (${formatCurrency(parseFloat(paymentForm.amount))}) de "${tenant?.name}" — ${paymentForm.reference_month}`,
    })
    setShowPaymentForm(false); setEditingPaymentId(null)
    await fetchPayments()
  }

  /**
   * Apagar desfaz tudo o que o registo criou: devolve o crédito consumido,
   * apaga o adiantamento do mesmo recebimento e os movimentos do fundo de
   * maneio (ver lib/paymentReversal.ts). O diálogo diz o que vai acontecer
   * antes de o fazer.
   */
  async function handleDeletePayment(id: string) {
    const payment = payments.find(p => p.id === id)
    if (!payment) return

    const plano = await planearReversaoPagamento(supabase, {
      id, lease_id: payment.lease_id ?? payment.lease?.id,
      tipo: payment.tipo, amount: Number(payment.amount ?? 0),
      payment_date: payment.payment_date, reference_month: payment.reference_month,
      used: payment.used, receipt_group_id: payment.receipt_group_id,
    })
    if (!confirm(textoConfirmacao(plano))) return

    const { erro, resumo } = await reverterPagamento(supabase, plano)
    if (erro) { alert(`Não foi possível apagar: ${erro}`); return }

    await logAccess({
      action: 'apagar', page: '/inquilinos',
      details: `Apagou pagamento de "${tenant?.name}" — ${resumo}`,
    })
    await fetchPayments()
  }

  /** Crédito ainda disponível num determinado contrato. */
  function availableAdvanceForLease(leaseId: string | undefined): number {
    if (!leaseId) return 0
    return parseFloat(payments
      .filter(p => p.tipo === 'adiantamento' && !p.used && p.lease_id === leaseId)
      .reduce((s, p) => s + (p.amount ?? 0), 0)
      .toFixed(2))
  }

  // Aplica o crédito do inquilino a uma renda que ficou por cobrir.
  // O dinheiro não volta a entrar — apenas se regista que aqueles euros
  // saíram do crédito e foram para esta renda.
  async function handleApplyAdvanceToRent(row: PaymentRow) {
    const leaseId = row.lease_id ?? row.lease?.id
    if (!leaseId) { alert('Esta renda não tem contrato associado.'); return }

    const monthLabel = row.reference_month.slice(0, 7)
    const disponivel = availableAdvanceForLease(leaseId)
    const aplicar = parseFloat(Math.min(disponivel, row.amount).toFixed(2))
    if (aplicar <= 0) return

    const sobra = parseFloat((row.amount - aplicar).toFixed(2))
    const aviso = sobra > 0.01
      ? `\n\nDepois disto continuam em falta ${formatCurrency(sobra)} nesta renda.`
      : '\n\nA renda deste mês fica completa.'

    if (!confirm(
      `Usar ${formatCurrency(aplicar)} do adiantamento do inquilino para pagar a renda de ${monthLabel}?` +
      `\n\nCrédito disponível: ${formatCurrency(disponivel)}` + aviso
    )) return

    setApplyingAdvanceKey(`${leaseId}__${monthLabel}`)
    const { applied, error } = await consumeAdvances(supabase, {
      leaseId,
      amountNeeded: aplicar,
      target: { type: 'renda', leaseId, month: monthLabel },
    })
    setApplyingAdvanceKey(null)

    if (error) { alert(`Não foi possível aplicar o adiantamento: ${error}`); return }
    if (applied <= 0) { alert('Não havia crédito disponível para aplicar.'); return }

    await logAccess({
      action: 'editar',
      page: '/inquilinos',
      details: `Aplicou adiantamento (${formatCurrency(applied)}) à renda de ${monthLabel} de "${tenant?.name}"`,
    })
    await fetchPayments()
  }

  // Aplica o crédito do inquilino a uma cobrança de eletricidade em falta
  // (por pagar ou com pagamento parcial). Mesma mecânica da renda — o
  // dinheiro não volta a entrar, só se regista que o crédito saiu e foi
  // para esta cobrança — por isso não cria movimento no Fundo de Maneio.
  async function handleApplyAdvanceToElec(row: PaymentRow) {
    const leaseId = row.lease_id ?? row.lease?.id
    if (!leaseId || !row.id) { alert('Esta cobrança não tem contrato associado.'); return }

    const owed = row.remainingAmount ?? row.amount
    const disponivel = availableAdvanceForLease(leaseId)
    const aplicar = parseFloat(Math.min(disponivel, owed).toFixed(2))
    if (aplicar <= 0) return

    const sobra = parseFloat((owed - aplicar).toFixed(2))
    const aviso = sobra > 0.01
      ? `\n\nDepois disto continuam em falta ${formatCurrency(sobra)} nesta cobrança de eletricidade.`
      : '\n\nEsta cobrança de eletricidade fica completa.'

    if (!confirm(
      `Usar ${formatCurrency(aplicar)} do adiantamento do inquilino para pagar a eletricidade?` +
      `\n\nCrédito disponível: ${formatCurrency(disponivel)}` + aviso
    )) return

    setApplyingAdvanceKey(`${leaseId}__elec-${row.id}`)
    const { applied, error } = await consumeAdvances(supabase, {
      leaseId,
      amountNeeded: aplicar,
      target: { type: 'eletricidade', chargeId: row.id },
    })
    setApplyingAdvanceKey(null)

    if (error) { alert(`Não foi possível aplicar o adiantamento: ${error}`); return }
    if (applied <= 0) { alert('Não havia crédito disponível para aplicar.'); return }

    const jaPago = parseFloat((row.amount - owed).toFixed(2))
    const novoAmountPaid = parseFloat((jaPago + applied).toFixed(2))
    const ficaCompleta = novoAmountPaid >= row.amount - 0.01

    const { error: chargeError } = await supabase.from('electricity_charges').update({
      amount_paid: novoAmountPaid,
      paid: ficaCompleta,
      ...(ficaCompleta ? { payment_date: new Date().toISOString().slice(0, 10) } : {}),
      notes: ficaCompleta
        ? 'Pago com adiantamento'
        : `Pago parcialmente com adiantamento (${formatCurrency(novoAmountPaid)} de ${formatCurrency(row.amount)})`,
    }).eq('id', row.id)

    if (chargeError) {
      alert(`O crédito foi aplicado, mas houve um erro ao atualizar a cobrança de eletricidade: ${chargeError.message}`)
      return
    }

    await logAccess({
      action: 'editar',
      page: '/inquilinos',
      details: `Aplicou adiantamento (${formatCurrency(applied)}) à eletricidade de "${tenant?.name}"`,
    })
    await fetchPayments()
  }

  // Espelha handleApplyAdvanceToElec — mesma mecânica, tabela water_charges.
  async function handleApplyAdvanceToWater(row: PaymentRow) {
    const leaseId = row.lease_id ?? row.lease?.id
    if (!leaseId || !row.id) { alert('Esta cobrança não tem contrato associado.'); return }

    const owed = row.remainingAmount ?? row.amount
    const disponivel = availableAdvanceForLease(leaseId)
    const aplicar = parseFloat(Math.min(disponivel, owed).toFixed(2))
    if (aplicar <= 0) return

    const sobra = parseFloat((owed - aplicar).toFixed(2))
    const aviso = sobra > 0.01
      ? `\n\nDepois disto continuam em falta ${formatCurrency(sobra)} nesta cobrança de água.`
      : '\n\nEsta cobrança de água fica completa.'

    if (!confirm(
      `Usar ${formatCurrency(aplicar)} do adiantamento do inquilino para pagar a água?` +
      `\n\nCrédito disponível: ${formatCurrency(disponivel)}` + aviso
    )) return

    setApplyingAdvanceKey(`${leaseId}__water-${row.id}`)
    const { applied, error } = await consumeAdvances(supabase, {
      leaseId,
      amountNeeded: aplicar,
      target: { type: 'agua', chargeId: row.id },
    })
    setApplyingAdvanceKey(null)

    if (error) { alert(`Não foi possível aplicar o adiantamento: ${error}`); return }
    if (applied <= 0) { alert('Não havia crédito disponível para aplicar.'); return }

    const jaPago = parseFloat((row.amount - owed).toFixed(2))
    const novoAmountPaid = parseFloat((jaPago + applied).toFixed(2))
    const ficaCompleta = novoAmountPaid >= row.amount - 0.01

    const { error: chargeError } = await supabase.from('water_charges').update({
      amount_paid: novoAmountPaid,
      paid: ficaCompleta,
      ...(ficaCompleta ? { payment_date: new Date().toISOString().slice(0, 10) } : {}),
      notes: ficaCompleta
        ? 'Pago com adiantamento'
        : `Pago parcialmente com adiantamento (${formatCurrency(novoAmountPaid)} de ${formatCurrency(row.amount)})`,
    }).eq('id', row.id)

    if (chargeError) {
      alert(`O crédito foi aplicado, mas houve um erro ao atualizar a cobrança de água: ${chargeError.message}`)
      return
    }

    await logAccess({
      action: 'editar',
      page: '/inquilinos',
      details: `Aplicou adiantamento (${formatCurrency(applied)}) à água de "${tenant?.name}"`,
    })
    await fetchPayments()
  }

  // Devolve um adiantamento já aplicado ao crédito disponível do inquilino.
  // O total em dívida não muda: o valor sai da renda e volta ao crédito.
  async function handleReleaseAdvance(p: PaymentRow) {
    if (!p.id) return

    const destino = p.applied_to_type === 'renda' && p.applied_to_month
      ? `à renda de ${String(p.applied_to_month).slice(0, 7)}`
      : p.applied_to_type === 'eletricidade'
        ? 'a uma fatura de eletricidade'
        : p.applied_to_type === 'agua'
          ? 'a uma fatura de água'
          : 'ao que estava aplicado'

    if (!confirm(
      `Desfazer a aplicação de ${formatCurrency(p.amount)} ${destino}?` +
      `\n\nO valor volta a ficar como crédito disponível do inquilino e o que estava coberto passa outra vez a aparecer em falta.` +
      `\n\nO total em dívida não se altera.`
    )) return

    setReleasingAdvanceId(p.id)
    const { error } = await releaseAdvance(supabase, p.id)
    setReleasingAdvanceId(null)

    if (error) { alert(`Não foi possível desfazer: ${error}`); return }

    await logAccess({
      action: 'editar',
      page: '/inquilinos',
      details: `Desfez a aplicação de adiantamento (${formatCurrency(p.amount)}) de "${tenant?.name}" — voltou a crédito disponível`,
    })
    await fetchPayments()
  }

  // O cartão "Em dívida" é a soma das linhas da conta corrente — rendas em
  // falta, caução em falta, dívidas manuais, luz e água por pagar, menos o
  // crédito por usar. Uma conta só (lib/tenantDebt.ts): uma renda gravada sem
  // data de pagamento não soma por cima do mês em falta que ela própria gera.
  const totalDebt = totalEmDivida(payments)

  // As linhas que se desenham, conforme o interruptor. Os cartões e as
  // impressões continuam a usar `payments` inteiro.
  const linhasDaLista = payments.filter(p => !p.absorbedIntoShortfall)
  const linhasPorPagar = linhasDaLista.filter(ficaEmPorPagar)
  const linhasVisiveis = filtroConta === 'por_pagar' ? linhasPorPagar : linhasDaLista

  // A renda mensal que o inquilino paga (contratos ativos) — só leitura.
  const renda = rendaMensalDoInquilino(leases, formatCurrency)

  // Calcula a distribuição deste recebimento em concreto, à medida que o
  // valor é escrito — o mesmo motor único usado no banco e em /pagamentos.
  // No destino "Manual" busca-se a lista de rubricas em aberto em vez do
  // plano — quem constrói o plano nesse caso é o próprio utilizador.
  useEffect(() => {
    let cancelado = false

    async function calcular() {
      const total = parseFloat(recebimentoForm.amount)
      const activeLease = leases.find((l: any) => l.status === 'ativo') ?? leases[0]
      if (!showRecebimentoForm || !total || total <= 0 || !activeLease) {
        setRecebimentoPlan(null); setManualItems([]); setManualValues({})
        return
      }

      if (recebimentoForm.destino === 'manual') {
        setRecebimentoPlanLoading(true)
        try {
          const items = await buildManualPlanItems(supabase, { leaseId: activeLease.id, tenantId: tenant?.id, amount: total })
          if (cancelado) return
          setManualItems(items)
          setManualValues(Object.fromEntries(items.map(it => [it.key, it.proposed])))
        } finally {
          if (!cancelado) setRecebimentoPlanLoading(false)
        }
        return
      }

      setRecebimentoPlanLoading(true)
      try {
        const resultado = await buildRentPaymentPlan(supabase, {
          leaseId: activeLease.id,
          tenantId: tenant?.id,
          amount: total,
          destino: recebimentoForm.destino,
          soRendaMonth: getCurrentMonth(),
        })
        if (!cancelado) setRecebimentoPlan(resultado)
      } finally {
        if (!cancelado) setRecebimentoPlanLoading(false)
      }
    }
    calcular()
    return () => { cancelado = true }
  }, [showRecebimentoForm, recebimentoForm.amount, recebimentoForm.destino, leases, tenant?.id])

  async function handleSaveRecebimento() {
    const total = parseFloat(recebimentoForm.amount)
    if (!total || total <= 0) return

    const activeLease = leases.find((l: any) => l.status === 'ativo') ?? leases[0]
    const spaceRef = activeLease?.space?.ref ?? ''
    const tenantName = tenant?.name ?? ''

    let planParaGravar = recebimentoPlan
    if (recebimentoForm.destino === 'manual') {
      const erro = validateManualPlan(manualItems, manualValues, total)
      if (erro) { alert(erro); return }
      planParaGravar = buildPlanFromManualItems(manualItems, manualValues, total)
    }
    if (!planParaGravar) return

    setSavingRecebimento(true)

    const result = await applyRentPaymentPlan(supabase, planParaGravar, {
      leaseId: activeLease.id,
      tenantId: tenant?.id,
      paymentDate: recebimentoForm.date,
      paymentMethod: recebimentoForm.method,
      notes: recebimentoForm.note.trim() || undefined,
      spaceRef,
      tenantName,
    })

    if (result.error) {
      alert(`Erro ao registar o recebimento: ${result.error}`)
      setSavingRecebimento(false)
      return
    }

    await logAccess({
      action: 'criar', page: '/inquilinos',
      details: `Registou recebimento (${formatCurrency(total)}) de ${tenantName} (${spaceRef}) — ${planParaGravar.summary}`,
    })

    await fetchPayments()
    setShowRecebimentoForm(false)
    setRecebimentoForm({ date: new Date().toISOString().slice(0, 10), amount: '', method: 'dinheiro', destino: 'auto', note: '' })
    setManualItems([]); setManualValues({})
    setSavingRecebimento(false)
  }

  function printContaCorrente() {
    const today = new Date().toLocaleDateString('pt-PT')
    const tenantName = tenant?.name ?? ''
    const tenantNif = tenant?.nif ? `NIF: ${tenant.nif}` : ''
    const tenantPhone = tenant?.phone ?? ''
    const tenantEmail = tenant?.email ?? ''
    const activeLease = leases.find((l: any) => l.status === 'ativo')
    const spaceRef = activeLease?.space?.ref ?? leases[0]?.space?.ref ?? '—'
    const monthlyRent = activeLease?.monthly_rent ?? leases[0]?.monthly_rent ?? 0

    const tipoLabel: Record<string, string> = {
      renda: 'Renda', caucao: 'Caução', extra: 'Extra', luz: 'Luz',
      adiantamento: 'Adiantamento', divida: 'Dívida', eletricidade: 'Eletricidade', agua: 'Água',
    }

    // Uma renda sem data de pagamento é um registo interno por corrigir: não
    // sai na impressão. O mês dela sai, como "Em falta", e o total bate.
    const rows = payments.filter((p: PaymentRow) => !p.semDataDePagamento).map((p: PaymentRow) => {
      const isLiquidada = p.isManualDebt && p.payment_date === 'liquidada'
      const isPago = !p.isManualDebt && ((!!p.payment_date && p.payment_date !== 'liquidada') || !!p.isAdvanceOnly)
      const estado = isLiquidada ? 'Liquidada' : isPago ? 'Pago' : p.isMissing ? 'Em falta' : 'Por pagar'
      const estadoColor = isPago || isLiquidada ? '#16a34a' : '#dc2626'
      const amount = p.isManualDebt ? (p.remainingAmount ?? p.amount) : p.amount
      const periodo = p.reference_month?.slice(0, 7) ?? '—'
      const tipo = tipoLabel[p.tipo] ?? p.tipo
      // Deixa rasto de que parte do valor entrou por crédito e não em dinheiro.
      const detalheCredito = p.advanceApplied
        ? ` — inclui ${formatCurrency(p.advanceApplied)} de adiantamento`
        : p.tipo === 'adiantamento' && p.used
          ? ` — ${describeAdvanceTarget(p).replace('✓ ', '')}`
          : ''
      const linhaPrincipal = `<tr>
        <td>${periodo}</td>
        <td>${tipo}${p.notes ? ` — ${p.notes}` : ''}${detalheCredito}</td>
        <td>${p.payment_date && p.payment_date !== 'liquidada' ? p.payment_date : '—'}</td>
        <td style="color:${estadoColor};font-weight:600">${estado}</td>
        <td style="text-align:right;font-weight:600">${formatCurrency(amount)}</td>
      </tr>`

      // Histórico dos parciais — só para eletricidade e dívidas manuais, cujos
      // eventos individuais não têm outra linha própria neste relatório (ao
      // contrário da renda, em que cada rent_payments já aparece à parte).
      const subLinhas = (p.isElecCharge || p.isWaterCharge || p.isManualDebt) && p.partialPayments?.length
        ? p.partialPayments.map(pp => `<tr>
            <td></td>
            <td style="color:#6b7280;font-size:9px;padding-left:14px">↳ pago ${formatCurrency(pp.amount)}${pp.method ? ` · ${pp.method}` : ''}</td>
            <td style="color:#6b7280;font-size:9px">${pp.date ?? 'sem data'}</td>
            <td></td>
            <td></td>
          </tr>`).join('')
        : ''

      return linhaPrincipal + subLinhas
    }).join('')

    const totalPago = payments.filter((p: PaymentRow) => p.payment_date && p.payment_date !== 'liquidada').reduce((s: number, p: PaymentRow) => s + p.amount, 0)

    const html = `<!DOCTYPE html>
<html lang="pt">
<head>
  <meta charset="UTF-8">
  <title>Conta Corrente — ${tenantName}</title>
  <style>
    @page { size: A4; margin: 18mm 15mm; }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #1a1a1a; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 14px; border-bottom: 2px solid #059669; padding-bottom: 10px; }
    .property { font-size: 14px; font-weight: 700; color: #059669; }
    .date { font-size: 10px; color: #666; margin-top: 2px; }
    .tenant-block { margin-bottom: 12px; }
    .tenant-name { font-size: 15px; font-weight: 700; }
    .tenant-meta { font-size: 10px; color: #555; margin-top: 3px; }
    .lease-row { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 5px; padding: 7px 12px; margin-bottom: 14px; display: flex; gap: 32px; }
    .lease-row span { font-size: 10px; color: #555; }
    .lease-row strong { display: block; font-size: 12px; color: #111; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    th { background: #f3f4f6; font-size: 10px; text-align: left; padding: 6px 7px; border-bottom: 2px solid #e5e7eb; }
    td { padding: 5px 7px; border-bottom: 1px solid #f3f4f6; font-size: 10px; vertical-align: middle; }
    tr:nth-child(even) td { background: #fafafa; }
    .totals { border-top: 2px solid #111; padding-top: 10px; display: flex; justify-content: flex-end; gap: 40px; }
    .total-item { text-align: right; }
    .total-label { font-size: 9px; color: #666; margin-bottom: 2px; }
    .total-value { font-size: 14px; font-weight: 700; }
    .divida { color: #dc2626; }
    .pago { color: #16a34a; }
    .assinatura { margin-top: 36px; display: flex; justify-content: space-between; }
    .assinatura-line { border-top: 1px solid #999; width: 200px; padding-top: 5px; font-size: 9px; color: #666; text-align: center; }
    .footer { margin-top: 18px; font-size: 9px; color: #aaa; text-align: center; border-top: 1px solid #e5e7eb; padding-top: 7px; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="property">Serpa Pinto 131A — Évora</div>
      <div class="date">Conta Corrente gerada em ${today}</div>
    </div>
    <div style="text-align:right">
      <div class="date">Espaço: <strong style="font-size:12px;color:#111">${spaceRef}</strong></div>
      ${monthlyRent ? `<div class="date">Renda mensal: <strong style="font-size:12px;color:#111">${formatCurrency(monthlyRent)}</strong></div>` : ''}
    </div>
  </div>

  <div class="tenant-block">
    <div class="tenant-name">${tenantName}</div>
    <div class="tenant-meta">${[tenantNif, tenantPhone, tenantEmail].filter(Boolean).join(' · ')}</div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width:90px">Período</th>
        <th>Descrição</th>
        <th style="width:90px">Data Pag.</th>
        <th style="width:80px">Estado</th>
        <th style="width:80px;text-align:right">Valor</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  <div class="totals">
    <div class="total-item">
      <div class="total-label">Total pago</div>
      <div class="total-value pago">${formatCurrency(totalPago)}</div>
    </div>
    <div class="total-item">
      <div class="total-label">${totalDebt > 0 ? 'Total em dívida' : totalDebt < 0 ? 'Crédito do inquilino' : 'Situação'}</div>
      <div class="total-value ${totalDebt > 0 ? 'divida' : 'pago'}">${totalDebt !== 0 ? formatCurrency(Math.abs(totalDebt)) : '✓ Sem dívida'}</div>
    </div>
  </div>

  <div class="assinatura">
    <div class="assinatura-line">Proprietário / Gestor</div>
    <div class="assinatura-line">Inquilino — ${tenantName}</div>
  </div>

  <div class="footer">Documento informativo gerado automaticamente em ${today} · Serpa Pinto 131A, Évora</div>
  <script>window.onload = () => window.print()</script>
</body>
</html>`

    const win = window.open('', '_blank')
    if (win) { win.document.write(html); win.document.close() }
  }

  function printPagamentos() {
    const today = new Date().toLocaleDateString('pt-PT')
    const tenantName = tenant?.name ?? ''
    const tenantNif = tenant?.nif ? `NIF: ${tenant.nif}` : ''
    const tenantPhone = tenant?.phone ?? ''
    const tenantEmail = tenant?.email ?? ''
    const activeLease = leases.find((l: any) => l.status === 'ativo')
    const spaceRef = activeLease?.space?.ref ?? leases[0]?.space?.ref ?? '—'

    const tipoLabel: Record<string, string> = {
      renda: 'Renda', caucao: 'Caução', extra: 'Extra', luz: 'Luz',
      adiantamento: 'Adiantamento', divida: 'Dívida', eletricidade: 'Eletricidade', agua: 'Água',
    }
    const methodLabel: Record<string, string> = {
      dinheiro: 'Dinheiro', banco: 'Transferência Bancária',
    }

    // Agrupar pagamentos reais por (payment_date + payment_method)
    const paid = payments.filter((p: PaymentRow) => p.payment_date && p.payment_date !== 'liquidada')
    type Group = { date: string; method: string; items: PaymentRow[]; total: number }
    const groupMap: Record<string, Group> = {}
    for (const p of paid) {
      const key = `${p.payment_date}__${p.payment_method ?? 'outro'}`
      if (!groupMap[key]) groupMap[key] = { date: p.payment_date!, method: p.payment_method ?? 'outro', items: [], total: 0 }
      groupMap[key].items.push(p)
      groupMap[key].total = parseFloat((groupMap[key].total + (p.amount ?? 0)).toFixed(2))
    }
    const groups = Object.values(groupMap).sort((a, b) => b.date.localeCompare(a.date))

    const groupRows = groups.map((g, idx) => {
      const itemLines = g.items.map(p => {
        const periodo = p.reference_month?.slice(0, 7) ?? '—'
        const tipo = tipoLabel[p.tipo] ?? p.tipo
        return `<div style="display:flex;justify-content:space-between;padding:2px 0;font-size:10px;color:#555">
          <span>↳ ${tipo} — ${periodo}${p.notes ? ` (${p.notes})` : ''}</span>
          <span>${formatCurrency(p.amount)}</span>
        </div>`
      }).join('')

      return `<div style="margin-bottom:12px;border:1px solid #e5e7eb;border-radius:6px;overflow:hidden">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;background:#f0fdf4;border-bottom:1px solid #bbf7d0">
          <div>
            <span style="font-size:12px;font-weight:700;color:#111">${formatDate(g.date)}</span>
            <span style="margin-left:10px;font-size:11px;color:#059669;font-weight:600">${methodLabel[g.method] ?? g.method}</span>
          </div>
          <span style="font-size:13px;font-weight:700;color:#059669">${formatCurrency(g.total)}</span>
        </div>
        <div style="padding:6px 12px 8px">${itemLines}</div>
      </div>`
    }).join('')

    const totalPago = groups.reduce((s, g) => s + g.total, 0)

    const html = `<!DOCTYPE html>
<html lang="pt">
<head>
  <meta charset="UTF-8">
  <title>Histórico de Pagamentos — ${tenantName}</title>
  <style>
    @page { size: A4; margin: 18mm 15mm; }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: Arial, sans-serif; font-size: 11px; color: #1a1a1a; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 14px; border-bottom: 2px solid #059669; padding-bottom: 10px; }
    .property { font-size: 14px; font-weight: 700; color: #059669; }
    .date { font-size: 10px; color: #666; margin-top: 2px; }
    .tenant-block { margin-bottom: 14px; }
    .tenant-name { font-size: 15px; font-weight: 700; }
    .tenant-meta { font-size: 10px; color: #555; margin-top: 3px; }
    .total-bar { display: flex; justify-content: flex-end; gap: 40px; border-top: 2px solid #111; padding-top: 10px; margin-top: 4px; }
    .total-item { text-align: right; }
    .total-label { font-size: 9px; color: #666; margin-bottom: 2px; }
    .total-value { font-size: 14px; font-weight: 700; color: #16a34a; }
    .footer { margin-top: 18px; font-size: 9px; color: #aaa; text-align: center; border-top: 1px solid #e5e7eb; padding-top: 7px; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="property">Serpa Pinto 131A — Évora</div>
      <div class="date">Histórico de Pagamentos · gerado em ${today}</div>
    </div>
    <div style="text-align:right">
      <div class="date">Espaço: <strong style="font-size:12px;color:#111">${spaceRef}</strong></div>
    </div>
  </div>

  <div class="tenant-block">
    <div class="tenant-name">${tenantName}</div>
    <div class="tenant-meta">${[tenantNif, tenantPhone, tenantEmail].filter(Boolean).join(' · ')}</div>
  </div>

  ${groups.length === 0 ? '<p style="color:#999;text-align:center;padding:20px 0">Sem pagamentos registados.</p>' : groupRows}

  <div class="total-bar">
    <div class="total-item">
      <div class="total-label">Total recebido (${groups.length} pagamento${groups.length !== 1 ? 's' : ''})</div>
      <div class="total-value">${formatCurrency(totalPago)}</div>
    </div>
  </div>

  <div class="footer">Documento informativo gerado automaticamente em ${today} · Serpa Pinto 131A, Évora</div>
  <script>window.onload = () => window.print()</script>
</body>
</html>`

    const win = window.open('', '_blank')
    if (win) { win.document.write(html); win.document.close() }
  }

  const getTitle = () => {
    if (!isNew) return tenant!.name
    if (createMode === 'escolha') return 'Novo Inquilino'
    if (createMode === 'ocr') return step === 1 ? 'Novo Inquilino — Via Contrato PDF' : `${form.name || 'Novo Inquilino'} — Confirmar dados`
    return step === 1 ? 'Novo Inquilino — Dados' : `${form.name || 'Novo Inquilino'} — Contrato`
  }

  return (
    <>
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
      <div {...tenantContractDrop.dropProps} className="bg-white rounded-xl shadow-xl w-full max-w-2xl p-6 max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="font-semibold text-lg text-gray-900">{getTitle()}</h2>
            {isNew && createMode !== 'escolha' && <p className="text-xs text-gray-400 mt-0.5">Passo {step} de 2</p>}
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600"><X className="w-5 h-5" /></button>
        </div>

        {isNew && createMode !== 'escolha' && (
          <div className="flex gap-2 mb-5">
            <div className={`flex-1 h-1.5 rounded-full ${step >= 1 ? 'bg-emerald-500' : 'bg-gray-200'}`} />
            <div className={`flex-1 h-1.5 rounded-full ${step >= 2 ? 'bg-emerald-500' : 'bg-gray-200'}`} />
          </div>
        )}

        {!isNew && (
          <div className="flex gap-1 mb-5 bg-gray-100 rounded-lg p-1">
            <button onClick={() => setTab('dados')} className={`flex-1 flex items-center justify-center gap-2 py-2 px-3 rounded-md text-sm font-medium transition-colors ${tab === 'dados' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              <User className="w-4 h-4" /> Dados
            </button>
            <button onClick={() => setTab('espacos')} className={`flex-1 flex items-center justify-center gap-2 py-2 px-3 rounded-md text-sm font-medium transition-colors ${tab === 'espacos' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              <Home className="w-4 h-4" /> Espaços
            </button>
            <button onClick={() => setTab('conta')} className={`flex-1 flex items-center justify-center gap-2 py-2 px-3 rounded-md text-sm font-medium transition-colors ${tab === 'conta' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              <FileText className="w-4 h-4" /> Conta Corrente
              {totalDebt > 0 && <span className="bg-red-500 text-white text-xs px-1.5 py-0.5 rounded-full">{formatCurrency(totalDebt)}</span>}
              {totalDebt < 0 && <span className="bg-purple-500 text-white text-xs px-1.5 py-0.5 rounded-full">+{formatCurrency(Math.abs(totalDebt))}</span>}
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto">

          {isNew && createMode === 'escolha' && (
            <div className="space-y-4 py-4">
              <p className="text-sm text-gray-500 text-center mb-6">Como queres adicionar o novo inquilino?</p>
              <button onClick={() => setCreateMode('manual')}
                className="w-full flex items-start gap-4 p-5 border-2 border-gray-200 rounded-xl hover:border-emerald-400 hover:bg-emerald-50 transition-all text-left">
                <div className="w-10 h-10 bg-emerald-100 rounded-lg flex items-center justify-center flex-shrink-0">
                  <User className="w-5 h-5 text-emerald-600" />
                </div>
                <div>
                  <p className="font-semibold text-gray-800">Introduzir dados manualmente</p>
                  <p className="text-sm text-gray-500 mt-0.5">Preenches os dados do inquilino e do contrato um a um</p>
                </div>
              </button>
              <button onClick={() => setCreateMode('ocr')}
                className="w-full flex items-start gap-4 p-5 border-2 border-gray-200 rounded-xl hover:border-blue-400 hover:bg-blue-50 transition-all text-left">
                <div className="w-10 h-10 bg-blue-100 rounded-lg flex items-center justify-center flex-shrink-0">
                  <Sparkles className="w-5 h-5 text-blue-600" />
                </div>
                <div>
                  <p className="font-semibold text-gray-800">Importar via contrato PDF</p>
                  <p className="text-sm text-gray-500 mt-0.5">A IA lê o contrato e preenche automaticamente nome, NIF, datas e valor da renda</p>
                </div>
              </button>
            </div>
          )}

          {isNew && createMode === 'ocr' && step === 1 && (
            <div className="space-y-4">
              <label
                {...tenantContractDrop.dropProps}
                className={`flex items-center gap-3 border-2 border-dashed rounded-lg p-6 cursor-pointer transition-colors ${tenantContractDrop.isDragging ? 'border-emerald-500 bg-emerald-50' : processingOCR ? 'border-blue-300 bg-blue-50' : ocrDone ? 'border-emerald-400 bg-emerald-50' : 'border-gray-200 hover:border-blue-400'}`}>
                {processingOCR ? <Loader2 className="w-6 h-6 text-blue-500 animate-spin flex-shrink-0" />
                  : ocrDone ? <Sparkles className="w-6 h-6 text-emerald-500 flex-shrink-0" />
                  : <Upload className={`w-6 h-6 flex-shrink-0 ${tenantContractDrop.isDragging ? 'text-emerald-500' : 'text-gray-400'}`} />}
                <div>
                  {processingOCR && <p className="font-medium text-blue-600">A ler contrato com IA...</p>}
                  {ocrDone && <p className="font-medium text-emerald-600">✓ Dados extraídos! A avançar...</p>}
                  {!processingOCR && !ocrDone && (
                    <>
                      <p className="font-medium text-gray-700">
                        {tenantContractDrop.isDragging ? 'Larga aqui o contrato'
                          : contractFile ? contractFile.name
                          : 'Arrasta para aqui ou clica para fazer upload do contrato PDF'}
                      </p>
                      <p className="text-xs text-gray-400 mt-0.5">A IA vai extrair nome, NIF, datas e valor da renda automaticamente</p>
                    </>
                  )}
                </div>
                <input type="file" accept=".pdf" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) handleOCR(f) }} />
              </label>
              {ocrError && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{ocrError}</p>}
            </div>
          )}

          {isNew && createMode === 'ocr' && step === 2 && (
            <div className="space-y-4">
              <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-2 mb-2">
                <p className="text-xs text-blue-600 font-medium">✨ Dados extraídos pelo OCR — confirma e corrige se necessário</p>
              </div>
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Dados do Inquilino</p>
              <div>
                <label className="label">Nome completo *</label>
                <input className="input" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div><label className="label">Telefone</label><input className="input" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} /></div>
                <div><label className="label">NIF</label><input className="input" value={form.nif} onChange={e => setForm(f => ({ ...f, nif: e.target.value }))} /></div>
              </div>
              <div><label className="label">Email</label><input className="input" type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} /></div>
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider mt-2">Dados do Contrato</p>
              <div>
                <label className="label">Espaço *</label>
                <select className="input" value={contractForm.space_id} onChange={e => setContractForm(f => ({ ...f, space_id: e.target.value }))}>
                  <option value="">— Seleciona o espaço —</option>
                  {spaces.map(s => <option key={s.id} value={s.id}>{s.ref} — {s.type}</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div><label className="label">Renda Mensal (€) *</label><input className="input" type="number" value={contractForm.monthly_rent} onChange={e => setContractForm(f => ({ ...f, monthly_rent: e.target.value }))} /></div>
                <div><label className="label">Caução (€)</label><input className="input" type="number" value={contractForm.deposit} onChange={e => setContractForm(f => ({ ...f, deposit: e.target.value }))} /></div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div><label className="label">Data de Início *</label><input className="input" type="date" value={contractForm.start_date} onChange={e => setContractForm(f => ({ ...f, start_date: e.target.value }))} /></div>
                <div><label className="label">Data de Fim</label><input className="input" type="date" value={contractForm.end_date} onChange={e => setContractForm(f => ({ ...f, end_date: e.target.value }))} /></div>
              </div>
              <div><label className="label">Notas do contrato</label><textarea className="input" rows={2} value={contractForm.notes} onChange={e => setContractForm(f => ({ ...f, notes: e.target.value }))} /></div>
              {error && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{error}</p>}
              {contractError && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{contractError}</p>}
            </div>
          )}

          {isNew && createMode === 'manual' && step === 1 && (
            <div className="space-y-4">
              <div><label className="label">Nome completo *</label><input className="input" placeholder="Nome do inquilino" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} /></div>
              <div className="grid grid-cols-2 gap-4">
                <div><label className="label">Telefone</label><input className="input" placeholder="9XX XXX XXX" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} /></div>
                <div><label className="label">NIF</label><input className="input" placeholder="XXX XXX XXX" value={form.nif} onChange={e => setForm(f => ({ ...f, nif: e.target.value }))} /></div>
              </div>
              <div><label className="label">Email</label><input className="input" type="email" placeholder="email@exemplo.com" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} /></div>
              <div><label className="label">Notas</label><textarea className="input" rows={3} placeholder="Observações..." value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></div>
              {error && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{error}</p>}
            </div>
          )}

          {isNew && createMode === 'manual' && step === 2 && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 mb-2">
                <button onClick={() => setContractForm(f => ({ ...f, skip: false }))}
                  className={`py-3 rounded-lg border-2 text-sm font-medium transition-colors ${!contractForm.skip ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-gray-200 text-gray-500'}`}>
                  📄 Adicionar contrato agora
                </button>
                <button onClick={() => setContractForm(f => ({ ...f, skip: true }))}
                  className={`py-3 rounded-lg border-2 text-sm font-medium transition-colors ${contractForm.skip ? 'border-gray-400 bg-gray-50 text-gray-700' : 'border-gray-200 text-gray-500'}`}>
                  ⏭ Saltar por agora
                </button>
              </div>
              {!contractForm.skip && (
                <>
                  <div>
                    <label className="label">Espaço *</label>
                    <select className="input" value={contractForm.space_id} onChange={e => setContractForm(f => ({ ...f, space_id: e.target.value }))}>
                      <option value="">Selecionar espaço...</option>
                      {spaces.map(s => <option key={s.id} value={s.id}>{s.ref} — {s.type}</option>)}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div><label className="label">Renda Mensal (€) *</label><input className="input" type="number" placeholder="0.00" value={contractForm.monthly_rent} onChange={e => setContractForm(f => ({ ...f, monthly_rent: e.target.value }))} /></div>
                    <div><label className="label">Caução (€)</label><input className="input" type="number" placeholder="0.00" value={contractForm.deposit} onChange={e => setContractForm(f => ({ ...f, deposit: e.target.value }))} /></div>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div><label className="label">Data de Início *</label><input className="input" type="date" value={contractForm.start_date} onChange={e => setContractForm(f => ({ ...f, start_date: e.target.value }))} /></div>
                    <div><label className="label">Data de Fim</label><input className="input" type="date" value={contractForm.end_date} onChange={e => setContractForm(f => ({ ...f, end_date: e.target.value }))} /></div>
                  </div>
                  <div><label className="label">Notas do contrato</label><textarea className="input" rows={2} value={contractForm.notes} onChange={e => setContractForm(f => ({ ...f, notes: e.target.value }))} /></div>
                  {contractError && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{contractError}</p>}
                </>
              )}
            </div>
          )}

          {!isNew && tab === 'dados' && (
            <div className="space-y-4">
              <div><label className="label">Nome completo *</label><input className="input" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} /></div>
              <div className="grid grid-cols-2 gap-4">
                <div><label className="label">Telefone</label><input className="input" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} /></div>
                <div><label className="label">NIF</label><input className="input" value={form.nif} onChange={e => setForm(f => ({ ...f, nif: e.target.value }))} /></div>
              </div>
              <div><label className="label">Email</label><input className="input" type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} /></div>
              <div><label className="label">Notas</label><textarea className="input" rows={3} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} /></div>
              {error && <p className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{error}</p>}
            </div>
          )}

          {!isNew && tab === 'espacos' && (
            <div>
              <p className="text-sm text-gray-500 mb-1">Clica num espaço para associar ou desassociar à mão.</p>
              <p className="text-xs text-gray-400 mb-4">
                Serve para espaços ocupados sem contrato na app (ex.: uso próprio). Os espaços com contrato ativo seguem o
                contrato: para os libertar ou ocupar usa o botão &quot;Contrato&quot;.
              </p>
              {savingSpaces && <p className="text-xs text-emerald-600 mb-3">A guardar...</p>}
              <div className="grid grid-cols-4 gap-2">
                {allSpaces.map(space => {
                  const isAssigned = assignedSpaces.includes(space.id)
                  const contrato = contratoPorEspaco[space.id]
                  const isOtherTenant = (space.tenant_id && space.tenant_id !== tenant?.id) || (contrato && contrato.tenant_id !== tenant?.id)
                  return (
                    <button key={space.id} onClick={() => !isOtherTenant && handleToggleSpace(space.id)} disabled={!!isOtherTenant || savingSpaces}
                      title={contrato
                        ? `Contrato ativo${contrato.tenant_name ? ` de ${contrato.tenant_name}` : ''} — termina ou cria contratos no botão "Contrato"`
                        : isAssigned ? 'Associado à mão (sem contrato) — clica para desassociar' : undefined}
                      className={`p-3 rounded-lg border-2 text-sm font-medium transition-all ${isAssigned ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : isOtherTenant ? 'border-gray-100 bg-gray-50 text-gray-300 cursor-not-allowed' : 'border-gray-200 bg-white text-gray-600 hover:border-emerald-300 hover:bg-emerald-50'}`}>
                      {space.ref}
                      {isAssigned && <span className="block text-xs mt-0.5">{contrato ? '✓ contrato' : '✓ à mão'}</span>}
                      {isOtherTenant && <span className="block text-xs mt-0.5 text-gray-300">{contrato ? 'com contrato' : 'ocupado'}</span>}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {!isNew && tab === 'conta' && (
            <div>
              <div className="grid grid-cols-4 gap-3 mb-4">
                <div className="bg-gray-50 rounded-lg p-3 text-center"
                  title={renda.contratos > 1 ? renda.divisao : undefined}>
                  <p className="text-xs text-gray-500 mb-1">Renda mensal</p>
                  {renda.contratos === 0 ? (
                    <p className="font-medium text-gray-400 text-xs mt-1">sem contrato ativo</p>
                  ) : (
                    <>
                      <p className="font-semibold text-gray-900">{formatCurrency(renda.total)}</p>
                      {renda.contratos > 1 && (
                        <p className="text-[11px] text-gray-500 mt-0.5 truncate">{renda.divisao}</p>
                      )}
                    </>
                  )}
                </div>
                <div className="bg-gray-50 rounded-lg p-3 text-center">
                  <p className="text-xs text-gray-500 mb-1">Total pago</p>
                  <p className="font-semibold text-gray-900">{formatCurrency(payments.filter(p => p.payment_date && p.payment_date !== 'liquidada').reduce((s, p) => s + p.amount, 0))}</p>
                </div>
                <div className={`rounded-lg p-3 text-center ${totalDebt > 0 ? 'bg-red-50' : totalDebt < 0 ? 'bg-purple-50' : 'bg-emerald-50'}`}>
                  <p className="text-xs text-gray-500 mb-1">{totalDebt < 0 ? '💰 Crédito do inquilino' : 'Em dívida'}</p>
                  <p className={`font-semibold ${totalDebt > 0 ? 'text-red-600' : totalDebt < 0 ? 'text-purple-700' : 'text-emerald-600'}`}>
                    {totalDebt > 0 ? formatCurrency(totalDebt) : totalDebt < 0 ? formatCurrency(Math.abs(totalDebt)) : '✓ Sem dívida'}
                  </p>
                </div>
                <div className="bg-gray-50 rounded-lg p-3 text-center">
                  <p className="text-xs text-gray-500 mb-1">Nº registos</p>
                  <p className="font-semibold text-gray-900">{payments.filter(p => !p.isMissing).length}</p>
                </div>
              </div>
              {!showPaymentForm && !showRecebimentoForm && (
                <div className="flex gap-2 mb-4">
                  <button onClick={() => setShowRecebimentoForm(true)}
                    className="flex-1 flex items-center justify-center gap-2 py-2 px-3 rounded-lg border-2 border-blue-500 text-blue-600 bg-blue-50 hover:bg-blue-100 text-sm font-medium transition-colors">
                    <Banknote className="w-4 h-4" /> Registar Recebimento
                  </button>
                  <button onClick={handleNewPayment} className="btn-secondary flex-1 justify-center">
                    <Plus className="w-4 h-4" /> Registo Manual
                  </button>
                  <button onClick={printContaCorrente} className="btn-secondary px-3 justify-center" title="Imprimir conta corrente">
                    <Printer className="w-4 h-4" />
                  </button>
                  <button onClick={printPagamentos} className="btn-secondary px-3 justify-center" title="Imprimir histórico de pagamentos">
                    <ReceiptText className="w-4 h-4" />
                  </button>
                  <button onClick={() => setShowEmailModal(true)} className="btn-secondary px-3 justify-center" title="Enviar e-mail ao inquilino">
                    <Mail className="w-4 h-4" />
                  </button>
                </div>
              )}

              {showRecebimentoForm && (
                <div className="border border-blue-200 bg-blue-50 rounded-xl p-4 mb-4">
                  <h3 className="font-medium text-gray-800 mb-3">💰 Registar Recebimento</h3>
                  <div className="grid grid-cols-2 gap-3 mb-3">
                    <div>
                      <label className="label">Data do recebimento</label>
                      <input className="input" type="date" value={recebimentoForm.date}
                        onChange={e => setRecebimentoForm(f => ({ ...f, date: e.target.value }))} />
                    </div>
                    <div>
                      <label className="label">Valor recebido (€)</label>
                      <input className="input" type="number" step="0.01" placeholder="0.00"
                        value={recebimentoForm.amount}
                        onChange={e => setRecebimentoForm(f => ({ ...f, amount: e.target.value }))} />
                    </div>
                  </div>
                  <div className="mb-3">
                    <label className="label">Método</label>
                    <div className="grid grid-cols-2 gap-2">
                      {['dinheiro', 'banco'].map(m => (
                        <button key={m} onClick={() => setRecebimentoForm(f => ({ ...f, method: m }))}
                          className={`py-2 rounded-lg border text-xs font-medium transition-colors ${recebimentoForm.method === m ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-200'}`}>
                          {m === 'dinheiro' ? '💵 Dinheiro' : '🏦 Banco'}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="mb-3">
                    <label className="label">Nota (opcional)</label>
                    <input className="input text-sm" placeholder="ex: Acerto luz por lapso"
                      value={recebimentoForm.note}
                      onChange={e => setRecebimentoForm(f => ({ ...f, note: e.target.value }))} />
                    <p className="text-xs text-gray-400 mt-1">
                      Fica anexada ao texto automático de todos os registos criados por este recebimento.
                    </p>
                  </div>

                  <div className="mb-3">
                    <DestinoPagamentoPicker
                      valor={recebimentoForm.destino}
                      onChange={d => setRecebimentoForm(f => ({ ...f, destino: d }))} />
                  </div>

                  {recebimentoForm.destino === 'manual' ? (
                    <div className="mb-3">
                      <ManualAllocationEditor
                        items={manualItems}
                        values={manualValues}
                        onChange={(key, value) => setManualValues(v => ({ ...v, [key]: value }))}
                        amount={parseFloat(recebimentoForm.amount) || 0}
                        loading={recebimentoPlanLoading}
                      />
                    </div>
                  ) : (
                    <>
                  {recebimentoPlanLoading && (
                    <p className="text-xs text-gray-400 mb-3">A calcular a distribuição...</p>
                  )}

                  {recebimentoPlan && !recebimentoPlanLoading && parseFloat(recebimentoForm.amount) > 0 && (
                    <div className="border border-blue-200 rounded-lg overflow-hidden mb-3">
                      <div className="bg-blue-100 px-3 py-2 text-xs font-semibold text-blue-800">
                        Distribuição{recebimentoForm.destino !== 'auto' ? '' : ' automática'}
                      </div>
                      {recebimentoPlan.rendaPayments.length === 0 && !recebimentoPlan.caucao && recebimentoPlan.electricityCharges.length === 0 && recebimentoPlan.waterCharges.length === 0 && recebimentoPlan.debtPayments.length === 0 ? (
                        <p className="text-xs text-gray-400 p-3 text-center">Não há valores em dívida para cobrir.</p>
                      ) : (
                        <div className="divide-y divide-blue-50">
                          {recebimentoPlan.rendaPayments.map(rp => (
                            <div key={rp.referenceMonth} className="flex justify-between items-start px-3 py-2">
                              <span className="text-xs text-gray-700">
                                🏠 Renda {getMonthLabel(rp.referenceMonth)}
                                {!rp.fullyPaid && <span className="text-orange-500 ml-1">(parcial)</span>}
                                {rp.creditApplied > 0 && (
                                  <span className="block text-[11px] text-purple-600 mt-0.5">💰 + {formatCurrency(rp.creditApplied)} de adiantamento (crédito antigo)</span>
                                )}
                                <span className="block text-[11px] text-gray-500 mt-0.5">
                                  Em dívida {formatCurrency(rp.owedBefore)}
                                  {rp.remainingAfter > 0.01
                                    ? <span className="text-orange-600 font-medium"> · ficam {formatCurrency(rp.remainingAfter)}</span>
                                    : <span className="text-emerald-600 font-medium"> · fica liquidada</span>}
                                </span>
                              </span>
                              <span className="text-xs font-semibold">{formatCurrency(rp.amount)}</span>
                            </div>
                          ))}
                          {recebimentoPlan.caucao && (
                            <div className="flex justify-between items-start px-3 py-2">
                              <span className="text-xs text-gray-700">
                                🔒 Caução
                                {!recebimentoPlan.caucao.fullyPaid && <span className="text-orange-500 ml-1">(parcial)</span>}
                                <span className="block text-[11px] text-gray-500 mt-0.5">
                                  Em dívida {formatCurrency(recebimentoPlan.caucao.owedBefore)}
                                  {recebimentoPlan.caucao.remainingAfter > 0.01
                                    ? <span className="text-orange-600 font-medium"> · ficam {formatCurrency(recebimentoPlan.caucao.remainingAfter)}</span>
                                    : <span className="text-emerald-600 font-medium"> · fica liquidada</span>}
                                </span>
                              </span>
                              <span className="text-xs font-semibold">{formatCurrency(recebimentoPlan.caucao.amount)}</span>
                            </div>
                          )}
                          {recebimentoPlan.electricityCharges.map(c => (
                            <div key={c.id} className="flex justify-between items-start px-3 py-2">
                              <span className="text-xs text-gray-700">
                                ⚡ Eletricidade {c.chargeDate?.slice(0, 7) ?? ''}
                                {c.isPartial && <span className="text-orange-500 ml-1">(parcial)</span>}
                                <span className="block text-[11px] text-gray-500 mt-0.5">
                                  Em dívida {formatCurrency(parseFloat((c.totalAmount - c.alreadyPaid).toFixed(2)))}
                                  {c.remainingAfter > 0.01
                                    ? <span className="text-orange-600 font-medium"> · ficam {formatCurrency(c.remainingAfter)}</span>
                                    : <span className="text-emerald-600 font-medium"> · fica liquidada</span>}
                                </span>
                              </span>
                              <span className="text-xs font-semibold">{formatCurrency(c.amount)}</span>
                            </div>
                          ))}
                          {recebimentoPlan.waterCharges.map(c => (
                            <div key={c.id} className="flex justify-between items-start px-3 py-2">
                              <span className="text-xs text-gray-700">
                                💧 Água {c.chargeDate?.slice(0, 7) ?? ''}
                                {c.isPartial && <span className="text-orange-500 ml-1">(parcial)</span>}
                                <span className="block text-[11px] text-gray-500 mt-0.5">
                                  Em dívida {formatCurrency(parseFloat((c.totalAmount - c.alreadyPaid).toFixed(2)))}
                                  {c.remainingAfter > 0.01
                                    ? <span className="text-orange-600 font-medium"> · ficam {formatCurrency(c.remainingAfter)}</span>
                                    : <span className="text-emerald-600 font-medium"> · fica liquidada</span>}
                                </span>
                              </span>
                              <span className="text-xs font-semibold">{formatCurrency(c.amount)}</span>
                            </div>
                          ))}
                          {recebimentoPlan.debtPayments.map(d => (
                            <div key={d.debtId} className="flex justify-between items-start px-3 py-2">
                              <span className="text-xs text-gray-700">
                                📋 {d.description}
                                <span className="block text-[11px] text-gray-500 mt-0.5">
                                  Em dívida {formatCurrency(d.remainingBefore)}
                                  {d.remainingAfter > 0.01
                                    ? <span className="text-orange-600 font-medium"> · ficam {formatCurrency(d.remainingAfter)}</span>
                                    : <span className="text-emerald-600 font-medium"> · fica liquidada</span>}
                                </span>
                              </span>
                              <span className="text-xs font-semibold">{formatCurrency(d.amount)}</span>
                            </div>
                          ))}
                          {recebimentoPlan.adiantamento > 0.01 && (
                            <div className="flex justify-between items-center px-3 py-2 bg-purple-50">
                              <span className="text-xs text-purple-700">💰 Excedente → adiantamento</span>
                              <span className="text-xs font-semibold text-purple-700">{formatCurrency(recebimentoPlan.adiantamento)}</span>
                            </div>
                          )}
                          <div className="flex justify-between items-center px-3 py-2 bg-gray-50 border-t border-gray-200">
                            <span className="text-xs font-bold text-gray-700">Total</span>
                            <span className="text-xs font-bold">{formatCurrency(parseFloat(recebimentoForm.amount))}</span>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                    </>
                  )}
                  <div className="flex gap-2">
                    <button className="btn-secondary flex-1" onClick={() => { setShowRecebimentoForm(false); setRecebimentoForm({ date: new Date().toISOString().slice(0, 10), amount: '', method: 'dinheiro', destino: 'auto', note: '' }); setManualItems([]); setManualValues({}) }}>
                      Cancelar
                    </button>
                    <button onClick={handleSaveRecebimento}
                      disabled={savingRecebimento || recebimentoPlanLoading || !recebimentoForm.amount || (recebimentoForm.destino === 'manual' ? manualItems.length === 0 : !recebimentoPlan)}
                      className="flex-1 flex items-center justify-center gap-2 py-2 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium disabled:opacity-50 transition-colors">
                      {savingRecebimento ? <Loader2 className="w-4 h-4 animate-spin" /> : <Banknote className="w-4 h-4" />}
                      {savingRecebimento ? 'A guardar...' : 'Confirmar Recebimento'}
                    </button>
                  </div>
                </div>
              )}
              {showPaymentForm && (
                <div className="border border-emerald-200 bg-emerald-50 rounded-xl p-4 mb-4">
                  <h3 className="font-medium text-gray-800 mb-3">{editingPaymentId ? '✏️ Editar Registo' : 'Novo Registo'}</h3>
                  <div className="space-y-3">
                    {leases.length > 1 && (
                      <div>
                        <label className="label">Contrato / Espaço</label>
                        <select className="input" value={paymentForm.lease_id} onChange={e => setPaymentForm(f => ({ ...f, lease_id: e.target.value }))}>
                          <option value="">— Seleciona —</option>
                          {leases.map(l => <option key={l.id} value={l.id}>{l.space?.ref} — {formatCurrency(l.monthly_rent)}/mês</option>)}
                        </select>
                      </div>
                    )}
                    <div>
                      <label className="label">Tipo</label>
                      <div className="grid grid-cols-4 gap-2">
                        {Object.entries(tipoConfig).filter(([k]) => k !== 'divida' && k !== 'eletricidade' && k !== 'adiantamento').map(([key, cfg]) => (
                          <button key={key} onClick={() => setPaymentForm(f => ({ ...f, tipo: key, is_debt: ehRenda({ tipo: key }) ? false : f.is_debt }))}
                            className={`py-2 rounded-lg border text-xs font-medium transition-colors ${paymentForm.tipo === key ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}>
                            {cfg.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div><label className="label">Mês de referência</label><input className="input" type="month" value={paymentForm.reference_month} onChange={e => setPaymentForm(f => ({ ...f, reference_month: e.target.value }))} /></div>
                      <div><label className="label">Valor (€)</label><input className="input" type="number" step="0.01" value={paymentForm.amount} onChange={e => setPaymentForm(f => ({ ...f, amount: e.target.value }))} /></div>
                    </div>
                    <div>
                      <label className="label">Estado</label>
                      <div className="grid grid-cols-2 gap-2">
                        <button onClick={() => setPaymentForm(f => ({ ...f, is_debt: false }))}
                          className={`py-2 rounded-lg border text-sm font-medium transition-colors ${!paymentForm.is_debt ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}>
                          ✓ Já foi pago
                        </button>
                        <button onClick={() => setPaymentForm(f => ({ ...f, is_debt: true }))}
                          disabled={ehRenda({ tipo: paymentForm.tipo })}
                          title={ehRenda({ tipo: paymentForm.tipo }) ? 'Uma renda em falta já aparece sozinha na lista, mês a mês' : undefined}
                          className={`py-2 rounded-lg border text-sm font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${paymentForm.is_debt ? 'bg-red-600 text-white border-red-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}>
                          ⚠ Em dívida
                        </button>
                      </div>
                      {ehRenda({ tipo: paymentForm.tipo }) && (
                        <p className="text-xs text-gray-500 mt-1.5">
                          Uma renda regista-se quando é paga, com a data. A renda que falta já aparece
                          sozinha na lista, mês a mês — não é preciso (nem possível) lançá-la como dívida.
                        </p>
                      )}
                    </div>
                    {!paymentForm.is_debt && (
                      <div className="grid grid-cols-2 gap-3">
                        <div><label className="label">Data do pagamento</label><input className="input" type="date" value={paymentForm.payment_date} onChange={e => setPaymentForm(f => ({ ...f, payment_date: e.target.value }))} /></div>
                        <div>
                          <label className="label">Método</label>
                          <div className="grid grid-cols-2 gap-2">
                            {['dinheiro', 'banco'].map(m => (
                              <button key={m} onClick={() => setPaymentForm(f => ({ ...f, payment_method: m }))}
                                className={`py-2 rounded-lg border text-xs font-medium transition-colors ${paymentForm.payment_method === m ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-gray-600 border-gray-200'}`}>
                                {m === 'dinheiro' ? '💵 Dinheiro' : '🏦 Banco'}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                    <div><label className="label">Notas (opcional)</label><input className="input" placeholder="ex: pagamento parcial" value={paymentForm.notes} onChange={e => setPaymentForm(f => ({ ...f, notes: e.target.value }))} /></div>
                    {paymentError && <p className="text-sm text-red-600 bg-red-100 px-3 py-2 rounded-lg">{paymentError}</p>}
                    <div className="flex gap-2 pt-1">
                      <button className="btn-secondary flex-1" onClick={() => { setShowPaymentForm(false); setEditingPaymentId(null) }}>Cancelar</button>
                      <button className="btn-primary flex-1 justify-center" onClick={handleSavePayment} disabled={savingPayment}>
                        {savingPayment ? 'A guardar...' : editingPaymentId ? 'Guardar alterações' : 'Guardar'}
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {!loadingPayments && payments.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap mb-2">
                  {([
                    { key: 'todos', label: 'Todos' },
                    { key: 'por_pagar', label: `Por pagar (${linhasPorPagar.length})` },
                  ] as const).map(f => (
                    <button key={f.key} type="button" onClick={() => setFiltroConta(f.key)}
                      aria-pressed={filtroConta === f.key}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
                        filtroConta === f.key ? 'bg-emerald-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                      }`}>
                      {f.label}
                    </button>
                  ))}
                </div>
              )}
              {loadingPayments ? (
                <div className="flex justify-center py-8"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-emerald-600" /></div>
              ) : payments.length === 0 ? (
                <p className="text-center text-gray-400 text-sm py-8">Sem registos de pagamentos</p>
              ) : linhasVisiveis.length === 0 && filtroConta === 'por_pagar' ? (
                <p className="text-center text-emerald-600 text-sm font-medium py-8">✓ Nada por pagar</p>
              ) : (
                <div className="space-y-2">
                  {linhasVisiveis.map((p, i) => {
                    const isLiquidada = p.isManualDebt && p.payment_date === 'liquidada'
                    const isPago = !p.isManualDebt && ((!!p.payment_date && p.payment_date !== 'liquidada') || !!p.isAdvanceOnly)
                    // Crédito disponível para cobrir esta renda, ou esta cobrança de eletricidade/água, em falta
                    const isUnpaidElec = p.isElecCharge && !p.payment_date
                    const isUnpaidWater = p.isWaterCharge && !p.payment_date
                    const creditoDisponivel = (p.isMissing && !p.isManualDebt && !p.isElecCharge && !p.isWaterCharge) || isUnpaidElec || isUnpaidWater
                      ? availableAdvanceForLease(p.lease_id ?? p.lease?.id)
                      : 0
                    const owedAmount = (p.isElecCharge || p.isWaterCharge) ? (p.remainingAmount ?? p.amount) : p.amount
                    const creditoAplicavel = parseFloat(Math.min(creditoDisponivel, owedAmount).toFixed(2))
                    const advanceKey = p.isElecCharge ? `elec-${p.id}` : p.isWaterCharge ? `water-${p.id}` : p.reference_month.slice(0, 7)
                    const aAplicar = applyingAdvanceKey === `${p.lease_id ?? p.lease?.id}__${advanceKey}`
                    return (
                      <div key={p.id ?? `row-${i}`}
                        className={`flex items-center justify-between p-3 rounded-lg border ${
                          p.tipo === 'adiantamento' ? (p.used ? 'border-gray-100 bg-gray-50' : 'border-purple-200 bg-purple-50')
                          : isPago || isLiquidada ? 'border-gray-100 bg-white'
                          : p.semDataDePagamento ? 'border-amber-300 bg-amber-50 border-dashed'
                          : p.isMissing ? 'border-orange-200 bg-orange-50'
                          : p.isDeposit ? 'border-blue-200 bg-blue-50'
                          : p.isElecCharge ? 'border-red-200 bg-red-50'
                          : p.isWaterCharge ? 'border-blue-200 bg-blue-50'
                          : p.isManualDebt ? 'border-red-200 bg-red-50'
                          : 'border-red-100 bg-red-50'
                        }`}>
                        <div>
                          <p className="text-sm font-medium text-gray-800">
                            {p.reference_month?.slice(0, 7)} — {p.isManualDebt ? '📋' : (p.lease?.space?.ref ?? '—')}
                            <span className={`ml-2 text-xs px-2 py-0.5 rounded-full ${
                              p.tipo === 'caucao' ? 'bg-blue-100 text-blue-700'
                              : p.tipo === 'extra' ? 'bg-orange-100 text-orange-700'
                              : p.tipo === 'luz' ? 'bg-yellow-100 text-yellow-700'
                              : p.tipo === 'eletricidade' ? 'bg-red-100 text-red-700'
                              : p.tipo === 'agua' ? 'bg-blue-100 text-blue-700'
                              : p.tipo === 'divida' ? 'bg-red-100 text-red-700'
                              : p.tipo === 'adiantamento' ? 'bg-purple-100 text-purple-700'
                              : 'bg-gray-100 text-gray-600'
                            }`}>
                              {tipoConfig[p.tipo as keyof typeof tipoConfig]?.label ?? '🏠 Renda'}
                            </span>
                          </p>
                          {p.tipo === 'adiantamento' ? (
                            p.used ? (
                              <div className="flex items-center gap-2 flex-wrap">
                                <p className="text-xs text-gray-400 font-medium">
                                  {describeAdvanceTarget(p)}
                                  {p.payment_date && ` · recebido em ${formatDate(p.payment_date)} · ${p.payment_method}`}
                                </p>
                                <button onClick={() => handleReleaseAdvance(p)} disabled={releasingAdvanceId === p.id}
                                  className="text-xs text-gray-400 hover:text-purple-600 hover:underline disabled:opacity-50 transition-colors"
                                  title="Devolver este valor ao crédito disponível do inquilino">
                                  {releasingAdvanceId === p.id ? 'a desfazer...' : '↩ desfazer'}
                                </button>
                              </div>
                            ) : (
                              <p className="text-xs text-purple-600 font-medium">💰 Crédito do inquilino · pago em {formatDate(p.payment_date!)} · {p.payment_method}</p>
                            )
                          ) : p.isDeposit ? (
                            <p className="text-xs text-blue-700 font-medium">🔒 Caução em falta</p>
                          ) : p.isManualDebt ? (
                            <p className="text-xs text-gray-600">{p.notes}</p>
                          ) : p.isElecCharge ? (
                            p.payment_date ? (
                              <p className="text-xs text-gray-500">⚡ Pago em {formatDate(p.payment_date)} · {p.payment_method}</p>
                            ) : (p as any).isPartialElec ? (
                              <p className="text-xs text-orange-600 font-medium">⚡ Pagamento parcial — falta {formatCurrency((p as any).remainingAmount ?? 0)}</p>
                            ) : (
                              <p className="text-xs text-red-600 font-medium">⚡ Eletricidade por pagar</p>
                            )
                          ) : p.isWaterCharge ? (
                            p.payment_date ? (
                              <p className="text-xs text-gray-500">💧 Pago em {formatDate(p.payment_date)} · {p.payment_method}</p>
                            ) : (p as any).isPartialWater ? (
                              <p className="text-xs text-orange-600 font-medium">💧 Pagamento parcial — falta {formatCurrency((p as any).remainingAmount ?? 0)}</p>
                            ) : (
                              <p className="text-xs text-blue-600 font-medium">💧 Água por pagar</p>
                            )
                          ) : p.payment_date ? (
                            <p className="text-xs text-gray-500">
                              Pago em {formatDate(p.payment_date)} · {p.advanceApplied
                                ? `${formatCurrency(p.amount)} ${p.payment_method} + ${formatCurrency(p.advanceApplied)} adiantamento`
                                : p.payment_method}
                            </p>
                          ) : p.isAdvanceOnly ? (
                            <p className="text-xs text-gray-500">Pago com adiantamento · {formatCurrency(p.advanceApplied ?? 0)}</p>
                          ) : p.isMissing ? (
                            <p className="text-xs text-orange-600 font-medium">{p.notes ?? '⚠ Sem registo de pagamento'}</p>
                          ) : p.semDataDePagamento ? (
                            <p className="text-xs text-amber-700 font-medium">
                              ⚠ Registo sem data de pagamento — corrigir
                              <span className="block font-normal text-amber-600">
                                Não conta como pago nem soma à dívida: o mês aparece em falta. Usa o lápis para pôr a data, ou apaga.
                              </span>
                            </p>
                          ) : (
                            <p className="text-xs text-red-500 font-medium">⚠ Por pagar</p>
                          )}
                          {p.isManualDebt && (
                            <p className={`text-xs font-medium mt-0.5 ${isLiquidada ? 'text-emerald-600' : 'text-red-600'}`}>
                              {isLiquidada ? '✓ Liquidada' : `Em dívida: ${formatCurrency(p.remainingAmount ?? p.amount)}`}
                            </p>
                          )}
                          {(p.partialPayments?.length ?? 0) > 0 && (
                            <div className="mt-1 pl-2 border-l-2 border-gray-200 space-y-0.5">
                              {p.partialPayments!.map((pp, idx) => (
                                <p key={idx} className="text-[11px] text-gray-500">
                                  ↳ pago {formatCurrency(pp.amount)}
                                  {pp.date ? ` em ${formatDate(pp.date)}${pp.method ? ` · ${pp.method}` : ''}` : ' (sem data registada)'}
                                </p>
                              ))}
                            </div>
                          )}
                          {creditoAplicavel > 0 && (
                            <button onClick={() => p.isElecCharge ? handleApplyAdvanceToElec(p) : p.isWaterCharge ? handleApplyAdvanceToWater(p) : handleApplyAdvanceToRent(p)} disabled={aAplicar}
                              className="mt-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-purple-300 bg-purple-50 text-purple-700 text-xs font-medium hover:bg-purple-100 disabled:opacity-50 transition-colors">
                              {aAplicar ? <Loader2 className="w-3 h-3 animate-spin" /> : <Banknote className="w-3 h-3" />}
                              {aAplicar ? 'A aplicar...' : `Usar adiantamento (${formatCurrency(creditoAplicavel)})`}
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className={`font-semibold text-sm ${
                            p.tipo === 'adiantamento' ? (p.used ? 'text-gray-400' : 'text-purple-700')
                            : isPago || isLiquidada ? 'text-gray-900'
                            : p.semDataDePagamento ? 'text-amber-600 line-through decoration-amber-400'
                            : p.isDeposit ? 'text-blue-700'
                            : 'text-red-600'
                          }`}>
                            {p.tipo === 'adiantamento' && !p.used ? '+' : ''}{formatCurrency(p.displayAmount ?? p.amount)}
                          </span>
                          {!p.isMissing && !p.isManualDebt && !p.isElecCharge && !p.isWaterCharge && p.id && (
                            <>
                              <button onClick={() => handleEditPayment(p)} className="text-gray-300 hover:text-blue-500 transition-colors" title="Editar"><Pencil className="w-4 h-4" /></button>
                              <button onClick={() => handleDeletePayment(p.id!)} className="text-gray-300 hover:text-red-500 transition-colors" title="Apagar"><Trash2 className="w-4 h-4" /></button>
                            </>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {isNew && createMode === 'escolha' && (
          <div className="flex justify-end mt-6 pt-4 border-t border-gray-100">
            <button className="btn-secondary" onClick={onClose}>Cancelar</button>
          </div>
        )}
        {isNew && createMode === 'ocr' && step === 1 && (
          <div className="flex justify-between mt-6 pt-4 border-t border-gray-100">
            <button className="btn-secondary" onClick={() => setCreateMode('escolha')}><ChevronLeft className="w-4 h-4" /> Voltar</button>
          </div>
        )}
        {isNew && createMode === 'ocr' && step === 2 && (
          <div className="flex justify-between gap-3 mt-6 pt-4 border-t border-gray-100">
            <button className="btn-secondary flex items-center gap-1" onClick={() => setStep(1)}><ChevronLeft className="w-4 h-4" /> Voltar</button>
            <button className="btn-primary" onClick={async () => { const id = await handleSaveStep1(); if (id) await handleSaveContract(id) }} disabled={savingContract || saving}>
              {savingContract || saving ? 'A guardar...' : 'Guardar tudo'}
            </button>
          </div>
        )}
        {isNew && createMode === 'manual' && step === 1 && (
          <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-gray-100">
            <button className="btn-secondary" onClick={onClose}>Cancelar</button>
            <button className="btn-primary" onClick={handleSaveStep1} disabled={saving}>
              {saving ? 'A guardar...' : 'Seguinte'} <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}
        {isNew && createMode === 'manual' && step === 2 && (
          <div className="flex justify-between gap-3 mt-6 pt-4 border-t border-gray-100">
            <button className="btn-secondary flex items-center gap-1" onClick={() => setStep(1)}><ChevronLeft className="w-4 h-4" /> Voltar</button>
            <button className="btn-primary" onClick={() => handleSaveContract()} disabled={savingContract}>
              {savingContract ? 'A guardar...' : contractForm.skip ? 'Concluir sem contrato' : 'Guardar tudo'}
            </button>
          </div>
        )}
        {!isNew && tab === 'dados' && (
          <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-gray-100">
            <button className="btn-secondary" onClick={onClose}>Cancelar</button>
            <button className="btn-primary" onClick={handleSaveStep1} disabled={saving}>{saving ? 'A guardar...' : 'Guardar'}</button>
          </div>
        )}
        {!isNew && (tab === 'espacos' || tab === 'conta') && (
          <div className="flex justify-end mt-6 pt-4 border-t border-gray-100">
            <button className="btn-secondary" onClick={onClose}>Fechar</button>
          </div>
        )}
      </div>
    </div>

    {showEmailModal && tenant && (
      <EmailComposer
        // O contexto vem da conta corrente: se há dívida, o e-mail é de cobrança
        context={totalDebt > 0 ? 'divida' : 'geral'}
        tenantName={tenant.name}
        tenantEmail={tenant.email}
        spaceRef={leases.find((l: any) => l.status === 'ativo')?.space?.ref ?? leases[0]?.space?.ref}
        amount={totalDebt > 0 ? totalDebt : null}
        // Detalhe da conta corrente, para o e-mail poder discriminar
        // rubrica a rubrica em vez de apresentar só o total.
        items={totalDebt > 0
          ? payments
              .filter(p => !p.semDataDePagamento)
              .filter(p => !p.payment_date || (p as any).isPartialElec || (p as any).isPartialWater)
              .map(p => ({
                grupo: p.isElecCharge ? 'Eletricidade' : p.isWaterCharge ? 'Água' : p.isManualDebt ? 'Dívida' : p.isDeposit ? 'Caução' : 'Renda',
                descricao: p.isElecCharge
                  ? `Eletricidade de ${formatDate(p.reference_month)}`
                  : p.isWaterCharge
                    ? `Água de ${formatDate(p.reference_month)}`
                    : p.isManualDebt
                      ? (p.notes ?? 'Dívida')
                      : p.isDeposit
                        ? 'Caução em falta'
                        : `Renda de ${formatDate(p.reference_month)}`,
                valor: ((p as any).isPartialElec || (p as any).isPartialWater) ? ((p as any).remainingAmount ?? 0) : (p.amount ?? 0),
              }))
              .filter(i => i.valor > 0)
          : undefined}
        onClose={() => setShowEmailModal(false)}
      />
    )}
    </>
  )
}
