import { createHash, randomUUID } from 'node:crypto';

const instance = randomUUID().slice(0, 8);
export const messageRef = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 16);

// Callers pass field names and classified values, never provider errors or message payloads.
export function diagnostic(event: string, fields: Record<string, string | number> = {}) {
  console.log(JSON.stringify({ event, instance, ...fields }));
}
