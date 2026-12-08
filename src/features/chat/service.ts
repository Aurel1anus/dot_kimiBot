import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { transcriptRepo } from '../recap/transcript.ts';

export function chatService(
  db: DatabaseSync,
  owner: string,
  transcript: ReturnType<typeof transcriptRepo>,
  send: (body: string, uuid: string) => Promise<void>,
  answer?: (question: string, requestId: string) => Promise<string>,
  modelSetupNotice = '还没配置模型。可连接 ChatGPT 订阅，或配置 OpenAI API Key。',
) {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_jobs (
    owner TEXT NOT NULL, id TEXT NOT NULL, question TEXT NOT NULL, reply TEXT,
    first_attempt INTEGER, status TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY(owner, id)
  )`);
  const insert = db.prepare('INSERT OR IGNORE INTO chat_jobs(owner,id,question) VALUES (?,?,?)');
  const next = db.prepare("SELECT id,question,reply,first_attempt FROM chat_jobs WHERE owner=? AND status='pending' ORDER BY rowid LIMIT 1");
  const saveReply = db.prepare('UPDATE chat_jobs SET reply=? WHERE owner=? AND id=?');
  const markAttempt = db.prepare('UPDATE chat_jobs SET first_attempt=coalesce(first_attempt,?) WHERE owner=? AND id=?');
  const finish = db.prepare("UPDATE chat_jobs SET status=?,question='',reply=NULL WHERE owner=? AND id=?");
  function transaction(action: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try { action(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function complete(id: string, status: 'sent' | 'unknown') {
    transaction(() => {
      if (status === 'sent') transcript.confirm(id, Date.now());
      else transcript.discard(id);
      finish.run(status, owner, id);
    });
  }

  let active: Promise<void> | undefined;
  let stopping = false;
  let queuedWhileActive = false;

  async function drain() {
    while (!stopping) {
      const job = next.get(owner) as { id: string; question: string; reply: string | null; first_attempt: number | null } | undefined;
      if (!job) break;
      const key = createHash('sha256').update('chat:' + owner + ':' + job.id).digest('hex').slice(0, 40);
      let reply = job.reply;
      if (reply === null) {
        let modelReply = false;
        try {
          if (!job.question) reply = '请发一条你想聊的内容。';
          else if (job.question.length > 8_000) reply = '消息太长了，请拆成几条再发。';
          else if (!answer) reply = modelSetupNotice;
          else {
            reply = await answer(job.question, key);
            modelReply = true;
          }
        } catch {
          if (stopping) return;
          console.error('Chat model call failed.');
          reply = '这次没能生成回答，请稍后重新发一次。';
        }
        if (stopping) return;
        const body = reply;
        transaction(() => {
          saveReply.run(body, owner, job.id);
          if (modelReply) transcript.stage(job.id, body);
        });
      }
      if (job.first_attempt !== null && Date.now() - job.first_attempt >= 55 * 60_000) {
        complete(job.id, 'unknown');
        console.error('Chat reply outcome unknown; skipped.');
        continue;
      }
      markAttempt.run(Date.now(), owner, job.id);
      try { await send(reply, key); }
      catch {
        complete(job.id, 'unknown');
        console.error('Chat reply delivery could not be confirmed.');
        continue;
      }
      complete(job.id, 'sent');
    }
  }

  function start() {
    if (stopping) return;
    if (active) { queuedWhileActive = true; return; }
    // Defer model work until after the Feishu handler has stored the message.
    active = new Promise<void>(resolve => setImmediate(resolve)).then(drain)
      .catch(() => { console.error('Chat queue failed. Pending questions are kept for restart.'); })
      .finally(() => {
        active = undefined;
        if (queuedWhileActive) { queuedWhileActive = false; start(); }
      });
  }
  return {
    enqueue(id: string, question: string, sentAt: number) {
      transaction(() => {
        if (insert.run(owner, id, question).changes) transcript.receive(id, sentAt, question);
      });
      start();
    },
    start,
    async idle() { while (active) await active; },
    stop() { stopping = true; },
  };
}
