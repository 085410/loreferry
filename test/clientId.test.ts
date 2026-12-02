import assert from 'node:assert/strict';
import test from 'node:test';
import { createClientId } from '../client/src/clientId.ts';

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('client identities use the native UUID API when it is available', () => {
  const expected = '233d3a01-bcf5-4f11-b92a-98d89a8a2a44';
  const source = { randomUUID() { assert.equal(this, source); return expected; },
    getRandomValues() { throw new Error('The fallback should not be used'); } };
  assert.equal(createClientId(source), expected);
});

test('HTTP-compatible random values produce distinct valid version-4 identities without randomUUID', () => {
  const source = { getRandomValues: (bytes: Uint8Array) => crypto.getRandomValues(bytes) };
  const ids = Array.from({ length: 2000 }, () => createClientId(source));
  assert.ok(ids.every(id => uuidV4.test(id)));
  assert.equal(new Set(ids).size, ids.length);
  const zeros = createClientId({ getRandomValues: bytes => bytes.fill(0) });
  assert.equal(zeros, '00000000-0000-4000-8000-000000000000');
});

test('an unavailable random source reports a useful error instead of creating weak identities', () => {
  assert.throws(() => createClientId({ getRandomValues: undefined } as never), /当前浏览器无法生成/);
});
