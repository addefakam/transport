// Append-only, hash-chained audit trail. Each entry stores the hash of the
// previous entry, so any tampering with stored rows breaks the chain and is
// detected by verifyAudit(). Appends are serialised with a transaction-level
// advisory lock so concurrent serverless instances keep one linear chain.
import { sha256 } from './util.js';

const GENESIS = '0'.repeat(64);
const AUDIT_LOCK = 4242001;

function entryHash(e) {
  return sha256([e.prev_hash, e.at, e.user_id ?? '', e.username ?? '', e.role ?? '', e.action,
    e.entity ?? '', e.entity_id ?? '', e.detail ?? '', e.ip ?? ''].join('|'));
}

/**
 * Record who did what, when. Uses the caller's transaction when ctx.db is one.
 * @param ctx   { db, clock }
 * @param actor { id, username, role } | null (system)
 */
export async function audit(ctx, actor, action, entity = null, entityId = null, detail = null, ip = null) {
  if (!ctx.db.inTx) return ctx.db.tx((t) => audit({ ...ctx, db: t }, actor, action, entity, entityId, detail, ip));
  const t = ctx.db;
  await t.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_LOCK]);
  const last = await t.one('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
  const e = {
    at: ctx.clock().toISOString(),
    user_id: actor?.id ?? null,
    username: actor?.username ?? 'system',
    role: actor?.role ?? 'system',
    action,
    entity,
    entity_id: entityId == null ? null : String(entityId),
    detail: detail == null ? null : JSON.stringify(detail),
    ip: ip || null,
    prev_hash: last ? last.hash : GENESIS
  };
  e.hash = entryHash(e);
  await t.run(`INSERT INTO audit_log(at,user_id,username,role,action,entity,entity_id,detail,ip,prev_hash,hash)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  e.at, e.user_id, e.username, e.role, e.action, e.entity, e.entity_id, e.detail, e.ip, e.prev_hash, e.hash);
  return e;
}

export async function verifyAudit(db) {
  let prev = GENESIS;
  let count = 0;
  let after = 0;
  for (;;) {
    const rows = await db.all('SELECT * FROM audit_log WHERE id > ? ORDER BY id LIMIT 2000', after);
    if (!rows.length) break;
    for (const row of rows) {
      if (row.prev_hash !== prev || entryHash(row) !== row.hash) return { valid: false, brokenAt: Number(row.id), checked: count };
      prev = row.hash;
      count++;
      after = row.id;
    }
  }
  return { valid: true, checked: count };
}
