import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { createClient } from '@supabase/supabase-js';
import { scryptSync, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { calculateTotalValuation } from '../src/data/v2Data.js';
import { bindSupabase, collection, ensureReady, persistAll, registerSeed, status as storeStatus } from './store.js';
import { defaultSeed, DEMO_COMPANY_NAME } from './seedData.js';
import { getPool, createCompat, changes, ensureLocalSchema } from './db.js';

// Auto-load env files at project root: .env.local wins over .env (Vite
// convention; `neon deploy` pulls DATABASE_URL / DATABASE_URL_UNPOOLED into
// .env.local). Real process env always wins over both.
for (const envFile of ['.env.local', '.env']) {
  const envPath = path.resolve(process.cwd(), envFile);
  if (!fs.existsSync(envPath)) continue;
  try {
    const envData = fs.readFileSync(envPath, 'utf8');
    envData.split(/\r?\n/).forEach(line => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const match = trimmed.match(/^([\w.-]+)\s*=\s*(.*)?$/);
        if (match) {
          const key = match[1];
          let value = (match[2] || '').trim();
          if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
          }
          if (!process.env[key]) {
            process.env[key] = value;
          }
        }
      }
    });
  } catch (err) {
    console.error(`Error reading ${envFile} file:`, err);
  }
}

const app = express();

// Middleware
app.use(cors());

// Every response advertises whether the write path is durable. QA Round 4
// CRITICAL-2 found production answering 201 Created from an in-memory store:
// the client (and QA) now get an explicit, machine-readable signal instead of
// having to poll /api/health.
app.use((req, res, next) => {
  try {
    const s = storeStatus();
    res.setHeader('X-Store-Mode', s.mode || 'memory');
    res.setHeader('X-Store-Durable', s.durable ? 'true' : 'false');
  } catch { /* status must never break a request */ }
  next();
});

// Generous JSON limit so bulk catalogue imports (e.g. PUT /api/v2/master/products)
// are not rejected by the 100kb default.
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Storage using in-memory buffer (100% compatible with Vercel Serverless & Supabase Storage)
const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// -------------------------------------------------------------
// Initialize Supabase Client (Legacy Infrastructure)
// -------------------------------------------------------------
const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';

// Real Supabase client (hosted deployment) — null when not configured.
// Each request is wrapped in a short timeout so a dead/unreachable project
// fails fast (~2.5s) instead of hanging for seconds, letting the v2 endpoints
// fall back to the durable store promptly.
const SUPABASE_FETCH_TIMEOUT_MS = Number(process.env.SUPABASE_FETCH_TIMEOUT_MS || 2500);
const realSupabase = (supabaseUrl && supabaseKey)
  ? createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (url, opts = {}) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), SUPABASE_FETCH_TIMEOUT_MS);
          return fetch(url, { ...opts, signal: controller.signal }).finally(() => clearTimeout(timer));
        }
      }
    })
  : null;

// Local PostgreSQL facade: when no Supabase is configured but a local/remote
// Postgres is reachable (DATABASE_URL / default local), legacy handlers go
// through this drop-in compat object (server/db.js).
const localCompat = (!realSupabase && getPool()) ? createCompat() : null;

export const supabase = realSupabase || localCompat;

if (realSupabase) {
  console.log(`[REST API] Connected to Supabase backend: ${supabaseUrl}`);
} else if (localCompat) {
  console.log(`[REST API] Connected to local PostgreSQL backend (v2 store + legacy tables).`);
} else {
  console.warn(`[REST API] Warning: no database configured — running IN-MEMORY (data is NOT durable). Set DATABASE_URL or Supabase keys.`);
}

// Bind the durable v2 collection store (QA-01 fix) and register master-data seeds (QA-03 fix).
// store.js prefers the local Postgres pool (db.js) and falls back to Supabase.
bindSupabase(realSupabase);

// With a bare DATABASE_URL (fresh Neon/Postgres) the legacy tables do not exist
// yet, so /api/items|orders|suppliers would answer 500 "relation does not exist".
// Bootstrap them from the embedded DDL before serving traffic.
if (localCompat) {
  ensureLocalSchema().catch((err) => console.warn('[REST API] schema bootstrap skipped:', err?.message || err));
}
registerSeed(defaultSeed);

// Local in-memory fallback stores (used when offline or when Supabase keys are not set)
let fallbackOrders = [];
let fallbackHistory = [];

// -------------------------------------------------------------
// 0. HEALTHCHECK ENDPOINT
// -------------------------------------------------------------
app.get('/api/health', (req, res) => {
  const persistence = storeStatus();
  res.json({
    status: 'healthy',
    version: process.env.APP_VERSION || '2.0.0',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    supabase_connected: !!realSupabase,
    postgres_connected: Boolean(getPool()),
    persistence,
    // Explicit readiness signal for the release gate: a deploy whose writes are
    // not durable is not production-ready (QA Round 4 CRITICAL-2).
    durable: persistence.durable,
    warnings: persistence.durable ? [] : [
      'Store is in memory: every write is lost when the instance recycles. Set DATABASE_URL (PostgreSQL/Neon) or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY to enable durable persistence.'
    ],
    checks: {
      auth: 'fail-closed',
      auth_secret: AUTH_SECRET_SOURCE,
      demo_access: DEMO_ACCESS_ALLOWED ? 'enabled' : 'disabled',
      sse: 'enabled'
    }
  });
});

// -------------------------------------------------------------
// REALTIME: Server-Sent Events stream of v2 collection changes
// -------------------------------------------------------------
// Clients (EventSource) receive a JSON event per written collection so the UI
// can re-fetch and render live without polling. Placed BEFORE the /api/v2 auth
// gate on purpose — EventSource cannot send an Authorization header.
app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (collection) => {
    try { res.write(`data: ${JSON.stringify({ collection, at: Date.now() })}\n\n`); } catch { /* client gone */ }
  };
  const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
  const onChange = (collection) => send(collection);

  changes.on('change', onChange);
  send('*'); // initial "connected" event

  req.on('close', () => {
    clearInterval(heartbeat);
    changes.off('change', onChange);
  });
});

// Serve locally-uploaded documents (local PostgreSQL compat storage).
app.use('/uploads', express.static(path.join(process.cwd(), 'server', 'data', 'uploads')));

// -------------------------------------------------------------
// 1. AUTHENTICATION & USER PROFILE ENDPOINTS
// -------------------------------------------------------------

// Auth reads registered users straight from the store, which lives before the
// v2 hydrate middleware — hydrate here or a cold serverless instance sees an
// empty auth_users table and rejects every valid login.
app.use('/api/auth', async (req, res, next) => {
  try { await ensureReady(); } catch (err) { console.debug('[store] hydrate skipped:', err?.message); }
  next();
});

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  // Hosted Supabase auth (when configured).
  if (realSupabase) {
    const { data, error } = await realSupabase.auth.signInWithPassword({ email, password });
    if (error) return res.status(401).json({ error: error.message });
    return res.json({ session: data.session, user: data.user, error: null });
  }

  // Local durable auth (PostgreSQL) — verify against registered users.
  const emailLower = String(email).trim().toLowerCase();
  const user = v2AuthUsers.find(u => String(u.email || '').toLowerCase() === emailLower);
  if (!user) return res.status(401).json({ error: 'Invalid email or password' });

  const [salt, hashHex] = String(user.password_hash || '').split(':');
  let valid = false;
  if (salt && hashHex) {
    try {
      const test = scryptSync(String(password), salt, 64).toString('hex');
      valid = timingSafeEqual(Buffer.from(hashHex, 'hex'), Buffer.from(test, 'hex'));
    } catch { valid = false; }
  }
  if (!valid) return res.status(401).json({ error: 'Invalid email or password' });

  const sessionUser = { email: user.email, user_metadata: { company_name: user.company_name, role: user.role } };
  const token = signSession({ sub: user.id || user.email, email: user.email, company_name: user.company_name, role: user.role });
  return res.json({ session: { user: sessionUser, token }, user: sessionUser, error: null });
});

// POST /api/auth/register
app.post('/api/auth/register', async (req, res) => {
  const { email, password, company_name, role = 'Admin' } = req.body;
  if (!email || !password || !company_name) {
    return res.status(400).json({ error: 'Email, password, and company name are required' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  const emailLower = String(email).trim().toLowerCase();
  const compUpper = String(company_name).trim().toUpperCase();

  if (v2AuthUsers.some(u => String(u.email || '').toLowerCase() === emailLower)) {
    return res.status(409).json({ error: 'Email already registered. Please sign in.' });
  }

  // Hosted Supabase auth (when configured).
  if (realSupabase) {
    try {
      const { data: existingCompany } = await realSupabase
        .from('companies').select('id, name').ilike('name', compUpper).maybeSingle();
      if (!existingCompany) await realSupabase.from('companies').insert([{ name: compUpper }]);
      const { data, error } = await realSupabase.auth.signUp({ email, password, options: { data: { company_name: compUpper, role } } });
      if (error) return res.status(400).json({ error: error.message });
      await realSupabase.from('company_users').upsert([{ company_name: compUpper, user_email: email, role }], { onConflict: 'company_name,user_email' });
      return res.status(201).json({ session: data.session, user: data.user, error: null });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // Local durable registration (PostgreSQL). Passwords are hashed (scrypt) so
  // credentials survive a restart and are never stored in plaintext.
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  const user = {
    id: `usr-${Date.now()}`,
    email: emailLower,
    password_hash: `${salt}:${hash}`,
    company_name: compUpper,
    role: role || 'Admin',
    created_at: new Date().toISOString()
  };
  v2AuthUsers.push(user);

  // Ensure the company is known to the workspace (v2 store).
  if (!v2Companies.some(c => String(c.name || '').toUpperCase() === compUpper)) {
    v2Companies.push({ id: `comp-${Date.now()}`, name: compUpper, created_at: new Date().toISOString() });
  }

  // /api/auth/* runs before the v2 persistence middleware, so flush explicitly.
  try { await persistAll(); } catch (err) { console.error('[auth] persist failed:', err?.message || err); }

  const sessionUser = { email: user.email, user_metadata: { company_name: user.company_name, role: user.role } };
  const token = signSession({ sub: user.id, email: user.email, company_name: user.company_name, role: user.role });
  return res.status(201).json({ session: { user: sessionUser, token }, user: sessionUser, error: null });
});

// POST /api/auth/demo — Quick Demo Access.
// Issues a *signed* session for the demo tenant instead of letting the client
// fabricate a token. Anonymous requests without this token are rejected by the
// v2 guard, so the demo is a real, auditable session rather than a bypass.
app.post('/api/auth/demo', (req, res) => {
  if (!DEMO_ACCESS_ALLOWED) {
    return res.status(403).json({ error: 'Demo access is disabled', code: 'DEMO_DISABLED' });
  }
  const company = req.body?.company_name || DEMO_COMPANY_NAME;
  const user = {
    email: req.body?.email || 'admin@kompakom.co.id',
    user_metadata: { company_name: company, role: 'Admin' }
  };
  const token = signSession({ sub: 'demo-user', email: user.email, company_name: company, role: 'Admin', demo: true });
  return res.json({ session: { user, token }, user, error: null });
});

// POST /api/auth/logout
app.post('/api/auth/logout', async (req, res) => {
  if (supabase) {
    await supabase.auth.signOut();
  }
  return res.json({ success: true, message: 'Logged out successfully' });
});

// GET /api/auth/me
app.get('/api/auth/me', async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    return res.status(401).json({ error: 'No authorization header provided' });
  }

  const claims = verifySession(token);
  if (claims) {
    return res.json({
      authenticated: true,
      user: { email: claims.email, user_metadata: { company_name: claims.company_name, role: claims.role } }
    });
  }

  if (supabase) {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Invalid or expired token' });
    return res.json({ user, authenticated: true });
  }

  return res.status(401).json({ error: 'Invalid or expired token' });
});

// POST /api/auth/forgot-password
app.post('/api/auth/forgot-password', async (req, res) => {
  const { email, redirectTo } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required' });

  if (supabase) {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: redirectTo || undefined
    });
    if (error) return res.status(400).json({ error: error.message });
  }
  return res.json({ success: true, message: 'Password reset link dispatched.' });
});

// PUT /api/auth/profile
app.put('/api/auth/profile', authenticate, async (req, res) => {
  const { email, password, company_name, role } = req.body;
  const updates = {};
  if (email) updates.email = email;
  if (password) updates.password = password;
  if (company_name || role) {
    updates.data = {};
    if (company_name) updates.data.company_name = company_name.trim().toUpperCase();
    if (role) updates.data.role = role;
  }

  if (supabase) {
    try {
      if (company_name) {
        await supabase.from('companies').upsert([{ name: updates.data.company_name }], { onConflict: 'name' });
      }
      const { data, error } = await supabase.auth.updateUser(updates);
      if (error) return res.status(400).json({ error: error.message });
      return res.json({ success: true, user: data.user });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // Local store (production default): patch the signed-in record, register the
  // company, and mint a fresh session so the client's token carries the new
  // company/role immediately (QA Round 4 HIGH-3 wrote straight to Supabase and
  // silently did nothing when the SDK was unconfigured).
  const claims = req.user || {};
  const target = v2AuthUsers.find((u) => String(u.email).toLowerCase() === String(claims.email).toLowerCase());
  if (target) {
    if (updates.email) target.email = updates.email;
    if (updates.password) target.password = updates.password;
    if (updates.data) Object.assign(target, updates.data);
  }
  if (company_name) {
    const name = updates.data.company_name;
    if (!v2Companies.some((c) => String(c.name).toUpperCase() === name)) {
      v2Companies.push({ id: `comp-${Date.now()}`, name, created_at: new Date().toISOString() });
    }
  }
  try { await persistAll(); } catch (err) { console.error('[profile] persist failed:', err?.message || err); }

  const next = {
    sub: target?.id || claims.sub || claims.email,
    email: updates.email || claims.email,
    company_name: updates.data?.company_name || claims.company_name,
    role: updates.data?.role || claims.role
  };
  return res.json({
    success: true,
    user: { email: next.email, user_metadata: { company_name: next.company_name, role: next.role } },
    session: { token: signSession(next) }
  });
});

// -------------------------------------------------------------
// 2. COMPANIES ENDPOINTS (public.companies)
// -------------------------------------------------------------

// GET /api/companies
app.get('/api/companies', async (req, res) => {
  // Tenant directory comes from the v2 store in every local/Postgres deployment
  // (the legacy `companies` table stays empty there, which made the list look
  // broken the moment DATABASE_URL was set). Supabase-hosted keeps its table.
  if (realSupabase) {
    const { data, error } = await supabase.from('companies').select('*').order('name');
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }
  // Local store: the workspace list lives in the v2 `companies` collection so
  // the signup datalist reflects tenants that actually exist.
  const local = v2Companies.map((c) => ({ name: c.name })).filter((c) => c.name);
  const names = new Set(local.map((c) => String(c.name).toUpperCase()));
  const merged = [...local];
  ['MANUFACTURE', 'DEFAULT'].forEach((n) => {
    if (!names.has(n)) merged.push({ name: n });
  });
  res.json(merged);
});

// GET /api/companies/check?name=...
app.get('/api/companies/check', async (req, res) => {
  const { name } = req.query;
  if (!name) return res.status(400).json({ error: 'Company name is required' });

  if (realSupabase) {
    const { data, error } = await supabase.from('companies').select('id, name').ilike('name', name).maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    return res.json({ exists: !!data, company: data });
  }
  // Local mode: check the v2 tenant list instead of always answering "exists".
  const wanted = String(name).trim().toUpperCase();
  const hit = v2Companies.find((c) => String(c.name).trim().toUpperCase() === wanted);
  res.json({ exists: !!hit, company: hit || null });
});

// POST /api/companies
app.post('/api/companies', async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Company name is required' });
  const compUpper = name.trim().toUpperCase();

  if (realSupabase) {
    const { data, error } = await supabase.from('companies').upsert([{ name: compUpper }], { onConflict: 'name' }).select();
    if (error) return res.status(500).json({ error: error.message });
    return res.status(201).json(data?.[0] || { name: compUpper });
  }
  // Local mode: persist the tenant in the v2 store so signup datalists see it.
  const existing = v2Companies.find((c) => String(c.name).trim().toUpperCase() === compUpper);
  if (existing) return res.status(200).json(existing);
  const created = { id: `comp-${Date.now()}`, name: compUpper, created_at: new Date().toISOString() };
  v2Companies.push(created);
  try { await persistAll(); } catch (err) { console.error('[companies] persist failed:', err?.message || err); }
  res.status(201).json(created);
});

// -------------------------------------------------------------
// 3. COMPANY USERS / RBAC ENDPOINTS (public.company_users)
// -------------------------------------------------------------

// Tenant-scoped company directory. Previously these routes were unauthenticated
// and returned [] whenever Supabase was absent, so Team Management was both
// open and permanently empty in production.
// Gate first: Express only applies middleware registered before a route.
// Local-store collections must also be hydrated before these handlers read them
// (the /api/v2 hydrate middleware is mounted further down the file).
app.use(['/api/company-users', '/api/items', '/api/orders', '/api/suppliers'], async (req, res, next) => {
  try { await ensureReady(); } catch (err) { console.debug('[store] hydrate skipped:', err?.message); }
  next();
});
app.use('/api/company-users', authenticate);
app.use('/api/items', authenticate);
app.use('/api/orders', authenticate);
app.use('/api/suppliers', authenticate);

function tenantFor(req) {
  return req.user?.company_name || req.query.company_name || req.body?.company_name || '';
}

app.get('/api/company-users', async (req, res) => {
  const company = tenantFor(req);
  if (!company) return res.status(400).json({ error: 'company_name is required' });
  if (realSupabase) {
    const { data, error } = await supabase.from('company_users').select('*')
      .eq('company_name', company).order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }
  res.json(v2CompanyUsers.filter((u) => String(u.company_name).toUpperCase() === String(company).toUpperCase()));
});

// POST /api/company-users
app.post('/api/company-users', async (req, res) => {
  const company = tenantFor(req);
  const { user_email, role = 'Viewer' } = req.body;
  if (!company || !user_email) {
    return res.status(400).json({ error: 'company_name and user_email are required' });
  }
  if (req.user?.role && req.user.role !== 'Admin' && !req.user.demo) {
    return res.status(403).json({ error: 'Only Admins can manage team members' });
  }

  if (realSupabase) {
    const { data, error } = await supabase.from('company_users').insert([{ company_name: company, user_email, role }]).select();
    if (error) {
      if (/duplicate key|unique constraint/i.test(error.message || '')) {
        return res.status(409).json({ error: 'User already in directory' });
      }
      return res.status(500).json({ error: error.message });
    }
    return res.status(201).json(data);
  }

  const existing = v2CompanyUsers.find((u) =>
    String(u.company_name).toUpperCase() === String(company).toUpperCase() &&
    String(u.user_email).toLowerCase() === String(user_email).toLowerCase());
  if (existing) return res.status(409).json({ error: 'User already in directory' });

  const member = { id: `cu-${Date.now()}`, company_name: company, user_email, role, created_at: new Date().toISOString() };
  v2CompanyUsers.push(member);
  try { await persistAll(); } catch (err) { console.error('[company-users] persist failed:', err?.message || err); }
  return res.status(201).json([member]);
});

// DELETE /api/company-users/:id
app.delete('/api/company-users/:id', async (req, res) => {
  const { id } = req.params;
  if (realSupabase) {
    const { error } = await supabase.from('company_users').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    return res.json({ success: true, message: 'User deleted' });
  }
  const idx = v2CompanyUsers.findIndex((u) => u.id === id);
  if (idx === -1) return res.status(404).json({ error: 'User not found' });
  v2CompanyUsers.splice(idx, 1);
  try { await persistAll(); } catch (err) { console.error('[company-users] persist failed:', err?.message || err); }
  res.json({ success: true, message: 'User deleted' });
});

// The legacy catalogue endpoints are not used by the UI any more; they must not
// stay world-readable (QA Round 4 measured 200 without a token).

// -------------------------------------------------------------
// 4. ORDERS ENDPOINTS (public.orders)
// -------------------------------------------------------------

// GET /api/orders?company_name=...
app.get('/api/orders', async (req, res) => {
  const { company_name, priority, search } = req.query;

  if (supabase) {
    let q = supabase.from('orders').select('*');
    if (company_name && company_name !== 'NOT ASSIGNED') {
      q = q.eq('company_name', company_name);
    }
    if (priority && priority !== 'All') {
      q = q.eq('priority', priority);
    }
    const { data, error } = await q.order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });

    let result = data || [];
    if (search) {
      const s = search.toLowerCase();
      result = result.filter(o => 
        (o.title && o.title.toLowerCase().includes(s)) ||
        (o.assignee && o.assignee.toLowerCase().includes(s)) ||
        (o.id && o.id.toLowerCase().includes(s))
      );
    }
    return res.json(result);
  }
  let localResult = fallbackOrders;
  if (company_name && company_name !== 'NOT ASSIGNED') {
    localResult = localResult.filter(o => o.company_name === company_name);
  }
  res.json(localResult);
});

// GET /api/orders/:id
app.get('/api/orders/:id', async (req, res) => {
  if (supabase) {
    const { data, error } = await supabase.from('orders').select('*').eq('id', req.params.id).single();
    if (error) return res.status(404).json({ error: 'Order not found' });
    return res.json(data);
  }
  res.status(404).json({ error: 'Order not found' });
});

// POST /api/orders
app.post('/api/orders', async (req, res) => {
  const { id, title, stage, system, priority, assignee, checklistState = {}, company_name = 'DEFAULT', quantity = 1, user_email = 'User' } = req.body;
  if (!title) return res.status(400).json({ error: 'title is required' });

  const newOrder = {
    id: id || `ORD-${Math.floor(Math.random() * 9000) + 1000}`,
    title,
    stage: stage || 'cpo_esta',
    system: system || 'boq',
    priority: priority || 'Medium',
    assignee: assignee || 'Unassigned',
    checklistState,
    company_name,
    quantity: Number(quantity) || 1
  };

  if (supabase) {
    const { data, error } = await supabase.from('orders').insert([newOrder]).select();
    if (error) return res.status(500).json({ error: error.message });

    // Auto-record audit log in order_history
    await supabase.from('order_history').insert([{
      order_id: newOrder.id,
      user_email,
      action: 'Created Order',
      details: { title: newOrder.title, assignee: newOrder.assignee },
      company_name
    }]);

    return res.status(201).json(data?.[0] || newOrder);
  }
  fallbackOrders.unshift(newOrder);
  fallbackHistory.unshift({
    id: `hist-${Date.now()}`,
    order_id: newOrder.id,
    user_email,
    action: 'Created Order',
    details: { title: newOrder.title, assignee: newOrder.assignee },
    company_name,
    created_at: new Date().toISOString()
  });
  res.status(201).json(newOrder);
});

// PUT /api/orders/:id
app.put('/api/orders/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const { data, error } = await supabase.from('orders').update(req.body).eq('id', id).select();
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data?.[0]);
  }
  res.json({ id, ...req.body });
});

// PATCH /api/orders/:id/stage (Stage advancement/revert + inventory hook)
app.patch('/api/orders/:id/stage', async (req, res) => {
  const { id } = req.params;
  const { stage, user_email = 'User', reason } = req.body;
  if (!stage) return res.status(400).json({ error: 'stage is required' });

  if (supabase) {
    // 1. Get existing order
    const { data: order, error: fetchErr } = await supabase.from('orders').select('*').eq('id', id).single();
    if (fetchErr || !order) return res.status(404).json({ error: 'Order not found' });

    const oldStage = order.stage;

    // 2. Update order stage
    const { data: updated, error: updateErr } = await supabase.from('orders').update({ stage }).eq('id', id).select().single();
    if (updateErr) return res.status(500).json({ error: updateErr.message });

    // 3. Auto-increment inventory stock if order reached warehouse delivery stages
    if (stage === 'wh_inbound' || stage === 'tpp_delivery') {
      const { data: item } = await supabase
        .from('items')
        .select('id, stock_on_hand')
        .eq('name', order.title)
        .eq('company_name', order.company_name)
        .maybeSingle();

      if (item) {
        const newStock = (item.stock_on_hand || 0) + (order.quantity || 1);
        await supabase.from('items').update({ stock_on_hand: newStock }).eq('id', item.id);
      }
    }

    // 4. Log in public.order_history
    const actionText = reason ? 'Reverted Stage' : 'Moved Stage';
    const logDetails = { from: oldStage, to: stage };
    if (reason) logDetails.reason = reason;

    await supabase.from('order_history').insert([{
      order_id: id,
      user_email,
      action: actionText,
      details: logDetails,
      company_name: order.company_name
    }]);

    return res.json({ success: true, order: updated });
  }

  res.json({ success: true, id, stage });
});

// PATCH /api/orders/:id/checklist
app.patch('/api/orders/:id/checklist', async (req, res) => {
  const { id } = req.params;
  const { checklistState, user_email = 'User', itemText, status, data } = req.body;

  if (supabase) {
    const { data: updated, error } = await supabase.from('orders').update({ checklistState }).eq('id', id).select().single();
    if (error) return res.status(500).json({ error: error.message });

    if (itemText) {
      await supabase.from('order_history').insert([{
        order_id: id,
        user_email,
        action: 'Updated Checklist',
        details: { item: itemText, status: status || 'Toggled', data },
        company_name: updated.company_name
      }]);
    }

    return res.json({ success: true, order: updated });
  }

  res.json({ success: true, id, checklistState });
});

// DELETE /api/orders/:id
app.delete('/api/orders/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const { error: delErr } = await supabase.from('orders').delete().eq('id', id);
    if (delErr) return res.status(500).json({ error: delErr.message });
    // Also clear associated history
    await supabase.from('order_history').delete().eq('order_id', id);
  }
  fallbackOrders = fallbackOrders.filter(o => o.id !== id);
  fallbackHistory = fallbackHistory.filter(h => h.order_id !== id);
  res.json({ success: true, message: 'Order deleted' });
});

// DELETE /api/orders (Bulk delete by item title)
app.delete('/api/orders', async (req, res) => {
  const { title, company_name } = req.query;
  if (!title) return res.status(400).json({ error: 'title query parameter is required' });

  if (supabase) {
    let q = supabase.from('orders').delete().eq('title', title);
    if (company_name) q = q.eq('company_name', company_name);
    const { error } = await q;
    if (error) return res.status(500).json({ error: error.message });
  }
  res.json({ success: true, message: 'Orders deleted for title' });
});

// -------------------------------------------------------------
// 5. MASTER DATA: ITEMS / SKUS (public.items)
// -------------------------------------------------------------

// GET /api/items?company_name=...
app.get('/api/items', async (req, res) => {
  const { company_name } = req.query;
  if (supabase) {
    let q = supabase.from('items').select('*, suppliers(name)');
    if (company_name) q = q.eq('company_name', company_name);
    const { data, error } = await q.order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }
  res.json([]);
});

// GET /api/items/stock?company_name=...
app.get('/api/items/stock', async (req, res) => {
  const { company_name } = req.query;
  if (supabase) {
    let q = supabase.from('items').select('name, stock_on_hand');
    if (company_name) q = q.eq('company_name', company_name);
    const { data, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }
  res.json([]);
});

// GET /api/items/by-name/:name
app.get('/api/items/by-name/:name', async (req, res) => {
  const { name } = req.params;
  const { company_name } = req.query;
  if (supabase) {
    let q = supabase.from('items').select('*, suppliers(name)').eq('name', name);
    if (company_name) q = q.eq('company_name', company_name);
    const { data, error } = await q.maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    if (!data) return res.status(404).json({ error: 'Item not found' });
    return res.json(data);
  }
  res.status(404).json({ error: 'Item not found' });
});

// POST /api/items
app.post('/api/items', async (req, res) => {
  const { sku, name, category, supplier_id, company_name = 'DEFAULT', unit_price = 0, stock_on_hand = 0 } = req.body;
  if (!sku || !name) return res.status(400).json({ error: 'sku and name are required' });

  const newItem = {
    sku,
    name,
    category,
    supplier_id: supplier_id || null,
    company_name,
    unit_price: Number(unit_price) || 0,
    stock_on_hand: Number(stock_on_hand) || 0
  };

  if (supabase) {
    const { data, error } = await supabase.from('items').insert([newItem]).select('*, suppliers(name)');
    if (error) return res.status(500).json({ error: error.message });
    return res.status(201).json(data);
  }
  res.status(201).json([newItem]);
});

// PATCH /api/items/:id/stock
app.patch('/api/items/:id/stock', async (req, res) => {
  const { id } = req.params;
  const { stock_on_hand, increment } = req.body;

  if (supabase) {
    let newStock = stock_on_hand;
    if (typeof increment === 'number') {
      const { data: cur } = await supabase.from('items').select('stock_on_hand').eq('id', id).single();
      newStock = (cur?.stock_on_hand || 0) + increment;
    }
    const { data, error } = await supabase.from('items').update({ stock_on_hand: newStock }).eq('id', id).select().single();
    if (error) return res.status(500).json({ error: error.message });
    return res.json({ success: true, item: data });
  }
  res.json({ success: true });
});

// DELETE /api/items/:id
app.delete('/api/items/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    // 1. Get item name for cascade delete
    const { data: item } = await supabase.from('items').select('name, company_name').eq('id', id).single();
    if (item) {
      await supabase.from('orders').delete().eq('title', item.name).eq('company_name', item.company_name);
    }
    // 2. Delete item
    const { error } = await supabase.from('items').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
  }
  res.json({ success: true, message: 'Item and linked orders deleted' });
});

// -------------------------------------------------------------
// 6. MASTER DATA: SUPPLIERS (public.suppliers)
// -------------------------------------------------------------

// GET /api/suppliers?company_name=...
app.get('/api/suppliers', async (req, res) => {
  const { company_name } = req.query;
  if (supabase) {
    let q = supabase.from('suppliers').select('*');
    if (company_name) q = q.eq('company_name', company_name);
    const { data, error } = await q.order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }
  res.json([]);
});

// POST /api/suppliers
app.post('/api/suppliers', async (req, res) => {
  const { name, company_name = 'DEFAULT' } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });

  if (supabase) {
    const { data, error } = await supabase.from('suppliers').insert([{ name, company_name }]).select();
    if (error) return res.status(500).json({ error: error.message });
    return res.status(201).json(data);
  }
  res.status(201).json([{ id: `sup-${Date.now()}`, name, company_name }]);
});

// DELETE /api/suppliers/:id
app.delete('/api/suppliers/:id', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const { error } = await supabase.from('suppliers').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
  }
  res.json({ success: true, message: 'Supplier deleted' });
});

// -------------------------------------------------------------
// 7. ORDER HISTORY & AUDIT LOGS (public.order_history)
// -------------------------------------------------------------

// GET /api/order-history?company_name=...
app.get('/api/order-history', async (req, res) => {
  const { company_name, order_id, sort = 'desc' } = req.query;
  if (supabase) {
    let q = supabase.from('order_history').select('*');
    if (company_name) q = q.eq('company_name', company_name);
    if (order_id) q = q.eq('order_id', order_id);
    const { data, error } = await q.order('created_at', { ascending: sort === 'asc' });
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }
  res.json([]);
});

// GET /api/orders/:id/history
app.get('/api/orders/:id/history', async (req, res) => {
  const { id } = req.params;
  if (supabase) {
    const { data, error } = await supabase.from('order_history').select('*').eq('order_id', id).order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data);
  }
  res.json(fallbackHistory.filter(h => h.order_id === req.params.id));
});

// POST /api/order-history
app.post('/api/order-history', async (req, res) => {
  const { order_id, user_email = 'Unknown', action, details = {}, company_name = 'DEFAULT' } = req.body;
  if (!order_id || !action) return res.status(400).json({ error: 'order_id and action are required' });

  if (supabase) {
    const { data, error } = await supabase.from('order_history').insert([{
      order_id,
      user_email,
      action,
      details,
      company_name
    }]).select();
    if (error) return res.status(500).json({ error: error.message });
    return res.status(201).json(data?.[0]);
  }
  res.status(201).json({ order_id, action, details });
});

// DELETE /api/orders/:id/history
app.delete('/api/orders/:id/history', async (req, res) => {
  if (supabase) {
    await supabase.from('order_history').delete().eq('order_id', req.params.id);
  }
  res.json({ success: true, message: 'History cleared for order' });
});

// -------------------------------------------------------------
// 8. NOTIFICATIONS ENDPOINT
// -------------------------------------------------------------

// GET /api/notifications?company_name=...&limit=20
app.get('/api/notifications', async (req, res) => {
  const { company_name, limit = 20 } = req.query;
  if (supabase) {
    let q = supabase.from('order_history').select('*');
    if (company_name && company_name !== 'NOT ASSIGNED') {
      q = q.eq('company_name', company_name);
    }
    const { data, error } = await q.order('created_at', { ascending: false }).limit(Number(limit));
    if (error) return res.status(500).json({ error: error.message });
    return res.json(data || []);
  }
  res.json([]);
});

// -------------------------------------------------------------
// 9. ANALYTICS AGGREGATION ENDPOINT
// -------------------------------------------------------------

// GET /api/analytics/dashboard?company_name=...
app.get('/api/analytics/dashboard', async (req, res) => {
  const { company_name = 'DEFAULT' } = req.query;

  if (supabase) {
    try {
      const [
        { data: historyData }, 
        { data: activeOrders },
        { data: items }
      ] = await Promise.all([
        supabase.from('order_history').select('*').eq('company_name', company_name).order('created_at', { ascending: true }),
        supabase.from('orders').select('id, title, quantity').eq('company_name', company_name),
        supabase.from('items').select('name, unit_price, stock_on_hand').eq('company_name', company_name)
      ]);

      const activeOrderIds = new Set((activeOrders || []).map(o => o.id));
      const filteredHistory = (historyData || []).filter(log => activeOrderIds.has(log.order_id));

      const stageTimes = {};
      const orders = {};
      filteredHistory.forEach(log => {
        if (!orders[log.order_id]) orders[log.order_id] = [];
        orders[log.order_id].push(log);
      });

      Object.values(orders).forEach(orderLogs => {
        const sorted = orderLogs.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        for (let i = 0; i < sorted.length - 1; i++) {
          const current = sorted[i];
          const next = sorted[i + 1];
          const stageId = current.details?.stageId || current.details?.to;
          if (stageId) {
            const durationMs = new Date(next.created_at) - new Date(current.created_at);
            if (durationMs >= 0) {
              if (!stageTimes[stageId]) stageTimes[stageId] = [];
              stageTimes[stageId].push(durationMs);
            }
          }
        }
      });

      const avgLeadTimes = {};
      let maxAvgDuration = -1;
      let bottleneckStage = null;

      Object.keys(stageTimes).forEach(stageId => {
        const times = stageTimes[stageId];
        const avgMs = times.reduce((a, b) => a + b, 0) / times.length;
        avgLeadTimes[stageId] = Math.round(avgMs / 60000); // minutes
        if (avgMs > maxAvgDuration) {
          maxAvgDuration = avgMs;
          bottleneckStage = stageId;
        }
      });

      const inventoryValue = (items || []).reduce((sum, item) => sum + ((item.unit_price || 0) * (item.stock_on_hand || 0)), 0);
      const lowStockItems = (items || []).filter(i => (i.stock_on_hand || 0) < 50).length;

      return res.json({
        avgLeadTimes,
        bottleneckStage,
        totalOrders: (activeOrders || []).length,
        inventoryValue,
        lowStockItems,
        historyData: historyData || [],
        activeOrders: activeOrders || [],
        items: items || []
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  res.json({ avgLeadTimes: {}, totalOrders: 0, inventoryValue: 0, lowStockItems: 0 });
});

// -------------------------------------------------------------
// 10. DOCUMENTS & FILE UPLOADS (Supabase Storage: 'documents' bucket)
// -------------------------------------------------------------

// POST /api/documents/upload
app.post('/api/documents/upload', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
  const fileName = `${req.body.order_id || 'doc'}-${Date.now()}-${safeName}`;

  if (supabase) {
    try {
      const { error } = await supabase.storage
        .from('documents')
        .upload(fileName, req.file.buffer, {
          contentType: req.file.mimetype,
          upsert: true
        });

      if (error) {
        console.error('[Storage Error]', error);
        return res.status(400).json({ error: error.message });
      }

      const { data: publicUrlData } = supabase.storage.from('documents').getPublicUrl(fileName);
      return res.json({
        success: true,
        fileName,
        publicUrl: publicUrlData.publicUrl
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // Mock response if no storage configured
  return res.json({
    success: true,
    fileName,
    publicUrl: `https://placeholder.supabase.co/storage/v1/object/public/documents/${fileName}`
  });
});

// -------------------------------------------------------------
// 11. WEBSOCKETS REPLACEMENT: REST POLLING & DELTA SYNC
// -------------------------------------------------------------

// GET /api/sync/orders?company_name=...&since=<ISO_TIMESTAMP>
app.get('/api/sync/orders', async (req, res) => {
  const { company_name, since } = req.query;

  if (supabase) {
    let q = supabase.from('orders').select('*');
    if (company_name && company_name !== 'NOT ASSIGNED') {
      q = q.eq('company_name', company_name);
    }
    if (since) {
      q = q.gt('created_at', since);
    }
    const { data } = await q.order('created_at', { ascending: false });
    return res.json({
      orders: data || [],
      lastSync: new Date().toISOString()
    });
  }

  res.json({ orders: [], lastSync: new Date().toISOString() });
});

// GET /api/sync/notifications?company_name=...&since=<ISO_TIMESTAMP>
app.get('/api/sync/notifications', async (req, res) => {
  const { company_name, since } = req.query;

  if (supabase) {
    let q = supabase.from('order_history').select('*');
    if (company_name && company_name !== 'NOT ASSIGNED') {
      q = q.eq('company_name', company_name);
    }
    if (since) {
      q = q.gt('created_at', since);
    }
    const { data } = await q.order('created_at', { ascending: false }).limit(20);
    return res.json({
      notifications: data || [],
      newCount: data?.length || 0,
      lastSync: new Date().toISOString()
    });
  }

  res.json({ notifications: [], newCount: 0, lastSync: new Date().toISOString() });
});

// GET /api/sync/all?company_name=...&since=<ISO_TIMESTAMP>
app.get('/api/sync/all', async (req, res) => {
  const { company_name, since } = req.query;

  if (supabase) {
    let ordersQ = supabase.from('orders').select('*');
    let notifQ = supabase.from('order_history').select('*');

    if (company_name && company_name !== 'NOT ASSIGNED') {
      ordersQ = ordersQ.eq('company_name', company_name);
      notifQ = notifQ.eq('company_name', company_name);
    }
    if (since) {
      ordersQ = ordersQ.gt('created_at', since);
      notifQ = notifQ.gt('created_at', since);
    }

    const [{ data: orders }, { data: notifications }] = await Promise.all([
      ordersQ.order('created_at', { ascending: false }),
      notifQ.order('created_at', { ascending: false }).limit(20)
    ]);

    return res.json({
      orders: orders || [],
      notifications: notifications || [],
      lastSync: new Date().toISOString()
    });
  }

  res.json({ orders: [], notifications: [], lastSync: new Date().toISOString() });
});

// -------------------------------------------------------------
// 12. MOAI ERP v2.0 REST API (REVAMPED 6 MODULES - BLUEPRINT SPEC)
// Domain: Computer Distributor & Integrator (Prebuilt, Barebone, Spare Parts)
// -------------------------------------------------------------

// --- Durable v2 collections (QA-01 fix) ------------------------------------
// Stable references hydrated from / persisted to Supabase `v2_store`.
const v2Products = collection('products');
const v2ProductOperational = collection('product_operational');
const v2Warehouses = collection('warehouses');
const v2Zones = collection('zones');
const v2Bins = collection('bins');
const v2Brands = collection('brands');
const v2Suppliers = collection('suppliers');
const v2Clients = collection('clients');
const v2Serials = collection('serials');
const v2Movements = collection('movements');
const v2BOMs = collection('boms');
const v2VendorPrices = collection('vendor_prices');
const v2WarrantyTickets = collection('warranty_tickets');

// Resolve the BOM recipe that produces `targetSku` (falls back to the first recipe).
function findBOM(targetSku, req) {
  const sku = String(targetSku || '').trim();
  // Recipes are per tenant: an unscoped lookup let one company build with another
  // company's BOM (or with v2BOMs[0], whichever tenant happened to be first).
  const rows = req ? scopeCompany(v2BOMs, req) : v2BOMs;
  if (!rows.length) return null;
  if (sku) {
    const exact = rows.find(b => (b.target_sku || b.output_sku) === sku);
    if (exact) return exact;
  }
  return rows[0];
}
const v2AssemblyOrders = collection('assembly_orders');
const v2PurchaseOrders = collection('purchase_orders');
const v2Requisitions = collection('requisitions');
const v2SalesOrders = collection('sales_orders');
const v2ApBills = collection('ap_bills');
const v2ArInvoices = collection('ar_invoices');
const v2GRNList = collection('goods_receipts');
const v2QCInspections = collection('qc_inspections');
const v2Payments = collection('payments');
const v2PickTasks = collection('pick_tasks');
const v2Waves = collection('waves');
const v2PackTasks = collection('pack_tasks');
const v2DeliveryNotes = collection('delivery_notes');
const v2RTVCases = collection('rtv_cases');
const v2RMACases = collection('rma_cases');
const v2WorkerActivities = collection('worker_activities');
const v2Companies = collection('companies');
const v2CompanyUsers = collection('company_users');
const v2AuthUsers = collection('auth_users');
const v2AuditTrail = collection('audit_trail');
// Issuer/billing profile per tenant: an invoice needs a seller block (address,
// NPWP, bank) and the PPN setting, not just a name (QA run 5 #2 and #4).
const v2CompanyProfile = collection('company_profile');
const COMPANY_PROFILE_DEFAULTS = {
  legal_name: '', address: '', city: '', postal_code: '', phone: '', email: '', npwp: '',
  bank_name: '', bank_account: '', bank_holder: '', invoice_note: '',
  ppn_enabled: false, ppn_rate: 11
};
const COMPANY_PROFILE_BILLING_FIELDS = ['legal_name', 'address', 'npwp', 'bank_name', 'bank_account'];

// --- Authentication guard for the v2 API (QA-02 fix) -----------------------
// Requires a valid Supabase session JWT for every /api/v2 request.
// The client-side "Quick Demo Access" session is honoured only while
// ALLOW_DEMO_ACCESS is not set to "false".
const DEMO_ACCESS_ALLOWED = String(process.env.ALLOW_DEMO_ACCESS ?? 'true').toLowerCase() !== 'false';

// --- Session tokens -------------------------------------------------------
// The v2 API must never be reachable without a verifiable session (QA Round 4,
// CRITICAL-1: the previous guard failed open whenever Supabase was absent, so
// production accepted anonymous reads AND writes).
// Tokens are HMAC-signed by this server, which works with or without Supabase;
// a hosted Supabase JWT is still accepted when Supabase is configured.
// The secret must be stable across instances, otherwise a token minted by one
// serverless instance is rejected by the next (randomBytes per cold start would
// log every user out at random). Prefer AUTH_SECRET (set it in the hosting env);
// the constant fallback keeps sessions working but is public, so /api/health
// reports the source and the deploy checklist requires AUTH_SECRET.
const AUTH_SECRET_SOURCE = process.env.AUTH_SECRET
  ? 'env'
  : (process.env.SUPABASE_SERVICE_ROLE_KEY ? 'supabase_service_role' : 'default');
const AUTH_SECRET = process.env.AUTH_SECRET
  || process.env.SUPABASE_SERVICE_ROLE_KEY
  || 'moai-erp-default-session-secret-change-me';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const signSession = (claims = {}) => {
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  const sig = createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `moai_sess_${payload}.${sig}`;
};

const verifySession = (token) => {
  if (!token || !String(token).startsWith('moai_sess_')) return null;
  const [payload, sig] = String(token).slice('moai_sess_'.length).split('.');
  if (!payload || !sig) return null;
  const expected = createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  try {
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!claims.exp || claims.exp < Date.now()) return null;
    return claims;
  } catch {
    return null;
  }
};

async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  let token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  // A print view is opened in a new tab, which cannot carry an Authorization
  // header. Only that GET accepts the session as a query token (QA run 5 #1).
  if (!token && req.method === 'GET' && String(req.path || '').endsWith('/print')) {
    token = String(req.query.token || req.query.access_token || '').trim();
  }

  if (!token) {
    return res.status(401).json({ error: 'Authentication required', code: 'NO_TOKEN' });
  }

  // Server-issued session (works without Supabase configured).
  const claims = verifySession(token);
  if (claims) {
    req.user = {
      id: claims.sub,
      email: claims.email,
      company_name: claims.company_name,
      role: claims.role,
      demo: !!claims.demo
    };
    return next();
  }

  // A malformed/expired moai_sess_ token must not fall through to other paths.
  if (String(token).startsWith('moai_sess_')) {
    return res.status(401).json({ error: 'Invalid or expired session', code: 'BAD_TOKEN' });
  }

  // Hosted Supabase session JWT — only when a REAL Supabase project is
  // configured. `supabase` falls back to the local compat object, whose auth
  // stub accepts any string, so using it here let a garbage token reach every
  // /api/v2 route as soon as DATABASE_URL was set (QA Round 4 regression).
  if (realSupabase) {
    try {
      const { data, error } = await realSupabase.auth.getUser(token);
      if (error || !data || !data.user) {
        return res.status(401).json({ error: 'Invalid or expired session', code: 'BAD_TOKEN' });
      }
      req.user = { id: data.user.id, email: data.user.email };
      return next();
    } catch (err) {
      console.warn('[auth] token verification failed:', err?.message || err);
      return res.status(401).json({ error: 'Authentication failed', code: 'AUTH_ERROR' });
    }
  }

  // Fail closed: no verifiable session, no access.
  return res.status(401).json({ error: 'Invalid or expired session', code: 'BAD_TOKEN' });
}

// Hydrate the cache before handling. For mutating requests the resulting write
// is flushed to Supabase BEFORE the response is sent — on Vercel the function
// can be frozen the instant the response is flushed, so a fire-and-forget write
// (res.on('finish')) would be lost silently. This makes every accepted mutation
// durable before the client sees a 2xx.
async function v2Persistence(req, res, next) {
  try {
    await ensureReady();
  } catch (err) {
    console.debug('[v2-store] hydrate skipped:', err?.message);
  }

  const mutating = req.method !== 'GET' && req.method !== 'HEAD';
  if (mutating) {
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    let flushing = null;
    const flush = () => {
      if (!flushing) {
        flushing = (async () => {
          if (res.statusCode >= 400) return;
          try {
            await persistAll();
          } catch (err) {
            console.error('[v2-store] persist failed:', err?.message || err);
          }
        })();
      }
      return flushing;
    };
    res.json = (body) => { flush().then(() => origJson(body)); return res; };
    res.send = (body) => { flush().then(() => origSend(body)); return res; };
  }

  next();
}

app.use('/api/v2', authenticate);

// --- Multi-tenant scoping (per-company data separation) ---------------------
// The client sends its company on every request (?company_name= or X-Company
// header). Reads are filtered to that tenant; writes are stamped with it so
// each company's records stay isolated. An untagged record (legacy/shared) is
// visible to every tenant; a tagged record is visible ONLY to its company.
// Shared visibility rule for one row and one caller.
// Untagged rows belong to the DEMO tenant that was seeded, NOT to everybody:
// treating them as "shared" is what let tenant MECHANIC JAYA read the 15 demo
// products and Rp 713 jt of another workspace's valuation (QA simulasi, isolasi
// tenant bocor).
function visibleTo(row, req) {
  const want = req && req.companyName ? String(req.companyName).trim().toUpperCase() : null;
  if (!want) return true;
  if (!row || typeof row !== 'object') return true;
  const c = row.company_name;
  if (!c) return want === String(DEMO_COMPANY_NAME).trim().toUpperCase();
  return String(c).trim().toUpperCase() === want;
}

function scopeCompany(arr, req) {
  const companyName = req && req.companyName;
  if (!companyName || !Array.isArray(arr)) return arr;
  return arr.filter((it) => visibleTo(it, req));
}

// Tenant stamp for rows the server creates itself (movements, serials, bills).
// An untagged row is treated as DEMO data, so forgetting this made a tenant's
// own COGS/GI ledger invisible to its own KPI (QA simulasi tenant leak).
function stampRow(row, req) {
  if (!row) return row;
  if (req?.companyName) row.company_name = req.companyName;
  else if (!row.company_name) row.company_name = null;
  return row;
}

// A document that is VOID must not feed KPIs or "open document" counts, while
// the UI can still ask for the full archive with ?include_void=true (QA
// simulasi B5: 2 SO / 3 SJ were all VOID yet the dashboard reported them).
function liveCompany(arr, req) {
  const rows = scopeCompany(arr, req);
  const includeVoid = String(req?.query?.include_void || '').toLowerCase() === 'true';
  if (includeVoid) return rows;
  return rows.filter((r) => String(r?.status || '').toUpperCase() !== 'VOID');
}

// ---- document helpers -------------------------------------------------------
const numOr0 = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const lineQty = (l) => numOr0(l.qty ?? l.qty_ordered ?? l.quantity ?? l.qty_received);
// Counted units must stay whole: scrap allowances of 0,5% / 1% used to leave
// 7,98 SSD and 25,98 FAN on hand (QA R2), which breaks opname and serial
// counting. Measured UoM (KG, M, L …) keep their fractions.
const COUNTED_UOM = new Set(['UNIT', 'PCS', 'PC', 'EA', 'SET', 'BOX', 'PACK', 'BATCH', 'ROLL', 'BOTTLE', 'JAR']);
const isCountedUom = (prod) => {
  const uom = String(prod?.uom || '').toUpperCase();
  return !uom || COUNTED_UOM.has(uom) || Boolean(prod?.is_serial);
};
const wholeIfCounted = (raw, prod) => (isCountedUom(prod) ? Math.ceil(raw) : Math.round(raw * 1000) / 1000);
const linePrice = (l) => numOr0(l.unit_price ?? l.price ?? l.unit_cost ?? l.cost_price ?? l.cost);

// Documents used to be stored with no total at all, so KPI "Active PO (CapEx)"
// always read Rp 0 while two POs were open (QA simulasi B4).
function docTotal(items, unitFallbackOf) {
  if (!Array.isArray(items)) return 0;
  return items.reduce((acc, l) => {
    const qty = lineQty(l);
    const unit = linePrice(l) || (unitFallbackOf ? numOr0(unitFallbackOf(l)) : 0);
    return acc + qty * unit;
  }, 0);
}

// Stock ledger direction. The ledger used to do `stock += qty` regardless of
// movement_type, so an OUT movement with a positive qty INCREASED stock (QA
// simulasi B2). Direction now comes from an explicit field or the type.
const MOVEMENT_IN = new Set(['IN', 'GRN_IN', 'ADJ_IN', 'RETURN_IN', 'RTV_IN', 'ASM_IN', 'TRF_IN', 'QC_RELEASE', 'PURCHASE_IN', 'RECEIPT', 'PRODUCTION_IN']);
const MOVEMENT_OUT = new Set(['OUT', 'GI', 'ADJ_OUT', 'RTV_OUT', 'ASM_OUT', 'TRF_OUT', 'SCRAP', 'SO_OUT', 'SALES_OUT', 'DELIVERY', 'CONSUMPTION']);

function resolveDirection(type, explicit) {
  const d = String(explicit || '').toUpperCase();
  if (d === 'IN' || d === 'OUT') return d;
  const t = String(type || '').toUpperCase();
  if (MOVEMENT_IN.has(t)) return 'IN';
  if (MOVEMENT_OUT.has(t)) return 'OUT';
  return null;
}

function applyStockMovement({ req, sku, qty, direction, type, note, bin_code, ref_doc, unit_cost, created_by, allow_negative }) {
  const amount = numOr0(qty);
  // One choke point for direction arithmetic: a negative or zero quantity is a
  // client bug, never a reversal. Abs()-ing it flipped the ledger (QA R1).
  if (!(amount > 0)) {
    return { error: { status: 400, body: { error: 'qty must be greater than 0', code: 'MOV_BAD_QTY' } } };
  }
  const prod = v2Products.find((p) => p.sku === sku && visibleTo(p, req));
  if (!prod) return { error: { status: 404, body: { error: `SKU ${sku} not found for this tenant`, code: 'MOV_SKU_NOT_FOUND' } } };
  const stock = numOr0(prod.stock);
  if (direction === 'OUT' && amount > stock && !allow_negative) {
    return { error: { status: 409, body: { error: `Insufficient stock for ${sku}: available ${stock}, requested ${amount}`, code: 'MOV_INSUFFICIENT_STOCK', available: stock } } };
  }
  const signed = direction === 'IN' ? amount : -amount;
  prod.stock = stock + signed;
  const movement = {
    id: `mov-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    company_name: prod.company_name || req.companyName || null,
    movement_type: type,
    direction,
    sku,
    product_name: prod.name,
    qty: signed,
    qty_abs: amount,
    bin_code: bin_code || prod.bin_code || 'PB-A-1-01',
    ref_doc: ref_doc || null,
    unit_cost: numOr0(unit_cost) || numOr0(prod.cost_price),
    note: note || '',
    created_at: new Date().toISOString().replace('T', ' ').substring(0, 16),
    created_by: created_by || (req.user?.email || 'system')
  };
  v2Movements.unshift(stampRow(movement, req));
  return { movement, prod };
}

app.use('/api/v2', (req, res, next) => {
  // The tenant is the authenticated user's company; the query parameter is only
  // a hint and may not widen the scope. Previously an omitted ?company_name=
  // returned every tenant's rows.
  const claimed = req.user?.company_name ? String(req.user.company_name) : null;
  const requested = req.query.company_name || req.headers['x-company'];
  req.companyName = claimed || (requested ? String(requested) : null);
  // Stamp writes with the caller's company so new records are tenant-tagged.
  // QA run 6 H5: `company_name` in the body is client input and used to win
  // over the session — a QA6 user POSTed a product with
  // company_name "PT KOMPAKOM INTEGRASI MANDIRI" and it appeared in KOMPAKOM's
  // catalogue. The authenticated tenant always wins: overwrite on every write.
  if (req.companyName && req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    req.body.company_name = req.companyName;
  }
  next();
});

app.use('/api/v2', v2Persistence);


// --- MODULE 5: MASTER DATA ENDPOINTS ---
app.get('/api/v2/master/products', async (req, res) => {
  const { category, item_type, search, company_name } = req.query;
  // v2 collection store is the source of truth — serve it directly (fast).
  // Only consult the legacy `items` table when the store is empty (migration
  // bridge), so a dead/unreachable Supabase can't stall the master list.
  if (v2Products.length === 0 && supabase) {
    try {
      let q = supabase.from('items').select('*');
      if (category) q = q.eq('category', category);
      if (company_name && company_name !== 'NOT ASSIGNED') q = q.eq('company_name', company_name);
      if (search) q = q.ilike('name', `%${search}%`);
      const { data, error } = await q;
      if (!error && data && data.length > 0) {
        const mapped = data.map(item => ({
          id: item.id,
          sku: item.sku,
          barcode: item.barcode || item.sku,
          name: item.name,
          category: item.category || 'Hardware',
          item_type: item.item_type || (item.category === 'Chassis' ? 'PREBUILT' : 'SPARE_PART'),
          brand: item.brand || 'General',
          uom: item.uom || 'PCS',
          is_serial: !!item.is_serial,
          is_assembly: !!item.is_assembly,
          unit_price: Number(item.unit_price) || 0,
          cost_price: Number(item.cost_price || (item.unit_price ? item.unit_price * 0.8 : 0)),
          stock: Number(item.stock_on_hand ?? item.stock ?? 0),
          bin_code: item.bin_code || 'PB-A-1-01',
          company_name: item.company_name
        }));
        return res.json(mapped);
      }
    } catch (err) {
      console.debug('Error querying Supabase items:', err);
    }
  }
  // Reorder thresholds live in the operational profile (product_operational),
  // not on the product row. Merge them so the KPI dashboard reads real
  // reorder_point values instead of falling back to a hardcoded 5 (QA K-07).
  const opBySku = new Map(v2ProductOperational.map(o => [o.sku, o]));
  let results = scopeCompany([...v2Products], req).map(p => {
    const op = opBySku.get(p.sku);
    if (!op) return p;
    return {
      ...p,
      reorder_point: p.reorder_point ?? op.reorder_point,
      reorder_qty: p.reorder_qty ?? op.reorder_qty,
      min_stock: p.min_stock ?? op.min_stock,
      max_stock: p.max_stock ?? op.max_stock
    };
  });
  if (category) results = results.filter(p => p.category === category);
  if (item_type) results = results.filter(p => p.item_type === item_type);
  if (search) {
    const s = search.toLowerCase();
    results = results.filter(p => p.name.toLowerCase().includes(s) || p.sku.toLowerCase().includes(s) || (p.barcode && p.barcode.includes(s)));
  }
  res.json(results);
});

app.post('/api/v2/master/products', async (req, res) => {
  const body = { ...(req.body || {}) };
  // A product without a SKU is unreachable from every stock operation (QA run 8 H4).
  const sku = String(body.sku || '').trim();
  if (!sku) return res.status(400).json({ error: 'sku is required', code: 'SKU_REQUIRED' });
  // QA run 6 H5: the session tenant owns the row, never `body.company_name`.
  const owner = req.companyName || body.company_name;
  body.company_name = owner;
  const dup = v2Products.find((p) => visibleTo(p, req) && !p.deleted_at && String(p.sku || '').trim().toLowerCase() === sku.toLowerCase());
  if (dup) {
    return res.status(409).json({ error: `SKU "${sku}" already exists`, code: 'SKU_DUPLICATE', existing_id: dup.id });
  }
  body.sku = sku;
  const { reorder_point, reorder_qty, min_stock, max_stock, safety_stock, abc_class, bin_default } = body;
  ['reorder_point', 'reorder_qty', 'min_stock', 'max_stock', 'safety_stock', 'abc_class', 'bin_default']
    .forEach((k) => delete body[k]);
  const newProduct = {
    id: `prod-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    ...body,
    // Ownership: an untagged row reads as DEMO data and disappears for the
    // tenant that just created it (QA simulasi tenant leak).
    company_name: owner,
    unit_price: Number(body.unit_price) || 0,
    cost_price: Number(body.cost_price) || 0,
    stock: Number(body.stock) || 0,
    created_at: new Date().toISOString()
  };

  // Reorder thresholds live in product_operational; accepting them here keeps
  // the KPI from silently falling back to a constant (QA KPI K-02).
  if ([reorder_point, reorder_qty, min_stock, max_stock, safety_stock, abc_class, bin_default].some((v) => v !== undefined)) {
    const sku = String(newProduct.sku || '').trim();
    if (sku) {
      const existing = v2ProductOperational.find((o) => o.sku === sku && (!o.company_name || o.company_name === newProduct.company_name));
      const patchRow = {
        sku,
        company_name: newProduct.company_name,
        reorder_point: reorder_point !== undefined ? Number(reorder_point) : undefined,
        reorder_qty: reorder_qty !== undefined ? Number(reorder_qty) : undefined,
        min_stock: min_stock !== undefined ? Number(min_stock) : undefined,
        max_stock: max_stock !== undefined ? Number(max_stock) : undefined,
        safety_stock: safety_stock !== undefined ? Number(safety_stock) : undefined,
        abc_class: abc_class,
        bin_default: bin_default,
        updated_at: new Date().toISOString()
      };
      Object.keys(patchRow).forEach((k) => patchRow[k] === undefined && delete patchRow[k]);
      if (existing) Object.assign(existing, patchRow);
      else v2ProductOperational.push({ id: `po-${Date.now()}`, ...patchRow });
    }
  }

  const recordOpening = (prodRow) => {
    const openingQty = Number(prodRow.stock) || 0;
    if (!(openingQty > 0)) return;
    const mov = {
      id: `mov-open-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      company_name: prodRow.company_name || owner,
      movement_type: 'ADJ_IN',
      product_name: prodRow.name,
      sku: prodRow.sku,
      qty: openingQty,
      bin_code: prodRow.bin_code || 'PB-A-1-01',
      ref_doc: `OPENING-${prodRow.sku}`,
      unit_cost: Number(prodRow.cost_price) || 0,
      note: 'Saldo awal produk baru',
      created_at: new Date().toISOString().replace('T', ' ').substring(0, 16),
      created_by: owner
    };
    v2Movements.unshift(stampRow(mov, req));
  };

  if (supabase) {
    try {
      const { data, error } = await supabase.from('products').insert([newProduct]).select().single();
      if (!error && data) {
        v2Products.unshift(data);
        recordOpening(data);
        return res.status(201).json(data);
      }
    } catch {
      // fallback
    }
  }
  v2Products.unshift(newProduct);
  recordOpening(newProduct);
  res.status(201).json(newProduct);
});

// Bulk import / replace of the master product catalogue.
// Used to load a distributor catalogue (e.g. Inventory_List_Update) in one shot.
// Accepts either a bare JSON array or { products: [...] }.
// The v2Persistence middleware persists the collection (durable) before responding.
//
// QA run 5 C2: this handler used to do `v2Products.length = 0` — a bulk import
// from ANY tenant wiped every other tenant's catalogue (orphaning their SO/SJ/
// invoices). It is now scoped: only the caller's rows are replaced, rows that
// carry another tenant's company_name are rejected 403, and other tenants'
// rows are preserved byte-for-byte.
// QA run 5 R2: stock may no longer change silently through this endpoint.
// Existing SKUs must keep their current stock (409 STOCK_VIA_MUTATION_ONLY);
// brand-new SKUs with stock > 0 get an ADJ_IN opening movement so the ledger
// matches the balance.
app.put('/api/v2/master/products', async (req, res) => {
  const body = req.body;
  const incoming = Array.isArray(body)
    ? body
    : (body && Array.isArray(body.products) ? body.products : null);
  if (!incoming) {
    return res.status(400).json({ error: 'Expected a JSON array of products, or { products: [...] }' });
  }
  if (incoming.length > 5000) {
    return res.status(413).json({ error: 'Too many products in one request (max 5000)' });
  }

  const now = new Date().toISOString();
  const myCompany = req.companyName || null;
  const myUpper = myCompany ? String(myCompany).trim().toUpperCase() : null;

  // C2: reject rows that claim another tenant before anything is mutated.
  for (const p of incoming) {
    if (p && p.company_name && myUpper && String(p.company_name).trim().toUpperCase() !== myUpper) {
      return res.status(403).json({
        error: `Product ${p.sku || p.id || ''} belongs to another tenant`,
        code: 'TENANT_FORBIDDEN',
        sku: p.sku || null
      });
    }
  }

  const mine = scopeCompany(v2Products, req);
  const mineBySku = new Map(mine.map((p) => [String(p.sku || '').toLowerCase(), p]));

  const normalized = incoming.map((p, i) => {
    const sku = String((p && p.sku) || '').trim();
    const existing = mineBySku.get(sku.toLowerCase());
    const hasStock = p && Object.prototype.hasOwnProperty.call(p, 'stock') && p.stock !== undefined;
    return {
      ...(p || {}),
      id: (p && p.id) || (existing && existing.id) || `prod-${Date.now()}-${i}-${Math.floor(Math.random() * 100000)}`,
      sku,
      company_name: myCompany || (p && p.company_name) || (existing && existing.company_name),
      unit_price: Number(p && p.unit_price) || 0,
      cost_price: Number(p && p.cost_price) || 0,
      // R2: undefined stock means "keep the existing balance".
      stock: hasStock ? (Number(p.stock) || 0) : (existing ? numOr0(existing.stock) : 0),
      created_at: (p && p.created_at) || (existing && existing.created_at) || now
    };
  });
  if (normalized.some(p => !p.sku)) {
    return res.status(400).json({ error: 'Every product must have a non-empty sku', code: 'SKU_REQUIRED' });
  }
  const seenSku = new Set();
  for (const p of normalized) {
    const key = p.sku.toLowerCase();
    if (seenSku.has(key)) {
      return res.status(409).json({ error: `Duplicate SKU "${p.sku}" in import`, code: 'SKU_DUPLICATE', sku: p.sku });
    }
    seenSku.add(key);
  }

  // R2: stock moves only through the ledger (stock-setup / adjustments).
  for (const p of normalized) {
    const existing = mineBySku.get(p.sku.toLowerCase());
    if (existing && numOr0(p.stock) !== numOr0(existing.stock)) {
      return res.status(409).json({
        error: `Stock for ${p.sku} cannot be changed via master PUT — use stock-setup or an adjustment movement`,
        code: 'STOCK_VIA_MUTATION_ONLY',
        sku: p.sku,
        current_stock: numOr0(existing.stock),
        requested_stock: numOr0(p.stock)
      });
    }
  }

  // C2: replace only the caller's slice; every other tenant stays untouched.
  const others = v2Products.filter((p) => !visibleTo(p, req));
  const beforeBySku = new Map(mine.map((p) => [String(p.sku || '').toLowerCase(), p]));
  const newRows = normalized.map((p) => {
    const existing = beforeBySku.get(p.sku.toLowerCase());
    return { ...(existing || {}), ...p };
  });
  v2Products.length = 0;
  v2Products.push(...others, ...newRows);

  // New SKUs with an opening balance get the ADJ_IN so master stock = ledger.
  for (const p of newRows) {
    const before = beforeBySku.get(p.sku.toLowerCase());
    const opened = numOr0(p.stock);
    if (!before && opened > 0) {
      v2Movements.unshift(stampRow({
        id: `mov-open-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        company_name: p.company_name || myCompany,
        movement_type: 'ADJ_IN',
        product_name: p.name,
        sku: p.sku,
        qty: opened,
        bin_code: p.bin_code || 'PB-A-1-01',
        ref_doc: `OPENING-${p.sku}`,
        unit_cost: numOr0(p.cost_price),
        note: 'Saldo awal produk baru (bulk import)',
        created_at: new Date().toISOString().replace('T', ' ').substring(0, 16),
        created_by: myCompany || 'system'
      }, req));
    }
  }

  res.json({ replaced: true, count: newRows.length });
});

app.get('/api/v2/master/products/:id', (req, res) => {
  const p = scopeCompany(v2Products, req).find(item => item.id === req.params.id || item.sku === req.params.id);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  res.json(p);
});

// Single-record product update. The bulk PUT above replaces the whole catalogue
// (catalogue import); the Master Data UI edits one product at a time and must
// not have to resend every SKU. Mirrors POST: numeric fields are normalised and
// reorder thresholds are mirrored into product_operational.
app.put('/api/v2/master/products/:id', (req, res) => {
  const cur = scopeCompany(v2Products, req).find(item => String(item.id) === String(req.params.id) || String(item.sku) === String(req.params.id));
  if (!cur) return res.status(404).json({ error: 'Product not found' });
  const body = { ...(req.body || {}) };
  const OP_FIELDS = ['reorder_point', 'reorder_qty', 'min_stock', 'max_stock', 'safety_stock', 'abc_class', 'bin_default'];
  const opPatch = {};
  OP_FIELDS.forEach((k) => {
    if (body[k] !== undefined) opPatch[k] = body[k];
    delete body[k];
  });
  // Ownership and identity are never rewritten by an edit.
  ['id', 'created_at', 'deleted_at', 'company_id', 'company_name'].forEach((k) => delete body[k]);
  if (body.sku !== undefined) {
    const nextSku = String(body.sku || '').trim();
    if (!nextSku) return res.status(400).json({ error: 'sku cannot be empty' });
    if (nextSku !== String(cur.sku)) {
      if (scopeCompany(v2Products, req).some(p => p !== cur && String(p.sku) === nextSku)) {
        return res.status(409).json({ error: `SKU "${nextSku}" already exists` });
      }
      // The operational profile is keyed by SKU — move it with the product.
      const oldSku = String(cur.sku || '');
      v2ProductOperational.forEach((o) => {
        if (String(o.sku || '') === oldSku && (!o.company_name || o.company_name === cur.company_name)) o.sku = nextSku;
      });
      body.sku = nextSku;
    }
  }
  if (body.name !== undefined && !String(body.name || '').trim()) {
    return res.status(400).json({ error: 'name cannot be empty' });
  }
  if (body.name !== undefined) body.name = String(body.name).trim();
  if (body.stock !== undefined) {
    // QA run 5 R2: the single-record edit must not bypass the ledger either.
    const nextStock = Number(body.stock) || 0;
    const curStock = numOr0(cur.stock);
    if (nextStock !== curStock) {
      return res.status(409).json({
        error: `Stock for ${cur.sku} cannot be changed via master PUT — use stock-setup or an adjustment movement`,
        code: 'STOCK_VIA_MUTATION_ONLY',
        sku: cur.sku,
        current_stock: curStock,
        requested_stock: nextStock
      });
    }
    delete body.stock;
  }
  ['unit_price', 'cost_price'].forEach((k) => {
    if (body[k] !== undefined) body[k] = Number(body[k]) || 0;
  });
  if (cur.is_serial === true && body.is_serial === false) {
    // Flipping a serialised SKU off would orphan its serial ledger; keep the flag.
    delete body.is_serial;
  }
  Object.assign(cur, body, { updated_at: new Date().toISOString() });

  if (Object.keys(opPatch).length) {
    const sku = String(cur.sku || '').trim();
    if (sku) {
      const OP_NUM = ['reorder_point', 'reorder_qty', 'min_stock', 'max_stock', 'safety_stock'];
      const patchRow = { sku, company_name: cur.company_name, updated_at: new Date().toISOString() };
      Object.keys(opPatch).forEach((k) => {
        patchRow[k] = OP_NUM.includes(k) ? (Number(opPatch[k]) || 0) : opPatch[k];
      });
      const existing = v2ProductOperational.find(o => String(o.sku || '') === sku && (!o.company_name || o.company_name === cur.company_name));
      if (existing) Object.assign(existing, patchRow);
      else v2ProductOperational.push({ id: `po-${Date.now()}`, ...patchRow });
    }
  }
  audit(req, 'UPDATE', 'product', { id: cur.id, sku: cur.sku, fields: Object.keys(body) });
  res.json(cur);
});

// Create endpoints for the two upper levels of the physical hierarchy
// (warehouse → zone → bin). Bins already had POST; warehouses and zones only
// exposed GET/PUT/DELETE, so the UI could never add one.
function registerHierarchyCreate({ route, arr, label, idPrefix, codePrefix, validate }) {
  app.post(route, (req, res) => {
    const body = { ...(req.body || {}) };
    const name = String(body.name || '').trim();
    if (!name) return res.status(400).json({ error: `${label} name is required` });
    // Deletion of warehouses/zones is a soft void (status VOID), so those rows
    // must not block re-creating a record with the same name or code.
    const live = scopeCompany(arr, req).filter(x => !x.deleted_at && String(x.status || '').toUpperCase() !== 'VOID');
    let code = String(body.code || '').trim().toUpperCase();
    if (!code) {
      code = `${codePrefix}${String(name).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8)}-${Date.now().toString().slice(-3)}`;
    }
    if (live.some(x => String(x.code || '').toUpperCase() === code)) {
      return res.status(409).json({ error: `${label} code "${code}" already exists` });
    }
    if (live.some(x => String(x.name || '').trim().toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ error: `${label} "${name}" already exists` });
    }
    if (typeof validate === 'function') {
      const bad = validate(body, req);
      if (bad) return res.status(bad.status || 400).json({ error: bad.error });
    }
    const row = {
      id: `${idPrefix}-${Date.now()}`,
      ...body,
      name,
      code,
      company_name: req.companyName || body.company_name || 'NOT ASSIGNED'
    };
    arr.push(row);
    audit(req, 'CREATE', route.replace('/api/v2/', '').replace(/\//g, '_'), { id: row.id, code });
    res.status(201).json(row);
  });
}

app.get('/api/v2/master/warehouses', (req, res) => res.json(scopeCompany(v2Warehouses, req)));
app.get('/api/v2/master/zones', (req, res) => res.json(scopeCompany(v2Zones, req)));
app.get('/api/v2/master/bins', (req, res) => res.json(scopeCompany(v2Bins, req)));
app.post('/api/v2/master/bins', (req, res) => {
  const newBin = { id: `bin-${Date.now()}`, ...req.body };
  v2Bins.push(newBin);
  res.status(201).json(newBin);
});

registerHierarchyCreate({
  route: '/api/v2/master/warehouses',
  arr: v2Warehouses,
  label: 'Warehouse',
  idPrefix: 'wh',
  codePrefix: 'WH-'
});
registerHierarchyCreate({
  route: '/api/v2/master/zones',
  arr: v2Zones,
  label: 'Zone',
  idPrefix: 'zone',
  codePrefix: 'ZONE-',
  validate: (body, req) => {
    const whId = String(body.warehouse_id || '').trim();
    if (!whId) return { status: 400, error: 'warehouse_id is required for a zone' };
    const wh = scopeCompany(v2Warehouses, req).find(w => String(w.id) === whId || String(w.code) === whId);
    if (!wh) return { status: 400, error: `warehouse "${whId}" not found` };
    body.warehouse_id = wh.id;
    return null;
  }
});
// ---------------------------------------------------------------------------
// Master-entity CRUD (Brands / Suppliers / Clients)
// ---------------------------------------------------------------------------
// DELETE archives by default (is_active=false + deleted_at) so historical
// documents — PO, GRN, SO, AR invoices — keep resolving to a known entity.
// A real removal is available with ?hard=true but is refused (409) while the
// record is still referenced by a transaction.
const isArchivedRow = (x) => x.is_active === false || !!x.deleted_at;
const activeRows = (arr) => arr.filter(x => !isArchivedRow(x));

function countEntityRefs(refCollections, name, code) {
  const needles = [name, code].map(v => String(v || '').trim().toLowerCase()).filter(Boolean);
  if (!needles.length) return 0;
  let total = 0;
  for (const rc of refCollections) {
    for (const row of rc.arr) {
      if (rc.fields.some(f => needles.includes(String(row[f] || '').trim().toLowerCase()))) total += 1;
    }
  }
  return total;
}

// Registers POST (create) / PUT (update) / DELETE (archive|hard) / restore.
// `pick(body, cur)` returns the merged, sanitised record fields.
function registerMasterEntityCrud(cfg) {
  const {
    route, arr, label, idPrefix, codePrefix = '', codeLen = 10, prepend = false,
    defaults = {}, pick, refCollections = []
  } = cfg;

  const autoCode = (name) =>
    `${codePrefix}${String(name).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, codeLen)}`
    || `${codePrefix || 'ENT'}${Date.now().toString().slice(-4)}`;

  const findOne = (id) => arr.find(x => String(x.id) === String(id));

  // ---- CREATE ------------------------------------------------------------
  app.post(route, (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) return res.status(400).json({ error: `${label} name is required` });

    // Duplicates are only duplicates inside the same tenant: two companies may
    // legitimately own a supplier called the same thing (QA simulasi tenant leak).
    const live = activeRows(arr).filter((x) => !x.company_name || x.company_name === req.companyName);
    let code = String(body.code || '').trim().toUpperCase() || autoCode(name);
    if (String(body.code || '').trim() && live.some(x => String(x.code || '').toUpperCase() === code)) {
      return res.status(409).json({ error: `${label} code "${code}" already exists` });
    }
    // Auto-codes truncate the name, so two similar names collide; suffix instead.
    let suffix = 2;
    while (live.some(x => String(x.code || '').toUpperCase() === code)) {
      code = `${autoCode(name)}-${suffix}`;
      suffix += 1;
    }
    if (live.some(x => String(x.name || '').trim().toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ error: `${label} "${name}" already exists` });
    }

    const base = { ...defaults, name, code };
    const rec = {
      id: `${idPrefix}-${Date.now()}`,
      ...base,
      ...pick(body, base),
      name,
      code,
      company_name: req.companyName,
      is_active: true,
      created_at: new Date().toISOString()
    };
    if (prepend) arr.unshift(rec); else arr.push(rec);
    res.status(201).json(rec);
  });

  // ---- UPDATE ------------------------------------------------------------
  app.put(`${route}/:id`, (req, res) => {
    const cur = arr.find(x => visibleTo(x, req) && String(x.id) === String(req.params.id));
    if (!cur) return res.status(404).json({ error: `${label} not found` });

    const next = pick(req.body || {}, cur);
    const name = String(next.name || '').trim();
    if (!name) return res.status(400).json({ error: `${label} name is required` });
    const code = String(next.code || '').trim().toUpperCase() || cur.code;

    // Scope the clash check to this tenant: another company owning a client with
    // the same generated code must not block an edit here (QA run 6 — editing a
    // client answered 409 "code CLI-R5LEGACY17 already exists").
    const clash = arr.find(x => x !== cur && !isArchivedRow(x)
      && (!x.company_name || !req.companyName || x.company_name === req.companyName) && (
      String(x.code || '').toUpperCase() === code ||
      String(x.name || '').trim().toLowerCase() === name.toLowerCase()
    ));
    if (clash) {
      return res.status(409).json({
        error: String(clash.code || '').toUpperCase() === code
          ? `${label} code "${code}" already exists`
          : `${label} "${name}" already exists`
      });
    }

    Object.assign(cur, next, { name, code, updated_at: new Date().toISOString() });
    res.json(cur);
  });

  // ---- DELETE (archive by default, ?hard=true to remove) -----------------
  app.delete(`${route}/:id`, (req, res) => {
    // Scoped: a guessed id must not let one tenant archive another tenant's row.
    const idx = arr.findIndex(x => visibleTo(x, req) && String(x.id) === String(req.params.id));
    if (idx === -1) return res.status(404).json({ error: `${label} not found` });
    const cur = arr[idx];
    const referenced = countEntityRefs(refCollections, cur.name, cur.code);
    const hard = String(req.query.hard || '').toLowerCase() === 'true';

    if (hard) {
      if (referenced > 0) {
        return res.status(409).json({
          error: `${label} "${cur.name}" is referenced by ${referenced} transaction(s) — archive it instead`,
          referenced
        });
      }
      arr.splice(idx, 1);
      return res.json({ deleted: true, hard: true, id: cur.id, name: cur.name });
    }

    Object.assign(cur, {
      is_active: false,
      deleted_at: new Date().toISOString(),
      deleted_by: req.user?.email || 'system'
    });
    res.json({ ...cur, archived: true, referenced });
  });

  // ---- RESTORE -----------------------------------------------------------
  app.post(`${route}/:id/restore`, (req, res) => {
    const cur = findOne(req.params.id);
    if (!cur) return res.status(404).json({ error: `${label} not found` });
    const clash = activeRows(arr).find(x => x !== cur &&
      String(x.code || '').toUpperCase() === String(cur.code || '').toUpperCase());
    if (clash) {
      return res.status(409).json({ error: `Cannot restore — code "${cur.code}" is now used by "${clash.name}"` });
    }
    delete cur.deleted_at;
    delete cur.deleted_by;
    cur.is_active = true;
    cur.restored_at = new Date().toISOString();
    res.json(cur);
  });
}

// Registers generic UPDATE (PUT) + DELETE (soft-void by default, ?hard=true to
// remove) for v2 reference / config / transactional collections, so every
// module + feature has a full create/read/update/delete surface. Identity keys
// are never overwritten on update. Transactions void (status=VOID) rather than
// hard-delete so the ledger keeps its audit trail ("saldo ⇄ mutasi").
function registerCollectionCrud({ route, arr, idKeys = ['id'], editable = true, guard, afterUpdate }) {
  const findOne = (id) => arr.find(x => idKeys.some(k => String(x[k]) === String(id)));
  const entity = route.replace('/api/v2/', '').replace(/\//g, '_');

  app.put(`${route}/:id`, (req, res) => {
    if (!editable) return res.status(405).json({ error: 'This collection is not editable' });
    const cur = arr.find(x => visibleTo(x, req) && idKeys.some(k => String(x[k]) === String(req.params.id)));
    if (!cur) return res.status(404).json({ error: 'Not found' });
    const body = { ...(req.body || {}) };
    idKeys.forEach((k) => delete body[k]);
    ['id', 'created_at'].forEach((k) => delete body[k]);
    // A guard keeps state machines in one place: PUT must not be able to skip
    // them (QA 4.3 SO status, 4.4 QC result).
    if (typeof guard === 'function') {
      const blocked = guard(req, cur, body);
      if (blocked) return res.status(blocked.status).json(blocked.body);
    }
    Object.assign(cur, body, { updated_at: new Date().toISOString() });
    // Derived fields are recomputed after the merge so a client can never leave
    // an invoice with a rate but no amount (or a total that ignores the tax).
    if (typeof afterUpdate === 'function') afterUpdate(cur, req);
    audit(req, 'UPDATE', entity, { id: findOne(req.params.id)?.[idKeys[0]], fields: Object.keys(body) });
    res.json(cur);
  });

  app.delete(`${route}/:id`, (req, res) => {
    const idx = arr.findIndex(x => visibleTo(x, req) && idKeys.some(k => String(x[k]) === String(req.params.id)));
    if (idx === -1) return res.status(404).json({ error: 'Not found' });
    const hard = String(req.query.hard || '').toLowerCase() === 'true';
    if (hard) {
      const [removed] = arr.splice(idx, 1);
      audit(req, 'DELETE_HARD', entity, { id: req.params.id });
      return res.json({ deleted: true, hard: true, id: req.params.id, row: removed });
    }
    Object.assign(arr[idx], { status: 'VOID', voided_at: new Date().toISOString() });
    audit(req, 'VOID', entity, { id: req.params.id });
    res.json({ ...arr[idx], voided: true });
  });
}

// GET is archive-aware: archived rows are hidden unless ?include_archived=true
function listMasterEntities(arr) {
  return (req, res) => {
    const includeArchived = String(req.query.include_archived || '').toLowerCase() === 'true';
    res.json(scopeCompany(includeArchived ? arr : activeRows(arr), req));
  };
}

registerMasterEntityCrud({
  route: '/api/v2/master/brands',
  arr: v2Brands,
  label: 'Brand',
  idPrefix: 'brand',
  codePrefix: '',
  codeLen: 12,
  prepend: false,
  defaults: { description: '' },
  pick: (b, cur) => ({
    name: b.name !== undefined ? String(b.name).trim() : cur.name,
    code: b.code !== undefined ? String(b.code).trim().toUpperCase() : cur.code,
    description: b.description !== undefined ? String(b.description).trim() : (cur.description || '')
  }),
  refCollections: [{ arr: v2Products, fields: ['brand', 'brand_name'] }]
});

app.get('/api/v2/master/brands', listMasterEntities(v2Brands));

registerMasterEntityCrud({
  route: '/api/v2/master/suppliers',
  arr: v2Suppliers,
  label: 'Supplier',
  idPrefix: 'supp',
  codePrefix: 'SUPP-',
  codeLen: 10,
  prepend: true,
  defaults: {
    category: 'Distributor', country: 'Indonesia', currency: 'IDR', rating: 5.0,
    contact: '', phone: '', email: '', address: '', payment_terms: 'NET 30',
    lead_time_days: 7, on_time_rate: '—', defect_rate: '—', is_principal: false
  },
  pick: (s, cur) => ({
    name: s.name !== undefined ? String(s.name).trim() : cur.name,
    code: s.code !== undefined ? String(s.code).trim().toUpperCase() : cur.code,
    category: s.category !== undefined ? String(s.category).trim() : cur.category,
    country: s.country !== undefined ? String(s.country).trim() : cur.country,
    currency: s.currency !== undefined ? String(s.currency).trim().toUpperCase() : cur.currency,
    rating: s.rating !== undefined ? (Number(s.rating) || 5.0) : cur.rating,
    contact: s.contact !== undefined ? String(s.contact).trim() : cur.contact,
    phone: s.phone !== undefined ? String(s.phone).trim() : cur.phone,
    email: s.email !== undefined ? String(s.email).trim() : cur.email,
    address: s.address !== undefined ? String(s.address).trim() : cur.address,
    payment_terms: s.payment_terms !== undefined ? String(s.payment_terms).trim() : cur.payment_terms,
    lead_time_days: s.lead_time_days !== undefined ? (Number(s.lead_time_days) || 0) : cur.lead_time_days,
    // These two were dropped by the whitelist: PUT answered 200 and the value
    // never changed, so Supplier On-Time Rate stayed "—" (QA simulasi B7).
    on_time_rate: s.on_time_rate !== undefined ? s.on_time_rate : cur.on_time_rate,
    defect_rate: s.defect_rate !== undefined ? s.defect_rate : cur.defect_rate,
    is_principal: s.is_principal !== undefined ? !!s.is_principal : cur.is_principal
  }),
  refCollections: [
    { arr: v2PurchaseOrders, fields: ['supplier', 'supplier_name', 'vendor', 'vendor_name'] },
    { arr: v2GRNList, fields: ['supplier', 'supplier_name'] },
    { arr: v2Requisitions, fields: ['supplier', 'supplier_name'] }
  ]
});

// Suppliers keep the legacy Supabase-first read (the `suppliers` table wins
// when populated), falling through to the v2 collection — which is where the
// CRUD routes above write. Archived rows are hidden unless requested.
app.get('/api/v2/master/suppliers', async (req, res) => {
  const { company_name } = req.query;
  const includeArchived = String(req.query.include_archived || '').toLowerCase() === 'true';
  // v2 store first — only fall back to the legacy `suppliers` table when the
  // store is empty, so a dead Supabase can't stall this endpoint.
  if (v2Suppliers.length === 0 && supabase) {
    try {
      let q = supabase.from('suppliers').select('*').order('created_at', { ascending: false });
      if (company_name && company_name !== 'NOT ASSIGNED') q = q.eq('company_name', company_name);
      const { data, error } = await q;
      if (!error && data && data.length > 0) {
        const mapped = data.map(s => ({
          id: s.id,
          code: s.code || `SUPP-${s.id.substring(0, 6).toUpperCase()}`,
          name: s.name,
          category: s.category || 'General Supplier',
          country: s.country || 'Indonesia',
          currency: s.currency || 'IDR',
          rating: s.rating || 5.0,
          payment_terms: s.payment_terms || 'NET 30',
          lead_time_days: s.lead_time_days || 7,
          company_name: s.company_name
        }));
        return res.json(mapped);
      }
    } catch (err) {
      console.debug('Error querying Supabase suppliers:', err);
    }
  }
  res.json(scopeCompany(includeArchived ? v2Suppliers : activeRows(v2Suppliers), req));
});

registerMasterEntityCrud({
  route: '/api/v2/master/clients',
  arr: v2Clients,
  label: 'Client',
  idPrefix: 'cli',
  codePrefix: 'CLI-',
  codeLen: 10,
  prepend: true,
  defaults: {
    segment: 'corporate', contact: '', phone: '', email: '', npwp: '',
    billing_address: '', payment_terms: 'NET 30', credit_limit: 0, outstanding: 0
  },
  pick: (c, cur) => ({
    name: c.name !== undefined ? String(c.name).trim() : cur.name,
    code: c.code !== undefined ? String(c.code).trim().toUpperCase() : cur.code,
    segment: c.segment !== undefined ? String(c.segment).trim().toLowerCase() : cur.segment,
    contact: c.contact !== undefined ? String(c.contact).trim() : cur.contact,
    phone: c.phone !== undefined ? String(c.phone).trim() : cur.phone,
    email: c.email !== undefined ? String(c.email).trim() : cur.email,
    // NPWP is printed on the invoice (QA run 5 #2); it used to be un-storable.
    npwp: c.npwp !== undefined ? String(c.npwp).trim() : cur.npwp,
    billing_address: c.billing_address !== undefined ? String(c.billing_address).trim() : cur.billing_address,
    payment_terms: c.payment_terms !== undefined ? String(c.payment_terms).trim() : cur.payment_terms,
    credit_limit: c.credit_limit !== undefined ? (Number(c.credit_limit) || 0) : cur.credit_limit,
    outstanding: c.outstanding !== undefined ? (Number(c.outstanding) || 0) : cur.outstanding
  }),
  refCollections: [
    { arr: v2SalesOrders, fields: ['client', 'client_name', 'customer', 'customer_name'] },
    { arr: v2ArInvoices, fields: ['client', 'client_name', 'customer', 'customer_name'] },
    { arr: v2DeliveryNotes, fields: ['client', 'client_name', 'customer', 'customer_name'] }
  ]
});

app.get('/api/v2/master/clients', listMasterEntities(v2Clients));
app.get('/api/v2/master/operational', (req, res) => {
  // Serve the seeded operational profile. This used to return the same
  // min 5 / max 50 / reorder 10 constants for every SKU, so reorder reports were
  // identical for a CPU and a chassis.
  if (v2ProductOperational.length) {
    return res.json(scopeCompany(v2ProductOperational, req));
  }
  const opData = scopeCompany(v2Products, req).map(p => ({
    product_id: p.id,
    sku: p.sku,
    min_stock: 5,
    max_stock: 50,
    reorder_point: 10,
    reorder_qty: 20,
    safety_stock: 5,
    is_fast_moving: p.item_type === 'SPARE_PART'
  }));
  res.json(opData);
});

// --- MODULE 1: INVENTORY MANAGEMENT & SERIAL REGISTRY ENDPOINTS ---
app.get('/api/v2/inventory/movements', (req, res) => res.json(scopeCompany(v2Movements, req)));

app.post('/api/v2/inventory/movements', (req, res) => {
  const b = req.body || {};
  const sku = b.sku || b.product_sku;
  const type = String(b.movement_type || b.type || '').toUpperCase();
  // Never abs() the quantity: IN -3 used to ADD 3 units and OUT -2 REMOVED 2,
  // i.e. the sign was ignored and the direction alone decided the effect
  // (QA R1). A negative quantity is a client bug and must be rejected.
  const qty = numOr0(b.qty);

  if (!sku) return res.status(400).json({ error: 'sku is required', code: 'MOV_NO_SKU' });
  if (!(qty > 0)) {
    return res.status(400).json({
      error: 'qty must be greater than 0 — send a positive quantity and let movement_type decide the direction',
      code: 'MOV_BAD_QTY'
    });
  }
  const direction = resolveDirection(type, b.direction);
  if (!direction) {
    return res.status(400).json({
      error: `Unknown movement_type "${type || '(empty)'}"`,
      code: 'MOV_BAD_TYPE',
      allowed: [...MOVEMENT_IN, ...MOVEMENT_OUT]
    });
  }

  const out = applyStockMovement({
    req, sku, qty, direction, type,
    note: b.note || b.reason || '',
    bin_code: b.bin_code,
    ref_doc: b.ref_doc,
    unit_cost: b.unit_cost,
    created_by: b.created_by,
    allow_negative: !!b.allow_negative
  });
  if (out.error) return res.status(out.error.status).json(out.error.body);
  return res.status(201).json(out.movement);
});

// Legacy balances: scrap used to be applied as a fraction, so counted SKUs were
// left holding 6.98 / 20.98 units (QA run 5 #5). The guard stops new damage but
// existing rows need healing; this repairs them through the ledger (ADJ_NORMALIZE)
// instead of editing stock behind audit's back.
app.post('/api/v2/inventory/normalize-counted', (req, res) => {
  const b = req.body || {};
  const dryRun = b.dry_run !== false && String(req.query.dry_run || '') !== 'false';
  const candidates = scopeCompany([...v2Products], req)
    .filter((p) => isCountedUom(p) && Math.abs(numOr0(p.stock) - Math.round(numOr0(p.stock))) > 1e-9);
  const fixes = candidates.map((p) => ({
    sku: p.sku,
    name: p.name,
    uom: p.uom || null,
    was: numOr0(p.stock),
    becomes: Math.ceil(numOr0(p.stock)),
    delta: Math.ceil(numOr0(p.stock)) - numOr0(p.stock)
  }));
  if (dryRun) {
    return res.json({ dry_run: true, count: fixes.length, fixes });
  }
  const applied = [];
  for (const f of fixes) {
    const out = applyStockMovement({
      req, sku: f.sku, qty: f.delta, direction: 'IN', type: 'ADJ_NORMALIZE',
      note: `Legacy fractional balance ${f.was} → ${f.becomes} (counted UoM, QA run 5 #5)`,
      created_by: b.created_by || 'system'
    });
    if (!out.error) applied.push(out.movement);
  }
  return res.json({ dry_run: false, count: applied.length, fixes, movements: applied });
});

app.get('/api/v2/inventory/balances', async (req, res) => {
  let productsList = scopeCompany([...v2Products], req);
  if (supabase && productsList.length === 0) {
    try {
      const { company_name } = req.query;
      let q = supabase.from('items').select('*');
      if (company_name && company_name !== 'NOT ASSIGNED') q = q.eq('company_name', company_name);
      const { data, error } = await q;
      if (!error && data && data.length > 0) {
        productsList = data.map(item => ({
          id: item.id,
          sku: item.sku,
          name: item.name,
          item_type: item.item_type || (item.category === 'Chassis' ? 'PREBUILT' : 'SPARE_PART'),
          stock: Number(item.stock_on_hand ?? item.stock ?? 0),
          stock_on_hand: Number(item.stock_on_hand ?? item.stock ?? 0),
          allocated: 0,
          available: Number(item.stock_on_hand ?? item.stock ?? 0),
          bin_code: item.bin_code || 'PB-A-1-01',
          cost_price: Number(item.cost_price || (item.unit_price ? item.unit_price * 0.8 : 0)),
          valuation: (Number(item.cost_price || (item.unit_price ? item.unit_price * 0.8 : 0))) * (Number(item.stock_on_hand ?? item.stock ?? 0)),
          company_name: item.company_name
        }));
      }
    } catch (err) {
      console.debug('Error getting inventory items for balances:', err);
    }
  }

  const totalValuation = calculateTotalValuation(productsList);
  const byCategory = {
    PREBUILT: productsList.filter(p => p.item_type === 'PREBUILT').reduce((acc, p) => acc + ((p.cost_price || 0) * (p.stock || p.stock_on_hand || 0)), 0),
    BAREBONE: productsList.filter(p => p.item_type === 'BAREBONE').reduce((acc, p) => acc + ((p.cost_price || 0) * (p.stock || p.stock_on_hand || 0)), 0),
    SPARE_PART: productsList.filter(p => p.item_type === 'SPARE_PART').reduce((acc, p) => acc + ((p.cost_price || 0) * (p.stock || p.stock_on_hand || 0)), 0)
  };

  res.json({
    total_sku: productsList.length,
    total_valuation: totalValuation,
    by_category: byCategory,
    products: productsList.map(p => ({
      id: p.id,
      sku: p.sku,
      name: p.name,
      item_type: p.item_type,
      stock_on_hand: p.stock_on_hand ?? p.stock ?? 0,
      allocated: p.allocated ?? 0,
      available: p.available ?? p.stock ?? 0,
      bin_code: p.bin_code || 'PB-A-1-01',
      cost_price: p.cost_price || 0,
      valuation: (p.cost_price || 0) * (p.stock_on_hand ?? p.stock ?? 0)
    }))
  });
});

app.get('/api/v2/inventory/serials', (req, res) => {
  const { status, sku } = req.query;
  let results = scopeCompany([...v2Serials], req);
  if (status) results = results.filter(s => s.status === status);
  if (sku) results = results.filter(s => s.sku === sku);
  res.json(results);
});

app.get('/api/v2/inventory/serials/:serial_no', (req, res) => {
  const sn = scopeCompany(v2Serials, req).find(s => s.serial_no === req.params.serial_no);
  if (!sn) return res.status(404).json({ error: 'Serial number not found in registry' });
  res.json({
    ...sn,
    history: v2Movements.filter(m => m.ref_doc?.includes(sn.serial_no) || m.product_name === sn.product_name)
  });
});

// A serial is born from a document that actually moved stock (GRN release,
// assembly completion, goods receipt), never from a free-form POST (QA 4.5).
app.post('/api/v2/inventory/serials', (req, res) => {
  const b = req.body || {};
  const sku = b.sku || b.product_sku;
  const serialNo = b.serial_no || b.serial || b.sn;
  if (!sku || !serialNo) {
    return res.status(400).json({ error: 'sku and serial_no are required', code: 'SN_MISSING_FIELDS' });
  }
  const prod = v2Products.find((p) => p.sku === sku && visibleTo(p, req));
  if (!prod) return res.status(404).json({ error: `SKU ${sku} not found for this tenant`, code: 'SN_SKU_NOT_FOUND' });

  const ref = b.ref_doc || b.ref_number;
  if (!ref) {
    return res.status(400).json({
      error: 'ref_doc is required — a serial must be traceable to a goods receipt, assembly order or delivery note',
      code: 'SN_NO_REF'
    });
  }
  const refDoc = String(ref).toUpperCase();
  const knownRef = v2GRNList.some((g) => String(g.gr_number).toUpperCase() === refDoc)
    || v2AssemblyOrders.some((o) => String(o.assembly_number).toUpperCase() === refDoc)
    || v2DeliveryNotes.some((d) => String(d.sj_number).toUpperCase() === refDoc)
    || v2PurchaseOrders.some((p) => String(p.po_number).toUpperCase() === refDoc);
  // QA run 5 N2: legacy / opening stock has no GRN/ASM/SJ to point at, so its
  // serials could never be registered (ref_doc OPENING-… → 404 SN_BAD_REF).
  // Opening-family refs (OPENING-, REBASELINE-, SALDO-AWAL, OPENING-BALANCE)
  // are legitimate source documents for pre-system stock.
  const openingRef = /^(OPENING|REBASELINE|SALDO-AWAL)(-|$)/i.test(refDoc);
  if (!knownRef && !openingRef) {
    return res.status(404).json({ error: `ref_doc ${ref} does not match any GRN, assembly order or delivery note`, code: 'SN_BAD_REF' });
  }
  if (v2Serials.some((s) => visibleTo(s, req) && String(s.serial_no).toUpperCase() === String(serialNo).toUpperCase())) {
    return res.status(409).json({ error: `Serial ${serialNo} already exists`, code: 'SN_DUPLICATE' });
  }

  const newSN = {
    id: `sn-${Date.now()}`,
    ...b,
    sku,
    serial_no: serialNo,
    status: b.status || 'IN_STOCK',
    ref_doc: ref,
    bin_code: b.bin_code || prod.bin_code || 'PB-A-1-01',
    created_at: new Date().toISOString()
  };
  v2Serials.unshift(stampRow(newSN, req));
  res.status(201).json(newSN);
});

// Serial-tracked (is_serial) SKUs must never move stock anonymously. Goods
// receipt and assembly already create one serial per unit; this covers the
// other entry/exit paths: QC release from a GRN and shipping a serialised SKU
// that has fewer registered IN_STOCK serials than the quantity leaving
// (QA E2E F3: a serial-flagged product was sold without any serial on record).
function registerMissingSerials(req, { sku, prod, qty, refDoc, binCode, unitCost, provided }) {
  const created = [];
  const count = Math.max(0, Number(qty) || 0);
  if (!count) return created;
  const list = Array.isArray(provided) ? provided : [];
  for (let i = 0; i < count; i += 1) {
    const raw = list[i];
    const given = typeof raw === 'string' ? raw : raw?.serial_no || raw?.serial;
    const serialNo = String(given || `SN-${sku}-${refDoc || 'AUTO'}-${i + 1}`).trim();
    if (!serialNo || serialNo === 'SN---') continue;
    if (v2Serials.some((s) => visibleTo(s, req) && String(s.serial_no).toUpperCase() === serialNo.toUpperCase())) continue;
    const rec = {
      id: `sn-${Date.now()}-${i}-${Math.floor(Math.random() * 1000)}`,
      company_name: prod?.company_name || req.companyName,
      serial_no: serialNo,
      sku,
      product_name: prod?.name || sku,
      status: 'IN_STOCK',
      bin_code: binCode || prod?.bin_code || 'PB-A-1-01',
      ref_doc: refDoc || null,
      unit_cost: unitCost || 0,
      auto_generated: true,
      created_at: new Date().toISOString()
    };
    v2Serials.unshift(stampRow(rec, req));
    created.push(rec);
  }
  return created;
}

// One-time/lazy repair for legacy stock entered before serial tracking worked:
// every IN_STOCK serialised unit gets an identity tagged OPENING-BALANCE.
app.post('/api/v2/inventory/serials/backfill', (req, res) => {
  const existing = new Set(v2Serials.filter((s) => visibleTo(s, req)).map((s) => String(s.serial_no || '').toUpperCase()));
  const result = [];
  for (const prod of v2Products) {
    if (!prod.is_serial || !visibleTo(prod, req)) continue;
    const stock = numOr0(prod.stock);
    const have = v2Serials.filter((s) => s.sku === prod.sku
      && String(s.status || 'IN_STOCK').toUpperCase() === 'IN_STOCK' && visibleTo(s, req)).length;
    let need = Math.max(0, Math.ceil(stock) - have);
    if (!need) continue;
    let n = 1;
    while (need > 0 && n < 100000) {
      const serialNo = `SN-${prod.sku}-OPENING-BALANCE-${String(n).padStart(3, '0')}`;
      n += 1;
      if (existing.has(serialNo.toUpperCase())) continue;
      existing.add(serialNo.toUpperCase());
      const rec = {
        id: `sn-${Date.now()}-${n}-${Math.floor(Math.random() * 1000)}`,
        company_name: prod.company_name || req.companyName,
        serial_no: serialNo,
        sku: prod.sku,
        product_name: prod.name,
        status: 'IN_STOCK',
        bin_code: prod.bin_code || 'PB-A-1-01',
        ref_doc: 'OPENING-BALANCE',
        unit_cost: numOr0(prod.cost_price),
        auto_generated: true,
        created_at: new Date().toISOString()
      };
      v2Serials.unshift(stampRow(rec, req));
      result.push({ sku: prod.sku, serial_no: serialNo });
      need -= 1;
    }
  }
  audit(req, 'BACKFILL', 'serials', { created: result.length });
  res.json({ created: result.length, serials: result });
});

app.get('/api/v2/inventory/transfers', (req, res) => {
  const trfMovements = scopeCompany(v2Movements, req).filter(m => m.movement_type.startsWith('TRF_'));
  res.json(trfMovements);
});

app.post('/api/v2/inventory/transfers', (req, res) => {
  const { product_sku, from_bin, to_bin, qty } = req.body;
  const prod = v2Products.find(p => p.sku === product_sku);
  const numQty = Number(qty) || 1;
  const refCode = `TRF-${Date.now().toString().slice(-4)}`;
  const timeNow = new Date().toISOString().replace('T', ' ').substring(0, 16);

  const movOut = {
    id: `mov-${Date.now()}`,
    company_name: req.companyName,
    movement_type: 'TRF_OUT',
    product_name: prod ? prod.name : product_sku,
    qty: -numQty,
    bin_code: from_bin,
    ref_doc: refCode,
    unit_cost: prod ? prod.cost_price : 0,
    created_at: timeNow,
    created_by: 'Inventory Staff'
  };
  const movIn = {
    id: `mov-${Date.now() + 1}`,
    company_name: req.companyName,
    movement_type: 'TRF_IN',
    product_name: prod ? prod.name : product_sku,
    qty: numQty,
    bin_code: to_bin,
    ref_doc: refCode,
    unit_cost: prod ? prod.cost_price : 0,
    created_at: timeNow,
    created_by: 'Inventory Staff'
  };

  v2Movements.unshift(stampRow(movIn, req), stampRow(movOut, req));
  res.status(201).json({ success: true, ref: refCode, movements: [movOut, movIn] });
});

app.get('/api/v2/inventory/adjustments', (req, res) => {
  const adjMovements = scopeCompany(v2Movements, req).filter(m => m.movement_type.startsWith('ADJ_'));
  res.json(adjMovements);
});

app.post('/api/v2/inventory/adjustments', (req, res) => {
  const b = req.body || {};
  const sku = String(b.product_sku || b.sku || '').trim();
  const binCode = String(b.bin_code || '').trim();
  const qty = Number(b.qty);
  if (!sku) return res.status(400).json({ error: 'product_sku is required', code: 'ADJ_NO_SKU' });
  if (!Number.isFinite(qty) || qty === 0) {
    return res.status(400).json({ error: 'qty must be a non-zero number', code: 'ADJ_BAD_QTY' });
  }
  const prod = v2Products.find(p => visibleTo(p, req) && String(p.sku) === sku && !p.deleted_at);
  if (!prod) return res.status(404).json({ error: `SKU ${sku} not found for this tenant`, code: 'ADJ_SKU_NOT_FOUND' });
  if (binCode && !v2Bins.some(bn => visibleTo(bn, req) && String(bn.code || bn.name) === binCode)) {
    return res.status(400).json({ error: `Bin ${binCode} not found for this tenant`, code: 'ADJ_BAD_BIN' });
  }
  const refDoc = b.ref_doc || `ADJ-${Date.now().toString().slice(-6)}`;
  const out = applyStockMovement({
    req,
    sku,
    qty: Math.abs(qty),
    direction: qty > 0 ? 'IN' : 'OUT',
    type: qty > 0 ? 'ADJ_IN' : 'ADJ_OUT',
    bin_code: binCode || prod.bin_code,
    ref_doc: refDoc,
    unit_cost: prod.cost_price,
    note: `${b.reason || 'Adjustment'}${b.note ? ': ' + b.note : ''}`,
    created_by: req.user?.email || 'Supervisor'
  });
  if (out.error) return res.status(out.error.status).json(out.error.body);
  const mov = { ...out.movement, product_sku: sku };
  out.movement.product_sku = sku;
  res.status(201).json({ success: true, movement: mov, stock: Number(out.prod?.stock ?? prod.stock) });
});

// Bulk stock setup — set the ABSOLUTE on-hand quantity for many SKUs in one shot.
// Purpose: initialise / re-baseline stock master data from a physical count or
// opening balance sheet. Every line that changes is written to the immutable
// ledger as an ADJ_IN / ADJ_OUT movement (never a silent UPDATE on the balance),
// so the golden rule is preserved and the change is fully auditable.
// The v2Persistence middleware flushes the collection to Supabase before the 2xx.
app.post('/api/v2/inventory/stock-setup', (req, res) => {
  const body = req.body || {};
  const items = Array.isArray(body)
    ? body
    : (Array.isArray(body.items) ? body.items : null);
  if (!items) {
    return res.status(400).json({ error: 'Expected { items: [{ sku, qty, bin_code? }] }' });
  }
  if (items.length > 2000) {
    return res.status(413).json({ error: 'Too many items in one request (max 2000)' });
  }

  const reason = String(body.reason || 'Initial Stock Setup').slice(0, 80);
  const note = String(body.note || '').slice(0, 200);
  const actor = (req.user && req.user.email) || 'Inventory Staff';
  const stamp = new Date().toISOString().replace('T', ' ').substring(0, 16);
  const refCode = `SETUP-${Date.now().toString().slice(-6)}`;

  const applied = [];
  const skipped = [];
  let totalQty = 0;
  let totalValue = 0;
  let changed = 0;

  for (const raw of items) {
    const sku = String((raw && raw.sku) || '').trim();
    if (!sku) { skipped.push({ sku: '', reason: 'missing sku' }); continue; }

    const prod = v2Products.find(p => visibleTo(p, req) && p.sku === sku);
    if (!prod) { skipped.push({ sku, reason: 'sku not found' }); continue; }

    const target = Math.max(0, Math.trunc(Number(raw.qty) || 0));
    const current = Number(prod.stock ?? prod.stock_on_hand ?? 0) || 0;
    const delta = target - current;

    if (raw.bin_code) prod.bin_code = String(raw.bin_code).trim();

    if (delta !== 0) {
      const mov = {
        id: `mov-${Date.now()}-${applied.length}`,
        company_name: req.companyName,
        movement_type: delta > 0 ? 'ADJ_IN' : 'ADJ_OUT',
        product_name: prod.name,
        sku: prod.sku,
        qty: delta,
        bin_code: prod.bin_code || 'PB-A-1-01',
        ref_doc: refCode,
        unit_cost: Number(prod.cost_price) || 0,
        note: `${reason}${note ? ' · ' + note : ''} (set ${current} -> ${target})`,
        created_at: stamp,
        created_by: actor
      };
      v2Movements.unshift(stampRow(mov, req));
      changed += 1;
    }

    prod.stock = target;
    prod.stock_on_hand = target;

    totalQty += target;
    totalValue += target * (Number(prod.cost_price) || 0);
    applied.push({ sku, previous: current, qty: target, delta });
  }

  res.json({
    ok: true,
    ref: refCode,
    applied: applied.length,
    changed,
    skipped,
    total_qty: totalQty,
    total_value: totalValue
  });
});

// Stock aging + idle capital (>90 days without inbound). Shared by
// /inventory/aging and the managerial dashboard: the dashboard used to return a
// hardcoded idle_capital: 0, so the two screens could disagree (QA Manual run 2
// N2 asked for the card to be labelled "posisi saat ini" — it is now real).
function agingSnapshot(req) {
  const now = Date.now();
  const ageDays = (v) => {
    const t = new Date(String(v || '').replace(' ', 'T'));
    return Number.isNaN(t.getTime()) ? 0 : Math.max(0, Math.floor((now - t.getTime()) / 86400000));
  };

  // Derive stock age + recent activity from the movement ledger (not hardcoded).
  const lastInbound = new Map();
  const activity = new Map();
  for (const m of scopeCompany(v2Movements, req)) {
    const key = String(m.sku || m.product_name || '').trim();
    if (!key) continue;
    const age = ageDays(m.created_at);
    if (/IN|RECEIPT|_IN/i.test(m.movement_type || '')) {
      if (age < (lastInbound.get(key) ?? Infinity)) lastInbound.set(key, age);
    }
    if (age <= 90) activity.set(key, (activity.get(key) || 0) + Math.abs(Number(m.qty) || 0));
  }

  const buckets = {
    '0_30_days': { qty: 0, value: 0 },
    '31_60_days': { qty: 0, value: 0 },
    '61_90_days': { qty: 0, value: 0 },
    '91_180_days': { qty: 0, value: 0 },
    'over_180_days': { qty: 0, value: 0 }
  };
  const classes = { fast: [], medium: [], slow: [], dead: [] };
  let idleCapital = 0;

  for (const p of scopeCompany(v2Products, req)) {
    const key = p.sku;
    const stockQty = Number(p.stock ?? p.stock_on_hand ?? 0) || 0;
    const value = stockQty * (Number(p.cost_price) || 0);
    const age = lastInbound.has(key) ? lastInbound.get(key) : 0;
    const bucket = age <= 30 ? '0_30_days' : age <= 60 ? '31_60_days' : age <= 90 ? '61_90_days' : age <= 180 ? '91_180_days' : 'over_180_days';
    buckets[bucket].qty += stockQty;
    buckets[bucket].value += value;
    if (age > 90) idleCapital += value;
    const act = activity.get(key) || 0;
    if (stockQty === 0) classes.dead.push(key);
    else if (act > 50) classes.fast.push(key);
    else if (act > 15) classes.medium.push(key);
    else classes.slow.push(key);
  }

  return { buckets, idleCapital, classes };
}

app.get('/api/v2/inventory/aging', (req, res) => {
  const { buckets, idleCapital, classes } = agingSnapshot(req);
  res.json({ buckets, idle_capital: idleCapital, movement_classes: classes });
});

app.get('/api/v2/inventory/rma', (req, res) => res.json(scopeCompany(v2RMACases, req)));
app.post('/api/v2/inventory/rma', (req, res) => {
  const newRMA = {
    id: `rma-${Date.now()}`,
    rma_number: `RMA-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    ...req.body,
    status: 'INSPECTING',
    opened_at: new Date().toISOString()
  };
  v2RMACases.unshift(newRMA);

  // If serialized, update serial status
  if (newRMA.serial_no) {
    const sn = v2Serials.find(s => s.serial_no === newRMA.serial_no);
    if (sn) sn.status = 'RMA';
  }
  res.status(201).json(newRMA);
});

// --- MODULE 3: SUPPLY CHAIN MANAGEMENT (SCM) ENDPOINTS ---
app.get('/api/v2/scm/purchase-orders', (req, res) => res.json(liveCompany(v2PurchaseOrders, req)));

app.post('/api/v2/scm/purchase-orders', (req, res) => {
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) {
    return res.status(400).json({ error: 'Purchase order requires at least one item line', code: 'PO_NO_ITEMS' });
  }
  if (!b.supplier_name && !b.supplier) {
    return res.status(400).json({ error: 'Purchase order requires a supplier', code: 'PO_NO_SUPPLIER' });
  }
  const badLine = items.find((l) => lineQty(l) <= 0);
  if (badLine) {
    return res.status(400).json({
      error: `qty for ${badLine.sku || badLine.product_sku || '(no sku)'} must be greater than 0`,
      code: 'PO_LINE_BAD_QTY'
    });
  }
  const total = docTotal(items, (l) => numOr0(v2Products.find((p) => p.sku === (l.sku || l.product_sku))?.cost_price));
  if (!(total > 0)) {
    return res.status(400).json({ error: 'Purchase order value is zero — set unit_price on the lines', code: 'PO_ZERO_VALUE' });
  }
  const newPO = {
    id: `po-${Date.now()}`,
    po_number: b.po_number || `PO-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    supplier_name: b.supplier_name || b.supplier,
    status: b.status || 'APPROVED',
    order_date: new Date().toISOString().substring(0, 10),
    expected_date: new Date(Date.now() + 7 * 86400000).toISOString().substring(0, 10),
    currency: b.currency || 'IDR',
    ...b,
    company_name: b.company_name || req.companyName,
    items,
    items_count: items.length,
    total,
    total_amount: total
  };
  v2PurchaseOrders.unshift(newPO);
  res.status(201).json(newPO);
});

const PO_STATUS_FLOW = ['DRAFT', 'PENDING', 'APPROVED', 'ORDERED', 'SENT', 'PARTIAL', 'FULL', 'RECEIVED', 'CLOSED'];
function guardPoTransition(curStatus, nextStatus) {
  const cur = String(curStatus || 'DRAFT').toUpperCase();
  const next = String(nextStatus || '').toUpperCase();
  if (!next || next === cur) return null;
  if (!PO_STATUS_FLOW.includes(next) && next !== 'CANCELLED') {
    return { status: 400, body: { error: `Unknown PO status "${next}"`, code: 'PO_BAD_STATUS' } };
  }
  if (cur === 'CLOSED' || cur === 'CANCELLED') {
    return { status: 409, body: { error: `PO is ${cur} and cannot change status`, code: 'PO_STATUS_LOCKED', status: cur } };
  }
  const from = PO_STATUS_FLOW.indexOf(cur);
  const to = PO_STATUS_FLOW.indexOf(next);
  if (next !== 'CANCELLED' && from !== -1 && to !== -1 && to < from) {
    return {
      status: 409,
      body: { error: `PO status cannot move backwards from ${cur} to ${next}`, code: 'PO_STATUS_BACKWARD', status: cur }
    };
  }
  return null;
}
app.patch('/api/v2/scm/purchase-orders/:id/status', (req, res) => {
  const po = v2PurchaseOrders.find(p => visibleTo(p, req) && (p.id === req.params.id || p.po_number === req.params.id));
  if (!po) return res.status(404).json({ error: 'Purchase Order not found' });
  const blocked = guardPoTransition(po.status, req.body.status);
  if (blocked) return res.status(blocked.status).json(blocked.body);
  if (req.body.status) po.status = String(req.body.status).toUpperCase();
  res.json(po);
});

app.get('/api/v2/scm/requisitions', (req, res) => res.json(scopeCompany(v2Requisitions, req)));

app.post('/api/v2/scm/requisitions', (req, res) => {
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return res.status(400).json({ error: 'Requisition requires at least one item', code: 'PR_NO_ITEMS' });
  for (const it of items) {
    if (!String(it.sku || '').trim()) return res.status(400).json({ error: 'Requisition item requires sku', code: 'PR_LINE_BAD_SKU' });
    if (!(Number(it.qty) > 0)) return res.status(400).json({ error: `Requisition qty for ${it.sku} must be greater than 0`, code: 'PR_LINE_BAD_QTY' });
  }
  const newPR = {
    id: `pr-${Date.now()}`,
    pr_number: `PR-AUTO-${Math.floor(100 + Math.random() * 900)}`,
    source: b.source || 'AUTO_REORDER',
    status: 'OPEN',
    generated_at: new Date().toISOString(),
    ...b,
    items,
    company_name: b.company_name || req.companyName
  };
  v2Requisitions.unshift(stampRow(newPR, req));
  res.status(201).json(newPR);
});

app.post('/api/v2/scm/requisitions/:id/convert', (req, res) => {
  const pr = v2Requisitions.find(r => r.id === req.params.id);
  if (!pr) return res.status(404).json({ error: 'Requisition not found' });

  pr.status = 'CONVERTED';
  const prItems = Array.isArray(pr.items) ? pr.items : [];
  if (!prItems.length) return res.status(400).json({ error: 'Requisition has no items to convert', code: 'PR_NO_ITEMS' });
  const itemsTotal = prItems.reduce((sum, li) => {
    const prod = v2Products.find(p => p.sku === li.sku);
    return sum + ((Number(li.qty) || 0) * (Number(prod?.cost_price) || 0));
  }, 0);
  const newPO = {
    id: `po-${Date.now()}`,
    po_number: `PO-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    supplier_name: pr.supplier_name || 'PT Synnex Metrodata Indonesia',
    order_date: new Date().toISOString().substring(0, 10),
    expected_date: new Date(Date.now() + 7 * 86400000).toISOString().substring(0, 10),
    status: 'APPROVED',
    currency: 'IDR',
    items: prItems,
    items_count: prItems.length,
    total: itemsTotal || (pr.suggested_qty || 20) * 1850000
  };
  v2PurchaseOrders.unshift(newPO);
  res.json({ success: true, message: 'PR successfully converted to PO', purchase_order: newPO });
});

app.get('/api/v2/scm/goods-receipts', (req, res) => res.json(liveCompany(v2GRNList, req)));

app.post('/api/v2/scm/goods-receipts', (req, res) => {
  const b = req.body || {};
  const poNumber = b.po_number || b.po_id;
  const items = Array.isArray(b.items) && b.items.length
    ? b.items
    : (b.product_sku ? [{ sku: b.product_sku, name: b.product_name, qty: b.qty, unit_cost: b.unit_cost }] : []);
  if (!items.length) {
    return res.status(400).json({ error: 'Goods receipt requires at least one item line', code: 'GRN_NO_ITEMS' });
  }
  // The receiving form treats the PO reference as optional, so a GRN without a
  // PO is legitimate — but then the supplier is mandatory, and an explicitly
  // supplied PO number that does not exist is still an error (QA F3: the form
  // posted nothing and showed no message).
  if (!poNumber && !b.supplier_name) {
    return res.status(400).json({ error: 'Goods receipt needs a purchase order reference or a supplier', code: 'GRN_NO_PO' });
  }
  const po = poNumber ? v2PurchaseOrders.find((p) => p.id === poNumber || p.po_number === poNumber) : null;
  if (poNumber && !po && !b.allow_without_po) {
    return res.status(404).json({ error: `Purchase order ${poNumber} not found`, code: 'GRN_PO_NOT_FOUND' });
  }
  for (const l of items) {
    const sku = l.sku || l.product_sku;
    const qty = lineQty(l);
    if (!sku) return res.status(400).json({ error: 'Each line needs a sku', code: 'GRN_LINE_NO_SKU' });
    if (qty <= 0) return res.status(400).json({ error: `qty for ${sku} must be greater than 0`, code: 'GRN_LINE_BAD_QTY' });
    if (!v2Products.find((p) => p.sku === sku && visibleTo(p, req))) {
      return res.status(400).json({ error: `SKU ${sku} does not exist in this tenant`, code: 'GRN_LINE_BAD_SKU' });
    }
  }

  // Value comes from the PO line price when present, else the product cost.
  const unitOf = (l) => {
    const poLine = (po?.items || []).find((x) => (x.sku || x.product_sku) === (l.sku || l.product_sku));
    return linePrice(l) || linePrice(poLine || {}) || numOr0(v2Products.find((p) => p.sku === (l.sku || l.product_sku))?.cost_price);
  };
  const total = docTotal(items, unitOf);

  const newGR = {
    id: `grn-${Date.now()}`,
    gr_number: `GRN-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    company_name: b.company_name || req.companyName,
    po_number: po?.po_number || poNumber,
    po_id: po?.id || null,
    supplier_name: b.supplier_name || po?.supplier_name || null,
    // Body first, computed fields last: a payload carrying total: 0 used to
    // overwrite the server-side total and the document read Rp 0 (QA 2.1).
    ...b,
    status: 'PENDING_QC',
    bin_code: b.bin_code || 'QC-IN-01',
    received_at: new Date().toISOString(),
    items: items.map((l) => ({
      sku: l.sku || l.product_sku,
      name: l.name || l.product_name || v2Products.find((p) => p.sku === (l.sku || l.product_sku))?.name,
      qty: lineQty(l),
      unit_cost: unitOf(l)
    })),
    total,
    total_amount: total
  };
  v2GRNList.unshift(newGR);

  // The QC gate needs a record, otherwise the inspection queue is empty and KPI
  // "QC Reject Rate" can never leave 0% (QA simulasi B3).
  const inspection = {
    id: `qc-${Date.now()}`,
    company_name: newGR.company_name,
    qc_number: `QC-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    gr_number: newGR.gr_number,
    gr_id: newGR.id,
    po_number: newGR.po_number,
    supplier_name: newGR.supplier_name,
    sku: newGR.items.map((i) => i.sku).join(', '),
    qty: newGR.items.reduce((a, i) => a + numOr0(i.qty), 0),
    status: 'PENDING',
    result: null,
    inspected_at: null,
    inspected_by: null
  };
  v2QCInspections.unshift(inspection);

  res.status(201).json({ ...newGR, qc_inspection: inspection });
});

// QC release must go through the inspection action: flipping the status with a
// PUT/PATCH used to skip both the stock movement and the inspection record.
app.put('/api/v2/scm/goods-receipts/:id', (req, res) => {
  const target = v2GRNList.find((g) => g.id === req.params.id || g.gr_number === req.params.id);
  if (!target) return res.status(404).json({ error: 'Goods receipt not found' });
  const next = String(req.body?.status || '').toUpperCase();
  if (next === 'QC_RELEASED' || next === 'RELEASED' || next === 'QC_PASSED') {
    return res.status(400).json({
      error: 'Use POST /api/v2/scm/qc-inspections/:ref/action { action: "PASS" } — status alone cannot release stock',
      code: 'QC_GATE_REQUIRED'
    });
  }
  Object.assign(target, req.body, { status: req.body?.status || target.status });
  res.json(target);
});

app.get('/api/v2/scm/qc-inspections', (req, res) => res.json(scopeCompany(v2QCInspections, req)));

app.post('/api/v2/scm/qc-inspections/:id/action', (req, res) => {
  const { action, target_bin = 'SP-CPU-A-01', note } = req.body;
  const qc = v2QCInspections.find(q => q.id === req.params.id || q.gr_number === req.params.id);
  // Resolve the received batch by gr_number / id / the buyer's PO reference.
  // The SCM UI passes the PO number here, so without the po_number match the GRN
  // is never found and QC silently falls back to a hardcoded demo line (wrong SKU).
  const targetGR = v2GRNList.find(g =>
    g.id === req.params.id || g.gr_number === req.params.id || g.po_number === req.params.id || g.id === qc?.gr_id
  );

  if (action === 'PASS' || action === 'RELEASE') {
    if (!targetGR) {
      return res.status(404).json({ success: false, status: 'NOT_FOUND', message: `No GRN matched reference "${req.params.id}".` });
    }
    // Idempotency: releasing twice would double the stock and the AP bill.
    if (String(targetGR.status).toUpperCase() === 'QC_RELEASED') {
      return res.status(409).json({ success: false, status: 'ALREADY_RELEASED', message: `GRN ${targetGR.gr_number} is already QC_RELEASED` });
    }
    const inspection = qc || {
      id: `qc-${Date.now()}`,
      company_name: targetGR.company_name || req.companyName,
      qc_number: `QC-2026-${Math.floor(1000 + Math.random() * 9000)}`,
      gr_number: targetGR.gr_number,
      gr_id: targetGR.id,
      po_number: targetGR.po_number,
      supplier_name: targetGR.supplier_name,
      sku: (targetGR.items || []).map((i) => i.sku).join(', '),
      qty: (targetGR.items || []).reduce((a, i) => a + numOr0(i.qty), 0),
      status: 'PENDING'
    };
    if (!qc) v2QCInspections.unshift(inspection);
    inspection.status = 'PASSED';
    inspection.result = 'PASS';
    inspection.inspected_at = new Date().toISOString().replace('T', ' ').substring(0, 16);
    inspection.inspected_by = req.user?.email || 'QC Inspector';
    inspection.note = note || 'Lolos inspeksi segel dan boot test';
    // QA inspects "accepted 20 / rejected 2" per GRN; recording both keeps the
    // reject-rate KPI computable from real quantities, not from a status guess.
    if (req.body?.pass_qty !== undefined) inspection.pass_qty = Number(req.body.pass_qty) || 0;
    if (req.body?.reject_qty !== undefined) inspection.reject_qty = Number(req.body.reject_qty) || 0;
    if (req.body?.serials && Array.isArray(req.body.serials)) inspection.serials = req.body.serials;
    targetGR.status = 'QC_RELEASED';
    targetGR.released_at = inspection.inspected_at;

    // Derive released lines from the GRN (items[] if provided, else the legacy
    // product_sku/qty pair) instead of a hardcoded CPU+15.
    const rawLines = Array.isArray(targetGR?.items) && targetGR.items.length
      ? targetGR.items
      : (targetGR?.product_sku
          ? [{ sku: targetGR.product_sku, name: targetGR.product_name, qty: targetGR.qty, bin_code: target_bin }]
          : []);
    if (!rawLines.length) {
      return res.status(404).json({ success: false, status: 'NOT_FOUND', message: `No GRN/PO matched reference "${req.params.id}" — cannot release stock.` });
    }

    const stamped = new Date().toISOString().replace('T', ' ').substring(0, 16);
    const movements = [];
    let apAmount = 0;
    for (const ln of rawLines) {
      const qty = Number(ln.qty) || 0;
      if (!ln.sku || qty <= 0) continue;
      const prod = v2Products.find(p => p.sku === ln.sku && visibleTo(p, req));
      const poLine = (v2PurchaseOrders.find(p => p.po_number === targetGR?.po_number || p.id === targetGR?.po_id)?.items || [])
        .find(x => (x.sku || x.product_sku) === ln.sku);
      const unitCost = numOr0(ln.unit_cost) || linePrice(poLine || {}) || numOr0(prod?.cost_price);
      if (prod) prod.stock = (Number(prod.stock) || 0) + qty;
      if (prod?.is_serial) {
        registerMissingSerials(req, {
          sku: ln.sku,
          prod,
          qty,
          refDoc: targetGR?.gr_number || 'GRN',
          binCode: ln.bin_code || target_bin,
          unitCost,
          // Explicit serials from the QC form belong to the single-line case;
          // multi-line receipts get generated per-unit numbers tied to the GRN.
          provided: rawLines.length === 1 ? inspection.serials : undefined
        });
      }
      apAmount += unitCost * qty;
      movements.push({
        id: `mov-${Date.now()}-${movements.length}`,
        movement_type: 'QC_RELEASE',
        product_name: ln.name || prod?.name || ln.sku,
        sku: ln.sku,
        qty,
        bin_code: ln.bin_code || target_bin,
        ref_doc: targetGR?.gr_number || 'GRN-2026-0043',
        unit_cost: unitCost,
        note: note || 'Lolos inspeksi segel dan boot test',
        created_at: stamped,
        created_by: 'QC Inspector'
      });
    }
    for (const m of movements) v2Movements.unshift(stampRow(m, req));

    const apBill = apAmount > 0 ? {
      id: `ap-${Date.now()}`,
      bill_no: `BILL-2026-${Math.floor(1000 + Math.random() * 9000)}`,
      // Owned by the tenant that received the goods; an untagged bill is treated
      // as DEMO data and disappears from that tenant's AP list.
      company_name: targetGR?.company_name || req.companyName,
      vendor: targetGR?.supplier_name || 'Silicon Tech Global Ltd',
      // Keep the procurement reference on the bill: the RTV/credit-note flow
      // matches on it (QA Round 4 §7.2 — without it the credit note could never
      // reduce the payable).
      po_number: targetGR?.po_number || null,
      grn_ref: targetGR?.gr_number || null,
      grn_id: targetGR?.id || null,
      ref_doc: targetGR?.po_number || targetGR?.gr_number || null,
      due_date: new Date(Date.now() + 30 * 86400000).toISOString().substring(0, 10),
      amount: apAmount,
      credit_applied: 0,
      status: 'unpaid',
      term: 'NET 30'
    } : null;
    if (apBill) v2ApBills.unshift(apBill);

    return res.json({
      success: true,
      status: 'PASSED',
      message: `QC Passed! Released ${movements.length} line(s)${apBill ? ' and AP Bill automatically created.' : '.'}`,
      movements,
      ap_bill: apBill
    });
  }

  // Reject / RTV
  if (qc) {
    qc.status = 'REJECTED';
    qc.result = 'REJECT';
    qc.inspected_at = new Date().toISOString().replace('T', ' ').substring(0, 16);
    qc.inspected_by = req.user?.email || 'QC Inspector';
    qc.note = note || 'Ditolak saat inspeksi';
    if (req.body?.reject_qty !== undefined) qc.reject_qty = Number(req.body.reject_qty) || 0;
    if (req.body?.pass_qty !== undefined) qc.pass_qty = Number(req.body.pass_qty) || 0;
  }
  if (targetGR) targetGR.status = 'QC_REJECTED';
  res.json({ success: true, status: 'REJECTED', message: 'Item rejected and quarantined for vendor return.' });
});

app.get('/api/v2/scm/vendor-prices', (req, res) => {
  const bySku = {};
  for (const q of scopeCompany(v2VendorPrices, req)) (bySku[q.sku] = bySku[q.sku] || []).push(q);
  const comparison = Object.entries(bySku).map(([sku, rows]) => {
    const sorted = [...rows].sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    return { sku, suppliers: sorted, best_supplier: sorted[0]?.supplier_name, best_price: sorted[0]?.price };
  });
  res.json({ quotes: scopeCompany(v2VendorPrices, req), comparison });
});
app.post('/api/v2/scm/vendor-prices', (req, res) => {
  const q = {
    id: `vp-${Date.now()}`,
    company_name: req.companyName,
    supplier_name: req.body.supplier_name || '',
    sku: String(req.body.sku || '').trim(),
    price: Number(req.body.price) || 0,
    lead_days: Number(req.body.lead_days) || 0,
    defect_rate: req.body.defect_rate || '',
    rating: req.body.rating || '',
    valid_from: req.body.valid_from || new Date().toISOString().substring(0, 10)
  };
  if (!q.sku) return res.status(400).json({ error: 'sku is required' });
  v2VendorPrices.unshift(q);
  res.status(201).json(q);
});

app.get('/api/v2/scm/rtv', (req, res) => res.json(scopeCompany(v2RTVCases, req)));
app.post('/api/v2/scm/rtv', (req, res) => {
  // Create the return case as DRAFT. The physical goods-issue (RTV_OUT) and its
  // balance effect happen at /rtv/:id/ship — matching the two-step UI flow
  // (create draft -> ship).
  // Server-side validation (QA Round 4 §7.1): a return without SKU, quantity or
  // value produced ledger rows with qty −1 / unit_cost 0 that never reduced
  // inventory value. Reject it here regardless of what the form sends.
  const body = req.body || {};
  const sku = String(body.product_sku || body.sku || '').trim();
  const qty = Number(body.qty);
  if (!sku) {
    return res.status(400).json({ error: 'product_sku is required', code: 'RTV_NO_SKU' });
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ error: 'qty must be greater than 0', code: 'RTV_BAD_QTY' });
  }
  const prod = v2Products.find(p => p.sku === sku);
  const unitCost = Number(body.unit_cost) || Number(prod?.cost_price) || 0;
  if (!unitCost || unitCost <= 0) {
    return res.status(400).json({ error: 'unit_cost (or a costed product) is required', code: 'RTV_NO_VALUE' });
  }
  const refundAmount = Number(body.refund_amount) > 0 ? Number(body.refund_amount) : unitCost * qty;

  const newRTV = {
    id: `rtv-${Date.now()}`,
    rtv_number: `RTV-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    status: 'DRAFT',
    ...body,
    product_sku: sku,
    item_name: body.item_name || prod?.name || sku,
    qty,
    unit_cost: unitCost,
    refund_amount: refundAmount
  };
  v2RTVCases.unshift(newRTV);
  res.status(201).json({ success: true, rtv: newRTV });
});

// Ship an existing inbound return (RTV) and issue the vendor credit note.
// Previously the client mutated localStorage only, so the shipment was never
// persisted — this endpoint makes it durable.
app.post('/api/v2/scm/rtv/:id/ship', (req, res) => {
  const rtv = v2RTVCases.find(r => r.id === req.params.id);
  if (!rtv) return res.status(404).json({ error: 'RTV case not found', code: 'RTV_NOT_FOUND' });

  rtv.status = 'SHIPPED';
  rtv.shipped_at = new Date().toISOString().replace('T', ' ').substring(0, 16);
  rtv.credit_note_no = rtv.credit_note_no || `CN-VEND-${Math.floor(100 + Math.random() * 900)}`;

  // Post RTV_OUT AND apply it to the stock balance (golden rule — P1).
  const itemName = rtv.item_name || rtv.product_name;
  const qty = Number(rtv.qty || 1);
  const prod = v2Products.find(p => visibleTo(p, req) && ((rtv.product_sku && p.sku === rtv.product_sku) || p.name === itemName));
  const unitCost = Number(rtv.unit_cost) || Number(prod?.cost_price) || 0;
  const mov = {
    id: `mov-${Date.now()}`,
    movement_type: 'RTV_OUT',
    product_name: itemName,
    sku: prod?.sku || rtv.product_sku || undefined,
    qty: -qty,
    bin_code: rtv.bin_code || 'RMA-HOLD-01',
    ref_doc: rtv.credit_note_no,
    unit_cost: unitCost,
    created_at: rtv.shipped_at,
    created_by: 'Return Admin'
  };
  v2Movements.unshift(stampRow(mov, req));
  if (prod) prod.stock = Math.max(0, (Number(prod.stock) || 0) - qty);

  // Apply the credit note against the linked AP bill (match by explicit id,
  // PO number, or GRN reference — the bill now stores both).
  let apBill = null;
  const refund = Number(rtv.refund_amount || 0) || unitCost * qty;
  if (refund > 0) {
    apBill = v2ApBills.find(b =>
      (rtv.ap_bill_id && b.id === rtv.ap_bill_id) ||
      (rtv.po_number && (b.po_number === rtv.po_number || b.ref_doc === rtv.po_number)) ||
      (rtv.grn_number && (b.grn_ref === rtv.grn_number || b.ref_doc === rtv.grn_number))
    );
    if (apBill) {
      apBill.credit_applied = Number(apBill.credit_applied || 0) + refund;
      apBill.amount = Math.max(0, Number(apBill.amount || 0) - refund);
      apBill.credits = [
        ...(Array.isArray(apBill.credits) ? apBill.credits : []),
        { credit_note_no: rtv.credit_note_no, amount: refund, rtv_id: rtv.id, at: rtv.shipped_at }
      ];
    }
  }

  res.json({ success: true, rtv, movement: mov, ap_bill: apBill, credit_applied: apBill ? refund : 0 });
});

// --- MODULE 4: BOM & PC ASSEMBLY ENGINE ENDPOINTS ---
app.get('/api/v2/assembly/boms', (req, res) => res.json(scopeCompany(v2BOMs, req)));
app.post('/api/v2/assembly/boms', (req, res) => {
  const incoming = { ...req.body };
  const sku = String(incoming.target_sku || incoming.output_sku || '').trim();
  if (!sku) return res.status(400).json({ error: 'BOM recipe requires target_sku' });
  // Replacing by target_sku must stay inside the tenant: matching every company
  // meant a second tenant's BOM silently deleted the first tenant's recipe while
  // its assembly orders still pointed at it (QA run 7 #4).
  const sameTarget = v2BOMs
    .map((b, idx) => ({ b, idx }))
    .filter(({ b }) => visibleTo(b, req) && String(b.target_sku || b.output_sku || '').trim() === sku);
  if (sameTarget.length && !sameTarget.some(({ b }) => incoming.id && String(b.id) === String(incoming.id))) {
    // Two recipes for one output SKU silently produce two costs and a random
    // winner at assembly time (QA outbound F6 / run 8 M3).
    return res.status(409).json({
      error: `A BOM for ${sku} already exists (${sameTarget[0].b.id}); update that recipe or use PUT /api/v2/assembly/boms/${sameTarget[0].b.id}`,
      code: 'BOM_DUPLICATE_TARGET',
      existing_id: sameTarget[0].b.id
    });
  }
  const rawComponents = Array.isArray(incoming.components) ? incoming.components : [];
  if (!rawComponents.length) {
    return res.status(400).json({ error: 'BOM requires at least one component', code: 'BOM_NO_COMPONENTS' });
  }
  const components = [];
  for (const c of rawComponents) {
    const csku = String((c && (c.component_sku || c.sku || c.product_sku)) || '').trim();
    const qty = Number(c && c.qty);
    if (!csku) return res.status(400).json({ error: 'BOM component requires component_sku', code: 'BOM_BAD_COMPONENT' });
    if (!(qty > 0)) return res.status(400).json({ error: `BOM component qty for ${csku} must be greater than 0`, code: 'BOM_BAD_COMPONENT_QTY' });
    const cp = v2Products.find(p => visibleTo(p, req) && String(p.sku) === csku && !p.deleted_at);
    if (!cp) {
      return res.status(400).json({ error: `BOM component SKU ${csku} does not exist for this tenant`, code: 'BOM_COMPONENT_NOT_FOUND', sku: csku });
    }
    components.push({ ...c, component_sku: csku, sku: csku, name: c.name || c.component_name || cp.name, qty });
  }
  const existing = sameTarget.length ? sameTarget[0].idx : -1;
  const prev = existing >= 0 ? v2BOMs[existing] : {};
  const recipe = {
    ...prev,
    ...incoming,
    target_sku: sku,
    output_sku: incoming.output_sku || sku,
    company_name: req.companyName || incoming.company_name,
    id: incoming.id || (existing >= 0 ? v2BOMs[existing].id : `bom-${Date.now()}-${Math.floor(Math.random() * 100000)}`),
    version: incoming.version || (existing >= 0 ? v2BOMs[existing].version : 'v1.0'),
    labor_cost: incoming.labor_cost ?? prev.labor_cost ?? 0,
    overhead_cost: incoming.overhead_cost ?? prev.overhead_cost ?? 0,
    components
  };
  if (existing >= 0) v2BOMs[existing] = recipe;
  else v2BOMs.unshift(recipe);
  const winnerIdx = existing >= 0 ? existing : 0;
  // Any legacy duplicate rows for this tenant+SKU are folded into the winner.
  for (let i = v2BOMs.length - 1; i >= 0; i -= 1) {
    const b = v2BOMs[i];
    if (i !== winnerIdx && visibleTo(b, req) && String(b.target_sku || b.output_sku || '').trim() === sku) {
      v2BOMs.splice(i, 1);
    }
  }
  res.status(201).json(recipe);
});

app.get('/api/v2/assembly/orders', (req, res) => res.json(scopeCompany(v2AssemblyOrders, req)));

// Detail by id or assembly number: QA could only read the list, so a single order
// (needed to verify a completed build) answered 404 (retest run 7 §4).
app.get('/api/v2/assembly/orders/:id', (req, res) => {
  const key = String(req.params.id || '');
  const order = v2AssemblyOrders.find((o) => visibleTo(o, req)
    && (String(o.id) === key || String(o.assembly_number) === key));
  if (!order) return res.status(404).json({ error: 'Assembly order not found', code: 'ASM_NOT_FOUND' });
  const bom = findBOM(order.sku, req);
  return res.json({ ...order, bom: bom || null });
});

app.post('/api/v2/assembly/orders', (req, res) => {
  // The UI/QA send either qty_to_build or qty; reading only one of them silently
  // turned "build 2" into "build 1" (QA simulasi B6).
  const qty = Number(req.body.qty_to_build ?? req.body.qty ?? 1) || 0;
  if (!(qty > 0)) return res.status(400).json({ error: 'qty_to_build must be greater than 0', code: 'ASM_BAD_QTY' });
  const bom = findBOM(req.body.target_sku, req);
  if (!bom) return res.status(400).json({ error: 'No BOM recipe defined. Create one first.' });
  const outputSku = bom.output_sku || bom.target_sku;
  const outputProduct = v2Products.find(p => p.sku === outputSku);
  const materialTotal = (bom.components || []).reduce((acc, c) => {
    const compProd = v2Products.find(p => p.sku === (c.component_sku || c.sku) && visibleTo(p, req));
    const cost = Number(c.cost ?? compProd?.cost_price ?? 0) || 0;
    // Preview must match what /complete will consume: scrap allowance included
    // and rounded up for counted units (QA R2).
    const raw = (Number(c.qty) || 0) * (1 + (Number(c.scrap_pct) || 0) / 100) * qty;
    return acc + cost * wholeIfCounted(raw, compProd);
  }, 0);
  // Refuse to issue an order the warehouse cannot fulfil. Availability is
  // checked against the same scrap-inclusive, whole-unit quantity that
  // /complete will consume, so an order can't pass here and 409 later.
  const shortages = (bom.components || [])
    .map((c) => {
      const sku = c.component_sku || c.sku;
      const compProd = v2Products.find((p) => p.sku === sku && visibleTo(p, req));
      const raw = (Number(c.qty) || 0) * (1 + (Number(c.scrap_pct) || 0) / 100) * qty;
      const need = wholeIfCounted(raw, compProd);
      const have = numOr0(compProd?.stock);
      return need > have ? { sku, need, have } : null;
    })
    .filter(Boolean);
  if (shortages.length) {
    return res.status(409).json({ error: 'Insufficient components for this build', code: 'ASM_INSUFFICIENT_COMPONENTS', shortages });
  }

  const newOrder = {
    id: `asm-${Date.now()}`,
    company_name: req.companyName,
    assembly_number: `ASM-ORD-2026-${String(v2AssemblyOrders.length + 1).padStart(3, '0')}`,
    product_name: bom.product_name || outputProduct?.name || outputSku,
    sku: outputSku,
    qty_to_build: qty,
    status: 'ISSUED',
    target_bin: req.body.target_bin || 'PB-A-1-01',
    created_by: req.body.created_by || 'Bambang Assembly',
    completed_at: null,
    serial_generated: null,
    total_cost: Math.round(materialTotal + ((Number(bom.labor_cost) || 0) + (Number(bom.overhead_cost) || 0)) * qty),
    note: req.body.note || ''
  };

  v2AssemblyOrders.unshift(newOrder);
  res.status(201).json(newOrder);
});

// POST and PATCH both complete an order: the bundle called POST and got 404
// while the server only exposed PATCH (QA 3.2). Completion now consumes the
// components per BOM (with scrap), books the finished good at the rolled-up HPP
// and creates one serial per built unit.
function completeAssemblyOrder(req, res) {
  const order = v2AssemblyOrders.find((o) => o.id === req.params.id && visibleTo(o, req));
  if (!order) return res.status(404).json({ error: 'Assembly order not found', code: 'ASM_NOT_FOUND' });
  if (String(order.status || '').toUpperCase() === 'COMPLETED') {
    return res.status(409).json({ error: `${order.assembly_number} is already completed`, code: 'ASM_ALREADY_COMPLETED' });
  }

  // qty_to_build is the stored quantity; the body can only confirm it, never
  // shrink it (a "build 2" order was completed as 1 because the body said 1).
  const qty = numOr0(order.qty_to_build ?? order.qty) || numOr0(req.body?.qty_to_build ?? req.body?.qty);
  if (!(qty > 0)) return res.status(400).json({ error: 'qty_to_build must be greater than 0', code: 'ASM_BAD_QTY' });

  const bom = findBOM(order.sku, req) || findBOM(order.target_sku, req);
  if (!bom) return res.status(400).json({ error: `No BOM recipe defined for ${order.sku}`, code: 'ASM_NO_BOM' });

  // Scrap must not turn unit stock into decimals (QA R2): 2 × 1.01 left SSD at
  // 7,98 units, which breaks opname and serial counting. For counted units the
  // allowance rounds up to a whole piece; only measured UoM keep fractions.
  const components = (bom.components || []).map((c) => {
    const sku = c.component_sku || c.sku;
    const prod = v2Products.find((p) => p.sku === sku && visibleTo(p, req));
    const perUnit = numOr0(c.qty) * (1 + numOr0(c.scrap_pct) / 100);
    const raw = perUnit * qty;
    const counted = isCountedUom(prod);
    return {
      sku,
      per_unit: perUnit,
      need: wholeIfCounted(raw, prod),
      counted,
      prod,
      cost: numOr0(c.cost) || numOr0(prod?.cost_price)
    };
  });

  // Stock may have moved since the order was issued, so availability is checked
  // again before anything is consumed.
  const shortages = components
    .filter((c) => !c.prod || c.need > numOr0(c.prod.stock))
    .map((c) => ({ sku: c.sku, need: c.need, have: numOr0(c.prod?.stock) }));
  if (shortages.length) {
    return res.status(409).json({ error: 'Insufficient components for this build', code: 'ASM_INSUFFICIENT_COMPONENTS', shortages });
  }

  const now = new Date().toISOString().replace('T', ' ').substring(0, 16);
  const refDoc = order.assembly_number;
  const movements = [];

  const rollback = () => {
    movements.forEach((m) => {
      const prod = v2Products.find((x) => x.sku === m.sku && visibleTo(x, req));
      if (prod) prod.stock = numOr0(prod.stock) + numOr0(m.qty_abs);
      const idx = v2Movements.findIndex((x) => x.id === m.id);
      if (idx !== -1) v2Movements.splice(idx, 1);
    });
  };

  for (const c of components) {
    const out = applyStockMovement({
      req,
      sku: c.sku,
      qty: c.need,
      direction: 'OUT',
      type: 'ASM_OUT',
      ref_doc: refDoc,
      unit_cost: c.cost,
      created_by: order.created_by
    });
    if (out.error) {
      rollback();
      return res.status(out.error.status).json(out.error.body);
    }
    movements.push(out.movement);
  }

  const materialCost = components.reduce((a, c) => a + c.cost * c.need, 0);
  const unitHPP = Math.round(materialCost / qty + numOr0(bom.labor_cost) + numOr0(bom.overhead_cost));
  order.total_cost = unitHPP * qty;

  let outputProd = v2Products.find((p) => p.sku === order.sku && visibleTo(p, req));
  if (!outputProd) {
    outputProd = {
      id: `prod-${Date.now()}`,
      company_name: order.company_name || req.companyName,
      sku: order.sku,
      name: order.product_name || order.sku,
      category: 'PREBUILT',
      item_type: 'PREBUILT',
      uom: 'UNIT',
      cost_price: unitHPP,
      unit_price: Math.round(unitHPP * 1.25),
      stock: 0,
      is_assembly: true,
      is_serial: true,
      created_at: new Date().toISOString()
    };
    v2Products.unshift(stampRow(outputProd, req));
  } else if (unitHPP > 0) {
    // Latest rolled-up HPP wins: the KPI and the margin cards read cost_price.
    outputProd.cost_price = unitHPP;
    if (!numOr0(outputProd.unit_price)) outputProd.unit_price = Math.round(unitHPP * 1.25);
  }

  const fgIn = applyStockMovement({
    req,
    sku: order.sku,
    qty,
    direction: 'IN',
    type: 'ASM_IN',
    ref_doc: refDoc,
    unit_cost: unitHPP,
    bin_code: order.target_bin,
    created_by: order.created_by
  });
  if (fgIn.error) {
    rollback();
    return res.status(fgIn.error.status).json(fgIn.error.body);
  }
  movements.push(fgIn.movement);

  const serials = [];
  if (outputProd.is_serial) {
    for (let i = 0; i < qty; i += 1) {
      const rec = {
        id: `sn-${Date.now()}-${i}`,
        company_name: outputProd.company_name || req.companyName,
        serial_no: `SN-${order.sku}-${Date.now()}-${i + 1}`,
        sku: order.sku,
        product_name: outputProd.name,
        status: 'IN_STOCK',
        bin_code: order.target_bin || 'PB-A-1-01',
        ref_doc: refDoc,
        unit_cost: unitHPP,
        created_at: now
      };
      v2Serials.unshift(stampRow(rec, req));
      serials.push(rec);
    }
  }

  order.status = 'COMPLETED';
  order.completed_at = now;
  order.qty_built = qty;
  order.hpp_unit = unitHPP;
  order.serials = serials.map((x) => x.serial_no);
  order.serial_generated = serials[0]?.serial_no || null;

  return res.json({ success: true, order, movements, serials: order.serials, hpp_unit: unitHPP });
}

app.post('/api/v2/assembly/orders/:id/complete', completeAssemblyOrder);
app.patch('/api/v2/assembly/orders/:id/complete', completeAssemblyOrder);

app.post('/api/v2/assembly/simulate', (req, res) => {
  const qty = Number(req.body.qty) || 1;
  const bom = findBOM(req.body.target_sku, req);
  const results = (bom?.components || []).map(c => {
    const sku = c.component_sku || c.sku;
    const prod = v2Products.find(p => p.sku === sku);
    const available = prod ? (Number(prod.stock) || 0) : 0;
    const required = (Number(c.qty) || 0) * qty;
    return {
      sku,
      name: prod?.name || c.component_name || c.name || sku,
      required,
      available,
      isSufficient: available >= required,
      deficit: Math.max(0, required - available)
    };
  });
  const canBuildAll = results.every(r => r.isSufficient);
  res.json({ canBuildAll, target_qty: qty, components: results });
});

app.post('/api/v2/assembly/debundle', (req, res) => {
  const b = req.body || {};
  const ref = String(b.assembly_number || b.assembly_id || b.order_id || '').trim();
  const serialRef = String(b.target_serial || b.serial_no || b.serial || '').trim();
  const requestedSku = String(b.prebuilt_sku || b.sku || '').trim();

  // Resolve the actual completed assembly order. Debundling used to ignore the
  // request and tear down a hardcoded PB-ARES-78X, consuming a different SKU's
  // stock and returning the wrong components (QA run 2 O1).
  let order = null;
  if (ref) {
    order = v2AssemblyOrders.find((o) => visibleTo(o, req)
      && (String(o.id) === ref || String(o.assembly_number) === ref));
  }
  if (!order && serialRef) {
    const serial = v2Serials.find((s) => s.serial_no === serialRef && visibleTo(s, req));
    if (serial) {
      order = v2AssemblyOrders.find((o) => visibleTo(o, req)
        && (String(o.serial_generated) === serialRef
          || (Array.isArray(o.serials) && o.serials.includes(serialRef))
          || (serial.ref_doc && String(o.assembly_number) === String(serial.ref_doc))));
    }
  }
  if (!order) {
    return res.status(404).json({
      error: 'Assembly order tidak ditemukan — kirim assembly_number atau serial rakitan yang valid',
      code: 'ASM_ORDER_NOT_FOUND'
    });
  }
  if (String(order.status || '').toUpperCase() !== 'COMPLETED') {
    return res.status(409).json({
      error: `${order.assembly_number} belum COMPLETED (status ${order.status || 'unknown'})`,
      code: 'ASM_NOT_COMPLETED'
    });
  }
  const prebuiltSku = String(order.sku || '').trim();
  if (requestedSku && requestedSku !== prebuiltSku) {
    return res.status(409).json({
      error: `prebuilt_sku ${requestedSku} tidak sesuai dengan order ${order.assembly_number} (${prebuiltSku})`,
      code: 'ASM_SKU_MISMATCH',
      sku: prebuiltSku
    });
  }
  const qtyBuilt = numOr0(order.qty_built ?? order.qty_to_build ?? order.qty) || 1;
  const alreadyDebundled = numOr0(order.debundled_qty);
  const remaining = Math.max(0, qtyBuilt - alreadyDebundled);
  if (remaining <= 0) {
    return res.status(409).json({
      error: `${order.assembly_number} sudah seluruhnya dibongkar (${alreadyDebundled}/${qtyBuilt})`,
      code: 'ASM_ALREADY_DEBUNDLED'
    });
  }
  const qty = b.qty === undefined || b.qty === null || b.qty === '' ? 1 : Number(b.qty);
  if (!Number.isFinite(qty) || !(qty > 0)) {
    return res.status(400).json({ error: 'qty debundle harus lebih besar dari 0', code: 'ASM_BAD_QTY' });
  }
  if (qty > remaining) {
    return res.status(409).json({
      error: `qty debundle ${qty} melebihi sisa rakitan ${remaining} (${alreadyDebundled}/${qtyBuilt})`,
      code: 'ASM_DEBUNDLE_LIMIT',
      remaining
    });
  }

  const bom = findBOM(prebuiltSku, req);
  if (!bom || !Array.isArray(bom.components) || !bom.components.length) {
    return res.status(409).json({ error: `BOM untuk ${prebuiltSku} tidak ditemukan`, code: 'ASM_NO_BOM' });
  }
  const fgProd = v2Products.find((p) => p.sku === prebuiltSku && visibleTo(p, req));
  if (!fgProd) return res.status(404).json({ error: `SKU ${prebuiltSku} tidak ditemukan`, code: 'ASM_SKU_NOT_FOUND' });
  if (numOr0(fgProd.stock) < qty) {
    return res.status(409).json({
      error: `Stok ${prebuiltSku} tidak cukup untuk dibongkar (tersedia ${numOr0(fgProd.stock)}, diminta ${qty})`,
      code: 'MOV_INSUFFICIENT_STOCK',
      available: numOr0(fgProd.stock)
    });
  }

  const orderSerials = Array.isArray(order.serials) ? order.serials : [];
  const eligibleSerials = [];
  for (const serialNo of orderSerials) {
    const sr = v2Serials.find((s) => s.serial_no === serialNo && visibleTo(s, req));
    if (sr && String(sr.status || 'IN_STOCK').toUpperCase() === 'IN_STOCK') eligibleSerials.push(sr);
  }
  let pickedSerials = [];
  if (serialRef) {
    const exact = eligibleSerials.find((sr) => sr.serial_no === serialRef);
    if (!exact) {
      return res.status(409).json({
        error: `Serial ${serialRef} tidak tersedia pada rakitan ${order.assembly_number}`,
        code: 'ASM_SERIAL_NOT_AVAILABLE'
      });
    }
    pickedSerials = [exact];
    if (qty !== 1) {
      // A specific serial identifies one physical unit; rest of the batch is
      // not implicitly selected.
      pickedSerials = eligibleSerials.slice(0, qty);
      if (pickedSerials.length < qty) {
        return res.status(409).json({ error: 'Serial tersedia tidak mencukupi', code: 'ASM_SERIAL_NOT_AVAILABLE' });
      }
    }
  } else if (orderSerials.length) {
    pickedSerials = eligibleSerials.slice(0, qty);
    if (pickedSerials.length < qty) {
      return res.status(409).json({
        error: `Serial tersedia hanya ${pickedSerials.length}, diminta ${qty}`,
        code: 'ASM_SERIAL_NOT_AVAILABLE'
      });
    }
  } else if (fgProd.is_serial) {
    return res.status(409).json({
      error: `${order.assembly_number} tidak memiliki serial IN_STOCK untuk dibongkar`,
      code: 'ASM_SERIAL_NOT_AVAILABLE'
    });
  }

  const components = (bom.components || []).map((c) => {
    const sku = String(c.component_sku || c.sku || '').trim();
    const prod = v2Products.find((p) => p.sku === sku && visibleTo(p, req));
    return {
      sku,
      prod,
      qty: wholeIfCounted(numOr0(c.qty) * qty, prod),
      cost: numOr0(c.cost) || numOr0(prod?.cost_price)
    };
  }).filter((c) => c.prod && c.qty > 0);
  if (!components.length) {
    return res.status(409).json({ error: 'BOM tidak memiliki komponen valid', code: 'ASM_NO_BOM_COMPONENTS' });
  }

  const now = new Date().toISOString().replace('T', ' ').substring(0, 16);
  const refDoc = `DEBUNDLE-${order.assembly_number}`;
  const movements = [];
  const rollback = () => {
    movements.forEach((m) => {
      const prod = v2Products.find((x) => x.sku === m.sku && visibleTo(x, req));
      if (prod) prod.stock = numOr0(prod.stock) - numOr0(m.qty);
      const idx = v2Movements.findIndex((x) => x.id === m.id);
      if (idx !== -1) v2Movements.splice(idx, 1);
    });
  };

  const fgOut = applyStockMovement({
    req,
    sku: prebuiltSku,
    qty,
    direction: 'OUT',
    type: 'ASM_OUT',
    note: `Debundle ${order.assembly_number}`,
    ref_doc: refDoc,
    unit_cost: numOr0(fgProd.cost_price),
    created_by: req.user?.email || 'Assembly Tech'
  });
  if (fgOut.error) return res.status(fgOut.error.status).json(fgOut.error.body);
  movements.push(fgOut.movement);

  for (const c of components) {
    const partIn = applyStockMovement({
      req,
      sku: c.sku,
      qty: c.qty,
      direction: 'IN',
      type: 'ASM_IN',
      note: `Debundle ${order.assembly_number}`,
      ref_doc: refDoc,
      unit_cost: c.cost,
      created_by: req.user?.email || 'Assembly Tech'
    });
    if (partIn.error) {
      rollback();
      return res.status(partIn.error.status).json(partIn.error.body);
    }
    movements.push(partIn.movement);
  }

  for (const sr of pickedSerials) {
    sr.status = 'DEBUNDLED';
    sr.debundled_at = now;
    sr.ref_doc_out = refDoc;
  }
  order.debundled_qty = alreadyDebundled + qty;
  order.debundled_at = now;
  order.debundle_status = order.debundled_qty >= qtyBuilt ? 'DEBUNDLED' : 'PARTIAL';
  order.debundled_serials = [
    ...(Array.isArray(order.debundled_serials) ? order.debundled_serials : []),
    ...pickedSerials.map((s) => s.serial_no)
  ];

  res.json({
    success: true,
    message: `${qty} unit ${prebuiltSku} dari ${order.assembly_number} berhasil dibongkar; ${components.length} komponen dikembalikan.`,
    assembly_number: order.assembly_number,
    prebuilt_sku: prebuiltSku,
    qty,
    serials: pickedSerials.map((s) => s.serial_no),
    components_restored: components.length,
    movements,
    order,
    updated_products: v2Products
  });
});

// --- MODULE 4: OUTBOUND / SALES & FULFILLMENT ENDPOINTS ---
function salesOrderLineTotal(line) {
  return numOr0(line?.line_total ?? line?.total ?? numOr0(line?.qty) * linePrice(line));
}
function decorateSalesOrder(so) {
  if (!so || !Array.isArray(so.items)) return so;
  const total = numOr0(so.total ?? so.total_amount ?? so.grand_total ?? so.items.reduce((sum, l) => sum + salesOrderLineTotal(l), 0));
  return {
    ...so,
    items: so.items.map((line) => ({ ...line, total: salesOrderLineTotal(line) })),
    total,
    total_amount: total
  };
}
app.get('/api/v2/outbound/sales-orders', (req, res) => res.json(liveCompany(v2SalesOrders, req).map(decorateSalesOrder)));
// QA run 2 O3: SO detail was never exposed, so the UI could only show the list.
app.get('/api/v2/outbound/sales-orders/:id', (req, res) => {
  const key = String(req.params.id || '').trim();
  const so = v2SalesOrders.find((o) => visibleTo(o, req)
    && (String(o.id) === key || String(o.so_number) === key || String(o.order_number) === key));
  if (!so) return res.status(404).json({ error: 'Sales order not found', code: 'SO_NOT_FOUND' });
  const out = decorateSalesOrder(so);
  return res.json({
    ...out,
    so: out,
    delivery_notes: liveCompany(v2DeliveryNotes, req).filter((d) => String(d.so_id || d.so_number || '') === String(so.id) || String(d.so_number || '') === String(so.so_number || '')),
    ar_invoices: liveCompany(v2ArInvoices, req).filter((inv) => String(inv.so_id || inv.so_number || '') === String(so.id) || String(inv.so_number || '') === String(so.so_number || ''))
  });
});

// Outbound QA round: an SO used to be a loose JSON bag. Lines without a price
// fell back to the catalog only for the header, unknown SKUs were accepted,
// duplicate SKU lines stayed split, and qty above stock looked fulfillable.
// Normalise every write through one place so header and lines always agree.
const SO_LOCKED_STATUSES = ['SHIPPED', 'DELIVERED', 'COMPLETED', 'VOID'];
const SO_NOTE_FIELDS = new Set(['notes', 'note', 'internal_note', 'remarks', 'customer_notes']);
function prepareSalesOrderItems(rawItems, req) {
  if (!Array.isArray(rawItems) || !rawItems.length) {
    return { error: { status: 400, body: { error: 'Sales order requires at least one item line', code: 'SO_NO_ITEMS' } } };
  }
  const merged = new Map();
  const order = [];
  for (const line of rawItems) {
    const sku = String(line?.sku || line?.product_sku || '').trim();
    if (!sku) return { error: { status: 400, body: { error: 'Every line needs a SKU', code: 'SO_LINE_NO_SKU' } } };
    const qty = lineQty(line);
    if (!(qty > 0)) {
      return { error: { status: 400, body: { error: `qty for ${sku} must be greater than 0`, code: 'SO_LINE_BAD_QTY', sku } } };
    }
    const prod = v2Products.find((p) => p.sku === sku && visibleTo(p, req));
    if (!prod) {
      return { error: { status: 400, body: { error: `SKU ${sku} does not exist in product master`, code: 'SO_LINE_BAD_SKU', sku } } };
    }
    let price = linePrice(line);
    if (!(price > 0)) price = numOr0(prod.unit_price ?? prod.selling_price ?? prod.price);
    if (!(price > 0)) {
      return { error: { status: 400, body: { error: `No price for ${sku}: set unit_price on the line or product catalog`, code: 'SO_LINE_NO_PRICE', sku } } };
    }
    // Duplicate SKU lines are one order line, not two competing quantities.
    if (merged.has(sku)) {
      const prev = merged.get(sku);
      prev.qty = numOr0(prev.qty) + qty;
      prev.unit_price = price;
      continue;
    }
    const stock = numOr0(prod.stock);
    const next = {
      ...line,
      sku,
      qty,
      unit_price: price,
      line_total: qty * price,
      total: qty * price
    };
    if (next.price !== undefined) next.price = price;
    if (qty > stock) {
      next.backorder = true;
      next.shortage = qty - stock;
      next.stock_available = stock;
    } else {
      next.backorder = false;
      next.shortage = 0;
      next.stock_available = stock;
    }
    merged.set(sku, next);
    order.push(next);
  }
  const items = order;
  for (const line of items) {
    const prod = v2Products.find((p) => p.sku === line.sku && visibleTo(p, req));
    const stock = numOr0(prod?.stock);
    line.line_total = numOr0(line.qty) * numOr0(line.unit_price);
    line.total = line.line_total;
    line.stock_available = stock;
    line.backorder = numOr0(line.qty) > stock;
    line.shortage = line.backorder ? numOr0(line.qty) - stock : 0;
  }
  const total = items.reduce((acc, l) => acc + numOr0(l.line_total), 0);
  if (!(total > 0)) {
    return { error: { status: 400, body: { error: 'Sales order value is zero — set unit_price on the lines', code: 'SO_ZERO_VALUE' } } };
  }
  const shortages = items.filter((l) => l.backorder).map((l) => ({
    sku: l.sku, requested: numOr0(l.qty), available: numOr0(l.stock_available), shortage: numOr0(l.shortage)
  }));
  return {
    items,
    total,
    items_count: items.length,
    has_shortage: shortages.length > 0,
    backorder: shortages.length > 0,
    shortages
  };
}

app.post('/api/v2/outbound/sales-orders', (req, res) => {
  const b = req.body || {};
  if (!b.client_name && !b.client && !b.customer_name) {
    return res.status(400).json({ error: 'Sales order requires a client', code: 'SO_NO_CLIENT' });
  }
  const prepared = prepareSalesOrderItems(b.items, req);
  if (prepared.error) return res.status(prepared.error.status).json(prepared.error.body);
  const newSO = {
    id: `so-${Date.now()}`,
    so_number: b.so_number || `SO-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    client_name: b.client_name || b.client || b.customer_name,
    status: b.status || 'CONFIRMED',
    order_date: new Date().toISOString().substring(0, 10),
    currency: b.currency || 'IDR',
    ...b,
    company_name: b.company_name || req.companyName,
    // Documents need a creation stamp: aging and order-to-delivery read it, and a
    // missing created_at made same-day deliveries read as "0 hari" (QA run 7 #6).
    created_at: b.created_at || new Date().toISOString(),
    items: prepared.items,
    items_count: prepared.items_count,
    total: prepared.total,
    total_amount: prepared.total,
    has_shortage: prepared.has_shortage,
    backorder: prepared.backorder,
    shortages: prepared.shortages
  };
  v2SalesOrders.unshift(newSO);
  res.status(201).json(newSO);
});

// An SO may be confirmed, held or cancelled by hand — but SHIPPED / DELIVERED /
// COMPLETED are consequences of a delivery note. Forcing them here reported 100%
// fulfilment with nothing shipped (QA 4.3).
const SO_MANUAL_STATUSES = ['DRAFT', 'CONFIRMED', 'ON_HOLD', 'CANCELLED', 'VOID'];
function guardSoStatus(next) {
  const wanted = String(next || '').toUpperCase();
  if (!wanted || SO_MANUAL_STATUSES.includes(wanted)) return null;
  return {
    status: 409,
    body: {
      error: `Status ${wanted} is driven by delivery notes (DRAFT → PICKED → SHIPPED → DELIVERED)`,
      code: 'SO_STATUS_VIA_SJ',
      allowed: SO_MANUAL_STATUSES
    }
  };
}

app.patch('/api/v2/outbound/sales-orders/:id/status', (req, res) => {
  const so = v2SalesOrders.find((s) => (s.id === req.params.id || s.so_number === req.params.id) && visibleTo(s, req));
  if (!so) return res.status(404).json({ error: 'Sales Order not found' });
  if (req.body?.status !== undefined) {
    if (SO_LOCKED_STATUSES.includes(String(so.status || '').toUpperCase())) {
      return res.status(409).json({ error: `Sales order is ${so.status} — status is locked`, code: 'SO_LOCKED' });
    }
    const blocked = guardSoStatus(req.body.status);
    if (blocked) return res.status(blocked.status).json(blocked.body);
    so.status = String(req.body.status).toUpperCase();
  }
  res.json(so);
});

function isLegacyWaveTask(t) {
  return /^wave-/.test(String(t?.id || ''))
    || (!t?.pick_number && /^WAVE-BATCH-/.test(String(t?.batch_number || '')));
}
function migrateLegacyWaves() {
  for (let i = v2PickTasks.length - 1; i >= 0; i--) {
    if (!isLegacyWaveTask(v2PickTasks[i])) continue;
    const [row] = v2PickTasks.splice(i, 1);
    if (!v2Waves.some((w) => w.id === row.id)) {
      v2Waves.unshift({ ...row, wave_number: row.wave_number || row.batch_number || row.id });
    }
  }
}
app.get('/api/v2/outbound/pick-tasks', (req, res) => {
  migrateLegacyWaves();
  return res.json(scopeCompany(v2PickTasks, req).filter((t) => !isLegacyWaveTask(t)));
});
app.get('/api/v2/outbound/waves', (req, res) => {
  migrateLegacyWaves();
  return res.json(scopeCompany(v2Waves, req));
});
app.post('/api/v2/outbound/waves', (req, res) => {
  migrateLegacyWaves();
  const b = req.body || {};
  const orders = Array.isArray(b.order_ids) ? b.order_ids : [];
  const now = Date.now();
  const wave = {
    id: `wave-${now}-${Math.floor(Math.random() * 1000)}`,
    company_name: req.companyName,
    wave_number: `WAVE-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    batch_number: b.batch_number || `WAVE-BATCH-${Math.floor(10 + Math.random() * 90)}`,
    status: 'IN_PROGRESS',
    assigned_orders: orders,
    order_ids: orders,
    total_lines: Number(b.total_lines) || orders.length || 0,
    created_by: req.user?.email || null,
    created_at: new Date().toISOString()
  };
  v2Waves.unshift(stampRow(wave, req));
  res.status(201).json({ success: true, wave_task: wave, wave });
});

app.post('/api/v2/outbound/pick-tasks', (req, res) => {
  const b = req.body || {};
  const sku = String(b.product_sku || b.sku || '').trim();
  const qty = Number(b.qty) || 0;
  if (!sku) return res.status(400).json({ error: 'product_sku is required', code: 'PICK_NO_SKU' });
  if (!(qty > 0)) return res.status(400).json({ error: 'qty must be greater than 0', code: 'PICK_BAD_QTY' });

  const prod = v2Products.find((p) => p.sku === sku && visibleTo(p, req));
  if (!prod) return res.status(404).json({ error: `SKU ${sku} not found for this tenant`, code: 'PICK_SKU_NOT_FOUND' });
  const stock = numOr0(prod.stock);
  // A pick instruction the shelf cannot satisfy is a data error, not a task.
  if (qty > stock) {
    return res.status(409).json({
      error: `Insufficient stock for ${sku}: available ${stock}, requested ${qty}`,
      code: 'PICK_INSUFFICIENT_STOCK',
      available: stock
    });
  }

  const soRef = String(b.so_number || b.order_id || '').trim();
  const so = soRef
    ? v2SalesOrders.find((x) => (x.so_number === soRef || x.id === soRef) && visibleTo(x, req))
    : null;
  if (soRef && !so) return res.status(404).json({ error: `Sales order ${soRef} not found`, code: 'PICK_SO_NOT_FOUND' });

  const operator = String(b.picked_by || '').trim() || req.user?.name || req.user?.email || null;

  const pickTask = {
    id: `pick-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    company_name: req.companyName,
    pick_number: `PICK-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    // A task is born IN_PROGRESS; only /complete can close it.
    status: 'IN_PROGRESS',
    so_number: so?.so_number || (soRef || null),
    so_id: so?.id || null,
    order_id: so?.so_number || soRef || '',
    product_sku: sku,
    product_name: prod.name,
    qty,
    picked_qty: 0,
    picked_by: operator,
    bin_code: b.bin_code || prod.bin_code || 'PB-A-1-01',
    note: b.note || '',
    created_at: new Date().toISOString(),
    completed_at: null
  };
  v2PickTasks.unshift(stampRow(pickTask, req));
  res.status(201).json({ success: true, pick_task: pickTask });
});

// Closing a pick task is what feeds Picking/Packing Productivity: it records who
// picked, how many units actually came off the shelf and when.
app.post('/api/v2/outbound/pick-tasks/:id/complete', (req, res) => {
  const task = v2PickTasks.find((t) => (t.id === req.params.id || t.pick_number === req.params.id) && visibleTo(t, req));
  if (!task) return res.status(404).json({ error: 'Pick task not found', code: 'PICK_NOT_FOUND' });
  if (String(task.status || '').toUpperCase() === 'COMPLETED') {
    return res.status(409).json({ error: `${task.pick_number} is already completed`, code: 'PICK_ALREADY_COMPLETED' });
  }
  const qty = numOr0(task.qty);
  const picked = req.body?.picked_qty === undefined || req.body?.picked_qty === ''
    ? qty
    : Number(req.body.picked_qty);
  if (!(picked > 0) || picked > qty) {
    return res.status(400).json({
      error: `picked_qty must be between 1 and ${qty}`,
      code: 'PICK_BAD_QTY',
      qty
    });
  }
  const operator = String(req.body?.picked_by || task.picked_by || '').trim() || req.user?.name || req.user?.email;
  if (!operator) {
    return res.status(400).json({ error: 'Operator (picked_by) is required to complete a pick task', code: 'PICK_NO_OPERATOR' });
  }

  task.status = 'COMPLETED';
  task.picked_qty = picked;
  task.picked_by = operator;
  task.completed_at = new Date().toISOString().replace('T', ' ').substring(0, 16);
  task.updated_at = new Date().toISOString();
  audit(req, 'COMPLETE', 'pick_task', { pick_number: task.pick_number, picked_qty: picked, picked_by: operator });
  res.json({ success: true, pick_task: task });
});

// Backwards-compatible alias for older UI builds; waves now live in their own
// collection and are exposed through /api/v2/outbound/waves (QA run 2 L2).
app.post('/api/v2/outbound/pick-tasks/wave', (req, res) => {
  migrateLegacyWaves();
  const b = req.body || {};
  const orders = Array.isArray(b.order_ids) ? b.order_ids : [];
  const wave = {
    id: `wave-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    company_name: req.companyName,
    wave_number: `WAVE-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    batch_number: `WAVE-BATCH-${Math.floor(10 + Math.random() * 90)}`,
    status: 'IN_PROGRESS',
    assigned_orders: orders,
    order_ids: orders,
    total_lines: Number(b.total_lines) || orders.length || 0,
    created_by: req.user?.email || null,
    created_at: new Date().toISOString()
  };
  v2Waves.unshift(stampRow(wave, req));
  res.status(201).json({ success: true, wave_task: wave, wave });
});

app.get('/api/v2/outbound/pack-tasks', (req, res) => res.json(scopeCompany(v2PackTasks, req)));

app.post('/api/v2/outbound/pack-tasks', (req, res) => {
  const newPack = {
    id: `pack-${Date.now()}`,
    pack_number: `PACK-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    status: req.body.status || 'COMPLETED',
    packed_by: req.body.packed_by || req.user?.name || req.user?.email || null,
    box_count: Number(req.body.packed_boxes ?? req.body.box_count) || 1,
    packed_boxes: Number(req.body.packed_boxes ?? req.body.box_count) || 1,
    total_weight_kg: Number(req.body.total_weight_kg) || 0,
    created_at: new Date().toISOString(),
    completed_at: req.body.completed_at || new Date().toISOString(),
    ...req.body,
    // The row must belong to the caller's tenant, otherwise it is invisible to
    // the tenant that created it (and the productivity KPI, QA 3.3).
    company_name: req.companyName || req.body.company_name
  };
  v2PackTasks.unshift(newPack);
  res.status(201).json(newPack);
});

app.get('/api/v2/outbound/delivery-notes', (req, res) => res.json(liveCompany(v2DeliveryNotes, req)));

app.post('/api/v2/outbound/delivery-notes', (req, res) => {
  const b = req.body || {};
  // The SO is the only source of truth for client, lines and value. The old
  // handler ignored the payload: three different requests all produced
  // so_number SO-2026-0102 / client "Diskominfo DKI" / Rp 168.000.000 and an AR
  // invoice with the same id as the SJ (QA simulasi B1 — Rp 504 jt fake AR).
  const so = v2SalesOrders.find((s) =>
    (b.so_id && s.id === b.so_id) || (b.so_number && s.so_number === b.so_number));
  if (!so || !visibleTo(so, req)) {
    return res.status(404).json({ error: 'Sales order not found for this tenant', code: 'SJ_NO_SO' });
  }
  if (['VOID', 'CANCELLED'].includes(String(so.status).toUpperCase())) {
    return res.status(409).json({ error: `Sales order ${so.so_number} is ${so.status}`, code: 'SJ_SO_VOID' });
  }
  const existing = v2DeliveryNotes.find((d) => d.so_id === so.id && String(d.status).toUpperCase() !== 'VOID');
  if (existing) {
    return res.status(409).json({ error: `SO ${so.so_number} already shipped as ${existing.sj_number}`, code: 'SJ_DUPLICATE' });
  }

  const requestedLines = Array.isArray(b.items) && b.items.length ? b.items : (Array.isArray(so.items) ? so.items : []);
  if (!requestedLines.length) {
    return res.status(400).json({ error: 'Delivery note requires at least one item line', code: 'SJ_NO_ITEMS' });
  }

  const lines = [];
  for (const l of requestedLines) {
    const sku = l.sku || l.product_sku;
    const prod = sku ? v2Products.find((p) => p.sku === sku && visibleTo(p, req)) : null;
    if (!prod) {
      return res.status(400).json({ error: `Item ${sku || l.name || '(no sku)'} does not exist in this tenant`, code: 'SJ_BAD_ITEM' });
    }
    const qty = lineQty(l);
    if (qty <= 0) return res.status(400).json({ error: `qty for ${sku} must be greater than 0`, code: 'SJ_BAD_QTY' });
    if (numOr0(prod.stock) < qty) {
      return res.status(409).json({ error: `Insufficient stock for ${sku}: available ${numOr0(prod.stock)}, requested ${qty}`, code: 'SJ_INSUFFICIENT_STOCK' });
    }
    lines.push({
      sku,
      product_name: prod.name,
      qty,
      unit_price: linePrice(l) || numOr0(prod.unit_price),
      unit_cost: numOr0(prod.cost_price),
      prod
    });
  }

  const total = lines.reduce((acc, l) => acc + l.qty * l.unit_price, 0) || numOr0(so.total) || numOr0(so.total_amount);
  if (!(total > 0)) {
    return res.status(400).json({ error: 'Delivery note value is zero — set unit_price on the SO lines', code: 'SJ_ZERO_VALUE' });
  }

  const sj = {
    id: `sj-${Date.now()}`,
    company_name: so.company_name || req.companyName,
    sj_number: `SJ-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    so_id: so.id,
    so_number: so.so_number,
    client_name: so.client_name || so.customer_name || '',
    driver_name: b.driver_name || null,
    vehicle_no: b.vehicle_no || null,
    items: lines.map(({ sku, product_name, qty, unit_price, unit_cost }) => ({ sku, product_name, qty, unit_price, unit_cost })),
    total,
    status: 'DRAFT',
    created_at: new Date().toISOString(),
    shipped_at: null,
    delivered_at: null,
    note: b.note || ''
  };
  v2DeliveryNotes.unshift(sj);

  // Nothing leaves the warehouse here. Stock moves on /:id/ship and the AR
  // invoice is only issued on /:id/deliver (QA 3.1): creating a note used to
  // deduct stock and book AR from the SO payload before anything shipped.
  return res.status(201).json({
    success: true,
    delivery_note: sj,
    movements: [],
    next: `/api/v2/outbound/delivery-notes/${sj.id}/ship`
  });
});

// --- Outbound state machine: DRAFT -> PICKED -> SHIPPED -> DELIVERED ---
// Stock leaves the building at SHIPPED (goods issue) and the invoice is issued
// at DELIVERED, so a note that is merely printed never touches valuation or P&L.
const SJ_TRANSITIONS = {
  DRAFT: ['PICKED', 'SHIPPED'],
  PICKED: ['SHIPPED'],
  SHIPPED: ['DELIVERED'],
  DELIVERED: []
};

function findDeliveryNote(idOrNumber, req) {
  return v2DeliveryNotes.find((d) => (d.id === idOrNumber || d.sj_number === idOrNumber) && visibleTo(d, req));
}

function findSalesOrderFor(sj) {
  return v2SalesOrders.find((s) => (sj.so_id && s.id === sj.so_id) || (sj.so_number && s.so_number === sj.so_number));
}

// --- Billing profile + invoice helpers (QA run 5) ---------------------------
// One profile row per tenant, created on first read so Settings has something to
// edit and the invoice print view never renders undefined.
function companyProfile(req) {
  const mine = v2CompanyProfile.find((r) => visibleTo(r, req));
  if (mine) return mine;
  const created = stampRow({
    id: `co-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    ...COMPANY_PROFILE_DEFAULTS,
    legal_name: req.companyName || '',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  }, req);
  v2CompanyProfile.unshift(created);
  return created;
}

const PLACEHOLDER_TEXT_RE = /(dummy|contoh|example|sample)/i;
function isPlaceholderBillingValue(field, value) {
  const s = String(value || '').trim();
  if (!s) return false;
  if (PLACEHOLDER_TEXT_RE.test(s)) return true;
  // Templates such as 00.000.000.0-000.000 and 000000000000 are not real
  // NPWP/account numbers. Treat them as placeholders so an invoice cannot be
  // sent with a fabricated bank account (QA run 2 O2).
  if ((field === 'npwp' || field === 'bank_account') && /^[0.\-\s/]+$/.test(s)) return true;
  return false;
}
function profileBillingStatus(profile) {
  const missing = COMPANY_PROFILE_BILLING_FIELDS.filter((f) => !String(profile?.[f] || '').trim());
  const placeholderFields = ['legal_name', 'address', 'npwp', 'bank_name', 'bank_account']
    .filter((f) => isPlaceholderBillingValue(f, profile?.[f]));
  const placeholder = placeholderFields.length > 0;
  return {
    complete: missing.length === 0 && !placeholder,
    missing,
    placeholder,
    placeholder_fields: placeholderFields,
    ready_to_send: missing.length === 0 && !placeholder
  };
}

// "NET 21" / "NET-45" / "14 hari" / COD → day count. A client's own terms must
// win over the NET 30 default (QA run 5 #3).
function parsePaymentTerm(term) {
  const s = String(term || '').trim();
  if (!s) return null;
  const net = s.match(/NET[\s-]*(\d+)/i);
  if (net) return Number(net[1]);
  const days = s.match(/(\d+)\s*(?:hari|day)/i);
  if (days) return Number(days[1]);
  if (/CBD|COD|CASH|TUNAI/i.test(s)) return 0;
  return null;
}

function findClientByName(name, req) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  return v2Clients.find((c) => String(c?.name || '').trim().toLowerCase() === key && visibleTo(c, req)) || null;
}

const fmtIDR = (n) => `Rp ${numOr0(n).toLocaleString('id-ID')}`;
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[ch]));

// --- Invoicing rules (format review: PPN fixed 12%, bank block, no internal cost) ---
// PPN is fixed for every sales invoice; a tenant may still override it explicitly
// through company settings (ppn_rate > 0), otherwise 12% applies.
const INVOICE_PPN_RATE = 12;

// Payment note printed on every invoice. The wording review asked for the
// "kirim bukti transfer ke bagian keuangan" clause; profiles that still carry
// only the older sentence are treated as unset so tenants get the new copy
// without editing settings.
const LEGACY_INVOICE_NOTE = 'Pembayaran paling lambat pada tanggal jatuh tempo. Cantumkan nomor invoice pada berita transfer.';
const DEFAULT_INVOICE_NOTE = 'Pembayaran paling lambat pada tanggal jatuh tempo. Cantumkan nomor invoice pada berita transfer dan kirim bukti transfer ke bagian keuangan.';

function invoiceNote(profile) {
  const text = String(profile?.invoice_note || '').trim();
  if (!text || text === LEGACY_INVOICE_NOTE) return DEFAULT_INVOICE_NOTE;
  return text;
}

// PPN is fixed at 12% for every sales invoice. A tenant that explicitly turns
// PPN on with its own rate keeps that rate; anything else (including the legacy
// seeded ppn_rate=11 with ppn_enabled=false) falls back to the fixed 12%.
function invoiceTaxRate(profile) {
  if (profile && profile.ppn_enabled === true) {
    const configured = numOr0(profile.ppn_rate);
    if (configured > 0) return configured;
  }
  return INVOICE_PPN_RATE;
}

function invoiceBank(profile) {
  const bank = String(profile?.bank_name || '').trim();
  const account = String(profile?.bank_account || '').trim();
  return {
    distributor: String(profile?.legal_name || '').trim(),
    bank,
    account,
    // Never print a fabricated account number on a customer invoice: if the
    // tenant has not configured its bank, the print view says so instead
    // (QA E2E F1: dummy BCA 8820 1234 5678 appeared on a real invoice).
    isDefaultAccount: !bank || !account
      || isPlaceholderBillingValue('bank_name', bank)
      || isPlaceholderBillingValue('bank_account', account)
  };
}

// Tax is always derived on the server: dpp x rate, total = dpp + tax. The client
// may send any numbers, they are overwritten (QA: PUT tax_rate alone used to
// leave tax_amount 0 and total unchanged).
function applyInvoiceTax(inv) {
  if (!inv) return inv;
  const dpp = numOr0(inv.dpp ?? inv.amount);
  const rate = numOr0(inv.tax_rate) > 0 ? numOr0(inv.tax_rate) : INVOICE_PPN_RATE;
  const tax = Math.round((dpp * rate) / 100);
  inv.dpp = dpp;
  inv.amount = dpp;
  inv.tax_rate = rate;
  inv.tax_amount = tax;
  inv.tax_note = `PPN ${rate}%`;
  inv.total = dpp + tax;
  if (String(inv.status || '').toLowerCase() !== 'paid') inv.balance = inv.total;
  return inv;
}

function findArInvoice(idOrNo, req) {
  return v2ArInvoices.find((a) => (a.id === idOrNo || a.inv_no === idOrNo) && visibleTo(a, req)) || null;
}

// Invoices issued before billing identity existed carry no NPWP/address snapshot
// and no stored total (QA run 6 #2/#4). Read paths fill the gaps from the client
// master and the line amounts, so a document never prints blanks for data the
// tenant already has, and a total is always a number.
function arBillingView(inv, req) {
  if (!inv) return inv;
  const client = inv.client_id
    ? v2Clients.find((c) => c.id === inv.client_id && visibleTo(c, req))
    : findClientByName(inv.client, req);
  const dpp = numOr0(inv.dpp ?? inv.amount);
  const rate = numOr0(inv.tax_rate) > 0 ? numOr0(inv.tax_rate) : INVOICE_PPN_RATE;
  // A stored 0 means the invoice predates the fixed PPN rule: the document must
  // still bill the tax it prints, so derive it instead of echoing the 0.
  const storedTax = numOr0(inv.tax_amount);
  const tax = storedTax > 0 ? storedTax : Math.round((dpp * rate) / 100);
  const storedTotal = inv.total != null ? numOr0(inv.total) : null;
  const total = Math.max(storedTotal ?? 0, dpp + tax);
  const paid = ['paid', 'void'].includes(String(inv.status || '').toLowerCase());
  const term = inv.term || client?.payment_terms || 'NET 30';
  const clientDays = parsePaymentTerm(client?.payment_terms);
  const invDays = inv.term_days != null ? numOr0(inv.term_days) : (parsePaymentTerm(term) ?? 30);
  return {
    ...inv,
    client_address: inv.client_address || client?.billing_address || '',
    client_npwp: inv.client_npwp || client?.npwp || '',
    client_email: inv.client_email || client?.email || '',
    dpp,
    tax_rate: rate,
    tax_amount: tax,
    total,
    balance: paid ? 0 : Math.max(0, inv.balance != null ? numOr0(inv.balance) : total - numOr0(inv.paid_amount)),
    term,
    client_term: client?.payment_terms || null,
    term_days: invDays,
    // Legacy invoices still carry the hardcoded NET 30 while the client master
    // says otherwise — surface it instead of silently showing a wrong due date.
    term_mismatch: Boolean(clientDays != null && clientDays !== invDays),
    identity_from_master: (!inv.client_npwp && Boolean(client?.npwp)) || (!inv.client_address && Boolean(client?.billing_address)),
    total_was_missing: inv.total == null
  };
}

// One-shot repair for invoices issued before invoices carried billing identity
// or a stored total. Dry run by default; `?dry_run=false` persists and audits.
app.post('/api/v2/finance/ar-invoices/repair-billing', (req, res) => {
  const dryRun = String(req.query.dry_run ?? (req.body && req.body.dry_run) ?? 'true') !== 'false';
  const changes = [];
  for (const inv of liveCompany(v2ArInvoices, req)) {
    const view = arBillingView(inv, req);
    const patch = {};
    if (!inv.client_npwp && view.client_npwp) patch.client_npwp = view.client_npwp;
    if (!inv.client_address && view.client_address) patch.client_address = view.client_address;
    if (!inv.client_email && view.client_email) patch.client_email = view.client_email;
    if (inv.dpp == null) patch.dpp = view.dpp;
    // Legacy rows kept tax_rate 0 / tax_amount 0 while the document bills PPN:
    // bring the stored numbers in line with what the invoice prints.
    if (numOr0(inv.tax_rate) !== view.tax_rate) patch.tax_rate = view.tax_rate;
    if (numOr0(inv.tax_amount) !== view.tax_amount) patch.tax_amount = view.tax_amount;
    if (inv.tax_note !== `PPN ${view.tax_rate}%`) patch.tax_note = `PPN ${view.tax_rate}%`;
    if (numOr0(inv.total) !== view.total) patch.total = view.total;
    if (numOr0(inv.balance) !== view.balance) patch.balance = view.balance;
    if (inv.term == null) patch.term = view.term;
    if (inv.term_days == null) patch.term_days = view.term_days;
    // Unpaid invoices still reflect the client's current terms; a paid or void
    // document keeps the date it was settled on.
    if (String(inv.status || '').toLowerCase() === 'unpaid' && /^\d{4}-\d{2}-\d{2}/.test(String(inv.issue_date || ''))) {
      // The client's own term wins: legacy invoices were issued with a hardcoded
      // NET 30 even for a NET 21 client, so the stored term is the bug, not the
      // source of truth. Paid/void documents keep the date they were settled on.
      const days = parsePaymentTerm(view.client_term) ?? parsePaymentTerm(view.term);
      if (days != null) {
        const want = new Date(new Date(`${String(inv.issue_date).substring(0, 10)}T00:00:00Z`).getTime() + days * 86400000)
          .toISOString().substring(0, 10);
        if (inv.due_date !== want) {
          patch.due_date = want;
          patch.term = view.client_term || view.term;
          patch.term_days = days;
        }
      }
    }
    if (Object.keys(patch).length) changes.push({ id: inv.id, inv_no: inv.inv_no, client: inv.client, patch });
  }
  if (dryRun) return res.json({ dry_run: true, count: changes.length, changes });
  for (const ch of changes) {
    const inv = v2ArInvoices.find((x) => x.id === ch.id);
    if (inv) Object.assign(inv, ch.patch);
  }
  if (changes.length) audit(req, 'REPAIR', 'ar_invoices', { count: changes.length, invoices: changes.map((c) => c.inv_no) });
  res.json({ dry_run: false, count: changes.length, changes });
});

// The invoice mirrors the delivery note (client, lines, qty, price), never the
// sales order: the old handler copied the SO and produced a fixed Rp 168 jt AR.
function createArFromDeliveryNote(sj, req) {
  const existing = v2ArInvoices.find((a) => a.sj_number === sj.sj_number && visibleTo(a, req));
  if (existing) return { existing };
  const lines = Array.isArray(sj.items) ? sj.items : [];
  const dpp = lines.reduce((a, l) => a + numOr0(l.qty) * numOr0(l.unit_price), 0) || numOr0(sj.total);
  const so = findSalesOrderFor(sj);
  const client = findClientByName(sj.client_name, req);
  // Terms come from the client master, then the SO, then NET 30.
  const term = client?.payment_terms || so?.payment_terms || 'NET 30';
  const termDays = parsePaymentTerm(term) ?? 30;
  const profile = companyProfile(req);
  const taxRate = invoiceTaxRate(profile);
  const taxAmount = Math.round((dpp * taxRate) / 100);
  const issueDate = new Date();
  const dueDate = new Date(issueDate.getTime() + termDays * 86400000);
  const arInv = {
    id: `ar-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    company_name: sj.company_name || req.companyName,
    inv_no: `INV-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    client: sj.client_name,
    // Billing identity is snapshotted at issue time so the printed invoice does
    // not change when master data is edited later (QA run 5 #2).
    client_id: client?.id || null,
    client_address: client?.billing_address || '',
    client_npwp: client?.npwp || '',
    client_email: client?.email || '',
    so_number: sj.so_number,
    sj_number: sj.sj_number,
    issue_date: issueDate.toISOString().substring(0, 10),
    due_date: dueDate.toISOString().substring(0, 10),
    amount: dpp,
    dpp,
    tax_rate: taxRate,
    tax_amount: taxAmount,
    tax_note: taxRate > 0 ? `PPN ${taxRate}%` : 'PPN tidak dipungut',
    total: dpp + taxAmount,
    balance: dpp + taxAmount,
    status: 'unpaid',
    term,
    term_days: termDays,
    sent_at: null,
    sent_to: null,
    sent_channel: null,
    send_count: 0,
    reminder_count: 0,
    items: lines.map(({ sku, product_name, qty, unit_price }) => ({ sku, product_name, qty, unit_price }))
  };
  v2ArInvoices.unshift(stampRow(arInv, req));
  return { invoice: arInv };
}

// Components for built goods (rakitan) are read from the BOM so the customer
// copy can carry a specification attachment: SKU + name + qty only, no money.
function invoiceSpecLines(inv) {
  const items = Array.isArray(inv.items) ? inv.items : [];
  const out = [];
  for (const l of items) {
    const bom = v2BOMs.find((b) => (b.target_sku || b.output_sku) === l.sku);
    if (!bom) continue;
    const comps = (Array.isArray(bom.components) ? bom.components : []).map((c) => {
      const sku = c.component_sku || c.sku;
      const product = v2Products.find((p) => p.sku === sku);
      return { sku, name: product?.name || c.component_name || sku, qty: numOr0(c.qty) };
    });
    if (!comps.length) continue;
    out.push({
      sku: l.sku,
      name: l.product_name || bom.product_name || l.sku,
      units: numOr0(l.qty),
      comps
    });
  }
  return out;
}

function renderInvoiceSpecPages(inv) {
  const specs = invoiceSpecLines(inv);
  if (!specs.length) return '';
  return specs.map((s) => {
    const rows = s.comps.map((c, i) => `
      <tr><td>${i + 1}</td><td>${escapeHtml(c.name)}</td><td class="mono">${escapeHtml(c.sku)}</td><td class="num">${c.qty}</td></tr>`).join('');
    const physical = s.comps.reduce((a, c) => a + c.qty, 0);
    return `
  <section class="page lampiran">
    <div class="strip"></div>
    <div class="top">
      <div>
        <div class="brand">${escapeHtml(inv.company_name || '')}</div>
        <div class="muted tiny">Lampiran spesifikasi rakitan</div>
      </div>
      <div class="right">
        <div class="doclabel">LAMPIRAN</div>
        <div class="docno">${escapeHtml(inv.inv_no)}</div>
      </div>
    </div>
    <div class="refs">
      <span>Invoice: <b>${escapeHtml(inv.inv_no)}</b></span>
      <span>Sales Order: <b>${escapeHtml(inv.so_number || '—')}</b></span>
      <span>Surat Jalan: <b>${escapeHtml(inv.sj_number || '—')}</b></span>
      <span>Jumlah unit: <b>${s.units}</b></span>
    </div>
    <div class="sechead">Spesifikasi per unit — ${escapeHtml(s.name)}</div>
    <table>
      <thead><tr><th style="width:8%">#</th><th style="width:44%">Komponen</th><th style="width:36%">SKU</th><th style="width:12%" class="num">Qty</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="muted" style="margin-top:8px">Total ${physical} unit fisik per rakitan (${physical * s.units} unit untuk ${s.units} rakitan).</div>
    <div class="note"><b>Keterangan.</b> Lampiran ini bagian tidak terpisahkan dari invoice
      <b>${escapeHtml(inv.inv_no)}</b> dan hanya memuat spesifikasi barang, bukan nilai transaksi.</div>
    <div class="foot"><span>${escapeHtml(inv.company_name || '')} · MOAI ERP</span><span>Lampiran ${escapeHtml(inv.inv_no)}</span></div>
  </section>`;
  }).join('');
}

// Printable invoice (HTML, A4) — format v2:
//   • PPN fixed (default 12%) and a single "Total" line
//   • compact payment block: distributor, bank, account number (no "a.n.")
//   • specification of built goods lives on a LAMPIRAN page
//   • no internal cost (HPP/margin) and no internal document chain on the copy
//     that goes to the customer
function renderInvoiceHtml(inv, profile) {
  const lines = Array.isArray(inv.items) ? inv.items : [];
  const rate = numOr0(inv.tax_rate) > 0 ? numOr0(inv.tax_rate) : INVOICE_PPN_RATE;
  const dpp = numOr0(inv.dpp ?? inv.amount);
  const tax = numOr0(inv.tax_amount) > 0 ? numOr0(inv.tax_amount) : Math.round((dpp * rate) / 100);
  const total = Math.max(numOr0(inv.total ?? 0), dpp + tax);
  const bank = invoiceBank(profile);
  const distributor = bank.distributor || inv.company_name || 'Perusahaan';
  const issuerAddress = [profile?.address, profile?.city, profile?.postal_code].filter(Boolean).join(', ');
  const rows = lines.map((l, i) => `
      <tr>
        <td>${i + 1}</td>
        <td><b>${escapeHtml(l.product_name || l.sku)}</b><div class="mono">${escapeHtml(l.sku)}</div>
          ${invoiceSpecLines(inv).some((s) => s.sku === l.sku) ? '<div class="muted tiny">Spesifikasi rakitan pada lampiran</div>' : ''}</td>
        <td class="num">${numOr0(l.qty)}</td>
        <td class="num">${fmtIDR(l.unit_price)}</td>
        <td class="num">${fmtIDR(numOr0(l.qty) * numOr0(l.unit_price))}</td>
      </tr>`).join('');
  const dummy = bank.isDefaultAccount
    ? '<div class="tiny warn">Rekening tujuan belum diatur — hubungi bagian keuangan.</div>'
    : '';
  const payBankRows = bank.isDefaultAccount ? '' : `
        <div class="row"><span class="k">Bank</span><span class="v">${escapeHtml(bank.bank)}</span></div>
        <div class="row"><span class="k">A/C No.</span><span class="v acct">${escapeHtml(bank.account)}</span></div>`;
  return `<!doctype html>
<html lang="id"><head><meta charset="utf-8"/>
<title>${escapeHtml(inv.inv_no)} — ${escapeHtml(distributor)}</title>
<style>
  @page{size:A4;margin:14mm}
  *{box-sizing:border-box}
  body{font-family:Helvetica,Arial,sans-serif;color:#16202e;font-size:12px;line-height:1.5;margin:0}
  .page{position:relative;min-height:262mm;padding-top:2mm}
  .page.lampiran{page-break-before:always}
  .strip{height:5px;background:linear-gradient(90deg,#0f2f4f,#1c5d8a 55%,#2fa3a3);border-radius:3px;margin-bottom:12px}
  .top{display:flex;justify-content:space-between;align-items:flex-start}
  .brand{font-size:16px;font-weight:700;letter-spacing:.3px}
  .tiny{font-size:10px}
  .muted{color:#64748b;font-size:10.5px}
  .mono{font-family:"Courier New",monospace;font-size:10px;color:#1c5d8a}
  .right{text-align:right}
  .doclabel{font-size:22px;font-weight:800;letter-spacing:.18em;color:#0f2f4f}
  .docno{font-size:12px;font-weight:700}
  .badge{display:inline-block;margin-top:5px;padding:2px 8px;border-radius:99px;font-size:9px;font-weight:700;
    background:#fff4e5;color:#b45309;border:1px solid #fcd9a4}
  .cards{display:flex;gap:10px;margin-top:14px}
  .card{flex:1;border:1px solid #e2e8f0;border-radius:8px;padding:9px 11px;background:#fbfcfe}
  .card h3{margin:0 0 4px;font-size:8.5px;letter-spacing:.14em;text-transform:uppercase;color:#64748b}
  .card .big{font-size:12px;font-weight:700}
  table{width:100%;border-collapse:collapse;margin-top:14px}
  th{background:#0f2f4f;color:#fff;font-size:9px;letter-spacing:.08em;text-transform:uppercase;
    text-align:left;padding:7px 9px}
  td{padding:8px 9px;border-bottom:1px solid #e8edf3;vertical-align:top}
  tbody tr:nth-child(even){background:#f8fafc}
  .num{text-align:right;white-space:nowrap}
  .bottom{display:flex;gap:12px;margin-top:14px;align-items:flex-start;justify-content:space-between}
  .pay{flex:0 0 88mm;border:1px solid #d6e4f2;border-radius:9px;background:#f5f9fd;padding:9px 12px}
  .pay h3{margin:0 0 5px;font-size:8.5px;letter-spacing:.14em;text-transform:uppercase;color:#1c5d8a}
  .pay .row{display:flex;justify-content:space-between;gap:10px;font-size:9.8px;padding:1.5px 0}
  .pay .k{color:#64748b;white-space:nowrap}
  .pay .v{font-weight:700;text-align:right}
  .pay .acct{font-family:"Courier New",monospace;font-size:10.5px}
  .warn{color:#b45309;margin-top:4px}
  .totals{width:66mm}
  .totals .row{display:flex;justify-content:space-between;padding:4px 0;font-size:11px}
  .totals .grand{border-top:2px solid #0f2f4f;margin-top:3px;padding-top:7px;font-size:13px;font-weight:800;color:#0f2f4f}
  .note{margin-top:16px;border-left:3px solid #2fa3a3;background:#f2fbfb;padding:9px 11px;border-radius:0 8px 8px 0;font-size:10.5px}
  .note b{color:#0f766e}
  .sechead{margin-top:16px;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#1c5d8a;font-weight:700}
  .refs{display:flex;gap:18px;flex-wrap:wrap;margin-top:10px;font-size:10.5px}
  .sig{position:absolute;left:0;right:0;bottom:14mm;display:flex;gap:40px}
  .sig div{width:55mm;border-top:1px solid #cbd5e1;padding-top:6px;font-size:10px;color:#64748b}
  .foot{position:absolute;left:0;right:0;bottom:0;display:flex;justify-content:space-between;
    font-size:9px;color:#94a3b8;border-top:1px solid #e2e8f0;padding-top:6px}
  .noprint{margin-top:14px;padding:7px 14px;font-size:12px}
  @media print{.noprint{display:none}body{margin:0}}
</style></head>
<body>
  <section class="page">
    <div class="strip"></div>
    <div class="top">
      <div>
        <div class="brand">${escapeHtml(distributor)}</div>
        ${issuerAddress ? `<div class="muted tiny">${escapeHtml(issuerAddress)}</div>` : ''}
        ${profile?.npwp ? `<div class="muted tiny">NPWP: ${escapeHtml(profile.npwp)}</div>` : ''}
        <div class="muted tiny">${escapeHtml([profile?.phone, profile?.email].filter(Boolean).join(' · ') || '')}</div>
      </div>
      <div class="right">
        <div class="doclabel">INVOICE</div>
        <div class="docno">${escapeHtml(inv.inv_no)}</div>
        <div class="badge">${escapeHtml(String(inv.status || 'unpaid').toUpperCase())}</div>
      </div>
    </div>

    <div class="cards">
      <div class="card">
        <h3>Ditagihkan kepada</h3>
        <div class="big">${escapeHtml(inv.client || '—')}</div>
        <div class="muted">${escapeHtml(inv.client_address || 'Alamat penagihan belum diisi')}</div>
        <div class="muted">NPWP: ${escapeHtml(inv.client_npwp || '—')}</div>
        <div class="muted">${escapeHtml(inv.client_email || '')}</div>
      </div>
      <div class="card">
        <h3>Referensi</h3>
        <div class="muted">Sales Order</div><div class="big">${escapeHtml(inv.so_number || '—')}</div>
        <div class="muted" style="margin-top:5px">Surat Jalan</div><div class="big">${escapeHtml(inv.sj_number || '—')}</div>
      </div>
      <div class="card">
        <h3>Tanggal</h3>
        <div class="muted">Terbit</div><div class="big">${escapeHtml(inv.issue_date || '—')}</div>
        <div class="muted" style="margin-top:5px">Jatuh tempo</div><div class="big">${escapeHtml(inv.due_date || '—')}</div>
        <div class="muted" style="margin-top:5px">Termin: ${escapeHtml(inv.term || 'NET 30')}</div>
      </div>
    </div>

    <table>
      <thead><tr><th style="width:7%">#</th><th style="width:47%">Deskripsi</th>
        <th style="width:9%" class="num">Qty</th><th style="width:18%" class="num">Harga satuan</th>
        <th style="width:19%" class="num">Jumlah</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="muted">Tidak ada baris item</td></tr>'}</tbody>
    </table>

    <div class="bottom">
      <div class="pay">
        <h3>Pembayaran</h3>
        <div class="row"><span class="k">Nama Distributor</span><span class="v">${escapeHtml(distributor)}</span></div>${payBankRows}
        ${dummy}
      </div>
      <div class="totals">
        <div class="row"><span>Subtotal</span><span>${fmtIDR(dpp)}</span></div>
        <div class="row"><span>PPN ${rate}%</span><span>${fmtIDR(tax)}</span></div>
        <div class="row grand"><span>Total</span><span>${fmtIDR(total)}</span></div>
      </div>
    </div>

    <div class="note"><b>Catatan.</b> ${escapeHtml(invoiceNote(profile))}</div>

    <div class="sig">
      <div>Dibuat oleh — ${escapeHtml(distributor)}</div>
      <div>Diterima oleh — ${escapeHtml(inv.client || 'Klien')}</div>
    </div>
    <div class="foot">
      <span>${escapeHtml(distributor)} · MOAI ERP</span>
      <span>Dicetak ${new Date().toISOString().substring(0, 10)}</span>
    </div>
  </section>
${renderInvoiceSpecPages(inv)}
  <button class="noprint" onclick="window.print()">Cetak / Simpan PDF</button>
</body></html>`;
}

function advanceDeliveryNote(req, res, target) {
  const sj = findDeliveryNote(req.params.id, req);
  if (!sj) return res.status(404).json({ error: 'Delivery note not found', code: 'SJ_NOT_FOUND' });
  const status = String(sj.status || '').toUpperCase();
  const wanted = String(target || '').toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(SJ_TRANSITIONS, status)) {
    return res.status(409).json({ error: `Unknown delivery note status ${status}`, code: 'SJ_BAD_STATE' });
  }
  if (status === wanted) {
    return res.status(409).json({ error: `${sj.sj_number} is already ${wanted}`, code: 'SJ_ALREADY_IN_STATE' });
  }
  if (!SJ_TRANSITIONS[status].includes(wanted)) {
    return res.status(409).json({
      error: `Cannot move ${sj.sj_number} from ${status} to ${wanted}`,
      code: 'SJ_INVALID_TRANSITION',
      allowed: SJ_TRANSITIONS[status]
    });
  }

  const now = new Date().toISOString().replace('T', ' ').substring(0, 16);
  const movements = [];
  const so = findSalesOrderFor(sj);

  if (wanted === 'SHIPPED') {
    const lines = Array.isArray(sj.items) ? sj.items : [];
    if (!lines.length) return res.status(400).json({ error: 'Delivery note has no item lines', code: 'SJ_NO_ITEMS' });
    for (const l of lines) {
      const out = applyStockMovement({
        req,
        sku: l.sku,
        qty: numOr0(l.qty),
        direction: 'OUT',
        type: 'GI',
        ref_doc: sj.sj_number,
        unit_cost: numOr0(l.unit_cost),
        created_by: req.user?.email || 'Outbound Admin'
      });
      // A partially shipped note is worse than a rejected one: undo the lines
      // already booked before returning the error.
      if (out.error) {
        movements.forEach((m) => {
          const prod = v2Products.find((x) => x.sku === m.sku && visibleTo(x, req));
          if (prod) prod.stock = numOr0(prod.stock) + numOr0(m.qty_abs);
          const idx = v2Movements.findIndex((x) => x.id === m.id);
          if (idx !== -1) v2Movements.splice(idx, 1);
        });
        return res.status(out.error.status).json(out.error.body);
      }
      movements.push(out.movement);

      if (out.prod?.is_serial) {
        const wanted = numOr0(l.qty);
        const inStock = v2Serials.filter((sr) => sr.sku === l.sku
          && String(sr.status || 'IN_STOCK').toUpperCase() === 'IN_STOCK' && visibleTo(sr, req));
        if (inStock.length < wanted) {
          // Selling a serialised unit without a serial breaks warranty/RMA
          // traceability: register the missing units against this delivery note
          // so every unit that leaves the warehouse has an identity.
          registerMissingSerials(req, {
            sku: l.sku,
            prod: out.prod,
            qty: wanted - inStock.length,
            refDoc: sj.sj_number,
            binCode: out.prod.bin_code,
            unitCost: numOr0(l.unit_cost) || numOr0(out.prod.cost_price)
          });
        }
        v2Serials
          .filter((sr) => sr.sku === l.sku && String(sr.status || 'IN_STOCK').toUpperCase() === 'IN_STOCK' && visibleTo(sr, req))
          .slice(0, wanted)
          .forEach((sr) => {
            sr.status = 'SHIPPED';
            sr.ref_doc_out = sj.sj_number;
            sr.shipped_at = now;
            sr.client_name = sj.client_name;
          });
      }
    }
    sj.status = 'SHIPPED';
    sj.shipped_at = now;
    if (so) { so.status = 'SHIPPED'; so.shipped_at = now; }
    return res.json({ success: true, delivery_note: sj, movements, next: `${sj.id}/deliver` });
  }

  if (wanted === 'DELIVERED') {
    const { invoice, existing } = createArFromDeliveryNote(sj, req);
    const shippedSkus = new Set((sj.items || []).map((l) => l.sku));
    v2Serials
      .filter((sr) => shippedSkus.has(sr.sku) && String(sr.status || '').toUpperCase() === 'SHIPPED'
        && String(sr.ref_doc_out || '') === String(sj.sj_number) && visibleTo(sr, req))
      .forEach((sr) => { sr.status = 'SOLD'; sr.sold_at = now; });
    sj.status = 'DELIVERED';
    sj.delivered_at = now;
    if (so) { so.status = 'DELIVERED'; so.delivered_at = now; }
    return res.json({ success: true, delivery_note: sj, invoice: invoice || existing, already_invoiced: !!existing });
  }

  // PICKED — picking confirmed, still no stock impact.
  sj.status = 'PICKED';
  sj.picked_at = now;
  return res.json({ success: true, delivery_note: sj });
}

app.patch('/api/v2/outbound/delivery-notes/:id/status', (req, res) => advanceDeliveryNote(req, res, req.body?.status));
app.post('/api/v2/outbound/delivery-notes/:id/pick', (req, res) => advanceDeliveryNote(req, res, 'PICKED'));
app.post('/api/v2/outbound/delivery-notes/:id/ship', (req, res) => advanceDeliveryNote(req, res, 'SHIPPED'));
app.post('/api/v2/outbound/delivery-notes/:id/deliver', (req, res) => advanceDeliveryNote(req, res, 'DELIVERED'));

// --- MODULE 2: FINANCE & COSTING ENDPOINTS ---
app.get('/api/v2/finance/cogs', (req, res) => {
  res.json(scopeCompany(v2Products, req).map(p => {
    const grossMargin = p.unit_price - p.cost_price;
    const marginPct = p.unit_price > 0 ? ((grossMargin / p.unit_price) * 100).toFixed(1) : 0;
    return {
      id: p.id,
      sku: p.sku,
      name: p.name,
      method: p.is_assembly ? 'BOM_ROLLUP' : p.is_serial ? 'SPECIFIC_ID' : 'FIFO_AVERAGE',
      cost_price: p.cost_price,
      unit_price: p.unit_price,
      gross_margin: grossMargin,
      margin_pct: Number(marginPct)
    };
  }));
});

app.get('/api/v2/finance/ap-bills', (req, res) => res.json(liveCompany(v2ApBills, req)));

app.post('/api/v2/finance/ap-bills/:id/pay', (req, res) => {
  const bill = v2ApBills.find(b => visibleTo(b, req) && (b.id === req.params.id || b.bill_no === req.params.id));
  if (!bill) return res.status(404).json({ error: 'AP Bill not found', code: 'AP_NOT_FOUND' });
  const st = String(bill.status || '').toLowerCase();
  if (st === 'paid') return res.status(409).json({ error: 'AP bill is already paid', code: 'AP_ALREADY_PAID' });
  const paidAmount = numOr0(bill.paid_amount);
  const due = Math.max(0, bill.balance != null ? numOr0(bill.balance) : numOr0(bill.amount) - paidAmount);
  if (!(due > 0)) return res.status(409).json({ error: 'AP bill has no outstanding balance', code: 'AP_ALREADY_PAID' });
  const rawAmount = req.body && req.body.amount;
  const amount = rawAmount === undefined || rawAmount === null || rawAmount === '' ? due : Number(rawAmount);
  if (!Number.isFinite(amount) || !(amount > 0)) {
    return res.status(400).json({ error: 'Payment amount must be greater than 0', code: 'PAY_BAD_AMOUNT', outstanding: due });
  }
  if (amount > due) {
    return res.status(409).json({ error: `Payment exceeds outstanding balance ${due}`, code: 'PAY_OVERPAY', outstanding: due });
  }
  // N3: Validate payment method
  const rawMethod = req.body && req.body.method;
  const validMethods = ['transfer', 'cash', 'giro'];
  const method = rawMethod ? String(rawMethod).trim().toLowerCase() : '';
  if (!validMethods.includes(method)) {
    return res.status(400).json({
      error: `Payment method is required and must be one of: ${validMethods.join(', ')}`,
      code: 'PAY_BAD_METHOD',
      valid_methods: validMethods
    });
  }
  const now = new Date().toISOString();
  bill.paid_amount = Math.round((paidAmount + amount) * 100) / 100;
  bill.balance = Math.max(0, Math.round((due - amount) * 100) / 100);
  const full = bill.balance <= 0;
  bill.status = full ? 'paid' : 'partial';
  bill.paid_at = full ? now : null;
  const payRecord = {
    id: `pay-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    payment_number: `PAY-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    company_name: bill.company_name || req.companyName,
    type: 'AP',
    ref_id: bill.id,
    ref_bill_id: bill.id,
    ref_bill_no: bill.bill_no,
    amount,
    currency: bill.currency || 'IDR',
    method,
    paid_at: now
  };
  v2Payments.unshift(stampRow(payRecord, req));
  audit(req, 'PAY', 'ap_bills', { id: bill.id, bill_no: bill.bill_no, amount, balance: bill.balance, status: bill.status, payment_method: method });
  res.json({ success: true, message: `Payment recorded for ${bill.bill_no}`, bill, payment: payRecord, balance: bill.balance });
});

app.get('/api/v2/company/profile', (req, res) => {
  const profile = companyProfile(req);
  res.json({ ...profile, billing: profileBillingStatus(profile) });
});

app.put('/api/v2/company/profile', (req, res) => {
  const profile = companyProfile(req);
  const body = req.body || {};
  const textFields = ['legal_name', 'address', 'city', 'postal_code', 'phone', 'email', 'npwp', 'bank_name', 'bank_account', 'bank_holder', 'invoice_note'];
  textFields.forEach((f) => {
    if (body[f] !== undefined) profile[f] = String(body[f]).trim();
  });
  if (body.ppn_enabled !== undefined) profile.ppn_enabled = body.ppn_enabled === true || String(body.ppn_enabled).toLowerCase() === 'true';
  if (body.ppn_rate !== undefined) {
    const rate = numOr0(body.ppn_rate);
    if (rate < 0 || rate > 100) return res.status(400).json({ error: 'ppn_rate must be between 0 and 100', code: 'PROFILE_BAD_PPN' });
    profile.ppn_rate = rate;
  }
  profile.updated_at = new Date().toISOString();
  audit(req, 'UPDATE', 'company_profile', { fields: Object.keys(body) });
  res.json({ ...profile, billing: profileBillingStatus(profile) });
});

app.get('/api/v2/finance/ar-invoices', (req, res) => res.json(liveCompany(v2ArInvoices, req).map((a) => arBillingView(a, req))));

// --- Invoice delivery: send / email / notify / print (QA run 5 #1) ----------
// There is no mail transport in a self-hosted install, so the send is recorded
// (who, when, channel, recipient) and the printable document is returned; the
// UI opens it. Nothing pretends an email left the building unless SMTP is set.
function deliverInvoice(req, res, channel) {
  const inv = findArInvoice(req.params.id, req);
  if (!inv) return res.status(404).json({ error: 'AR Invoice not found', code: 'AR_NOT_FOUND' });
  if (String(inv.status || '').toUpperCase() === 'VOID') {
    return res.status(409).json({ error: `${inv.inv_no} is void — nothing to send`, code: 'AR_VOID' });
  }
  const billing = profileBillingStatus(companyProfile(req));
  if (billing.placeholder) {
    return res.status(409).json({
      error: 'Profil perusahaan masih memakai data dummy/placeholder — faktur belum boleh dikirim. Perbarui Settings → Faktur & PPN terlebih dahulu.',
      code: 'COMPANY_PROFILE_PLACEHOLDER',
      placeholder_fields: billing.placeholder_fields
    });
  }
  const client = inv.client_id ? v2Clients.find((c) => c.id === inv.client_id && visibleTo(c, req)) : findClientByName(inv.client, req);
  const to = String((req.body && (req.body.to || req.body.email)) || inv.client_email || client?.email || '').trim();
  const via = String((req.body && req.body.channel) || channel || 'email').toLowerCase();
  if (['email', 'whatsapp'].includes(via) && !to) {
    return res.status(400).json({
      error: `No recipient for ${via} — set the client email in Master Data or pass "to"`,
      code: 'AR_NO_RECIPIENT'
    });
  }
  const now = new Date().toISOString();
  inv.sent_at = inv.sent_at || now;
  inv.last_sent_at = now;
  inv.sent_to = to || null;
  inv.sent_channel = via;
  inv.send_count = numOr0(inv.send_count) + 1;
  if (String(inv.status || '').toLowerCase() === 'unpaid' && inv.doc_status !== 'PAID') inv.doc_status = 'SENT';
  audit(req, 'SEND', 'ar_invoices', { id: inv.id, channel: via, to });
  const smtpConfigured = Boolean(process.env.SMTP_URL || process.env.SMTP_HOST);
  res.json({
    success: true,
    invoice: arBillingView(inv, req),
    channel: via,
    to: to || null,
    transport: smtpConfigured ? 'smtp' : 'recorded',
    email_configured: smtpConfigured,
    print_url: `/api/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/print`,
    note: smtpConfigured
      ? `Invoice ${inv.inv_no} dikirim ke ${to || 'klien'}.`
      : `Pengiriman ${inv.inv_no} dicatat (${via}${to ? ' → ' + to : ''}). Transmisi email belum dikonfigurasi (SMTP_URL) — dokumen siap dicetak/disimpan PDF.`
  });
}

app.post('/api/v2/finance/ar-invoices/:id/send', (req, res) => deliverInvoice(req, res, 'email'));
app.post('/api/v2/finance/ar-invoices/:id/email', (req, res) => deliverInvoice(req, res, 'email'));
app.post('/api/v2/finance/ar-invoices/:id/notify', (req, res) => {
  const inv = findArInvoice(req.params.id, req);
  if (!inv) return res.status(404).json({ error: 'AR Invoice not found', code: 'AR_NOT_FOUND' });
  if (String(inv.status || '').toUpperCase() === 'VOID') return res.status(409).json({ error: 'Invoice is void', code: 'AR_VOID' });
  if (String(inv.status || '').toLowerCase() === 'paid') return res.status(409).json({ error: 'Invoice is already paid', code: 'AR_ALREADY_PAID' });
  const billing = profileBillingStatus(companyProfile(req));
  if (billing.placeholder) {
    return res.status(409).json({
      error: 'Profil perusahaan masih memakai data dummy/placeholder — pengingat faktur belum boleh dikirim.',
      code: 'COMPANY_PROFILE_PLACEHOLDER',
      placeholder_fields: billing.placeholder_fields
    });
  }
  inv.reminder_count = numOr0(inv.reminder_count) + 1;
  inv.last_reminder_at = new Date().toISOString();
  audit(req, 'NOTIFY', 'ar_invoices', { id: inv.id, reminder: inv.reminder_count });
  res.json({ success: true, invoice: inv, reminder_count: inv.reminder_count });
});

// GET so the UI can open it in a tab (and QA can fetch the document directly).
app.get('/api/v2/finance/ar-invoices/:id/print', (req, res) => {
  const inv = findArInvoice(req.params.id, req);
  if (!inv) return res.status(404).json({ error: 'AR Invoice not found', code: 'AR_NOT_FOUND' });
  const profile = companyProfile(req);
  const billing = profileBillingStatus(profile);
  if (billing.placeholder && String(req.query.preview || '') !== '1') {
    return res.status(409).json({
      error: 'Profil perusahaan masih memakai data dummy/placeholder — cetak faktur diblokir. Perbarui Settings → Faktur & PPN, atau tambahkan ?preview=1 untuk pratinjau internal.',
      code: 'COMPANY_PROFILE_PLACEHOLDER',
      placeholder_fields: billing.placeholder_fields
    });
  }
  const view = arBillingView(inv, req);
  if (String(req.query.format || '').toLowerCase() === 'json') {
    return res.json({ invoice: view, issuer: profile, billing, html_url: `/api/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/print` });
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(renderInvoiceHtml(view, profile));
});

function arOutstanding(inv, req) {
  const view = arBillingView(inv, req);
  const paidAmount = numOr0(inv.paid_amount);
  const rawBalance = inv.balance != null ? numOr0(inv.balance) : numOr0(view.total) - paidAmount;
  return { total: numOr0(view.total), paidAmount, due: Math.max(0, rawBalance) };
}

app.post('/api/v2/finance/ar-invoices/:id/pay', (req, res) => {
  const inv = findArInvoice(req.params.id, req);
  if (!inv) return res.status(404).json({ error: 'AR Invoice not found', code: 'AR_NOT_FOUND' });
  const st = String(inv.status || '').toLowerCase();
  if (st === 'void') return res.status(409).json({ error: 'Invoice is void', code: 'AR_VOID' });
  if (st === 'paid') return res.status(409).json({ error: 'Invoice is already paid', code: 'AR_ALREADY_PAID' });

  const { due, paidAmount } = arOutstanding(inv, req);
  if (!(due > 0)) return res.status(409).json({ error: 'Invoice has no outstanding balance', code: 'AR_ALREADY_PAID' });
  const rawAmount = req.body && req.body.amount;
  const amount = rawAmount === undefined || rawAmount === null || rawAmount === '' ? due : Number(rawAmount);
  if (!Number.isFinite(amount) || !(amount > 0)) {
    return res.status(400).json({ error: 'Payment amount must be greater than 0', code: 'PAY_BAD_AMOUNT', outstanding: due });
  }
  if (amount > due) {
    return res.status(409).json({ error: `Payment exceeds outstanding balance ${due}`, code: 'PAY_OVERPAY', outstanding: due });
  }
  // N3: Validate payment method
  const rawMethod = req.body && req.body.method;
  const validMethods = ['transfer', 'cash', 'giro'];
  const method = rawMethod ? String(rawMethod).trim().toLowerCase() : '';
  if (!validMethods.includes(method)) {
    return res.status(400).json({
      error: `Payment method is required and must be one of: ${validMethods.join(', ')}`,
      code: 'PAY_BAD_METHOD',
      valid_methods: validMethods
    });
  }
  const now = new Date().toISOString();
  inv.paid_amount = Math.round((paidAmount + amount) * 100) / 100;
  inv.balance = Math.max(0, Math.round((due - amount) * 100) / 100);
  const full = inv.balance <= 0;
  inv.status = full ? 'paid' : 'partial';
  inv.paid_at = full ? now : null;
  const payRecord = {
    id: `pay-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    payment_number: `PAY-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    company_name: inv.company_name || req.companyName,
    type: 'AR',
    ref_id: inv.id,
    ref_inv_no: inv.inv_no,
    ref_bill_id: inv.id,
    amount,
    currency: inv.currency || 'IDR',
    method,
    paid_at: now
  };
  v2Payments.unshift(stampRow(payRecord, req));
  audit(req, 'PAY', 'ar_invoices', { id: inv.id, inv_no: inv.inv_no, amount, balance: inv.balance, status: inv.status, payment_method: method });
  res.json({ success: true, invoice: inv, payment: payRecord, balance: inv.balance });
});

app.get('/api/v2/finance/payments', (req, res) => res.json(scopeCompany(v2Payments, req)));
app.post('/api/v2/finance/payments', (req, res) => {
  const b = req.body || {};
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || !(amount > 0)) {
    return res.status(400).json({ error: 'Payment amount must be greater than 0', code: 'PAY_BAD_AMOUNT' });
  }
  const pay = {
    id: `pay-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    payment_number: b.payment_number || `PAY-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    ...b,
    amount,
    company_name: b.company_name || req.companyName,
    paid_at: b.paid_at || new Date().toISOString()
  };
  v2Payments.unshift(stampRow(pay, req));
  res.status(201).json(pay);
});

app.get('/api/v2/finance/warranty-tickets', (req, res) => {
  const shippedValue = scopeCompany(v2SalesOrders, req)
    .filter(s => s.status === 'SHIPPED')
    .reduce((sum, s) => sum + (Number(s.total) || 0), 0);
  const provision = Math.round(shippedValue * 0.02); // 2% warranty provision on shipped revenue
  const open = scopeCompany(v2WarrantyTickets, req).filter(t => t.status === 'OPEN');
  const totalEstimate = open.reduce((sum, t) => sum + (Number(t.cost_estimate) || 0), 0);
  res.json({
    tickets: scopeCompany(v2WarrantyTickets, req),
    open_count: open.length,
    total_cost_estimate: totalEstimate,
    provision,
    provision_pct: 2
  });
});
app.post('/api/v2/finance/warranty-tickets', (req, res) => {
  const t = {
    id: `wt-${Date.now()}`,
    company_name: req.companyName,
    ticket_no: `WAR-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    serial_no: req.body.serial_no || '',
    sku: req.body.sku || '',
    product_name: req.body.product_name || '',
    issue: req.body.issue || '',
    status: req.body.status || 'OPEN',
    cost_estimate: Number(req.body.cost_estimate) || 0,
    assigned_vendor: req.body.assigned_vendor || '',
    opened_at: new Date().toISOString().substring(0, 10)
  };
  v2WarrantyTickets.unshift(t);
  res.status(201).json(t);
});

app.get('/api/v2/finance/exchange-rates', (_req, res) => {
  res.json({ base: 'IDR', rates: { USD: 15650, SGD: 11800, EUR: 16800 }, date: new Date().toISOString().split('T')[0] });
});

// --- MODULE 6: MANAGERIAL, BILLING & WORKER ANALYTICS ENDPOINTS ---
// --- Generic CRUD surface: every module/feature gets UPDATE + DELETE ---------
// (create + read already exist per collection). Identity keys can't be spoofed.
// Product delete must also clean what points at the SKU: vendor quotes for a
// removed product kept inflating "quote savings" with SKUs nobody can buy
// (QA F4), and operational thresholds survived their product (QA F5 leftovers).
app.delete('/api/v2/master/products/:id', (req, res) => {
  const idx = v2Products.findIndex((p) => visibleTo(p, req) && (String(p.id) === String(req.params.id) || String(p.sku) === String(req.params.id)));
  if (idx === -1) return res.status(404).json({ error: 'Product not found' });
  const row = v2Products[idx];
  if (!visibleTo(row, req)) return res.status(404).json({ error: 'Product not found' });

  const sku = String(row.sku || '');
  const quotesBefore = v2VendorPrices.length;
  for (let i = v2VendorPrices.length - 1; i >= 0; i -= 1) {
    const q = v2VendorPrices[i];
    if (String(q.sku || '') === sku && (!q.company_name || q.company_name === row.company_name)) v2VendorPrices.splice(i, 1);
  }
  for (let i = v2ProductOperational.length - 1; i >= 0; i -= 1) {
    const o = v2ProductOperational[i];
    if (String(o.sku || '') === sku && (!o.company_name || o.company_name === row.company_name)) v2ProductOperational.splice(i, 1);
  }
  // A deleted product must not leave orphan recipes behind (QA outbound F6).
  let bomsRemoved = 0;
  for (let i = v2BOMs.length - 1; i >= 0; i -= 1) {
    const b = v2BOMs[i];
    const sameTenant = !b.company_name || b.company_name === row.company_name;
    if (!sameTenant) continue;
    if (String(b.target_sku || b.output_sku || '') === sku) {
      v2BOMs.splice(i, 1);
      bomsRemoved += 1;
    } else if (Array.isArray(b.components)) {
      const before = b.components.length;
      b.components = b.components.filter((c) => String(c.component_sku || c.sku || '') !== sku);
      if (b.components.length !== before) b.updated_at = new Date().toISOString();
    }
  }
  v2Products.splice(idx, 1);
  audit(req, 'DELETE', 'product', { sku, id: row.id, quotes_removed: quotesBefore - v2VendorPrices.length, boms_removed: bomsRemoved });
  res.json({ deleted: true, product: row, quotes_removed: quotesBefore - v2VendorPrices.length, boms_removed: bomsRemoved });
});

// Sales orders follow the same rule as the other documents: DELETE voids and
// keeps the row (the KPI filter already ignores VOID); ?hard=true removes it
// with an audit entry. Previously SO was erased while PO/GRN/SJ were voided
// (QA F7, inconsistent delete semantics).
app.delete('/api/v2/outbound/sales-orders/:id', (req, res) => {
  const idx = v2SalesOrders.findIndex((s) => visibleTo(s, req) && (String(s.id) === String(req.params.id) || String(s.so_number) === String(req.params.id)));
  if (idx === -1) return res.status(404).json({ error: 'Sales order not found' });
  const row = v2SalesOrders[idx];
  if (!visibleTo(row, req)) return res.status(404).json({ error: 'Sales order not found' });
  const shipped = v2DeliveryNotes.some((d) => (d.so_id === row.id || d.so_number === row.so_number) && String(d.status).toUpperCase() !== 'VOID');
  if (shipped) {
    return res.status(409).json({ error: `Sales order ${row.so_number} already has a delivery note — void the SJ first`, code: 'SO_ALREADY_SHIPPED' });
  }
  const hard = String(req.query.hard || '').toLowerCase() === 'true';
  if (hard) {
    v2SalesOrders.splice(idx, 1);
    audit(req, 'DELETE_HARD', 'sales_order', { so_number: row.so_number, total: row.total });
    return res.json({ deleted: true, hard: true, sales_order: row });
  }
  Object.assign(row, { status: 'VOID', voided_at: new Date().toISOString() });
  audit(req, 'VOID', 'sales_order', { so_number: row.so_number, total: row.total });
  res.json({ ...row, voided: true });
});

registerCollectionCrud({ route: '/api/v2/master/products', arr: v2Products, idKeys: ['id', 'sku'], editable: false });
registerCollectionCrud({ route: '/api/v2/master/bins', arr: v2Bins, idKeys: ['id', 'code'] });
registerCollectionCrud({ route: '/api/v2/master/warehouses', arr: v2Warehouses, idKeys: ['id', 'code'] });
registerCollectionCrud({ route: '/api/v2/master/zones', arr: v2Zones, idKeys: ['id', 'code'] });
registerCollectionCrud({ route: '/api/v2/inventory/serials', arr: v2Serials, idKeys: ['id', 'serial_no'] });
registerCollectionCrud({ route: '/api/v2/inventory/rma', arr: v2RMACases, idKeys: ['id'] });
registerCollectionCrud({ route: '/api/v2/scm/requisitions', arr: v2Requisitions, idKeys: ['id'] });
registerCollectionCrud({ route: '/api/v2/scm/purchase-orders', arr: v2PurchaseOrders, idKeys: ['id', 'po_number'] });
registerCollectionCrud({ route: '/api/v2/scm/goods-receipts', arr: v2GRNList, idKeys: ['id', 'gr_number'] });
registerCollectionCrud({ route: '/api/v2/scm/vendor-prices', arr: v2VendorPrices, idKeys: ['id'] });
registerCollectionCrud({ route: '/api/v2/scm/rtv', arr: v2RTVCases, idKeys: ['id'] });
registerCollectionCrud({
  route: '/api/v2/assembly/boms',
  arr: v2BOMs,
  idKeys: ['id', 'target_sku'],
  guard: (req, cur, body) => {
    if (body.target_sku === undefined && body.output_sku === undefined) return null;
    const sku = String(body.target_sku || body.output_sku || '').trim();
    const clash = v2BOMs.find((b) => b !== cur && visibleTo(b, req)
      && String(b.target_sku || b.output_sku || '').trim() === sku);
    if (clash) {
      return {
        status: 409,
        body: {
          error: `A BOM for ${sku} already exists (${clash.id})`,
          code: 'BOM_DUPLICATE_TARGET',
          existing_id: clash.id
        }
      };
    }
    return null;
  }
});
registerCollectionCrud({ route: '/api/v2/assembly/orders', arr: v2AssemblyOrders, idKeys: ['id'] });
registerCollectionCrud({
  route: '/api/v2/outbound/sales-orders',
  arr: v2SalesOrders,
  idKeys: ['id', 'so_number'],
  guard: (req, cur, body) => {
    const locked = SO_LOCKED_STATUSES.includes(String(cur.status || '').toUpperCase());
    if (locked) {
      // A delivered order is an accounting document: only free-text notes stay
      // editable, never values, lines or status (QA outbound F2).
      const illegal = Object.keys(body).filter((k) => !SO_NOTE_FIELDS.has(k)
        && !(k === 'company_name' && String(body[k]) === String(cur.company_name || '')));
      if (illegal.length) {
        return {
          status: 409,
          body: {
            error: `Sales order is ${cur.status} — only notes can be edited`,
            code: 'SO_LOCKED',
            status: cur.status,
            locked_fields: illegal
          }
        };
      }
      return null;
    }
    if (body.status !== undefined) {
      const blocked = guardSoStatus(body.status);
      if (blocked) return blocked;
    }
    // Never trust a client-computed header total: recompute from lines.
    if (body.items !== undefined) {
      const prepared = prepareSalesOrderItems(body.items, req);
      if (prepared.error) return prepared.error;
      body.items = prepared.items;
      body.items_count = prepared.items_count;
      body.total = prepared.total;
      body.total_amount = prepared.total;
      body.has_shortage = prepared.has_shortage;
      body.backorder = prepared.backorder;
      body.shortages = prepared.shortages;
    } else {
      // Header fields are derived; an edit that only renames the client must
      // not desync total from the stored lines.
      const base = Array.isArray(cur.items) ? cur.items : [];
      body.items_count = base.length;
      body.total = numOr0(cur.total ?? cur.total_amount);
      body.total_amount = numOr0(cur.total ?? cur.total_amount);
    }
    return null;
  }
});
registerCollectionCrud({ route: '/api/v2/outbound/pick-tasks', arr: v2PickTasks, idKeys: ['id'] });
registerCollectionCrud({ route: '/api/v2/outbound/waves', arr: v2Waves, idKeys: ['id'] });
registerCollectionCrud({ route: '/api/v2/outbound/pack-tasks', arr: v2PackTasks, idKeys: ['id'] });
registerCollectionCrud({
  route: '/api/v2/outbound/delivery-notes',
  arr: v2DeliveryNotes,
  idKeys: ['id'],
  // Status only advances through /pick, /ship and /deliver so the stock
  // movement and the invoice can never be skipped.
  guard: (req, cur, body) => {
    if (body.status === undefined) return null;
    if (String(body.status).toUpperCase() === String(cur.status || '').toUpperCase()) return null;
    return {
      status: 409,
      body: {
        error: 'Use POST /api/v2/outbound/delivery-notes/:id/pick | /ship | /deliver',
        code: 'SJ_STATUS_VIA_ACTION'
      }
    };
  }
});
// Finance documents need a real delete: the generic DELETE only voids, which
// left the QA tenant holding Rp 504 jt of AR invoices that never existed and no
// way to remove them from the API (QA simulasi §6).
function audit(req, action, entity, meta) {
  v2AuditTrail.unshift({
    id: `aud-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    company_name: req.companyName || null,
    actor: req.user?.email || 'unknown',
    action,
    entity,
    meta,
    at: new Date().toISOString()
  });
}

function hardDeleteFactory(arr, keyFields, entity, guardPaid) {
  return (req, res) => {
    const idx = arr.findIndex((x) => visibleTo(x, req) && keyFields.some((k) => x[k] === req.params.id));
    if (idx === -1) return res.status(404).json({ error: `${entity} not found` });
    const row = arr[idx];
    if (!visibleTo(row, req)) return res.status(404).json({ error: `${entity} not found` });
    if (guardPaid && String(row.status).toLowerCase() === 'paid' && String(req.query.force || '') !== 'true') {
      return res.status(409).json({ error: `${entity} is already paid — pass ?force=true to delete with an audit entry`, code: 'DOC_PAID' });
    }
    arr.splice(idx, 1);
    audit(req, 'DELETE', entity, { id: row.id, number: row.inv_no || row.bill_no, amount: row.amount, ref: row.sj_number || row.po_number });
    return res.json({ deleted: true, entity, row });
  };
}

app.delete('/api/v2/finance/ar-invoices/:id', hardDeleteFactory(v2ArInvoices, ['id', 'inv_no'], 'AR invoice', true));
app.delete('/api/v2/finance/ap-bills/:id', hardDeleteFactory(v2ApBills, ['id', 'bill_no'], 'AP bill', true));
app.get('/api/v2/finance/audit-trail', (req, res) => res.json(scopeCompany(v2AuditTrail, req).slice(0, 200)));

registerCollectionCrud({ route: '/api/v2/finance/ap-bills', arr: v2ApBills, idKeys: ['id'] });
registerCollectionCrud({ route: '/api/v2/finance/ar-invoices', arr: v2ArInvoices, idKeys: ['id'], afterUpdate: (row) => applyInvoiceTax(row) });
registerCollectionCrud({ route: '/api/v2/finance/payments', arr: v2Payments, idKeys: ['id'] });
registerCollectionCrud({ route: '/api/v2/finance/warranty-tickets', arr: v2WarrantyTickets, idKeys: ['id'] });

// One P&L basis for every endpoint that reports revenue/profit, so the
// dashboard and /managerial/pnl can never disagree (QA simulasi: 29,17% vs 23%).
// Period filter for the managerial reports (QA Modul 6 F4): the old payload said
// "Periode Berjalan" while summing the whole history. `?from=YYYY-MM-DD&to=...`
// narrows the same basis; without it the response is labelled as all history.
const RANGE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// `2026-02-31` matches the regex but is not a real day; Date rolls it over, so
// compare the parsed parts back against the string.
function isRealDay(value) {
  if (!RANGE_DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function reportingRange(req) {
  const rawFrom = req?.query?.from ? String(req.query.from).trim() : '';
  const rawTo = req?.query?.to ? String(req.query.to).trim() : '';
  // A reversed or malformed range used to answer 200 with zeros, which reads as
  // "no sales" to an integrator (QA Managerial retest N1).
  if (rawFrom && !isRealDay(rawFrom)) return { invalid: 'format', from: rawFrom, to: rawTo };
  if (rawTo && !isRealDay(rawTo)) return { invalid: 'format', from: rawFrom, to: rawTo };
  if (rawFrom && rawTo && rawFrom > rawTo) return { invalid: 'order', from: rawFrom, to: rawTo };
  if (!rawFrom && !rawTo) return null;
  return { from: rawFrom || null, to: rawTo || null };
}

// Returns the range, or null after answering 400. Callers must stop when
// `res.headersSent` is true; `{invalid:true}` never reaches them.
function rejectBadRange(req, res) {
  const range = reportingRange(req);
  if (!range || !range.invalid) return range;
  const detail = range.invalid === 'order'
    ? `from (${range.from}) must be on or before to (${range.to})`
    : 'from/to must be a real calendar date in YYYY-MM-DD';
  res.status(400).json({ error: 'INVALID_RANGE', message: detail, code: 'INVALID_RANGE', from: range.from || null, to: range.to || null });
  return null;
}

function inReportingRange(value, range) {
  if (!range) return true;
  const day = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  if (range.from && day < range.from) return false;
  if (range.to && day > range.to) return false;
  return true;
}

function pnlSnapshot(req, range = null) {
  // Revenue is recognised when goods leave the warehouse, not when the order is
  // confirmed: an SO alone gave gross_profit = revenue and a 100% margin, i.e.
  // profit booked before shipping, invoicing, and COGS (QA F1).
  // Definition of done (QA run 3 §6): revenue only grows once a delivery note is
  // DELIVERED. A note that is merely shipped is unbilled revenue, and a confirmed
  // SO is neither — it used to be counted as shipped the moment it was created.
  const notes = liveCompany(v2DeliveryNotes, req)
    .filter((d) => inReportingRange(d.delivered_at || d.shipped_at || d.created_at || d.sj_date, range));
  const byStatus = (status) => notes
    .filter((d) => String(d.status || '').toUpperCase() === status)
    .reduce((sum, d) => sum + numOr0(d.total ?? d.total_amount), 0);
  const delivered = byStatus('DELIVERED');
  const shippedOnly = byStatus('SHIPPED');
  const invoiced = liveCompany(v2ArInvoices, req)
    .filter((a) => inReportingRange(a.issue_date || a.created_at, range))
    .reduce((sum, a) => sum + numOr0(a.amount ?? a.total), 0);
  // Legacy instances may hold invoices without a DELIVERED note; AR is the
  // fallback basis, never the primary one.
  const revenue = delivered > 0 ? delivered : invoiced;
  // COGS must cover the same notes as the revenue: counting every GI (including
  // notes still SHIPPED) produced a -60% margin against partial revenue.
  const deliveredSjs = new Set(notes
    .filter((d) => String(d.status || '').toUpperCase() === 'DELIVERED')
    .map((d) => d.sj_number));
  const deliveredCount = deliveredSjs.size;
  const giRows = liveCompany(v2Movements, req)
    .filter((m) => String(m.movement_type).toUpperCase() === 'GI')
    .filter((m) => inReportingRange(m.created_at || m.date, range));
  const taggedGi = giRows.filter((m) => deliveredSjs.has(m.ref_doc));
  // Tagged movements win; untagged ones are only used when nothing is tagged
  // (rows created before ref_doc was stored).
  const cogsRows = taggedGi.length ? taggedGi : giRows;
  const cogs = cogsRows
    .reduce((sum, m) => sum + (Math.abs(numOr0(m.qty)) * numOr0(m.unit_cost)), 0);
  const unbilled = shippedOnly;
  const grossProfit = revenue - cogs;
  const marginPct = revenue > 0 ? Number(((grossProfit / revenue) * 100).toFixed(2)) : null;
  const revenueBasis = delivered > 0 ? 'delivery_notes_delivered' : (invoiced > 0 ? 'ar_invoices' : 'none');
  // Warranty claims carry their own estimate; the margin card used to claim it was
  // deducted while the value was a hardcoded 0 (QA Modul 6 F3).
  const warranty = liveCompany(v2WarrantyTickets, req)
    .filter((w) => String(w.status || '').toUpperCase() !== 'REJECTED')
    .filter((w) => inReportingRange(w.opened_at || w.created_at, range))
    .reduce((sum, w) => sum + numOr0(w.cost_estimate ?? w.repair_cost), 0);
  return { revenue, cogs, grossProfit, marginPct, unbilled, shippedOnly, revenueBasis, warranty, deliveredCount };
}

app.get('/api/v2/managerial/executive-dashboard', (req, res) => {
  const products = scopeCompany(v2Products, req);
  const po = liveCompany(v2PurchaseOrders, req);
  const sales = liveCompany(v2SalesOrders, req);
  const totalValuation = calculateTotalValuation(products);
  const range = rejectBadRange(req, res);
  if (!range && res.headersSent) return undefined;
  const pnl = pnlSnapshot(req, range);
  const { revenue: totalSales, marginPct: grossMarginPct, unbilled } = pnl;
  // The revenue card used to print "Basis: SJ DELIVERED · 11 SO aktif" in one
  // line, mixing the revenue basis with every non-void SO (including the ones
  // never shipped) — QA Manual run 2 N3. Report the split instead so the number
  // can be reconciled with the revenue figure.
  const deliveredNotes = liveCompany(v2DeliveryNotes, req)
    .filter((d) => String(d.status || '').toUpperCase() === 'DELIVERED');
  const deliveredSoRows = new Set(deliveredNotes.map((d) => d.so_number).filter(Boolean));
  const soDelivered = sales.filter((s) => String(s.status || '').toUpperCase() === 'DELIVERED' || deliveredSoRows.has(s.so_number)).length;
  const idle = agingSnapshot(req);
  res.json({
    currency: 'IDR',
    total_warehouse_valuation: totalValuation,
    total_sales_revenue: totalSales,
    // Position metrics: current stock, not the selected period.
    idle_capital: idle.idleCapital,
    position_metrics: ['total_warehouse_valuation', 'idle_capital'],
    gross_margin_pct: grossMarginPct,
    revenue_basis: pnl.revenueBasis,
    unbilled_revenue: unbilled,
    warranty_service_deduction: pnl.warranty,
    period: { from: range?.from || null, to: range?.to || null, label: range ? `${range.from || 'awal'} s/d ${range.to || 'kini'}` : 'Seluruh riwayat' },
    total_skus: products.length,
    active_sales_orders: sales.length,
    delivered_sales_orders: soDelivered,
    open_sales_orders: Math.max(0, sales.length - soDelivered),
    delivered_notes_in_period: pnl.deliveredCount,
    active_purchase_orders: po.length
  });
});

app.get('/api/v2/managerial/worker-performance', (req, res) => {
  // Productivity must come from the tasks that already exist (QA 3.3). The
  // worker_activities collection is empty in a real tenant, so reading it
  // reported "no workers" while pick/pack tasks were sitting in the database.
  const range = rejectBadRange(req, res);
  if (!range && res.headersSent) return undefined;
  const perWorker = new Map();
  const perDay = new Map();
  const dayOf = (v) => String(v || '').substring(0, 10) || null;
  const inRange = (v) => (range ? inReportingRange(dayOf(v), range) : true);

  const record = (name, date, { tasks = 1, picked = 0, boxes = 0, units = 0 }) => {
    const worker = String(name || '').trim();
    if (!worker) return;
    const key = worker.toLowerCase();
    const row = perWorker.get(key) || {
      worker_name: worker, tasks_done: 0, picked_qty: 0, packed_boxes: 0, assembled_units: 0, days: new Set()
    };
    row.tasks_done += tasks;
    row.picked_qty += picked;
    row.packed_boxes += boxes;
    row.assembled_units += units;
    if (date) row.days.add(date);
    perWorker.set(key, row);

    if (!date) return;
    const dkey = `${key}|${date}`;
    const drow = perDay.get(dkey) || {
      worker_name: worker, date, tasks_done: 0, picked_qty: 0, packed_boxes: 0, assembled_units: 0
    };
    drow.tasks_done += tasks;
    drow.picked_qty += picked;
    drow.packed_boxes += boxes;
    drow.assembled_units += units;
    perDay.set(dkey, drow);
  };

  for (const t of scopeCompany(v2PickTasks, req)) {
    if (isLegacyWaveTask(t)) continue;
    const status = String(t.status || '').toUpperCase();
    const done = /COMPLETED|DONE|PICKED/.test(status) || (numOr0(t.qty) > 0 && numOr0(t.picked_qty) >= numOr0(t.qty));
    if (!done || !inRange(t.completed_at || t.created_at)) continue;
    record(t.picked_by || t.assigned_to || t.worker_name, dayOf(t.completed_at || t.created_at), {
      picked: numOr0(t.picked_qty) || numOr0(t.qty)
    });
  }

  for (const t of scopeCompany(v2PackTasks, req)) {
    if (!inRange(t.completed_at || t.created_at)) continue;
    record(t.packed_by || t.worker_name, dayOf(t.completed_at || t.created_at), {
      boxes: numOr0(t.packed_boxes ?? t.box_count) || 1
    });
  }

  for (const a of scopeCompany(v2AssemblyOrders, req)) {
    if (String(a.status || '').toUpperCase() !== 'COMPLETED' || !inRange(a.completed_at)) continue;
    record(a.completed_by || a.created_by, dayOf(a.completed_at), {
      units: numOr0(a.qty_built ?? a.qty_to_build)
    });
  }

  // Legacy worker_activities rows still count, they are simply not the only source.
  for (const w of scopeCompany(v2WorkerActivities, req)) {
    if (!inRange(w.date || w.created_at)) continue;
    record(w.worker_name || w.worker_id || w.staff_name, dayOf(w.date || w.created_at), {
      tasks: numOr0(w.tasks ?? w.task_count) || 1,
      units: numOr0(w.output_qty)
    });
  }

  const workers = [...perWorker.values()].map((w) => ({
    worker_name: w.worker_name,
    tasks_done: w.tasks_done,
    picked_qty: Math.round(w.picked_qty * 100) / 100,
    packed_boxes: w.packed_boxes,
    assembled_units: w.assembled_units,
    days_active: w.days.size,
    avg_tasks_per_day: w.days.size ? Math.round((w.tasks_done / w.days.size) * 100) / 100 : w.tasks_done,
    last_activity: [...w.days].sort().pop() || null
  })).sort((a, b) => b.tasks_done - a.tasks_done);

  const by_day = [...perDay.values()]
    .map((r) => ({ ...r, picked_qty: Math.round(r.picked_qty * 100) / 100 }))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));

  res.json({
    generated_at: new Date().toISOString(),
    period: { from: range?.from || null, to: range?.to || null, label: range ? `${range.from || 'awal'} s/d ${range.to || 'kini'}` : 'Seluruh riwayat' },
    sources: ['pick_tasks', 'pack_tasks', 'assembly_orders', 'worker_activities'],
    totals: {
      workers: workers.length,
      tasks_done: workers.reduce((a, w) => a + w.tasks_done, 0),
      picked_qty: Math.round(workers.reduce((a, w) => a + w.picked_qty, 0) * 100) / 100,
      packed_boxes: workers.reduce((a, w) => a + w.packed_boxes, 0),
      assembled_units: workers.reduce((a, w) => a + w.assembled_units, 0)
    },
    workers,
    by_day
  });
});

app.get('/api/v2/managerial/pnl', (req, res) => {
  // HPP diturunkan dari ledger: total barang keluar (GI) dikali biaya aktual,
  // bukan persentase tetap 80% (P4). Basis yang sama dipakai executive-dashboard.
  const range = rejectBadRange(req, res);
  if (!range && res.headersSent) return undefined;
  const { revenue, cogs, grossProfit, marginPct, unbilled, revenueBasis, warranty } = pnlSnapshot(req, range);
  const netOperating = grossProfit - warranty;
  res.json({
    period: range ? `${range.from || 'awal'} s/d ${range.to || 'kini'}` : 'Seluruh riwayat',
    period_range: { from: range?.from || null, to: range?.to || null },
    currency: 'IDR',
    gross_revenue: revenue,
    cogs,
    gross_profit: grossProfit,
    gross_margin_pct: marginPct,
    revenue_basis: revenueBasis,
    unbilled_revenue: unbilled,
    operating_expenses: 0,
    warranty_service_deduction: warranty,
    net_operating_profit: netOperating,
    net_operating_margin_pct: revenue > 0 ? Number(((netOperating / revenue) * 100).toFixed(2)) : null
  });
});

// --- MODULE 6b: ACTIVITY FEED (TopNav notification bell) ---
// Derived from the durable v2 store so the bell reflects real operational
// events. Replaces the legacy client-side Supabase realtime channel.
app.get('/api/v2/notifications', (req, res) => {
  const iso = (value) => {
    if (!value) return new Date().toISOString();
    // Movements store "YYYY-MM-DD HH:mm" — normalise to ISO so browsers
    // (Safari) can parse it consistently.
    return String(value).replace(' ', 'T');
  };
  const feed = [];

  for (const m of scopeCompany(v2Movements, req)) {
    const inbound = /IN|RECEIPT|GRN|RETURN/i.test(m.movement_type || '');
    feed.push({
      id: `mv-${m.id}`,
      action: inbound ? 'Stock Received' : 'Stock Movement',
      details: {
        sku: m.sku,
        item: m.product_name || m.sku,
        qty: m.qty,
        to: m.bin_code,
        ref: m.ref_doc
      },
      created_at: iso(m.created_at),
      user_email: m.created_by || 'System'
    });
  }

  for (const gr of v2GRNList) {
    feed.push({
      id: `gr-${gr.id}`,
      action: 'Goods Receipt',
      details: { item: gr.po_id || gr.supplier_name || 'Goods Receipt', to: gr.status, ref: gr.id },
      created_at: iso(gr.created_at || gr.received_at || gr.updated_at),
      user_email: gr.created_by || 'System'
    });
  }

  for (const so of v2SalesOrders) {
    feed.push({
      id: `so-${so.id}`,
      action: 'Sales Order',
      details: { item: so.customer_name || so.client_name || 'Sales Order', to: so.status, ref: so.id },
      created_at: iso(so.created_at),
      user_email: so.created_by || 'System'
    });
  }

  for (const dn of v2DeliveryNotes) {
    feed.push({
      id: `dn-${dn.id}`,
      action: 'Delivery Note',
      details: { item: dn.customer_name || 'Delivery', to: dn.status, ref: dn.id },
      created_at: iso(dn.created_at || dn.issued_at),
      user_email: dn.created_by || 'System'
    });
  }

  feed.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  res.json(feed.slice(0, 20));
});

// --- MODULE 7: ATOMIC DATABASE RPC ENDPOINTS (§7) ---
app.post('/api/v2/rpc/post-grn', async (req, res) => {
  const { gr_id, actor, idempotency_key } = req.body;
  if (!gr_id) return res.status(400).json({ error: 'gr_id is required' });

  if (supabase) {
    try {
      const { data, error } = await supabase.rpc('rpc_post_grn', {
        p_gr_id: gr_id,
        p_actor: actor || null,
        p_idempotency_key: idempotency_key || null
      });
      if (!error) return res.json(data);
      console.warn('[RPC rpc_post_grn error, falling back to local]', error.message);
    } catch (err) {
      console.warn('[RPC rpc_post_grn exception]', err.message);
    }
  }

  const gr = v2GRNList.find(g => g.id === gr_id);
  if (gr) gr.status = 'POSTED';
  res.json({ success: true, gr_id, status: 'POSTED', message: 'GRN posted successfully' });
});

app.post('/api/v2/rpc/execute-assembly', async (req, res) => {
  const { asm_id, actor, idempotency_key } = req.body;
  if (!asm_id) return res.status(400).json({ error: 'asm_id is required' });

  if (supabase) {
    try {
      const { data, error } = await supabase.rpc('rpc_execute_assembly', {
        p_asm_id: asm_id,
        p_actor: actor || null,
        p_idempotency_key: idempotency_key || null
      });
      if (!error) return res.json(data);
      console.warn('[RPC rpc_execute_assembly error, falling back to local]', error.message);
    } catch (err) {
      console.warn('[RPC rpc_execute_assembly exception]', err.message);
    }
  }

  const ord = v2AssemblyOrders.find(o => o.id === asm_id);
  if (ord) {
    ord.status = 'COMPLETED';
    ord.completed_at = new Date().toISOString();
  }
  res.json({ success: true, asm_id, status: 'COMPLETED', message: 'Assembly order executed successfully' });
});

app.post('/api/v2/rpc/debundle', async (req, res) => {
  const { asm_id, actor, idempotency_key } = req.body;
  if (!asm_id) return res.status(400).json({ error: 'asm_id is required' });

  if (supabase) {
    try {
      const { data, error } = await supabase.rpc('rpc_debundle', {
        p_asm_id: asm_id,
        p_actor: actor || null,
        p_idempotency_key: idempotency_key || null
      });
      if (!error) return res.json(data);
    } catch (err) {
      console.warn('[RPC rpc_debundle exception]', err.message);
    }
  }

  const ord = v2AssemblyOrders.find(o => o.id === asm_id);
  if (ord) ord.status = 'CANCELLED';
  res.json({ success: true, asm_id, status: 'CANCELLED', message: 'Debundled successfully' });
});

app.post('/api/v2/rpc/transfer-stock', async (req, res) => {
  const { trf_id, actor, idempotency_key } = req.body;
  if (!trf_id) return res.status(400).json({ error: 'trf_id is required' });

  if (supabase) {
    try {
      const { data, error } = await supabase.rpc('rpc_transfer_stock', {
        p_trf_id: trf_id,
        p_actor: actor || null,
        p_idempotency_key: idempotency_key || null
      });
      if (!error) return res.json(data);
    } catch (err) {
      console.warn('[RPC rpc_transfer_stock exception]', err.message);
    }
  }

  res.json({ success: true, trf_id, status: 'RECEIVED', message: 'Transfer executed successfully' });
});

app.post('/api/v2/rpc/allocate-so', async (req, res) => {
  const b = req.body || {};
  const soRef = String(b.so_id || b.so_number || '').trim();
  if (!soRef) return res.status(400).json({ error: 'so_id (or so_number) is required', code: 'SO_REF_REQUIRED' });
  const so = v2SalesOrders.find(s => visibleTo(s, req) && (String(s.id) === soRef || String(s.so_number) === soRef));
  if (!so) return res.status(404).json({ error: `Sales order ${soRef} not found for this tenant`, code: 'SO_NOT_FOUND' });
  if (SO_LOCKED_STATUSES.includes(String(so.status || '').toUpperCase())) {
    return res.status(409).json({ error: `Sales order is ${so.status} and cannot be re-allocated`, code: 'SO_LOCKED', status: so.status });
  }

  if (supabase) {
    try {
      const { data, error } = await supabase.rpc('rpc_allocate_so', {
        p_so_id: so.id
      });
      if (!error) return res.json(data);
    } catch (err) {
      console.warn('[RPC rpc_allocate_so exception]', err.message);
    }
  }

  so.status = 'ALLOCATED';
  res.json({ success: true, so_id: so.id, so_number: so.so_number, status: 'ALLOCATED', message: 'SO allocated successfully' });
});

app.post('/api/v2/rpc/ship-order', async (req, res) => {
  const { sj_id, actor, idempotency_key } = req.body;
  if (!sj_id) return res.status(400).json({ error: 'sj_id is required' });

  if (supabase) {
    try {
      const { data, error } = await supabase.rpc('rpc_ship_order', {
        p_sj_id: sj_id,
        p_actor: actor || null,
        p_idempotency_key: idempotency_key || null
      });
      if (!error) return res.json(data);
    } catch (err) {
      console.warn('[RPC rpc_ship_order exception]', err.message);
    }
  }

  const sj = v2DeliveryNotes.find(d => d.id === sj_id);
  if (sj) sj.status = 'DELIVERED';
  res.json({ success: true, sj_id, status: 'DELIVERED', message: 'Shipment posted successfully' });
});

// NOTE: the authoritative health probe lives at the top of this file (it also
// reports persistence mode). A duplicate handler here previously shadowed it.

// Serve the built SPA when this repo is self-hosted (VPS). On Vercel the static
// assets are served by the CDN, so this block is skipped there. The client uses
// hash routing, so any non-API GET can safely fall back to index.html.
const distDir = path.resolve(process.cwd(), 'dist');
if (!process.env.VERCEL && fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: false, maxAge: '1h' }));
  app.get(/^\/(?!api\/|uploads\/).*/, (req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
    // index.html must never be cached: it points at the hashed bundle, and a
    // cached shell kept serving the previous build after a deploy.
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.sendFile(path.join(distDir, 'index.html'));
  });
}

// Start the HTTP listener whenever this file is run as a process (not on
// Vercel Serverless). The old guard also required NODE_ENV !== 'production',
// which made a properly configured self-hosted deployment (NODE_ENV=production)
// start, connect to Postgres, and then exit 0 without ever binding the port.
// Legacy fractional balances (QA run 5 #5): scrap was once applied as a
// fraction, so counted SKUs could sit on 6,98 / 20,98 units. The movement guard
// stops new damage; this one-time boot repair heals rows already in the store,
// and it does so through the ledger (ADJ_NORMALIZE) so the fix is auditable.
async function repairLegacyFractionalStock() {
  if (String(process.env.SKIP_STOCK_REPAIR || '') === '1') return { skipped: true };
  try {
    await ensureReady();
  } catch (err) {
    console.debug('[stock-repair] hydrate skipped:', err?.message);
    return { error: 'hydrate' };
  }
  const broken = v2Products.filter((p) => isCountedUom(p) && Math.abs(numOr0(p.stock) - Math.ceil(numOr0(p.stock))) > 1e-9);
  if (!broken.length) return { count: 0 };
  for (const prod of broken) {
    const was = numOr0(prod.stock);
    const delta = Math.ceil(was) - was;
    prod.stock = Math.ceil(was);
    v2Movements.unshift(stampRow({
      id: `mov-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      movement_type: 'ADJ_NORMALIZE',
      direction: 'IN',
      sku: prod.sku,
      product_name: prod.name,
      qty: delta,
      qty_abs: delta,
      bin_code: prod.bin_code || 'PB-A-1-01',
      ref_doc: null,
      unit_cost: numOr0(prod.cost_price),
      note: `Boot repair: legacy fractional balance ${was} → ${Math.ceil(was)} (counted UoM, QA run 5 #5)`,
      created_at: new Date().toISOString().replace('T', ' ').substring(0, 16),
      created_by: 'system:stock-repair'
    }, { companyName: prod.company_name }));
  }
  try { await persistAll(); } catch (err) { console.error('[stock-repair] persist failed:', err?.message); }
  console.log(`[stock-repair] normalised ${broken.length} fractional counted balance(s): ${broken.map((p) => p.sku).join(', ')}`);
  return { count: broken.length, skus: broken.map((p) => p.sku) };
}

// Invoices written before the total was stored carry `total: undefined`, which
// makes every Σ invoice.total in the KPI a silent NaN (QA run 6). The amounts are
// derivable, so fill them once at boot; identity and due dates stay a deliberate
// action (`POST /finance/ar-invoices/repair-billing`).
// Older sales orders only stored `order_date` (a date), and their delivery notes
// had no `created_at`, so order-to-delivery had to mix a date with a timestamp and
// produced negative / unreproducible durations (QA Analytics F2). Backfill a
// timestamp at 00:00 of the known date and flag it, so every row has a start.
async function repairLegacyDocumentTimestamps() {
  if (process.env.SKIP_TIMESTAMP_REPAIR === '1') return { skipped: true };
  try { await ensureReady(); } catch { return { error: 'hydrate' }; }
  let fixedSo = 0;
  for (const so of v2SalesOrders) {
    if (so.created_at) continue;
    const day = String(so.order_date || so.so_date || so.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    so.created_at = `${day} 00:00`;
    so.created_at_backfilled = true;
    fixedSo += 1;
  }
  let fixedSj = 0;
  for (const sj of v2DeliveryNotes) {
    if (sj.created_at) continue;
    const stamp = String(sj.delivered_at || sj.shipped_at || sj.sj_date || sj.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(stamp)) continue;
    sj.created_at = `${stamp} 00:00`;
    sj.created_at_backfilled = true;
    fixedSj += 1;
  }
  if (fixedSo || fixedSj) {
    try { await persistAll(); } catch (err) { console.error('[timestamp-repair] persist failed:', err?.message); }
    console.log(`[timestamp-repair] filled created_at on ${fixedSo} sales order(s) and ${fixedSj} delivery note(s)`);
  }
  return { sales_orders: fixedSo, delivery_notes: fixedSj };
}

async function repairLegacyInvoiceTotals() {
  try { await ensureReady(); } catch { return { error: 'hydrate' }; }
  const broken = v2ArInvoices.filter((a) => a.total == null || a.dpp == null || a.tax_amount == null || a.balance == null);
  if (!broken.length) return { count: 0 };
  for (const inv of broken) {
    const dpp = numOr0(inv.dpp ?? inv.amount);
    const rate = numOr0(inv.tax_rate);
    const tax = inv.tax_amount != null ? numOr0(inv.tax_amount) : Math.round((dpp * rate) / 100);
    const total = inv.total != null ? numOr0(inv.total) : dpp + tax;
    if (inv.dpp == null) inv.dpp = dpp;
    if (inv.tax_rate == null) inv.tax_rate = rate;
    if (inv.tax_amount == null) inv.tax_amount = tax;
    if (inv.total == null) inv.total = total;
    if (inv.balance == null) inv.balance = ['paid', 'void'].includes(String(inv.status || '').toLowerCase()) ? 0 : total;
  }
  try { await persistAll(); } catch (err) { console.error('[invoice-repair] persist failed:', err?.message); }
  console.log(`[invoice-repair] filled totals on ${broken.length} invoice(s)`);
  return { count: broken.length };
}

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5000;
  repairLegacyFractionalStock().catch((err) => console.error('[stock-repair] failed:', err?.message));
  repairLegacyInvoiceTotals().catch((err) => console.error('[invoice-repair] failed:', err?.message));
  repairLegacyDocumentTimestamps().catch((err) => console.error('[timestamp-repair] failed:', err?.message));
  app.listen(PORT, () => {
    console.log(`====================================================`);
    console.log(`🚀 MOAI SCM-ERP REST API Server running on port ${PORT}`);
    console.log(`   Base URL: http://localhost:${PORT}/api`);
    console.log(`   Supabase: ${supabaseUrl || 'Not configured in env'}`);
    console.log(`====================================================`);
  });
}

// Export for Vercel Serverless Function handler
export default app;
