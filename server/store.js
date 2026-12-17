// =============================================================================
// MOAI ERP v2 — Persistence layer (PostgreSQL-backed collection store)
// =============================================================================
// Single source of truth for every v2 collection. Persists to a local (or
// remote) PostgreSQL database via the `v2_store` table (one row per collection),
// with a Supabase fallback for the hosted deployment and a last-resort
// in-memory mode.
//
// Design (unchanged from the Supabase version):
//   * collection(name) returns a *stable* array/object reference mutated
//     in-place by the handlers.
//   * ensureReady() hydrates the cache before each /api/v2 request (TTL).
//   * persistAll() is awaited BEFORE the response is flushed on mutating
//     requests (write-before-respond), so the write is durable before the
//     client sees a 2xx.
//   * Seed-once: a collection is seeded only when it has never been hydrated.
//
// Realtime: every successful write emits a `change` event on the shared bus
// (server/db.js) which the SSE endpoint fans out to connected clients.
// =============================================================================

import { getPool, emitChange, ensureLocalSchema } from './db.js';

const COLLECTION_TABLE = 'v2_store';
const HYDRATE_TTL_MS = 5000;

// QA run 6 R1: a write handled by one Vercel lambda (e.g. SJ deliver creating
// the AR invoice) stayed invisible on another lambda until its 5 s hydrate TTL
// expired, so the immediate GET /ar-invoices or a stock read could be stale.
// Every v2 request now asks the DB for the collected `updated_at` values and
// re-hydrates as soon as any collection changed, instead of trusting the TTL.
const remoteVersions = new Map(); // collection -> updated_at we last applied
const tsOf = (v) => (v instanceof Date ? v.toISOString() : String(v ?? ''));

/** optional Supabase client (hosted deployment only) */
let supabase = null;

export function bindSupabase(client) {
  supabase = client || null;
}

/** name -> array | object (stable references handed out to callers) */
const cache = new Map();
const initialized = new Set();
const persistedSnapshot = new Map();

let lastHydrateAt = 0;
let hydrateInFlight = null;
let pgAvailable = true;
let lastError = null;

export function collection(name) {
  let ref = cache.get(name);
  if (!ref || !Array.isArray(ref)) {
    ref = [];
    cache.set(name, ref);
  }
  return ref;
}

export function object(name, defaults = {}) {
  let ref = cache.get(name);
  if (!ref || Array.isArray(ref) || typeof ref !== 'object') {
    ref = { ...defaults };
    cache.set(name, ref);
  }
  return ref;
}

function applyValue(name, value) {
  if (Array.isArray(value)) {
    const ref = collection(name);
    const items = value === ref ? value.slice() : value;
    ref.length = 0;
    for (const item of items) ref.push(item);
    return;
  }
  if (value && typeof value === 'object') {
    const ref = object(name, {});
    const source = value === ref ? { ...value } : value;
    for (const key of Object.keys(ref)) delete ref[key];
    Object.assign(ref, source);
    return;
  }
}

function handleError(error, context) {
  lastError = error || null;
  console.warn(`[v2-store] ${context}:`, error?.message || error);
}

// The v2 store used to assume the `v2_store` table already existed: pointing
// DATABASE_URL at a fresh (empty) database made every hydrate fail with
// "relation v2_store does not exist", which permanently disabled Postgres and
// silently dropped the deployment back to memory. Bootstrap the table instead,
// so a bare Postgres URL is all a deployment needs.
let tableReady = false;

async function ensureTable(pool) {
  if (tableReady || !pool) return tableReady;
  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${COLLECTION_TABLE} (
         collection text PRIMARY KEY,
         data jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`
    );
    tableReady = true;
    return true;
  } catch (err) {
    handleError(err, 'pg ensure table');
    return false;
  }
}

function isPgConnectionError(err) {
  const m = String((err && (err.message || err.code)) || '');
  return /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|getaddrinfo|connection refused|connect |terminating connection|Connection terminated/i.test(m);
}

export async function ensureReady() {
  const now = Date.now();
  if (hydrateInFlight) {
    try { await hydrateInFlight; } catch (err) { handleError(err, 'hydrate await'); }
    return;
  }

  // Freshness probe: which collections changed in the DB since we last
  // hydrated? `updated_at` is one timestamp per collection, so this is a tiny
  // query that runs once per /api/v2 request.
  let changedRemote = false;
  const poolProbe = getPool();
  if (poolProbe && pgAvailable) {
    try {
      const { rows } = await poolProbe.query(
        `SELECT collection, updated_at FROM ${COLLECTION_TABLE}`
      );
      for (const row of rows || []) {
        if (!row || !row.collection) continue;
        if (remoteVersions.get(row.collection) !== tsOf(row.updated_at)) { changedRemote = true; break; }
      }
    } catch (err) {
      if (isPgConnectionError(err)) pgAvailable = false;
      else if (/does not exist/i.test(err?.message || '')) tableReady = false;
      handleError(err, 'pg version probe');
    }
  }
  if (!changedRemote && now - lastHydrateAt < HYDRATE_TTL_MS) return;

  hydrateInFlight = (async () => {
    const seen = new Set();
    const pool = getPool();

    // 1) Hydrate from PostgreSQL (primary)
    if (pool && pgAvailable) {
      try {
        // Bootstrap legacy tables too, so the first /api request on a fresh
        // database does not 500 while the schema is still missing.
        await ensureLocalSchema();
        await ensureTable(pool);
        const { rows } = await pool.query(
          `SELECT collection, data, updated_at FROM ${COLLECTION_TABLE}`
        );
        const keptLocal = [];
        for (const row of rows || []) {
          if (!row || !row.collection) continue;
          // A request can mutate a collection and still be awaiting its flush.
          // Hydrating over that copy silently dropped the new document (QA run 7:
          // a BOM vanished while an assembly order still referenced it), so keep
          // the newer local copy and let the next persist write it.
          const local = cache.get(row.collection);
          const localJson = local === undefined ? null : JSON.stringify(local);
          const snapshot = persistedSnapshot.get(row.collection);
          const pendingLocal = localJson != null && snapshot !== undefined && localJson !== snapshot;
          if (pendingLocal) {
            keptLocal.push(row.collection);
            remoteVersions.set(row.collection, tsOf(row.updated_at));
            initialized.add(row.collection);
            seen.add(row.collection);
            continue;
          }
          applyValue(row.collection, row.data);
          persistedSnapshot.set(row.collection, JSON.stringify(row.data));
          remoteVersions.set(row.collection, tsOf(row.updated_at));
          initialized.add(row.collection);
          seen.add(row.collection);
        }
        if (keptLocal.length) {
          console.warn(`[v2-store] kept un-persisted local changes for: ${keptLocal.join(', ')}`);
        }
      } catch (err) {
        handleError(err, 'pg hydrate');
        // A missing table is recoverable (ensureTable creates it); only a real
        // connection failure disables Postgres for this instance.
        if (isPgConnectionError(err)) pgAvailable = false;
      }
    }

    // 2) Fallback to Supabase (hosted deployment)
    if (supabase && supabase.from && !seen.size) {
      try {
        const { data, error } = await supabase
          .from(COLLECTION_TABLE)
          .select('collection,data,updated_at');
        if (error) handleError(error, 'supabase hydrate');
        else for (const row of data || []) {
          if (!row || !row.collection) continue;
          applyValue(row.collection, row.data);
          persistedSnapshot.set(row.collection, JSON.stringify(row.data));
          initialized.add(row.collection);
          seen.add(row.collection);
        }
      } catch (err) {
        handleError(err, 'supabase hydrate');
      }
    }

    // 3) Seed any collection that has never been hydrated (seed-once)
    const seeded = await seedMissing(seen);
    if (seeded.length) console.log('[v2-store] seeded collections:', seeded.join(', '));

    lastHydrateAt = Date.now();
  })();

  const run = hydrateInFlight;
  try {
    await run;
  } catch (err) {
    handleError(err, 'hydrate await');
  } finally {
    // Without this the resolved promise stayed "in flight" forever, so the
    // TTL re-hydrate (and the new freshness probe) could never run again.
    if (hydrateInFlight === run) hydrateInFlight = null;
  }
}

async function seedMissing(seen) {
  if (!seedProvider) return [];
  const defaults = seedProvider() || {};
  const seeded = [];
  for (const [name, value] of Object.entries(defaults)) {
    if (value === undefined) continue;
    const empty = Array.isArray(value) ? value.length === 0 : false;
    if (empty) continue;
    const already = initialized.has(name) || seen.has(name);
    // A collection persisted as an EMPTY array/object (e.g. after a bad bulk
    // import or partial seed) must be re-seeded — "seed-once" must not mean
    // "seed-once-even-if-the-later persisted value is empty".
    const existing = cache.get(name);
    const existingEmpty = !existing || (Array.isArray(existing)
      ? existing.length === 0
      : Object.keys(existing).length === 0);
    if (already && !existingEmpty) continue;
    applyValue(name, value);
    initialized.add(name);
    seeded.push(name);
  }
  if (seeded.length) await persistAll();
  return seeded;
}

// One flush at a time: two requests finishing together used to interleave their
// INSERTs for the same collections, and the slower writer could put a stale copy
// back after the newer one landed (QA run 7, last-write-wins).
let persistChain = Promise.resolve();

export async function persistAll() {
  const run = persistChain.then(() => persistNow(), () => persistNow());
  persistChain = run.catch(() => {});
  return run;
}

// Row identity used by the three-way merge. Every collection row carries an id
// (or sku/code); rows without one fall back to their JSON text.
function mergeKey(item) {
  if (item && typeof item === 'object') {
    const k = item.id ?? item.sku ?? item.code ?? item.serial_no;
    if (k != null && String(k) !== '') return `id:${String(k)}`;
  }
  return `json:${JSON.stringify(item)}`;
}

// Three-way merge for multi-instance deployments: `baseline` is the copy this
// instance last hydrated/persisted, `local` its current (mutated) copy and
// `latest` what the database holds now. Only what this instance actually
// changed relative to baseline (added / updated / removed rows) is applied to
// latest, so writes from another Vercel lambda that this instance never saw
// are preserved instead of being clobbered by a stale whole-collection snapshot
// (QA E2E F2: documents returned 201 then vanished minutes later).
function keyedList(list) {
  const seen = new Map();
  return list.map((it) => {
    const base = mergeKey(it);
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    // Duplicate ids inside a collection (e.g. two rows created in the same
    // millisecond) must stay distinct rows, so disambiguate by occurrence.
    return [`${base}#${n}`, it];
  });
}

function mapOf(list) {
  return new Map(keyedList(list).map(([k, it]) => [k, JSON.stringify(it)]));
}

export function mergeCollection(baseline, local, latest) {
  if (!Array.isArray(local) || !Array.isArray(latest)) return local;
  const base = Array.isArray(baseline) ? baseline : latest;
  const baseMap = mapOf(base);
  const localEntries = keyedList(local);
  const localMap = new Map(localEntries.map(([k, it]) => [k, JSON.stringify(it)]));
  const latestEntries = keyedList(latest);
  const latestMap = new Map(latestEntries.map(([k, it]) => [k, JSON.stringify(it)]));

  const removed = new Set();
  for (const key of baseMap.keys()) if (!localMap.has(key)) removed.add(key);

  const changed = new Map(); // key -> local item
  for (const [key, it] of localEntries) {
    const json = JSON.stringify(it);
    if (baseMap.get(key) !== json && latestMap.get(key) !== json) changed.set(key, it);
  }

  const merged = [];
  for (const [key, it] of latestEntries) {
    if (removed.has(key)) continue;
    if (changed.has(key)) merged.push(changed.get(key));
    else merged.push(it);
  }
  // New rows keep the local order (callers unshift, so newest comes first).
  const added = [];
  for (const [key, it] of localEntries) {
    if (changed.has(key) && !latestMap.has(key)) added.push(it);
  }
  return [...added, ...merged];
}

async function persistNow() {
  const pool = getPool();

  const changed = [];
  for (const [name, value] of cache.entries()) {
    const json = JSON.stringify(value);
    if (persistedSnapshot.get(name) === json) continue;
    changed.push({ name, value });
  }
  if (!changed.length) return { mode: currentMode(), written: 0 };

  let written = 0;

  // --- PostgreSQL primary path -------------------------------------------------
  if (pool && pgAvailable) {
    await ensureTable(pool);
    let client = null;
    for (const { name, value } of changed) {
      try {
        if (!client) client = await pool.connect();
        const prevJson = persistedSnapshot.get(name);
        await client.query('BEGIN');
        // Lock the row so two lambdas writing the same collection serialise:
        // the second one merges onto the first one's result.
        const { rows } = await client.query(
          `SELECT data FROM ${COLLECTION_TABLE} WHERE collection = $1 FOR UPDATE`,
          [name]
        );
        const latest = rows.length ? rows[0].data : undefined;
        let merged = value;
        if (Array.isArray(value) && Array.isArray(latest)) {
          const baseline = prevJson !== undefined ? JSON.parse(prevJson) : latest;
          merged = mergeCollection(baseline, value, latest);
        }
        const mergedJson = JSON.stringify(merged);
        // Snapshot the local array as it was when `merged` was computed. A
        // handler may mutate it while the INSERT/COMMIT awaits; re-applying
        // `merged` afterwards would wipe those fresh writes (parallel product
        // creates lost the last rows). If that happened, skip applyValue —
        // the mutation's queued persist folds the new rows in.
        const localJsonAtMerge = JSON.stringify(value);
        const writtenAt = new Date().toISOString();
        await client.query(
          `INSERT INTO ${COLLECTION_TABLE} (collection, data, updated_at)
           VALUES ($1, $2::jsonb, $3)
           ON CONFLICT (collection)
           DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [name, mergedJson, writtenAt]
        );
        await client.query('COMMIT');
        persistedSnapshot.set(name, mergedJson);
        remoteVersions.set(name, writtenAt);
        // Pull in rows created by other instances so the local cache matches DB.
        if (mergedJson !== localJsonAtMerge && JSON.stringify(value) === localJsonAtMerge) applyValue(name, merged);
        written += 1;
        emitChange(name);
      } catch (err) {
        if (client) { try { await client.query('ROLLBACK'); } catch { /* ignore */ } }
        handleError(err, `pg persist:${name}`);
        if (isPgConnectionError(err)) pgAvailable = false;
        else if (/does not exist/i.test(err?.message || '')) tableReady = false;
      }
    }
    if (client) { try { client.release(); } catch { /* ignore */ } }
    if (written) lastHydrateAt = Date.now();
    return { mode: currentMode(), written };
  }

  // --- Supabase fallback path (hosted) -----------------------------------------
  if (supabase && supabase.from) {
    for (const { name, value } of changed) {
      try {
        const { error } = await supabase
          .from(COLLECTION_TABLE)
          .upsert([{ collection: name, data: value, updated_at: new Date().toISOString() }], { onConflict: 'collection' });
        if (error) { handleError(error, `supabase persist:${name}`); continue; }
        persistedSnapshot.set(name, JSON.stringify(value));
        written += 1;
        emitChange(name);
      } catch (err) {
        handleError(err, `supabase persist:${name}`);
      }
    }
    if (written) lastHydrateAt = Date.now();
    return { mode: currentMode(), written };
  }

  // --- In-memory (no DB configured) --------------------------------------------
  for (const { name, value } of changed) persistedSnapshot.set(name, JSON.stringify(value));
  return { mode: currentMode(), written: 0 };
}

export function invalidate() { lastHydrateAt = 0; }

function currentMode() {
  const pool = getPool();
  if (pool && pgAvailable) return 'postgres';
  if (supabase && supabase.from) return 'supabase';
  return 'memory';
}

export function status() {
  const mode = currentMode();
  return {
    mode,
    durable: mode === 'postgres' || mode === 'supabase',
    table: COLLECTION_TABLE,
    collections: cache.size,
    lastError: lastError ? String(lastError.message || lastError) : null
  };
}

// --- seeding --------------------------------------------------------------------

let seedProvider = null;

export function registerSeed(provider) {
  seedProvider = provider;
}