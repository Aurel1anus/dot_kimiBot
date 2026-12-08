export type ModelFault = 'balance' | 'auth' | 'model' | 'rate_limit' | 'timeout' | 'network' | 'upstream' | 'unknown';

export class ModelError extends Error {
  readonly kind: ModelFault;
  constructor(kind: ModelFault) { super(kind); this.kind = kind; }
}

export function modelFault(error: unknown): ModelFault {
  if (error instanceof ModelError) return error.kind;
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const status = /^(?:HTTP\s+)?(\d{3})(?:\b|$)/i.exec(text.trim())?.[1];
  if (status === '402' || /insufficient[_ -]?(?:quota|balance)|payment required|usage_limit_exceeded|out of budget|billing/i.test(text)) return 'balance';
  if (status === '401' || status === '403' || /invalid[_ -]?(?:api[_ -]?key|token)|unauthorized|authentication|unsupported_country_region/i.test(text)) return 'auth';
  if (status === '404' || /model[_ -]not[_ -]found|model is not available|no model/i.test(text)) return 'model';
  if (status === '429' || /rate[_ -]?limit|too many requests/i.test(text)) return 'rate_limit';
  if (status === '408' || /timeout|timed?\s*out|ETIMEDOUT|request (?:was )?aborted/i.test(text)) return 'timeout';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|connection (?:error|refused|reset|closed)|network|socket|\bTLS\b/i.test(text)) return 'network';
  if (status?.startsWith('5') || /overloaded|server_busy|service unavailable/i.test(text)) return 'upstream';
  return 'unknown';
}

export const modelNotice: Record<ModelFault, string> = {
  balance: '模型额度或余额不足，请检查订阅或 API 余额后再试。',
  auth: '模型授权失败，请检查 API 密钥或订阅登录后再试。',
  model: '当前模型不可用，请检查模型配置后再试。',
  rate_limit: '模型请求太多，暂时被限流。',
  timeout: '这次模型响应超时。',
  network: '暂时连不上模型。',
  upstream: '模型服务暂时不可用。',
  unknown: '这次没能生成回答。',
};
