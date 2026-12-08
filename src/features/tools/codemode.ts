import { CodemodeSandbox, type CodemodeRunOptions } from '@earendil-works/pi-codemode';
import { parseCodemodeSource } from '@earendil-works/pi-codemode/source';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';

let workers = 0;

class BoundedSandbox extends CodemodeSandbox {
  override start(code: string, opts: CodemodeRunOptions) {
    // Count all host calls, including discovery; block fan-out before dispatch, not after billing a provider.
    let calls = 0;
    return super.start(code, {
      ...opts,
      onCall(call) {
        if (++calls > 12) throw Error('Code Mode call budget exceeded');
        opts.onCall(call);
      },
    });
  }
}

export function codeMode() {
  const sandbox = new BoundedSandbox({
    memoryLimitBytes: 64 * 1024 * 1024,
    acquireWorker() {
      if (workers >= 4) throw Error('Code Mode workers busy');
      workers++;
      return () => { workers--; };
    },
  });
  const extension = createCodemodeExtension({ sandbox, models: false });
  const native = extension.tools![0]!;
  const limited: typeof native = {
    ...native,
    execute(args, api, ctx) {
      const input = args as { code: string };
      if (typeof input.code !== 'string' || input.code.length > 12_000) throw Error('Code Mode needs 1–12000 characters of JavaScript');
      const { code, options } = parseCodemodeSource(input.code);
      // Populate the SDK's durable deadline so a restart cannot renew the time budget.
      const limits = JSON.stringify({
        timeout_ms: Math.min(options.timeoutMs ?? 20_000, 20_000),
        max_output_tokens: Math.min(options.maxOutputTokens ?? 1_200, 1_200),
      });
      return native.execute({ code: '// @options: ' + limits + '\n' + code }, api, ctx);
    },
  };
  return { extension: { ...extension, tools: [limited] }, close: () => sandbox.close() };
}
