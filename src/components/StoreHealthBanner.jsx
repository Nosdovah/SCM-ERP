import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { apiService } from '../services/apiService';

/**
 * Honest persistence banner.
 *
 * QA Round 4 CRITICAL-2: the API answered 201 Created while the store lived in
 * memory, so every transaction vanished on the next cold start. Until a durable
 * backend is configured, the UI must say so instead of implying the data is safe.
 */
export default function StoreHealthBanner() {
  const [health, setHealth] = useState(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () => {
      apiService.system.health()
        .then((h) => { if (alive) setHealth(h); })
        .catch(() => { /* health is best-effort */ });
    };
    load();
    const timer = setInterval(load, 60000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  if (dismissed || !health) return null;
  const durable = health.durable ?? health.persistence?.durable;
  if (durable !== false) return null;

  return (
    <div className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="flex-1">
        <p className="font-semibold">Mode memori — data tidak tersimpan permanen</p>
        <p className="text-amber-800">
          Store berjalan tanpa database ({health.persistence?.mode || 'memory'}), jadi transaksi hilang
          saat instance serverless di-restart. Set <code>DATABASE_URL</code> (PostgreSQL/Neon) atau
          <code> SUPABASE_URL</code> + <code>SUPABASE_SERVICE_ROLE_KEY</code> di environment produksi.
        </p>
      </div>
      <button onClick={() => setDismissed(true)} className="rounded p-1 hover:bg-amber-100" aria-label="Tutup peringatan">
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
