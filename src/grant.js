// One-off, asked for by the owner 2026-12-29: 100,000 baht of in-app credit for every account that
// existed at that moment. The ledger ref is unique, so running it again adds nothing. Remove afterwards.
export async function grant({ db, billing }, before = '2026-12-29T15:56:12Z', log = console.log) {
  for (const u of await db.query('SELECT id,name,lang FROM users WHERE created_at <= $1 ORDER BY created_at', [before])) {
    const added = await billing.credit(u.id, 100_000e6, 'topup', `topup:owner-20261229:${u.id}`);
    log(`grant: ${u.name} (${u.lang}) ${added ? 'added' : 'already had it'}, balance ${await billing.balance(u.id) / 1e6} baht`);
  }
  log('grant: done');
}
