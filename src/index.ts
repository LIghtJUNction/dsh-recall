import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { digest, lifetime, readText, safePath } from './local.js';
import { workspace } from './support.js';

export const name = 'dsh-recall';
export const inject = ['tools', 'workingDirectory'];
export const Config = Schema.object({ root: Schema.string() });
export type Config = ReturnType<typeof Config>;
const recordSchema = Schema.object({ id: Schema.string().required(), revision: Schema.string().required(), role: Schema.union(['user', 'assistant']).required(), text: Schema.string().required(), sessionId: Schema.string().required(), savedAt: Schema.string().required() });
const recordsSchema = Schema.array(recordSchema);
type Record = ReturnType<typeof recordSchema>;
const outputRecord = {
  type: 'object', additionalProperties: false, properties: {
    id: { type: 'string', required: true }, revision: { type: 'string', required: true },
    role: { type: 'string', required: true }, text: { type: 'string', required: true },
    sessionId: { type: 'string', required: true }, savedAt: { type: 'string', required: true },
  },
} satisfies import('@deepseek-ai/dsh-tools').ValueSchemaSpec;
function missing(error: unknown): boolean { return error instanceof Error && 'code' in error && error.code === 'ENOENT'; }
async function directory(root: string) {
  root = await realpath(root);
  try { await mkdir(`${root}/.dsh-recall`, { mode: 0o700 }); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  const dir = await safePath(root, '.dsh-recall');
  if (!(await lstat(dir)).isDirectory()) throw new Error('Recall storage must be a directory');
  return { root, dir };
}
async function load(root: string, signal: AbortSignal): Promise<Record[]> {
  let text: string;
  try { text = await readText(root, '.dsh-recall/records.json', signal, 4 * 1024 * 1024); }
  catch (error) { if (missing(error)) return []; throw error; }
  const raw: unknown = JSON.parse(text);
  const records: ReturnType<typeof recordsSchema> = Schema.resolve(raw, recordsSchema, {})[0];
  if (records.length > 200 || new Set(records.map(r => r.id)).size !== records.length) throw new Error('Invalid recall store size or duplicate ids');
  for (const record of records) {
    if (!/^[a-f0-9-]{36}$/.test(record.id) || Buffer.byteLength(record.text) > 50000 || digest(JSON.stringify([record.role, record.text, record.sessionId])) !== record.revision) throw new Error('Invalid recall record');
  }
  return records;
}
async function mutate<T>(root: string, signal: AbortSignal, operation: (records: Record[]) => { records: Record[]; value: T }): Promise<T> {
  const location = await directory(root);
  signal.throwIfAborted();
  let lock;
  try { lock = await open(`${location.dir}/write.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new Error('Recall store busy; retry. A crashed writer lock requires manual inspection/removal');
    throw error;
  }
  const temporary = `${location.dir}/${randomUUID()}.tmp`;
  try {
    const next = operation(await load(location.root, signal));
    const text = JSON.stringify(next.records);
    if (next.records.length > 200 || Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error('Recall store capacity reached');
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(text, { encoding: 'utf8', signal }); await handle.sync(); }
    finally { await handle.close(); }
    signal.throwIfAborted();
    await safePath(location.root, '.dsh-recall');
    // Reject redirected destinations rather than replacing a symlink or special file.
    try { await safePath(location.root, '.dsh-recall/records.json'); }
    catch (error) { if (!missing(error)) throw error; }
    await rename(temporary, `${location.dir}/records.json`);
    return next.value;
  } finally {
    await rm(temporary, { force: true });
    await lock.close();
    await rm(`${location.dir}/write.lock`, { force: true });
  }
}
export function apply(ctx: Context, config: Config) {
  const run = lifetime(ctx);
  ctx.tools.register(defineTool({
    name: 'recall_save', description: 'Explicitly save a provided conversation excerpt in this local project. Does not crawl sessions. Do not save secrets. Optional sessionId is attribution only.',
    parameters: { text: { type: 'string', required: true }, role: { type: 'string', enum: ['user', 'assistant'], required: true }, sessionId: { type: 'string' } },
    output: { schema: outputRecord, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => run(exec.signal, async signal => {
      if (!args.text.trim() || Buffer.byteLength(args.text) > 50000) throw new Error('Excerpt must contain 1-50000 UTF-8 bytes');
      const sessionId = args.sessionId ?? exec.agent?.id ?? 'manual';
      if (!sessionId || sessionId.length > 200) throw new Error('Invalid sessionId');
      const revision = digest(JSON.stringify([args.role, args.text, sessionId]));
      const record = { id: randomUUID(), revision, role: args.role, text: args.text, sessionId, savedAt: new Date().toISOString() };
      return mutate(workspace(ctx, exec, config.root), signal, records => {
        const duplicate = records.find(r => r.revision === revision);
        return duplicate ? { records, value: duplicate } : { records: [...records, record], value: record };
      });
    }),
  }));
  ctx.tools.register(defineTool({
    name: 'recall_search', description: 'Literal case-insensitive AND search over explicitly saved project excerpts; empty query lists newest records first. Never searches DSH sessions.',
    parameters: { query: { type: 'string' }, limit: { type: 'integer' } },
    output: { schema: { type: 'array', items: outputRecord }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: () => true,
    execute: (args, exec) => run(exec.signal, async signal => {
      const limit = args.limit ?? 10;
      if (limit < 1 || limit > 50 || (args.query?.length ?? 0) > 500) throw new Error('limit must be 1-50 and query at most 500 characters');
      const root = await realpath(workspace(ctx, exec, config.root));
      const records = await load(root, signal);
      const terms = (args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      signal.throwIfAborted();
      return records.filter(r => terms.every(t => r.text.toLowerCase().includes(t))).reverse().slice(0, limit);
    }),
  }));
  ctx.tools.register(defineTool({
    name: 'recall_delete', description: 'Delete an explicitly saved project excerpt only if its revision matches the search result.',
    parameters: { id: { type: 'string', required: true }, expectedRevision: { type: 'string', required: true } },
    output: { schema: { type: 'boolean' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: (args, exec) => run(exec.signal, signal => mutate(workspace(ctx, exec, config.root), signal, records => {
      const record = records.find(r => r.id === args.id);
      if (!record) throw new Error('Unknown recall id');
      if (record.revision !== args.expectedRevision) throw new Error('Stale revision');
      return { records: records.filter(r => r.id !== args.id), value: true };
    })),
  }));
}
