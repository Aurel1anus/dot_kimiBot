import { modelConfig, modelText } from './adapters/model.ts';

async function check() {
  const config = await modelConfig();
  if (!config.model) throw Error('Model is not configured.');
  const started = Date.now();
  await modelText(config.models, config.model, 'Reply with OK only.', 'Connection test.');
  console.log('模型调用成功：' + config.model.id + '（' + (Date.now() - started) + ' ms）');
}
void check().catch(() => {
  console.error('模型调用失败。请在服务运行用户和同样的网络环境下检查模型配置、余额或订阅状态。');
  process.exitCode = 1;
});
