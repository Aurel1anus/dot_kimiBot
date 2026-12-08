import type { memoryRepo, Scope } from './repo.ts';

const help = '用法：记住 日报/格式=按主题分组；查看记忆；忘掉 日报/格式。全局偏好示例：记住 称呼=小王。';
const label = (scope: Scope, key: string) => (scope === 'ideas.digest' ? '日报/' : '') + key;

function target(text: string) {
  const [prefix, ...tail] = text.trim().split('/');
  const scope: Scope = prefix === '日报' && tail.length ? 'ideas.digest' : 'global';
  const key = (scope === 'ideas.digest' ? tail.join('/') : prefix).trim();
  return key && key.length <= 40 && !/[\s/=＝]/u.test(key) && (scope !== 'global' || !tail.length)
    ? { scope, key } : undefined;
}

export function validPreferenceKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= 40 && !/[\s/=＝\p{Cc}\p{Cf}]/u.test(key);
}

export function memoryService(repo: ReturnType<typeof memoryRepo>) {
  return {
    readPreference: (key: string) => validPreferenceKey(key) ? repo.get('global', key) : undefined,
    digestPreferences: () => repo.list('ideas.digest'),
    handle(messageId: string, text: string): { reply?: string } | undefined {
      if (!/^(?:记住|忘掉)(?:\s|$)/u.test(text) && text !== '查看记忆') return;
      const reply = repo.once(messageId, () => {
        if (text === '查看记忆') {
          const rows = repo.list();
          if (!rows.length) return '还没有保存任何偏好。';
          const body = rows.map(x => label(x.scope, x.key) + ' = ' + x.value).join('\n');
          return body.length > 9000 ? body.slice(0, 9000) + '\n（列表过长，已截断。）' : body;
        }
        const body = text.slice(2).trim();
        if (text.startsWith('忘掉')) {
          const p = target(body);
          if (!p) return help;
          return (repo.remove(p.scope, p.key) ? '已忘掉：' : '没有这条记忆：') + label(p.scope, p.key);
        }
        const split = body.search(/[=＝]/u);
        if (split < 0) return help;
        const p = target(body.slice(0, split));
        const value = body.slice(split + 1).trim();
        if (!p || !value || value.length > 500) return help + ' 值最多 500 字。';
        repo.set(p.scope, p.key, value);
        return '已记住：' + label(p.scope, p.key) + ' = ' + value;
      });
      return { reply };
    },
  };
}
