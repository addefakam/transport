// Live event feed stored in Postgres. Every serverless instance writes events
// here and browsers poll /api/live?after=<id>, so real-time updates work on
// Vercel without long-lived connections or shared memory.

/** Publish an event (best effort: never fails the business operation). */
export async function publish(ctx, ev) {
  try {
    const officerId = ev.type === 'exit' ? ev.transaction?.officer_id ?? null : null;
    await ctx.db.run('INSERT INTO live_events(type, officer_id, payload, created_at) VALUES (?,?,?,?)',
      ev.type, officerId, JSON.stringify(ev), ctx.clock().toISOString());
  } catch (e) {
    console.error('[live] publish failed', e.message);
  }
}

/** Events after a cursor, filtered by what the user may see. */
export async function eventsAfter(ctx, user, after, seeAll) {
  if (after == null) {
    const r = await ctx.db.one('SELECT COALESCE(MAX(id), 0) id FROM live_events');
    return { last_id: Number(r.id), events: [] };
  }
  const rows = seeAll
    ? await ctx.db.all('SELECT id, payload FROM live_events WHERE id > ? ORDER BY id LIMIT 200', after)
    : await ctx.db.all("SELECT id, payload FROM live_events WHERE id > ? AND type = 'exit' AND officer_id = ? ORDER BY id LIMIT 200", after, user.id);
  // Advance the cursor past events this user cannot see, so the next poll stays cheap.
  const last = rows.length ? rows.at(-1).id
    : (await ctx.db.one('SELECT COALESCE(MAX(id), 0) id FROM live_events WHERE id > ?', after)).id || after;
  return { last_id: Number(last), events: rows.map((r) => r.payload) };
}

export async function pruneEvents(ctx, keepHours = 48) {
  await ctx.db.run('DELETE FROM live_events WHERE created_at < ?', new Date(ctx.clock().getTime() - keepHours * 3600_000).toISOString());
}
