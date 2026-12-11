import { useState, useEffect, useMemo } from 'react';
import { 
  Cpu, Wrench, Layers, Plus, CheckCircle2, AlertTriangle, RefreshCw
} from 'lucide-react';
import { initialBOM, initialAssemblyOrders, initialProducts } from '../../data/v2Data';
import { apiService } from '../../services/apiService';
import { useLiveData } from '../../hooks/useLiveData';

const generateAssemblySerial = () => `SN-ARES-PC-${Math.floor(1000 + Math.random() * 9000)}`;

// Normalise the BOM payload from GET /api/v2/assembly/boms into the UI shape.
// API components carry component_sku/component_name/qty/scrap_pct but no cost,
// while the UI reads sku/name/qty/is_serial/cost. Unit cost & the serial flag are
// enriched from the product master (cost_price / is_serial) so the roll-up HPP is real.
function normalizeBOM(raw, products) {
  const empty = {
    target_product_id: '', target_sku: '', output_sku: '', product_name: '',
    name: '', version: '1.0', labor_cost: 0, overhead_cost: 0, components: []
  };
  if (!raw || typeof raw !== 'object') return empty;
  const list = Array.isArray(products) ? products : [];
  const target = list.find(p => p && p.sku === raw.target_sku) || {};
  const components = (Array.isArray(raw.components) ? raw.components : []).map(c => {
    const sku = c.component_sku || c.sku || '';
    const prod = list.find(x => x && x.sku === sku) || {};
    return {
      sku,
      name: c.component_name || c.name || prod.name || '',
      qty: Number(c.qty) || 0,
      scrap_pct: Number(c.scrap_pct) || 0,
      is_serial: (c.is_serial !== undefined) ? c.is_serial : !!prod.is_serial,
      cost: (c.cost !== undefined && c.cost !== null) ? Number(c.cost) : (Number(prod.cost_price) || 0)
    };
  });
  const output_sku = raw.target_sku || raw.output_sku || target.sku || '';
  return {
    ...empty,
    target_product_id: raw.target_product_id || target.id || '',
    target_sku: output_sku,
    output_sku,
    product_name: raw.product_name || target.name || raw.name || '',
    name: raw.name || target.name || '',
    version: raw.version || '1.0',
    labor_cost: Number(raw.labor_cost) || 0,
    overhead_cost: Number(raw.overhead_cost) || 0,
    components
  };
}

export default function AssemblyBOMV2({ session, language, activeFeature, onFeatureChange }) {
  const [localTab, setLocalTab] = useState('boms'); // 'boms' | 'orders' | 'simulator' | 'debundle'
  const activeTab = activeFeature || localTab;
  const [bomList, setBomList] = useState([]);
  const [newBomForm, setNewBomForm] = useState({ target_sku: '', name: '', labor_cost: 0, overhead_cost: 0, components: [] });
  const [bomLine, setBomLine] = useState({ sku: '', qty: '' });
  const addBomLine = () => {
    const sku = String(bomLine.sku || '').trim();
    const qty = Number(bomLine.qty) || 0;
    if (!sku || qty <= 0) { alert('Pilih komponen dan isi qty (>0).'); return; }
    if (newBomForm.components.some(c => c.component_sku === sku)) { alert('Komponen tersebut sudah ada di daftar.'); return; }
    setNewBomForm({ ...newBomForm, components: [...newBomForm.components, { component_sku: sku, component_name: sku, qty }] });
    setBomLine({ sku: '', qty: '' });
  };
  const removeBomLine = (sku) => setNewBomForm({ ...newBomForm, components: newBomForm.components.filter(c => c.component_sku !== sku) });
  const handleCreateBOM = (e) => {
    e.preventDefault();
    if (!String(newBomForm.target_sku || '').trim()) { alert('Pilih produk jadi (target) terlebih dahulu.'); return; }
    if (!newBomForm.components.length) { alert('Tambahkan minimal 1 komponen.'); return; }
    apiService.assembly.createBOM({
      target_sku: String(newBomForm.target_sku || '').trim(),
      name: String(newBomForm.name || '').trim() || ('Custom - ' + newBomForm.target_sku),
      labor_cost: Number(newBomForm.labor_cost) || 0,
      overhead_cost: Number(newBomForm.overhead_cost) || 0,
      components: newBomForm.components
    }).then(saved => { if (saved) { setBomList(prev => [saved, ...prev]); loadAssembly(); } });
    setNewBomForm({ target_sku: '', name: '', labor_cost: 0, overhead_cost: 0, components: [] });
  };
  const [rawBom, setRawBom] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_bom');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load BOM', e);
    }
    return initialBOM;
  });
  const [orders, setOrders] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_assembly_orders');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load assembly orders', e);
    }
    return initialAssemblyOrders;
  });
  const [products, setProducts] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_v2_products');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to load products', e);
    }
    return initialProducts;
  });

  // Completion feedback (server errors must be visible, not alert() fiction).
  const [completeError, setCompleteError] = useState(null);
  const [completeMessage, setCompleteMessage] = useState(null);
  const [completingId, setCompletingId] = useState(null);

  // Simulation state
  const [simQty, setSimQty] = useState(5);

  // New Order State
  const [showOrderModal, setShowOrderModal] = useState(false);
  const [newOrderQty, setNewOrderQty] = useState(1);
  const [newOrderTargetBin, setNewOrderTargetBin] = useState('');
  const [newOrderNote, setNewOrderNote] = useState('');

  // De-bundling state
  const [debundleSuccess, setDebundleSuccess] = useState(null);

  const isId = language === 'id';
  const formatIDR = (val) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(val || 0);

  // Normalised BOM (recomputed once products are available so costs can be enriched).
  const bom = useMemo(() => normalizeBOM(rawBom, products), [rawBom, products]);

  // Calculate BOM costs
  const materialCost = (bom.components || []).reduce((acc, c) => acc + ((c.cost || 0) * (c.qty || 0)), 0);
  const totalUnitHPP = materialCost + (bom.labor_cost || 0) + (bom.overhead_cost || 0);

  // Assembly Simulator calculation
  const simulationResults = bom.components.map(c => {
    const prod = products.find(p => p.sku === c.sku);
    const available = prod ? prod.stock : 0;
    const required = c.qty * simQty;
    const isSufficient = available >= required;
    return {
      ...c,
      available,
      required,
      isSufficient,
      deficit: Math.max(0, required - available)
    };
  });

  const canBuildAll = simulationResults.every(r => r.isSufficient);

  // REST API Mount Fetch + live re-fetch (SSE)
  const loadAssembly = () => {
    apiService.assembly.getBOMs().then(data => {
      const list = Array.isArray(data) ? data : (data ? [data] : []);
      setBomList(list);
      const raw = list[0];
      if (raw) {
        setRawBom(raw);
        try { localStorage.setItem('moai_v2_bom', JSON.stringify(raw)); } catch (err) { console.debug(err); }
      }
    });
    apiService.assembly.getOrders().then(data => {
      if (data && Array.isArray(data)) {
        setOrders(data);
        try { localStorage.setItem('moai_v2_assembly_orders', JSON.stringify(data)); } catch (err) { console.debug(err); }
      }
    });
    apiService.masterData.getProducts().then(data => {
      if (data && Array.isArray(data)) {
        setProducts(data);
        try { localStorage.setItem('moai_v2_products', JSON.stringify(data)); } catch (err) { console.debug(err); }
      }
    });
  };
  const handleDeleteBom = (r) => {
    if (!window.confirm(`Hapus resep BOM ${r.target_sku}?`)) return;
    apiService.assembly.bomCrud.remove(r.id || r.target_sku).then(() => loadAssembly());
  };

  useEffect(loadAssembly, []);
  useLiveData(loadAssembly, ['bom', 'assembly_orders', 'products']);

  // Handle Execute Assembly Order
  const handleCreateOrder = (e) => {
    e.preventDefault();
    const qty = Number(newOrderQty) || 1;
    const newOrd = {
      id: `asm-${Date.now()}`,
      assembly_number: `ASM-ORD-2026-${String(orders.length + 1).padStart(3, '0')}`,
      product_name: bom.product_name,
      sku: bom.output_sku,
      qty_to_build: qty,
      status: 'ISSUED',
      target_bin: newOrderTargetBin,
      created_by: session?.user?.email || 'Bambang Assembly',
      completed_at: null,
      serial_generated: null,
      total_cost: totalUnitHPP * qty,
      note: newOrderNote
    };
    const updated = [newOrd, ...orders];
    setOrders(updated);
    apiService.assembly.createOrder(newOrd);
    try {
      localStorage.setItem('moai_v2_assembly_orders', JSON.stringify(updated));
    } catch (err) {
      console.error('Failed to save to localStorage', err);
    }
    setShowOrderModal(false);
  };

  // Complete Order — the server consumes components, books the finished good at
  // the rolled-up HPP and creates the serials. The old handler invented an SN,
  // flipped the status locally and alerted success even when nothing was posted.
  const handleCompleteOrder = async (orderId) => {
    setCompleteError(null);
    setCompletingId(orderId);
    try {
      const res = await apiService.assembly.completeOrder(orderId);
      const done = res && res.order;
      if (!done) throw new Error('Server tidak mengembalikan order hasil perakitan');
      setOrders(prev => prev.map(o => (o.id === orderId ? { ...o, ...done } : o)));
      const serial = (res.serials && res.serials[0]) || done.serial_generated;
      setCompleteMessage(isId
        ? `Perakitan ${done.assembly_number} selesai — ${done.qty_built || done.qty_to_build} unit masuk stok dengan HPP Rp ${Number(res.hpp_unit || 0).toLocaleString('id-ID')}${serial ? ` · SN ${serial}` : ''}.`
        : `Assembly ${done.assembly_number} completed — HPP Rp ${Number(res.hpp_unit || 0).toLocaleString('id-ID')}.`);
      apiService.masterData.getProducts().then(d => { if (Array.isArray(d)) setProducts(d); });
      apiService.assembly.getOrders().then(d => { if (Array.isArray(d)) setOrders(d); });
    } catch (err) {
      setCompleteError(`${err.message}`);
    } finally {
      setCompletingId(null);
    }
  };

  // Execute De-bundling (Disassembly)
  const handleExecuteDebundle = () => {
    const updatedProds = products.map(p => {
      if (p.sku === bom.output_sku) {
        return { ...p, stock: Math.max(0, p.stock - 1) };
      }
      const comp = bom.components.find(c => c.sku === p.sku);
      if (comp) {
        return { ...p, stock: p.stock + comp.qty };
      }
      return p;
    });

    setProducts(updatedProds);
    apiService.assembly.debundle({ prebuilt_sku: bom.output_sku, target_serial: 'SN-ARES-PC-001' });
    try {
      localStorage.setItem('moai_v2_products', JSON.stringify(updatedProds));
    } catch (err) {
      console.error('Failed to save products to localStorage', err);
    }

    setDebundleSuccess({
      serial: 'SN-ARES-PC-001',
      sku: bom.output_sku,
      time: new Date().toLocaleTimeString(),
      components_restored: bom.components.length
    });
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
            <Wrench size={18} /> MODUL 3 — BILL OF MATERIALS (BOM) & ASSEMBLY ENGINE
          </div>
          <h1 style={{ fontSize: '1.5rem', fontWeight: '800', color: 'var(--primary-color)', margin: '0.25rem 0 0 0' }}>
            {isId ? 'Perakitan Komputer (Prebuilt) & Kanibalisasi (De-bundling)' : 'PC Assembly (Bundling) & De-bundling Engine'}
          </h1>
          <p style={{ margin: '0.25rem 0 0 0', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
            {isId 
              ? 'Kelola resep BOM, simulasi ketersediaan komponen, issue ASM_OUT dari Spare Parts → terima ASM_IN di Prebuilt.' 
              : 'Manage BOM recipes, component availability simulator, issue ASM_OUT from Spare Parts → receive ASM_IN in Prebuilt.'}
          </p>
        </div>

        {/* Tab switchers */}
        <div style={{ display: 'flex', gap: '0.25rem', backgroundColor: '#f1f5f9', padding: '0.25rem', borderRadius: '0.5rem' }}>
          {[
            { id: 'boms', label: isId ? 'Resep BOM' : 'BOM Recipes', icon: Layers },
            { id: 'orders', label: isId ? 'Perintah Perakitan (Orders)' : 'Assembly Orders', icon: Wrench },
            { id: 'simulator', label: isId ? 'Simulasi Ketersediaan' : 'Build Simulator', icon: Cpu },
            { id: 'debundle', label: isId ? 'De-bundling (Kanibalan)' : 'De-bundling', icon: RefreshCw }
          ].map(tab => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => { setLocalTab(tab.id); if (onFeatureChange) onFeatureChange(tab.id); }}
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
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* ========================================================================= */}
      {/* TAB 1: BOM RECIPES */}
      {/* ========================================================================= */}
      {activeTab === 'boms' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* All recipes (from /assembly/boms) */}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1rem', fontSize: '0.85rem' }}>
            <strong>Resep BOM tersedia ({bomList.length}):</strong>{' '}
            {bomList.map((r, i) => (
              <span key={r.target_sku || i} style={{ marginRight: '0.75rem', backgroundColor: '#f1f5f9', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                {r.target_sku} — {r.name}
                <button onClick={() => handleDeleteBom(r)} title="Hapus resep" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontWeight: '800' }}>✕</button>
              </span>
            ))}
          </div>
          <div style={{ backgroundColor: '#f0fdf4', borderRadius: '0.75rem', border: '1px solid #bbf7d0', padding: '1rem' }}>
            <h4 style={{ margin: '0 0 0.5rem 0', fontSize: '0.9rem', fontWeight: '700', color: '#166534' }}>Tambah Resep BOM Baru</h4>
            <form onSubmit={handleCreateBOM} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <select value={newBomForm.target_sku} onChange={e => { const sku = e.target.value; const p = products.find(x => x.sku === sku); setNewBomForm({ ...newBomForm, target_sku: sku, name: newBomForm.name || (p ? p.name : '') }); }} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '200px', backgroundColor: '#fff' }}>
              <option value="">— Pilih produk jadi (target) —</option>
              {products.map(p => <option key={p.sku} value={p.sku}>{p.sku} · {p.name}</option>)}
            </select>
              <input placeholder="Nama resep" value={newBomForm.name} onChange={e => setNewBomForm({ ...newBomForm, name: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '160px' }} />
              <input type="number" placeholder="Labor" value={newBomForm.labor_cost} onChange={e => setNewBomForm({ ...newBomForm, labor_cost: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', width: '100px' }} />
              <input type="number" placeholder="Overhead" value={newBomForm.overhead_cost} onChange={e => setNewBomForm({ ...newBomForm, overhead_cost: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', width: '110px' }} />
              <select value={bomLine.sku} onChange={e => setBomLine({ ...bomLine, sku: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', minWidth: '200px', backgroundColor: '#fff' }}>
              <option value="">— Komponen: pilih SKU —</option>
              {products.map(p => <option key={p.sku} value={p.sku}>{p.sku} · {p.name}</option>)}
            </select>
              <input type="number" placeholder="Qty" value={bomLine.qty} onChange={e => setBomLine({ ...bomLine, qty: e.target.value })} style={{ padding: '0.45rem 0.6rem', borderRadius: '0.375rem', border: '1px solid #cbd5e1', fontSize: '0.85rem', width: '80px' }} />
              <button type="button" onClick={addBomLine} style={{ padding: '0.5rem 0.8rem', backgroundColor: '#e2e8f0', color: '#334155', border: 'none', borderRadius: '0.375rem', fontWeight: '600', cursor: 'pointer' }}>+ Komponen</button>
              <button type="submit" style={{ padding: '0.5rem 1rem', backgroundColor: '#16a34a', color: '#fff', border: 'none', borderRadius: '0.375rem', fontWeight: '600', cursor: 'pointer' }}>Simpan Resep</button>
              {newBomForm.components.length > 0 && (
                <span style={{ flexBasis: '100%', display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                  {newBomForm.components.map(c => (
                    <span key={c.component_sku} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', backgroundColor: '#eef2ff', color: '#1e40af', padding: '0.25rem 0.55rem', borderRadius: '0.4rem', fontSize: '0.8rem', fontWeight: '600' }}>
                      {c.component_sku} × {c.qty}
                      <button type="button" onClick={() => removeBomLine(c.component_sku)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#1e40af', fontWeight: '800' }}>✕</button>
                    </span>
                  ))}
                </span>
              )}
            </form>
          </div>
          {/* Active BOM Card */}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <span style={{ backgroundColor: '#e0f2fe', color: 'var(--accent-color)', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', fontSize: '0.75rem', fontWeight: '700' }}>
                  VERSI {bom.version} (AKTIF)
                </span>
                <h3 style={{ margin: '0.4rem 0 0 0', color: 'var(--primary-color)', fontSize: '1.25rem', fontWeight: '800' }}>
                  {bom.product_name}
                </h3>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Output SKU: <strong>{bom.output_sku}</strong> · Kategori Rak: <strong>Prebuilt (PB-A-1-01)</strong></div>
              </div>

              {/* Total Roll-up Cost */}
              <div style={{ textAlign: 'right', backgroundColor: '#f8fafc', padding: '0.75rem 1rem', borderRadius: '0.5rem', border: '1px solid #e2e8f0' }}>
                <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Total Roll-Up HPP per Unit</div>
                <div style={{ fontSize: '1.35rem', fontWeight: '800', color: '#047857' }}>{formatIDR(totalUnitHPP)}</div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Material: {formatIDR(materialCost)} + Biaya Rakit: {formatIDR(bom.labor_cost + bom.overhead_cost)}</div>
              </div>
            </div>

            {/* Components Table */}
            <div>
              <h4 style={{ margin: '0 0 0.5rem 0', fontSize: '0.95rem', fontWeight: '700', color: 'var(--primary-color)' }}>
                Daftar Komponen Spare Parts yang Dibutuhkan:
              </h4>
              <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
                <thead>
                  <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                    <th style={{ padding: '0.65rem 0.75rem' }}>SKU Komponen</th>
                    <th style={{ padding: '0.65rem 0.75rem' }}>Nama Komponen</th>
                    <th style={{ padding: '0.65rem 0.75rem' }}>Jumlah (Qty)</th>
                    <th style={{ padding: '0.65rem 0.75rem' }}>Serial Tracked?</th>
                    <th style={{ padding: '0.65rem 0.75rem' }}>Biaya Komponen</th>
                    <th style={{ padding: '0.65rem 0.75rem' }}>Subtotal</th>
                  </tr>
                </thead>
                <tbody>
                  {bom.components.map((c, i) => (
                    <tr key={i} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.65rem 0.75rem', fontFamily: 'monospace', fontWeight: '700', color: 'var(--primary-color)' }}>{c.sku}</td>
                      <td style={{ padding: '0.65rem 0.75rem', fontWeight: '600' }}>{c.name}</td>
                      <td style={{ padding: '0.65rem 0.75rem', fontWeight: '700' }}>{c.qty} pcs</td>
                      <td style={{ padding: '0.65rem 0.75rem' }}>
                        {c.is_serial ? (
                          <span style={{ backgroundColor: '#fef3c7', color: '#b45309', fontSize: '0.7rem', fontWeight: '700', padding: '0.15rem 0.4rem', borderRadius: '0.2rem' }}>
                            Wajib SN Spesifik
                          </span>
                        ) : (
                          <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>Non-serial</span>
                        )}
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem' }}>{formatIDR(c.cost)}</td>
                      <td style={{ padding: '0.65rem 0.75rem', fontWeight: '700', color: 'var(--primary-color)' }}>{formatIDR(c.cost * c.qty)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '0.5rem' }}>
              <button
                id="btn-create-assembly-order-tab1"
                onClick={() => setShowOrderModal(true)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', backgroundColor: 'var(--accent-color)', color: '#ffffff', border: 'none', padding: '0.55rem 1rem', borderRadius: '0.5rem', fontWeight: '600', fontSize: '0.85rem', cursor: 'pointer' }}
              >
                <Plus size={16} /> Buat Assembly Order Baru
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: ASSEMBLY ORDERS */}
      {/* ========================================================================= */}
      {activeTab === 'orders' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {completeMessage && (
            <div id="asm-success" style={{ backgroundColor: '#ecfdf5', border: '1px solid #a7f3d0', padding: '0.85rem 1.25rem', borderRadius: '0.5rem', color: '#047857', fontSize: '0.875rem', fontWeight: '600' }}>
              {completeMessage}
            </div>
          )}
          {completeError && (
            <div id="asm-error" style={{ backgroundColor: '#fef2f2', border: '1px solid #fecaca', padding: '0.85rem 1.25rem', borderRadius: '0.5rem', color: '#b91c1c', fontSize: '0.875rem', fontWeight: '600' }}>
              {completeError}
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#ffffff', padding: '1rem', borderRadius: '0.75rem', border: '1px solid var(--border-color)' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: '700', color: 'var(--primary-color)' }}>
                Perintah Perakitan Fisik (Assembly Work Orders)
              </h3>
              <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                Alur: DRAFT → PLANNED → ISSUED (ASM_OUT) → COMPLETED (ASM_IN + Generate SN)
              </p>
            </div>
            <button
              onClick={() => setShowOrderModal(true)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', backgroundColor: 'var(--accent-color)', color: '#ffffff', border: 'none', padding: '0.55rem 1rem', borderRadius: '0.5rem', fontWeight: '600', fontSize: '0.85rem', cursor: 'pointer' }}
            >
              <Plus size={16} /> Buat Assembly Order Baru
            </button>
          </div>

          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem 1rem' }}>No. Assembly</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Produk Target</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Jumlah Dirakit</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Target Bin Gudang</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Serial Number Hasil</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Aksi</th>
                </tr>
              </thead>
              <tbody>
                {orders.map(o => (
                  <tr key={o.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace', fontWeight: '700', color: 'var(--primary-color)' }}>
                      {o.assembly_number}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div style={{ fontWeight: '600' }}>{o.product_name}</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{o.sku}</div>
                    </td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '700' }}>
                      {o.qty_to_build} Unit
                    </td>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace' }}>
                      {o.target_bin}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <span style={{ 
                        fontSize: '0.75rem', fontWeight: '800', padding: '0.2rem 0.5rem', borderRadius: '0.25rem',
                        backgroundColor: o.status === 'COMPLETED' ? '#ecfdf5' : '#fef3c7',
                        color: o.status === 'COMPLETED' ? '#047857' : '#b45309'
                      }}>
                        {o.status}
                      </span>
                    </td>
                    <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace', fontWeight: '700', color: 'var(--accent-color)' }}>
                      {o.serial_generated || (
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem', fontStyle: 'italic' }}>Pending perakitan</span>
                      )}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      {o.status === 'ISSUED' && (
                        <button
                          id={`btn-complete-asm-${o.assembly_number || o.id}`}
                          disabled={completingId === o.id}
                          onClick={() => handleCompleteOrder(o.id)}
                          style={{ backgroundColor: '#047857', color: '#ffffff', border: 'none', padding: '0.35rem 0.75rem', borderRadius: '0.375rem', fontWeight: '600', fontSize: '0.75rem', cursor: completingId === o.id ? 'wait' : 'pointer' }}
                        >
                          {completingId === o.id ? 'Memproses…' : 'Selesaikan & Terbitkan SN'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: BUILD SIMULATOR */}
      {/* ========================================================================= */}
      {activeTab === 'simulator' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div>
              <h3 style={{ margin: 0, color: 'var(--primary-color)', fontSize: '1.15rem', fontWeight: '700' }}>
                Simulasi Ketersediaan Komponen (Stock Availability Check)
              </h3>
              <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                Uji apakah stok spare parts saat ini mencukupi untuk merakit sejumlah PC Prebuilt.
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <span style={{ fontSize: '0.85rem', fontWeight: '600' }}>Target Jumlah Rakit:</span>
              <input
                type="number" min="1" max="100"
                value={simQty} onChange={e => setSimQty(Math.max(1, Number(e.target.value)))}
                style={{ width: '80px', padding: '0.45rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '1rem', fontWeight: '700', textAlign: 'center' }}
              />
              <span style={{ fontWeight: '700' }}>Unit</span>
            </div>
          </div>

          {/* Result Banner */}
          <div style={{ 
            backgroundColor: canBuildAll ? '#ecfdf5' : '#fee2e2',
            border: `1px solid ${canBuildAll ? '#a7f3d0' : '#fca5a5'}`,
            padding: '1rem 1.25rem', borderRadius: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.75rem'
          }}>
            {canBuildAll ? <CheckCircle2 size={24} color="#047857" /> : <AlertTriangle size={24} color="#991b1b" />}
            <div>
              <div style={{ fontWeight: '800', color: canBuildAll ? '#047857' : '#991b1b', fontSize: '1rem' }}>
                {canBuildAll 
                  ? `Stok Cukup! Anda dapat merakit ${simQty} unit ${bom.product_name}.` 
                  : `Stok Tidak Cukup untuk ${simQty} unit! Terdapat komponen yang kurang.`}
              </div>
              <div style={{ fontSize: '0.8rem', color: canBuildAll ? '#065f46' : '#7f1d1d' }}>
                {canBuildAll 
                  ? 'Semua komponen tersedia di zona Spare Parts. Anda dapat langsung menerbitkan Assembly Order.' 
                  : 'Sistem dapat secara otomatis membuatkan Purchase Requisition (PR) ke supplier untuk kekurangan komponen ini.'}
              </div>
            </div>
          </div>

          {/* Component Check Table */}
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                  <th style={{ padding: '0.75rem 1rem' }}>Komponen</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Kebutuhan per Unit</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Total Dibutuhkan ({simQty}x)</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Stok Tersedia (Available)</th>
                  <th style={{ padding: '0.75rem 1rem' }}>Status Kelayakan</th>
                </tr>
              </thead>
              <tbody>
                {simulationResults.map((r, i) => (
                  <tr key={i} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div style={{ fontWeight: '700', color: 'var(--primary-color)' }}>{r.name}</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{r.sku}</div>
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>{r.qty} pcs</td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '700' }}>{r.required} pcs</td>
                    <td style={{ padding: '0.75rem 1rem', fontWeight: '700', color: r.available < r.required ? '#dc2626' : '#047857' }}>
                      {r.available} pcs
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      {r.isSufficient ? (
                        <span style={{ backgroundColor: '#ecfdf5', color: '#047857', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', fontSize: '0.75rem', fontWeight: '700' }}>
                          ✓ CUKUP
                        </span>
                      ) : (
                        <span style={{ backgroundColor: '#fee2e2', color: '#991b1b', padding: '0.2rem 0.5rem', borderRadius: '0.25rem', fontSize: '0.75rem', fontWeight: '700' }}>
                          ✕ KURANG {r.deficit} PCS
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: DE-BUNDLING (DISASSEMBLY) */}
      {/* ========================================================================= */}
      {activeTab === 'debundle' && (
        <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', border: '1px solid var(--border-color)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <h3 style={{ margin: 0, color: 'var(--primary-color)', fontSize: '1.2rem', fontWeight: '700' }}>
            De-bundling / Kanibalisasi PC Prebuilt
          </h3>
          <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-muted)' }}>
            Fitur de-bundling digunakan saat unit PC Prebuilt yang tidak laku atau unit retur dibongkar kembali menjadi komponen suku cadang individu. Sistem akan memposting <strong>ASM_OUT (-)</strong> pada Prebuilt dan <strong>ASM_IN (+)</strong> ke masing-masing bin Spare Parts.
          </p>

          <div style={{ backgroundColor: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '0.5rem', padding: '1rem' }}>
            <div style={{ fontSize: '0.85rem', fontWeight: '700', marginBottom: '0.5rem' }}>Pilih Unit Prebuilt untuk Dibongkar:</div>
            <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
              <select id="select-debundle-unit" style={{ padding: '0.5rem', borderRadius: '0.375rem', border: '1px solid var(--border-color)', fontSize: '0.85rem', minWidth: '320px' }}>
                <option value="SN-ARES-PC-001">MOAI Ares Elite Gaming PC (SN-ARES-PC-001) · PB-A-1-01</option>
              </select>
              <button 
                id="btn-execute-debundle"
                type="button"
                onClick={handleExecuteDebundle}
                style={{ backgroundColor: '#dc2626', color: '#ffffff', border: 'none', padding: '0.5rem 1rem', borderRadius: '0.375rem', fontWeight: '600', fontSize: '0.85rem', cursor: 'pointer' }}
              >
                Eksekusi De-bundling (Bongkar Komponen)
              </button>
            </div>
            {debundleSuccess && (
              <div id="debundle-success-banner" style={{ marginTop: '1rem', backgroundColor: '#ecfdf5', border: '1px solid #a7f3d0', padding: '1rem', borderRadius: '0.5rem', color: '#047857', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                <CheckCircle2 size={22} color="#047857" />
                <div>
                  <div style={{ fontWeight: '700', fontSize: '0.95rem' }}>De-bundling Berhasil Dieksekusi!</div>
                  <div style={{ fontSize: '0.85rem' }}>Unit <strong>{debundleSuccess.serial}</strong> berhasil dibongkar. {debundleSuccess.components_restored} komponen suku cadang telah dikembalikan ke rak Spare Parts dengan movement ASM_IN.</div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* MODAL: NEW ASSEMBLY ORDER */}
      {showOrderModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, width: '100%', height: '100%', backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ backgroundColor: '#ffffff', borderRadius: '0.75rem', width: '480px', maxWidth: '90%', padding: '1.5rem', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.2)' }}>
            <h3 style={{ margin: '0 0 1rem 0', color: 'var(--primary-color)' }}>Buat Perintah Perakitan (Assembly Order)</h3>
            <form id="form-assembly-order" onSubmit={handleCreateOrder} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div>
                <label htmlFor="assembly-order-product" style={{ fontSize: '0.75rem', fontWeight: '600' }}>Produk Target Hasil Rakitan</label>
                <select id="assembly-order-product" name="product_sku" value={bom.output_sku} readOnly style={{ width: '100%', padding: '0.45rem', backgroundColor: '#f8fafc', border: '1px solid var(--border-color)', borderRadius: '0.375rem', fontSize: '0.85rem' }}>
                  <option value={bom.output_sku}>{bom.product_name} ({bom.output_sku})</option>
                </select>
              </div>

              <div>
                <label htmlFor="assembly-order-qty" style={{ fontSize: '0.75rem', fontWeight: '600' }}>Jumlah Unit yang Dirakit</label>
                <input id="assembly-order-qty" name="qty_to_build" type="number" required min="1" max="50" value={newOrderQty} onChange={e => setNewOrderQty(e.target.value)} style={{ width: '100%', padding: '0.45rem', border: '1px solid var(--border-color)', borderRadius: '0.375rem', fontSize: '0.85rem' }} />
              </div>

              <div>
                <label htmlFor="assembly-order-bin" style={{ fontSize: '0.75rem', fontWeight: '600' }}>Bin Target Output (Zona Prebuilt)</label>
                <select id="assembly-order-bin" name="target_bin" value={newOrderTargetBin} onChange={e => setNewOrderTargetBin(e.target.value)} style={{ width: '100%', padding: '0.45rem', border: '1px solid var(--border-color)', borderRadius: '0.375rem', fontSize: '0.85rem' }}>
                  <option value="PB-A-1-01">PB-A-1-01 (Zona Rak Prebuilt A-01)</option>
                  <option value="PB-A-1-02">PB-A-1-02 (Zona Rak Prebuilt A-02)</option>
                </select>
              </div>

              <div>
                <label htmlFor="assembly-order-note" style={{ fontSize: '0.75rem', fontWeight: '600' }}>Catatan Perintah Perakitan</label>
                <input id="assembly-order-note" name="note" type="text" value={newOrderNote} onChange={e => setNewOrderNote(e.target.value)} placeholder="Catatan instruksi perakitan teknisi..." style={{ width: '100%', padding: '0.45rem', border: '1px solid var(--border-color)', borderRadius: '0.375rem', fontSize: '0.85rem' }} />
              </div>

              <div style={{ backgroundColor: '#eff6ff', padding: '0.75rem', borderRadius: '0.375rem', fontSize: '0.8rem', color: '#1e40af' }}>
                Total Estimasi HPP Perakitan: <strong>{formatIDR(totalUnitHPP * newOrderQty)}</strong>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.5rem' }}>
                <button type="button" onClick={() => setShowOrderModal(false)} style={{ padding: '0.5rem 1rem', border: '1px solid var(--border-color)', borderRadius: '0.375rem', backgroundColor: 'transparent', cursor: 'pointer' }}>Batal</button>
                <button id="btn-submit-assembly-order" type="submit" style={{ padding: '0.5rem 1.25rem', border: 'none', borderRadius: '0.375rem', backgroundColor: 'var(--accent-color)', color: '#ffffff', fontWeight: '600', cursor: 'pointer' }}>Terbitkan Perintah Rakit</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
