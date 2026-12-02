import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTCPServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import type { ErrorRequestHandler, Request } from 'express';
import { MongoClient } from 'mongodb';
import type { Document, Filter, FindOneAndUpdateOptions, UpdateFilter } from 'mongodb';
import { Agent, fetch } from 'undici';
import { actor, createAuth, readSessionCookie, sessionAbortSignal } from '../src/server/auth.ts';
import type { AccountRecord, Collections } from '../src/server/db.ts';
import { config } from '../src/server/config.ts';
import { AppError, decrypt, encrypt, hash, passwordHash, verifyPassword } from '../src/server/security.ts';

test('session cookie parser rejects ambiguous and malformed credentials', () => {
  const token = randomBytes(32).toString('base64url');
  assert.equal(readSessionCookie(`other=abc; loreferry_session=${token}; another=ok`), token);
  assert.equal(readSessionCookie(`loreferry_session=${token}; loreferry_session=${token}`), null);
  assert.equal(readSessionCookie('loreferry_session=short'), null);
  assert.equal(readSessionCookie(`loreferry_session=${'%'.repeat(43)}`), null);
  assert.equal(readSessionCookie(undefined), null);
  assert.equal(readSessionCookie('x'.repeat(17_000)), null);
  assert.throws(() => actor({} as Request), error => error instanceof AppError && error.code === 'AUTH_REQUIRED');
});

test('native scrypt uses independent salts and verifies without storing plaintext', async () => {
  const password = 'test password with unicode 知识';
  const first = await passwordHash(password);
  const second = await passwordHash(password);
  assert.notEqual(first, second);
  assert.ok(first.startsWith('scrypt:'));
  assert.ok(!first.includes(password));
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword('wrong password', first), false);
  assert.equal(await verifyPassword(password, 'invalid'), false);
});

test('provider credentials are encrypted with unique nonces and authentication rejects tampering', () => {
  const credential = 'test-only-provider-credential';
  const first = encrypt(credential);
  const second = encrypt(credential);
  assert.notEqual(first, second);
  assert.ok(!first.includes(credential));
  assert.equal(decrypt(first), credential);
  const parts = first.split('.');
  const ciphertext = Buffer.from(parts[2], 'base64url');
  ciphertext[0] ^= 1;
  parts[2] = ciphertext.toString('base64url');
  assert.throws(() => decrypt(parts.join('.')));
  assert.equal(encrypt(''), '');
  assert.equal(decrypt(''), '');
});

test('account authentication against isolated LoreFerry MongoDB', async t => {
  // This test can only touch the explicitly independent local infrastructure port.
  const url = new URL(config.mongoUrl);
  assert.equal(url.protocol, 'mongodb:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '27029');
  const client = new MongoClient(config.mongoUrl, { serverSelectionTimeoutMS: 1200 });
  try { await client.connect(); }
  catch {
    await client.close();
    t.skip('Start the independent LoreFerry MongoDB on 127.0.0.1:27029 to run authentication integration tests.');
    return;
  }
  const databaseName = `loreferry_test_auth_${randomBytes(8).toString('hex')}`;
  const database = client.db(databaseName);
  const db = Object.fromEntries(['users', 'providers', 'knowledgeBases', 'categories', 'documents', 'conversations', 'tokens', 'sessions']
    .map(name => [name, database.collection(name)])) as Collections;
  const dispatcher = new Agent({ connections: 8 });
  const sockets = new Set<Socket>();
  let server: ReturnType<typeof createServer> | undefined;
  let port = 0;
  const password = 'test-account-password';
  const firstEmail = `first-${randomUUID()}@example.test`;
  const secondEmail = `second-${randomUUID()}@example.test`;
  let firstCookie = '';
  let secondCookie = '';
  let firstOwner = '';
  let secondOwner = '';
  let base = '';
  let auth: ReturnType<typeof createAuth> | undefined;
  const eventControllers = new Set<AbortController>();

  async function call(path: string, options: { method?: string; value?: unknown; cookie?: string; token?: string } = {}) {
    const response = await fetch(`${base}${path}`, {
      method: options.method ?? 'GET', dispatcher,
      headers: { ...(options.value === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
      body: options.value === undefined ? undefined : JSON.stringify(options.value),
    });
    const content = await response.text();
    return { response, data: content ? JSON.parse(content) : null };
  }
  function getCookie(response: Awaited<ReturnType<typeof fetch>>): string {
    const cookie = response.headers.get('set-cookie');
    assert.ok(cookie);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Path=\//i);
    assert.equal(/; Secure(?:;|$)/i.test(cookie), config.publicUrl.startsWith('https:'));
    return cookie.split(';')[0];
  }
  async function events(cookie: string) {
    const controller = new AbortController();
    eventControllers.add(controller);
    const response = await fetch(`${base}/api/auth/events`, { dispatcher, headers: { cookie }, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/event-stream/);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    let connected!: () => void;
    const ready = new Promise<void>(resolve => { connected = resolve; });
    const ended = (async () => {
      let text = '';
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return text;
        text += decoder.decode(chunk.value, { stream: true });
        if (text.includes(': connected')) connected();
      }
    })().catch(error => { if (controller.signal.aborted) return ''; throw error; });
    await Promise.race([ready, ended.then(() => { throw new Error('Session stream ended before attachment.'); })]);
    return { stop: () => { controller.abort(); eventControllers.delete(controller); }, ended };
  }
  async function terminal(stream: Awaited<ReturnType<typeof events>>, expected: 'SESSION_REPLACED' | 'AUTH_REQUIRED') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let text: string;
    try { text = await Promise.race([stream.ended, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Session event was not delivered within five seconds.')), 5000);
      timer.unref();
    })]); } finally { clearTimeout(timer); }
    assert.match(text, /event: session-ended/);
    assert.match(text, new RegExp(`"code":"${expected}"`));
    stream.stop();
  }
  function pauseAccountMutation(ownerId: string, key: 'activeLoginId' | 'passwordHash', afterWrite = false) {
    const original = db.users.findOneAndUpdate;
    type Mutation = (filter: Filter<AccountRecord>, update: Document[] | UpdateFilter<AccountRecord>, options?: FindOneAndUpdateOptions) => Promise<unknown>;
    const invoke = original.bind(db.users) as Mutation;
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>(resolve => { arrive = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let used = false;
    db.users.findOneAndUpdate = (async (...args: Parameters<Mutation>) => {
      const [filter, update, options] = args;
      if (!used && filter._id === ownerId && update && '$set' in update && update.$set && key in update.$set) {
        used = true;
        if (afterWrite) {
          const result = await invoke(filter, update, options);
          arrive();
          await gate;
          return result;
        }
        arrive();
        await gate;
      }
      return invoke(filter, update, options);
    }) as typeof original;
    return { arrived, release, restore: () => { release(); db.users.findOneAndUpdate = original; } };
  }
  try {
    await db.users.createIndex({ email: 1 }, { unique: true });
    await db.tokens.createIndex({ hash: 1 }, { unique: true });
    const app = express();
    app.use(express.json({ limit: '256kb' }));
    auth = createAuth(db);
    app.use('/api/auth', auth.router);
    app.get('/session-only', auth.requireSession, (request, response) => { response.json(actor(request)); });
    app.get('/long-session', auth.requireSession, (request, response) => {
      response.set('Content-Type', 'text/event-stream');
      response.flushHeaders();
      response.write(': active\n\n');
      const signal = sessionAbortSignal(request)!;
      const end = () => { response.end(JSON.stringify({ aborted: true, code: (signal.reason as AppError)?.code })); };
      signal.addEventListener('abort', end, { once: true });
      response.once('close', () => signal.removeEventListener('abort', end));
    });
    app.post('/token-only', auth.requireToken, (request, response) => { response.json(actor(request)); });
    const errors: ErrorRequestHandler = (error, _request, response, _next) => {
      response.status(error instanceof AppError ? error.status : 500).json({ error: error instanceof AppError ? error.message : 'Internal error', code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' });
    };
    app.use(errors);
    server = createServer(app);
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    port = address.port;
    base = `http://127.0.0.1:${port}`;

    await t.test('registration normalizes email, isolates accounts, returns only public identity and hashes sessions', async () => {
      const first = await call('/api/auth/register', { method: 'POST', value: { email: `  ${firstEmail.toUpperCase()}  `, name: '  First  ', password } });
      assert.equal(first.response.status, 201);
      assert.equal(first.data.user.email, firstEmail);
      assert.equal(first.data.user.name, 'First');
      assert.deepEqual(Object.keys(first.data).sort(), ['settings', 'user']);
      assert.deepEqual(Object.keys(first.data.user).sort(), ['email', 'id', 'name']);
      assert.deepEqual(first.data.settings, { chatModel: null, embeddingModel: null, ready: false });
      assert.equal(first.response.headers.get('cache-control'), 'no-store');
      firstOwner = first.data.user.id;
      firstCookie = getCookie(first.response);
      const raw = readSessionCookie(firstCookie)!;
      const session = await db.sessions.findOne({ _id: hash(raw) });
      assert.ok(session);
      assert.equal(session.ownerId, firstOwner);
      assert.ok(session.expiresAt.getTime() > Date.now() + 6.9 * 24 * 60 * 60 * 1000);
      assert.equal(await db.sessions.findOne({ _id: raw }), null);
      const account = await db.users.findOne({ _id: firstOwner });
      assert.ok(account?.passwordHash.startsWith('scrypt:'));
      const second = await call('/api/auth/register', { method: 'POST', value: { email: secondEmail, name: 'Second', password } });
      assert.equal(second.response.status, 201);
      secondOwner = second.data.user.id;
      secondCookie = getCookie(second.response);
      assert.notEqual(firstOwner, secondOwner);
    });

    await t.test('strict inputs reject ownership injection and duplicate normalized emails conflict', async () => {
      for (const value of [
        { email: firstEmail, password, name: 'name', ownerId: secondOwner },
        { email: 'invalid', password, name: 'name' },
        { email: 'new@example.test', password: 'short', name: 'name' },
        { email: 'new@example.test', password: 'x'.repeat(257), name: 'name' },
      ]) {
        const invalid = await call('/api/auth/register', { method: 'POST', value });
        assert.equal(invalid.response.status, 400);
        assert.equal(invalid.data.code, 'AUTH_INPUT_INVALID');
      }
      const duplicate = await call('/api/auth/register', { method: 'POST', value: { email: firstEmail.toUpperCase(), name: 'Duplicate', password } });
      assert.equal(duplicate.response.status, 409);
      assert.equal(await db.users.countDocuments(), 2);
    });

    await t.test('session ownership comes from cookie, while Bearer credentials never authenticate session routes', async () => {
      const first = await call('/api/auth/me', { cookie: firstCookie });
      const second = await call('/api/auth/me', { cookie: secondCookie });
      assert.equal(first.data.user.id, firstOwner);
      assert.equal(second.data.user.id, secondOwner);
      assert.equal(first.response.headers.get('cache-control'), 'no-store');
      assert.equal((await call('/session-only')).response.status, 401);
      assert.equal((await call('/session-only', { token: `lf_${randomBytes(32).toString('base64url')}` })).response.status, 401);
      assert.equal((await call('/session-only', { cookie: `${firstCookie}; ${firstCookie}` })).response.status, 401);
    });

    await t.test('invalid accounts/passwords return the same response and repeated failures are throttled', async () => {
      const wrong = await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password: 'wrong-password' } });
      const missingEmail = `missing-${randomUUID()}@example.test`;
      const missing = await call('/api/auth/login', { method: 'POST', value: { email: missingEmail, password: 'wrong-password' } });
      assert.equal(wrong.response.status, 401);
      assert.deepEqual(wrong.data, missing.data);
      assert.equal((await call('/session-only', { cookie: firstCookie })).response.status, 200, 'wrong passwords must not evict the current browser');
      for (let count = 1; count < 5; count++) {
        const failed = await call('/api/auth/login', { method: 'POST', value: { email: missingEmail, password: 'wrong-password' } });
        assert.equal(failed.response.status, 401);
      }
      const limited = await call('/api/auth/login', { method: 'POST', value: { email: missingEmail, password: 'wrong-password' } });
      assert.equal(limited.response.status, 429);
      assert.ok(Number(limited.response.headers.get('retry-after')) > 0);
      assert.equal(limited.data.code, 'AUTH_RATE_LIMITED');
    });

    await t.test('login replaces the older device and stale logout cannot revoke a newer login', async () => {
      const before = firstCookie;
      const loggedIn = await call('/api/auth/login', { method: 'POST', cookie: before, value: { email: firstEmail, password } });
      assert.equal(loggedIn.response.status, 200);
      firstCookie = getCookie(loggedIn.response);
      assert.notEqual(firstCookie, before);
      const displaced = await call('/session-only', { cookie: before });
      assert.equal(displaced.response.status, 401);
      assert.equal(displaced.data.code, 'SESSION_REPLACED');
      assert.equal(displaced.response.headers.get('set-cookie'), null);
      const staleLogout = await call('/api/auth/logout', { method: 'POST', cookie: before });
      assert.equal(staleLogout.response.status, 204);
      assert.equal(staleLogout.response.headers.get('set-cookie'), null, 'an old logout must not clear a newer shared-browser cookie');
      assert.equal((await call('/session-only', { cookie: firstCookie })).response.status, 200);
      const logout = await call('/api/auth/logout', { method: 'POST', cookie: firstCookie });
      assert.equal(logout.response.status, 204);
      assert.match(logout.response.headers.get('set-cookie')!, /loreferry_session=;/);
      assert.equal((await call('/session-only', { cookie: firstCookie })).response.status, 401);
      assert.equal((await call('/session-only', { cookie: secondCookie })).response.status, 200);
      const again = await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } });
      firstCookie = getCookie(again.response);
    });

    await t.test('three concurrent correct logins publish exactly one valid browser family', async () => {
      const previous = firstCookie;
      const responses = await Promise.all(Array.from({ length: 3 }, () => call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } })));
      const cookies = responses.map(result => { assert.equal(result.response.status, 200); return getCookie(result.response); });
      const checks = await Promise.all(cookies.map(cookie => call('/session-only', { cookie })));
      assert.equal(checks.filter(result => result.response.status === 200).length, 1);
      firstCookie = cookies[checks.findIndex(result => result.response.status === 200)];
      for (const result of checks.filter(result => result.response.status !== 200)) assert.equal(result.data.code, 'SESSION_REPLACED');
      assert.equal((await call('/session-only', { cookie: previous })).data.code, 'SESSION_REPLACED');
      assert.equal((await call('/session-only', { cookie: secondCookie })).response.status, 200);
      const account = await db.users.findOne({ _id: firstOwner });
      const winner = await db.sessions.findOne({ _id: hash(readSessionCookie(firstCookie)!) });
      assert.equal(account?.activeLoginId, winner?.loginId);
    });

    await t.test('new-device login ends an idle event stream and active work without affecting another account', async () => {
      const previous = firstCookie;
      const firstStream = await events(previous);
      const otherStream = await events(secondCookie);
      const work = await fetch(`${base}/long-session`, { dispatcher, headers: { cookie: previous } });
      const workEnded = work.text();
      const login = await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } });
      assert.equal(login.response.status, 200);
      firstCookie = getCookie(login.response);
      await terminal(firstStream, 'SESSION_REPLACED');
      assert.match(await workEnded, /"aborted":true,"code":"SESSION_REPLACED"/);
      assert.equal((await call('/session-only', { cookie: firstCookie })).response.status, 200);
      assert.equal((await call('/session-only', { cookie: secondCookie })).response.status, 200);
      otherStream.stop();
      assert.equal(await otherStream.ended, '');
    });

    await t.test('idle streams observe remote-process replacement, logout and session expiry within five seconds', async () => {
      const remote = await events(firstCookie);
      await db.users.updateOne({ _id: firstOwner }, { $set: { activeLoginId: randomUUID() } });
      await terminal(remote, 'SESSION_REPLACED');
      let login = await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } });
      firstCookie = getCookie(login.response);
      const loggingOut = await events(firstCookie);
      assert.equal((await call('/api/auth/logout', { method: 'POST', cookie: firstCookie })).response.status, 204);
      await terminal(loggingOut, 'AUTH_REQUIRED');
      login = await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } });
      firstCookie = getCookie(login.response);
      const expiring = await events(firstCookie);
      await db.sessions.updateOne({ _id: hash(readSessionCookie(firstCookie)!) }, { $set: { expiresAt: new Date(Date.now() - 1) } });
      await terminal(expiring, 'AUTH_REQUIRED');
      login = await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } });
      firstCookie = getCookie(login.response);
    });

    await t.test('profile and appearance changes are validated and confined to the authenticated owner', async () => {
      for (const endpoint of ['profile', 'appearance']) {
        assert.equal((await call(`/api/auth/${endpoint}`, { method: 'PUT', value: {} })).response.status, 401);
      }
      const avatar = `data:image/png;base64,${(await readFile(new URL('../client/public/favicon-32x32.png', import.meta.url))).toString('base64')}`;
      for (const value of [{}, { name: 'Changed', ownerId: secondOwner }, { name: '\u0000' }, { name: 'x'.repeat(81) }]) {
        assert.equal((await call('/api/auth/profile', { method: 'PUT', cookie: firstCookie, value })).response.status, 400);
      }
      for (const image of ['https://example.test/avatar.png', 'data:image/svg+xml,<svg/>', 'data:image/png;base64,aGVsbG8=']) {
        assert.equal((await call('/api/auth/profile', { method: 'PUT', cookie: firstCookie, value: { avatar: image } })).response.status, 400);
      }
      const saved = await call('/api/auth/profile', { method: 'PUT', cookie: firstCookie, value: { name: ' 新称呼 ', avatar } });
      assert.equal(saved.response.status, 200);
      assert.equal(saved.data.name, '新称呼');
      assert.match(saved.data.avatarUrl, /^data:image\/png;base64,/);
      assert.equal(saved.data.passwordHash, undefined);
      assert.equal(saved.data.authVersion, undefined);
      for (const value of [{ mode: 'invalid', accentColor: '#2563eb' }, { mode: 'light', accentColor: 'red' }, { mode: 'dark', accentColor: '#2563eb', ownerId: secondOwner }]) {
        assert.equal((await call('/api/auth/appearance', { method: 'PUT', cookie: firstCookie, value })).response.status, 400);
      }
      const preferences = { mode: 'system', accentColor: '#7C3AED' };
      assert.equal((await call('/api/auth/appearance', { method: 'PUT', cookie: firstCookie, value: preferences })).response.status, 200);
      const identity = (await call('/api/auth/me', { cookie: firstCookie })).data.user;
      assert.equal(identity.name, '新称呼');
      assert.deepEqual(identity.appearance, { mode: 'system', accentColor: '#7c3aed' });
      assert.equal(identity.avatarUrl, saved.data.avatarUrl);
      const other = await db.users.findOne({ _id: secondOwner });
      assert.equal(other?.name, 'Second');
      assert.equal(other?.avatarData, undefined);
      assert.equal(other?.appearance, undefined);
      const removed = await call('/api/auth/profile', { method: 'PUT', cookie: firstCookie, value: { avatar: null } });
      assert.equal(removed.data.avatarUrl, undefined);
      assert.equal(removed.data.name, '新称呼');
    });

    await t.test('password rotation verifies the current secret, revokes other owner sessions and rejects stale login versions', async () => {
      const anotherLogin = await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } });
      const anotherCookie = firstCookie;
      firstCookie = getCookie(anotherLogin.response);
      const oldCookie = firstCookie;
      const stream = await events(firstCookie);
      const before = await db.users.findOne({ _id: firstOwner });
      const nextPassword = 'new-account-password-知识';
      assert.equal((await call('/api/auth/password', { method: 'POST', value: { currentPassword: password, newPassword: nextPassword } })).response.status, 401);
      assert.equal((await call('/api/auth/password', { method: 'POST', cookie: firstCookie, value: { currentPassword: 'wrong-password', newPassword: nextPassword } })).data.code, 'CURRENT_PASSWORD_INCORRECT');
      assert.equal((await call('/api/auth/password', { method: 'POST', cookie: firstCookie, value: { currentPassword: password, newPassword: password } })).data.code, 'PASSWORD_UNCHANGED');
      assert.equal((await call('/session-only', { cookie: firstCookie })).response.status, 200);
      const updated = await call('/api/auth/password', { method: 'POST', cookie: firstCookie, value: { currentPassword: password, newPassword: nextPassword } });
      assert.equal(updated.response.status, 204);
      firstCookie = getCookie(updated.response);
      assert.notEqual(firstCookie, oldCookie);
      for (const cookie of [oldCookie, anotherCookie]) assert.equal((await call('/session-only', { cookie })).response.status, 401);
      assert.equal((await call('/session-only', { cookie: firstCookie })).response.status, 200);
      assert.equal((await call('/session-only', { cookie: secondCookie })).response.status, 200);
      const after = await db.users.findOne({ _id: firstOwner });
      const oldFamily = await db.sessions.findOne({ _id: hash(readSessionCookie(oldCookie)!) });
      const newFamily = await db.sessions.findOne({ _id: hash(readSessionCookie(firstCookie)!) });
      assert.equal(oldFamily?.loginId, newFamily?.loginId, 'password rotation preserves its browser event family');
      // Force a monitor tick while the original stream still carries the old cookie.
      await new Promise(resolve => setTimeout(resolve, 2700));
      stream.stop();
      assert.equal(await stream.ended, '', 'same-browser password rotation does not sign out its event stream');
      assert.notEqual(after?.passwordHash, before?.passwordHash);
      assert.equal(await verifyPassword(nextPassword, after!.passwordHash), true);
      assert.equal(await verifyPassword(password, after!.passwordHash), false);
      const staleToken = randomBytes(32).toString('base64url');
      await db.sessions.insertOne({ _id: hash(staleToken), ownerId: firstOwner, authVersion: before?.authVersion ?? 0, expiresAt: new Date(Date.now() + 60_000) });
      assert.equal((await call('/session-only', { cookie: `loreferry_session=${staleToken}` })).response.status, 401);
      assert.equal((await call('/api/auth/login', { method: 'POST', value: { email: firstEmail, password } })).response.status, 401);
      const newLogin = await call('/api/auth/login', { method: 'POST', cookie: firstCookie, value: { email: firstEmail, password: nextPassword } });
      assert.equal(newLogin.response.status, 200);
      firstCookie = getCookie(newLogin.response);
      assert.equal(newLogin.data.user.passwordHash, undefined);
    });

    await t.test('API token authorization retains scope, ignores cookie/body owners and updates usage', async () => {
      const raw = `lf_${randomBytes(32).toString('base64url')}`;
      const tokenId = randomUUID();
      const scope = { knowledgeBaseIds: ['kb-first'], categoryIds: ['air'], includeDescendants: true };
      await db.tokens.insertOne({ _id: tokenId, ownerId: firstOwner, name: 'test', prefix: raw.slice(0, 12), hash: hash(raw), scope, createdAt: new Date().toISOString(), lastUsedAt: null });
      const result = await call('/token-only', { method: 'POST', token: raw, cookie: secondCookie, value: { ownerId: secondOwner } });
      assert.equal(result.response.status, 200);
      assert.equal(result.data.ownerId, firstOwner);
      assert.equal(result.data.tokenId, tokenId);
      assert.deepEqual(result.data.restriction, scope);
      assert.ok((await db.tokens.findOne({ _id: tokenId }))?.lastUsedAt);
      assert.equal((await call('/token-only', { method: 'POST', cookie: secondCookie })).response.status, 401);
      assert.equal((await call('/session-only', { token: raw })).response.status, 401);
      const separate = await call('/session-only', { cookie: secondCookie, token: raw });
      assert.equal(separate.data.ownerId, secondOwner);
      assert.equal(separate.data.restriction, undefined);
      await db.tokens.deleteOne({ _id: tokenId });
      assert.equal((await call('/token-only', { method: 'POST', token: raw })).response.status, 401);
    });

    await t.test('password/login races cannot reclaim or change a displaced browser account', async () => {
      const email = `races-${randomUUID()}@example.test`;
      const registered = await call('/api/auth/register', { method: 'POST', value: { email, name: 'Race checks', password } });
      assert.equal(registered.response.status, 201);
      const owner = registered.data.user.id;
      let cookie = getCookie(registered.response);
      const newPassword = 'race-new-account-password';
      const pausedLogin = pauseAccountMutation(owner, 'activeLoginId');
      try {
        const staleLogin = call('/api/auth/login', { method: 'POST', value: { email, password } });
        await pausedLogin.arrived;
        const rotation = await call('/api/auth/password', { method: 'POST', cookie, value: { currentPassword: password, newPassword } });
        assert.equal(rotation.response.status, 204);
        cookie = getCookie(rotation.response);
        pausedLogin.release();
        const rejected = await staleLogin;
        assert.equal(rejected.response.status, 401, 'login verified against an old password hash cannot publish after password rotation');
        assert.equal(rejected.response.headers.get('set-cookie'), null);
        assert.equal((await call('/session-only', { cookie })).response.status, 200);
      } finally { pausedLogin.restore(); }

      const pausedPassword = pauseAccountMutation(owner, 'passwordHash');
      try {
        const staleChange = call('/api/auth/password', { method: 'POST', cookie,
          value: { currentPassword: newPassword, newPassword: 'displaced-device-password' } });
        await pausedPassword.arrived;
        const login = await call('/api/auth/login', { method: 'POST', value: { email, password: newPassword } });
        assert.equal(login.response.status, 200);
        cookie = getCookie(login.response);
        pausedPassword.release();
        const rejected = await staleChange;
        assert.equal(rejected.response.status, 401);
        assert.equal(rejected.data.code, 'SESSION_REPLACED');
        assert.equal(rejected.response.headers.get('set-cookie'), null);
        assert.equal((await call('/session-only', { cookie })).response.status, 200);
        const account = await db.users.findOne({ _id: owner });
        assert.ok(account && await verifyPassword(newPassword, account.passwordHash));
        assert.equal(await db.sessions.countDocuments({ ownerId: owner, authVersion: 2 }), 0, 'failed rotations clean up their unpublished session');
      } finally { pausedPassword.restore(); }
    });

    await t.test('a delayed older login response cannot notify or revoke the newer winner', async () => {
      const email = `ordering-${randomUUID()}@example.test`;
      const registered = await call('/api/auth/register', { method: 'POST', value: { email, name: 'Login ordering', password } });
      const owner = registered.data.user.id;
      const delayed = pauseAccountMutation(owner, 'activeLoginId', true);
      let stream: Awaited<ReturnType<typeof events>> | undefined;
      try {
        const earlier = call('/api/auth/login', { method: 'POST', value: { email, password } });
        await delayed.arrived;
        const winner = await call('/api/auth/login', { method: 'POST', value: { email, password } });
        assert.equal(winner.response.status, 200);
        const cookie = getCookie(winner.response);
        stream = await events(cookie);
        delayed.release();
        const older = await earlier;
        assert.equal(older.response.status, 200);
        assert.equal((await call('/session-only', { cookie: getCookie(older.response) })).data.code, 'SESSION_REPLACED');
        assert.equal((await call('/session-only', { cookie })).response.status, 200);
        await new Promise(resolve => setTimeout(resolve, 150));
        stream.stop();
        assert.equal(await stream.ended, '', 'earlier completion must not tell the newer valid stream it was replaced');
      } finally { delayed.restore(); stream?.stop(); }
    });

    await t.test('an expiring old cookie during same-family password rotation cannot end the current event stream', async () => {
      const email = `expiry-rotation-${randomUUID()}@example.test`;
      const registered = await call('/api/auth/register', { method: 'POST', value: { email, name: 'Expiry rotation', password } });
      const owner = registered.data.user.id;
      const cookie = getCookie(registered.response);
      const sessionId = hash(readSessionCookie(cookie)!);
      const stream = await events(cookie);
      const original = db.sessions.findOne;
      let arrive!: () => void;
      let release!: () => void;
      const arrived = new Promise<void>(resolve => { arrive = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let used = false;
      db.sessions.findOne = (async (...args: Parameters<typeof original>) => {
        if (!used && args[0]?.ownerId === owner && args[0]?.loginId) {
          used = true;
          arrive();
          await gate;
        }
        return original.apply(db.sessions, args);
      }) as typeof original;
      try {
        await arrived;
        const rotation = await call('/api/auth/password', { method: 'POST', cookie,
          value: { currentPassword: password, newPassword: 'expiry-rotation-new-password' } });
        assert.equal(rotation.response.status, 204);
        await db.sessions.updateOne({ _id: sessionId }, { $set: { expiresAt: new Date(0) } });
        release();
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal((await call('/session-only', { cookie: getCookie(rotation.response) })).response.status, 200);
        stream.stop();
        assert.equal(await stream.ended, '', 'the monitor must retry a rotated same-family auth version rather than signing out its browser');
      } finally { release(); db.sessions.findOne = original; stream.stop(); }
    });

    await t.test('legacy cookies lazily claim one absent account slot and explicit logout cannot be reclaimed', async () => {
      const owner = randomUUID();
      await db.users.insertOne({ _id: owner, email: `legacy-${owner}@example.test`, name: 'Legacy', passwordHash: await passwordHash(password),
        settings: { chatModel: null, embeddingModel: null, ready: false }, createdAt: new Date().toISOString() });
      const raw = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
      await db.sessions.insertMany(raw.map(token => ({ _id: hash(token), ownerId: owner, expiresAt: new Date(Date.now() + 60_000) })));
      const cookies = raw.map(token => `loreferry_session=${token}`);
      const results = await Promise.all(cookies.map(cookie => call('/session-only', { cookie })));
      assert.equal(results.filter(result => result.response.status === 200).length, 1);
      const winner = cookies[results.findIndex(result => result.response.status === 200)];
      const stale = cookies[results.findIndex(result => result.response.status === 401)];
      assert.equal((await call('/session-only', { cookie: stale })).data.code, 'SESSION_REPLACED');
      assert.equal((await call('/api/auth/logout', { method: 'POST', cookie: winner })).response.status, 204);
      assert.equal((await db.users.findOne({ _id: owner }))?.activeLoginId, null);
      assert.equal((await call('/session-only', { cookie: stale })).response.status, 401, 'logout null is never treated as a missing legacy slot');
    });

    await t.test('expiry is checked before Mongo TTL cleanup, orphaned sessions and corrupt scopes fail closed', async () => {
      const rawCookie = readSessionCookie(firstCookie)!;
      await db.sessions.updateOne({ _id: hash(rawCookie) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      assert.ok(await db.sessions.findOne({ _id: hash(rawCookie) }));
      assert.equal((await call('/session-only', { cookie: firstCookie })).response.status, 401);
      const raw = `lf_${randomBytes(32).toString('base64url')}`;
      await db.tokens.insertOne({ _id: randomUUID(), ownerId: firstOwner, name: 'broken', prefix: raw.slice(0, 12), hash: hash(raw), scope: { knowledgeBaseIds: [] }, createdAt: new Date().toISOString(), lastUsedAt: null });
      await db.tokens.updateOne({ hash: hash(raw) }, { $set: { scope: { unexpected: 'field' } as never } });
      assert.equal((await call('/token-only', { method: 'POST', token: raw })).response.status, 401);
      await db.users.deleteOne({ _id: secondOwner });
      assert.equal((await call('/session-only', { cookie: secondCookie })).response.status, 401);
    });
  } finally {
    auth?.close();
    for (const controller of eventControllers) controller.abort();
    await dispatcher.destroy();
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
      const check = createTCPServer();
      check.listen(port, '127.0.0.1');
      await once(check, 'listening');
      await new Promise<void>(resolve => check.close(() => resolve()));
    }
    assert.match(databaseName, /^loreferry_test_auth_[a-f0-9]{16}$/);
    try { await database.dropDatabase(); } finally { await client.close(); }
  }
});
