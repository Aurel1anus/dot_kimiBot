import type { DatabaseSync } from 'node:sqlite';

export function ideaRepo(db: DatabaseSync, owner: string) {
  db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS ideas (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, sent_at INTEGER NOT NULL, text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ideas_day ON ideas(owner, sent_at);
  CREATE TABLE IF NOT EXISTS deliveries (
    owner TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL,
    first_attempt INTEGER, status TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY(owner, day)
  );
  `);
  const putIdea = db.prepare('INSERT OR IGNORE INTO ideas VALUES (?,?,?,?)');
  const notes = db.prepare('SELECT text FROM ideas WHERE owner=? AND sent_at>=? AND sent_at<? ORDER BY sent_at,id');
  const delivery = db.prepare('SELECT body,first_attempt,status FROM deliveries WHERE owner=? AND day=?');
  const insert = db.prepare('INSERT INTO deliveries(owner,day,body) VALUES (?,?,?)');
  const attempt = db.prepare('UPDATE deliveries SET first_attempt=coalesce(first_attempt,?) WHERE owner=? AND day=?');
  const update = db.prepare('UPDATE deliveries SET status=? WHERE owner=? AND day=?');
  return {
    add: (id: string, sentAt: number, text: string) => putIdea.run(id, owner, sentAt, text),
    notes: (start: number, end: number) => notes.all(owner, start, end).map(r => String(r.text)),
    delivery: (day: string) => delivery.get(owner, day) as
      { body: string; first_attempt: number | null; status: string } | undefined,
    insert: (day: string, body: string) => insert.run(owner, day, body),
    attempt: (day: string) => attempt.run(Date.now(), owner, day),
    status: (day: string, state: 'unknown' | 'sent') => update.run(state, owner, day),
  };
}
