// One-off, asked for by the owner 2026-12-30: in-app credit for every account that existed at that moment, 10,000 and
// 15,000 baht in turn by order of sign-up. The ledger ref is unique, so running it again adds nothing. Remove afterwards.
export async function grant({ db, billing }, before = '2026-12-30T02:04:12Z', log = console.log) {
  const users = await db.query('SELECT id,name,lang FROM users WHERE created_at <= $1 ORDER BY created_at, id', [before]), given = {};
  for (const [n, u] of users.entries()) {
    const baht = n % 2 ? 15_000 : 10_000;
    const added = await billing.credit(u.id, baht * 1e6, 'topup', `topup:owner-20261230:${u.id}`);
    if (added) given[baht] = (given[baht] ?? 0) + 1;
    log(`grant2: ${n + 1} (${u.lang}) ${added ? `added ${baht}` : 'already had it'}, balance ${await billing.balance(u.id) / 1e6} baht`);
  }
  log(`grant2: done, ${users.length} accounts, ${given[10000] ?? 0} got 10000, ${given[15000] ?? 0} got 15000`);
}
