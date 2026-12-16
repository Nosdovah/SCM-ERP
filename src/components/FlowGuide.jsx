import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';

// Scenario-driven process guide. The old version assumed every transaction
// started with procurement (Belanja -> Rakit -> Jual), which confused users
// whose customer had already ordered. Each scenario below starts from what
// the client asked for; procurement / assembly steps are marked optional and
// only apply when stock is short. Steps keep the module numbering from the
// user guide (e.g. 4.1 = Sales Order) so a layperson can speak in codes.
const SCENARIOS = [
  {
    key: 'prebuilt',
    label: 'Pre-built',
    color: '#0369a1',
    desc: 'Klien pesan PC rakitan jadi. Stok pre-built dicek dulu; kalau kurang baru dirakit.',
    steps: [
      { code: '4.1', name: 'Sales Order', view: 'outbound', feature: 'orders' },
      { code: '1.1', name: 'Cek Stok (rak Prebuilt)', view: 'inventory', feature: 'overview' },
      { code: '3.3', name: 'Simulator komponen', view: 'assembly', feature: 'simulator', optional: true },
      { code: '3.1', name: 'Resep BOM', view: 'assembly', feature: 'boms', optional: true },
      { code: '3.2', name: 'Assembly Order', view: 'assembly', feature: 'orders', optional: true },
      { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
      { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
      { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
      { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
    ]
  },
  {
    key: 'barebone',
    label: 'Barebone',
    color: '#047857',
    desc: 'Klien pesan barebone. Stoknya ada di rak Barebone; kalau dirakit sendiri pakai BOM barebone, kalau beli jadi pakai PO (2.1) lalu Terima & QC (2.3).',
    steps: [
      { code: '4.1', name: 'Sales Order', view: 'outbound', feature: 'orders' },
      { code: '1.1', name: 'Cek Stok (rak Barebone)', view: 'inventory', feature: 'overview' },
      { code: '3.3', name: 'Simulator komponen', view: 'assembly', feature: 'simulator', optional: true },
      { code: '3.1', name: 'Resep BOM', view: 'assembly', feature: 'boms', optional: true },
      { code: '3.2', name: 'Assembly Order', view: 'assembly', feature: 'orders', optional: true },
      { code: '2.1', name: 'PO (bila beli jadi)', view: 'scm', feature: 'orders', optional: true },
      { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc', optional: true },
      { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
      { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
      { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
      { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
    ]
  },
  {
    key: 'spare',
    label: 'Spare part',
    color: '#b45309',
    desc: 'Klien pesan spare part saja. Tanpa perakitan; kalau stok kurang, restock lewat Saran Reorder (2.2) → PO (2.1) → Terima & QC (2.3).',
    steps: [
      { code: '4.1', name: 'Sales Order', view: 'outbound', feature: 'orders' },
      { code: '1.1', name: 'Cek Stok (rak Spare Part)', view: 'inventory', feature: 'overview' },
      { code: '2.2', name: 'Saran Reorder (PR)', view: 'scm', feature: 'reorder', optional: true },
      { code: '2.1', name: 'Purchase Order', view: 'scm', feature: 'orders', optional: true },
      { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc', optional: true },
      { code: '5.2', name: 'Bayar AP', view: 'finance', feature: 'ap', optional: true },
      { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
      { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
      { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
      { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
    ]
  },
  {
    key: 'combo',
    label: 'Kombinasi',
    color: '#7c3aed',
    desc: 'Satu order berisi pre-built + barebone + spare part: 1 Sales Order, stok diambil dari rak berbeda, 1 Surat Jalan, 1 invoice. Restock/perakitan hanya bila stok kurang.',
    steps: [
      { code: '4.1', name: 'Sales Order (semua item)', view: 'outbound', feature: 'orders' },
      { code: '1.1', name: 'Cek Stok (semua rak)', view: 'inventory', feature: 'overview' },
      { code: '3.3', name: 'Simulator komponen', view: 'assembly', feature: 'simulator', optional: true },
      { code: '3.1', name: 'Resep BOM', view: 'assembly', feature: 'boms', optional: true },
      { code: '3.2', name: 'Assembly Order', view: 'assembly', feature: 'orders', optional: true },
      { code: '2.2', name: 'Saran Reorder (PR)', view: 'scm', feature: 'reorder', optional: true },
      { code: '2.1', name: 'Purchase Order', view: 'scm', feature: 'orders', optional: true },
      { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc', optional: true },
      { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
      { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
      { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
      { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
    ]
  },
  {
    key: 'restock',
    label: 'Restock gudang',
    color: '#475569',
    desc: 'Tidak ada pesanan klien — hanya mengisi stok. Barang reject saat QC ditangani RTV (2.4); harga vendor dibandingkan di Price Compare (2.5).',
    steps: [
      { code: '2.2', name: 'Saran Reorder (PR)', view: 'scm', feature: 'reorder' },
      { code: '2.1', name: 'Purchase Order', view: 'scm', feature: 'orders' },
      { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc' },
      { code: '5.2', name: 'Bayar AP', view: 'finance', feature: 'ap' },
      { code: '1.1', name: 'Cek Stok tersedia', view: 'inventory', feature: 'overview' }
    ]
  }
];

const STORAGE_KEY = 'moai_flow_scenario';

function slug(view, feature) {
  const v = view === 'master_data' ? 'master-data' : view;
  return '#' + (feature ? `/${v}/${feature}` : `/${v}`);
}

function readSavedScenario() {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    return SCENARIOS.some((s) => s.key === saved) ? saved : 'prebuilt';
  } catch {
    return 'prebuilt';
  }
}

export default function FlowGuide({ currentView, currentFeature, language }) {
  const isId = language === 'id';
  const [scenarioKey, setScenarioKey] = useState(readSavedScenario);

  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, scenarioKey); } catch { /* ignore */ }
  }, [scenarioKey]);

  const scenario = SCENARIOS.find((s) => s.key === scenarioKey) || SCENARIOS[0];

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: '0.35rem',
      padding: '0.5rem 0.75rem', marginBottom: '0.7rem',
      backgroundColor: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '0.6rem',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '0.68rem', fontWeight: '800', letterSpacing: '0.03em', color: '#475569' }}>
          {isId ? 'ALUR PROSES — pilih yang dibeli klien, langkahnya menyesuaikan' : 'BUSINESS FLOW — pick what the client bought and the steps adapt'}
        </span>
        {SCENARIOS.map((s) => {
          const on = s.key === scenario.key;
          return (
            <button
              key={s.key}
              type="button"
              onClick={() => setScenarioKey(s.key)}
              style={{
                padding: '0.2rem 0.55rem', borderRadius: '999px', cursor: 'pointer',
                fontSize: '0.7rem', fontWeight: on ? '800' : '600', whiteSpace: 'nowrap',
                backgroundColor: on ? s.color : '#fff',
                color: on ? '#fff' : '#475569',
                border: `1px solid ${on ? s.color : '#cbd5e1'}`,
              }}
            >
              {s.label}
            </button>
          );
        })}
      </div>

      <div style={{ fontSize: '0.7rem', color: '#475569', lineHeight: 1.35 }}>
        {scenario.desc}
      </div>

      <div style={{ overflowX: 'auto', paddingBottom: '0.15rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', minWidth: 'max-content' }}>
          {scenario.steps.map((s, i) => {
            const active = currentView === s.view && (currentFeature || null) === s.feature;
            return (
              <div key={`${s.code}-${s.feature}-${i}`} style={{ display: 'flex', alignItems: 'center' }}>
                {i > 0 && <ChevronRight size={13} color="#94a3b8" style={{ flexShrink: 0 }} />}
                <a
                  href={slug(s.view, s.feature)}
                  title={s.optional ? (isId ? 'Opsional — hanya bila stok kurang / perlu' : 'Optional — only when stock is short') : undefined}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: '0.3rem',
                    padding: '0.3rem 0.55rem', borderRadius: '0.4rem', whiteSpace: 'nowrap',
                    fontSize: '0.75rem', fontWeight: active ? '700' : s.optional ? '500' : '600',
                    backgroundColor: active ? scenario.color : '#fff',
                    color: active ? '#fff' : s.optional ? '#64748b' : '#334155',
                    border: `1px ${s.optional && !active ? 'dashed' : 'solid'} ${active ? scenario.color : s.optional ? '#cbd5e1' : '#94a3b8'}`,
                    textDecoration: 'none', cursor: 'pointer',
                  }}
                >
                  <span style={{ opacity: active ? 0.95 : 0.6, fontWeight: '800' }}>{s.code}</span>
                  {s.name}
                  {s.optional && !active && (
                    <span style={{ fontSize: '0.58rem', fontWeight: '700', color: '#94a3b8' }}>
                      {isId ? 'opsional' : 'optional'}
                    </span>
                  )}
                </a>
              </div>
            );
          })}
        </div>
      </div>

      <div style={{ fontSize: '0.65rem', color: '#64748b' }}>
        {isId
          ? 'Kotak putus-putus = opsional (hanya bila stok kurang). Kotak penuh = selalu dilakukan. Klik langkah untuk langsung ke modulnya.'
          : 'Dashed box = optional (only when stock is short). Solid box = always done. Click a step to jump to its module.'}
      </div>
    </div>
  );
}

export { SCENARIOS };
