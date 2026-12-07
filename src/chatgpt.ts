import { authDir, chatGptAuth, PROVIDER } from './adapters/chatgpt-auth.ts';
import { DEFAULT_CHATGPT_MODEL, modelText, selectModel, subscriptionModels } from './adapters/model.ts';

async function run() {
  const command = process.argv[2];
  const auth = chatGptAuth(authDir());
  const models = subscriptionModels(auth);
  if (command === 'login') {
    // Only accept the browser loopback callback. On a remote host use an SSH
    // local forward; never expose this port publicly or paste codes into a chat.
    process.env.PI_OAUTH_CALLBACK_HOST = '127.0.0.1';
    const id = await auth.hostId();
    const loginLimit = AbortSignal.timeout(5 * 60_000);
    await models.login(PROVIDER, 'oauth', {
      signal: loginLimit,
      notify(event) {
        if (event.type === 'auth_url') {
          console.log('在你自己的浏览器打开此授权链接，不要转发：\n' + event.url);
        }
      },
      prompt: ({ signal }) => new Promise<string>((_, reject) => {
        const stop = AbortSignal.any(signal ? [signal, loginLimit] : [loginLimit]);
        if (stop.aborted) reject(stop.reason);
        else stop.addEventListener('abort', () => reject(stop.reason), { once: true });
      }),
    }, { getDeviceId: () => id, agentName: 'dot_kimiBot' });
    console.log('ChatGPT 订阅授权已保存。运行 npm run chatgpt -- check 验证模型调用。');
    return;
  }
  if (command === 'status') {
    const credential = await auth.credentials.read(PROVIDER);
    console.log(credential ? '已保存 ChatGPT 订阅授权；运行 check 验证当前可用性。' : '还没有 ChatGPT 订阅授权。');
    return;
  }
  if (command === 'forget') {
    await models.logout(PROVIDER);
    console.log('已清除本机凭证。如要撤销远端授权，也请在 ChatGPT 设置中断开 dot_kimiBot。');
    return;
  }
  if (command === 'check') {
    if (!(await auth.credentials.read(PROVIDER))) throw Error('No ChatGPT credential.');
    const model = selectModel(models, process.env.OPENAI_MODEL || DEFAULT_CHATGPT_MODEL);
    await modelText(models, model, 'Answer with OK.', 'Test the connection.');
    console.log('ChatGPT 订阅模型调用成功：' + model.id);
    return;
  }
  console.error('用法：npm run chatgpt -- login | check | status | forget');
  process.exitCode = 2;
}

void run().catch(() => {
  // A provider error may contain request details; keep credentials out of logs.
  console.error('ChatGPT 操作失败。请检查是否允许使用订阅、ECS 能否访问 OpenAI、模型是否可用，以及本地 1455 端口是否被占用。');
  process.exitCode = 1;
});
