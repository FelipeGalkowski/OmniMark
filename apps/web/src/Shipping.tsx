import { useMemo, useState } from 'react'
import { useAuth } from './auth'
import { trackEvent } from './analytics'
import { DEMO_NOW, initialDateRange, MARKETPLACES, formatDate, formatDateTime, type Account, type MarketplaceId, type Order } from './data'
import { AccountDropdown, DateRangePicker, EmptyState, MarketplaceDot, StatusBadge, btnSec } from './ui'
import { downloadBlob, useSourced, type LabelFormat, type OrderSource, type ShippingView } from './orders-source'
import { LABEL_LIMIT, labelPrintable } from '../../api/src/order-metrics'

const PAGE_SIZE = 50
const CARDS: { view: ShippingView | null; label: string; tip: string }[] = [
  { view: null, label: 'Pedidos no período', tip: 'Pedidos feitos no período selecionado, em qualquer situação.' },
  { view: 'toShip', label: 'A enviar', tip: 'Pagos e ainda não entregues à transportadora, de qualquer data. Não inclui pedidos enviados pelo próprio marketplace (Full).' },
  { view: 'late', label: 'Em atraso', tip: 'A enviar com o prazo de despacho do marketplace já vencido.' },
  { view: 'shipped', label: 'Enviados no período', tip: 'Entregues à transportadora ou postados dentro do período selecionado.' },
]
// Provider values shown as provided when there is no known name.
const LOGISTICS: Record<string, string> = {
  drop_off: 'Agência (drop-off)', xd_drop_off: 'Agência / ponto de coleta', cross_docking: 'Coleta', self_service: 'Flex', fulfillment: 'Full',
  fulfilled_by_local_seller: 'Envio pelo vendedor', fulfilled_by_shopee: 'Fulfillment Shopee', fulfilled_by_cb_seller: 'Vendedor internacional',
}
const SUBSTATUS: Record<string, string> = { ready_to_print: 'Etiqueta a imprimir', printed: 'Etiqueta impressa', invoice_pending: 'Aguardando NF', in_packing_list: 'Em lista de embalagem', in_hub: 'No centro de distribuição', picked_up: 'Coletado', dropped_off: 'Postado' }

function deadline(order: Order, now: Date) {
  const value = order.operations?.shipBy
  if (!value) return { text: 'Sem prazo informado', tone: 'var(--t3)' }
  const due = new Date(value)
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime()
  if (order.operations?.shippedAt) return { text: formatDate(due), tone: 'var(--t2)' }
  if (due < now) return { text: `${formatDate(due)} · atrasado`, tone: 'var(--error-text)' }
  return { text: `${formatDate(due)}${dueDay === today ? ' · vence hoje' : ''}`, tone: dueDay === today ? 'var(--warning-text)' : 'var(--t2)' }
}

interface ShippingProps { companyId: string; accounts: Account[]; source: OrderSource; canEdit?: boolean; loading?: boolean; loadError?: boolean; onRetry?: () => void }
const selectionKey = (order: Order) => `${order.accountId}|${order.id}`
const canPrint = (order: Order) => order.marketplace === 'mercadolivre' && labelPrintable(order.operations ?? {})

export default function ShippingPage({ companyId, accounts, source, canEdit = true, loading = false, loadError = false, onRetry }: ShippingProps) {
  const { user } = useAuth()
  const defaults = useMemo(() => initialDateRange(user.isDemoUser), [user.isDemoUser])
  const now = user.isDemoUser ? DEMO_NOW : new Date()
  const companyAccounts = accounts.filter(a => a.companyId === companyId && a.active !== false)
  const allAccountIds = companyAccounts.map(a => a.id)
  const [dateRange, setDateRange] = useState(defaults)
  const [selAccounts, setSelAccounts] = useState<string[] | null>(null)
  const [view, setView] = useState<ShippingView>('toShip')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Map<string, Order>>(new Map())
  const [format, setFormat] = useState<LabelFormat>('pdf')
  const [printing, setPrinting] = useState(false)
  const [labelMessage, setLabelMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const effectiveAccounts = (selAccounts ?? allAccountIds).filter(id => allAccountIds.includes(id))
  const marketplaces = MARKETPLACES.filter(m => companyAccounts.some(a => a.marketplace === m.id && a.status !== 'pending')).map(m => m.id) as MarketplaceId[]

  const query = { accountIds: effectiveAccounts, marketplaces, from: new Date(dateRange.from.getFullYear(), dateRange.from.getMonth(), dateRange.from.getDate()), until: new Date(dateRange.to.getFullYear(), dateRange.to.getMonth(), dateRange.to.getDate() + 1) }
  const summary = useSourced(() => source.shippingSummary(query), JSON.stringify([source.key, query]))
  const list = useSourced(() => source.shippingOrders({ ...query, view, page, pageSize: PAGE_SIZE }), JSON.stringify([source.key, query, view, page]))
  const total = list.data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const accountName = (id: string) => accounts.find(account => account.id === id)?.name ?? '—'

  function choose(next: ShippingView) { trackEvent('filter_change', { screen: 'shipping', filter: 'status' }); setView(next); setPage(1); setSelected(new Map()) }
  const selectable = canEdit && view !== 'shipped'
  const printableOnPage = (list.data?.orders ?? []).filter(canPrint)
  function toggle(order: Order) {
    setLabelMessage(null)
    setSelected(previous => { const next = new Map(previous); if (next.has(selectionKey(order))) next.delete(selectionKey(order)); else if (next.size < LABEL_LIMIT) next.set(selectionKey(order), order); return next })
  }
  function togglePage() {
    setLabelMessage(null)
    setSelected(previous => {
      const next = new Map(previous)
      if (printableOnPage.every(order => next.has(selectionKey(order)))) printableOnPage.forEach(order => next.delete(selectionKey(order)))
      else for (const order of printableOnPage) if (next.size < LABEL_LIMIT) next.set(selectionKey(order), order)
      return next
    })
  }
  async function printLabels() {
    setPrinting(true); setLabelMessage(null)
    const groups = new Map<string, string[]>()
    for (const order of selected.values()) groups.set(order.accountId, [...(groups.get(order.accountId) ?? []), order.id])
    let done = 0
    try {
      for (const [accountId, orderIds] of groups) {
        const blob = await source.labels(accountId, orderIds, format)
        const extension = blob.type.includes('pdf') ? 'pdf' : blob.type.includes('zip') ? 'zip' : 'txt'
        downloadBlob(blob, `etiquetas-${accountName(accountId).normalize('NFD').replace(/[^\w-]+/g, '-').toLowerCase()}.${extension}`)
        done += orderIds.length
      }
      setSelected(new Map())
      setLabelMessage({ tone: 'success', text: `Etiquetas de ${done} ${done === 1 ? 'pedido baixadas' : 'pedidos baixadas'}. O Mercado Livre passa a mostrar esses envios como "etiqueta impressa".` })
    } catch (error) {
      setLabelMessage({ tone: 'error', text: `${done ? `Etiquetas de ${done} pedidos baixadas. ` : ''}${(error as Error).message}` })
    } finally { setPrinting(false) }
  }
  function toggleAccount(id: string) {
    trackEvent('filter_change', { screen: 'shipping', filter: 'account' })
    setSelAccounts(p => (p ?? allAccountIds).includes(id) ? (p ?? allAccountIds).filter(x => x !== id) : [...(p ?? allAccountIds), id]); setPage(1)
  }

  if (loading) return <div role="status" className="page-body"><EmptyState icon="clock" title="Carregando expedição" desc="Consultando as contas desta empresa." /></div>
  if (loadError && !summary.data) return <div className="page-body"><EmptyState icon="alert" title="Não foi possível consultar as contas" desc="Tente novamente para carregar a expedição." action={onRetry && <button onClick={onRetry} style={btnSec}>Tentar novamente</button>} /></div>
  if (!companyAccounts.length) return <div className="page-body"><EmptyState icon="plug" title="Nenhuma conta conectada" desc="Conecte uma conta de marketplace para acompanhar os envios desta empresa." /></div>

  const counts: Record<string, number | undefined> = { toShip: summary.data?.toShip, late: summary.data?.late, shipped: summary.data?.shipped }
  return (
    <div className="page-body" style={{ padding: '24px 28px', display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ background: 'var(--sf)', border: '1px solid var(--bd)', borderRadius: 12, padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: 'var(--t3)', fontWeight: 600 }}>Período:</span>
        <DateRangePicker value={dateRange} onChange={value => { trackEvent('filter_change', { screen: 'shipping', filter: 'date_range' }); setDateRange(value); setPage(1) }} />
        <AccountDropdown accounts={companyAccounts} selected={effectiveAccounts} onToggle={toggleAccount} />
        <span style={{ fontSize: 12, color: 'var(--t3)' }}>"A enviar" e "Em atraso" não dependem do período.</span>
      </div>

      {(summary.error || list.error) && <div className="app-alert" role="alert">Não foi possível consultar a expedição. {(summary.error ?? list.error)!.message}</div>}

      <div className="shipping-cards" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 14 }}>
        {CARDS.map(card => {
          const value = card.view ? counts[card.view] : summary.data?.orders
          const active = card.view === view
          const body = <>
            <span style={{ fontSize: 11, color: 'var(--t3)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>{card.label}</span>
            <span style={{ fontSize: 26, fontWeight: 700, fontFamily: "'JetBrains Mono',monospace", color: card.view === 'late' && value ? 'var(--error-text)' : 'var(--t1)' }}>{value === undefined ? '—' : value.toLocaleString('pt-BR')}</span>
            <span style={{ fontSize: 11, color: 'var(--t3)', lineHeight: 1.4 }}>{card.tip}</span>
          </>
          const style: React.CSSProperties = { background: 'var(--sf)', border: `${active ? 2 : 1}px solid ${active ? 'var(--t1)' : 'var(--bd)'}`, borderRadius: 14, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 6, textAlign: 'left', fontFamily: "'DM Sans',sans-serif" }
          return card.view
            ? <button key={card.label} aria-pressed={active} aria-label={`${card.label}: ${value ?? 'indisponível'}`} onClick={() => choose(card.view!)} style={{ ...style, cursor: 'pointer' }}>{body}</button>
            : <div key={card.label} role="group" aria-label={card.label} style={style}>{body}</div>
        })}
      </div>
      {summary.data && summary.data.noDeadline > 0 && <div style={{ fontSize: 12, color: 'var(--t3)' }}>
        {summary.data.noDeadline.toLocaleString('pt-BR')} pedidos a enviar sem prazo informado pelo marketplace. <button onClick={() => choose('noDeadline')} style={{ ...btnSec, fontSize: 12, padding: '3px 10px' }} aria-pressed={view === 'noDeadline'}>Ver</button>
      </div>}

      {selectable && <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12, color: 'var(--t3)' }}>
        <span><strong style={{ color: 'var(--t1)' }}>{selected.size}</strong> de até {LABEL_LIMIT} pedidos selecionados para etiqueta</span>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>Formato
          <select aria-label="Formato da etiqueta" value={format} onChange={event => setFormat(event.target.value as LabelFormat)} style={{ ...btnSec, fontSize: 12, padding: '4px 8px' }}>
            <option value="pdf">PDF (impressora comum)</option>
            <option value="zpl2">ZPL (impressora térmica Zebra)</option>
          </select>
        </label>
        <button onClick={printLabels} disabled={!selected.size || printing} style={{ ...btnSec, fontSize: 12, padding: '5px 12px', opacity: !selected.size || printing ? 0.5 : 1 }}>{printing ? 'Gerando etiquetas…' : 'Baixar etiquetas'}</button>
        <span>Etiquetas disponíveis para Mercado Livre com envio pronto para despacho. Magalu e Shopee ainda não.</span>
      </div>}
      {labelMessage && <div className={`app-alert app-alert--${labelMessage.tone}`} role={labelMessage.tone === 'error' ? 'alert' : 'status'}>{labelMessage.text}</div>}

      {!list.data && list.loading ? <div role="status"><EmptyState icon="clock" title="Carregando pedidos" desc="Consultando os envios." /></div>
      : total === 0 ? <EmptyState icon="orders" title={view === 'late' ? 'Nenhum pedido em atraso' : view === 'shipped' ? 'Nenhum envio no período' : 'Nenhum pedido a enviar'} desc={view === 'shipped' ? 'Ajuste o período para ver outros envios.' : 'Os pedidos pagos aguardando despacho aparecem aqui.'} />
      : <div style={{ background: 'var(--sf)', border: '1px solid var(--bd)', borderRadius: 14, overflow: 'auto' }}>
          <table aria-label="Pedidos da expedição" style={{ minWidth: 900, width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ background: 'var(--sf2)', borderBottom: '1px solid var(--bd)' }}>
                {selectable && <th style={{ padding: '10px 14px', width: 32 }}><input type="checkbox" aria-label="Selecionar etiquetas desta página" disabled={!printableOnPage.length} checked={!!printableOnPage.length && printableOnPage.every(order => selected.has(selectionKey(order)))} onChange={togglePage} /></th>}
                {['Nº Pedido', 'Canal', 'Conta', 'Data', view === 'shipped' ? 'Enviado em' : 'Prazo de envio', 'Logística', 'Envio', 'Itens', 'Situação'].map(h => <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontSize: 11, fontWeight: 700, color: 'var(--t3)', textTransform: 'uppercase', letterSpacing: '0.05em', whiteSpace: 'nowrap' }}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {list.data!.orders.map((order, index) => {
                const due = deadline(order, now)
                const operations = order.operations
                const logistic = operations?.logisticType ? LOGISTICS[operations.logisticType] ?? operations.logisticType : '—'
                const shipment = operations?.shipmentSubstatus ? SUBSTATUS[operations.shipmentSubstatus] ?? operations.shipmentSubstatus : operations?.shipmentStatus ?? '—'
                return (
                  <tr key={`${order.accountId}-${order.id}`} style={{ borderBottom: index < list.data!.orders.length - 1 ? '1px solid var(--bd)' : 'none', verticalAlign: 'top' }}>
                    {selectable && <td style={{ padding: '12px 14px' }}><input type="checkbox" aria-label={`Selecionar etiqueta do pedido ${order.id}`} disabled={!canPrint(order) || (!selected.has(selectionKey(order)) && selected.size >= LABEL_LIMIT)} title={canPrint(order) ? undefined : 'Etiqueta indisponível para este envio'} checked={selected.has(selectionKey(order))} onChange={() => toggle(order)} /></td>}
                    <td style={{ padding: '12px 14px', fontFamily: "'JetBrains Mono',monospace", fontSize: 12, color: 'var(--t2)', whiteSpace: 'nowrap' }}>{order.id}</td>
                    <td style={{ padding: '12px 14px' }}><div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MarketplaceDot id={order.marketplace} />{MARKETPLACES.find(m => m.id === order.marketplace)?.label}</div></td>
                    <td style={{ padding: '12px 14px', color: 'var(--t2)', whiteSpace: 'nowrap' }}>{accountName(order.accountId)}</td>
                    <td style={{ padding: '12px 14px', color: 'var(--t2)', whiteSpace: 'nowrap' }}>{formatDate(order.date)}</td>
                    <td style={{ padding: '12px 14px', color: view === 'shipped' ? 'var(--t2)' : due.tone, whiteSpace: 'nowrap', fontWeight: view !== 'shipped' && due.tone !== 'var(--t2)' ? 600 : 400 }}>{view === 'shipped' ? formatDateTime(operations?.shippedAt ? new Date(operations.shippedAt) : null) : due.text}</td>
                    <td style={{ padding: '12px 14px', color: 'var(--t2)' }}>{logistic}{operations?.carrier ? <div style={{ fontSize: 11, color: 'var(--t3)' }}>{operations.carrier}</div> : null}</td>
                    <td style={{ padding: '12px 14px', color: 'var(--t2)' }}>{shipment}</td>
                    <td style={{ padding: '12px 14px', color: 'var(--t1)', minWidth: 220 }}>{order.items.map((item, i) => <div key={i} style={{ overflowWrap: 'anywhere' }}>{item.qty}× {item.name}{item.sku ? <span style={{ color: 'var(--t3)', fontSize: 11 }}> · {item.sku}</span> : null}</div>)}</td>
                    <td style={{ padding: '12px 14px' }}><StatusBadge status={order.status} /></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>}

      {totalPages > 1 && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
        <button onClick={() => setPage(Math.max(1, page - 1))} disabled={page === 1} style={{ ...btnSec, fontSize: 12, padding: '5px 12px', opacity: page === 1 ? 0.4 : 1 }}>Anterior</button>
        <span style={{ fontSize: 12, color: 'var(--t3)' }}>Página {page} de {totalPages} · {total.toLocaleString('pt-BR')} pedidos</span>
        <button onClick={() => setPage(Math.min(totalPages, page + 1))} disabled={page === totalPages} style={{ ...btnSec, fontSize: 12, padding: '5px 12px', opacity: page === totalPages ? 0.4 : 1 }}>Próxima</button>
      </div>}
    </div>
  )
}
