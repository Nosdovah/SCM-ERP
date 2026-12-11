import { useState, useEffect } from 'react';
import { 
  Send, PackageCheck, Truck, FileText, Barcode, CheckCircle2, Plus, Receipt
} from 'lucide-react';
import { 
  initialSalesOrders, initialDeliveryNotes, initialArInvoices 
} from '../../data/v2Data';
import { apiService } from '../../services/apiService';
import { useLiveData } from '../../hooks/useLiveData';

export default function OutboundV2({ language, activeFeature, onFeatureChange }) {
  const operatorName = (() => {
    try {
      const s = JSON.parse(localStorage.getItem('moai_auth_session') || '{}');
      const u = s.user || s;
      return u.name || u.full_name || u.email || 'operator';
    } catch (err) {
      return 'operator';
    }
  })();
  const [localTab, setLocalTab] = useState('orders'); // 'orders' | 'picking' | 'packing' | 'surat_jalan'
  const activeTab = activeFeature || localTab;
  const [pickTasks, setPickTasks] = useState([]);
  const [pickForm, setPickForm] = useState({ order_id: '', product_sku: '', product_name: '', qty: 1, bin_code: '' });
  const handleCreatePick = (e) => {
    e.preventDefault();
    apiService.outbound.createPickTask({
      order_id: pickForm.order_id, product_sku: pickForm.product_sku.trim(),
      product_name: pickForm.product_name, qty: Number(pickForm.qty) || 0, bin_code: pickForm.bin_code,
      // Without an operator the productivity KPI has nobody to attribute to.
      picked_by: operatorName
    }).then(r => { if (r?.pick_task) setPickTasks(prev => [r.pick_task, ...prev]); });
    setPickForm({ order_id: '', product_sku: '', product_name: '', qty: 1, bin_code: '' });
  };
  useEffect(() => { apiService.outbound.getPickTasks().then(d => { if (Array.isArray(d)) setPickTasks(d); }); }, []);
  // Packing history is server state, not a client-only list.
  useEffect(() => {
    apiService.outbound.getPackTasks().then(d => {
      if (!Array.isArray(d)) return;
      setPackedOrders(d.map((row) => ({
        id: row.id,
        pack_no: row.pack_number,
        so_number: row.so_number || '',
        client: row.client_name || '',
        items: row.items_summary || '',
        box_count: row.packed_boxes ?? row.box_count,
        weight_kg: row.total_weight_kg,
        status: row.status,
      })));
    });
  }, []);

  // Dynamic Sales Orders backed by localStorage
  const [salesOrders, setSalesOrders] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_sales_orders');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load sales orders', e);
    }
    return initialSalesOrders;
  });

  // Dynamic Delivery Notes backed by localStorage
  const [deliveryNotes, setDeliveryNotes] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_delivery_notes');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load delivery notes', e);
    }
    return initialDeliveryNotes;
  });

  const [products, setProducts] = useState([]);
  const [clients, setClients] = useState([]);
  const [bins, setBins] = useState([]);

  // Order Intake (Flow #13 / F13) state
  const [showNewSOModal, setShowNewSOModal] = useState(false);
  const [soSuccessBanner, setSoSuccessBanner] = useState(null);
  const [newSoForm, setNewSoForm] = useState({
    client_name: '',
    sku: '',
    qty: 1,
    unit_price: 0,
    priority: 'Normal',
    notes: ''
  });

  // Delivery Note modal
  const [showSJModal, setShowSJModal] = useState(false);
  const [selectedSO, setSelectedSO] = useState(null);
  const [sjSuccessBanner, setSjSuccessBanner] = useState(null);
  const [sjError, setSjError] = useState(null);
  const [sjBusy, setSjBusy] = useState(false);
  const [sjForm, setSjForm] = useState({ 
    driver_name: '', 
    vehicle_no: '', 
    note: '' 
  });

  // Wave Picking state
  const [wavePickingState, setWavePickingState] = useState('IDLE');

  // Packing Station state
  const [packedOrders, setPackedOrders] = useState([]);
  const [currentPackForm, setCurrentPackForm] = useState({
    so_number: '',
    box_count: 1,
    weight_kg: 0,
    notes: ''
  });
  const [packSuccessMsg, setPackSuccessMsg] = useState(null);

  const isId = language === 'id';
  const formatIDR = (val) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(val || 0);

  // REST API Mount Fetch + live re-fetch (SSE)
  const loadOutbound = () => {
    apiService.outbound.getSalesOrders().then(data => {
      if (data && Array.isArray(data)) {
        setSalesOrders(data);
        try { localStorage.setItem('moai_v2_sales_orders', JSON.stringify(data)); } catch (err) { console.debug(err); }
      }
    });
    apiService.outbound.getDeliveryNotes().then(data => {
      if (data && Array.isArray(data)) {
        setDeliveryNotes(data);
        try { localStorage.setItem('moai_v2_delivery_notes', JSON.stringify(data)); } catch (err) { console.debug(err); }
      }
    });
    apiService.masterData.getProducts().then(data => {
      if (data && Array.isArray(data)) setProducts(data);
    });
    apiService.masterData.getClients().then(data => {
      if (data && Array.isArray(data)) setClients(data);
    });
    apiService.masterData.getBins().then(data => {
      if (data && Array.isArray(data)) setBins(data);
    });
  };
  useEffect(loadOutbound, []);
  useLiveData(loadOutbound, ['sales_orders', 'delivery_notes', 'products']);

  // Flow #13 Order Intake Handler
  const handleCreateSO = (e) => {
    e.preventDefault();
    const qty = Number(newSoForm.qty) || 1;
    const unitPrice = Number(newSoForm.unit_price) || 0;
    const total = qty * unitPrice;

    const foundProd = products.find(p => p.sku === newSoForm.sku);
    const prodName = foundProd ? foundProd.name : newSoForm.sku;

    const nextNumber = String(salesOrders.length + 104).padStart(4, '0');
    const newSO = {
      id: `so-${Date.now()}`,
      so_number: `SO-2026-${nextNumber}`,
      client_name: newSoForm.client_name,
      order_date: new Date().toISOString().substring(0, 10),
      status: 'ALLOCATED',
      priority: newSoForm.priority,
      total: total,
      items: [{ name: prodName, qty: qty, sku: newSoForm.sku }]
    };

    const updated = [newSO, ...salesOrders];
    setSalesOrders(updated);
    apiService.outbound.createSalesOrder(newSO);
    try {
      localStorage.setItem('moai_v2_sales_orders', JSON.stringify(updated));
    } catch (err) {
      console.error('Failed to save sales orders to localStorage', err);
    }

    setSoSuccessBanner(
      isId
        ? `Sales Order ${newSO.so_number} berhasil diterbitkan untuk ${newSO.client_name}! Stok teralokasi.`
        : `Sales Order ${newSO.so_number} successfully issued for ${newSO.client_name}! Stock allocated.`
    );
    setShowNewSOModal(false);
  };

  const handleStartWavePicking = () => {
    setWavePickingState('IN_PROGRESS');
    apiService.outbound.wavePicking({ order_ids: ['so-02', 'so-03'] });
    setTimeout(() => {
      setWavePickingState('COMPLETED');
    }, 400);
  };

  // Packing used to fabricate the client, the items and the pack number from a
  // hardcoded SO-2026-0103 / "Diskominfo" branch, then push it to the screen
  // before the API answered. The pack now derives from the selected SO and the
  // operator, and the row comes back from the server (QA run 3 §6).
  const handleExecutePacking = async (e) => {
    e.preventDefault();
    const so = salesOrders.find(s => s.so_number === currentPackForm.so_number);
    if (!so) {
      setPackSuccessMsg(isId ? 'Pilih Sales Order yang akan dipacking terlebih dahulu.' : 'Choose a sales order first.');
      return;
    }
    const boxes = Number(currentPackForm.box_count) || 1;
    const itemsSummary = (so.items || []).map(i => `${i.qty}x ${i.name || i.product_name || i.sku}`).join(', ');
    try {
      const res = await apiService.outbound.createPackTask({
        so_number: so.so_number,
        client_name: so.client_name,
        items_summary: itemsSummary,
        box_count: boxes,
        packed_boxes: boxes,
        total_weight_kg: Number(currentPackForm.weight_kg) || 0,
        packed_by: operatorName,
        status: 'COMPLETED'
      });
      // The endpoint answers with the pack row itself (no wrapper key).
      const row = res && (res.pack_task || res.pack || res);
      if (!row || !row.pack_number) throw new Error('Server tidak mengembalikan data packing');
      setPackedOrders(prev => [{
        id: row.id,
        pack_no: row.pack_number,
        so_number: row.so_number || so.so_number,
        client: row.client_name || so.client_name,
        items: row.items_summary || itemsSummary,
        box_count: row.box_count,
        weight_kg: row.total_weight_kg,
        status: row.status
      }, ...prev]);
      setPackSuccessMsg(isId
        ? `Paket ${row.pack_number} (${so.so_number}) berhasil disegel oleh ${row.packed_by || operatorName} — tercatat di worker-performance.`
        : `Package ${row.pack_number} sealed by ${row.packed_by || operatorName}.`);
    } catch (err) {
      setPackSuccessMsg(`${isId ? 'Gagal menyimpan packing' : 'Packing failed'}: ${err.message}`);
    }
  };

  // Flow #15 is server-driven. The old handler invented an SJ number, pushed a
  // SHIPPED row into localStorage and announced "GI posted / AR drafted" without
  // calling the API, so stock never moved and Finance never saw an invoice
  // (QA run 3 §3.1). Every step now posts to the state machine and reloads.
  const handleCreateSJ = async (e) => {
    e.preventDefault();
    if (!selectedSO) return;
    setSjBusy(true);
    setSjError(null);
    try {
      const res = await apiService.outbound.createDeliveryNote({
        so_id: selectedSO.id,
        so_number: selectedSO.so_number,
        driver_name: sjForm.driver_name,
        vehicle_no: sjForm.vehicle_no,
        note: sjForm.note
      });
      const sj = res && res.delivery_note;
      if (!sj) throw new Error('Server tidak mengembalikan surat jalan');
      setSjSuccessBanner(
        isId
          ? `Surat Jalan ${sj.sj_number} dibuat (DRAFT). Stok belum berkurang — klik “Kirim (GI)” untuk mengeluarkan barang.`
          : `Delivery note ${sj.sj_number} created (DRAFT). Stock is unchanged until you ship it.`
      );
      setShowSJModal(false);
      setSjForm({ driver_name: '', vehicle_no: '', note: '' });
      loadOutbound();
    } catch (err) {
      setSjError(err.message);
    } finally {
      setSjBusy(false);
    }
  };

  const advanceSJ = async (dn, action) => {
    setSjBusy(true);
    setSjError(null);
    try {
      const fn = action === 'ship'
        ? apiService.outbound.shipDeliveryNote
        : action === 'deliver'
          ? apiService.outbound.deliverDeliveryNote
          : apiService.outbound.pickDeliveryNote;
      const res = await fn(dn.id);
      const inv = res && res.invoice;
      setSjSuccessBanner(
        action === 'ship'
          ? `${dn.sj_number} SHIPPED — ${(res && res.movements ? res.movements.length : 0)} movement GI tercatat, stok berkurang.`
          : action === 'deliver'
            ? `${dn.sj_number} DELIVERED — ${inv ? `${inv.inv_no} terbit (Rp ${Number(inv.amount || 0).toLocaleString('id-ID')})` : 'AR sudah ada sebelumnya'}.`
            : `${dn.sj_number} PICKED — belum ada pergerakan stok.`
      );
      loadOutbound();
    } catch (err) {
      setSjError(`${dn.sj_number}: ${err.message}`);
    } finally {
      setSjBusy(false);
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
            <Send size={18} /> MODUL 4 — OUTBOUND / SALES & FULFILLMENT
          </div>
          <h1 style={{ fontSize: '1.5rem', fontWeight: '800', color: 'var(--primary-color)', margin: '0.25rem 0 0 0' }}>
            {isId ? 'Pesanan Penjualan, Picking Engine & Surat Jalan' : 'Sales Orders, Picking Engine & Delivery Notes'}
          </h1>
          <p style={{ margin: '0.25rem 0 0 0', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
            {isId 
              ? 'Alokasi stok available, single/wave picking, packing station, dan penerbitan Surat Jalan (GI resmi).' 
              : 'Available stock allocation, single/wave picking, packing station, and official Goods Issue (GI) Delivery Notes.'}
          </p>
        </div>

        {/* Tab switchers */}
        <div style={{ display: 'flex', gap: '0.25rem', backgroundColor: '#f1f5f9', padding: '0.25rem', borderRadius: '0.5rem' }}>
          {[
            { id: 'orders', label: 'Sales Orders', icon: FileText },
            { id: 'picking', label: 'Picking Engine (Single/Wave)', icon: PackageCheck },
            { id: 'packing', label: 'Packing Station', icon: Barcode },
            { id: 'surat_jalan', label: isId ? 'Surat Jalan (GI)' : 'Delivery Notes', icon: Truck }
          ].map(t => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                id={`tab-outbound-${t.id}`}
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
      {/* TAB 1: SALES ORDERS (ORDER INTAKE - FLOW #13) */}
      {/* ========================================================================= */}
      {/* Delivery-note feedback lives outside the tabs: an error raised while
          working in the Delivery Notes tab used to be invisible (silent fail). */}
      {sjSuccessBanner && (
        <div id="sj-success-banner" style={{ backgroundColor: '#eff6ff', border: '1px solid #bfdbfe', padding: '0.85rem 1.25rem', borderRadius: '0.5rem', color: '#1e40af', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.875rem', fontWeight: '600' }}>
          <CheckCircle2 size={18} />
          <span>{sjSuccessBanner}</span>
        </div>
      )}

      {sjError && (
        <div id="sj-error" style={{ backgroundColor: '#fef2f2', border: '1px solid #fecaca', padding: '0.85rem 1.25rem', borderRadius: '0.5rem', color: '#b91c1c', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', fontSize: '0.875rem', fontWeight: '600' }}>
          <span>{sjError}</span>
          <button onClick={() => setSjError(null)} style={{ background: 'none', border: 'none', color: '#b91c1c', cursor: 'pointer', fontWeight: '700' }}>×</button>
        </div>
      )}

      {activeTab === 'orders' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* Header Action Bar */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#ffffff', padding: '0.85rem 1.25rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem', color: 'var(--primary-color)' }}>
                {isId ? 'Daftar Pesanan Penjualan (Sales Orders)' : 'Sales Orders List'}
              </h3>
              <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                {isId ? 'Flow #13: Order intake klien dan alokasi stok terkomitmen' : 'Flow #13: Client order intake & committed stock allocation'}
              </span>
            </div>
            <button
              id="btn-create-sales-order"
              onClick={() => setShowNewSOModal(true)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: '0.5rem',
                backgroundColor: 'var(--accent-color)', color: '#ffffff',
                border: 'none', padding: '0.55rem 1.15rem', borderRadius: '0.5rem',
                fontWeight: '700', fontSize: '0.85rem', cursor: 'pointer'
              }}
            >
              <Plus size={16} /> {isId ? '+ Buat Sales Order Baru' : '+ Create Sales Order'}
            </button>
          </div>

          {soSuccessBanner && (
            <div id="so-success-banner" style={{ backgroundColor: '#ecfdf5', border: '1px solid #a7f3d0', padding: '0.85rem 1.25rem', borderRadius: '0.5rem', color: '#047857', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.875rem', fontWeight: '600' }}>
              <CheckCircle2 size={18} />
              <span>{soSuccessBanner}</span>
            </div>
          )}



          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem 1rem' }}>No. Sales Order</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Nama Klien</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Tgl Order</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Prioritas</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Nilai Order</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Aksi Pemenuhan</th>
                </tr>
              </thead>
              <tbody>
                {salesOrders.map(so => (
                  <tr key={so.id} id={`so-row-${so.so_number}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace', fontWeight: '700', color: 'var(--primary-color)' }}>
                      {so.so_number}
                    </td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '600' }}>
                      {so.client_name}
                      {so.items && so.items.length > 0 && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>
                          {so.items.map(it => `${it.qty}x ${it.name || it.product_name || it.sku}`).join(', ')}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>{so.order_date}</td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <span style={{ 
                        fontSize: '0.75rem', fontWeight: '700', padding: '0.2rem 0.5rem', borderRadius: '0.25rem',
                        backgroundColor: so.priority === 'High' ? '#fee2e2' : '#eff6ff',
                        color: so.priority === 'High' ? '#991b1b' : '#1d4ed8'
                      }}>
                        {so.priority}
                      </span>
                    </td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '700' }}>
                      {formatIDR(so.total)}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <span style={{ 
                        fontSize: '0.75rem', fontWeight: '800', padding: '0.2rem 0.5rem', borderRadius: '0.25rem',
                        backgroundColor: so.status === 'DELIVERED' ? '#ecfdf5' : so.status === 'SHIPPED' ? '#f0fdf4' : '#fef3c7',
                        color: so.status === 'DELIVERED' ? '#047857' : so.status === 'SHIPPED' ? '#15803d' : '#b45309'
                      }}>
                        {so.status}
                      </span>
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      {(() => {
                        // The label used to read "✓ Selesai / Terkirim" for any
                        // status that was not PICKING/ALLOCATED — including a
                        // CONFIRMED order with no delivery note at all.
                        const sj = deliveryNotes.find(d => d.so_number === so.so_number && String(d.status || '').toUpperCase() !== 'VOID');
                        const canIssue = !sj && ['DRAFT', 'CONFIRMED', 'PICKING', 'ALLOCATED'].includes(String(so.status || '').toUpperCase());
                        if (canIssue) {
                          return (
                            <button
                              id={`btn-issue-sj-${so.so_number}`}
                              onClick={() => { setSelectedSO(so); setShowSJModal(true); }}
                              style={{ backgroundColor: 'var(--accent-color)', color: '#ffffff', border: 'none', padding: '0.35rem 0.75rem', borderRadius: '0.375rem', fontSize: '0.75rem', fontWeight: '600', cursor: 'pointer' }}
                            >
                              Terbitkan Surat Jalan
                            </button>
                          );
                        }
                        const label = !sj
                          ? 'Belum ada surat jalan'
                          : sj.status === 'DELIVERED'
                            ? `✓ Terkirim & ditagih (${sj.sj_number})`
                            : sj.status === 'SHIPPED'
                              ? `SJ ${sj.sj_number} terkirim — belum delivered`
                              : `SJ ${sj.sj_number} ${sj.status}`;
                        return (
                          <span style={{ fontSize: '0.75rem', color: sj && sj.status === 'DELIVERED' ? '#047857' : '#b45309', fontWeight: '700' }}>
                            {label}
                          </span>
                        );
                      })()}
                      <button onClick={() => { if (window.confirm(`Void SO ${so.so_number}?`)) apiService.outbound.soCrud.remove(so.id || so.so_number).then(loadOutbound); }} style={{ display: 'block', marginTop: '0.3rem', background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontSize: '0.75rem', fontWeight: '600' }}>Void</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: PICKING ENGINE */}
      {/* ========================================================================= */}
      {activeTab === 'picking' && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1.25rem' }}>
          {/* Single Picking */}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <span style={{ backgroundColor: '#eff6ff', color: '#1d4ed8', fontSize: '0.75rem', fontWeight: '800', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', width: 'fit-content' }}>
              SINGLE ORDER PICKING
            </span>
            <h3 style={{ margin: 0, color: 'var(--primary-color)' }}>Untuk Order Corporate & B2B Besar</h3>
            <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              1 Picker dialokasikan untuk menyelesaikan 1 nomor SO secara penuh. Daftar item diurutkan berdasarkan urutan bin terdekat: <strong>Zone → Rack → Shelf → Level</strong>.
            </p>
            <form onSubmit={handleCreatePick} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', backgroundColor: '#f8fafc', padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0', marginBottom: '0.75rem' }}>
              <select value={pickForm.order_id} onChange={e => setPickForm({ ...pickForm, order_id: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '170px', backgroundColor: '#fff' }}>
                <option value="">— Pilih Sales Order —</option>
                {salesOrders.map(so => <option key={so.id} value={so.so_number}>{so.so_number} ({so.client_name})</option>)}
              </select>
              <select value={pickForm.product_sku} onChange={e => setPickForm({ ...pickForm, product_sku: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '170px', backgroundColor: '#fff' }}>
                <option value="">— Pilih produk (SKU) —</option>
                {products.map(p => <option key={p.sku} value={p.sku}>{p.sku} · {p.name}</option>)}
              </select>
              <input type="number" placeholder="Qty" value={pickForm.qty} onChange={e => setPickForm({ ...pickForm, qty: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', width: '70px' }} />
              <select value={pickForm.bin_code} onChange={e => setPickForm({ ...pickForm, bin_code: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', width: '140px', backgroundColor: '#fff' }}>
                <option value="">— Bin —</option>
                {bins.map(b => <option key={b.id || b.code} value={b.code}>{b.code}</option>)}
              </select>
              <button type="submit" style={{ padding: '0.5rem 0.9rem', backgroundColor: '#1d4ed8', color: '#fff', border: 'none', borderRadius: '0.375rem', fontWeight: '600', cursor: 'pointer' }}>+ Single Pick</button>
            </form>
            <div style={{ backgroundColor: '#f8fafc', padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0', fontSize: '0.8rem' }}>
              {pickTasks.filter(t => !t.batch_number).length === 0 ? (
                <div>Belum ada task single-pick aktif.</div>
              ) : pickTasks.filter(t => !t.batch_number).slice(0, 3).map(t => (
                <div key={t.id} style={{ padding: '0.2rem 0', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>{t.pick_number || t.id} · {t.product_sku || t.product_name} x{t.qty} ({t.bin_code}) <button onClick={() => { if (window.confirm('Hapus task pick ini?')) apiService.outbound.pickCrud.remove(t.id).then(loadOutbound); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontWeight: '800' }}>✕</button></div>
              ))}
            </div>
          </div>

          {/* Wave Picking */}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <span style={{ backgroundColor: '#f5f3ff', color: '#6d28d9', fontSize: '0.75rem', fontWeight: '800', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', width: 'fit-content' }}>
              BULK / WAVE PICKING
            </span>
            <h3 style={{ margin: 0, color: 'var(--primary-color)' }}>Untuk Volume Tinggi & Retail E-Commerce</h3>
            <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-muted)' }}>
              Agregasi kuantitas item yang sama dari 10+ Sales Order sekaligus. Petugas mengambil sekali di rak lalu memilah ke staging bin (put-to-light).
            </p>
            <div style={{ backgroundColor: '#f8fafc', padding: '0.75rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0', fontSize: '0.8rem' }}>
              {pickTasks.filter(t => t.batch_number).length === 0 ? (
                <div>Belum ada wave batch.</div>
              ) : pickTasks.filter(t => t.batch_number).slice(0, 3).map(t => (
                <div key={t.id} style={{ padding: '0.2rem 0' }}>{t.batch_number} · {t.assigned_orders?.length || 0} SO · {t.total_lines} line</div>
              ))}
              <div style={{ marginTop: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <button 
                  id="btn-wave-picking"
                  onClick={handleStartWavePicking}
                  style={{ backgroundColor: wavePickingState === 'COMPLETED' ? '#047857' : '#6d28d9', color: '#ffffff', border: 'none', padding: '0.45rem 0.85rem', borderRadius: '0.375rem', fontSize: '0.75rem', fontWeight: '600', cursor: 'pointer' }}
                >
                  {wavePickingState === 'IDLE' ? 'Mulai Wave Picking Teragregasi' : wavePickingState === 'IN_PROGRESS' ? 'Memproses Pengambilan...' : '✓ Wave Picking Selesai (Staging)'}
                </button>
              </div>
              {wavePickingState !== 'IDLE' && (
                <div id="wave-picking-status" style={{ marginTop: '0.5rem', color: wavePickingState === 'COMPLETED' ? '#047857' : '#6d28d9', fontWeight: '700', fontSize: '0.75rem' }}>
                  {wavePickingState === 'COMPLETED' ? '✓ Batch selesai dipilah ke keranjang staging put-to-light' : 'Sedang memindai bin teragregasi di rak SP-*'}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: PACKING STATION */}
      {/* ========================================================================= */}
      {activeTab === 'packing' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {/* Packing form & Station info */}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <span style={{ backgroundColor: '#f0fdf4', color: '#166534', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', fontSize: '0.75rem', fontWeight: '700' }}>
                  MEJA PACKING 01 (AKTIF)
                </span>
                <h3 style={{ margin: '0.4rem 0 0 0', color: 'var(--primary-color)' }}>
                  Packing Station & Verifikasi Barcode Dus
                </h3>
                <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                  Verifikasi fisik unit hasil picking, cetak barcode packing list, input jumlah koli/dus, dan penimbangan berat total sebelum Surat Jalan terbit.
                </p>
              </div>
            </div>

            {packSuccessMsg && (
              <div id="pack-success-alert" style={{ backgroundColor: '#ecfdf5', border: '1px solid #a7f3d0', padding: '0.75rem 1rem', borderRadius: '0.5rem', color: '#047857', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem' }}>
                <CheckCircle2 size={18} />
                <span>{packSuccessMsg}</span>
              </div>
            )}

            <form onSubmit={handleExecutePacking} style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr) auto', gap: '1rem', alignItems: 'flex-end', backgroundColor: '#f8fafc', padding: '1rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0' }}>
              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Nomor Sales Order</label>
                <select 
                  id="pack-select-so"
                  value={currentPackForm.so_number} 
                  onChange={e => setCurrentPackForm({ ...currentPackForm, so_number: e.target.value })}
                  style={{ width: '100%', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                >
                  {salesOrders.map(so => (
                    <option key={so.id} value={so.so_number}>{so.so_number} ({so.client_name})</option>
                  ))}
                </select>
              </div>

              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Jumlah Koli / Box</label>
                <input 
                  id="pack-box-count"
                  type="number" 
                  min="1" 
                  value={currentPackForm.box_count}
                  onChange={e => setCurrentPackForm({ ...currentPackForm, box_count: Number(e.target.value) })}
                  style={{ width: '100%', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                />
              </div>

              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Berat Total (Kg)</label>
                <input 
                  id="pack-weight"
                  type="number" 
                  step="0.1" 
                  value={currentPackForm.weight_kg}
                  onChange={e => setCurrentPackForm({ ...currentPackForm, weight_kg: Number(e.target.value) })}
                  style={{ width: '100%', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                />
              </div>

              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Kondisi / Segel</label>
                <input 
                  id="pack-notes"
                  type="text" 
                  value={currentPackForm.notes}
                  onChange={e => setCurrentPackForm({ ...currentPackForm, notes: e.target.value })}
                  style={{ width: '100%', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                />
              </div>

              <button 
                id="btn-confirm-pack"
                type="submit"
                style={{ backgroundColor: 'var(--accent-color)', color: '#ffffff', border: 'none', padding: '0.55rem 1rem', borderRadius: '0.375rem', fontWeight: '600', fontSize: '0.85rem', cursor: 'pointer', height: 'fit-content' }}
              >
                Segel Dus & Cetak Label
              </button>
            </form>
          </div>

          {/* Packing History Table */}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
            <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid var(--border-color)', fontWeight: '700', color: 'var(--primary-color)' }}>
              Daftar Paket Siap Kirim (Packing Completed)
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem 1rem' }}>No. Pack</th>
                  <th style={{ padding: '0.75rem 1rem' }}>No. Sales Order</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Klien</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Rincian Barang</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Koli & Berat</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {packedOrders.map(p => (
                  <tr key={p.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace', fontWeight: '700', color: 'var(--primary-color)' }}>{p.pack_no}</td>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace' }}>{p.so_number}</td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '600' }}>{p.client}</td>
                    <td style={{ padding: '0.75rem 1rem' }}>{p.items}</td>
                    <td style={{ padding: '0.75rem 1rem' }}>{p.box_count} Dus ({p.weight_kg} kg)</td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <span style={{ backgroundColor: '#ecfdf5', color: '#047857', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', fontSize: '0.75rem', fontWeight: '700' }}>
                        ✓ {p.status}
                      </span>
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <button onClick={() => { if (window.confirm(`Hapus paket ${p.pack_no}?`)) { setPackedOrders(packedOrders.filter(x => x.id !== p.id)); apiService.outbound.packCrud.remove(p.id); } }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontSize: '0.8rem', fontWeight: '600' }}>✕</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: SURAT JALAN & GI (FLOW #15) */}
      {/* ========================================================================= */}
      {activeTab === 'surat_jalan' && (
        <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ backgroundColor: '#ecfdf5', border: '1px solid #a7f3d0', padding: '1rem', borderRadius: '0.5rem', color: '#047857', fontSize: '0.85rem' }}>
            <strong>Aturan Bisnis Flow #15:</strong> Surat Jalan dibuat sebagai <strong>DRAFT</strong> (stok belum berubah). Klik <strong>Kirim (GI)</strong> untuk mencatat pengeluaran stok resmi <em>GI (Goods Issue)</em>, lalu <strong>Tandai Delivered</strong> untuk menerbitkan Invoice Piutang (AR) dari nilai surat jalan — itulah saat pendapatan diakui.
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            {deliveryNotes.map(dn => (
              <div 
                key={dn.id} 
                id={`sj-card-${dn.sj_number}`} 
                style={{ 
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center', 
                  padding: '1rem', backgroundColor: '#f8fafc', borderRadius: '0.5rem', 
                  border: '1px solid #e2e8f0' 
                }}
              >
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <span style={{ 
                      backgroundColor: dn.status === 'DELIVERED' ? '#ecfdf5' : '#eff6ff', 
                      color: dn.status === 'DELIVERED' ? '#047857' : '#1d4ed8', 
                      fontSize: '0.7rem', fontWeight: '800', padding: '0.2rem 0.5rem', borderRadius: '0.25rem' 
                    }}>
                      {dn.status}
                    </span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                      Tgl: {dn.delivered_at || dn.shipped_at || dn.created_at || '—'}
                    </span>
                  </div>
                  <div style={{ fontWeight: '700', fontSize: '1.05rem', marginTop: '0.35rem', color: 'var(--primary-color)' }}>
                    {dn.sj_number} <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>(Ref: {dn.so_number})</span>
                  </div>
                  <div style={{ fontSize: '0.85rem', color: '#1e293b', marginTop: '0.2rem' }}>
                    Klien: <strong>{dn.client_name}</strong> · Pengemudi: <strong>{dn.driver_name}</strong> ({dn.vehicle_no})
                  </div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
                    Barang: {(dn.items || []).length
                      ? dn.items.map(it => `${it.qty}x ${it.product_name || it.sku}`).join(', ')
                      : (dn.items_summary || '—')}
                    {dn.total ? ` · Rp ${Number(dn.total).toLocaleString('id-ID')}` : ''}
                  </div>
                </div>

                <div style={{ textAlign: 'right', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                  <div style={{ fontSize: '0.8rem', color: dn.status === 'DELIVERED' ? '#047857' : 'var(--text-muted)', fontWeight: '700', display: 'flex', alignItems: 'center', gap: '0.25rem', justifyContent: 'flex-end' }}>
                    <Receipt size={14} />
                    {dn.status === 'DELIVERED' ? 'AR invoice terbit' : dn.status === 'SHIPPED' ? 'GI tercatat · AR menunggu delivered' : 'Belum ada GI / AR'}
                  </div>
                  <div style={{ display: 'flex', gap: '0.35rem', justifyContent: 'flex-end' }}>
                    {(dn.status === 'DRAFT' || !dn.status) && (
                      <button id={`btn-sj-ship-${dn.sj_number}`} disabled={sjBusy} onClick={() => advanceSJ(dn, 'ship')} style={{ backgroundColor: '#1d4ed8', color: '#fff', border: 'none', borderRadius: '0.375rem', padding: '0.3rem 0.6rem', fontSize: '0.75rem', fontWeight: '700', cursor: sjBusy ? 'wait' : 'pointer' }}>Kirim (GI)</button>
                    )}
                    {dn.status === 'PICKED' && (
                      <button id={`btn-sj-ship-${dn.sj_number}`} disabled={sjBusy} onClick={() => advanceSJ(dn, 'ship')} style={{ backgroundColor: '#1d4ed8', color: '#fff', border: 'none', borderRadius: '0.375rem', padding: '0.3rem 0.6rem', fontSize: '0.75rem', fontWeight: '700', cursor: sjBusy ? 'wait' : 'pointer' }}>Kirim (GI)</button>
                    )}
                    {dn.status === 'SHIPPED' && (
                      <button id={`btn-sj-deliver-${dn.sj_number}`} disabled={sjBusy} onClick={() => advanceSJ(dn, 'deliver')} style={{ backgroundColor: '#047857', color: '#fff', border: 'none', borderRadius: '0.375rem', padding: '0.3rem 0.6rem', fontSize: '0.75rem', fontWeight: '700', cursor: sjBusy ? 'wait' : 'pointer' }}>Tandai Delivered (AR)</button>
                    )}
                  </div>
                  <button onClick={() => { if (window.confirm(`Void SJ ${dn.sj_number}?`)) apiService.outbound.dnCrud.remove(dn.id).then(loadOutbound); }} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontSize: '0.75rem', fontWeight: '600' }}>Void</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: BUAT SALES ORDER BARU (FLOW #13 ORDER INTAKE) */}
      {/* ========================================================================= */}
      {showNewSOModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100%', height: '100%', backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', width: '540px', maxWidth: '90%', padding: '1.5rem', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.2)' }}>
            <h3 style={{ margin: '0 0 0.5rem 0', color: 'var(--primary-color)' }}>
              {isId ? 'Buat Pesanan Penjualan Baru (Sales Order)' : 'Create New Sales Order'}
            </h3>
            <p style={{ margin: '0 0 1rem 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              {isId ? 'Entri pesanan pelanggan baru untuk memicu proses outbound (Flow #13).' : 'Customer order intake to initiate outbound fulfillment flow.'}
            </p>

            <form onSubmit={handleCreateSO} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Nama Klien / Pembeli</label>
                <select
                  id="so-client-name"
                  required
                  value={newSoForm.client_name}
                  onChange={e => setNewSoForm({ ...newSoForm, client_name: e.target.value })}
                  style={{ width: '100%', padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem', backgroundColor: '#fff' }}
                >
                  <option value="">— Pilih klien —</option>
                  {clients.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                </select>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '0.5rem' }}>
                <div>
                  <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Pilih Produk</label>
                  <select
                    id="so-sku-select"
                    value={newSoForm.sku}
                    onChange={e => {
                      const selSku = e.target.value;
                      const prod = products.find(p => p.sku === selSku);
                      setNewSoForm({ 
                        ...newSoForm, 
                        sku: selSku, 
                        unit_price: prod ? prod.unit_price : newSoForm.unit_price 
                      });
                    }}
                    style={{ width: '100%', padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                  >
                    <option value="">-- Pilih Produk --</option>
                    {products.map(p => (
                      <option key={p.id} value={p.sku}>
                        {p.sku} — {p.name} (Stok: {p.stock ?? p.stock_on_hand ?? 0})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Kuantitas (Qty)</label>
                  <input
                    id="so-qty"
                    type="number"
                    min="1"
                    required
                    value={newSoForm.qty}
                    onChange={e => setNewSoForm({ ...newSoForm, qty: Number(e.target.value) })}
                    style={{ width: '100%', padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                <div>
                  <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Harga Satuan (IDR)</label>
                  <input
                    id="so-unit-price"
                    type="number"
                    required
                    value={newSoForm.unit_price}
                    onChange={e => setNewSoForm({ ...newSoForm, unit_price: Number(e.target.value) })}
                    style={{ width: '100%', padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-muted)' }}>Prioritas</label>
                  <select
                    id="so-priority"
                    value={newSoForm.priority}
                    onChange={e => setNewSoForm({ ...newSoForm, priority: e.target.value })}
                    style={{ width: '100%', padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', marginTop: '0.25rem' }}
                  >
                    <option value="High">Tinggi (High)</option>
                    <option value="Medium">Sedang (Medium)</option>
                    <option value="Low">Rendah (Low)</option>
                  </select>
                </div>
              </div>

              <div style={{ backgroundColor: '#f8fafc', padding: '0.75rem', borderRadius: '0.375rem', fontSize: '0.8rem', border: '1px solid #e2e8f0' }}>
                Total Nilai Order: <strong>{formatIDR((Number(newSoForm.qty) || 1) * (Number(newSoForm.unit_price) || 0))}</strong>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.5rem' }}>
                <button type="button" onClick={() => setShowNewSOModal(false)} style={{ padding: '0.5rem 1rem', border: '1px solid var(--border-color)', borderRadius: '0.375rem', backgroundColor: 'transparent', cursor: 'pointer' }}>Batal</button>
                <button id="btn-submit-so" type="submit" style={{ padding: '0.5rem 1.25rem', border: 'none', borderRadius: '0.375rem', backgroundColor: 'var(--accent-color)', color: '#ffffff', fontWeight: '700', cursor: 'pointer' }}>Terbitkan Sales Order</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: TERBITKAN SURAT JALAN (FLOW #15) */}
      {/* ========================================================================= */}
      {showSJModal && selectedSO && (
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100%', height: '100%', backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', width: '500px', maxWidth: '90%', padding: '1.5rem', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.2)' }}>
            <h3 style={{ margin: '0 0 1rem 0', color: 'var(--primary-color)' }}>Terbitkan Surat Jalan ({selectedSO.so_number})</h3>
            <form onSubmit={handleCreateSJ} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '600' }}>Nama Pengemudi / Driver</label>
                <input id="sj-driver-name" type="text" required value={sjForm.driver_name} onChange={e => setSjForm({ ...sjForm, driver_name: e.target.value })} style={{ width: '100%', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem' }} />
              </div>

              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '600' }}>Nomor Polisi Kendaraan</label>
                <input id="sj-vehicle-no" type="text" required value={sjForm.vehicle_no} onChange={e => setSjForm({ ...sjForm, vehicle_no: e.target.value })} style={{ width: '100%', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem' }} />
              </div>

              <div>
                <label style={{ fontSize: '0.75rem', fontWeight: '600' }}>Catatan Pengiriman</label>
                <input id="sj-note" type="text" value={sjForm.note} onChange={e => setSjForm({ ...sjForm, note: e.target.value })} style={{ width: '100%', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem' }} />
              </div>

              <div style={{ backgroundColor: '#eff6ff', padding: '0.75rem', borderRadius: '0.375rem', fontSize: '0.8rem', color: '#1e40af' }}>
                Konfirmasi ini akan memicu posting mutasi <strong>GI (-)</strong> pada stock movements, sinkronisasi ke tabel Delivery Notes, dan auto-draft Faktur Piutang (AR) ke Finance.
              </div>

              {sjError && (
                <div id="sj-modal-error" style={{ backgroundColor: '#fef2f2', border: '1px solid #fecaca', padding: '0.6rem 0.75rem', borderRadius: '0.375rem', color: '#b91c1c', fontSize: '0.8rem', fontWeight: '600' }}>
                  {sjError}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.5rem' }}>
                <button type="button" onClick={() => { setShowSJModal(false); setSjError(null); }} style={{ padding: '0.5rem 1rem', border: '1px solid var(--border-color)', borderRadius: '0.375rem', backgroundColor: 'transparent', cursor: 'pointer' }}>Batal</button>
                <button id="btn-confirm-sj" type="submit" disabled={sjBusy} style={{ padding: '0.5rem 1.25rem', border: 'none', borderRadius: '0.375rem', backgroundColor: 'var(--accent-color)', color: '#ffffff', fontWeight: '600', cursor: sjBusy ? 'wait' : 'pointer' }}>{sjBusy ? 'Memproses…' : 'Konfirmasi & Terbitkan'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
