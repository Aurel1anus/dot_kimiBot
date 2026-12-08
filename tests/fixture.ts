import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { openChat } from '../src/features/chat/model.ts';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { setTimeout as delay } from 'node:timers/promises';
import { authorizedInput } from '../src/channels/feishu.ts';
import { createHost } from '../src/runtime/host.ts';
import { openRuntime } from '../src/runtime/pi.ts';
import { dayStart, DAY } from '../src/features/recap/time.ts';

const mode = process.argv[2];
const owner = 'demo-user';
const dir = process.env.DATA_DIR!;
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses(mode === 'demo-seed' ? [fauxAssistantMessage('第一轮：先用 SQLite。')] : [
  context => {
    // A canned answer alone cannot prove that previous turns are in the model input.
    const previous = JSON.stringify(context.messages);
    if (!previous.includes('该用哪种数据库') || !previous.includes('第一轮：先用 SQLite')) {
      throw Error('Missing previous chat turn after restart');
    }
    if (/每组至多三条/.test(previous)) throw Error('Memory leaked into chat');
    return fauxAssistantMessage('追问：跨机器再考虑 PostgreSQL。');
  },
]);
const model = await openChat(dir, owner, models, { provider: 'faux', modelId: 'faux-1' });
const app = createHost({
  dir, owner,
  answer: async (question, requestId) => {
    if (question !== '该用哪种数据库' && question !== '什么时候需要换？') throw Error('Synthetic model failure');
    return model.answer(question, requestId);
  },
  send: async body => { console.log((body.includes(' 对话回顾') ? 'DEMO SEND\n' : 'REPLY ') + body); },
  summarize: async (messages, prefs) => JSON.stringify({ messages, prefs }),
});
const { pi, id } = await openRuntime(dir, app.daily, true, mode === 'demo-run');
try {
  if (mode === 'demo-seed') {
    const yesterday = dayStart(Date.now() + 2_000) - DAY + 1000;
    async function simulate(id: string, text: string, sentAt = yesterday, from = owner) {
      const input = authorizedInput({
        sender: { sender_type: 'user', sender_id: { open_id: from } },
        message: { chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }),
          create_time: String(sentAt), message_id: id },
      }, new Set([owner]));
      if (input) await app.receive(input);
    }
    await simulate('chat-1', '该用哪种数据库');
    await simulate('chat-1', '问 重复的问答事件');
    await simulate('chat-fail', '触发测试故障');
    await simulate('idea-1', '做一个只在飞书里收灵感的机器人');
    await simulate('idea-1', '重复事件不应覆盖');
    await simulate('idea-2', '把灵感按主题整理，不编造细节');
    await simulate('today', '今天的灵感不应进日报', yesterday + DAY);
    await simulate('stranger', '其他用户的灵感不应入库', yesterday, 'somebody-else');
    await simulate('list-empty', '查看记忆');
    await simulate('pref-a', '记住 日报/格式=按主题分组');
    await simulate('pref-a2', '记住 日报/格式=每组至多三条');
    await simulate('pref-a', '记住 日报/格式=按主题分组');
    await simulate('pref-b', '记住 日报/语言=英文');
    await simulate('pref-b-del', '忘掉 日报/语言');
    await simulate('pref-global', '记住 称呼=小王');
    await simulate('bad-sender', '记住 日报/格式=未经授权', yesterday, 'somebody-else');
    await simulate('list-final', '查看记忆');
    await app.chat.idle();
    pi.resume();
    for (let i = 0; i < 100; i++) {
      if ((await pi.getTask(id, ctx))?.state.status === 'sleeping') break;
      await delay(10);
    }
    if ((await pi.getTask(id, ctx))?.state.status !== 'sleeping') throw Error('Task never reached sleeping');
    console.log('DEMO SLEEPING ' + id);
  } else {
    await app.receive({ id: 'chat-2', text: '什么时候需要换？', sentAt: Date.now() });
    await app.chat.idle();
    const record = await pi.waitForTask(id, ctx);
    if (record.state.outcome.status !== 'completed') throw Error('Demo did not finish');
    console.log('DEMO COMPLETED ' + id);
  }
} finally {
  app.chat.stop();
  await model.close();
  await app.chat.idle();
  await pi.close(ctx);
  app.close();
}
