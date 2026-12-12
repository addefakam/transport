// Payment & exit approval (one-button APPROVE EXIT), gate entries, transaction
// listing and the admin-approved adjustment (void / correction) workflow.
import { plain, plainAll, tx } from '../db.js';
import { audit } from '../audit.js';
import { AppError, bad, conflict, forbidden, localParts, notFound, num, plateKey, round2, settingNum, sha256, str, validatePlate } from '../util.js';
import { raiseAlert } from './alerts.js';
import { flagUnregistered } from './vehicles.js';

function recordAttempt(ctx, plate, vehicleId, officerId, reason) {
  const now = ctx.clock();
  ctx.db.prepare('INSERT INTO exit_attempts(plate,vehicle_id,officer_id,reason,at,local_date) VALUES (?,?,?,?,?,?)')
    .run(plate, vehicleId, officerId, reason, now.toISOString(), localParts(now, ctx.tz).date);
}

/**
 * APPROVE EXIT: the payment officer enters a plate and presses one button.
 * Validates registration and status, prevents duplicates, records the
 * payment + exit transaction and returns the receipt. No other approval needed.
 */
export function approveExit(ctx, user, body, ip) {
  if (user.role !== 'payment_officer') throw forbidden('FORBIDDEN', 'Hojjetaa kaffaltii qofatu ba\'umsa mirkaneessa');
  const { plate, key } = validatePlate(body.plate);
  const idem = body.idempotency_key ? str(body.idempotency_key, { field: 'idempotency_key', max: 80 }) : null;
  const now = ctx.clock();
  const { date, hour } = localParts(now, ctx.tz);

  // Validation failures must persist the attempt + alert, so they are handled
  // in their own committed transaction before the error is returned.
  const fail = (status, code, message, reason, vehicle, alert) => {
    tx(ctx.db, () => {
      recordAttempt(ctx, plate, vehicle?.id ?? null, user.id, reason);
      audit(ctx, user, 'exit.blocked', 'vehicle', vehicle?.id ?? null, { plate, reason }, ip);
    });
    if (alert) alert();
    ctx.bus.emit('event', { type: 'exit_blocked', plate, reason });
    return new AppError(status, code, message, { plate, reason, vehicle: vehicle ? { id: vehicle.id, plate: vehicle.plate, status: vehicle.status } : null });
  };

  if (idem) {
    const existing = ctx.db.prepare('SELECT * FROM transactions WHERE idempotency_key = ?').get(idem);
    if (existing) {
      if (existing.officer_id !== user.id) throw conflict('IDEMPOTENCY_CONFLICT', 'Idempotency key reused');
      return { transaction: receiptView(ctx, existing.id), replayed: true };
    }
  }

  const vehicle = ctx.db.prepare(`SELECT v.*, r.fee, r.code route_code, r.name route_name, r.active route_active
                                  FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.plate_key = ?`).get(key);
  if (!vehicle) {
    throw fail(404, 'VEHICLE_NOT_REGISTERED', `Akeekkachiisa: konkolaataan ${plate} sirna keessatti hin galmoofne. Ba'uun hin hayyamamu.`,
      'unregistered', null, () => flagUnregistered(ctx, plate, 'exit_gate', user.id));
  }
  if (vehicle.status !== 'active') {
    throw fail(409, 'VEHICLE_NOT_ACTIVE',
      `Akeekkachiisa: konkolaataan ${vehicle.plate} ${vehicle.status === 'suspended' ? 'tajaajila irraa dhaabbateera' : 'tajaajila irraa ba\'eera'}. Ba'uun hin hayyamamu.`,
      vehicle.status, vehicle, () => raiseAlert(ctx, {
        type: 'blocked_vehicle', severity: 'high', title: 'Konkolaataa hayyama hin qabne ba\'uu yaale',
        message: `${vehicle.plate} (haala: ${vehicle.status}) karra ba'umsaa irratti argame — ${user.full_name}.`,
        ref_type: 'vehicle', ref_id: vehicle.id, dedup_key: `blocked:${vehicle.id}:${date}:${hour}`
      }));
  }
  if (!vehicle.route_active) {
    throw fail(409, 'ROUTE_INACTIVE', `Kallattiin tajaajilaa ${vehicle.route_code} amma hojii irra hin jiru.`, 'route_inactive', vehicle);
  }
  const cooldown = settingNum(ctx.db, 'exit_cooldown_minutes', 20);
  const last = ctx.db.prepare(`SELECT * FROM transactions WHERE vehicle_id = ? AND status != 'voided' ORDER BY created_at DESC LIMIT 1`).get(vehicle.id);
  if (last && now.getTime() - Date.parse(last.created_at) < cooldown * 60_000) {
    const mins = Math.round((now.getTime() - Date.parse(last.created_at)) / 60000);
    throw fail(409, 'DUPLICATE_EXIT',
      `Transaction irra deddeebi'aa: ${vehicle.plate} daqiiqaa ${mins} dura (${last.tx_no}) ba'umsi galmaa'eera.`,
      'duplicate', vehicle, () => raiseAlert(ctx, {
        type: 'duplicate_transaction', severity: 'medium', title: 'Transaction irra deddeebi\'amuu yaale',
        message: `${vehicle.plate}: ${user.full_name} daqiiqaa ${mins} booda ba'umsa lammataa galmeessuu yaale (kan duraa ${last.tx_no}).`,
        ref_type: 'transaction', ref_id: last.id, dedup_key: `dup:${vehicle.id}:${last.id}:${user.id}`
      }));
  }

  const result = tx(ctx.db, () => {
    const seq = ctx.db.prepare('SELECT COUNT(*) n FROM transactions WHERE local_date = ?').get(date).n + 1;
    const txNo = `EX-${date.replaceAll('-', '')}-${String(seq).padStart(5, '0')}`;
    const amount = round2(vehicle.fee);
    const createdAt = now.toISOString();
    const receiptHash = sha256([txNo, vehicle.id, vehicle.plate, vehicle.route_id, amount, user.id, createdAt].join('|'));
    const r = ctx.db.prepare(`INSERT INTO transactions(tx_no,vehicle_id,plate,route_id,amount,effective_amount,officer_id,officer_name,
        created_at,local_date,local_hour,idempotency_key,status,receipt_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'completed', ?)`)
      .run(txNo, vehicle.id, vehicle.plate, vehicle.route_id, amount, amount, user.id, user.full_name, createdAt, date, hour, idem, receiptHash);
    const id = Number(r.lastInsertRowid);
    audit(ctx, user, 'exit.approve', 'transaction', id, { tx_no: txNo, plate: vehicle.plate, amount, route: vehicle.route_code }, ip);
    return id;
  });
  const receipt = receiptView(ctx, result);
  ctx.bus.emit('event', { type: 'exit', transaction: receipt });
  return { transaction: receipt, replayed: false };
}

export function receiptView(ctx, id) {
  return plain(ctx.db.prepare(`SELECT t.*, r.code route_code, r.name route_name, r.origin, r.destination,
      v.driver_name, v.owner_name, v.vehicle_type
      FROM transactions t JOIN routes r ON r.id = t.route_id JOIN vehicles v ON v.id = t.vehicle_id WHERE t.id = ?`).get(id));
}

/** Quick plate lookup for the payment screen (shows status before approving). */
export function exitPreview(ctx, plate) {
  const key = plateKey(plate);
  const v = ctx.db.prepare(`SELECT v.id, v.plate, v.status, v.driver_name, v.vehicle_type, r.code route_code, r.name route_name, r.fee
                            FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.plate_key = ?`).get(key);
  if (!v) return { registered: false };
  const last = ctx.db.prepare(`SELECT tx_no, created_at FROM transactions WHERE vehicle_id = ? AND status != 'voided' ORDER BY created_at DESC LIMIT 1`).get(v.id);
  return { registered: true, vehicle: plain(v), last_exit: plain(last) };
}

// ---------------------------------------------------------------- entries
export function recordEntry(ctx, user, body, ip) {
  const { plate, key } = validatePlate(body.plate);
  const now = ctx.clock();
  const v = ctx.db.prepare('SELECT id, plate, status FROM vehicles WHERE plate_key = ?').get(key);
  const id = tx(ctx.db, () => {
    const r = ctx.db.prepare('INSERT INTO entries(vehicle_id,plate,recorded_by,at,local_date) VALUES (?,?,?,?,?)')
      .run(v?.id ?? null, v?.plate ?? plate, user.id, now.toISOString(), localParts(now, ctx.tz).date);
    audit(ctx, user, 'entry.record', 'entry', Number(r.lastInsertRowid), { plate, registered: !!v }, ip);
    return Number(r.lastInsertRowid);
  });
  if (!v) flagUnregistered(ctx, plate, 'entry_gate', id);
  ctx.bus.emit('event', { type: 'entry', plate });
  return { id, registered: !!v, vehicle: v ? plain(v) : null };
}

// ---------------------------------------------------------- transactions
export function listTransactions(ctx, f = {}) {
  const where = [];
  const args = [];
  if (f.officer_id) { where.push('t.officer_id = ?'); args.push(Number(f.officer_id)); }
  if (f.from) { where.push('t.local_date >= ?'); args.push(f.from); }
  if (f.to) { where.push('t.local_date <= ?'); args.push(f.to); }
  if (f.plate) { where.push('t.vehicle_id IN (SELECT id FROM vehicles WHERE plate_key LIKE ?)'); args.push(`%${plateKey(f.plate)}%`); }
  if (f.route_id) { where.push('t.route_id = ?'); args.push(Number(f.route_id)); }
  if (f.status) { where.push('t.status = ?'); args.push(f.status); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Number(f.limit) || 100, 2000);
  const rows = plainAll(ctx.db.prepare(`SELECT t.*, r.code route_code,
      (SELECT COUNT(*) FROM tx_adjustments a WHERE a.tx_id = t.id AND a.state = 'pending') pending_adjustments
      FROM transactions t JOIN routes r ON r.id = t.route_id ${w} ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, Number(f.offset) || 0));
  const sum = plain(ctx.db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN status != 'voided' THEN effective_amount END),0) total
                                    FROM transactions t ${w}`).get(...args));
  return { rows, total: sum.n, amount: sum.total };
}

export function getTransaction(ctx, id) {
  const t = receiptView(ctx, id);
  if (!t) throw notFound('TX_NOT_FOUND', 'Transaction hin argamne');
  t.adjustments = plainAll(ctx.db.prepare(`SELECT a.*, ru.full_name requested_by_name, du.full_name decided_by_name
      FROM tx_adjustments a JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by
      WHERE tx_id = ? ORDER BY requested_at`).all(id));
  return t;
}

// ------------------------------------------------------------- adjustments
export function requestAdjustment(ctx, user, txId, body, ip) {
  const t = ctx.db.prepare('SELECT * FROM transactions WHERE id = ?').get(txId);
  if (!t) throw notFound('TX_NOT_FOUND', 'Transaction hin argamne');
  if (user.role === 'payment_officer' && t.officer_id !== user.id) throw forbidden('FORBIDDEN', 'Transaction kee qofa sirreessuuf gaafachuu dandeessa');
  if (t.status === 'voided') throw conflict('TX_VOIDED', 'Transaction kun duraan haqameera');
  const type = body.type;
  if (!['void', 'correct'].includes(type)) throw bad('VALIDATION', 'type invalid', { field: 'type' });
  const reason = str(body.reason, { field: 'reason', required: true, min: 5, max: 500 });
  const newAmount = type === 'correct' ? round2(num(body.new_amount, { field: 'new_amount', required: true, min: 0, max: 1_000_000 })) : null;
  if (type === 'correct' && newAmount === t.effective_amount) throw bad('NO_CHANGE', 'Hanga haaraan kan duraa wajjin tokko');
  const id = tx(ctx.db, () => {
    if (ctx.db.prepare("SELECT 1 FROM tx_adjustments WHERE tx_id = ? AND state = 'pending'").get(txId)) {
      throw conflict('PENDING_REQUEST', 'Gaaffiin sirreeffamaa murtoo eegu duraan jira');
    }
    const r = ctx.db.prepare(`INSERT INTO tx_adjustments(tx_id,type,new_amount,reason,requested_by,requested_at) VALUES (?,?,?,?,?,?)`)
      .run(txId, type, newAmount, reason, user.id, ctx.clock().toISOString());
    const aid = Number(r.lastInsertRowid);
    audit(ctx, user, 'tx.adjustment.request', 'tx_adjustment', aid, { tx_no: t.tx_no, type, new_amount: newAmount, old_amount: t.effective_amount, reason }, ip);
    return aid;
  });
  raiseAlert(ctx, {
    type: 'adjustment_requested', severity: 'medium',
    title: type === 'void' ? 'Gaaffii transaction haquu' : 'Gaaffii transaction sirreessuu',
    message: `${t.tx_no} (${t.plate}, ${t.effective_amount}) — ${user.full_name}: ${reason}`,
    ref_type: 'transaction', ref_id: txId, dedup_key: `adjreq:${id}`
  });
  return plain(ctx.db.prepare('SELECT * FROM tx_adjustments WHERE id = ?').get(id));
}

export function listAdjustments(ctx, { state, requested_by } = {}) {
  const where = [];
  const args = [];
  if (state) { where.push('a.state = ?'); args.push(state); }
  if (requested_by) { where.push('a.requested_by = ?'); args.push(requested_by); }
  return plainAll(ctx.db.prepare(`SELECT a.*, t.tx_no, t.plate, t.amount, t.effective_amount, t.officer_name, t.created_at tx_created_at,
      ru.full_name requested_by_name, du.full_name decided_by_name
      FROM tx_adjustments a JOIN transactions t ON t.id = a.tx_id JOIN users ru ON ru.id = a.requested_by
      LEFT JOIN users du ON du.id = a.decided_by ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY a.requested_at DESC LIMIT 300`).all(...args));
}

export function decideAdjustment(ctx, user, id, approve, note, ip) {
  const now = ctx.clock().toISOString();
  const res = tx(ctx.db, () => {
    const a = ctx.db.prepare('SELECT * FROM tx_adjustments WHERE id = ?').get(id);
    if (!a) throw notFound('ADJ_NOT_FOUND', 'Gaaffiin hin argamne');
    if (a.state !== 'pending') throw conflict('ALREADY_DECIDED', 'Gaaffiin kun duraan murtaa\'eera');
    const t = ctx.db.prepare('SELECT * FROM transactions WHERE id = ?').get(a.tx_id);
    const cleanNote = str(note, { field: 'note', max: 500 });
    ctx.db.prepare('UPDATE tx_adjustments SET state=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?')
      .run(approve ? 'approved' : 'rejected', user.id, now, cleanNote, id);
    if (approve) {
      if (a.type === 'void') {
        ctx.db.prepare("UPDATE transactions SET status = 'voided', effective_amount = 0 WHERE id = ?").run(a.tx_id);
      } else {
        ctx.db.prepare("UPDATE transactions SET status = 'corrected', effective_amount = ? WHERE id = ?").run(a.new_amount, a.tx_id);
      }
      ctx.db.prepare('UPDATE tx_adjustments SET applied = 1 WHERE id = ?').run(id);
    }
    audit(ctx, user, approve ? 'tx.adjustment.approve' : 'tx.adjustment.reject', 'tx_adjustment', id,
      { tx_no: t.tx_no, type: a.type, old_amount: t.effective_amount, new_amount: a.type === 'void' ? 0 : a.new_amount, note: cleanNote, self_approved: a.requested_by === user.id }, ip);
    return { a, t };
  });
  if (approve) {
    raiseAlert(ctx, {
      type: 'adjustment_applied', severity: res.a.requested_by === user.id ? 'high' : 'medium',
      title: res.a.type === 'void' ? 'Transaction haqame' : 'Transaction sirreeffame',
      message: `${res.t.tx_no} (${res.t.plate}): ${res.t.effective_amount} → ${res.a.type === 'void' ? 0 : res.a.new_amount}. Mirkaneessaa: ${user.full_name}${res.a.requested_by === user.id ? ' (gaafataa fi mirkaneessaan tokko)' : ''}.`,
      ref_type: 'transaction', ref_id: res.t.id, dedup_key: `adjapplied:${id}`
    });
  }
  ctx.bus.emit('event', { type: 'adjustment', id });
  return plain(ctx.db.prepare('SELECT * FROM tx_adjustments WHERE id = ?').get(id));
}
