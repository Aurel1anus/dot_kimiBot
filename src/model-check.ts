import { modelFault, modelNotice } from './adapters/model-fault.ts';
import { modelConfig, modelText } from './adapters/model.ts';

async function check() {
  const config = await modelConfig();
  if (!config.model) throw Error('Model is not configured.');
  const started = Date.now();
  await modelText(config.models, config.model, 'Reply with OK only.', 'Connection test.');
  console.log('模型调用成功：' + config.model.id + '（' + (Date.now() - started) + ' ms）');
}
void check().catch((error: unknown) => {
  const kind = modelFault(error);
  console.error('模型调用失败 [' + kind + ']：' + modelNotice[kind]);
  process.exitCode = 1;
});
