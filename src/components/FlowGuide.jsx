import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';

// Scenario-driven process guide.
// Top level answers "which order comes first?":
//   SO dulu   = customer order first, stock is checked/assembled/bought after
//   PO dulu   = we buy/restock first, customer orders are served from stock
//   Kombinasi = fast-moving stock is bought on a schedule, custom lines
//               follow the SO (mix of both patterns)
// Second level = what was bought (pre-built / barebone / spare part), which
// only changes the optional assembly/procurement steps. Module numbers follow
// USER-GUIDE.md (4.1 = Sales Order, 2.1 = Purchase Order, ...).
const GROUPS = [
  {
    key: 'so',
    label: 'SO dulu',
    sub: 'Pesanan klien masuk dulu',
    color: '#7c3aed',
    variants: [
      {
        key: 'prebuilt',
        label: 'Pre-built',
        desc: 'Klien pesan PC rakitan jadi. Cek stok pre-built dulu; kalau kurang baru rakit (3.3 → 3.1 → 3.2) atau beli komponen (2.1 → 2.3).',
        steps: [
          { code: '4.1', name: 'Sales Order', view: 'outbound', feature: 'orders' },
          { code: '1.1', name: 'Cek Stok (rak Prebuilt)', view: 'inventory', feature: 'overview' },
          { code: '3.3', name: 'Simulator komponen', view: 'assembly', feature: 'simulator', optional: true },
          { code: '3.1', name: 'Resep BOM', view: 'assembly', feature: 'boms', optional: true },
          { code: '3.2', name: 'Assembly Order', view: 'assembly', feature: 'orders', optional: true },
          { code: '2.2', name: 'Saran Reorder', view: 'scm', feature: 'reorder', optional: true },
          { code: '2.1', name: 'Purchase Order', view: 'scm', feature: 'orders', optional: true },
          { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc', optional: true },
          { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
          { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
          { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
          { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
        ]
      },
      {
        key: 'barebone',
        label: 'Barebone',
        desc: 'Klien pesan barebone. Stoknya ada di rak Barebone; kalau kurang, rakit pakai BOM barebone (3.1 → 3.2) atau beli jadi lewat PO (2.1 → 2.3).',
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
        desc: 'Klien pesan spare part saja. Tanpa perakitan; kalau stok kurang, restock lewat Saran Reorder (2.2) → PO (2.1) → Terima & QC (2.3) → Bayar AP (5.2).',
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
      }
    ]
  },
  {
    key: 'po',
    label: 'PO dulu',
    sub: 'Belanja / restock dulu, klien dilayani dari stok',
    color: '#0369a1',
    variants: [
      {
        key: 'stock',
        label: 'Barang jadi (restock)',
        desc: 'Belanja barang untuk mengisi rak sebelum ada pesanan. Setelah stok siap, pesanan klien dilayani dari stok — tanpa langkah belanja lagi.',
        steps: [
          { code: '2.2', name: 'Saran Reorder (PR)', view: 'scm', feature: 'reorder', optional: true },
          { code: '2.1', name: 'Purchase Order', view: 'scm', feature: 'orders' },
          { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc' },
          { code: '5.2', name: 'Bayar AP', view: 'finance', feature: 'ap', optional: true },
          { divider: 'Stok siap — pesanan klien masuk' },
          { code: '4.1', name: 'Sales Order', view: 'outbound', feature: 'orders' },
          { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
          { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
          { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
          { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
        ]
      },
      {
        key: 'components',
        label: 'Komponen lalu rakit',
        desc: 'Beli komponen dulu (PO), lalu rakit menjadi pre-built/barebone sebelum ada pesanan. Hasil rakitan masuk stok dan baru dijual lewat SO.',
        steps: [
          { code: '2.2', name: 'Saran Reorder (PR)', view: 'scm', feature: 'reorder', optional: true },
          { code: '2.1', name: 'Purchase Order (komponen)', view: 'scm', feature: 'orders' },
          { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc' },
          { code: '5.2', name: 'Bayar AP', view: 'finance', feature: 'ap', optional: true },
          { divider: 'Rakit & isi stok' },
          { code: '3.3', name: 'Simulator komponen', view: 'assembly', feature: 'simulator', optional: true },
          { code: '3.1', name: 'Resep BOM', view: 'assembly', feature: 'boms' },
          { code: '3.2', name: 'Assembly Order', view: 'assembly', feature: 'orders' },
          { code: '1.2', name: 'Nomor Seri', view: 'inventory', feature: 'serials', optional: true },
          { divider: 'Stok siap — pesanan klien masuk' },
          { code: '4.1', name: 'Sales Order', view: 'outbound', feature: 'orders' },
          { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
          { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
          { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
          { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
        ]
      }
    ]
  },
  {
    key: 'combo',
    label: 'Kombinasi',
    sub: 'Sebagian stok PO, sebagian ikut pesanan klien',
    color: '#b45309',
    variants: [
      {
        key: 'mixed',
        label: 'Campuran',
        desc: 'Barang fast-moving di-stok lewat PO terjadwal; baris custom di satu SO dirakit atau dipesan setelah SO masuk. Satu SO tetap satu Surat Jalan dan satu invoice.',
        steps: [
          { code: '4.1', name: 'Sales Order (semua item)', view: 'outbound', feature: 'orders' },
          { code: '1.1', name: 'Cek Stok (semua rak)', view: 'inventory', feature: 'overview' },
          { divider: 'Hanya bila stok kurang' },
          { code: '3.3', name: 'Simulator komponen', view: 'assembly', feature: 'simulator', optional: true },
          { code: '3.1', name: 'Resep BOM', view: 'assembly', feature: 'boms', optional: true },
          { code: '3.2', name: 'Assembly Order', view: 'assembly', feature: 'orders', optional: true },
          { code: '2.2', name: 'Saran Reorder (PR)', view: 'scm', feature: 'reorder', optional: true },
          { code: '2.1', name: 'Purchase Order', view: 'scm', feature: 'orders', optional: true },
          { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc', optional: true },
          { code: '5.2', name: 'Bayar AP', view: 'finance', feature: 'ap', optional: true },
          { divider: 'Kirim ke klien' },
          { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
          { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
          { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
          { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
        ]
      },
      {
        key: 'restock-plus-order',
        label: 'PO rutin + SO custom',
        desc: 'PO rutin (2.2 → 2.1 → 2.3 → 5.2) mengisi rak lebih dulu; barang pesanan khusus tetap dirakit/dipesan setelah SO (4.1) masuk. Baris PO rutin tidak perlu diulang saat ada SO.',
        steps: [
          { code: '2.2', name: 'Saran Reorder (PR)', view: 'scm', feature: 'reorder', optional: true },
          { code: '2.1', name: 'Purchase Order (rutin)', view: 'scm', feature: 'orders' },
          { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc' },
          { code: '5.2', name: 'Bayar AP', view: 'finance', feature: 'ap' },
          { divider: 'Pesanan klien masuk' },
          { code: '4.1', name: 'Sales Order', view: 'outbound', feature: 'orders' },
          { code: '1.1', name: 'Cek Stok', view: 'inventory', feature: 'overview' },
          { divider: 'Hanya bila stok kurang' },
          { code: '3.1', name: 'Resep BOM', view: 'assembly', feature: 'boms', optional: true },
          { code: '3.2', name: 'Assembly Order', view: 'assembly', feature: 'orders', optional: true },
          { code: '2.1', name: 'PO (khusus)', view: 'scm', feature: 'orders', optional: true },
          { code: '2.3', name: 'Terima & QC', view: 'scm', feature: 'grn_qc', optional: true },
          { divider: 'Kirim ke klien' },
          { code: '4.2', name: 'Picking', view: 'outbound', feature: 'picking' },
          { code: '4.3', name: 'Packing', view: 'outbound', feature: 'packing' },
          { code: '4.4', name: 'Surat Jalan', view: 'outbound', feature: 'surat_jalan' },
          { code: '5.3', name: 'AR Invoice & Bayar', view: 'finance', feature: 'ar' }
        ]
      }
    ]
  }
];

const STORAGE_KEY = 'moai_flow_scenario_v2';

function slug(view, feature) {
  const v = view === 'master_data' ? 'master-data' : view;
  return '#' + (feature ? `/${v}/${feature}` : `/${v}`);
}

function readSaved() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { group: 'so', variant: 'prebuilt' };
    const parsed = JSON.parse(raw);
    const g = GROUPS.find((x) => x.key === parsed.group);
    if (!g) return { group: 'so', variant: 'prebuilt' };
    const v = g.variants.find((x) => x.key === parsed.variant) || g.variants[0];
    return { group: g.key, variant: v.key };
  } catch {
    return { group: 'so', variant: 'prebuilt' };
  }
}

export default function FlowGuide({ currentView, currentFeature, language }) {
  const isId = language === 'id';
  const [sel, setSel] = useState(readSaved);

  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(sel)); } catch { /* ignore */ }
  }, [sel]);

  const group = GROUPS.find((g) => g.key === sel.group) || GROUPS[0];
  const variant = group.variants.find((v) => v.key === sel.variant) || group.variants[0];

  const pickGroup = (key) => {
    const g = GROUPS.find((x) => x.key === key);
    if (g) setSel({ group: key, variant: g.variants[0].key });
  };

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: '0.35rem',
      padding: '0.5rem 0.75rem', marginBottom: '0.7rem',
      backgroundColor: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '0.6rem',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '0.68rem', fontWeight: '800', letterSpacing: '0.03em', color: '#475569' }}>
          {isId ? 'ALUR PROSES — mana yang lebih dulu?' : 'BUSINESS FLOW — which comes first?'}
        </span>
        {GROUPS.map((g) => {
          const on = g.key === group.key;
          return (
            <button
              key={g.key}
              type="button"
              onClick={() => pickGroup(g.key)}
              title={g.sub}
              style={{
                padding: '0.22rem 0.65rem', borderRadius: '999px', cursor: 'pointer',
                fontSize: '0.72rem', fontWeight: on ? '800' : '600', whiteSpace: 'nowrap',
                backgroundColor: on ? g.color : '#fff',
                color: on ? '#fff' : '#475569',
                border: `1px solid ${on ? g.color : '#cbd5e1'}`,
              }}
            >
              {g.label}
            </button>
          );
        })}
        <span style={{ fontSize: '0.66rem', color: '#64748b' }}>{group.sub}</span>
      </div>

      {group.variants.length > 1 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
          {group.variants.map((v) => {
            const on = v.key === variant.key;
            return (
              <button
                key={v.key}
                type="button"
                onClick={() => setSel({ group: group.key, variant: v.key })}
                style={{
                  padding: '0.15rem 0.5rem', borderRadius: '0.35rem', cursor: 'pointer',
                  fontSize: '0.68rem', fontWeight: on ? '700' : '500', whiteSpace: 'nowrap',
                  backgroundColor: on ? '#e2e8f0' : 'transparent',
                  color: on ? '#0f172a' : '#64748b',
                  border: `1px solid ${on ? '#94a3b8' : 'transparent'}`,
                }}
              >
                {v.label}
              </button>
            );
          })}
        </div>
      )}

      <div style={{ fontSize: '0.7rem', color: '#475569', lineHeight: 1.35 }}>{variant.desc}</div>

      <div style={{ overflowX: 'auto', paddingBottom: '0.15rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', minWidth: 'max-content' }}>
          {variant.steps.map((s, i) => {
            if (s.divider) {
              return (
                <div key={`div-${i}`} style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                  <span style={{ height: 1, width: '0.6rem', backgroundColor: '#cbd5e1' }} />
                  <span style={{
                    fontSize: '0.62rem', fontWeight: '700', color: '#64748b',
                    backgroundColor: '#eef2f6', border: '1px dashed #cbd5e1',
                    borderRadius: '999px', padding: '0.2rem 0.5rem', whiteSpace: 'nowrap',
                  }}>
                    {s.divider}
                  </span>
                  <ChevronRight size={13} color="#94a3b8" style={{ flexShrink: 0 }} />
                </div>
              );
            }
            const active = currentView === s.view && (currentFeature || null) === s.feature;
            return (
              <div key={`${s.code}-${s.feature}-${i}`} style={{ display: 'flex', alignItems: 'center' }}>
                {i > 0 && !variant.steps[i - 1]?.divider && (
                  <ChevronRight size={13} color="#94a3b8" style={{ flexShrink: 0 }} />
                )}
                <a
                  href={slug(s.view, s.feature)}
                  title={s.optional ? (isId ? 'Opsional — hanya bila stok kurang / perlu' : 'Optional — only when stock is short') : undefined}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: '0.3rem',
                    padding: '0.3rem 0.55rem', borderRadius: '0.4rem', whiteSpace: 'nowrap',
                    fontSize: '0.75rem', fontWeight: active ? '700' : s.optional ? '500' : '600',
                    backgroundColor: active ? group.color : '#fff',
                    color: active ? '#fff' : s.optional ? '#64748b' : '#334155',
                    border: `1px ${s.optional && !active ? 'dashed' : 'solid'} ${active ? group.color : s.optional ? '#cbd5e1' : '#94a3b8'}`,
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

export { GROUPS };
