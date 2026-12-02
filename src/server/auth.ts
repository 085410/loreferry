import { randomBytes, randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { config } from './config.ts';
import type { AccountRecord, Collections, SessionRecord } from './db.ts';
import { AppError, hash, passwordHash, verifyPassword } from './security.ts';
import { MAX_AVATAR_DATA_LENGTH, normalizeKnowledgeAvatar } from './avatars.ts';
import type { SearchScope, Settings, User } from '../shared/types.ts';

export type Principal = { ownerId: string; restriction?: SearchScope; tokenId?: string };
type BrowserSession = { ownerId: string; loginId: string; sessionId: string; authVersion: number };
type AuthenticatedRequest = Request & { loreferryPrincipal?: Principal; loreferrySession?: BrowserSession; loreferrySessionSignal?: AbortSignal };
const COOKIE_NAME = 'loreferry_session';
const SESSION_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const THROTTLE_WINDOW = 120_000;
const MAX_THROTTLE_KEYS = 10_000;
const SESSION_CHECK_INTERVAL = 2500;
const MAX_SESSION_STREAMS = 4096;
const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(8).max(256);
const loginSchema = z.object({ email, password }).strict();
const registerSchema = loginSchema.extend({ name: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/) }).strict();
const profileSchema = z.object({
  name: registerSchema.shape.name.optional(),
  avatar: z.string().max(MAX_AVATAR_DATA_LENGTH).nullable().optional(),
}).strict().refine(value => value.name !== undefined || value.avatar !== undefined);
const appearanceSchema = z.object({
  mode: z.enum(['light', 'dark', 'system']),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).transform(value => value.toLowerCase()),
}).strict();
const passwordSchema = z.object({ currentPassword: password, newPassword: password }).strict();
const scopeSchema = z.object({
  knowledgeBaseIds: z.array(z.string().min(1).max(255)).max(1000),
  categoryIds: z.array(z.string().min(1).max(255)).max(5000).optional(),
  documentIds: z.array(z.string().min(1).max(255)).max(10_000).optional(),
  includeDescendants: z.boolean().optional(),
}).strict();

function required(): AppError {
  return new AppError('AUTH_REQUIRED', '请先登录。', 401);
}
function replaced(): AppError {
  return new AppError('SESSION_REPLACED', '您的账号已在其他设备登录，当前设备已下线。', 401);
}
function invalidToken(): AppError {
  return new AppError('API_TOKEN_INVALID', '访问令牌无效或已撤销。', 401);
}
export function actor(request: Request): Principal {
  const principal = (request as AuthenticatedRequest).loreferryPrincipal;
  if (!principal?.ownerId) throw required();
  return principal;
}
/** Browser-session revocation also interrupts work that was already in flight. */
export function sessionAbortSignal(request: Request): AbortSignal | undefined {
  return (request as AuthenticatedRequest).loreferrySessionSignal;
}
function versionFilter(version: number): { authVersion: number } | { $or: ({ authVersion: number } | { authVersion: { $exists: false } })[] } {
  return version === 0 ? { $or: [{ authVersion: 0 }, { authVersion: { $exists: false } }] } : { authVersion: version };
}
function sessionFamily(session: SessionRecord): string {
  // Existing cookies acquire a stable family without resetting or bulk-migrating live users.
  return session.loginId ?? `legacy:${session._id}`;
}

/** Duplicate same-name cookies are rejected instead of selecting an ambiguous session. */
export function readSessionCookie(header: string | undefined): string | null {
  if (!header || header.length > 16_384) return null;
  let session: string | null = null;
  for (const entry of header.split(';')) {
    const separator = entry.indexOf('=');
    if (separator < 0 || entry.slice(0, separator).trim() !== COOKIE_NAME) continue;
    if (session !== null) return null;
    const value = entry.slice(separator + 1).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
    session = value;
  }
  return session;
}
function identity(account: AccountRecord): { user: User; settings: Settings } {
  return {
    user: { id: account._id, email: account.email, name: account.name,
      ...(account.avatarData && { avatarUrl: account.avatarData }), ...(account.appearance && { appearance: account.appearance }) },
    settings: {
      chatModel: account.settings?.chatModel ?? null,
      embeddingModel: account.settings?.embeddingModel ?? null,
      ready: account.settings?.ready === true,
    },
  };
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError('AUTH_INPUT_INVALID', '请填写有效的邮箱、姓名及 8～256 位密码。');
  return result.data;
}

export function createAuth(db: Collections): { router: Router; requireSession: RequestHandler; requireToken: RequestHandler; close: () => void } {
  const router = Router();
  const buckets = new Map<string, { attempts: number; expiresAt: number }>();
  let activePasswordOperations = 0;
  // A missing account still takes the same scrypt verification path as an existing account.
  const dummyHash = passwordHash(randomBytes(32).toString('base64url'));
  const secure = new URL(config.publicUrl).protocol === 'https:';
  const cookieOptions = { httpOnly: true, sameSite: 'lax' as const, secure, path: '/' };
  type Family = { ownerId: string; loginId: string; streams: Set<Response>; requests: Set<AbortController>; checking: boolean };
  const families = new Map<string, Family>();
  let streamCount = 0;
  let closed = false;
  let lastHeartbeat = Date.now();
  function familyKey(ownerId: string, loginId: string): string { return JSON.stringify([ownerId, loginId]); }
  function cleanupFamily(family: Family): void {
    if (!family.streams.size && !family.requests.size && families.get(familyKey(family.ownerId, family.loginId)) === family) {
      families.delete(familyKey(family.ownerId, family.loginId));
    }
  }
  function getFamily(session: Pick<BrowserSession, 'ownerId' | 'loginId'>): Family {
    const key = familyKey(session.ownerId, session.loginId);
    let family = families.get(key);
    if (!family) {
      family = { ownerId: session.ownerId, loginId: session.loginId, streams: new Set(), requests: new Set(), checking: false };
      families.set(key, family);
    }
    return family;
  }
  function endFamily(ownerId: string, loginId: string, reason: AppError): void {
    const key = familyKey(ownerId, loginId);
    const family = families.get(key);
    if (!family) return;
    families.delete(key);
    // Flush the explanation before cancellation can close a response using the same signal.
    for (const response of family.streams) {
      if (!response.destroyed && !response.writableEnded) {
        response.write(`event: session-ended\ndata: ${JSON.stringify({ code: reason.code, message: reason.message })}\n\n`);
        response.end();
      }
    }
    for (const controller of family.requests) controller.abort(reason);
  }
  async function familyFailure(family: Pick<Family, 'ownerId' | 'loginId'>): Promise<AppError | null> {
    const account = await db.users.findOne({ _id: family.ownerId }, { projection: { activeLoginId: 1, authVersion: 1 } });
    if (!account) return required();
    if (account.activeLoginId !== family.loginId) return account.activeLoginId ? replaced() : required();
    const session = await db.sessions.findOne({ ownerId: family.ownerId, loginId: family.loginId,
      ...versionFilter(account.authVersion ?? 0), expiresAt: { $gt: new Date() } }, { projection: { _id: 1 } });
    if (session) return null;
    // Password rotation preserves the family. Its old version may expire between
    // these reads, so retry the newly published version before announcing logout.
    const latest = await db.users.findOne({ _id: family.ownerId }, { projection: { activeLoginId: 1, authVersion: 1 } });
    if (!latest || latest.activeLoginId !== family.loginId) return latest?.activeLoginId ? replaced() : required();
    if ((latest.authVersion ?? 0) !== (account.authVersion ?? 0)) {
      const rotated = await db.sessions.findOne({ ownerId: family.ownerId, loginId: family.loginId,
        ...versionFilter(latest.authVersion ?? 0), expiresAt: { $gt: new Date() } }, { projection: { _id: 1 } });
      if (rotated) return null;
      const confirmed = await db.users.findOne({ _id: family.ownerId }, { projection: { activeLoginId: 1, authVersion: 1 } });
      if (confirmed?.activeLoginId === family.loginId && (confirmed.authVersion ?? 0) !== (latest.authVersion ?? 0)) return null;
    }
    return required();
  }
  const sessionTimer = setInterval(() => {
    const heartbeat = Date.now() - lastHeartbeat >= 15_000;
    if (heartbeat) lastHeartbeat = Date.now();
    for (const family of families.values()) {
      if (heartbeat) for (const response of family.streams) if (!response.destroyed && !response.writableEnded) response.write(': keepalive\n\n');
      if (family.checking) continue;
      family.checking = true;
      void familyFailure(family).then(error => {
        if (!closed && error && families.get(familyKey(family.ownerId, family.loginId)) === family) endFamily(family.ownerId, family.loginId, error);
      }).catch(() => {
        // A temporary database outage is not evidence that a valid user has logged out.
      }).finally(() => { family.checking = false; cleanupFamily(family); });
    }
  }, SESSION_CHECK_INTERVAL);
  sessionTimer.unref();

  function trackRequest(request: Request, response: Response, session: BrowserSession): AbortController {
    const authenticated = request as AuthenticatedRequest;
    authenticated.loreferrySession = session;
    const controller = new AbortController();
    authenticated.loreferrySessionSignal = controller.signal;
    const family = getFamily(session);
    family.requests.add(controller);
    const cleanup = () => {
      response.off('finish', cleanup);
      response.off('close', cleanup);
      family.requests.delete(controller);
      cleanupFamily(family);
    };
    response.once('finish', cleanup);
    response.once('close', cleanup);
    if (response.destroyed || response.writableEnded) {
      cleanup();
      controller.abort(new Error('Client disconnected.'));
    }
    return controller;
  }

  function consumeBucket(key: string, limit: number, response: Response): void {
    const now = Date.now();
    const old = buckets.get(key);
    if (old && old.expiresAt > now && old.attempts >= limit) {
      response.set('Retry-After', String(Math.max(1, Math.ceil((old.expiresAt - now) / 1000))));
      throw new AppError('AUTH_RATE_LIMITED', '尝试次数过多，请两分钟后重试。', 429);
    }
    if (buckets.size >= MAX_THROTTLE_KEYS) {
      for (const [candidate, value] of buckets) if (value.expiresAt <= now) buckets.delete(candidate);
      if (buckets.size >= MAX_THROTTLE_KEYS) buckets.delete(buckets.keys().next().value!);
    }
    buckets.set(key, old && old.expiresAt > now
      ? { ...old, attempts: old.attempts + 1 }
      : { attempts: 1, expiresAt: now + THROTTLE_WINDOW });
  }
  function address(request: Request): string {
    return request.ip || request.socket.remoteAddress || 'unknown';
  }
  async function passwordOperation<T>(action: () => Promise<T>): Promise<T> {
    if (activePasswordOperations >= 4) throw new AppError('AUTH_BUSY', '当前登录请求较多，请稍后重试。', 429);
    activePasswordOperations++;
    try { return await action(); } finally { activePasswordOperations--; }
  }
  async function startSession(account: AccountRecord, response: Response): Promise<void> {
    const token = randomBytes(32).toString('base64url');
    const loginId = randomUUID();
    const sessionId = hash(token);
    await db.sessions.insertOne({ _id: sessionId, ownerId: account._id, loginId, authVersion: account.authVersion ?? 0, expiresAt: new Date(Date.now() + SESSION_LIFETIME) });
    let previous: AccountRecord | null;
    try {
      previous = await db.users.findOneAndUpdate({ _id: account._id, passwordHash: account.passwordHash, ...versionFilter(account.authVersion ?? 0) },
        { $set: { activeLoginId: loginId } }, { returnDocument: 'before' });
    } catch (error) {
      await db.sessions.deleteOne({ _id: sessionId, ownerId: account._id });
      throw error;
    }
    if (!previous) {
      await db.sessions.deleteOne({ _id: sessionId, ownerId: account._id });
      throw new AppError('INVALID_CREDENTIALS', '邮箱或密码错误。', 401);
    }
    // Notify exactly the generation replaced by this atomic write. A delayed earlier login
    // must never revoke a later successful login's live connection.
    if (previous.activeLoginId) endFamily(account._id, previous.activeLoginId, replaced());
    response.cookie(COOKIE_NAME, token, { ...cookieOptions, maxAge: SESSION_LIFETIME });
  }

  const requireSession: RequestHandler = async (request, response, next) => {
    try {
      const token = readSessionCookie(request.headers.cookie);
      if (!token) throw required();
      const session = await db.sessions.findOne({ _id: hash(token), expiresAt: { $gt: new Date() } });
      let account = session && await db.users.findOne({ _id: session.ownerId }, { projection: { _id: 1, authVersion: 1, activeLoginId: 1 } });
      if (!session || !account || (session.authVersion ?? 0) !== (account.authVersion ?? 0)) throw required();
      const loginId = sessionFamily(session);
      if (account.activeLoginId === undefined) {
        account = await db.users.findOneAndUpdate({ _id: account._id, activeLoginId: { $exists: false }, ...versionFilter(session.authVersion ?? 0) },
          { $set: { activeLoginId: loginId } }, { returnDocument: 'after', projection: { _id: 1, authVersion: 1, activeLoginId: 1 } })
          ?? await db.users.findOne({ _id: account._id }, { projection: { _id: 1, authVersion: 1, activeLoginId: 1 } });
      }
      if (!account || (session.authVersion ?? 0) !== (account.authVersion ?? 0)) throw required();
      if (account.activeLoginId !== loginId) throw account.activeLoginId ? replaced() : required();
      if (!session.loginId) await db.sessions.updateOne({ _id: session._id, ownerId: session.ownerId, loginId: { $exists: false } }, { $set: { loginId } });
      (request as AuthenticatedRequest).loreferryPrincipal = Object.freeze({ ownerId: session.ownerId });
      const controller = trackRequest(request, response, { ownerId: session.ownerId, loginId, sessionId: session._id, authVersion: session.authVersion ?? 0 });
      // Close the validation-to-tracking gap for long requests as well as event streams.
      const current = await db.users.findOne({ _id: session.ownerId, activeLoginId: loginId, ...versionFilter(session.authVersion ?? 0) }, { projection: { _id: 1 } });
      if (!current) {
        const latest = await db.users.findOne({ _id: session.ownerId }, { projection: { activeLoginId: 1 } });
        const error = latest?.activeLoginId && latest.activeLoginId !== loginId ? replaced() : required();
        controller.abort(error);
        throw error;
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      next();
    } catch (error) { next(error); }
  };
  const requireToken: RequestHandler = async (request, response, next) => {
    try {
      const authorization = request.headers.authorization;
      const match = typeof authorization === 'string' ? authorization.match(/^Bearer (lf_[A-Za-z0-9_-]{32,128})$/i) : null;
      if (!match) throw invalidToken();
      const credentialHash = hash(match[1]);
      const token = await db.tokens.findOne({ hash: credentialHash });
      const scope = scopeSchema.safeParse(token?.scope);
      if (!token || !scope.success || !await db.users.findOne({ _id: token.ownerId }, { projection: { _id: 1 } })) throw invalidToken();
      const updated = await db.tokens.updateOne({ _id: token._id, ownerId: token.ownerId, hash: credentialHash }, { $set: { lastUsedAt: new Date().toISOString() } });
      if (!updated.matchedCount) throw invalidToken();
      (request as AuthenticatedRequest).loreferryPrincipal = Object.freeze({ ownerId: token.ownerId, tokenId: token._id, restriction: scope.data });
      next();
    } catch (error) {
      if (error instanceof AppError && error.code === 'API_TOKEN_INVALID') response.set('WWW-Authenticate', 'Bearer realm="LoreFerry"');
      next(error);
    }
  };

  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    response.set('Pragma', 'no-cache');
    next();
  });
  router.post('/register', async (request, response) => {
    if (!config.registrationEnabled) throw new AppError('REGISTRATION_DISABLED', '当前未开放注册。', 403);
    const input = parse(registerSchema, request.body);
    consumeBucket(`register:${hash(address(request))}`, 20, response);
    const account: AccountRecord = {
      _id: randomUUID(), email: input.email, name: input.name,
      passwordHash: await passwordOperation(() => passwordHash(input.password)),
      settings: { chatModel: null, embeddingModel: null, ready: false }, createdAt: new Date().toISOString(),
    };
    try { await db.users.insertOne(account); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000) {
        throw new AppError('EMAIL_ALREADY_REGISTERED', '该邮箱已注册，请直接登录。', 409);
      }
      throw error;
    }
    await startSession(account, response);
    response.status(201).json(identity(account));
  });
  router.post('/login', async (request, response) => {
    const input = parse(loginSchema, request.body);
    const key = `login:${hash(`${address(request)}\0${input.email}`)}`;
    consumeBucket(key, 5, response);
    consumeBucket(`login-ip:${hash(address(request))}`, 40, response);
    const account = await db.users.findOne({ email: input.email });
    const verified = await passwordOperation(async () => verifyPassword(input.password, account?.passwordHash ?? await dummyHash));
    if (!account || !verified) throw new AppError('INVALID_CREDENTIALS', '邮箱或密码错误。', 401);
    buckets.delete(key);
    await startSession(account, response);
    response.json(identity(account));
  });
  router.get('/me', requireSession, async (request, response) => {
    const account = await db.users.findOne({ _id: actor(request).ownerId });
    if (!account) throw required();
    response.json(identity(account));
  });
  router.get('/events', requireSession, async (request, response) => {
    if (response.destroyed || response.writableEnded) return;
    if (closed) throw new AppError('AUTH_BUSY', '服务正在重启，请稍后重试。', 503);
    if (streamCount >= MAX_SESSION_STREAMS) throw new AppError('AUTH_BUSY', '登录状态连接较多，请稍后重试。', 429);
    const session = (request as AuthenticatedRequest).loreferrySession!;
    const family = getFamily(session);
    response.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
    family.streams.add(response);
    streamCount++;
    let removed = false;
    const cleanup = () => {
      if (removed) return;
      removed = true;
      response.off('finish', cleanup);
      response.off('close', cleanup);
      family.streams.delete(response);
      streamCount--;
      cleanupFamily(family);
    };
    response.once('finish', cleanup);
    response.once('close', cleanup);
    if (response.destroyed || response.writableEnded) { cleanup(); return; }
    // Register first, then revalidate: a login between authentication and attachment
    // cannot leave an idle old browser believing it is still signed in.
    try {
      const failure = await familyFailure(family);
      if (failure) endFamily(session.ownerId, session.loginId, failure);
      else if (!response.writableEnded && !response.destroyed) response.write(': connected\n\n');
    } catch {
      response.end();
    }
  });
  router.put('/profile', requireSession, async (request, response) => {
    const result = profileSchema.safeParse(request.body);
    if (!result.success) throw new AppError('PROFILE_INPUT_INVALID', '请填写有效的称呼或头像。');
    const { name, avatar } = result.data;
    const avatarData = normalizeKnowledgeAvatar(avatar);
    const session = (request as AuthenticatedRequest).loreferrySession!;
    const account = await db.users.findOneAndUpdate({ _id: actor(request).ownerId, activeLoginId: session.loginId, ...versionFilter(session.authVersion) }, {
      $set: { ...(name !== undefined && { name }), ...(avatarData !== undefined && { avatarData }) },
    }, { returnDocument: 'after' });
    if (!account) throw required();
    response.json(identity(account).user);
  });
  router.put('/appearance', requireSession, async (request, response) => {
    const result = appearanceSchema.safeParse(request.body);
    if (!result.success) throw new AppError('APPEARANCE_INPUT_INVALID', '请选择有效的显示模式与强调色。');
    const session = (request as AuthenticatedRequest).loreferrySession!;
    const account = await db.users.findOneAndUpdate({ _id: actor(request).ownerId, activeLoginId: session.loginId, ...versionFilter(session.authVersion) }, { $set: { appearance: result.data } }, { returnDocument: 'after' });
    if (!account) throw required();
    response.json(identity(account).user);
  });
  router.post('/password', requireSession, async (request, response) => {
    const input = passwordSchema.safeParse(request.body);
    if (!input.success) throw new AppError('PASSWORD_INPUT_INVALID', '当前密码和新密码需要为 8～256 位。');
    const ownerId = actor(request).ownerId;
    const session = (request as AuthenticatedRequest).loreferrySession!;
    consumeBucket(`password:${ownerId}`, 5, response);
    const account = await db.users.findOne({ _id: ownerId });
    if (!account) throw required();
    if (account.activeLoginId !== session.loginId) throw account.activeLoginId ? replaced() : required();
    await passwordOperation(async () => {
      if (!await verifyPassword(input.data.currentPassword, account.passwordHash)) throw new AppError('CURRENT_PASSWORD_INCORRECT', '当前密码不正确。');
      if (input.data.newPassword === input.data.currentPassword) throw new AppError('PASSWORD_UNCHANGED', '新密码需要与当前密码不同。');
      const nextHash = await passwordHash(input.data.newPassword);
      const token = randomBytes(32).toString('base64url');
      const sessionId = hash(token);
      const nextVersion = (account.authVersion ?? 0) + 1;
      await db.sessions.insertOne({ _id: sessionId, ownerId, loginId: session.loginId, authVersion: nextVersion, expiresAt: new Date(Date.now() + SESSION_LIFETIME) });
      let result: AccountRecord | null;
      try {
        result = await db.users.findOneAndUpdate({ _id: ownerId, passwordHash: account.passwordHash,
          ...versionFilter(session.authVersion), activeLoginId: session.loginId }, {
          $set: { passwordHash: nextHash, authVersion: nextVersion },
        }, { returnDocument: 'after' });
      } catch (error) {
        await db.sessions.deleteOne({ _id: sessionId, ownerId });
        throw error;
      }
      if (!result) {
        await db.sessions.deleteOne({ _id: sessionId, ownerId });
        const current = await db.users.findOne({ _id: ownerId }, { projection: { activeLoginId: 1 } });
        if (current?.activeLoginId !== session.loginId) throw current?.activeLoginId ? replaced() : required();
        throw new AppError('PASSWORD_CHANGED', '密码已发生变化，请使用最新密码重新登录。', 409);
      }
      // Preserve this browser family and its event stream while replacing its cookie.
      // Older generations stay TTL-bound so they can give an explicit rejection reason.
      response.cookie(COOKIE_NAME, token, { ...cookieOptions, maxAge: SESSION_LIFETIME });
    });
    response.sendStatus(204);
  });
  router.post('/logout', async (request, response) => {
    const token = readSessionCookie(request.headers.cookie);
    if (token) {
      const session = await db.sessions.findOne({ _id: hash(token) });
      if (session) {
        const loginId = sessionFamily(session);
        const result = await db.users.updateOne({ _id: session.ownerId, activeLoginId: loginId, ...versionFilter(session.authVersion ?? 0) },
          { $set: { activeLoginId: null } });
        if (result.matchedCount) {
          endFamily(session.ownerId, loginId, required());
          await db.sessions.deleteMany({ ownerId: session.ownerId, loginId });
          response.clearCookie(COOKIE_NAME, cookieOptions);
        } else await db.sessions.deleteOne({ _id: session._id, ownerId: session.ownerId });
      }
    }
    response.status(204).end();
  });
  function close(): void {
    closed = true;
    clearInterval(sessionTimer);
    for (const family of families.values()) {
      // A restart should reconnect rather than announce a revoked login.
      for (const response of family.streams) response.end();
      for (const controller of family.requests) controller.abort(new Error('Authentication service closed.'));
    }
    families.clear();
    buckets.clear();
  }
  return { router, requireSession, requireToken, close };
}
