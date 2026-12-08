import type { DatabaseSync } from 'node:sqlite';

export type RecapMessage = { role: 'user' | 'assistant'; text: string };

export function transcriptRepo(db: DatabaseSync, owner: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recap_turns (
      owner TEXT NOT NULL, id TEXT NOT NULL,
      user_at INTEGER NOT NULL, question TEXT NOT NULL,
      reply TEXT, reply_at INTEGER,
      PRIMARY KEY(owner, id)
    );
    CREATE INDEX IF NOT EXISTS recap_user_day ON recap_turns(owner, user_at);
    CREATE INDEX IF NOT EXISTS recap_reply_day ON recap_turns(owner, reply_at);
  `);
  const receive = db.prepare('INSERT INTO recap_turns(owner,id,user_at,question) VALUES (?,?,?,?)');
  const stage = db.prepare('UPDATE recap_turns SET reply=? WHERE owner=? AND id=?');
  const confirm = db.prepare('UPDATE recap_turns SET reply_at=? WHERE owner=? AND id=? AND reply IS NOT NULL');
  const discard = db.prepare('UPDATE recap_turns SET reply=NULL WHERE owner=? AND id=? AND reply_at IS NULL');
  const read = db.prepare(`
    SELECT role, text FROM (
      SELECT id, user_at AS at, 0 AS turn, 'user' AS role, question AS text
      FROM recap_turns WHERE owner=? AND user_at>=? AND user_at<?
      UNION ALL
      SELECT id, reply_at AS at, 1 AS turn, 'assistant' AS role, reply AS text
      FROM recap_turns WHERE owner=? AND reply_at>=? AND reply_at<?
    ) ORDER BY at, turn, id
  `);
  const prune = (before: number) => db.prepare(`
    DELETE FROM recap_turns
    WHERE owner=? AND user_at<? AND (reply_at IS NULL OR reply_at<?)
      AND NOT EXISTS (SELECT 1 FROM chat_jobs
        WHERE chat_jobs.owner=recap_turns.owner AND chat_jobs.id=recap_turns.id AND chat_jobs.status='pending')
  `).run(owner, before, before);
  return {
    receive: (id: string, sentAt: number, question: string) => receive.run(owner, id, sentAt, question),
    stage: (id: string, text: string) => stage.run(text, owner, id),
    confirm: (id: string, at: number) => confirm.run(at, owner, id),
    discard: (id: string) => discard.run(owner, id),
    read: (start: number, end: number) => (read.all(owner, start, end, owner, start, end) as RecapMessage[]).map(({ role, text }) => ({ role, text })),
    prune,
  };
}
