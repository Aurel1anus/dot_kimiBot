import * as lark from '@larksuiteoapi/node-sdk';

export type Incoming = {
  sender: { sender_type: string; sender_id?: { open_id?: string } };
  message: { chat_type: string; message_type: string; content: string; create_time?: string; message_id: string };
};
export type Input = { id: string; text: string; sentAt: number };

export function authorizedInput({ sender, message }: Incoming, owner: string): Input | undefined {
  if (sender.sender_type !== 'user' || sender.sender_id?.open_id !== owner ||
      message.chat_type !== 'p2p' || message.message_type !== 'text' || !message.message_id) return;
  try {
    const parsed = JSON.parse(message.content) as { text?: unknown } | null;
    const text = typeof parsed?.text === 'string' && parsed.text.trim();
    const sentAt = Number(message.create_time);
    if (text && Number.isSafeInteger(sentAt) && sentAt > 0) return { id: message.message_id, text, sentAt };
  } catch { /* Ignore malformed message content. */ }
}

export function feishu(config: { appId: string; appSecret: string }, owner: string) {
  const client = new lark.Client(config);
  const ws = new lark.WSClient(config);
  return {
    async start(handle: (input: Input) => Promise<void>) {
      await ws.start({ eventDispatcher: new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async event => {
          const input = authorizedInput(event, owner);
          if (input) await handle(input);
        },
      }) });
    },
    stop: () => ws.close({ force: true }),
    async send(body: string, uuid: string) {
      const result = await client.im.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: owner, msg_type: 'text', content: JSON.stringify({ text: body }), uuid },
      });
      if (result.code !== 0) throw Error('Feishu status ' + result.code);
    },
  };
}
