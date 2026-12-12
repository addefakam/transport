// Payment & exit approval (one-button APPROVE EXIT), gate entries, transaction
// listing and the admin-approved adjustment (void / correction) workflow.
import { audit } from '../audit.js';
import { publish } from '../live.js';
import { AppError, bad, conflict, forbidden, localParts, notFound, num, plateKey, round2, settingNum, sha256, str, validatePlate } from '../util.js';
import { raiseAlert } from './alerts.js';
import { flagUnregistered } from './vehicles.js';

const withDb = (ctx, t) => ({ ...ctx, db: t });

/**
 * APPROVE EXIT: the payment officer enters a plate and presses one button.
 * Validates registration and status, prevents duplicates, records the
 * payment + exit transaction and returns the receipt. No other approval needed.
 *
 * Concurrency: the vehicle row is locked (SELECT … FOR UPDATE) for the whole
 * check-and-insert, so two officers pressing at once yield exactly one exit.
 */
export async function approveExit(ctx, user, body, ip) {
  if (user.role !== 'payment_officer') throw forbidden('FORBIDDEN', 'Hojjetaa kaffaltii qofatu ba\'umsa mirkaneessa');
  const { plate, key } = validatePlate(body.plate);
  const idem = body.idempotency_key ? str(body.idempotency_key, { field: 'idempotency_key', max: 80 }) : null;
  const now = ctx.clock();
  const { date, hour } = localParts(now, ctx.tz);
  const cooldown = await settingNum(ctx.db, 'exit_cooldown_minutes', 20);

  const replay = async () => {
    const existing = await ctx.db.one('SELECT id, officer_id FROM transactions WHERE idempotency_key = ?', idem);
    if (!existing) return null;
    if (existing.officer_id !== user.id) throw conflict('IDEMPOTENCY_CONFLICT', 'Idempotency key reused');
    return { transaction: await receiptView(ctx, existing.id), replayed: true };
  };
  if (idem) { const r = await replay(); if (r) return r; }

  let outcome;
  try {
    outcome = await ctx.db.tx(async (t) => {
      const vehicle = await t.one(`SELECT v.*, r.fee, r.code route_code, r.name route_name, r.active route_active
                                   FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.plate_key = ? FOR UPDATE OF v`, key);
      if (!vehicle) return { fail: 'unregistered' };
      if (vehicle.status !== 'active') return { fail: vehicle.status, vehicle };
      if (!vehicle.route_active) return { fail: 'route_inactive', vehicle };
      const last = await t.one(`SELECT * FROM transactions WHERE vehicle_id = ? AND status != 'voided' ORDER BY created_at DESC LIMIT 1`, vehicle.id);
      if (last && now.getTime() - Date.parse(last.created_at) < cooldown * 60_000) return { fail: 'duplicate', vehicle, last };

      const seq = (await t.one(`INSERT INTO daily_counters(local_date, n) VALUES (?, 1)
                                ON CONFLICT (local_date) DO UPDATE SET n = daily_counters.n + 1 RETURNING n`, date)).n;
      const txNo = `EX-${date.replaceAll('-', '')}-${String(seq).padStart(5, '0')}`;
      const amount = round2(vehicle.fee);
      const createdAt = now.toISOString();
      const receiptHash = sha256([txNo, vehicle.id, vehicle.plate, vehicle.route_id, amount, user.id, createdAt].join('|'));
      const row = await t.one(`INSERT INTO transactions(tx_no,vehicle_id,plate,route_id,amount,effective_amount,officer_id,officer_name,
          created_at,local_date,local_hour,idempotency_key,status,receipt_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'completed',?) RETURNING id`,
      txNo, vehicle.id, vehicle.plate, vehicle.route_id, amount, amount, user.id, user.full_name, createdAt, date, hour, idem, receiptHash);
      await audit(withDb(ctx, t), user, 'exit.approve', 'transaction', row.id, { tx_no: txNo, plate: vehicle.plate, amount, route: vehicle.route_code }, ip);
      return { id: row.id };
    });
  } catch (e) {
    // Same idempotency key submitted concurrently: return the winner.
    if (e.code === '23505' && idem) { const r = await replay(); if (r) return r; }
    throw e;
  }

  if (outcome.fail) {
    const { vehicle, last } = outcome;
    const reason = outcome.fail;
    await ctx.db.tx(async (t) => {
      await t.run('INSERT INTO exit_attempts(plate,vehicle_id,officer_id,reason,at,local_date) VALUES (?,?,?,?,?,?)',
        plate, vehicle?.id ?? null, user.id, reason, now.toISOString(), date);
      await audit(withDb(ctx, t), user, 'exit.blocked', 'vehicle', vehicle?.id ?? null, { plate, reason }, ip);
    });
    await publish(ctx, { type: 'exit_blocked', plate, reason });
    const vInfo = vehicle ? { id: vehicle.id, plate: vehicle.plate, status: vehicle.status } : null;
    if (reason === 'unregistered') {
      await flagUnregistered(ctx, plate, 'exit_gate', user.id);
      throw new AppError(404, 'VEHICLE_NOT_REGISTERED', `Akeekkachiisa: konkolaataan ${plate} sirna keessatti hin galmoofne. Ba'uun hin hayyamamu.`, { plate, reason, vehicle: null });
    }
    if (reason === 'suspended' || reason === 'retired') {
      await raiseAlert(ctx, {
        type: 'blocked_vehicle', severity: 'high', title: 'Konkolaataa hayyama hin qabne ba\'uu yaale',
        message: `${vehicle.plate} (haala: ${vehicle.status}) karra ba'umsaa irratti argame — ${user.full_name}.`,
        ref_type: 'vehicle', ref_id: vehicle.id, dedup_key: `blocked:${vehicle.id}:${date}:${hour}`
      });
      throw new AppError(409, 'VEHICLE_NOT_ACTIVE',
        `Akeekkachiisa: konkolaataan ${vehicle.plate} ${vehicle.status === 'suspended' ? 'tajaajila irraa dhaabbateera' : 'tajaajila irraa ba\'eera'}. Ba'uun hin hayyamamu.`,
        { plate, reason, vehicle: vInfo });
    }
    if (reason === 'route_inactive') {
      throw new AppError(409, 'ROUTE_INACTIVE', `Kallattiin tajaajilaa ${vehicle.route_code} amma hojii irra hin jiru.`, { plate, reason, vehicle: vInfo });
    }
    const mins = Math.round((now.getTime() - Date.parse(last.created_at)) / 60000);
    await raiseAlert(ctx, {
      type: 'duplicate_transaction', severity: 'medium', title: 'Transaction irra deddeebi\'amuu yaale',
      message: `${vehicle.plate}: ${user.full_name} daqiiqaa ${mins} booda ba'umsa lammataa galmeessuu yaale (kan duraa ${last.tx_no}).`,
      ref_type: 'transaction', ref_id: last.id, dedup_key: `dup:${vehicle.id}:${last.id}:${user.id}`
    });
    throw new AppError(409, 'DUPLICATE_EXIT', `Transaction irra deddeebi'aa: ${vehicle.plate} daqiiqaa ${mins} dura (${last.tx_no}) ba'umsi galmaa'eera.`,
      { plate, reason, vehicle: vInfo });
  }

  const receipt = await receiptView(ctx, outcome.id);
  await publish(ctx, { type: 'exit', transaction: receipt });
  return { transaction: receipt, replayed: false };
}

export async function receiptView(ctx, id) {
  return ctx.db.one(`SELECT t.*, r.code route_code, r.name route_name, r.origin, r.destination,
      v.driver_name, v.owner_name, v.vehicle_type
      FROM transactions t JOIN routes r ON r.id = t.route_id JOIN vehicles v ON v.id = t.vehicle_id WHERE t.id = ?`, id);
}

/** Quick plate lookup for the payment screen (shows status before approving). */
export async function exitPreview(ctx, plate) {
  const key = plateKey(plate);
  const v = await ctx.db.one(`SELECT v.id, v.plate, v.status, v.driver_name, v.vehicle_type, r.code route_code, r.name route_name, r.fee
                              FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.plate_key = ?`, key);
  if (!v) return { registered: false };
  const last = await ctx.db.one(`SELECT tx_no, created_at FROM transactions WHERE vehicle_id = ? AND status != 'voided' ORDER BY created_at DESC LIMIT 1`, v.id);
  return { registered: true, vehicle: v, last_exit: last || null };
}

// ---------------------------------------------------------------- entries
export async function recordEntry(ctx, user, body, ip) {
  const { plate, key } = validatePlate(body.plate);
  const now = ctx.clock();
  const v = await ctx.db.one('SELECT id, plate, status FROM vehicles WHERE plate_key = ?', key);
  const id = await ctx.db.tx(async (t) => {
    const r = await t.one('INSERT INTO entries(vehicle_id,plate,recorded_by,at,local_date) VALUES (?,?,?,?,?) RETURNING id',
      v?.id ?? null, v?.plate ?? plate, user.id, now.toISOString(), localParts(now, ctx.tz).date);
    await audit(withDb(ctx, t), user, 'entry.record', 'entry', r.id, { plate, registered: !!v }, ip);
    return r.id;
  });
  if (!v) await flagUnregistered(ctx, plate, 'entry_gate', id);
  await publish(ctx, { type: 'entry', plate });
  return { id, registered: !!v, vehicle: v || null };
}

// ---------------------------------------------------------- transactions
export async function listTransactions(ctx, f = {}) {
  const where = [];
  const args = [];
  if (f.officer_id) { where.push('t.officer_id = ?'); args.push(Number(f.officer_id)); }
  if (f.from) { where.push('t.local_date >= ?'); args.push(f.from); }
  if (f.to) { where.push('t.local_date <= ?'); args.push(f.to); }
  if (f.plate) { where.push('t.vehicle_id IN (SELECT id FROM vehicles WHERE plate_key LIKE ?)'); args.push(`%${plateKey(f.plate)}%`); }
  if (f.route_id) { where.push('t.route_id = ?'); args.push(Number(f.route_id)); }
  if (f.status) { where.push('t.status = ?'); args.push(String(f.status)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Number(f.limit) || 100, 2000);
  const [rows, sum] = await Promise.all([
    ctx.db.all(`SELECT t.*, r.code route_code,
        (SELECT COUNT(*) FROM tx_adjustments a WHERE a.tx_id = t.id AND a.state = 'pending') pending_adjustments
        FROM transactions t JOIN routes r ON r.id = t.route_id ${w} ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`,
    ...args, limit, Number(f.offset) || 0),
    ctx.db.one(`SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN status != 'voided' THEN effective_amount END),0) total FROM transactions t ${w}`, ...args)
  ]);
  return { rows, total: sum.n, amount: sum.total };
}

export async function getTransaction(ctx, id) {
  const t = await receiptView(ctx, id);
  if (!t) throw notFound('TX_NOT_FOUND', 'Transaction hin argamne');
  t.adjustments = await ctx.db.all(`SELECT a.*, ru.full_name requested_by_name, du.full_name decided_by_name
      FROM tx_adjustments a JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by
      WHERE tx_id = ? ORDER BY requested_at`, id);
  return t;
}

// ------------------------------------------------------------- adjustments
export async function requestAdjustment(ctx, user, txId, body, ip) {
  const t = await ctx.db.one('SELECT * FROM transactions WHERE id = ?', txId);
  if (!t) throw notFound('TX_NOT_FOUND', 'Transaction hin argamne');
  if (user.role === 'payment_officer' && t.officer_id !== user.id) throw forbidden('FORBIDDEN', 'Transaction kee qofa sirreessuuf gaafachuu dandeessa');
  if (t.status === 'voided') throw conflict('TX_VOIDED', 'Transaction kun duraan haqameera');
  const type = body.type;
  if (!['void', 'correct'].includes(type)) throw bad('VALIDATION', 'type invalid', { field: 'type' });
  const reason = str(body.reason, { field: 'reason', required: true, min: 5, max: 500 });
  const newAmount = type === 'correct' ? round2(num(body.new_amount, { field: 'new_amount', required: true, min: 0, max: 1_000_000 })) : null;
  if (type === 'correct' && newAmount === t.effective_amount) throw bad('NO_CHANGE', 'Hanga haaraan kan duraa wajjin tokko');
  let row;
  try {
    row = await ctx.db.tx(async (tx) => {
      const r = await tx.one(`INSERT INTO tx_adjustments(tx_id,type,new_amount,reason,requested_by,requested_at) VALUES (?,?,?,?,?,?) RETURNING *`,
        txId, type, newAmount, reason, user.id, ctx.clock().toISOString());
      await audit(withDb(ctx, tx), user, 'tx.adjustment.request', 'tx_adjustment', r.id,
        { tx_no: t.tx_no, type, new_amount: newAmount, old_amount: t.effective_amount, reason }, ip);
      return r;
    });
  } catch (e) {
    if (e.code === '23505') throw conflict('PENDING_REQUEST', 'Gaaffiin sirreeffamaa murtoo eegu duraan jira');
    throw e;
  }
  await raiseAlert(ctx, {
    type: 'adjustment_requested', severity: 'medium',
    title: type === 'void' ? 'Gaaffii transaction haquu' : 'Gaaffii transaction sirreessuu',
    message: `${t.tx_no} (${t.plate}, ${t.effective_amount}) — ${user.full_name}: ${reason}`,
    ref_type: 'transaction', ref_id: txId, dedup_key: `adjreq:${row.id}`
  });
  await publish(ctx, { type: 'adjustment', id: row.id });
  return row;
}

export async function listAdjustments(ctx, { state, requested_by } = {}) {
  const where = [];
  const args = [];
  if (state) { where.push('a.state = ?'); args.push(String(state)); }
  if (requested_by) { where.push('a.requested_by = ?'); args.push(requested_by); }
  return ctx.db.all(`SELECT a.*, t.tx_no, t.plate, t.amount, t.effective_amount, t.officer_name, t.created_at tx_created_at,
      ru.full_name requested_by_name, du.full_name decided_by_name
      FROM tx_adjustments a JOIN transactions t ON t.id = a.tx_id JOIN users ru ON ru.id = a.requested_by
      LEFT JOIN users du ON du.id = a.decided_by ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY a.requested_at DESC LIMIT 300`, ...args);
}

export async function decideAdjustment(ctx, user, id, approve, note, ip) {
  const now = ctx.clock().toISOString();
  const cleanNote = str(note, { field: 'note', max: 500 });
  const res = await ctx.db.tx(async (tx) => {
    const a = await tx.one('SELECT * FROM tx_adjustments WHERE id = ? FOR UPDATE', id);
    if (!a) throw notFound('ADJ_NOT_FOUND', 'Gaaffiin hin argamne');
    if (a.state !== 'pending') throw conflict('ALREADY_DECIDED', 'Gaaffiin kun duraan murtaa\'eera');
    const t = await tx.one('SELECT * FROM transactions WHERE id = ? FOR UPDATE', a.tx_id);
    await tx.run('UPDATE tx_adjustments SET state=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?',
      approve ? 'approved' : 'rejected', user.id, now, cleanNote, id);
    if (approve) {
      if (a.type === 'void') await tx.run("UPDATE transactions SET status = 'voided', effective_amount = 0 WHERE id = ?", a.tx_id);
      else await tx.run("UPDATE transactions SET status = 'corrected', effective_amount = ? WHERE id = ?", a.new_amount, a.tx_id);
      await tx.run('UPDATE tx_adjustments SET applied = true WHERE id = ?', id);
    }
    await audit(withDb(ctx, tx), user, approve ? 'tx.adjustment.approve' : 'tx.adjustment.reject', 'tx_adjustment', id,
      { tx_no: t.tx_no, type: a.type, old_amount: t.effective_amount, new_amount: a.type === 'void' ? 0 : a.new_amount, note: cleanNote, self_approved: a.requested_by === user.id }, ip);
    return { a, t, row: await tx.one('SELECT * FROM tx_adjustments WHERE id = ?', id) };
  });
  if (approve) {
    const self = res.a.requested_by === user.id;
    await raiseAlert(ctx, {
      type: 'adjustment_applied', severity: self ? 'high' : 'medium',
      title: res.a.type === 'void' ? 'Transaction haqame' : 'Transaction sirreeffame',
      message: `${res.t.tx_no} (${res.t.plate}): ${res.t.effective_amount} → ${res.a.type === 'void' ? 0 : res.a.new_amount}. Mirkaneessaa: ${user.full_name}${self ? ' (gaafataa fi mirkaneessaan tokko)' : ''}.`,
      ref_type: 'transaction', ref_id: res.t.id, dedup_key: `adjapplied:${id}`
    });
  }
  await publish(ctx, { type: 'adjustment', id });
  return res.row;
}
