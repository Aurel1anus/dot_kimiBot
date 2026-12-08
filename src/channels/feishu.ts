import * as lark from '@larksuiteoapi/node-sdk';
import { diagnostic, messageRef } from '../runtime/diagnostics.ts';

import { DeliveryRejected } from './delivery.ts';

const silent = () => {};
// SDK messages can contain requests, credentials or response data; log our own safe events instead.
const logger = { error: silent, warn: silent, info: silent, debug: silent, trace: silent };

export type Incoming = {
  sender: { sender_type: string; sender_id?: { open_id?: string } };
  message: { chat_type: string; message_type: string; content: string; create_time?: string; message_id: string };
};
export type Input = { id: string; text: string; sentAt: number };
export type UserInput = Input & { owner: string };

export function authorizedInput({ sender, message }: Incoming, owners: ReadonlySet<string>): UserInput | undefined {
  const owner = sender.sender_id?.open_id;
  if (sender.sender_type !== 'user' || !owner || !owners.has(owner) ||
      message.chat_type !== 'p2p' || message.message_type !== 'text' || !message.message_id) return;
  try {
    const parsed = JSON.parse(message.content) as { text?: unknown } | null;
    const text = typeof parsed?.text === 'string' && parsed.text.trim();
    const sentAt = Number(message.create_time);
    if (text && Number.isSafeInteger(sentAt) && sentAt > 0) return { owner, id: message.message_id, text, sentAt };
  } catch { /* Ignore malformed message content. */ }
}

export function feishu(config: { appId: string; appSecret: string }, owners: ReadonlySet<string>) {
  const client = new lark.Client({ ...config, logger });
  const ws = new lark.WSClient({
    ...config, logger, handshakeTimeoutMs: 15_000,
    onReady: () => diagnostic('feishu.ready'),
    onReconnecting: () => diagnostic('feishu.reconnecting'),
    onReconnected: () => diagnostic('feishu.reconnected'),
    onError: () => diagnostic('feishu.connection.failed'),
  });
  return {
    async start(handle: (input: UserInput) => Promise<void>) {
      await ws.start({ eventDispatcher: new lark.EventDispatcher({ logger }).register({
        'im.message.receive_v1': async event => {
          const input = authorizedInput(event, owners);
          const id = event.message?.message_id;
          const fields = typeof id === 'string' ? { ref: messageRef(id) } : undefined;
          if (!input) { diagnostic('feishu.ignored', fields); return; }
          diagnostic('feishu.received', fields);
          try { await handle(input); }
          catch {
            diagnostic('feishu.handle.failed', fields);
            throw Error('Feishu event processing failed.');
          }
        },
      }) });
    },
    stop: () => ws.close({ force: true }),
    async send(owner: string, body: string, uuid: string) {
      if (!owners.has(owner)) throw Error('Feishu recipient is not enabled.');
      const result = await client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: owner, msg_type: 'text', content: JSON.stringify({ text: body }), uuid },
      });
      if (result.code !== 0) {
        if (typeof result.code === 'number') throw new DeliveryRejected(result.code);
        throw Error('No Feishu delivery result.');
      }
    },
  };
}
