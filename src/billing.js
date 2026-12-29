export class AppError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}

const TODAY = "created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Bangkok') AT TIME ZONE 'Asia/Bangkok'";

export function createBilling(db, config) {
  const balance = async (userId, q = db) =>
    Number((await q.query('SELECT COALESCE(SUM(amount),0) AS total FROM ledger WHERE user_id=$1', [userId]))[0].total);

  // The ledger is append-only. `ref` is unique, so repeating a call never moves money twice.
  const add = (q, userId, amount, kind, ref) =>
    q.query('INSERT INTO ledger(user_id,amount,kind,ref) VALUES($1,$2,$3,$4) ON CONFLICT (ref) DO NOTHING RETURNING id', [userId, amount, kind, ref]);

  return {
    balance,
    credit: async (userId, amount, kind, ref) => (await add(db, userId, amount, kind, ref)).length === 1,

    // Row lock on the user: two charges at once cannot both spend the last baht.
    charge: (userId, amount, kind, ref) => db.tx(async (t) => {
      await t.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId]);
      if ((await t.query('SELECT 1 FROM ledger WHERE ref=$1', [ref])).length) return;
      if (await balance(userId, t) < amount) throw new AppError('no_credit', 402);
      await add(t, userId, -amount, kind, ref);
    }),

    // Returns the ledger ref to refund if translating fails, or null when the message was free.
    async chargeText(userId, messageId, attempt) {
      const [{ n }] = await db.query(
        `SELECT COUNT(*) AS n FROM messages WHERE sender_id=$1 AND call_id IS NULL AND status<>'failed' AND ${TODAY}`, [userId]);
      if (Number(n) <= config.price.freeTextsPerDay || config.price.text === 0) return null;
      const ref = `text:${messageId}:${attempt}`;
      await this.charge(userId, config.price.text, 'text', ref);
      return ref;
    },
    refund: (userId, amount, ref) => add(db, userId, amount, 'refund', `refund:${ref}`),

    async assertUnderCostCap() {
      const [{ total }] = await db.query(`SELECT COALESCE(SUM(cost),0) AS total FROM usage_events WHERE ${TODAY}`);
      if (Number(total) >= config.dailyCostCap) throw new AppError('daily_cap', 503);
    },
    recordUsage: (u) => db.query(
      `INSERT INTO usage_events(user_id,call_id,kind,provider,model,from_lang,to_lang,units,unit,cost)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [u.userId, u.callId ?? null, u.kind, u.provider, u.model, u.from ?? null, u.to ?? null, u.units, u.unit, u.cost]),

    history: async (userId) => (await db.query(
      `SELECT kind, SUM(amount) AS amount, MAX(created_at) AS at,
              CASE WHEN kind='call' THEN split_part(ref,':',2) ELSE id::text END AS grp, COUNT(*) AS n
       FROM ledger WHERE user_id=$1 GROUP BY kind, grp ORDER BY at DESC LIMIT 50`, [userId]))
      .map((r) => ({ kind: r.kind, amount: Number(r.amount), at: r.at, count: Number(r.n) })),

    async summary() {
      const cost = await db.query(
        `SELECT kind, provider, from_lang, to_lang, COUNT(*) AS n, SUM(cost) AS cost FROM usage_events
         WHERE created_at > now() - interval '30 days' GROUP BY 1,2,3,4 ORDER BY cost DESC`);
      const revenue = await db.query(
        `SELECT kind, SUM(amount) AS amount FROM ledger WHERE created_at > now() - interval '30 days' GROUP BY kind`);
      const [{ minutes }] = await db.query(
        `SELECT COALESCE(SUM(minutes_billed),0) AS minutes FROM calls WHERE created_at > now() - interval '30 days'`);
      return {
        days: 30, callMinutes: Number(minutes),
        cost: cost.map((r) => ({ ...r, n: Number(r.n), cost: Number(r.cost) / 1e6 })),
        ledger: revenue.map((r) => ({ kind: r.kind, baht: Number(r.amount) / 1e6 })),
      };
    },
  };
}
