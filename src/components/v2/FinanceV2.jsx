import { useState, useEffect } from 'react';
import { 
  DollarSign, Calculator, ShieldCheck, 
  ArrowUpRight, ArrowDownLeft
} from 'lucide-react';
import { initialProducts, initialApBills, initialArInvoices } from '../../data/v2Data';
import { apiService } from '../../services/apiService';
import { useLiveData } from '../../hooks/useLiveData';

export default function FinanceV2({ language, activeFeature, onFeatureChange }) {
  const [localTab, setLocalTab] = useState('cogs'); // 'cogs' | 'ap' | 'ar' | 'warranty' | 'currency'
  const activeTab = activeFeature || localTab;
  const [warrantyData, setWarrantyData] = useState(null);
  const [warrantyForm, setWarrantyForm] = useState({ serial_no: '', sku: '', issue: '', cost_estimate: '' });
  const handleCreateWarranty = (e) => {
    e.preventDefault();
    apiService.finance.createWarrantyTicket({
      serial_no: warrantyForm.serial_no, sku: warrantyForm.sku.trim(),
      issue: warrantyForm.issue, cost_estimate: Number(warrantyForm.cost_estimate) || 0
    }).then(t => { if (t) setWarrantyData(prev => prev ? { ...prev, tickets: [t, ...(prev.tickets || [])], open_count: (prev.open_count || 0) + 1, total_cost_estimate: (prev.total_cost_estimate || 0) + (Number(t.cost_estimate) || 0) } : prev); });
    setWarrantyForm({ serial_no: '', sku: '', issue: '', cost_estimate: '' });
  };
  const handleDeleteWarranty = (t) => {
    if (!window.confirm(`Hapus tiket garansi ${t.ticket_no}?`)) return;
    apiService.finance.warrantyCrud.remove(t.id).then(() => apiService.finance.getWarrantyTickets().then(d => { if (d) setWarrantyData(d); }));
  };
  useEffect(() => { apiService.finance.getWarrantyTickets().then(d => { if (d) setWarrantyData(d); }); }, []);
  const [products, setProducts] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_products');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load products', e);
    }
    return initialProducts;
  });

  const isId = language === 'id';
  const formatIDR = (val) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(val || 0);

  // AP Bills state
  const [apBills, setApBills] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_ap_bills');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load AP bills', e);
    }
    return initialApBills;
  });

  // AR Invoices state
  const [arInvoices, setArInvoices] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_ar_invoices');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load AR invoices', e);
    }
    return initialArInvoices;
  });

  // Issuer profile for the invoice banner (QA run 6 #2): the tab must say which
  // billing fields are still empty instead of printing a blank letterhead.
  const [issuer, setIssuer] = useState(null);
  const [repairMsg, setRepairMsg] = useState(null);

  const loadIssuer = () => {
    apiService.company.profile()
      .then((p) => { if (p) setIssuer(p); })
      .catch((err) => console.debug('[finance] profile:', err?.message));
  };

  const handleRepairInvoices = async () => {
    setRepairMsg(null);
    try {
      const dry = await apiService.finance.repairARBilling(false);
      if (!dry?.count) { setRepairMsg({ type: 'success', text: 'Semua faktur sudah lengkap — tidak ada yang perlu diperbaiki.' }); return; }
      if (!window.confirm(`${dry.count} faktur lama akan dilengkapi (alamat/NPWP dari master klien, total, jatuh tempo unpaid). Lanjutkan?`)) return;
      const res = await apiService.finance.repairARBilling(true);
      await reloadInvoices();
      setRepairMsg({ type: 'success', text: `${res?.count || 0} faktur lama diperbarui.` });
    } catch (err) {
      setRepairMsg({ type: 'error', text: err?.message || 'Gagal memperbaiki data faktur lama.' });
    }
  };

  // REST API Mount Fetch + live re-fetch (SSE)
  const loadFinance = () => {
    apiService.finance.getAPBills().then(data => {
      if (data && Array.isArray(data)) {
        setApBills(data);
        try { localStorage.setItem('moai_v2_ap_bills', JSON.stringify(data)); } catch (err) { console.debug(err); }
      }
    });
    apiService.finance.getARInvoices().then(data => {
      if (data && Array.isArray(data)) {
        setArInvoices(data);
        try { localStorage.setItem('moai_v2_ar_invoices', JSON.stringify(data)); } catch (err) { console.debug(err); }
      }
    });
    apiService.masterData.getProducts().then(data => {
      if (data && Array.isArray(data)) {
        setProducts(data);
        try { localStorage.setItem('moai_v2_products', JSON.stringify(data)); } catch (err) { console.debug(err); }
      }
    });
  };
  useEffect(loadFinance, []);
  useEffect(loadIssuer, []);
  useLiveData(loadFinance, ['ap_bills', 'ar_invoices', 'payments']);

  const handlePayBill = (billId) => {
    const updatedBills = apBills.map(b => {
      if (b.id === billId) {
        return { ...b, status: 'paid', paid_at: new Date().toISOString() };
      }
      return b;
    });
    setApBills(updatedBills);
    apiService.finance.payAPBill(billId);
    try {
      localStorage.setItem('moai_v2_ap_bills', JSON.stringify(updatedBills));
    } catch (err) {
      console.error('Failed to save AP bills to localStorage', err);
    }
  };

  const handleReconcileInvoice = (invId) => {
    const updatedInvs = arInvoices.map(inv => {
      if (inv.id === invId) {
        return { ...inv, status: 'paid', paid_at: new Date().toISOString() };
      }
      return inv;
    });
    setArInvoices(updatedInvs);
    apiService.finance.reconcileARInvoice(invId);
    try {
      localStorage.setItem('moai_v2_ar_invoices', JSON.stringify(updatedInvs));
    } catch (err) {
      console.error('Failed to save AR invoices to localStorage', err);
    }
  };

  // --- Invoice delivery (QA run 5 #1): send is recorded, print view opens -----
  const [arMsg, setArMsg] = useState(null);
  const [arBusyId, setArBusyId] = useState(null);

  const reloadInvoices = async () => {
    const data = await apiService.finance.getARInvoices();
    if (Array.isArray(data)) {
      setArInvoices(data);
      try { localStorage.setItem('moai_v2_ar_invoices', JSON.stringify(data)); } catch (err) { console.debug(err); }
    }
  };

  const handleSendInvoice = async (inv, channel = 'email') => {
    setArMsg(null);
    setArBusyId(inv.id);
    try {
      const res = await apiService.finance.sendARInvoice(inv.id, { channel });
      await reloadInvoices();
      setArMsg({ type: 'success', text: res?.note || `Invoice ${inv.inv_no} ditandai terkirim.` });
      // The printable document is the actual delivery artefact.
      window.open(apiService.finance.arInvoicePrintUrl(inv.id), '_blank', 'noopener');
    } catch (err) {
      setArMsg({ type: 'error', text: err?.message || 'Gagal mengirim invoice.' });
    } finally {
      setArBusyId(null);
    }
  };

  const handleRemindInvoice = async (inv) => {
    setArMsg(null);
    setArBusyId(inv.id);
    try {
      const res = await apiService.finance.notifyARInvoice(inv.id);
      await reloadInvoices();
      setArMsg({ type: 'success', text: `Pengingat ${inv.inv_no} ke-${res?.reminder_count || 1} dicatat.` });
    } catch (err) {
      setArMsg({ type: 'error', text: err?.message || 'Gagal mengirim pengingat.' });
    } finally {
      setArBusyId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Top Banner */}
      <div style={{ 
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', 
        backgroundColor: '#ffffff', padding: '1.25rem 1.5rem', borderRadius: '0.75rem',
        border: '1px solid var(--border-color)', boxShadow: '0 1px 3px rgba(0,0,0,0.05)'
      }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--accent-color)', fontWeight: '700', fontSize: '0.875rem' }}>
            <DollarSign size={18} /> MODUL 5 — FINANCE & COSTING
          </div>
          <h1 style={{ fontSize: '1.5rem', fontWeight: '800', color: 'var(--primary-color)', margin: '0.25rem 0 0 0' }}>
            {isId ? 'Kalkulasi HPP / COGS, Utang-Piutang & Biaya Garansi' : 'HPP / COGS Roll-up, AP/AR & Warranty Cost Tracking'}
          </h1>
          <p style={{ margin: '0.25rem 0 0 0', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
            {isId 
              ? 'Roll-up HPP perakitan BOM, utang supplier (AP), piutang klien (AR), pemotongan biaya servis garansi, dan kurs impor USD.' 
              : 'Assembly BOM HPP roll-up, supplier AP bills, client AR invoices, warranty service deductions, and USD import fx rates.'}
          </p>
        </div>

        {/* Tab switchers */}
        <div style={{ display: 'flex', gap: '0.25rem', backgroundColor: '#f1f5f9', padding: '0.25rem', borderRadius: '0.5rem' }}>
          {[
            { id: 'cogs', label: 'HPP / COGS Roll-up', icon: Calculator },
            { id: 'ap', label: isId ? 'Utang Dagang (AP)' : 'AP Bills', icon: ArrowDownLeft },
            { id: 'ar', label: isId ? 'Piutang Klien (AR)' : 'AR Invoices', icon: ArrowUpRight },
            { id: 'warranty', label: isId ? 'Biaya Servis & Garansi' : 'Warranty Cost', icon: ShieldCheck }
          ].map(t => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                onClick={() => { setLocalTab(t.id); if (onFeatureChange) onFeatureChange(t.id); }}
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

      {/* ========================================================================= */}
      {/* TAB 1: COGS / HPP ROLL-UP */}
      {/* ========================================================================= */}
      {activeTab === 'cogs' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ backgroundColor: '#eff6ff', border: '1px solid #bfdbfe', padding: '1rem', borderRadius: '0.75rem', color: '#1e40af', fontSize: '0.85rem' }}>
            <strong>Metode Penetapan HPP (COGS):</strong>
            <ul style={{ margin: '0.5rem 0 0 1.25rem', padding: 0 }}>
              <li><strong>Prebuilt PC:</strong> BOM Roll-up = Akumulasi harga beli aktual 7 komponen spare parts saat perakitan + Biaya Tenaga Kerja (Labor) + Overhead.</li>
              <li><strong>Unit Serialized (CPU, GPU, Laptop):</strong> Specific Identification (HPP persis sesuai harga beli fisik nomor seri tersebut).</li>
              <li><strong>Spare Parts Umum (SSD, RAM, Case):</strong> Weighted Average / FIFO.</li>
            </ul>
          </div>

          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem 1rem' }}>Produk</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Metode COGS</th>
                  <th style={{ padding: '0.75rem 1rem' }}>HPP Dasar (Cost)</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Harga Jual</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Gross Margin (Rp)</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Gross Margin (%)</th>
                </tr>
              </thead>
              <tbody>
                {products.map(p => {
                  const grossMargin = p.unit_price - p.cost_price;
                  const marginPct = ((grossMargin / p.unit_price) * 100).toFixed(1);
                  return (
                    <tr key={p.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.75rem 1rem' }}>
                        <div style={{ fontWeight: '700', color: 'var(--primary-color)' }}>{p.name}</div>
                        <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{p.sku}</div>
                      </td>
                      <td style={{ padding: '0.75rem 1rem' }}>
                        <span style={{ backgroundColor: '#f1f5f9', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', fontSize: '0.75rem', fontWeight: '700' }}>
                          {p.is_assembly ? 'BOM ROLL-UP' : p.is_serial ? 'SPECIFIC ID' : 'FIFO / AVERAGE'}
                        </span>
                      </td>
                      <td style={{ padding: '0.75rem 1rem', fontWeight: '600' }}>
                        {formatIDR(p.cost_price)}
                      </td>
                      <td style={{ padding: '0.75rem 1rem', fontWeight: '700', color: '#047857' }}>
                        {formatIDR(p.unit_price)}
                      </td>
                      <td style={{ padding: '0.75rem 1rem', fontWeight: '700' }}>
                        {formatIDR(grossMargin)}
                      </td>
                      <td style={{ padding: '0.75rem 1rem' }}>
                        <span style={{ backgroundColor: '#ecfdf5', color: '#047857', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', fontWeight: '800' }}>
                          +{marginPct}%
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: AP BILLS */}
      {/* ========================================================================= */}
      {activeTab === 'ap' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem 1rem' }}>No. Tagihan (AP Bill)</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Pemasok (Vendor)</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Jatuh Tempo & TOP</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Jumlah Tagihan</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Aksi Pembayaran</th>
                </tr>
              </thead>
              <tbody>
                {apBills.map(b => (
                  <tr key={b.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace', fontWeight: '700', color: 'var(--primary-color)' }}>{b.bill_no}</td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '600' }}>{b.vendor}</td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div>{b.due_date}</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Syarat: {b.term}</div>
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div style={{ fontWeight: '700' }}>{formatIDR(b.amount)}</div>
                      {b.currency === 'USD' && <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>${b.usd_val?.toLocaleString()} USD</div>}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <span style={{ 
                        backgroundColor: b.status.toLowerCase() === 'paid' ? '#ecfdf5' : '#fee2e2', 
                        color: b.status.toLowerCase() === 'paid' ? '#047857' : '#991b1b', 
                        fontSize: '0.75rem', fontWeight: '800', padding: '0.2rem 0.5rem', borderRadius: '0.25rem' 
                      }}>
                        {b.status.toUpperCase()}
                      </span>
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      {b.status.toLowerCase() !== 'paid' ? (
                        <button 
                          id={`btn-pay-${b.id}`}
                          onClick={() => handlePayBill(b.id)}
                          style={{ backgroundColor: 'var(--accent-color)', color: '#ffffff', border: 'none', padding: '0.35rem 0.75rem', borderRadius: '0.375rem', fontSize: '0.75rem', fontWeight: '600', cursor: 'pointer' }}
                        >
                          Bayar via Transfer
                        </button>
                      ) : (
                        <span style={{ color: '#047857', fontWeight: '700', fontSize: '0.75rem' }}>✓ Lunas (Paid)</span>
                      )}
                      <button onClick={() => { if (window.confirm(`Void tagihan ${b.bill_no}?`)) apiService.finance.apCrud.remove(b.id).then(loadFinance); }} style={{ display: 'block', marginTop: '0.3rem', background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontSize: '0.75rem', fontWeight: '600' }}>Void</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: AR INVOICES */}
      {/* ========================================================================= */}
      {activeTab === 'ar' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {issuer?.billing && !issuer.billing.complete && (
            <div id="ar-billing-warning" style={{ backgroundColor: '#fffbeb', border: '1px solid #fde68a', color: '#92400e', padding: '0.75rem 0.9rem', borderRadius: '0.5rem', fontSize: '0.82rem', display: 'flex', gap: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <span>
                Profil faktur belum lengkap: <strong>{(issuer.billing.missing || []).join(', ')}</strong> — invoice akan tercetak tanpa kop/rekening. Lengkapi di <strong>Settings → Faktur &amp; PPN</strong>.
              </span>
            </div>
          )}
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              id="btn-repair-invoices"
              onClick={handleRepairInvoices}
              style={{ backgroundColor: '#0f766e', color: '#fff', border: 'none', padding: '0.45rem 0.9rem', borderRadius: '0.4rem', fontSize: '0.78rem', fontWeight: '700', cursor: 'pointer' }}
            >
              Lengkapi data faktur lama
            </button>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              Mengisi alamat/NPWP dari master klien, total, dan jatuh tempo faktur yang belum dibayar.
            </span>
          </div>
          {repairMsg && (
            <div id="ar-repair-msg" style={{ padding: '0.6rem 0.9rem', borderRadius: '0.5rem', fontSize: '0.8rem', fontWeight: '600', backgroundColor: repairMsg.type === 'error' ? '#fef2f2' : '#ecfdf5', color: repairMsg.type === 'error' ? '#b91c1c' : '#047857', border: `1px solid ${repairMsg.type === 'error' ? '#fecaca' : '#a7f3d0'}` }}>
              {repairMsg.text}
            </div>
          )}
          {arMsg && (
            <div id="ar-msg" style={{ backgroundColor: arMsg.type === 'error' ? '#fef2f2' : '#ecfdf5', border: `1px solid ${arMsg.type === 'error' ? '#fecaca' : '#a7f3d0'}`, color: arMsg.type === 'error' ? '#b91c1c' : '#047857', padding: '0.7rem 0.9rem', borderRadius: '0.5rem', fontSize: '0.82rem', fontWeight: '600' }}>
              {arMsg.text}
            </div>
          )}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem 1rem' }}>No. Faktur (AR Invoice)</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Klien / Pelanggan</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Jatuh Tempo</th>
                  <th style={{ padding: '0.75rem 1rem' }}>DPP · PPN · Total</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Aksi Penagihan</th>
                </tr>
              </thead>
              <tbody>
                {arInvoices.map(inv => {
                  const taxRate = Number(inv.tax_rate) || 0;
                  const total = inv.total != null ? Number(inv.total) : Number(inv.amount) || 0;
                  const paid = String(inv.status || '').toLowerCase() === 'paid';
                  return (
                  <tr key={inv.id} id={`ar-row-${inv.inv_no}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace', fontWeight: '700', color: 'var(--primary-color)' }}>
                      {inv.inv_no}
                      {inv.sj_number && <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: '500' }}>SJ: {inv.sj_number}</div>}
                    </td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '600' }}>
                      {inv.client}
                      {inv.client_address && <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: '400' }}>{inv.client_address}</div>}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div>{inv.due_date}</div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{inv.term || 'NET 30'}{inv.term_days != null ? ` · ${inv.term_days} hari` : ''}</div>
                      {inv.term_mismatch && (
                        <div style={{ fontSize: '0.68rem', color: '#b45309', fontWeight: '600' }} title="Termin di master klien berbeda — jalankan 'Lengkapi data faktur lama'">
                          ⚠ klien: {inv.client_term}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div style={{ fontWeight: '700' }}>{formatIDR(total)}</div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                        DPP {formatIDR(inv.dpp ?? inv.amount)}{' · '}
                        {taxRate > 0 ? `PPN ${taxRate}% ${formatIDR(inv.tax_amount)}` : (inv.tax_note || 'PPN tidak dipungut')}
                      </div>
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <span style={{ 
                        fontSize: '0.75rem', fontWeight: '800', padding: '0.2rem 0.5rem', borderRadius: '0.25rem',
                        backgroundColor: paid ? '#ecfdf5' : '#fef3c7',
                        color: paid ? '#047857' : '#b45309'
                      }}>
                        {String(inv.status || 'unpaid').toUpperCase()}
                      </span>
                      {inv.sent_at && (
                        <div style={{ fontSize: '0.68rem', color: '#1d4ed8', marginTop: '0.25rem', fontWeight: '600' }} title={inv.sent_to ? `Ke: ${inv.sent_to}` : ''}>
                          Terkirim {String(inv.sent_at).slice(0, 16).replace('T', ' ')}{inv.send_count > 1 ? ` (${inv.send_count}×)` : ''}
                        </div>
                      )}
                      {Number(inv.reminder_count) > 0 && (
                        <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>Pengingat: {inv.reminder_count}×</div>
                      )}
                    </td>
                    <td style={{ padding: '0.75rem 1rem', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.25rem' }}>
                      <button
                        id={`btn-send-inv-${inv.inv_no}`}
                        disabled={arBusyId === inv.id}
                        onClick={() => handleSendInvoice(inv, 'email')}
                        style={{ backgroundColor: '#1d4ed8', color: '#ffffff', border: 'none', padding: '0.35rem 0.75rem', borderRadius: '0.375rem', fontSize: '0.75rem', fontWeight: '600', cursor: arBusyId === inv.id ? 'wait' : 'pointer', opacity: arBusyId === inv.id ? 0.7 : 1 }}
                      >
                        {arBusyId === inv.id ? 'Memproses…' : 'Kirim Invoice'}
                      </button>
                      <button
                        id={`btn-print-inv-${inv.inv_no}`}
                        onClick={() => window.open(apiService.finance.arInvoicePrintUrl(inv.id), '_blank', 'noopener')}
                        style={{ background: 'none', border: '1px solid #cbd5e1', padding: '0.3rem 0.7rem', borderRadius: '0.375rem', fontSize: '0.75rem', fontWeight: '600', cursor: 'pointer', color: '#334155' }}
                      >
                        Cetak / PDF
                      </button>
                      {!paid && (
                        <button
                          id={`btn-remind-inv-${inv.inv_no}`}
                          onClick={() => handleRemindInvoice(inv)}
                          style={{ background: 'none', border: 'none', padding: '0.2rem 0', fontSize: '0.75rem', fontWeight: '600', cursor: 'pointer', color: '#b45309' }}
                        >
                          Kirim Pengingat
                        </button>
                      )}
                      {!paid ? (
                        <button 
                          id={`btn-reconcile-${inv.id}`}
                          onClick={() => handleReconcileInvoice(inv.id)}
                          style={{ backgroundColor: '#047857', color: '#ffffff', border: 'none', padding: '0.35rem 0.75rem', borderRadius: '0.375rem', fontSize: '0.75rem', fontWeight: '600', cursor: 'pointer' }}
                        >
                          Rekonsiliasi Bayar
                        </button>
                      ) : (
                        <span style={{ color: '#047857', fontWeight: '700', fontSize: '0.75rem' }}>✓ Lunas (Paid)</span>
                      )}
                      <button onClick={() => { if (window.confirm(`Void invoice ${inv.inv_no}?`)) apiService.finance.arCrud.remove(inv.id).then(loadFinance); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontSize: '0.75rem', fontWeight: '600' }}>Void</button>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: WARRANTY COST TRACKING */}
      {/* ========================================================================= */}
      {activeTab === 'warranty' && (
        <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div>
            <h3 style={{ margin: 0, color: 'var(--primary-color)', fontSize: '1.15rem', fontWeight: '700' }}>
              Pelacakan Biaya Operasional Garansi & Servis (Warranty Cost)
            </h3>
            <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              Setiap penanganan RMA/servis yang membutuhkan suku cadang pengganti dicatat biayanya agar dapat dikurangkan dari margin kotor produk (menghasilkan Net Margin riil) serta ditagihkan ke prinsipal/vendor bila masih dalam garansi vendor.
            </p>
          </div>

          <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', fontSize: '0.85rem' }}>
            <div style={{ backgroundColor: '#f8fafc', padding: '0.75rem 1rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0' }}>Tiket terbuka: <strong>{warrantyData?.open_count ?? 0}</strong></div>
            <div style={{ backgroundColor: '#f8fafc', padding: '0.75rem 1rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0' }}>Estimasi biaya: <strong>Rp {Number(warrantyData?.total_cost_estimate || 0).toLocaleString('id-ID')}</strong></div>
            <div style={{ backgroundColor: '#f8fafc', padding: '0.75rem 1rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0' }}>Provisi garansi ({warrantyData?.provision_pct ?? 2}%): <strong>Rp {Number(warrantyData?.provision || 0).toLocaleString('id-ID')}</strong></div>
          </div>
          <form onSubmit={handleCreateWarranty} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', backgroundColor: '#f8fafc', padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0' }}>
              <input placeholder="Serial No" value={warrantyForm.serial_no} onChange={e => setWarrantyForm({ ...warrantyForm, serial_no: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '150px' }} />
              <select value={warrantyForm.sku} onChange={e => setWarrantyForm({ ...warrantyForm, sku: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '170px', backgroundColor: '#fff' }}>
                <option value="">— Pilih produk (SKU) —</option>
                {products.map(p => <option key={p.sku} value={p.sku}>{p.sku} · {p.name}</option>)}
              </select>
              <input placeholder="Masalah" value={warrantyForm.issue} onChange={e => setWarrantyForm({ ...warrantyForm, issue: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '180px' }} />
              <input type="number" placeholder="Estimasi biaya" value={warrantyForm.cost_estimate} onChange={e => setWarrantyForm({ ...warrantyForm, cost_estimate: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', width: '130px' }} />
              <button type="submit" style={{ padding: '0.5rem 0.9rem', backgroundColor: 'var(--accent-color)', color: '#fff', border: 'none', borderRadius: '0.375rem', fontWeight: '600', cursor: 'pointer' }}>+ Buka Tiket</button>
            </form>
          {(warrantyData?.tickets || []).length === 0 ? (
            <div style={{ backgroundColor: '#f8fafc', padding: '2rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
              Belum ada rekaman klaim biaya garansi atau tiket servis aktif yang tercatat.
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.6rem' }}>Tiket</th><th style={{ padding: '0.6rem' }}>Serial</th><th style={{ padding: '0.6rem' }}>Masalah</th><th style={{ padding: '0.6rem' }}>Status</th><th style={{ padding: '0.6rem' }}>Estimasi</th>
                </tr>
              </thead>
              <tbody>
                {warrantyData.tickets.map(t => (
                  <tr key={t.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.6rem', fontWeight: '700' }}>{t.ticket_no}</td>
                    <td style={{ padding: '0.6rem', fontFamily: 'monospace' }}>{t.serial_no}</td>
                    <td style={{ padding: '0.6rem' }}>{t.issue}</td>
                    <td style={{ padding: '0.6rem' }}>{t.status}</td>
                    <td style={{ padding: '0.6rem' }}>Rp {Number(t.cost_estimate || 0).toLocaleString('id-ID')}</td>
                    <td style={{ padding: '0.6rem' }}>
                      <button onClick={() => handleDeleteWarranty(t)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontSize: '0.8rem', fontWeight: '600' }}>Hapus</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
