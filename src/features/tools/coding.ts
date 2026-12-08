import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { Extension } from '@earendil-works/pi-durable';
import { err, ExecutionError, FileError, ok, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';

const cwd = '/workspace';
const maxFileBytes = 256 * 1024;
const maxFiles = 64;
const fileName = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. -]{0,119}$/u;

export const codingTools: Extension = {
  ...CodingTools,
  tools: CodingTools.tools!.map(tool => ({
    ...tool,
    callers: ['model'],
    description: tool.name === 'bash'
      ? 'Inspect files in your private workspace. Commands: pwd, ls, cat <filename>, wc -c <filename>. No shell syntax, system access, or network.'
      : `${tool.description} Use a single filename in /workspace (no subdirectories).`,
  })),
};

function virtual(path: string) {
  if (path === cwd || path === '.' || path === cwd + '/') return cwd;
  const name = path.startsWith(cwd + '/') ? path.slice(cwd.length + 1) : path.replace(/^\.\//u, '');
  if (!fileName.test(name) || Buffer.byteLength(name) > 200) {
    throw new FileError('permission_denied', 'Use a single filename in /workspace.');
  }
  return cwd + '/' + name;
}

function fileFailure(error: unknown) {
  if (error instanceof FileError) return err<never, FileError>(error);
  return err<never, FileError>((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    ? new FileError('not_found', 'Workspace file not found.')
    : new FileError('unknown', 'Workspace operation failed.'));
}

export function codingEnvironment(dir: string): () => ExecutionEnv {
  const location = join(dir, 'workspace');
  mkdirSync(location, { mode: 0o700, recursive: true });
  if (!lstatSync(location).isDirectory()) throw new Error('Workspace must be a real directory.');
  const root = realpathSync(location);
  const local = new NodeExecutionEnv({ cwd: root });
  const unavailable = async () => err<never, FileError>(new FileError('not_supported', 'Operation not available in this workspace.'));
  function checked(path: string) {
    if (!lstatSync(location).isDirectory() || realpathSync(location) !== root) {
      throw new FileError('permission_denied', 'Workspace location changed.');
    }
    const virtualPath = virtual(path);
    const name = virtualPath.slice(cwd.length + 1);
    if (!name) throw new FileError('is_directory', 'Select a workspace file.');
    const fullPath = join(root, name);
    const info = lstatSync(fullPath, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || info.size > maxFileBytes)) {
      throw new FileError('permission_denied', 'Only regular files without links up to 256 KiB are supported.');
    }
    return { fullPath, info };
  }
  function assertActive(context: Context) {
    if (context.abortSignal?.aborted) throw new FileError('aborted', 'Workspace operation aborted.');
  }
  const environment: ExecutionEnv = {
    cwd,
    id: 'kimibot-workspace:' + root,
    async absolutePath(path) {
      try { return ok(virtual(path)); } catch (error) { return fileFailure(error); }
    },
    async exists(path, context) {
      try { assertActive(context); return ok(!!checked(path).info); } catch (error) { return fileFailure(error); }
    },
    async openBinaryReader(path, _options, context) {
      try {
        assertActive(context);
        return local.openBinaryReader(checked(path).fullPath, { noFollow: true }, context);
      } catch (error) { return fileFailure(error); }
    },
    async readTextFile(path, context) {
      try {
        assertActive(context);
        return await local.readTextFile(checked(path).fullPath, context);
      } catch (error) { return fileFailure(error); }
    },
    async fileInfo(path, context) {
      try {
        assertActive(context);
        const { info } = checked(path);
        if (!info) return err<never, FileError>(new FileError('not_found', 'Workspace file not found.'));
        return ok({ name: virtual(path).slice(cwd.length + 1), path: virtual(path), kind: 'file', size: info.size, mtimeMs: info.mtimeMs });
      } catch (error) { return fileFailure(error); }
    },
    async writeFile(path, content, context) {
      try {
        assertActive(context);
        const { fullPath, info } = checked(path);
        if (Buffer.byteLength(content) > maxFileBytes || (!info && readdirSync(root).length >= maxFiles)) {
          return err<never, FileError>(new FileError('invalid', 'Workspace limit: 64 files, 256 KiB per file.'));
        }
        const fd = openSync(fullPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, content); } finally { closeSync(fd); }
        return ok(undefined);
      } catch (error) { return fileFailure(error); }
    },
    async exec(command, options, context) {
      if (context.abortSignal?.aborted) return err(new ExecutionError('aborted', 'Workspace command aborted.'));
      if (typeof command !== 'string' || command.length > 224) {
        return err(new ExecutionError('shell_unavailable', 'Only pwd, ls, cat and wc -c are supported.'));
      }
      const input = command.trim();
      const filename = /^(cat|wc -c) +(.+)$/u.exec(input);
      let output: string;
      if (input === 'pwd') output = cwd;
      else if (input === 'ls') {
        if (!lstatSync(location).isDirectory() || realpathSync(location) !== root) {
          return err(new ExecutionError('unknown', 'Workspace location changed.'));
        }
        output = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isFile() && fileName.test(entry.name)).map(entry => entry.name).sort().slice(0, maxFiles).join('\n');
      } else if (filename) {
        const result = await environment.readTextFile(filename[2]!, context);
        if (!result.ok) return err(new ExecutionError('unknown', 'Cannot read that workspace file.'));
        output = filename[1] === 'cat' ? result.value.slice(0, 8192) : String(Buffer.byteLength(result.value));
      } else return err(new ExecutionError('shell_unavailable', 'Only pwd, ls, cat and wc -c are supported.'));
      options?.onOutput?.(output + '\n', context, { stream: 'stdout' });
      return ok({ exitCode: 0 });
    },
    joinPath: unavailable, openTextLineReader: unavailable, readTextLines: unavailable, readBinaryFile: unavailable,
    appendFile: unavailable, truncateFile: unavailable, flushFile: unavailable, renameFile: unavailable,
    listDir: unavailable, openDirReader: unavailable, watch: unavailable, canonicalPath: unavailable,
    createDir: unavailable, remove: unavailable, createTempDir: unavailable, createTempFile: unavailable,
    async cleanup() {},
  };
  return () => environment;
}
