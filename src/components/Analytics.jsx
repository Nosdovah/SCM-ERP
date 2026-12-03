import { useState, useEffect, useCallback } from 'react';
import { Activity, AlertTriangle, Package, RefreshCw, Radio, Coins, Boxes, Truck, Database } from 'lucide-react';
import { apiService } from '../services/apiService';
import { isLiveConnected } from '../services/live';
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
const daysBetween = (a, b) => (a && b ? Math.max(0, (toMs(b) - toMs(a)) / 86400000) : 0);
const daysAgo = (d) => (d ? (Date.now() - toMs(d)) / 86400000 : 0);

const DONE_STATES = ['DELIVERED', 'COMPLETED', 'SHIPPED', 'CLOSED', 'INVOICED', 'FULFILLED'];
const PASS_STATES = ['PASSED', 'PASS', 'ACCEPTED', 'RELEASED'];
const REJECT_STATES = ['REJECTED', 'REJECT', 'FAILED', 'FAIL', 'QUARANTINE', 'RTV'];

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

function KpiCard({ title, value, sub, level = 'info' }) {
  return (
    <div className="portlet" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.35rem', minWidth: 0 }}>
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
      for (const key of ['items', 'data', 'rows', 'quotes', 'results', 'records', 'list']) {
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

    // ---------- 1. Inventory valuation ----------
    const valuationFromProducts = prods.reduce((a, p) => a + num(p.cost_price) * stockOf(p), 0);
    const inventoryValue = num(ex.total_warehouse_valuation) || num(bal.total_valuation) || valuationFromProducts;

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

    // ---------- 3. COGS / HPP & margin (riil, bukan hardcode 15%) ----------
    const cogsFromRows = cogsRows.reduce((a, r) => a + num(r.cogs ?? r.total_cogs ?? r.unit_cost), 0);
    const cogsTotal = num(pnl.cogs) || cogsFromRows;
    const grossRevenue = num(pnl.gross_revenue) || sos.reduce((a, s) => a + num(s.total ?? s.grand_total), 0);
    const grossProfit = num(pnl.gross_profit) || grossRevenue - cogsTotal;
    const grossMarginPct = grossRevenue > 0 ? (grossProfit / grossRevenue) * 100 : 0;
    const netOperatingProfit = num(pnl.net_operating_profit) || grossProfit;

    const marginRows = cogsRows
      .map((r) => {
        const raw = r.margin_pct;
        let margin = null;
        if (raw != null) margin = parsePct(raw);
        else if (num(r.unit_price) > 0) margin = ((num(r.unit_price) - num(r.cost_price)) / num(r.unit_price)) * 100;
        return { sku: r.sku || r.product_sku || '-', margin, method: r.method || r.costing_method || '-' };
      })
      .filter((r) => r.margin != null && isFinite(r.margin));
    const avgProductMargin = marginRows.length ? avg(marginRows.map((r) => r.margin)) : grossMarginPct;
    const worstMargins = marginRows.slice().sort((a, b) => a.margin - b.margin).slice(0, 3);

    // P&L can be empty (no sales in the period). In that case the honest margin
    // to show is the per-product costed margin from finance/cogs, not 0%.
    const pnlHasRevenue = grossRevenue > 0;
    const marginShown = pnlHasRevenue ? grossMarginPct : avgProductMargin;

    // ---------- 4. Stock turnover ----------
    const turnoverRatio = inventoryValue > 0 ? (cogsTotal * 52) / inventoryValue : 0;

    // ---------- 5. Reorder watch ----------
    const lowStock = prods.filter((p) => stockOf(p) <= (num(p.reorder_point) || num(p.min_stock) || 5));
    const reorderValue = lowStock.reduce((a, p) => {
      const need = num(p.reorder_qty) || Math.max(0, (num(p.reorder_point) || 5) - stockOf(p));
      return a + need * num(p.cost_price);
    }, 0);

    // ---------- 6. Serial traceability ----------
    const serialProducts = prods.filter((p) => p.is_serial || p.track_serial);
    const serialSet = new Set(serials.map((s) => s.serial_no || s.serial || s.sn).filter(Boolean));
    const serialCoverage = serialProducts.length && serialSet.size
      ? Math.min(100, (serialSet.size / serialProducts.length) * 100)
      : 0;

    // ---------- 7. SCM: vendor spread, supplier performance, QC ----------
    const priceBySku = new Map();
    vps.forEach((v) => {
      const sku = v.sku || v.product_sku || 'ALL';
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

    const leadTimes = sups.map((s) => num(s.lead_time_days)).filter((v) => v > 0);
    const onTimeRates = sups.map((s) => parsePct(s.on_time_rate)).filter((v) => v != null);
    const supplierLeadTime = avg(leadTimes);
    const supplierOnTime = avg(onTimeRates);

    const qcPassed = qcs.filter((r) => PASS_STATES.includes(stateOf(r))).length;
    const qcRejected = qcs.filter((r) => REJECT_STATES.includes(stateOf(r))).length;
    const qcDecided = qcPassed + qcRejected;
    const qcPassRate = qcDecided ? (qcPassed / qcDecided) * 100 : 0;
    const qcRejectRate = qcDecided ? (qcRejected / qcDecided) * 100 : 0;

    const openPOs = pos.filter((p) => !['RECEIVED', 'CLOSED', 'CANCELLED', 'COMPLETED'].includes(String(p.status || '').toUpperCase()));
    const activeCapEx = openPOs.reduce((a, p) => a + num(p.total ?? p.total_amount ?? p.amount), 0);

    // ---------- 8. BOM & assembly ----------
    const assemblyProds = prods.filter((p) => p.is_assembly || p.item_type === 'PREBUILT' || p.type === 'ASSEMBLY');
    const assemblyCOGS = avg(assemblyProds.map((p) => num(p.cost_price)));
    let scrapQty = 0;
    let reqQty = 0;
    boms.forEach((b) => {
      (b.components || b.items || []).forEach((c) => {
        reqQty += num(c.qty ?? c.qty_required);
        scrapQty += num(c.scrap_qty ?? c.scrap ?? c.waste_qty);
      });
    });
    const scrapPct = reqQty > 0 ? (scrapQty / reqQty) * 100 : null;

    // ---------- 9. Outbound lead time & service level ----------
    const soById = new Map(sos.map((s) => [s.id, s]));
    const soByNo = new Map(sos.map((s) => [s.so_number, s]));
    const leadDays = [];
    dns.forEach((dn) => {
      const so = soById.get(dn.so_id) || soByNo.get(dn.so_number);
      const start = so?.created_at || dn.so_date;
      if (start && dn.created_at) leadDays.push(daysBetween(start, dn.created_at));
    });
    const orderToDelivery = leadDays.length
      ? median(leadDays)
      : median(sos.map((s) => daysBetween(s.created_at, s.delivered_at || s.completed_at)));

    const doneSO = sos.filter((s) => DONE_STATES.includes(String(s.status || '').toUpperCase())).length;
    const otrRate = sos.length ? (doneSO / sos.length) * 100 : 0;
    const perfectOrderRate = Math.round((otrRate / 100) * (qcDecided ? qcPassRate / 100 : 1) * 1000) / 10;

    // ---------- 10. Picking / packing productivity ----------
    const workerKeys = new Set(workers.map((w) => w.worker_name || w.worker_id || w.staff_name).filter(Boolean));
    const taskCount = workers.reduce((a, w) => a + (num(w.tasks) || num(w.task_count) || num(w.qty) || 1), 0);
    const pickPackTasks = picks.length + packs.length;
    const productivity = workerKeys.size ? (taskCount || pickPackTasks) / workerKeys.size : 0;

    // ---------- 11. AR / AP ----------
    const arDays = ars.map((r) => num(r.days_outstanding ?? r.age_days) || daysAgo(r.issue_date || r.created_at));
    const apDays = aps.map((r) => num(r.days_outstanding ?? r.age_days) || daysAgo(r.bill_date || r.created_at));
    const dso = Math.round(avg(arDays));
    const dpo = Math.round(avg(apDays));
    const overdueAR = ars.filter((r) => (num(r.days_outstanding ?? r.age_days) || 0) > 30);
    const overdueARValue = overdueAR.reduce((a, r) => a + num(r.balance ?? r.outstanding ?? r.total), 0);

    // ---------- 12. Master data accuracy ----------
    const requiredFields = ['sku', 'name', 'uom', 'category', 'cost_price', 'unit_price'];
    const complete = prods.filter((p) => requiredFields.every((f) => p[f] !== undefined && p[f] !== null && p[f] !== '')).length;
    const dataAccuracy = prods.length ? (complete / prods.length) * 100 : 0;
    const missingSerialFlag = prods.filter((p) => !('is_serial' in p)).length;

    setMetrics({
      inventoryValue, agingData, agingTotal, idleCapital, idleRatio,
      cogsTotal, grossRevenue, grossProfit, grossMarginPct, netOperatingProfit,
      avgProductMargin, worstMargins, turnoverRatio, pnlHasRevenue, marginShown,
      lowStockCount: lowStock.length, lowStockSkus: lowStock.slice(0, 5).map((p) => p.sku || p.name), reorderValue,
      serialCoverage, serialCount: serialSet.size, serialProductCount: serialProducts.length,
      vendorSavings, vendorSkus: priceBySku.size,
      supplierLeadTime, supplierOnTime, supplierCount: sups.length,
      qcInspections: qcs.length, qcPassRate, qcRejectRate,
      openPOs: openPOs.length, activeCapEx,
      assemblyCount: assemblyProds.length, assemblyCOGS, scrapPct, scrapQty,
      orderToDelivery, otrRate, perfectOrderRate, soCount: sos.length, dnCount: dns.length,
      productivity, workerCount: workerKeys.size, pickPackTasks,
      dso, dpo, overdueARCount: overdueAR.length, overdueARValue, arCount: ars.length, apCount: aps.length,
      dataAccuracy, productCount: prods.length, missingSerialFlag,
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
    const onLive = () => {
      setSseConnected(true);
      fetchAnalyticsData().catch(() => {});
    };
    const onLiveStatus = (e) => {
      setSseConnected(!!e.detail?.connected);
    };
    setSseConnected(isLiveConnected());
    window.addEventListener('moai:live-change', onLive);
    window.addEventListener('moai:live-status', onLiveStatus);
    return () => {
      cancelled = true;
      clearInterval(iv);
      window.removeEventListener('moai:live-change', onLive);
      window.removeEventListener('moai:live-status', onLiveStatus);
    };
  }, [fetchAnalyticsData]);

  if (loading || !metrics) {
    return <div style={{ textAlign: 'center', padding: '4rem', color: 'var(--text-muted)' }}>Menghitung KPI real-time...</div>;
  }

  const m = metrics;
  const kpiCount = 21;
  const slowDeadValue = (m.agingData[1]?.value || 0) + (m.agingData[2]?.value || 0) + (m.agingData[3]?.value || 0) + (m.agingData[4]?.value || 0);

  return (
    <div className="animate-fade-in" style={{ padding: '1.75rem', maxWidth: '1500px', margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem', marginBottom: '1rem' }}>
        <div>
          <h2 style={{ fontSize: '1.4rem', fontWeight: '700', color: 'var(--primary-color)' }}>Real-Time KPI Dashboard (v2.0)</h2>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            {kpiCount} KPI SCM-ERP &mdash; dihitung dari endpoint v2, bukan placeholder
          </p>
        </div>
        <div style={{ backgroundColor: '#e0e7ff', color: '#4338ca', padding: '0.45rem 0.9rem', borderRadius: '2rem', fontSize: '0.8rem', fontWeight: '600' }}>
          Data mapped for {userCompany}
        </div>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center', marginBottom: '1.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', backgroundColor: sseConnected ? '#dcfce7' : '#fef3c7', color: sseConnected ? '#166534' : '#92400e', padding: '0.45rem 0.85rem', borderRadius: '0.6rem', fontSize: '0.8rem', fontWeight: '700' }}>
          <Radio size={16} />
          {sseConnected ? 'SSE live (connected)' : 'SSE reconnect — polling 30s'}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', backgroundColor: '#eff6ff', color: '#1d4ed8', padding: '0.45rem 0.85rem', borderRadius: '0.6rem', fontSize: '0.8rem', fontWeight: '600' }}>
          <Activity size={16} />
          {kpiCount} KPI &bull; update {new Date(lastUpdated).toLocaleTimeString('id-ID')}
        </div>
        <button type="button" onClick={() => fetchAnalyticsData()} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', backgroundColor: 'var(--primary-color)', color: '#fff', border: 'none', borderRadius: '0.6rem', padding: '0.45rem 0.85rem', fontSize: '0.8rem', fontWeight: '600', cursor: 'pointer' }}>
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      {/* Executive */}
      <SectionHeader title="Executive KPIs" icon={<Activity size={17} color="#4338ca" />} note="Nilai gudang, profitabilitas, kecepatan fulfillment" />
      <div style={grid}>
        <KpiCard title="Warehouse Valuation" value={formatIDR(m.inventoryValue)} sub="Stok × cost_price (executive-dashboard / balances)" level="info" />
        <KpiCard title="Gross Margin (riil)" value={`${fmtNum(m.marginShown)}%`} sub={m.pnlHasRevenue ? 'Gross profit ÷ revenue (P&L)' : 'P&L belum ada penjualan — margin rata-rata dari finance/cogs'} level={m.marginShown >= 25 ? 'good' : m.marginShown >= 15 ? 'warn' : 'bad'} />
        <KpiCard title="Idle Capital (>90 hari)" value={formatIDR(m.idleCapital)} sub={`${fmtNum(m.idleRatio)}% dari nilai gudang (inventory/aging.idle_capital)`} level={m.idleRatio <= 5 ? 'good' : m.idleRatio <= 10 ? 'warn' : 'bad'} />
        <KpiCard title="Gross Profit" value={m.pnlHasRevenue ? formatIDR(m.grossProfit) : '—'} sub={m.pnlHasRevenue ? 'managerial/pnl — gross_revenue − cogs' : 'pnl.gross_revenue = 0 (belum ada penjualan periode ini)'} level={m.pnlHasRevenue ? 'info' : 'na'} />
        <KpiCard title="Net Operating Profit" value={m.pnlHasRevenue ? formatIDR(m.netOperatingProfit) : '—'} sub={m.pnlHasRevenue ? 'managerial/pnl.net_operating_profit' : 'Butuh revenue/opex untuk menghitung NOP'} level={m.pnlHasRevenue ? (m.netOperatingProfit >= 0 ? 'good' : 'bad') : 'na'} />
        <KpiCard title="Order-to-Delivery Lead Time" value={m.soCount || m.dnCount ? `${fmtNum(m.orderToDelivery)} hari` : '—'} sub={m.soCount || m.dnCount ? 'SO → Surat Jalan (median)' : 'Belum ada SO / surat jalan'} level={m.soCount || m.dnCount ? (m.orderToDelivery <= 3 ? 'good' : m.orderToDelivery <= 7 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Picking/Packing Productivity" value={m.workerCount ? `${fmtNum(m.productivity)} task/pekerja` : '—'} sub={m.workerCount ? `managerial/worker-performance — ${m.workerCount} pekerja` : 'Belum ada data pekerja/pick-pack task'} level={m.workerCount ? (m.productivity >= 20 ? 'good' : 'warn') : 'na'} />
      </div>

      {/* Inventory / WMS */}
      <SectionHeader title="Inventory / WMS" icon={<Boxes size={17} color="#4338ca" />} note="Perputaran modal, dead stock, traceability" />
      <div style={grid}>
        <KpiCard title="Stock Turnover" value={m.cogsTotal > 0 ? `${fmtNum(m.turnoverRatio, 2)}x/th` : '—'} sub={m.cogsTotal > 0 ? 'COGS ÷ stok rata-rata (run-rate 52 minggu)' : 'COGS 0 — belum ada pengeluaran barang (GI)'} level={m.cogsTotal > 0 ? (m.turnoverRatio >= 8 ? 'good' : m.turnoverRatio >= 4 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Idle Capital" value={formatIDR(m.idleCapital)} sub="Stok >90 hari = modal mengendap" level={m.idleRatio <= 5 ? 'good' : m.idleRatio <= 10 ? 'warn' : 'bad'} />
        <KpiCard title="Slow / Dead Stock" value={formatIDR(slowDeadValue)} sub={`Bucket 31+ hari (total aging ${formatIDR(m.agingTotal)})`} level={agingTotalSafe(m) ? 'warn' : 'na'} />
        <KpiCard title="Serial Traceability" value={m.serialProductCount ? `${fmtNum(m.serialCoverage)}%` : '—'} sub={`${m.serialCount} SN untuk ${m.serialProductCount} produk serial`} level={m.serialProductCount ? (m.serialCoverage >= 95 ? 'good' : m.serialCoverage >= 70 ? 'warn' : 'bad') : 'na'} />
      </div>

      {/* Stock aging chart */}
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

      {/* SCM / QC Gate */}
      <SectionHeader title="SCM / QC Gate" icon={<AlertTriangle size={17} color="#4338ca" />} note="Pengadaan: reorder, harga vendor, kualitas barang masuk" />
      <div style={grid}>
        <KpiCard title="Low Stock / Reorder" value={m.productCount ? `${m.lowStockCount} SKU` : '—'} sub={m.lowStockSkus.length ? `Contoh: ${m.lowStockSkus.join(', ')}` : 'Tidak ada SKU di bawah reorder point'} level={m.productCount ? (m.lowStockCount === 0 ? 'good' : m.lowStockCount <= 3 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Nilai Reorder (est.)" value={formatIDR(m.reorderValue)} sub="reorder_qty × cost_price" level="info" />
        <KpiCard title="Vendor Best-Quote Savings" value={m.vendorSkus ? formatIDR(m.vendorSavings) : '—'} sub={m.vendorSkus ? `Rp/unit vs rata-rata quote — ${m.vendorSkus} SKU` : 'scm/vendor-prices belum punya quote per SKU'} level={m.vendorSkus ? 'good' : 'na'} />
        <KpiCard title="Supplier Lead Time" value={m.supplierCount ? `${fmtNum(m.supplierLeadTime)} hari` : '—'} sub={`master/suppliers — ${m.supplierCount} supplier`} level={m.supplierCount ? (m.supplierLeadTime <= 7 ? 'good' : m.supplierLeadTime <= 14 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Supplier On-Time Rate" value={m.supplierOnTime ? `${fmtNum(m.supplierOnTime)}%` : '—'} sub={m.supplierOnTime ? 'Rata-rata on_time_rate supplier' : 'Belum ada on_time_rate terisi'} level={m.supplierOnTime ? (m.supplierOnTime >= 95 ? 'good' : m.supplierOnTime >= 85 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="QC Reject Rate" value={`${fmtNum(m.qcRejectRate)}%`} sub={`${m.qcInspections} inspeksi — pass ${fmtNum(m.qcPassRate)}%`} level={m.qcInspections === 0 ? 'na' : m.qcRejectRate <= 2 ? 'good' : m.qcRejectRate <= 5 ? 'warn' : 'bad'} />
        <KpiCard title="Active PO (CapEx)" value={formatIDR(m.activeCapEx)} sub={`${m.openPOs} PO open / in-transit`} level="info" />
      </div>

      {/* BOM & Assembly */}
      <SectionHeader title="BOM & Assembly" icon={<Package size={17} color="#4338ca" />} note="HPP perakitan & pemborosan" />
      <div style={grid}>
        <KpiCard title="Assembly COGS (BOM Rollup)" value={m.assemblyCount ? `${formatIDR(m.assemblyCOGS)}/unit` : '—'} sub={m.assemblyCount ? `Rata-rata ${m.assemblyCount} produk assembly (labor + overhead + scrap)` : 'Belum ada produk assembly'} level={m.assemblyCount ? 'info' : 'na'} />
        <KpiCard title="Scrap / First-Pass Yield" value={m.scrapPct == null ? '—' : `${fmtNum(m.scrapPct, 2)}%`} sub={m.scrapPct == null ? 'Belum ada data scrap di komponen BOM' : m.scrapQty ? 'Scrap qty ÷ required qty' : 'Tidak ada scrap tercatat pada komponen BOM'} level={m.scrapPct == null ? 'na' : m.scrapQty ? (m.scrapPct <= 2 ? 'good' : m.scrapPct <= 5 ? 'warn' : 'bad') : 'info'} />
      </div>

      {/* Outbound */}
      <SectionHeader title="Outbound / Surat Jalan" icon={<Truck size={17} color="#4338ca" />} note="Kecepatan kirim & akurasi pesanan" />
      <div style={grid}>
        <KpiCard title="Order-to-Delivery" value={m.soCount || m.dnCount ? `${fmtNum(m.orderToDelivery)} hari` : '—'} sub={`${m.soCount} SO → ${m.dnCount} surat jalan`} level={m.soCount || m.dnCount ? (m.orderToDelivery <= 3 ? 'good' : m.orderToDelivery <= 7 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Order Fulfillment Rate" value={m.soCount ? `${fmtNum(m.otrRate)}%` : '—'} sub={m.soCount ? 'SO selesai ÷ total SO' : 'Belum ada sales order'} level={m.soCount ? (m.otrRate >= 96 ? 'good' : m.otrRate >= 85 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Perfect Order Rate" value={m.soCount ? `${fmtNum(m.perfectOrderRate)}%` : '—'} sub={m.soCount ? 'Composite: fulfillment × QC pass' : 'Butuh SO + inspeksi QC'} level={m.soCount ? (m.perfectOrderRate >= 95 ? 'good' : m.perfectOrderRate >= 90 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Cost per Order" value="—" sub="Belum ada data biaya gudang per order di endpoint v2" level="na" />
      </div>

      {/* Finance */}
      <SectionHeader title="Finance & COGS" icon={<Coins size={17} color="#4338ca" />} note="HPP, margin per produk, likuiditas" />
      <div style={grid}>
        <KpiCard title="COGS / HPP" value={formatIDR(m.cogsTotal)} sub="Inventory movements (GI × unit_cost) → pnl.cogs" level="info" />
        <KpiCard title="Avg Margin per Produk" value={m.avgProductMargin ? `${fmtNum(m.avgProductMargin)}%` : '—'} sub={m.worstMargins.length ? `Terendah: ${m.worstMargins.map((w) => `${w.sku} ${fmtNum(w.margin)}%`).join(', ')}` : 'finance/cogs belum mengembalikan baris margin'} level={m.avgProductMargin ? (m.avgProductMargin >= 25 ? 'good' : m.avgProductMargin >= 15 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Gross Margin % (P&L)" value={m.pnlHasRevenue ? `${fmtNum(m.grossMarginPct)}%` : '—'} sub={m.pnlHasRevenue ? 'Gross profit ÷ gross revenue' : 'P&L belum ada penjualan — lihat margin per produk di atas'} level={m.pnlHasRevenue ? (m.grossMarginPct >= 25 ? 'good' : m.grossMarginPct >= 15 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="DSO (AR)" value={m.arCount ? `${m.dso} hari` : '—'} sub={m.arCount ? `${m.arCount} invoice — ${m.overdueARCount} lewat 30 hari (${formatIDR(m.overdueARValue)})` : 'Belum ada AR invoice'} level={m.arCount ? (m.dso <= 45 ? 'good' : m.dso <= 60 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="DPO (AP)" value={m.apCount ? `${m.dpo} hari` : '—'} sub={m.apCount ? `${m.apCount} bill — makin panjang makin baik untuk cash` : 'Belum ada AP bill'} level={m.apCount ? (m.dpo >= 30 ? 'good' : 'warn') : 'na'} />
      </div>

      {/* Master data */}
      <SectionHeader title="Master Data" icon={<Database size={17} color="#4338ca" />} note="Kualitas data yang menopang semua KPI di atas" />
      <div style={grid}>
        <KpiCard title="Data Accuracy" value={m.productCount ? `${fmtNum(m.dataAccuracy)}%` : '—'} sub={`${m.productCount} produk — sku/name/uom/category/cost/price lengkap`} level={m.productCount ? (m.dataAccuracy >= 95 ? 'good' : m.dataAccuracy >= 80 ? 'warn' : 'bad') : 'na'} />
        <KpiCard title="Serial Flag Coverage" value={m.productCount ? `${fmtNum(((m.productCount - m.missingSerialFlag) / m.productCount) * 100)}%` : '—'} sub={`${m.missingSerialFlag} produk tanpa flag is_serial`} level={m.productCount ? (m.missingSerialFlag === 0 ? 'good' : 'warn') : 'na'} />
      </div>

      <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', textAlign: 'right', marginTop: '0.5rem' }}>
        Sumber: endpoint v2 SCM-ERP &mdash; real-time via SSE <code>/api/stream</code> (event <code>moai:live-change</code>) + polling 30 detik.
      </div>
    </div>
  );
}

function agingTotalSafe(m) {
  return (m.agingTotal || 0) > 0;
}
