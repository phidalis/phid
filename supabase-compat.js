import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

export const SUPABASE_URL = 'https://oomcbuiugvgdszdrlbbj.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_cnOHqQizHEQLtZwQcXMz1Q_jczbZqHt';

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
});

export function initializeApp() {
  return { url: SUPABASE_URL, key: SUPABASE_KEY };
}

const TIME_FIELDS = new Set([
  'createdAt', 'updatedAt', 'lastAt', 'lastLogin', 'placedAt', 'settledAt',
  'creditedAt', 'verifiedAt', 'submittedAt', 'paidAt', 'finishedAt'
]);

class FsTimestamp {
  constructor(value) {
    const t = new Date(value);
    this._ms = isNaN(t.getTime()) ? 0 : t.getTime();
  }
  toMillis() { return this._ms; }
  toDate() { return new Date(this._ms); }
  valueOf() { return this._ms; }
  toString() { return new Date(this._ms).toISOString(); }
  toJSON() { return new Date(this._ms).toISOString(); }
}

function hydrate(value, key) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(v => hydrate(v, key));
  if (typeof value !== 'object') return value;
  if (TIME_FIELDS.has(key) && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return new FsTimestamp(value);
  }
  const out = {};
  for (const k of Object.keys(value)) out[k] = hydrate(value[k], k);
  return out;
}

function dehydrate(value) {
  if (value instanceof FsTimestamp) return value.toJSON();
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(dehydrate);
  if (typeof value !== 'object') return value;
  const out = {};
  for (const k of Object.keys(value)) out[k] = dehydrate(value[k]);
  return out;
}

const SENTINEL = '__sbSentinel';

function isSentinel(v) {
  return v && typeof v === 'object' && v[SENTINEL] === true;
}

function sentinel(type, payload) {
  return { [SENTINEL]: true, type, payload };
}

export const FieldValue = {
  serverTimestamp: () => sentinel('timestamp', null),
  increment: n => sentinel('increment', n),
  arrayUnion: (...items) => sentinel('arrayUnion', items),
  deleteField: () => sentinel('delete', null)
};

function resolveSentinel(current, s) {
  if (s.type === 'timestamp') return new Date().toISOString();
  if (s.type === 'increment') {
    const base = typeof current === 'number' && isFinite(current) ? current : 0;
    return base + Number(s.payload || 0);
  }
  if (s.type === 'arrayUnion') {
    const arr = Array.isArray(current) ? current.slice() : [];
    for (const item of s.payload) {
      const marker = JSON.stringify(item);
      if (!arr.some(x => JSON.stringify(x) === marker)) arr.push(item);
    }
    return arr;
  }
  if (s.type === 'delete') return undefined;
  return current;
}

function sanitize(value) {
  if (isSentinel(value)) return resolveSentinel(undefined, value);
  if (value instanceof FsTimestamp) return value.toJSON();
  if (Array.isArray(value)) return value.map(sanitize).filter(v => v !== undefined);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      const v = sanitize(value[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return value;
}

function getPath(obj, path) {
  return String(path).split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setPath(obj, path, value) {
  const parts = String(path).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function deepMerge(target, source) {
  const out = { ...(target || {}) };
  for (const k of Object.keys(source || {})) {
    const v = source[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function parsePath(args) {
  const table = args.length >= 3 ? `${args[0]}_${args[args.length - 1]}` : args[0];
  const parentId = args.length >= 3 ? args[1] : null;
  const id = args.length === 2 || args.length === 4 ? args[args.length - 1] : null;
  const subName = args.length >= 3 ? args[args.length - 1] : null;
  return { table, parentId, id, subName, isDoc: id !== null };
}

function docSnap(row, table, subName) {
  if (!row) return { id: undefined, exists: false, data: () => undefined, ref: null };
  const parentTable = subName && table.endsWith('_' + subName) ? table.slice(0, -(subName.length + 1)) : table;
  return {
    id: row.id,
    exists: true,
    data: () => hydrate(row.data, null),
    ref: doc(null, ...(row.parent_id ? [parentTable, row.parent_id, subName || 'items', row.id] : [table, row.id])),
    parent_id: row.parent_id || null
  };
}

// ── Server-side filter pushdown ──────────────────────────────────────────
// where(field,'==',value) is sent to Postgres as data->>field = value so the
// browser stops downloading whole tables. It is only a pre-filter: applyConstraints()
// still runs afterwards on the result, so the final list is identical to before.
const SAFE_FIELD = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

function pushableWhere(c) {
  if (!c || c.type !== 'where' || c.op !== '==') return false;
  if (!SAFE_FIELD.test(String(c.field))) return false;
  const v = c.value;
  if (typeof v === 'string' || typeof v === 'boolean') return true;
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e15;
}

function whereColumn(field) {
  const parts = String(field).split('.');
  if (parts.length === 1) return `data->>${parts[0]}`;
  return `data->${parts.slice(0, -1).join('->')}->>${parts[parts.length - 1]}`;
}

function planConstraints(constraints) {
  const filters = [];
  let allPushed = true, seenLimit = false, hasOrder = false, limitN = null;
  for (const c of constraints || []) {
    if (c.type === 'where') {
      // a where that comes after a limit must filter the already-limited rows, so don't push it
      if (!seenLimit && pushableWhere(c)) filters.push(c); else allPushed = false;
    } else if (c.type === 'orderBy') {
      hasOrder = true;
    } else if (c.type === 'limit') {
      seenLimit = true;
      limitN = limitN === null ? c.n : Math.min(limitN, c.n);
    }
  }
  // limit can only be pushed when no sorting is involved and every where was pushed too
  const limit = limitN !== null && allPushed && !hasOrder && Number.isInteger(limitN) && limitN >= 0 ? limitN : null;
  return { filters, limit };
}

async function selectRows(ref) {
  const plan = planConstraints(ref.constraints);
  const build = () => {
    let q = supabase.from(ref.table).select('id,parent_id,data');
    if (ref.parentId !== null && ref.parentId !== undefined) q = q.eq('parent_id', String(ref.parentId));
    if (ref.id !== null && ref.id !== undefined) q = q.eq('id', String(ref.id));
    for (const f of plan.filters) q = q.eq(whereColumn(f.field), String(f.value));
    return q;
  };
  if (ref.id !== null && ref.id !== undefined) {
    const { data, error } = await build();
    if (error) throw error;
    return data || [];
  }
  // Collection read: PostgREST caps a response at 1000 rows, so page through it.
  if (plan.limit === 0) return [];
  const out = [];
  const size = 1000;
  for (let from = 0; from < 100000; from += size) {
    const want = plan.limit === null ? size : Math.min(size, plan.limit - out.length);
    if (want <= 0) break;
    const { data, error } = await build().order('id', { ascending: true }).range(from, from + want - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < want) break;
  }
  return out;
}

// ── Atomic wallet engine ─────────────────────────────────────────────────────────────
// Balance / stats increments and transaction appends on the `users` row go through ONE Postgres
// function (app_apply_user_update): row-locked, idempotent by op id, so it can't be overwritten,
// double-applied or half-applied. Failures are retried, then kept in a localStorage outbox and
// replayed on the next page load / when the network returns, so a win is never silently dropped.
const OUTBOX_KEY = 'sb_wallet_outbox_v1';
const _pendingByRow = new Map();     // rowKey -> number of ops still in flight
const _pendingWaiters = new Map();   // rowKey -> [resolve fns] woken when it hits zero

function pendingBegin(k) { _pendingByRow.set(k, (_pendingByRow.get(k) || 0) + 1); }
function pendingEnd(k) {
  const n = (_pendingByRow.get(k) || 1) - 1;
  if (n <= 0) { _pendingByRow.delete(k); (_pendingWaiters.get(k) || []).forEach(f => f()); _pendingWaiters.delete(k); }
  else _pendingByRow.set(k, n);
}
function waitPending(k) {
  if (!_pendingByRow.has(k)) return Promise.resolve();
  return new Promise(res => { (_pendingWaiters.get(k) || _pendingWaiters.set(k, []).get(k)).push(res); });
}
function readOutbox() { try { return JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]'); } catch (e) { return []; } }
function writeOutbox(a) { try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(a)); } catch (e) {} }
function newOpId() {
  return (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID()
    : 'op-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

// Turn Firestore-style update fields into {incs, append}; returns null if anything else is in there.
function toWalletOp(fields) {
  const incs = {}, append = [];
  for (const key of Object.keys(fields)) {
    const v = fields[key];
    if (isSentinel(v) && v.type === 'increment') incs[key] = Number(v.payload) || 0;
    else if (key === 'transactions' && isSentinel(v) && v.type === 'arrayUnion') append.push(...v.payload.map(sanitize));
    else return null;
  }
  return { incs, append };
}

async function sendWalletOp(op) {
  const { data, error } = await supabase.rpc('app_apply_user_update', {
    p_uid: op.uid, p_op_id: op.opId, p_incs: op.incs, p_append: op.append
  });
  if (error) throw error;
  return data;
}

async function runWalletOp(op) {
  const rowKey = 'users//' + op.uid;
  pendingBegin(rowKey);
  try {
    let lastErr;
    for (let i = 0; i < 5; i++) {
      try { await sendWalletOp(op); return; }
      catch (e) {
        lastErr = e;
        const msg = String((e && e.message) || '');
        if (/insufficient balance|user .* not found/.test(msg)) throw e;           // permanent, don't retry
        if (/app_apply_user_update|schema cache|does not exist/.test(msg)) throw e; // SQL not installed yet
        await new Promise(r => setTimeout(r, 400 * Math.pow(2, i)));
      }
    }
    // still failing (offline?): keep it, it will be replayed with the SAME op id
    const box = readOutbox(); box.push(op); writeOutbox(box);
    console.warn('[wallet] saved to outbox, will retry:', lastErr && lastErr.message);
  } finally { pendingEnd(rowKey); }
}

let _replaying = false;
async function replayOutbox() {
  if (_replaying) return; _replaying = true;
  try {
    const box = readOutbox(); if (!box.length) return;
    writeOutbox([]);
    for (const op of box) { try { await runWalletOp(op); } catch (e) { console.warn('[wallet] replay failed:', e.message); } }
  } finally { _replaying = false; }
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', replayOutbox);
  setTimeout(replayOutbox, 1500);
  setInterval(replayOutbox, 30000);
}

// Serialise writes per row inside this tab so parallel updateDoc() calls (balance + transaction + stats)
// run one after another instead of racing each other.
const _rowQueues = new Map();
function queueRowWrite(key, fn) {
  const prev = _rowQueues.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  _rowQueues.set(key, tail);
  tail.then(() => { if (_rowQueues.get(key) === tail) _rowQueues.delete(key); });
  return run;
}

async function upsertRow(ref, data) {
  const row = {
    id: String(ref.id),
    parent_id: ref.parentId === null || ref.parentId === undefined ? null : String(ref.parentId),
    data: dehydrate(data),
    updated_at: new Date().toISOString()
  };
  const { error } = await supabase.from(ref.table).upsert(row, { onConflict: 'id' });
  if (error) throw error;
}

function makeDocRef(table, parentInfo) {
  const path = parentInfo ? [table, parentInfo[0]] : [table];
  const ref = {
    ...parsePath(path.length === 2 ? path : [table]),
    id: null,
    path: ''
  };
  return ref;
}

export function doc(db, ...args) {
  const p = parsePath(args);
  const genericUpdate = fields => queueRowWrite(p.table + '/' + (p.parentId || '') + '/' + p.id, async () => {
        // Read-modify-write with optimistic locking: the write only lands if nobody else
        // changed the row since we read it; otherwise re-read and re-apply (increment/arrayUnion
        // are recomputed on the fresh data, so no win/stake/transaction is ever lost).
        for (let attempt = 0; attempt < 8; attempt++) {
          let rq = supabase.from(p.table).select('id,parent_id,data,updated_at').eq('id', String(p.id));
          if (p.parentId !== null && p.parentId !== undefined) rq = rq.eq('parent_id', String(p.parentId));
          const { data: found, error: rErr } = await rq;
          if (rErr) throw rErr;
          const row = found && found[0];
          const current = row ? hydrate(row.data, null) : {};
          const next = { ...current };
          for (const key of Object.keys(fields)) {
            const value = fields[key];
            if (isSentinel(value)) setPath(next, key, resolveSentinel(getPath(next, key), value));
            else setPath(next, key, sanitize(value));
          }
          if (!row) { await upsertRow({ table: p.table, parentId: p.parentId, id: p.id }, next); return; }
          let wq = supabase.from(p.table)
            .update({ data: dehydrate(next), updated_at: new Date().toISOString() })
            .eq('id', String(p.id))
            .eq('updated_at', row.updated_at);
          if (p.parentId !== null && p.parentId !== undefined) wq = wq.eq('parent_id', String(p.parentId));
          const { data: hit, error } = await wq.select('id');
          if (error) throw error;
          if (hit && hit.length) return;
          await new Promise(r => setTimeout(r, 25 + Math.random() * 75));
        }
        throw new Error('update conflict: too many concurrent writes on ' + p.table + '/' + p.id);
      });
  return {
    id: p.id,
    table: p.table,
    parentId: p.parentId,
    subName: p.subName,
    path: args.join('/'),
    get: async () => {
      const rows = await selectRows({ table: p.table, parentId: p.parentId, id: p.id });
      return docSnap(rows[0], p.table, p.subName);
    },
    set: async (data, options) => {
      let next = data;
      if (options && options.merge) {
        const rows = await selectRows({ table: p.table, parentId: p.parentId, id: p.id });
        next = deepMerge(rows[0] ? hydrate(rows[0].data, null) : {}, data);
      }
      await upsertRow({ table: p.table, parentId: p.parentId, id: p.id }, sanitize(next));
    },
    update: fields => {
      if (p.table === 'users' && p.parentId == null) {
        const w = toWalletOp(fields);
        if (w && (Object.keys(w.incs).length || w.append.length)) {
          return runWalletOp({ uid: String(p.id), opId: newOpId(), incs: w.incs, append: w.append })
            .catch(e => {
              if (/app_apply_user_update|schema cache|does not exist/.test(String(e && e.message))) return genericUpdate(fields);
              throw e;
            });
        }
      }
      return genericUpdate(fields);
    },
    delete: async () => {
      let q = supabase.from(p.table).delete().eq('id', String(p.id));
      if (p.parentId !== null) q = q.eq('parent_id', String(p.parentId));
      const { error } = await q;
      if (error) throw error;
    },
    onSnapshot: (next, errorCb) => observe({ table: p.table, parentId: p.parentId, id: p.id, subName: p.subName }, true, next, errorCb)
  };
}

export function collection(db, ...args) {
  const p = parsePath(args);
  return {
    id: p.table,
    table: p.table,
    parentId: p.parentId,
    subName: p.subName,
    path: args.join('/'),
    get: async () => {
      const rows = await selectRows({ table: p.table, parentId: p.parentId, id: null });
      return querySnapshot(rows.map(r => docSnap(r, p.table, p.subName)).filter(Boolean));
    },
    add: async data => {
      const id = crypto.randomUUID();
      await upsertRow({ table: p.table, parentId: p.parentId, id }, sanitize(data));
      return doc(db, ...args, id);
    },
    onSnapshot: (next, errorCb) => observe({ table: p.table, parentId: p.parentId, id: null, subName: p.subName, constraints: [] }, false, next, errorCb)
  };
}

function querySnapshot(docs) {
  return {
    docs,
    empty: docs.length === 0,
    size: docs.length,
    forEach: fn => docs.forEach(fn)
  };
}

export function where(field, op, value) {
  return { type: 'where', field, op, value };
}

export function orderBy(field, direction) {
  return { type: 'orderBy', field, direction: String(direction || 'asc').toLowerCase() };
}

export function limit(n) {
  return { type: 'limit', n };
}

export function query(colRef, ...constraints) {
  return {
    table: colRef.table,
    parentId: colRef.parentId,
    subName: colRef.subName,
    constraints,
    get: async () => {
      const rows = await selectRows({ table: colRef.table, parentId: colRef.parentId, id: null, constraints });
      return querySnapshot(applyConstraints(rows, constraints).map(r => docSnap(r, colRef.table, colRef.subName)).filter(Boolean));
    },
    onSnapshot: (next, errorCb) => observe({ table: colRef.table, parentId: colRef.parentId, id: null, subName: colRef.subName, constraints }, false, next, errorCb)
  };
}

function compare(a, op, b) {
  if (op === '==') return a === b || (a && b && typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));
  if (op === '!=') return a !== b;
  if (op === '>') return a > b;
  if (op === '>=') return a >= b;
  if (op === '<') return a < b;
  if (op === '<=') return a <= b;
  if (op === 'array-contains') return Array.isArray(a) && a.some(x => x === b || JSON.stringify(x) === JSON.stringify(b));
  if (op === 'in') return Array.isArray(b) && b.includes(a);
  return false;
}

function applyConstraints(rows, constraints) {
  let out = rows.slice();
  for (const c of constraints || []) {
    if (c.type === 'where') {
      out = out.filter(r => compare(getPath(hydrate(r.data, null), c.field), c.op, c.value));
    } else if (c.type === 'orderBy') {
      out.sort((a, b) => {
        const av = getPath(hydrate(a.data, null), c.field);
        const bv = getPath(hydrate(b.data, null), c.field);
        const an = av instanceof FsTimestamp ? av.toMillis() : (typeof av === 'number' ? av : String(av || ''));
        const bn = bv instanceof FsTimestamp ? bv.toMillis() : (typeof bv === 'number' ? bv : String(bv || ''));
        if (an < bn) return c.direction === 'desc' ? 1 : -1;
        if (an > bn) return c.direction === 'desc' ? -1 : 1;
        return 0;
      });
    } else if (c.type === 'limit') {
      out = out.slice(0, c.n);
    }
  }
  return out;
}

let channelCounter = 0;
const SAFE_FILTER_VALUE = /^[A-Za-z0-9_.:@-]+$/;

function observe(ref, single, emit, errorCb) {
  let closed = false;
  let loaded = false;
  let lastIds = new Set();   // ids returned by the last fetch
  const wheres = (ref.constraints || []).filter(c => c.type === 'where');
  const delay = single ? 150 : 500;   // whole-collection listeners batch bursts of changes

  const send = async () => {
    if (closed) return;
    try {
      if (single && ref.table === 'users') await waitPending('users//' + ref.id);   // never show a snapshot older than our own pending writes
      const rows = await selectRows(ref);
      if (closed) return;
      lastIds = new Set(rows.map(r => r.id));
      loaded = true;
      if (single) {
        emit(docSnap(rows[0], ref.table, ref.subName));
      } else {
        emit(querySnapshot(applyConstraints(rows, ref.constraints || []).map(r => docSnap(r, ref.table, ref.subName)).filter(Boolean)));
      }
    } catch (e) {
      if (errorCb) errorCb(e);
      else console.warn('[Supabase] listener error:', e.message);
    }
  };

  send();

  let timer = null;
  const schedule = () => {
    if (timer) return;   // a fetch is already queued; it will read the latest data
    timer = setTimeout(() => { timer = null; send(); }, delay);
  };

  const rowMatches = data => {
    try {
      const h = hydrate(data, null);
      return wheres.every(c => compare(getPath(h, c.field), c.op, c.value));
    } catch (e) { return true; }
  };

  // INSERT / UPDATE: only refetch if the row can affect this listener's result
  const onUpsert = payload => {
    const n = payload && payload.new;
    if (!loaded || !n) return schedule();
    if (single) {
      if (n.id !== undefined && String(n.id) !== String(ref.id)) return;
      return schedule();
    }
    if (ref.parentId !== null && ref.parentId !== undefined && n.parent_id !== undefined && String(n.parent_id) !== String(ref.parentId)) return;
    if (wheres.length && n.data && !lastIds.has(n.id) && !rowMatches(n.data)) return;
    schedule();
  };

  // DELETE events cannot be filtered by Supabase, so check the id ourselves
  const onDelete = payload => {
    const oid = payload && payload.old && payload.old.id;
    if (!loaded || oid === undefined) return schedule();
    if (single ? String(oid) === String(ref.id) : lastIds.has(oid)) schedule();
  };

  // Server-side realtime filter: this listener only receives events for its own row / parent
  let filter;
  if (ref.id !== null && ref.id !== undefined) {
    if (SAFE_FILTER_VALUE.test(String(ref.id))) filter = `id=eq.${ref.id}`;
  } else if (ref.parentId !== null && ref.parentId !== undefined) {
    if (SAFE_FILTER_VALUE.test(String(ref.parentId))) filter = `parent_id=eq.${ref.parentId}`;
  }
  const base = { schema: 'public', table: ref.table };
  const withFilter = ev => (filter ? { ...base, event: ev, filter } : { ...base, event: ev });

  let channel = null;
  let paused = false;
  const subscribe = () => {
    if (channel || closed) return;
    const ch = supabase.channel(`app-listener-${++channelCounter}`);
    ch.on('postgres_changes', withFilter('INSERT'), onUpsert);
    ch.on('postgres_changes', withFilter('UPDATE'), onUpsert);
    ch.on('postgres_changes', { ...base, event: 'DELETE' }, onDelete);
    ch.subscribe(status => {
      if (status === 'CHANNEL_ERROR' && errorCb) errorCb(new Error('Supabase realtime channel error'));
    });
    channel = ch;
  };
  const dropChannel = () => {
    if (!channel) return;
    const ch = channel; channel = null;
    supabase.removeChannel(ch);
  };

  // Background-tab pausing (opt-in, see setBackgroundPause): a hidden tab closes its channel so it
  // stops receiving messages; coming back to the tab refetches once and resubscribes.
  const controller = {
    pause() {
      if (closed || paused || !pausable) return;
      paused = true;
      clearTimeout(timer); timer = null;
      dropChannel();
    },
    resume() {
      if (closed || !paused) return;
      paused = false;
      subscribe();
      send();
    }
  };
  const pausable = !BG_KEEP.has(ref.table);
  if (pausable) bgControllers.add(controller);

  if (pausable && bgEnabled && bgPausedNow) paused = true;   // created while the tab is already in the background
  else subscribe();

  return () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    bgControllers.delete(controller);
    dropChannel();
  };
}

// ── Opt-in: pause realtime listeners while the tab is in the background ──
// Off by default so the admin dashboard keeps its live notifications. Players' pages turn it on.
// Tables in BG_KEEP (the Aviator round queue) are never paused.
const BG_KEEP = new Set(['gameRounds']);
const BG_GRACE_MS = 30000;          // brief tab switches don't cause a pause/refetch cycle
const bgControllers = new Set();
let bgEnabled = false, bgPausedNow = false, bgTimer = null, bgBound = false;

function onVisibility() {
  if (!bgEnabled) return;
  clearTimeout(bgTimer);
  if (document.hidden) {
    bgTimer = setTimeout(() => {
      if (!document.hidden) return;
      bgPausedNow = true;
      for (const c of Array.from(bgControllers)) c.pause();
    }, BG_GRACE_MS);
  } else if (bgPausedNow) {
    bgPausedNow = false;
    for (const c of Array.from(bgControllers)) c.resume();
  }
}

export function setBackgroundPause(enabled) {
  bgEnabled = !!enabled;
  if (!bgEnabled) {
    clearTimeout(bgTimer);
    if (bgPausedNow) { bgPausedNow = false; for (const c of Array.from(bgControllers)) c.resume(); }
    return;
  }
  if (!bgBound && typeof document !== 'undefined' && document.addEventListener) {
    bgBound = true;
    document.addEventListener('visibilitychange', onVisibility);
  }
}

// ── Atomic conditional writes (one winner, losers write nothing and cause no realtime traffic) ──
function condFilters(q, ref, conds) {
  if (ref.parentId !== null && ref.parentId !== undefined) q = q.eq('parent_id', String(ref.parentId));
  for (const [field, value] of Object.entries(conds || {})) {
    if (!pushableWhere({ type: 'where', op: '==', field, value })) throw new Error('unsupported condition: ' + field);
    q = q.eq(whereColumn(field), String(value));
  }
  return q;
}

// Replace the document only if every field in `conds` still has the given value. Returns true if written.
export async function setDocIf(ref, conds, data) {
  let q = supabase.from(ref.table)
    .update({ data: dehydrate(sanitize(data)), updated_at: new Date().toISOString() })
    .eq('id', String(ref.id));
  q = condFilters(q, ref, conds);
  const { data: hit, error } = await q.select('id');
  if (error) throw error;
  return !!(hit && hit.length);
}

// Read the document, let compute(data) return the fields to change (or null for "nothing to do"),
// and write them only if nobody modified the row in between. Returns true if written.
export async function updateDocIfUnchanged(ref, compute) {
  let rq = supabase.from(ref.table).select('id,parent_id,data,updated_at').eq('id', String(ref.id));
  if (ref.parentId !== null && ref.parentId !== undefined) rq = rq.eq('parent_id', String(ref.parentId));
  const { data: rows, error: rErr } = await rq;
  if (rErr) throw rErr;
  const row = rows && rows[0];
  if (!row) return false;
  const current = hydrate(row.data, null);
  const fields = compute(current);
  if (!fields) return false;
  const next = { ...current };
  for (const key of Object.keys(fields)) setPath(next, key, sanitize(fields[key]));
  let wq = supabase.from(ref.table)
    .update({ data: dehydrate(next), updated_at: new Date().toISOString() })
    .eq('id', String(ref.id))
    .eq('updated_at', row.updated_at);
  if (ref.parentId !== null && ref.parentId !== undefined) wq = wq.eq('parent_id', String(ref.parentId));
  const { data: hit, error } = await wq.select('id');
  if (error) throw error;
  return !!(hit && hit.length);
}

export function onSnapshot(ref, next, errorCb) {
  return ref.onSnapshot ? ref.onSnapshot(next, errorCb) : observe(ref, false, next, errorCb);
}

export async function getDoc(ref) {
  return ref.get();
}

export async function getDocs(ref) {
  return ref.get ? ref.get() : querySnapshot([]);
}

// Read a whole collection but download only the listed fields (dot paths such as 'stats.deposited').
// For admin lists that don't need entire rows (e.g. the player table, where each row carries a
// growing transactions array). Values keep their JSON types; each doc's data() holds just those fields.
export async function getDocsFields(colRef, fields) {
  const list = Array.from(new Set(fields || []));
  if (!list.length || !list.every(f => SAFE_FIELD.test(String(f)))) throw new Error('getDocsFields: invalid field list');
  const sel = ['id', 'parent_id'].concat(list.map((f, i) => `f${i}:data->${String(f).split('.').join('->')}`)).join(',');
  const rows = [];
  const size = 1000;
  for (let from = 0; from < 1000000; from += size) {
    let q = supabase.from(colRef.table).select(sel);
    if (colRef.parentId !== null && colRef.parentId !== undefined) q = q.eq('parent_id', String(colRef.parentId));
    const { data, error } = await q.order('id', { ascending: true }).range(from, from + size - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < size) break;
  }
  const docs = rows.map(r => {
    const obj = {};
    list.forEach((f, i) => { const v = r['f' + i]; if (v !== null && v !== undefined) setPath(obj, f, v); });
    return docSnap({ id: r.id, parent_id: r.parent_id, data: obj }, colRef.table, colRef.subName);
  });
  return querySnapshot(docs);
}

export async function setDoc(ref, data, options) {
  return ref.set(data, options);
}

export async function updateDoc(ref, fields) {
  return ref.update(fields);
}

export async function deleteDoc(ref) {
  return ref.delete();
}

export async function addDoc(colRef, data) {
  return colRef.add(data);
}

export function serverTimestamp() {
  return FieldValue.serverTimestamp();
}

export function increment(n) {
  return FieldValue.increment(n);
}

export function arrayUnion(...items) {
  return FieldValue.arrayUnion(...items);
}

export function writeBatch() {
  const operations = [];
  const batch = {
    set: (ref, data, options) => { operations.push(() => ref.set(data, options)); return batch; },
    update: (ref, fields) => { operations.push(() => ref.update(fields)); return batch; },
    delete: ref => { operations.push(() => ref.delete()); return batch; },
    commit: async () => { await Promise.all(operations.map(op => op())); operations.length = 0; }
  };
  return batch;
}

export async function runTransaction(db, fn) {
  const tx = {
    get: ref => ref.get(),
    set: (ref, data, options) => ref.set(data, options),
    update: (ref, fields) => ref.update(fields),
    delete: ref => ref.delete()
  };
  return fn(tx);
}

export function getDb() {
  return { type: 'supabase' };
}

const SESSION_KEY = 'sportybet_supabase_session';
const listeners = new Set();

function makeUser(uid, email) {
  return {
    uid,
    email: email || '',
    displayName: '',
    getIdToken: async () => '',
    getIdTokenResult: async () => ({ token: '' })
  };
}

function readRawSession() {
  try { const v = localStorage.getItem(SESSION_KEY); if (v) return v; } catch (e) {}
  try { const v = sessionStorage.getItem(SESSION_KEY); if (v) return v; } catch (e) {}
  try {
    const m = document.cookie.match(new RegExp('(?:^|; )' + SESSION_KEY + '=([^;]*)'));
    if (m) return decodeURIComponent(m[1]);
  } catch (e) {}
  return null;
}

function writeRawSession(value) {
  // value === null clears the session everywhere
  try { value === null ? localStorage.removeItem(SESSION_KEY) : localStorage.setItem(SESSION_KEY, value); } catch (e) {}
  try { value === null ? sessionStorage.removeItem(SESSION_KEY) : sessionStorage.setItem(SESSION_KEY, value); } catch (e) {}
  try {
    document.cookie = value === null
      ? SESSION_KEY + '=; path=/; max-age=0; SameSite=Lax'
      : SESSION_KEY + '=' + encodeURIComponent(value) + '; path=/; max-age=2592000; SameSite=Lax';
  } catch (e) {}
}

function readSession() {
  try {
    const raw = readRawSession();
    if (!raw) return null;
    const s = JSON.parse(raw);
    return s && s.uid ? makeUser(s.uid, s.email) : null;
  } catch (e) {
    return null;
  }
}

let currentUser = readSession();

function setSession(user) {
  currentUser = user;
  writeRawSession(user ? JSON.stringify({ uid: user.uid, email: user.email }) : null);
  for (const fn of Array.from(listeners)) {
    try { fn(currentUser); } catch (e) { console.warn('[Auth] listener error:', e.message); }
  }
}

export const auth = {
  get currentUser() { return currentUser; },
  signOut: async () => { setSession(null); }
};

export function getAuth() {
  return auth;
}

export function onAuthStateChanged(authObj, callback, errorCallback) {
  const fn = user => callback(user);
  listeners.add(fn);
  Promise.resolve().then(() => {
    try { fn(currentUser); } catch (e) { if (errorCallback) errorCallback(e); }
  });
  return () => listeners.delete(fn);
}

export async function signOut() {
  await auth.signOut();
}

async function hashPassword(password, salt) {
  const data = new TextEncoder().encode(`${salt}:${password}`);
  if (globalThis.crypto && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', data);
    const hex = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `sha256$${salt}$${hex}`;
  }
  let h = 2166136261;
  for (const b of data) { h ^= b; h = Math.imul(h, 16777619); }
  return `simple$${salt}$${(h >>> 0).toString(16)}`;
}

async function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3) return false;
  const candidate = await hashPassword(password, parts[1]);
  return candidate === stored;
}

export async function createUserWithEmailAndPassword(authObj, email, password, opts) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized || !password) throw { code: 'auth/invalid-credential', message: 'Email and password are required' };
  const { data: existing, error: lookupError } = await supabase.rpc('app_login', { p_email: normalized });
  if (lookupError) throw lookupError;
  if (existing && existing.length) throw { code: 'auth/email-already-in-use', message: 'Account already exists' };

  const uid = crypto.randomUUID();
  const passwordHash = await hashPassword(password, crypto.randomUUID().slice(0, 12));
  // With deviceKeys the account + device lock are created atomically in Postgres (app_signup_device)
  const deviceKeys = opts && opts.deviceKeys;
  const { error } = deviceKeys
    ? await supabase.rpc('app_signup_device', { p_uid: uid, p_email: normalized, p_password_hash: passwordHash, p_keys: deviceKeys })
    : await supabase.rpc('app_signup', { p_uid: uid, p_email: normalized, p_password_hash: passwordHash });
  if (error) {
    if (error.code === '23505') throw { code: 'auth/email-already-in-use', message: 'Account already exists' };
    const dm = String(error.message || '').match(/device\/[a-z-]+/);
    if (dm) throw { code: dm[0], message: error.message };
    throw error;
  }

  const user = makeUser(uid, normalized);
  setSession(user);
  return { user };
}

export async function signInWithEmailAndPassword(authObj, email, password) {
  const normalized = String(email || '').trim().toLowerCase();
  const { data: rows, error } = await supabase.rpc('app_login', { p_email: normalized });
  if (error) throw error;
  const record = rows && rows[0];
  if (!record) throw { code: 'auth/user-not-found', message: 'User not found' };
  if (!(await verifyPassword(password, record.password_hash))) {
    throw { code: 'auth/wrong-password', message: 'Wrong password' };
  }
  const user = makeUser(record.id, record.email);
  setSession(user);
  return { user };
}

export async function updatePassword(authObj, oldPassword, newPassword) {
  const user = currentUser;
  if (!user) throw { code: 'auth/requires-recent-login', message: 'Please sign in again.' };
  if (!newPassword || String(newPassword).length < 4) throw { code: 'auth/weak-password', message: 'New password must be at least 4 characters.' };
  const { data: rows, error } = await supabase.rpc('app_login', { p_email: user.email });
  if (error) throw error;
  const record = rows && rows[0];
  if (!record || record.id !== user.uid) throw { code: 'auth/user-not-found', message: 'User not found' };
  if (!(await verifyPassword(oldPassword, record.password_hash))) {
    throw { code: 'auth/wrong-password', message: 'Current password is incorrect.' };
  }
  const newHash = await hashPassword(newPassword, crypto.randomUUID().slice(0, 12));
  const { data: ok, error: updErr } = await supabase.rpc('app_change_password', {
    p_uid: user.uid, p_old_hash: record.password_hash, p_new_hash: newHash
  });
  if (updErr) throw updErr;
  if (!ok) throw { code: 'auth/wrong-password', message: 'Password could not be changed. Try again.' };
}

window.addEventListener('storage', event => {
  if (event.key === SESSION_KEY) {
    currentUser = readSession();
    for (const fn of Array.from(listeners)) fn(currentUser);
  }
});
