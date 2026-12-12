import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  BarChart3, TrendingUp, Users, DollarSign, RefreshCw
} from 'lucide-react';
import { apiService } from '../../services/apiService';
import { useLiveData } from '../../hooks/useLiveData';

// Every number on this page comes from the server. The page used to recompute P&L
// in the browser with `COGS = 80% × Σ Sales Order`, which disagreed with
// /managerial/pnl and the KPI dashboard for the same tenant and period
// (QA Modul 6 F1). Nothing here multiplies revenue by a constant.
const PERIODS = [
  { id: 'all', label: 'Seluruh riwayat' },
  { id: 'month', label: 'Bulan berjalan' },
  { id: '30d', label: '30 hari terakhir' },
  { id: 'year', label: 'Tahun berjalan' }
];

const isoDay = (d) => d.toISOString().slice(0, 10);

const rangeFor = (period) => {
  const today = new Date();
  if (period === 'month') {
    return { from: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`, to: isoDay(today) };
  }
  if (period === '30d') {
    const start = new Date(today);
    start.setDate(start.getDate() - 29);
    return { from: isoDay(start), to: isoDay(today) };
  }
  if (period === 'year') {
    return { from: `${today.getFullYear()}-01-01`, to: isoDay(today) };
  }
  return {};
};

const BASIS_LABEL = {
  delivery_notes_delivered: 'SJ DELIVERED',
  ar_invoices: 'Invoice AR (data lama)',
  none: 'Belum ada pengiriman'
};

export default function ManagerialV2({ language }) {
  const [subTab, setSubTab] = useState('executive'); // 'executive' | 'worker_perf' | 'pnl'
  const [period, setPeriod] = useState('all');
  const [pnl, setPnl] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [worker, setWorker] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const isId = language === 'id';
  const formatIDR = (val) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(val || 0);
  const formatNum = (val, digits = 2) => (Number(val) || 0).toLocaleString('id-ID', { maximumFractionDigits: digits });

  const params = useMemo(() => rangeFor(period), [period]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const [pnlData, dashData, workerData] = await Promise.all([
      apiService.managerial.getPnl(params),
      apiService.managerial.getExecutiveDashboard(params),
      apiService.managerial.getWorkerPerformance(params)
    ]);
    if (!pnlData && !dashData && !workerData) {
      setError('Gagal memuat laporan managerial dari server.');
    }
    setPnl(pnlData || null);
    setDashboard(dashData || null);
    setWorker(workerData || null);
    setLoading(false);
  }, [params]);

  useEffect(() => { load(); }, [load]);
  useLiveData(load, ['sales_orders', 'delivery_notes', 'movements', 'pick_tasks', 'pack_tasks', 'assembly_orders', 'products']);

  const margin = pnl?.gross_margin_pct;
  const revenue = pnl?.gross_revenue ?? dashboard?.total_sales_revenue;
  const cogs = pnl?.cogs;
  const grossProfit = pnl?.gross_profit;
  const warranty = pnl?.warranty_service_deduction ?? dashboard?.warranty_service_deduction ?? 0;
  const netOperating = pnl?.net_operating_profit;
  const netMargin = pnl?.net_operating_margin_pct;
  const periodLabel = pnl?.period || dashboard?.period?.label || 'Seluruh riwayat';
  const basis = BASIS_LABEL[pnl?.revenue_basis || dashboard?.revenue_basis] || '—';
  const unbilled = pnl?.unbilled_revenue ?? dashboard?.unbilled_revenue ?? 0;

  const workers = worker?.workers || [];
  const byDay = worker?.by_day || [];
  const workerTotals = worker?.totals || {};

  const periodSelector = (
    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
      <label htmlFor="mgr-period" style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: '600' }}>Periode</label>
      <select
        id="mgr-period"
        value={period}
        onChange={(e) => setPeriod(e.target.value)}
        style={{ padding: '0.4rem 0.6rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.825rem', backgroundColor: '#fff' }}
      >
        {PERIODS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
      </select>
      <button
        id="mgr-refresh"
        onClick={load}
        title="Muat ulang dari server"
        style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', padding: '0.4rem 0.6rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', backgroundColor: '#fff', cursor: 'pointer', fontSize: '0.8rem' }}
      >
        <RefreshCw size={14} /> {loading ? 'Memuat…' : 'Muat ulang'}
      </button>
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Top Banner */}
      <div style={{
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem',
        backgroundColor: '#ffffff', padding: '1.25rem 1.5rem', borderRadius: '0.75rem',
        border: '1px solid var(--border-color)', boxShadow: '0 1px 3px rgba(0,0,0,0.05)'
      }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-color)', fontWeight: '700', fontSize: '0.875rem' }}>
            <BarChart3 size={18} /> MODUL 6 — MANAGERIAL, BILLING & ANALITIK
          </div>
          <h1 style={{ fontSize: '1.5rem', fontWeight: '800', color: 'var(--primary-color)', margin: '0.25rem 0 0 0' }}>
            {isId ? 'Laporan Keuangan Eksekutif & Kinerja Produktivitas Staf' : 'Executive Finance Reports & Worker Performance'}
          </h1>
          <p style={{ margin: '0.25rem 0 0 0', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
            {`Sumber angka: API managerial · ${periodLabel}`}
          </p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', alignItems: 'flex-end' }}>
          {periodSelector}
          <div style={{ display: 'flex', gap: '0.25rem', backgroundColor: '#f1f5f9', padding: '0.25rem', borderRadius: '0.5rem' }}>
            {[
              { id: 'executive', label: isId ? 'Ikhtisar Eksekutif' : 'Executive Overview', icon: TrendingUp },
              { id: 'worker_perf', label: isId ? 'Kinerja Staf Gudang' : 'Worker Performance', icon: Users },
              { id: 'pnl', label: isId ? 'P&L Ringkas' : 'Summary P&L', icon: DollarSign }
            ].map(t => {
              const Icon = t.icon;
              const active = subTab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => setSubTab(t.id)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '0.4rem',
                    padding: '0.5rem 0.85rem', borderRadius: '0.375rem',
                    border: 'none', cursor: 'pointer', fontSize: '0.825rem', fontWeight: active ? '700' : '500',
                    backgroundColor: active ? '#ffffff' : 'transparent',
                    color: active ? 'var(--accent-color)' : 'var(--text-muted)',
                    boxShadow: active ? '0 1px 3px rgba(0,0,0,0.1)' : 'none'
                  }}
                >
                  <Icon size={16} />
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {error && (
        <div id="mgr-error" style={{ backgroundColor: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', padding: '0.75rem 1rem', borderRadius: '0.5rem', fontSize: '0.85rem' }}>
          {error}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 1: EXECUTIVE OVERVIEW */}
      {/* ========================================================================= */}
      {subTab === 'executive' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '1rem' }}>
            <div style={{ backgroundColor: '#ffffff', padding: '1.25rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: '600' }}>Total Valuasi Gudang (HPP)</div>
              <div id="mgr-valuation" style={{ fontSize: '1.5rem', fontWeight: '800', color: 'var(--primary-color)', marginTop: '0.25rem' }}>{formatIDR(dashboard?.total_warehouse_valuation)}</div>
              <div style={{ fontSize: '0.75rem', color: '#047857', marginTop: '0.25rem' }}>Berdasarkan {dashboard?.total_skus ?? 0} SKU aktif · posisi saat ini</div>
            </div>

            <div style={{ backgroundColor: '#ffffff', padding: '1.25rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: '600' }}>Pendapatan Terkirim</div>
              <div id="mgr-revenue" style={{ fontSize: '1.5rem', fontWeight: '800', color: '#047857', marginTop: '0.25rem' }}>{formatIDR(revenue)}</div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>Basis: {basis}</div>
              <div id="mgr-so-split" style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                {`${dashboard?.active_sales_orders ?? 0} SO aktif: ${dashboard?.delivered_sales_orders ?? 0} terkirim · ${dashboard?.open_sales_orders ?? 0} belum terkirim`}
              </div>
              {unbilled > 0 && (
                <div style={{ fontSize: '0.75rem', color: '#d97706', marginTop: '0.15rem' }}>Belum ditagih (SJ SHIPPED): {formatIDR(unbilled)}</div>
              )}
            </div>

            <div style={{ backgroundColor: '#ffffff', padding: '1.25rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: '600' }}>Modal Tertahan (Idle Capital)</div>
              <div id="mgr-idle" style={{ fontSize: '1.5rem', fontWeight: '800', color: '#dc2626', marginTop: '0.25rem' }}>{formatIDR(dashboard?.idle_capital)}</div>
              <div style={{ fontSize: '0.75rem', color: '#dc2626', marginTop: '0.25rem' }}>Komponen &gt; 90 hari tanpa penjualan · posisi saat ini</div>
            </div>

            <div style={{ backgroundColor: '#ffffff', padding: '1.25rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: '600' }}>Net Profit Margin Aktual</div>
              <div id="mgr-margin" style={{ fontSize: '1.5rem', fontWeight: '800', color: 'var(--accent-color)', marginTop: '0.25rem' }}>
                {margin == null ? '—' : `${formatNum(margin)}%`}
              </div>
              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                Laba kotor ÷ pendapatan terkirim{warranty > 0 ? ` · garansi ${formatIDR(warranty)}` : ''}
              </div>
            </div>
          </div>

          <div style={{ backgroundColor: '#f8fafc', border: '1px solid var(--border-color)', borderRadius: '0.5rem', padding: '0.75rem 1rem', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
            Angka di halaman ini dibaca langsung dari <code>GET /api/v2/managerial/pnl</code> dan <code>executive-dashboard</code> untuk periode <b>{periodLabel}</b>.
            Pendapatan diakui saat surat jalan berstatus DELIVERED; COGS berasal dari ledger barang keluar (GI).
            Kartu <b>Valuasi Gudang</b> dan <b>Idle Capital</b> adalah posisi stok saat ini, tidak ikut filter periode.
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: WORKER PERFORMANCE */}
      {/* ========================================================================= */}
      {subTab === 'worker_perf' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '1rem' }}>
              <h3 style={{ margin: 0, color: 'var(--primary-color)', fontSize: '1.15rem', fontWeight: '700' }}>
                Rekap Kinerja Petugas ({periodLabel})
              </h3>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                {workerTotals.workers ?? workers.length} petugas · {workerTotals.tasks_done ?? 0} task · {formatNum(workerTotals.picked_qty)} unit di-pick · {workerTotals.packed_boxes ?? 0} box · {workerTotals.assembled_units ?? 0} unit dirakit
              </div>
            </div>

            {workers.length === 0 ? (
              <div id="mgr-worker-empty" style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
                Belum ada aktivitas pick/pack/assembly pada periode ini.
              </div>
            ) : (
              <div style={{ border: '1px solid #e2e8f0', borderRadius: '0.5rem', overflow: 'auto' }}>
                <table id="mgr-worker-aggregate" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                      <th style={{ padding: '0.75rem 1rem' }}>Petugas</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Task Selesai</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Unit Di-pick</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Box Di-pack</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Unit Dirakit</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Hari Aktif</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Rata-rata Task/Hari</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Aktivitas Terakhir</th>
                    </tr>
                  </thead>
                  <tbody>
                    {workers.map((w, idx) => (
                      <tr key={`${w.worker_name}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '0.75rem 1rem', fontWeight: '700', color: 'var(--primary-color)' }}>{w.worker_name}</td>
                        <td style={{ padding: '0.75rem 1rem', fontWeight: '600' }}>{w.tasks_done}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{formatNum(w.picked_qty)}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{w.packed_boxes}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{w.assembled_units}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{w.days_active}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{formatNum(w.avg_tasks_per_day)}</td>
                        <td style={{ padding: '0.75rem 1rem', color: 'var(--text-muted)' }}>{w.last_activity || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem' }}>
            <h3 style={{ margin: '0 0 1rem 0', color: 'var(--primary-color)', fontSize: '1.05rem', fontWeight: '700' }}>
              Aktivitas Harian per Petugas
            </h3>
            {byDay.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
                Belum ada rekaman aktivitas harian pada periode ini.
              </div>
            ) : (
              <div style={{ border: '1px solid #e2e8f0', borderRadius: '0.5rem', overflow: 'auto' }}>
                <table id="mgr-worker-daily" style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                      <th style={{ padding: '0.75rem 1rem' }}>Tanggal</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Petugas</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Task</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Unit Di-pick</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Box</th>
                      <th style={{ padding: '0.75rem 1rem' }}>Unit Dirakit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {byDay.map((row, idx) => (
                      <tr key={`${row.worker_name}-${row.date}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '0.75rem 1rem' }}>{row.date}</td>
                        <td style={{ padding: '0.75rem 1rem', fontWeight: '600' }}>{row.worker_name}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{row.tasks_done}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{formatNum(row.picked_qty)}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{row.packed_boxes}</td>
                        <td style={{ padding: '0.75rem 1rem' }}>{row.assembled_units}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: P&L RINGKAS */}
      {/* ========================================================================= */}
      {subTab === 'pnl' && (
        <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div>
            <h3 style={{ margin: 0, color: 'var(--primary-color)', fontSize: '1.2rem', fontWeight: '700' }}>
              Laporan Laba / Rugi
            </h3>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
              Periode: {periodLabel} · basis pendapatan: {basis}
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', fontSize: '0.9rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.5rem 0', borderBottom: '1px solid #f1f5f9' }}>
              <span>Pendapatan Penjualan (SJ DELIVERED)</span>
              <strong id="mgr-pnl-revenue">{formatIDR(pnl?.gross_revenue)}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.5rem 0', borderBottom: '1px solid #f1f5f9', color: '#dc2626' }}>
              <span>Beban Pokok Penjualan (COGS / HPP dari ledger GI)</span>
              <strong id="mgr-pnl-cogs">- {formatIDR(pnl?.cogs)}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.5rem 0', borderBottom: '2px solid var(--border-color)', fontWeight: '700' }}>
              <span>Laba Kotor (Gross Profit)</span>
              <strong id="mgr-pnl-gross" style={{ color: '#047857' }}>
                {formatIDR(pnl?.gross_profit)} {margin == null ? '' : `(${formatNum(margin)}%)`}
              </strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.5rem 0', borderBottom: '1px solid #f1f5f9', color: '#d97706' }}>
              <span>Beban Klaim Servis & Garansi (tiket warranty)</span>
              <strong id="mgr-pnl-warranty">- {formatIDR(warranty)}{warranty === 0 ? ' (belum ada klaim)' : ''}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.5rem 0', borderBottom: '1px solid #f1f5f9', color: '#d97706' }}>
              <span>Beban Logistik & 3PL (LSP Billings)</span>
              <strong>- {formatIDR(pnl?.operating_expenses)}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '0.75rem 0', fontWeight: '800', fontSize: '1.1rem', color: 'var(--primary-color)' }}>
              <span>Laba Bersih Operasional</span>
              <span id="mgr-pnl-net" style={{ color: '#047857' }}>
                {formatIDR(netOperating)} {netMargin == null ? '' : `(${formatNum(netMargin)}%)`}
              </span>
            </div>
          </div>
          {unbilled > 0 && (
            <div style={{ backgroundColor: '#fffbeb', border: '1px solid #fde68a', color: '#92400e', borderRadius: '0.5rem', padding: '0.6rem 0.85rem', fontSize: '0.8rem' }}>
              Ada {formatIDR(unbilled)} surat jalan berstatus SHIPPED yang belum diakui sebagai pendapatan.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
