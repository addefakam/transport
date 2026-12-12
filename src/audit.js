// Append-only, hash-chained audit trail. Each entry stores the hash of the
// previous entry, so any tampering with stored rows breaks the chain and is
// detected by verifyAudit().
import { sha256 } from './util.js';

const GENESIS = '0'.repeat(64);

function entryHash(e) {
  return sha256([e.prev_hash, e.at, e.user_id ?? '', e.username ?? '', e.role ?? '', e.action,
    e.entity ?? '', e.entity_id ?? '', e.detail ?? '', e.ip ?? ''].join('|'));
}

/**
 * Record who did what, when.
 * @param ctx  {db, clock}
 * @param actor {id, username, role} | null (system)
 */
export function audit(ctx, actor, action, entity = null, entityId = null, detail = null, ip = null) {
  const { db } = ctx;
  const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get();
  const e = {
    at: ctx.clock().toISOString(),
    user_id: actor?.id ?? null,
    username: actor?.username ?? 'system',
    role: actor?.role ?? 'system',
    action,
    entity,
    entity_id: entityId == null ? null : String(entityId),
    detail: detail == null ? null : JSON.stringify(detail),
    ip,
    prev_hash: last ? last.hash : GENESIS
  };
  e.hash = entryHash(e);
  db.prepare(`INSERT INTO audit_log(at,user_id,username,role,action,entity,entity_id,detail,ip,prev_hash,hash)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(e.at, e.user_id, e.username, e.role, e.action, e.entity, e.entity_id, e.detail, e.ip, e.prev_hash, e.hash);
  return e;
}

export function verifyAudit(db) {
  let prev = GENESIS;
  let count = 0;
  for (const row of db.prepare('SELECT * FROM audit_log ORDER BY id').iterate()) {
    if (row.prev_hash !== prev || entryHash(row) !== row.hash) {
      return { valid: false, brokenAt: row.id, checked: count };
    }
    prev = row.hash;
    count++;
  }
  return { valid: true, checked: count };
}
