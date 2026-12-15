const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://oomcbuiugvgdszdrlbbj.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_cnOHqQizHEQLtZwQcXMz1Q_jczbZqHt';

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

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
function isSentinel(v) { return v && typeof v === 'object' && v[SENTINEL] === true; }
function sentinel(type, payload) { return { [SENTINEL]: true, type, payload }; }

const FieldValue = {
  serverTimestamp: () => sentinel('timestamp', null),
  increment: n => sentinel('increment', n),
  arrayUnion: (...items) => sentinel('arrayUnion', items)
};

function resolveSentinel(current, s) {
  if (s.type === 'timestamp') return new Date().toISOString();
  if (s.type === 'increment') return (typeof current === 'number' && isFinite(current) ? current : 0) + Number(s.payload || 0);
  if (s.type === 'arrayUnion') {
    const arr = Array.isArray(current) ? current.slice() : [];
    for (const item of s.payload) {
      const marker = JSON.stringify(item);
      if (!arr.some(x => JSON.stringify(x) === marker)) arr.push(item);
    }
    return arr;
  }
  return current;
}

function sanitize(value) {
  if (isSentinel(value)) return resolveSentinel(undefined, value);
  if (value instanceof FsTimestamp) return value.toJSON();
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = sanitize(value[k]);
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

function whereClause(field) {
  const parts = String(field).split('.').map(p => p.replace(/"/g, ''));
  if (parts.length === 1) return `data->>${parts[0]}`;
  return `data->${parts.slice(0, -1).join('->')}->>${parts[parts.length - 1]}`;
}

async function selectRows(collectionName, id, constraints) {
  let q = supabase.from(collectionName).select('id,parent_id,data');
  if (id !== undefined && id !== null) q = q.eq('id', String(id));
  for (const c of constraints || []) {
    if (c.type === 'where' && (c.op === '==' || c.op === 'eq')) q = q.eq(whereClause(c.field), c.value);
    if (c.type === 'limit') q = q.limit(c.n);
  }
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

async function writeRow(collectionName, id, data) {
  const { error } = await supabase.from(collectionName).upsert({
    id: String(id),
    parent_id: null,
    data: dehydrate(data),
    updated_at: new Date().toISOString()
  }, { onConflict: 'id' });
  if (error) throw error;
}

function docSnapshot(collectionName, row, id) {
  return {
    id: id || row.id,
    exists: !!row,
    data: () => (row ? hydrate(row.data, null) : undefined)
  };
}

function makeDocRef(collectionName, id) {
  return {
    __collection: collectionName,
    id,
    get: async () => docSnapshot(collectionName, (await selectRows(collectionName, id))[0], id),
    set: async (data, options) => {
      if (options && options.merge) {
        const rows = await selectRows(collectionName, id);
        const current = rows[0] ? hydrate(rows[0].data, null) : {};
        data = { ...current, ...data };
      }
      await writeRow(collectionName, id, sanitize(data));
    },
    update: async fields => {
      const rows = await selectRows(collectionName, id);
      const current = rows[0] ? hydrate(rows[0].data, null) : {};
      const next = { ...current };
      for (const key of Object.keys(fields)) {
        const value = fields[key];
        if (isSentinel(value)) setPath(next, key, resolveSentinel(getPath(next, key), value));
        else setPath(next, key, sanitize(value));
      }
      await writeRow(collectionName, id, next);
    },
    delete: async () => {
      const { error } = await supabase.from(collectionName).delete().eq('id', String(id));
      if (error) throw error;
    }
  };
}

function makeQuery(collectionName, constraints) {
  return {
    __collection: collectionName,
    where: (field, op, value) => makeQuery(collectionName, constraints.concat([{ type: 'where', field, op, value }])),
    limit: n => makeQuery(collectionName, constraints.concat([{ type: 'limit', n }])),
    get: async () => {
      const rows = await selectRows(collectionName, null, constraints);
      return {
        empty: rows.length === 0,
        docs: rows.map(row => ({
          id: row.id,
          data: () => hydrate(row.data, null),
          ref: makeDocRef(collectionName, row.id)
        }))
      };
    }
  };
}

const db = {
  collection: name => ({
    id: name,
    doc: id => makeDocRef(name, id),
    where: (field, op, value) => makeQuery(name, [{ type: 'where', field, op, value }]),
    get: () => makeQuery(name, []).get()
  }),
  runTransaction: async fn => {
    const tx = {
      get: async ref => docSnapshot(ref.__collection, (await selectRows(ref.__collection, ref.id))[0], ref.id),
      set: (ref, data) => ref.set(data),
      update: (ref, data) => ref.update(data)
    };
    return fn(tx);
  }
};

module.exports = { db, FieldValue, supabase };
