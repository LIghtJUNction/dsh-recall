import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, symlink, writeFile, lstat, mkdir, rm } from 'node:fs/promises';
import * as plugin from '../src/index.js';
import { createHost } from './host.js';
import { fixture, object, value, modelCall } from './util.js';
test('explicit save, duplicate identity, search, restart persistence and revision deletion', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(value(await f.host.execute('recall_search', {})), []);
    const saved = object(await f.host.execute('recall_save', { text: 'Decided to use SQLite storage', role: 'user', sessionId: 'source-session' }));
    assert.equal(object(await f.host.execute('recall_save', { text: 'Decided to use SQLite storage', role: 'user', sessionId: 'source-session' })).id, saved.id);
    assert.equal((await lstat(`${f.root}/.dsh-recall/records.json`)).mode & 0o777, 0o600);
    const second = await createHost(f.root);
    try {
      await second.ctx.plugin(plugin, { root: f.root });
      const found = value(await second.execute('recall_search', { query: 'SQLITE decided' }));
      assert.ok(Array.isArray(found)); assert.equal(found.length, 1);
      assert.ok((await second.execute('recall_delete', { id: saved.id, expectedRevision: 'old' })).isError);
      assert.equal(value(await second.execute('recall_delete', { id: saved.id, expectedRevision: saved.revision })), true);
    } finally { await second.close(); }
    assert.deepEqual(value(await f.host.execute('recall_search', {})), []);
    assert.deepEqual(await readdir(`${f.root}/.dsh-recall`), ['records.json']);
  } finally { await f.close(); }
});
test('concurrent writers never lose accepted records; busy locks fail closed', async () => {
  const f = await fixture();
  try {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => f.host.execute('recall_save', { text: `excerpt ${i}`, role: 'assistant' })));
    const accepted = results.filter(result => !result.isError);
    assert.ok(accepted.length >= 1);
    const records = value(await f.host.execute('recall_search', { limit: 50 }));
    assert.ok(Array.isArray(records)); assert.equal(records.length, accepted.length);
    await writeFile(`${f.root}/.dsh-recall/write.lock`, 'crashed writer');
    assert.ok((await f.host.execute('recall_save', { text: 'new', role: 'user' })).isError);
    await rm(`${f.root}/.dsh-recall/write.lock`);
  } finally { await f.close(); }
});
test('symlink directory/store, corrupt data and invalid input are rejected', async () => {
  const f = await fixture();
  try {
    await symlink('/tmp', `${f.root}/.dsh-recall`);
    assert.ok((await f.host.execute('recall_save', { text: 'secret', role: 'user' })).isError);
    assert.ok((await f.host.execute('recall_search', {})).isError);
    await rm(`${f.root}/.dsh-recall`);
    await mkdir(`${f.root}/.dsh-recall`);
    await symlink('/etc/passwd', `${f.root}/.dsh-recall/records.json`);
    assert.ok((await f.host.execute('recall_search', {})).isError);
    await rm(`${f.root}/.dsh-recall/records.json`);
    await writeFile(`${f.root}/.dsh-recall/records.json`, '[{}]');
    assert.ok((await f.host.execute('recall_search', {})).isError);
    assert.ok((await f.host.execute('recall_save', { text: '', role: 'user' })).isError);
    assert.ok((await f.host.execute('recall_save', { text: 'x', role: 'system' })).isError);
  } finally { await f.close(); }
});
test('offline model saves explicit excerpt; abort prevents writes and dispose removes tools', async () => {
  const f = await fixture();
  try {
    await modelCall(f.host, 'recall_save', { text: 'Explicit chosen conversation excerpt', role: 'assistant' });
    assert.match(JSON.stringify(f.host.model.requests[1]), /Explicit chosen conversation excerpt/);
    const controller = new AbortController(); controller.abort();
    assert.ok((await f.host.execute('recall_save', { text: 'must not be saved', role: 'user' }, controller.signal)).isError);
    assert.deepEqual(value(await f.host.execute('recall_search', { query: 'must not' })), []);
    await f.fiber.dispose();
    assert.equal(f.host.ctx.tools.get('recall_save'), undefined);
  } finally { await f.close(); }
});
