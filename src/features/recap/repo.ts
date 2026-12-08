import type { DatabaseSync } from 'node:sqlite';

export function recapRepo(db: DatabaseSync, owner: string) {
  // Keep the existing delivery ledger. Never rebuild or resend a previously prepared message.
  db.exec(`
    CREATE TABLE IF NOT EXISTS deliveries (
      owner TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL,
      first_attempt INTEGER, status TEXT NOT NULL DEFAULT 'pending',
      PRIMARY KEY(owner, day)
    )
  `);
  const delivery = db.prepare('SELECT body,first_attempt,status FROM deliveries WHERE owner=? AND day=?');
  const insert = db.prepare('INSERT INTO deliveries(owner,day,body) VALUES (?,?,?)');
  const attempt = db.prepare('UPDATE deliveries SET first_attempt=coalesce(first_attempt,?) WHERE owner=? AND day=?');
  const update = db.prepare('UPDATE deliveries SET status=? WHERE owner=? AND day=?');
  return {
    delivery: (day: string) => delivery.get(owner, day) as
      { body: string; first_attempt: number | null; status: string } | undefined,
    insert: (day: string, body: string) => insert.run(owner, day, body),
    attempt: (day: string) => attempt.run(Date.now(), owner, day),
    status: (day: string, state: 'unknown' | 'sent') => update.run(state, owner, day),
  };
}
