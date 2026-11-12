import test from 'node:test';
import assert from 'node:assert/strict';
import { stageQueryOptions, readFilterLiteral } from '../../web/src/query-transport.js';

test('large options use bounded immutable blocks and small options remain inline', async () => {
  const options = { query: 'x'.repeat(5 << 20) + '\u4e2d\ud83d\ude80\n%_' };
  const parts = [], calls = [];
  const request = async (path, init) => {
    calls.push([path, init.method]);
    if (path === '/api/sources') {
      assert.equal(JSON.parse(init.body).purpose, 'query-options');
      return Response.json({ id: 'owned' });
    }
    if (init.method === 'PUT') {
      assert.ok(init.body.size <= 4 << 20);
      parts.push(init.body);
    }
    return Response.json({});
  };
  const staged = await stageQueryOptions(options, { request });
  assert.equal(staged.optionsSource, 'owned');
  assert.deepEqual(JSON.parse(await new Blob(parts).text()), options);
  await staged.release();
  assert.deepEqual(calls.at(-1), ['/api/sources/owned', 'DELETE']);
  const small = { query: 'literal' };
  assert.equal((await stageQueryOptions(small, { request })).options, small);
  assert.equal(calls.length, 4);
});

test('failed and cancelled staging always releases its owned source', async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController(), calls = [];
    const request = async (path, init) => {
      calls.push(init.method);
      if (init.method === 'POST') return Response.json({ id: 'owned' });
      if (init.method === 'PUT') {
        if (abort) { controller.abort(); throw new DOMException('cancelled', 'AbortError'); }
        return Response.json({ error: 'disk full' }, { status: 400 });
      }
      return new Response(null, { status: 204 });
    };
    await assert.rejects(stageQueryOptions({ query: 'x'.repeat(200000) }, { request, signal: controller.signal }));
    assert.deepEqual(calls, ['POST', 'PUT', 'DELETE']);
  }
});

test('literal pages reconstruct UTF-8 across byte boundaries and reject changed framing', async () => {
  const value = 'x'.repeat((256 << 10) - 1) + '\u4e2d\ud83d\ude80\x00\n%_';
  const bytes = new TextEncoder().encode(value);
  for (const changed of [false, true]) {
    const request = async (_path, init) => {
      const { offset, limit } = JSON.parse(init.body);
      return new Response(bytes.slice(offset, offset + limit), { headers: {
        'X-Query-Bytes': String(bytes.length + (changed && offset ? 1 : 0)), 'X-Query-Offset': String(offset),
      } });
    };
    if (changed) await assert.rejects(readFilterLiteral({}, false, { request }), /Invalid/);
    else assert.equal(await readFilterLiteral({}, false, { request }), value);
  }
});
