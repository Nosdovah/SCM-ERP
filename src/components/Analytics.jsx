import { useState, useEffect, useCallback } from 'react';
import { Activity, AlertTriangle, Package, RefreshCw, Radio, Coins, Boxes, Truck, Database, ShieldAlert } from 'lucide-react';
import { apiService } from '../services/apiService';
import { scrapMetrics, isLowStock, dataAccuracyPercent, parseAppTimestamp } from '../utils/kpiMath';
import { isLiveConnected, lastLiveEventAt } from '../services/live';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from 'recharts';

const formatIDR = (val) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(val || 0);
const fmtNum = (val, digits = 1) => (Number(val) || 0).toLocaleString('id-ID', { maximumFractionDigits: digits });
const num = (x) => Number(x) || 0;

// Accepts '96%', '1.2%', 0.96 or 96 and always returns a percent number (0-100).
const parsePct = (v) => {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const n = parseFloat(s.replace(/[^0-9.\-]/g, ''));
  if (isNaN(n)) return null;
  if (s.includes('%')) return n;
  if (n > 0 && n <= 1) return n * 100;
  return n;
};

const median = (arr) => {
  const a = (arr || []).filter((x) => x > 0).sort((p, q) => p - q);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

const avg = (arr) => {
  const a = (arr || []).filter((x) => x != null && !isNaN(x));
  return a.length ? a.reduce((p, q) => p + q, 0) / a.length : 0;
};

const toMs = (d) => (d ? new Date(d).getTime() : 0);
// Timestamp normalisation lives in utils/kpiMath.js (unit-tested): timezone-less
// API stamps are UTC wall clock, which is what makes OTD reproducible (F2).
const toAppMs = parseAppTimestamp;
const daysBetween = (a, b) => (a && b ? Math.max(0, (toMs(b) - toMs(a)) / 86400000) : 0);
// Sub-day lead times are the normal case in a warehouse, so print minutes under
// an hour instead of rounding 3 minutes down to "0 jam" (QA run 7 #6).
const formatLeadTime = (hours, days) => {
  if (hours == null) return days == null ? '—' : `${fmtNum(days)} hari`;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} menit`;
  if (hours < 24) return `${fmtNum(hours)} jam`;
  return `${fmtNum(days)} hari`;
};
const daysAgo = (d) => (d ? (Date.now() - toMs(d)) / 86400000 : 0);

const DONE_STATES = ['DELIVERED', 'COMPLETED', 'SHIPPED', 'CLOSED', 'INVOICED', 'FULFILLED'];
const PASS_STATES = ['PASSED', 'PASS', 'ACCEPTED', 'RELEASED'];
const REJECT_STATES = ['REJECTED', 'REJECT', 'FAILED', 'FAIL', 'QUARANTINE', 'RTV'];

// Master data has no reorder_point yet for every SKU. The fallback is a constant,
// so the card reports how many SKUs rely on it instead of pretending it is data
// (QA KPI K-07).
const DEFAULT_REORDER_POINT = 5;

const stateOf = (row) => String(row.status || row.disposition || row.result || row.decision || '').toUpperCase();

const LEVEL = {
  good: { label: 'Optimal', bg: '#dcfce7', fg: '#166534' },
  warn: { label: 'Monitor', bg: '#fef3c7', fg: '#92400e' },
  bad: { label: 'Action', bg: '#fee2e2', fg: '#991b1b' },
  info: { label: 'Info', bg: '#e0e7ff', fg: '#4338ca' },
  na: { label: 'n/a', bg: '#f3f4f6', fg: '#6b7280' },
};

function Badge({ level }) {
  const m = LEVEL[level] || LEVEL.info;
  return (
    <span style={{ backgroundColor: m.bg, color: m.fg, padding: '0.15rem 0.5rem', borderRadius: '1rem', fontSize: '0.7rem', fontWeight: '700', whiteSpace: 'nowrap' }}>
      {m.label}
    </span>
  );
}

function KpiCard({ title, value, sub, level = 'info', testId }) {
  return (
    <div id={testId} className="portlet" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.35rem', minWidth: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
        <div style={{ fontSize: '0.72rem', fontWeight: '600', color: 'var(--text-main)', lineHeight: '1.3' }}>{title}</div>
        <Badge level={level} />
      </div>
      <div style={{ fontSize: '1.4rem', fontWeight: '700', color: 'var(--primary-color)', lineHeight: '1.15', wordBreak: 'break-word' }}>{value}</div>
      {sub && <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', lineHeight: '1.35' }}>{sub}</div>}
    </div>
  );
}

function SectionHeader({ title, icon, note }) {
  return (
    <div style={{ marginBottom: '0.7rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.45rem' }}>
      <div style={{ fontSize: '1.05rem', fontWeight: '700', color: 'var(--primary-color)', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
        {icon}
        <span>{title}</span>
      </div>
      {note && <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>{note}</div>}
    </div>
  );
}

const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(215px, 1fr))', gap: '0.85rem', marginBottom: '1.75rem' };

export default function Analytics({ session, language }) {
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState(Date.now());
  const [sseConnected, setSseConnected] = useState(false);
  const [lastEventAt, setLastEventAt] = useState(null);
  const [now, setNow] = useState(Date.now());
  const [metrics, setMetrics] = useState(null);

  const userCompany = session?.user?.user_metadata?.company_name || 'DEFAULT';

  const fetchAnalyticsData = useCallback(async () => {
    // v2 REST API is the single source of truth (no direct Supabase access).
    const [products, balances, soRaw, dnRaw, poRaw, arRaw, apRaw, execRaw, pnlRaw, agingRaw,
      cogsRaw, workersRaw, qcRaw, vpRaw, suppliersRaw, serialsRaw, bomsRaw, picksRaw, packsRaw] = await Promise.all([
        apiService.masterData.getProducts(),
        apiService.inventory.getBalances(),
        apiService.outbound.getSalesOrders(),
        apiService.outbound.getDeliveryNotes(),
        apiService.scm.getPurchaseOrders(),
        apiService.finance.getARInvoices(),
        apiService.finance.getAPBills(),
        apiService.managerial.getExecutiveDashboard(),
        apiService.managerial.getPnl(),
        apiService.inventory.getAging(),
        apiService.finance.getCOGS(),
        apiService.managerial.getWorkerPerformance(),
        apiService.scm.getQCInspections(),
        apiService.scm.getVendorPrices(),
        apiService.masterData.getSuppliers(),
        apiService.inventory.getSerials(),
        apiService.assembly.getBOMs(),
        apiService.outbound.getPickTasks(),
        apiService.outbound.getPackTasks(),
      ]);

    const list = (x) => {
      if (Array.isArray(x)) return x;
      if (!x || typeof x !== 'object') return [];
      for (const key of ['items', 'data', 'rows', 'quotes', 'results', 'records', 'list', 'workers', 'by_day']) {
        if (Array.isArray(x[key])) return x[key];
      }
      return [];
    };
    const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});

    const prods = list(products);
    const sos = list(soRaw);
    const dns = list(dnRaw);
    const pos = list(poRaw);
    const ars = list(arRaw);
    const aps = list(apRaw);
    const qcs = list(qcRaw);
    const vps = list(vpRaw);
    const sups = list(suppliersRaw);
    const serials = list(serialsRaw);
    const boms = list(bomsRaw);
    const workers = list(workersRaw);
    const picks = list(picksRaw);
    const packs = list(packsRaw);
    const cogsRows = list(cogsRaw);
    const bal = obj(balances);
    const ex = obj(execRaw);
    const pnl = obj(pnlRaw);
    const aging = obj(agingRaw);

    const stockOf = (p) => num(p.stock ?? p.stock_on_hand ?? p.qty_on_hand);

    // ---------- 0. One snapshot for stock & cost ----------
    // Balances is the only endpoint that already returns per-SKU valuation, so it
    // is the canonical snapshot; master data only supplies flags (serial/assembly)
    // and the fallback stock. Everything derived from value below reads `merged`,
    // so the cards cannot contradict each other between two endpoints (QA K-01).
    const balRows = Array.isArray(bal.products) ? bal.products : [];
    const balBySku = new Map(balRows.map((r) => [r.sku, r]));
    const merged = prods.map((p) => {
      const b = balBySku.get(p.sku);
      return {
        ...p,
        stock: b ? num(b.stock_on_hand) : stockOf(p),
        cost_price: num(p.cost_price) || num(b?.cost_price),
        valuation: b ? (num(b.valuation) || num(b.cost_price) * num(b.stock_on_hand)) : num(p.cost_price) * stockOf(p),
      };
    });

    // ---------- 1. Inventory valuation (single source + drift detection) ----------
    const valuationBalances = num(bal.total_valuation) || merged.reduce((a, p) => a + num(p.valuation), 0);
    const valuationFromMaster = merged.reduce((a, p) => a + num(p.cost_price) * num(p.stock), 0);
    const valuationExec = num(ex.total_warehouse_valuation);
    const inventoryValue = valuationBalances || valuationFromMaster || valuationExec;

    // ---------- 2. Stock aging & idle capital ----------
    const buckets = aging.buckets || {};
    const bval = (k) => num(buckets[k]?.value ?? buckets[k]?.valuation ?? buckets[k]?.amount);
    const agingData = [
      { name: '0-30 hr', value: bval('0_30_days'), fill: '#10b981' },
      { name: '31-60 hr', value: bval('31_60_days'), fill: '#f59e0b' },
      { name: '61-90 hr', value: bval('61_90_days'), fill: '#fb923c' },
      { name: '91-180 hr', value: bval('91_180_days'), fill: '#ef4444' },
      { name: '>180 hr', value: bval('over_180_days'), fill: '#7f1d1d' },
    ];
    const agingTotal = agingData.reduce((a, d) => a + d.value, 0);
    const idleCapital = num(aging.idle_capital) || (bval('91_180_days') + bval('over_180_days'));
    const idleRatio = inventoryValue > 0 ? (idleCapital / inventoryValue) * 100 : 0;

    // Drift check across the four endpoints that report stock value. On a
    // multi-instance memory store they can disagree per request (QA K-01), so the
    // dashboard says so instead of showing three numbers as if they were one.
    const driftSources = [
      { label: 'inventory/balances', value: valuationBalances },
      { label: 'managerial/executive-dashboard', value: valuationExec },
      { label: 'master/products × stock', value: valuationFromMaster },
      { label: 'inventory/aging', value: agingTotal },
    ].filter((s) => s.value > 0);
    const maxV = driftSources.length ? Math.max(...driftSources.map((s) => s.value)) : 0;
    const minV = driftSources.length ? Math.min(...driftSources.map((s) => s.value)) : 0;
    const driftPct = maxV > 0 ? ((maxV - minV) / maxV) * 100 : 0;
    const hasDrift = driftSources.length > 1 && driftPct > 0.5;

    // ---------- 3. COGS / HPP & margin (riil, bukan hardcode 15%) ----------
    const cogsFromRows = cogsRows.reduce((a, r) => a + num(r.cogs ?? r.total_cogs ?? r.unit_cost), 0);
    const cogsTotal = num(pnl.cogs) || cogsFromRows;
    // Never fall back to SO totals: a confirmed order is not revenue (QA F1).
    const grossRevenue = num(pnl.gross_revenue);
    const grossProfit = num(pnl.gross_profit) || grossRevenue - cogsTotal;
    const grossMarginPct = grossRevenue > 0 ? (grossProfit / grossRevenue) * 100 : null;
    const netOperatingProfit = num(pnl.net_operating_profit) || grossProfit;

    const marginRows = cogsRows
      .map((r) => {
        const raw = r.margin_pct;
        let margin = null;
        if (raw != null) margin = parsePct(raw);
        else if (num(r.unit_price) > 0) margin = ((num(r.unit_price) - num(r.cost_price)) / num(r.unit_price)) * 100;
        return { sku: r.sku || r.product_sku || '-', margin, method: r.method || r.costing_method || '-' };
      })
      // A finished good still carrying HPP 0 would report a 100% margin and drag
      // the average up (QA F5): exclude uncosted products instead of averaging them.
      .filter((r) => r.margin != null && isFinite(r.margin) && num(r.cost_price) > 0);
    // finance/cogs does not always return per-SKU margin rows (fresh tenant), so
    // the average falls back to master cost vs price — still excluding HPP 0
    // products, which is what produced the misleading 100% in QA F5.
    const masterMargins = merged
      .filter((p) => num(p.cost_price) > 0 && num(p.unit_price) > 0)
      .map((p) => ({ sku: p.sku || '-', margin: ((num(p.unit_price) - num(p.cost_price)) / num(p.unit_price)) * 100, method: 'master cost vs price' }));
    const marginBasis = marginRows.length ? marginRows : masterMargins;
    const avgProductMargin = marginBasis.length ? avg(marginBasis.map((r) => r.margin)) : null;
    const worstMargins = marginBasis.slice().sort((a, b) => a.margin - b.margin).slice(0, 3);
    const marginBasisLabel = marginRows.length ? 'finance/cogs margin_pct' : 'HPP master vs harga jual';

    // P&L can be empty (no sales in the period). In that case the honest margin
    // to show is the per-product costed margin from finance/cogs, not 0%.
    const pnlHasRevenue = grossRevenue > 0;
    const marginShown = pnlHasRevenue ? grossMarginPct : avgProductMargin;

    // ---------- 4. Stock turnover ----------
    const turnoverRatio = inventoryValue > 0 ? (cogsTotal * 52) / inventoryValue : 0;

    // ---------- 5. Reorder watch ----------
    const thresholdOf = (p) => num(p.reorder_point) || num(p.min_stock) || DEFAULT_REORDER_POINT;
    const defaultThresholdSkus = merged.filter((p) => !(num(p.reorder_point) || num(p.min_stock))).length;
    // Inclusive on purpose: stock sitting exactly on the reorder point already
    // has to be reordered, and the list of SKUs at `<=` was one longer than the
    // card (QA Analytics F3). Every "low stock" figure uses this rule now.
    const lowStock = merged.filter((p) => isLowStock(p, thresholdOf(p)));
    const reorderValue = lowStock.reduce((a, p) => a + Math.max(0, thresholdOf(p) - p.stock) * num(p.cost_price), 0);

    // ---------- 6. Serial traceability (units, not SKUs) ----------
    const serialProducts = merged.filter((p) => p.is_serial || p.track_serial);
    // Only serials still on hand count against stock: shipped units keep their
    // SN record, and counting them made coverage read 200% (capped to 100%).
    const inStockSerial = (s) => !s.status || /IN_STOCK|AVAILABLE|RECEIVED/i.test(String(s.status));
    const serialRows = serials.filter(inStockSerial);
    const serialSet = new Set(serialRows.map((s) => s.serial_no || s.serial || s.sn).filter(Boolean));
    const serialShipped = serials.length - serialRows.length;
    const serialStockTotal = serialProducts.reduce((a, p) => a + num(p.stock), 0);
    const serialCoverage = serialStockTotal > 0 ? Math.min(100, (serialSet.size / serialStockTotal) * 100) : null;

    // ---------- 7. SCM: vendor spread, supplier performance, QC ----------
    const priceBySku = new Map();
    // Orphan quotes (SKU deleted, quote row left behind) inflated "quote savings"
    // with products nobody can buy (QA F4), so the card only counts live SKUs.
    const liveSkus = new Set(merged.map((p) => p.sku).filter(Boolean));
    const orphanQuotes = vps.filter((v) => (v.sku || v.product_sku) && !liveSkus.has(v.sku || v.product_sku)).length;
    vps.forEach((v) => {
      const sku = v.sku || v.product_sku || 'ALL';
      if (sku !== 'ALL' && !liveSkus.has(sku)) return;
      const price = num(v.price ?? v.unit_price ?? v.quoted_price);
      if (!price) return;
      const arr = priceBySku.get(sku) || [];
      arr.push(price);
      priceBySku.set(sku, arr);
    });
    let vendorSavings = 0;
    priceBySku.forEach((prices) => {
      if (prices.length < 2) return;
      vendorSavings += avg(prices) - Math.min(...prices);
    });
    const vendorSkuCount = priceBySku.size;
    const competitiveSkus = [...priceBySku.values()].filter((prices) => prices.length >= 2).length;

    const leadTimes = sups.map((s) => num(s.lead_time_days)).filter((v) => v > 0);
    const onTimeRates = sups.map((s) => parsePct(s.on_time_rate)).filter((v) => v != null);
    const supplierLeadTime = avg(leadTimes);
    const supplierOnTime = avg(onTimeRates);

    const qcPassed = qcs.filter((r) => PASS_STATES.includes(stateOf(r))).length;
    const qcRejected = qcs.filter((r) => REJECT_STATES.includes(stateOf(r))).length;
    const qcDecided = qcPassed + qcRejected;
    const qcPending = qcs.length - qcDecided;
    // With zero decided inspections a "0%" reject rate is not a measurement —
    // it is an empty denominator that QA reads as "always 0%" (F2).
    const qcPassRate = qcDecided ? (qcPassed / qcDecided) * 100 : null;
    const qcRejectRate = qcDecided ? (qcRejected / qcDecided) * 100 : null;

    const openPOs = pos.filter((p) => !['RECEIVED', 'CLOSED', 'CANCELLED', 'COMPLETED'].includes(String(p.status || '').toUpperCase()));
    // Server-side total is authoritative; the item roll-up is only a fallback
    // for rows created before the fix (QA 2.1: a PO without total_amount read 0).
    const poValue = (p) => {
      const direct = num(p.total ?? p.total_amount ?? p.amount);
      if (direct) return direct;
      return (p.items || []).reduce((a, l) => a + num(l.qty) * num(l.unit_price ?? l.price ?? l.unit_cost), 0);
    };
    const activeCapEx = openPOs.reduce((a, p) => a + poValue(p), 0);

    // ---------- 8. BOM & assembly ----------
    // Real roll-up: components × cost_price × (1 + scrap_pct) + labor + overhead.
    // The old card averaged cost_price of three products and called it a roll-up
    // (QA K-03) — it under-reported the flagship build by ~2.6jt/unit.
    const costBySku = new Map(merged.map((p) => [p.sku, num(p.cost_price)]));
    const rollups = boms.map((b) => {
      const comps = b.components || b.items || [];
      if (!comps.length) return null;
      const material = comps.reduce((a, c) => {
        const sku = c.component_sku || c.sku;
        const unitCost = num(c.cost_price) || costBySku.get(sku) || 0;
        const qty = num(c.qty ?? c.qty_required);
        const scrap = num(c.scrap_pct);
        return a + unitCost * qty * (1 + scrap / 100);
      }, 0);
      return {
        sku: b.target_sku || b.target_product_sku || b.sku || '-',
        name: b.name || b.target_sku,
        total: material + num(b.labor_cost) + num(b.overhead_cost),
        components: comps.length,
      };
    }).filter((r) => r && r.total > 0);
    const assemblyCost = rollups.length ? avg(rollups.map((r) => r.total)) : null;
    const assemblyMin = rollups.length ? Math.min(...rollups.map((r) => r.total)) : null;
    const assemblyMax = rollups.length ? Math.max(...rollups.map((r) => r.total)) : null;

    // Scrap is stored per component as scrap_pct — the old code read scrap_qty /
    // waste_qty, which do not exist, so it always reported 0% (QA K-09).
    // Weighted percentage; the helper is unit-tested because the card used to
    // print the raw ratio (0,11% instead of 10,94%) — QA Analytics F1.
    const scrap = scrapMetrics(boms);
    const scrapPct = scrap.pct;
    const scrapQty = scrap.qty;
    const requiredQty = scrap.requiredQty;
    const scrapComponents = scrap.components;
    const scrapComponentTotal = scrap.componentTotal;

    // ---------- 9. Outbound lead time & service level ----------
    const soById = new Map(sos.map((s) => [s.id, s]));
    const soByNo = new Map(sos.map((s) => [s.so_number, s]));
    const leadDays = [];
    const leadHours = [];
    // Order-to-Delivery is measured per DELIVERED note (SO dibuat → SJ delivered).
    // A DRAFT note has not been delivered, and counting it made "2 SO → 1 SJ"
    // read like every SO had shipped (QA R4).
    let otdSkipped = 0;
    let otdDateOnly = 0;
    const leadDateDays = [];
    dns.forEach((dn) => {
      if (String(dn.status || '').toUpperCase() !== 'DELIVERED') return;
      const so = soById.get(dn.so_id) || soByNo.get(dn.so_number);
      // Older rows only carry order_date / sj_date, so fall back to those before
      // giving up on the measurement entirely.
      const rawStart = so?.created_at || so?.order_date || so?.so_date || dn.so_date || dn.created_at;
      const end = dn.delivered_at || dn.shipped_at || dn.created_at;
      // A backfilled created_at is 00:00 of the known date: it cannot support an
      // hour-level duration, so those pairs are measured in calendar days and the
      // card says so instead of printing an invented number of hours (F2).
      const dateOnlyStart = !rawStart || so?.created_at_backfilled === true || /^\d{4}-\d{2}-\d{2}$/.test(String(rawStart).trim());
      const startDay = String(rawStart || '').slice(0, 10);
      const endDay = String(end || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(startDay) && /^\d{4}-\d{2}-\d{2}$/.test(endDay)) {
        const dayDelta = (Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / 86400000;
        if (dayDelta >= 0) leadDateDays.push(dayDelta);
      }
      if (dateOnlyStart) { otdDateOnly += 1; return; }
      const startMs = toAppMs(rawStart);
      const endMs = toAppMs(end);
      if (startMs == null || endMs == null) { otdSkipped += 1; return; }
      const deltaMs = endMs - startMs;
      // Some stamps are stored to the minute, so a delivery can look a few
      // seconds "earlier" than the order. Anything up to a minute is truncation,
      // a larger negative gap is a legacy data defect and is skipped, not clamped.
      if (deltaMs < -60000) { otdSkipped += 1; return; }
      const hours = Math.max(0, deltaMs) / 3600000;
      leadDays.push(hours / 24);
      leadHours.push(hours);
    });
    // No delivered note means no lead time: dividing zero was rendered as
    // "0 hari · Optimal" (QA F6). Null renders as n/a instead.
    // Days alone collapse same-day shipments to "0 hari" and lose the signal
    // (QA run 7 #6): keep the hour-level median so the card can show jam.
    // Fallback for tenants whose delivery notes carry no usable timestamp: use the
    // SO's own delivered_at, with the same date-only rule.
    const soFallback = (leadHours.length || leadDateDays.length) ? [] : sos.filter((s) => s.delivered_at || s.completed_at);
    const fallbackHours = [];
    const fallbackDays = [];
    soFallback.forEach((s) => {
      const start = s.created_at;
      const end = s.delivered_at || s.completed_at;
      const startDay = String(start || s.order_date || '').slice(0, 10);
      const endDay = String(end || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(startDay) && /^\d{4}-\d{2}-\d{2}$/.test(endDay)) {
        fallbackDays.push((Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / 86400000);
      }
      const dateOnly = !start || s.created_at_backfilled === true || /^\d{4}-\d{2}-\d{2}$/.test(String(start).trim());
      if (dateOnly) return;
      const ms = toAppMs(end) - toAppMs(start);
      if (Number.isFinite(ms) && ms >= -60000) fallbackHours.push(Math.max(0, ms) / 3600000);
    });
    const hoursAll = leadHours.concat(fallbackHours);
    const daysAll = leadDateDays.concat(fallbackDays);
    // Hours are only reported when at least one pair has real timestamps on both
    // ends; otherwise the card reports calendar days and says so.
    const orderToDeliveryHours = hoursAll.length ? median(hoursAll) : null;
    const orderToDelivery = hoursAll.length ? median(hoursAll) / 24 : (daysAll.length ? median(daysAll) : null);
    const otdDateBasis = hoursAll.length === 0 && daysAll.length > 0;
    const otdPairs = hoursAll.length || daysAll.length;

    // Fulfilment is measured on delivery notes, never on the SO status: an SO
    // can be flipped to COMPLETED with nothing shipped, which reported 100%
    // fulfilment without goods leaving the warehouse (QA 2.5).
    const deliveredKeys = new Set(
      dns
        .filter((d) => String(d.status || '').toUpperCase() === 'DELIVERED')
        .flatMap((d) => [d.so_id, d.so_number].filter(Boolean))
    );
    const deliveredSOs = sos.filter((s) => deliveredKeys.has(s.id) || deliveredKeys.has(s.so_number)).length;
    const otrRate = sos.length ? (deliveredSOs / sos.length) * 100 : 0;
    const perfectOrderRate = (deliveredSOs > 0 && qcDecided && orderToDelivery != null)
      ? Math.round((otrRate / 100) * (qcPassRate / 100) * 1000) / 10
      : null;

    // ---------- 10. Picking / packing productivity ----------
    // worker-performance aggregates pick_tasks + pack_tasks + completed assembly
    // orders per operator; counting only worker_activities showed no workers at
    // all while pick/pack rows existed (QA 3.3).
    const workerKeys = new Set(workers.map((w) => w.worker_name || w.worker_id || w.staff_name).filter(Boolean));
    const taskCount = workers.reduce((a, w) => a + num(w.tasks_done ?? w.tasks ?? w.task_count), 0);
    const pickedTotal = workers.reduce((a, w) => a + num(w.picked_qty), 0);
    const packsTotal = workers.reduce((a, w) => a + num(w.packed_boxes), 0);
    const pickPackTasks = picks.length + packs.length;
    const productivity = workerKeys.size ? taskCount / workerKeys.size : null;

    // ---------- 11. AR / AP ----------
    const arDays = ars.map((r) => num(r.days_outstanding ?? r.age_days) || daysAgo(r.issue_date || r.created_at));
    const apDays = aps.map((r) => num(r.days_outstanding ?? r.age_days) || daysAgo(r.bill_date || r.created_at));
    const dso = Math.round(avg(arDays));
    const dpo = Math.round(avg(apDays));
    const overdueAR = ars.filter((r) => (num(r.days_outstanding ?? r.age_days) || 0) > 30);
    const overdueARValue = overdueAR.reduce((a, r) => a + num(r.balance ?? r.outstanding ?? r.total), 0);

    // ---------- 12. Master data accuracy ----------
    // Zero cost/price counts as incomplete (QA Analytics F4).
    const dataAccuracy = dataAccuracyPercent(merged);
    const missingSerialFlag = merged.filter((p) => !('is_serial' in p)).length;

    setMetrics({
      inventoryValue, agingData, agingTotal, idleCapital, idleRatio,
      driftSources, driftPct, hasDrift,
      cogsTotal, grossRevenue, grossProfit, grossMarginPct, netOperatingProfit,
      unbilledRevenue: num(pnl.unbilled_revenue), revenueBasis: pnl.revenue_basis || null, marginBasisLabel,
      avgProductMargin, worstMargins, turnoverRatio, pnlHasRevenue, marginShown,
      lowStockCount: lowStock.length,
      zeroStockCount: lowStock.filter((p) => num(p.stock) === 0).length, lowStockSkus: lowStock.slice(0, 5).map((p) => p.sku || p.name),
      reorderValue, defaultThresholdSkus, productCount: merged.length,
      serialCoverage, serialCount: serialSet.size, serialProductCount: serialProducts.length, serialStockTotal, serialShipped,
      vendorSavings, vendorSkus: vendorSkuCount, competitiveSkus,
      supplierLeadTime, supplierOnTime, supplierCount: sups.length,
      qcInspections: qcs.length, qcPassRate, qcRejectRate, qcPending,
      orphanQuotes,
      openPOs: openPOs.length, activeCapEx,
      assemblyCount: rollups.length, assemblyCost, assemblyMin, assemblyMax, assemblySkus: rollups.map((r) => r.sku),
      scrapPct, scrapQty, scrapComponents, scrapComponentTotal, requiredQty,
      orderToDelivery,
      orderToDeliveryHours, otdPairs, otdSkipped, otdDateBasis, otdDateOnly, otrRate, perfectOrderRate, soCount: sos.length, dnCount: dns.length,
      productivity, workerCount: workerKeys.size, pickPackTasks, pickedTotal, packsTotal, deliveredSOs,
      dso, dpo, overdueARCount: overdueAR.length, overdueARValue, arCount: ars.length, apCount: aps.length,
      dataAccuracy, missingSerialFlag,
    });
    setLastUpdated(Date.now());
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        await fetchAnalyticsData();
      } catch (err) {
        if (!cancelled) console.error('Analytics fetch failed', err);
      }
    };
    run();
    // Fallback polling keeps the board live even when the SSE stream drops.
    const iv = setInterval(run, 30000);
    const onLive = (e) => {
      setSseConnected(true);
      setLastEventAt(e?.detail?.at || Date.now());
      fetchAnalyticsData().catch(() => {});
    };
    const onLiveStatus = (e) => {
      setSseConnected(!!e.detail?.connected);
    };
    setSseConnected(isLiveConnected());
    setLastEventAt(lastLiveEventAt());
    window.addEventListener('moai:live-change', onLive);
    window.addEventListener('moai:live-status', onLiveStatus);
    return () => {
      cancelled = true;
      clearInterval(iv);
      window.removeEventListener('moai:live-change', onLive);
      window.removeEventListener('moai:live-status', onLiveStatus);
    };
  }, [fetchAnalyticsData]);

  // Ticks so "event Ns lalu" stays accurate without re-fetching.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (loading || !metrics) {
    return <div style={{ textAlign: 'center', padding: '4rem', color: 'var(--text-muted)' }}>Menghitung KPI real-time...</div>;
  }

  const m = metrics;
  const slowDeadValue = (m.agingData[1]?.value || 0) + (m.agingData[2]?.value || 0) + (m.agingData[3]?.value || 0) + (m.agingData[4]?.value || 0);

  // Badge only claims "live" when a real collection event arrived recently.
  const secsSinceEvent = lastEventAt ? Math.max(0, Math.floor((now - lastEventAt) / 1000)) : null;
  const sseLive = sseConnected && secsSinceEvent != null && secsSinceEvent <= 120;
  const sseLabel = sseLive
    ? `SSE live — event ${secsSinceEvent}s lalu`
    : sseConnected
      ? 'SSE terhubung — belum ada event (polling 30s)'
      : 'SSE reconnect — polling 30s';

  const sections = [
    {
      key: 'exec',
      title: 'Executive KPIs',
      icon: <Activity size={17} color="#4338ca" />,
      note: 'Nilai gudang, profitabilitas, kecepatan fulfillment',
      cards: [
        { title: 'Warehouse Valuation', value: formatIDR(m.inventoryValue), sub: `Σ nilai stok /inventory/balances — ${m.productCount} SKU`, level: 'info' },
        {
          title: 'Gross Margin per Produk',
          value: m.marginShown == null ? '—' : `${fmtNum(m.marginShown)}%`,
          sub: m.pnlHasRevenue
            ? 'Gross profit ÷ revenue (P&L — hanya barang yang sudah dikirim)'
            : `Rata-rata margin produk ber-HPP — ${m.marginBasisLabel}`, 
          level: m.marginShown == null ? 'na' : (m.marginShown >= 25 ? 'good' : m.marginShown >= 15 ? 'warn' : 'bad'),
        },
        {
          title: 'Gross Profit',
          value: m.pnlHasRevenue ? formatIDR(m.grossProfit) : '—',
          sub: m.pnlHasRevenue
            ? `managerial/pnl — pendapatan dari SJ DELIVERED${m.unbilledRevenue ? ` · ${formatIDR(m.unbilledRevenue)} SJ terkirim belum delivered` : ''}`
            : 'pnl.gross_revenue = 0 (belum ada pengiriman periode ini)',
          level: m.pnlHasRevenue ? 'info' : 'na',
        },
        { title: 'Net Operating Profit', value: m.pnlHasRevenue ? formatIDR(m.netOperatingProfit) : '—', sub: m.pnlHasRevenue ? 'managerial/pnl.net_operating_profit' : 'Butuh revenue/opex untuk menghitung NOP', level: m.pnlHasRevenue ? (m.netOperatingProfit >= 0 ? 'good' : 'bad') : 'na' },
        { title: 'Picking/Packing Productivity', value: m.workerCount && m.productivity != null ? `${fmtNum(m.productivity)} task/pekerja` : '—', sub: m.workerCount ? `managerial/worker-performance — ${m.workerCount} pekerja · ${fmtNum(m.pickedTotal)} unit dipick · ${fmtNum(m.packsTotal)} box dipack` : 'Belum ada pick/pack task dengan operator', level: m.workerCount && m.productivity != null ? (m.productivity >= 20 ? 'good' : 'warn') : 'na' },
      ],
    },
    {
      key: 'inventory',
      title: 'Inventory / WMS',
      icon: <Boxes size={17} color="#4338ca" />,
      note: 'Perputaran modal, dead stock, traceability per unit',
      cards: [
        { title: 'Stock Turnover', value: m.cogsTotal > 0 ? `${fmtNum(m.turnoverRatio, 2)}x/th` : '—', sub: m.cogsTotal > 0 ? 'COGS ÷ stok rata-rata (run-rate 52 minggu)' : 'COGS 0 — belum ada pengeluaran barang (GI)', level: m.cogsTotal > 0 ? (m.turnoverRatio >= 8 ? 'good' : m.turnoverRatio >= 4 ? 'warn' : 'bad') : 'na' },
        { title: 'Idle Capital (>90 hari)', value: formatIDR(m.idleCapital), sub: `inventory/aging.idle_capital — ${fmtNum(m.idleRatio)}% dari nilai gudang`, level: m.idleRatio <= 5 ? 'good' : m.idleRatio <= 10 ? 'warn' : 'bad' },
        { title: 'Slow / Dead Stock', value: formatIDR(slowDeadValue), sub: `Bucket 31+ hari (total aging ${formatIDR(m.agingTotal)})`, level: m.agingTotal > 0 ? 'warn' : 'na' },
        {
          title: 'Serial Traceability',
          value: m.serialCoverage == null ? '—' : `${fmtNum(m.serialCoverage)}%`,
          sub: m.serialCoverage == null
            ? 'Tidak ada stok produk serial'
            : `${m.serialCount} SN in-stock ÷ ${m.serialStockTotal} unit stok (${m.serialProductCount} SKU serial${m.serialShipped ? `, ${m.serialShipped} SN terkirim` : ''})`,
          level: m.serialCoverage == null ? 'na' : (m.serialCoverage >= 95 ? 'good' : m.serialCoverage >= 70 ? 'warn' : 'bad'),
        },
      ],
      extra: (
        <div className="portlet" style={{ padding: '1.1rem', marginBottom: '1.75rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.6rem' }}>
            <div style={{ fontWeight: '600', fontSize: '0.85rem', color: 'var(--text-main)' }}>Stock Aging (Rp per bucket)</div>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>idle capital: {formatIDR(m.idleCapital)}</div>
          </div>
          <div style={{ height: '220px', width: '100%' }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={m.agingData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fontSize: 10 }} />
                <YAxis tickFormatter={(v) => new Intl.NumberFormat('id-ID', { notation: 'compact' }).format(v)} axisLine={false} tickLine={false} tick={{ fontSize: 10 }} />
                <Tooltip formatter={(v) => [formatIDR(v), 'Nilai stok']} />
                <Bar dataKey="value" radius={[4, 4, 0, 0]}>
                  {m.agingData.map((entry, i) => <Cell key={`aging-${i}`} fill={entry.fill} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      ),
    },
    {
      key: 'scm',
      title: 'SCM / QC Gate',
      icon: <AlertTriangle size={17} color="#4338ca" />,
      note: 'Pengadaan: reorder, harga vendor, kualitas barang masuk',
      cards: [
        { testId: 'kpi-low-stock', title: 'Low Stock / Reorder', value: m.productCount ? `${m.lowStockCount} SKU` : '—',          sub: m.lowStockSkus.length
            ? `Contoh: ${m.lowStockSkus.join(', ')}${m.zeroStockCount ? ` · ${m.zeroStockCount} SKU stok 0 (habis dipakai produksi)` : ''}`
            : 'Tidak ada SKU di bawah ambang reorder', level: m.productCount ? (m.lowStockCount === 0 ? 'good' : m.lowStockCount <= 3 ? 'warn' : 'bad') : 'na' },
        {
          title: 'Nilai Reorder (est.)',
          value: formatIDR(m.reorderValue),
          sub: `Σ (ambang − stok) × cost_price${m.defaultThresholdSkus ? ` · ${m.defaultThresholdSkus}/${m.productCount} SKU pakai ambang default ${DEFAULT_REORDER_POINT}` : ' · ambang dari reorder_point'}`,
          level: 'info',
        },
        {
          title: 'Vendor Best-Quote Savings',
          value: m.vendorSkus ? formatIDR(m.vendorSavings) : '—',
          sub: m.vendorSkus
            ? `Rp/unit vs rata-rata quote · ${m.competitiveSkus} dari ${m.vendorSkus} SKU punya ≥2 quote${m.orphanQuotes ? ` · ${m.orphanQuotes} quote yatim diabaikan` : ''}`
            : (m.orphanQuotes ? `${m.orphanQuotes} quote menunjuk SKU yang sudah dihapus` : 'scm/vendor-prices belum punya quote per SKU'),
          level: m.vendorSkus ? 'good' : 'na',
        },
        { title: 'Supplier Lead Time', value: m.supplierCount ? `${fmtNum(m.supplierLeadTime)} hari` : '—', sub: `master/suppliers — ${m.supplierCount} supplier`, level: m.supplierCount ? (m.supplierLeadTime <= 7 ? 'good' : m.supplierLeadTime <= 14 ? 'warn' : 'bad') : 'na' },
        { title: 'Supplier On-Time Rate', value: m.supplierOnTime ? `${fmtNum(m.supplierOnTime)}%` : '—', sub: m.supplierOnTime ? 'Rata-rata on_time_rate supplier' : 'Belum ada on_time_rate terisi', level: m.supplierOnTime ? (m.supplierOnTime >= 95 ? 'good' : m.supplierOnTime >= 85 ? 'warn' : 'bad') : 'na' },
        {
          title: 'QC Reject Rate',
          value: m.qcRejectRate == null ? '—' : `${fmtNum(m.qcRejectRate)}%`,
          sub: m.qcInspections === 0
            ? 'Belum ada inspeksi QC'
            : (m.qcRejectRate == null
              ? `${m.qcInspections} inspeksi — ${m.qcPending} masih PENDING, belum ada keputusan`
              : `${m.qcInspections} inspeksi — pass ${fmtNum(m.qcPassRate)}% · ${m.qcPending} pending`),
          level: m.qcRejectRate == null ? 'na' : (m.qcRejectRate <= 2 ? 'good' : m.qcRejectRate <= 5 ? 'warn' : 'bad'),
        },
        { title: 'Active PO (CapEx)', value: formatIDR(m.activeCapEx), sub: `${m.openPOs} PO open / in-transit`, level: 'info' },
      ],
    },
    {
      key: 'bom',
      title: 'BOM & Assembly',
      icon: <Package size={17} color="#4338ca" />,
      note: 'HPP perakitan dari roll-up BOM nyata & pemborosan',
      cards: [
        {
          title: 'Assembly COGS (BOM Rollup)',
          value: m.assemblyCost == null ? '—' : `${formatIDR(m.assemblyCost)}/unit`,
          sub: m.assemblyCost == null
            ? 'Belum ada BOM dengan komponen + labor/overhead'
            : `Roll-up ${m.assemblyCount} BOM: komponen×cost + labor + overhead (${formatIDR(m.assemblyMin)}–${formatIDR(m.assemblyMax)})`,
          level: m.assemblyCost == null ? 'na' : 'info',
        },
        {
          testId: 'kpi-scrap',
          title: 'Scrap / First-Pass Yield',
          value: m.scrapPct == null ? '—' : `${fmtNum(m.scrapPct, 2)}%`,
          sub: m.scrapPct == null
            ? 'Belum ada komponen BOM'
            : m.scrapComponents === 0
              ? `Σ(qty × scrap_pct) ÷ Σ qty · 0 dari ${m.scrapComponentTotal} komponen punya scrap_pct > 0`
              : `Σ(qty × scrap_pct) ÷ Σ qty · ${m.scrapComponents}/${m.scrapComponentTotal} komponen ber-scrap`,
          level: m.scrapPct == null ? 'na' : (m.scrapComponents === 0 ? 'warn' : m.scrapPct <= 2 ? 'good' : m.scrapPct <= 5 ? 'warn' : 'bad'),
        },
      ],
    },
    {
      key: 'outbound',
      title: 'Outbound / Surat Jalan',
      icon: <Truck size={17} color="#4338ca" />,
      note: 'Kecepatan kirim & akurasi pesanan',
      cards: [
        {
          testId: 'kpi-otd',
          title: 'Order-to-Delivery',
          // Date-only history cannot support a lead time: showing "0 hari · Optimal"
          // claimed a measured result that the data does not contain (QA Analytics
          // retest F2). The card reports n/a and explains the gap instead.
          value: m.orderToDeliveryHours == null ? '—' : formatLeadTime(m.orderToDeliveryHours, m.orderToDelivery),
          sub: m.dnCount === 0
            ? `${m.soCount} SO, belum ada surat jalan — lead time belum terukur`
            : (m.otdDateBasis
              ? `Data historis tanpa jam: ${m.otdPairs} pasangan hanya punya tanggal (median ${fmtNum(m.orderToDelivery)} hari) — lead time tidak ditampilkan${m.otdSkipped ? ` · ${m.otdSkipped} dilewati` : ''}`
              : `Median SO dibuat → SJ DELIVERED · ${m.otdPairs} pasangan dari ${m.dnCount} SJ (${m.soCount} SO)${m.otdDateOnly ? ` · ${m.otdDateOnly} pasangan hanya punya tanggal` : ''}${m.otdSkipped ? ` · ${m.otdSkipped} dilewati karena tanggal tidak konsisten` : ''}${m.orderToDeliveryHours != null && m.orderToDeliveryHours < 24 ? ' · diukur dalam menit/jam' : ''}`),
          level: m.orderToDeliveryHours == null ? 'na' : (m.orderToDelivery <= 3 ? 'good' : m.orderToDelivery <= 7 ? 'warn' : 'bad'),
        },
        { title: 'Order Fulfillment Rate', value: m.soCount ? `${fmtNum(m.otrRate)}%` : '—', sub: m.soCount ? `${m.deliveredSOs} dari ${m.soCount} SO punya SJ DELIVERED (bukan status SO)` : 'Belum ada sales order', level: m.soCount ? (m.otrRate >= 96 ? 'good' : m.otrRate >= 85 ? 'warn' : 'bad') : 'na' },
        {
          title: 'Perfect Order Rate',
          value: m.perfectOrderRate == null ? '—' : `${fmtNum(m.perfectOrderRate)}%`,
          sub: m.perfectOrderRate == null ? 'Butuh SO terkirim + inspeksi QC yang sudah diputuskan' : 'Composite: fulfillment × QC pass',
          level: m.perfectOrderRate == null ? 'na' : (m.perfectOrderRate >= 95 ? 'good' : m.perfectOrderRate >= 90 ? 'warn' : 'bad'),
        },
      ],
    },
    {
      key: 'finance',
      title: 'Finance & COGS',
      icon: <Coins size={17} color="#4338ca" />,
      note: 'HPP, margin per produk, likuiditas',
      cards: [
        { title: 'COGS / HPP', value: formatIDR(m.cogsTotal), sub: 'Inventory movements (GI × unit_cost) → pnl.cogs', level: 'info' },
        { title: 'Avg Margin per Produk', value: m.avgProductMargin ? `${fmtNum(m.avgProductMargin)}%` : '—', sub: m.worstMargins.length ? `Terendah: ${m.worstMargins.map((w) => `${w.sku} ${fmtNum(w.margin)}%`).join(', ')}` : 'finance/cogs belum mengembalikan baris margin', level: m.avgProductMargin ? (m.avgProductMargin >= 25 ? 'good' : m.avgProductMargin >= 15 ? 'warn' : 'bad') : 'na' },
        { title: 'Gross Margin % (P&L)', value: m.pnlHasRevenue ? `${fmtNum(m.grossMarginPct)}%` : '—', sub: m.pnlHasRevenue ? 'Gross profit ÷ gross revenue' : 'P&L belum ada penjualan — lihat margin per produk di atas', level: m.pnlHasRevenue ? (m.grossMarginPct >= 25 ? 'good' : m.grossMarginPct >= 15 ? 'warn' : 'bad') : 'na' },
        { title: 'DSO (AR)', value: m.arCount ? `${m.dso} hari` : '—', sub: m.arCount ? `${m.arCount} invoice — ${m.overdueARCount} lewat 30 hari (${formatIDR(m.overdueARValue)})` : 'Belum ada AR invoice', level: m.arCount ? (m.dso <= 45 ? 'good' : m.dso <= 60 ? 'warn' : 'bad') : 'na' },
        { title: 'DPO (AP)', value: m.apCount ? `${m.dpo} hari` : '—', sub: m.apCount ? `${m.apCount} bill — makin panjang makin baik untuk cash` : 'Belum ada AP bill', level: m.apCount ? (m.dpo >= 30 ? 'good' : 'warn') : 'na' },
      ],
    },
    {
      key: 'master',
      title: 'Master Data',
      icon: <Database size={17} color="#4338ca" />,
      note: 'Kualitas data yang menopang semua KPI di atas',
      cards: [
        { testId: 'kpi-data-accuracy', title: 'Data Accuracy', value: m.productCount ? `${fmtNum(m.dataAccuracy)}%` : '—', sub: `${m.productCount} produk — sku/name/uom/category terisi dan cost/price > 0`, level: m.productCount ? (m.dataAccuracy >= 95 ? 'good' : m.dataAccuracy >= 80 ? 'warn' : 'bad') : 'na' },
        { title: 'Serial Flag Coverage', value: m.productCount ? `${fmtNum(((m.productCount - m.missingSerialFlag) / m.productCount) * 100)}%` : '—', sub: `${m.missingSerialFlag} produk tanpa flag is_serial`, level: m.productCount ? (m.missingSerialFlag === 0 ? 'good' : 'warn') : 'na' },
      ],
    },
  ];

  // Count is derived from the rendered structure — never a hardcoded constant
  // (QA KPI K-02 reported 31 cards while the header claimed 21).
  const kpiCount = sections.reduce((a, s) => a + s.cards.length, 0);
  // The aging block is a chart, not a card: the badge said "28 KPI" while 29
  // blocks rendered (QA Analytics retest, INFO).
  const chartCount = sections.filter((s) => s.extra).length;
  const kpiLabel = chartCount ? `${kpiCount} KPI + ${chartCount} grafik` : `${kpiCount} KPI`;

  return (
    <div className="animate-fade-in" style={{ padding: '1.75rem', maxWidth: '1500px', margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem', marginBottom: '1rem' }}>
        <div>
          <h2 style={{ fontSize: '1.4rem', fontWeight: '700', color: 'var(--primary-color)' }}>Real-Time KPI Dashboard (v2.0)</h2>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            {kpiLabel} SCM-ERP &mdash; dihitung dari endpoint v2, jumlah kartu dihitung otomatis
          </p>
        </div>
        <div style={{ backgroundColor: '#e0e7ff', color: '#4338ca', padding: '0.45rem 0.9rem', borderRadius: '2rem', fontSize: '0.8rem', fontWeight: '600' }}>
          Data mapped for {userCompany}
        </div>
      </div>

      {m.hasDrift && (
        <div id="kpi-drift-warning" style={{ display: 'flex', gap: '0.6rem', alignItems: 'flex-start', backgroundColor: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '0.7rem 0.9rem', borderRadius: '0.6rem', fontSize: '0.78rem', marginBottom: '1rem' }}>
          <ShieldAlert size={16} style={{ marginTop: '0.1rem', flexShrink: 0 }} />
          <div>
            <strong>Sumber data tidak konsisten (selisih {fmtNum(m.driftPct, 2)}%)</strong>
            <div style={{ marginTop: '0.2rem' }}>
              {m.driftSources.map((s) => `${s.label}: ${formatIDR(s.value)}`).join(' · ')}
            </div>
            <div style={{ marginTop: '0.2rem' }}>
              Penyebabnya store tanpa persistensi tunggal (instance serverless berbeda). Kartu di bawah memakai satu snapshot
              (<code>inventory/balances</code>), tapi angka antar halaman bisa berbeda sampai DATABASE_URL/Supabase aktif.
            </div>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center', marginBottom: '1.5rem' }}>
        <div
          id="sse-badge"
          title={sseConnected ? 'Kanal SSE terbuka. Status live hanya jika event data benar-benar diterima.' : 'Kanal SSE tertutup'}
          style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', backgroundColor: sseLive ? '#dcfce7' : '#fef3c7', color: sseLive ? '#166534' : '#92400e', padding: '0.45rem 0.85rem', borderRadius: '0.6rem', fontSize: '0.8rem', fontWeight: '700' }}
        >
          <Radio size={16} />
          {sseLabel}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', backgroundColor: '#eff6ff', color: '#1d4ed8', padding: '0.45rem 0.85rem', borderRadius: '0.6rem', fontSize: '0.8rem', fontWeight: '600' }}>
          <Activity size={16} />
          {kpiLabel} &bull; update {new Date(lastUpdated).toLocaleTimeString('id-ID')}
        </div>
        <button type="button" onClick={() => fetchAnalyticsData()} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', backgroundColor: 'var(--primary-color)', color: '#fff', border: 'none', borderRadius: '0.6rem', padding: '0.45rem 0.85rem', fontSize: '0.8rem', fontWeight: '600', cursor: 'pointer' }}>
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      {sections.map((section) => (
        <div key={section.key}>
          <SectionHeader title={section.title} icon={section.icon} note={section.note} />
          <div style={grid}>
            {section.cards.map((card, i) => <KpiCard key={`${section.key}-${i}`} {...card} />)}
          </div>
          {section.extra}
        </div>
      ))}

      <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', textAlign: 'right', marginTop: '0.5rem' }}>
        Sumber: endpoint v2 SCM-ERP &mdash; SSE <code>/api/stream</code> (badge hijau hanya setelah event data diterima) + polling 30 detik.
      </div>
    </div>
  );
}
