import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function chatService(
  db: DatabaseSync,
  owner: string,
  send: (body: string, uuid: string) => Promise<void>,
  answer?: (question: string, requestId: string) => Promise<string>,
  modelSetupNotice = '还没配置模型。可连接 ChatGPT 订阅，或配置 OpenAI API Key。灵感记录和原文晨报不受影响。',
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
        try {
          reply = !job.question ? '用法：问 你的问题。'
            : job.question.length > 8_000 ? '问题太长了，请拆成几条再问。'
            : answer ? await answer(job.question, key)
            : modelSetupNotice;
        } catch {
          if (stopping) return;
          console.error('Chat model call failed.');
          reply = '这次没能生成回答，请稍后重新发一次。';
        }
        if (stopping) return;
        saveReply.run(reply, owner, job.id);
      }
      if (job.first_attempt !== null && Date.now() - job.first_attempt >= 55 * 60_000) {
        finish.run('unknown', owner, job.id);
        console.error('Chat reply outcome unknown; skipped.');
        continue;
      }
      markAttempt.run(Date.now(), owner, job.id);
      try {
        await send(reply, key);
        finish.run('sent', owner, job.id);
      } catch {
        finish.run('unknown', owner, job.id);
        console.error('Chat reply delivery could not be confirmed.');
      }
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
    enqueue(id: string, question: string) { insert.run(owner, id, question); start(); },
    start,
    async idle() { while (active) await active; },
    stop() { stopping = true; },
  };
}
