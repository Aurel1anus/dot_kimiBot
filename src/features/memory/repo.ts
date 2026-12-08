import type { DatabaseSync } from 'node:sqlite';

export type Scope = 'global' | 'ideas.digest';
export type Preference = { scope: Scope; key: string; value: string };

export function memoryRepo(db: DatabaseSync, owner: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      owner TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL,
      value TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner, scope, key)
    );
    CREATE TABLE IF NOT EXISTS memory_commands (
      owner TEXT NOT NULL, message_id TEXT NOT NULL,
      PRIMARY KEY(owner, message_id)
    );
  `);
  const listAll = db.prepare('SELECT scope,key,value FROM memories WHERE owner=? ORDER BY scope,key');
  const listScope = db.prepare('SELECT scope,key,value FROM memories WHERE owner=? AND scope=? ORDER BY key');
  const get = db.prepare('SELECT value FROM memories WHERE owner=? AND scope=? AND key=?');
  const set = db.prepare(`INSERT INTO memories VALUES (?,?,?,?,?)
    ON CONFLICT(owner,scope,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`);
  const remove = db.prepare('DELETE FROM memories WHERE owner=? AND scope=? AND key=?');
  const receipt = db.prepare('INSERT OR IGNORE INTO memory_commands VALUES (?,?)');
  return {
    list: (scope?: Scope) => (scope ? listScope.all(owner, scope) : listAll.all(owner)) as Preference[],
    get: (scope: Scope, key: string) => (get.get(owner, scope, key) as { value: string } | undefined)?.value,
    set: (scope: Scope, key: string, value: string) => set.run(owner, scope, key, value, Date.now()),
    remove: (scope: Scope, key: string) => remove.run(owner, scope, key).changes > 0,
    once<T>(messageId: string, apply: () => T): T | undefined {
      db.exec('BEGIN IMMEDIATE');
      try {
        const fresh = receipt.run(owner, messageId).changes > 0;
        const result = fresh ? apply() : undefined;
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}
