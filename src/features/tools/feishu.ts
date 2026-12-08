import { createHash, randomBytes } from 'node:crypto';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const maxDrafts = 5;
const maxText = 1_200;
const lifetimeMs = 5 * 60_000;
const tokenPattern = /^[a-f0-9]{16}$/i;

export function createFeishuTools(
  owner: string,
  send: (owner: string, text: string, uuid: string) => Promise<void>,
) {
  // Deliberately ephemeral: a restart invalidates approvals instead of replaying external sends.
  const drafts = new Map<string, { text: string; expiresAt: number; shown: boolean }>();
  const output = (text: string, isError = false) => ({
    output: [{ type: 'text' as const, text }],
    isError,
  });
  const extension = defineExtension({
    name: 'kimibot-feishu',
    tools: [defineTool({
      name: 'feishu_prepare_send',
      description: '仅当用户明确要求把文字发回自己的飞书私聊时，准备一份待确认的草稿。不会发送，不接受收件人。程序会在回复中附上准确正文和确认命令；不要声称已经发送、改写预览或代替用户确认。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 1, maxLength: maxText, description: '确认后原样发送的纯文本' } },
        required: ['text'],
        additionalProperties: false,
      },
      callers: ['model'],
      replay: 'unsafe',
      async execute(input) {
        const message = (input as Record<string, unknown>).text;
        const text = typeof message === 'string' ? message.trim() : '';
        if (!text || text.length > maxText || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
          return output('请提交不超过 1200 字且不含不可见控制符的正文。', true);
        }
        const now = Date.now();
        for (const [token, draft] of drafts) if (draft.expiresAt <= now) drafts.delete(token);
        if ([...drafts.values()].some(draft => !draft.shown)) return output('本轮已有一份发送草稿，回复时程序会附上准确预览。', true);
        if (drafts.size >= maxDrafts) return output('待确认草稿已满，请先确认已有草稿，或等待过期。', true);
        let token: string;
        do { token = randomBytes(8).toString('hex'); } while (drafts.has(token));
        drafts.set(token, { text, expiresAt: now + lifetimeMs, shown: false });
        return output('已准备一份草稿，尚未发送。程序将直接在回复中附上准确正文和一次性确认命令，无需你转述。');
      },
    })],
  });
  return {
    extension,
    takePreviews() {
      const now = Date.now();
      for (const [token, draft] of drafts) {
        if (draft.shown) continue;
        if (draft.expiresAt <= now) { drafts.delete(token); continue; }
        draft.shown = true;
        return '尚未发送。以下是仅发给你自己的飞书私聊的完整正文：\n\n' + draft.text +
          '\n\n正文无误时，请单独发送「确认发送 ' + token + '」，草稿 5 分钟内有效。';
      }
      return '';
    },
    discardPreviews() {
      for (const [token, draft] of drafts) if (!draft.shown) drafts.delete(token);
    },
    async confirm(token: string) {
      if (!tokenPattern.test(token)) return '确认码无效。没有发送消息。';
      token = token.toLowerCase();
      const draft = drafts.get(token);
      if (!draft?.shown) return '没有找到可用的发送草稿，确认码可能已使用或失效。';
      // Consume before awaiting network I/O; retrying a timed-out operation could duplicate a send.
      drafts.delete(token);
      if (draft.expiresAt <= Date.now()) return '发送草稿已过期，请重新拟稿。没有发送消息。';
      const uuid = createHash('sha256').update('feishu-draft:' + owner + ':' + token).digest('hex').slice(0, 40);
      try {
        await send(owner, draft.text, uuid);
        return '已发送到你的飞书私聊。';
      } catch {
        return '飞书发送结果未确认。确认码已失效，不会自动重发；请先检查私聊。';
      }
    },
  };
}
