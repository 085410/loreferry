import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import ipaddr from 'ipaddr.js';
import { Agent, ProxyAgent, request as httpRequest, Headers, Response } from 'undici';
import type { Dispatcher } from 'undici';
import type { ModelEntry, ModelKind, Provider, ProviderKind } from '../shared/types.ts';

/** Safe public errors: never include credentials, remote response bodies or URLs. */
export class ProviderError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_EVENT_BYTES = 1024 * 1024;
const MAX_DIMENSIONS = 65_536;
const MAX_MODEL_PAGES = 30;
const MAX_MODELS = 6000;
const RETRIES = 2;
const defaults: Record<ProviderKind, { baseUrl: string; models: ModelEntry[] }> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-4.1-mini', kind: 'chat', source: 'official', contextWindow: 1_047_576 },
      { id: 'gpt-4o-mini', kind: 'chat', source: 'official', contextWindow: 128_000 },
      { id: 'text-embedding-3-small', kind: 'embedding', source: 'official', dimensions: 1536 },
      { id: 'text-embedding-3-large', kind: 'embedding', source: 'official', dimensions: 3072 },
    ],
  },
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      { id: 'qwen-plus', kind: 'chat', source: 'official' },
      { id: 'qwen3.8-max', kind: 'chat', source: 'official' },
      { id: 'qwen3.7-text-embedding', kind: 'embedding', source: 'official', dimensions: 1024 },
      { id: 'qwen3.7-text-embedding-flash', kind: 'embedding', source: 'official', dimensions: 1024 },
      { id: 'text-embedding-v4', kind: 'embedding', source: 'official', dimensions: 1024 },
    ],
  },
  zhipu: {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [
      { id: 'glm-5.3', kind: 'chat', source: 'official' },
      { id: 'glm-5.3-flash', kind: 'chat', source: 'official' },
      { id: 'glm-5.3-flashx', kind: 'chat', source: 'official' },
      { id: 'glm-5.3-flashx-legal', kind: 'chat', source: 'official' },
      { id: 'glm-5.2', kind: 'chat', source: 'official' },
      { id: 'glm-5.1', kind: 'chat', source: 'official' },
      { id: 'glm-5', kind: 'chat', source: 'official' },
      { id: 'glm-5-turbo', kind: 'chat', source: 'official' },
      { id: 'glm-4.7', kind: 'chat', source: 'official' },
      { id: 'glm-4.7-flash', kind: 'chat', source: 'official' },
      { id: 'glm-4.7-flashx', kind: 'chat', source: 'official' },
      { id: 'glm-4.6', kind: 'chat', source: 'official' },
      { id: 'glm-4.5', kind: 'chat', source: 'official' },
      { id: 'glm-4.5-air', kind: 'chat', source: 'official' },
      { id: 'glm-4.5-airx', kind: 'chat', source: 'official' },
      { id: 'glm-4.5-flash', kind: 'chat', source: 'official' },
      { id: 'glm-4-long', kind: 'chat', source: 'official' },
      { id: 'glm-4-flash-250414', kind: 'chat', source: 'official' },
      { id: 'glm-4-flashx-250414', kind: 'chat', source: 'official' },
      { id: 'glm-5v-turbo', kind: 'chat', source: 'official' },
      { id: 'glm-4.6v', kind: 'chat', source: 'official' },
      { id: 'glm-4.6v-flash', kind: 'chat', source: 'official' },
      { id: 'glm-4.1v-thinking-flash', kind: 'chat', source: 'official' },
      { id: 'glm-4.1v-thinking-flashx', kind: 'chat', source: 'official' },
      { id: 'glm-4v-flash', kind: 'chat', source: 'official' },
      { id: 'embedding-3', kind: 'embedding', source: 'official', dimensions: 2048 },
      { id: 'embedding-2', kind: 'embedding', source: 'official', dimensions: 1024 },
    ],
  },
  ollama: {
    baseUrl: 'http://localhost:11434',
    // Installed tags + /api/show capabilities are authoritative, not popular examples.
    models: [],
  },
};

export function providerDefaults(kind: ProviderKind, baseUrl?: string): { baseUrl: string; models: ModelEntry[] } {
  if (!Object.hasOwn(defaults, kind)) throw invalidConfiguration();
  const result = structuredClone(defaults[kind]);
  // An arbitrary compatible gateway does not necessarily serve OpenAI's models.
  if (kind === 'openai' && baseUrl && new URL(baseUrl).hostname !== 'api.openai.com') result.models = [];
  return result;
}

function invalidConfiguration(): ProviderError {
  return new ProviderError('PROVIDER_CONFIGURATION_INVALID', '模型服务配置无效，请检查地址、模型及参数。', 400);
}
function invalidResponse(): ProviderError {
  return new ProviderError('PROVIDER_RESPONSE_INVALID', '模型服务返回的数据格式无效。');
}
function blockedTarget(): ProviderError {
  return new ProviderError('PROVIDER_NETWORK_BLOCKED', '该模型服务地址被网络访问策略禁止。', 400);
}
function configurationURL(provider: Provider): URL {
  let url: URL;
  try { url = new URL(provider.baseUrl); } catch { throw invalidConfiguration(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      provider.baseUrl.includes('?') || provider.baseUrl.includes('#') || !url.hostname || url.pathname.includes('%')) {
    throw invalidConfiguration();
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}
function endpoint(provider: Provider, path: string): URL {
  const url = configurationURL(provider);
  url.pathname = `${url.pathname}/${path}`.replace(/\/{2,}/g, '/');
  return url;
}
function bareHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}
function validateAddress(address: string, demoOrigin: boolean): void {
  let parsed: ReturnType<typeof ipaddr.process>;
  try { parsed = ipaddr.process(address); } catch { throw blockedTarget(); }
  const normalized = parsed.toString();
  // Cloud metadata remains forbidden even for explicitly permitted private deployments.
  if (['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254'].includes(normalized)) throw blockedTarget();
  const range = parsed.range();
  if (range === 'unicast') return;
  if ((process.env.LOREFERRY_ALLOW_PRIVATE_PROVIDERS === 'true' || demoOrigin) &&
      ['loopback', 'private', 'uniqueLocal', 'carrierGradeNat'].includes(range)) return;
  throw blockedTarget();
}
async function validateTarget(url: URL, signal: AbortSignal): Promise<string> {
  const hostname = bareHostname(url.hostname);
  if (['metadata', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal'].includes(hostname)) throw blockedTarget();
  signal.throwIfAborted();
  const demoOrigin = process.env.LOREFERRY_DEMO_PROVIDER === 'true' && url.origin === 'http://models.example.test:8080';
  if (isIP(hostname)) { validateAddress(hostname, demoOrigin); return hostname; }
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    lookup(hostname, { all: true, verbatim: true }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
  if (!addresses.length) throw new ProviderError('PROVIDER_DNS_FAILED', '无法解析模型服务地址。');
  addresses.forEach(({ address }) => validateAddress(address, demoOrigin));
  return (addresses.find(({ family }) => family === 4) ?? addresses[0]).address;
}

function environment(name: string): string {
  return process.env[name.toLowerCase()] || process.env[name.toUpperCase()] || '';
}
function proxyFor(url: URL): string {
  const hostname = bareHostname(url.hostname);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  for (const entry of environment('NO_PROXY').split(/[\s,]+/)) {
    if (!entry) continue;
    if (entry === '*') return '';
    if (entry.includes('/')) {
      try {
        if (isIP(hostname)) {
          const address = ipaddr.process(hostname);
          const cidr = ipaddr.parseCIDR(entry);
          if (address.kind() === cidr[0].kind()) {
            const bytes = address.toByteArray();
            const network = cidr[0].toByteArray();
            if (bytes.every((byte, index) => {
              const bits = Math.min(8, Math.max(0, cidr[1] - index * 8));
              return !bits || (byte >> (8 - bits)) === (network[index] >> (8 - bits));
            })) return '';
          }
        }
      } catch { /* Ignore malformed trusted environment entries. */ }
      continue;
    }
    const match = entry.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
    if (!match || (match[2] && match[2] !== port)) continue;
    const target = bareHostname(match[1]).replace(/^\*?\./, '');
    if (hostname === target || hostname.endsWith(`.${target}`)) return '';
  }
  return environment(url.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY') ||
    (url.protocol === 'https:' ? environment('HTTP_PROXY') : '') || environment('ALL_PROXY');
}
function createDispatcher(proxy: string, hostname: string): Dispatcher {
  const servername = isIP(hostname) ? undefined : hostname;
  if (!proxy) return new Agent({ connect: { servername, timeout: 10_000 }, connections: 1 });
  let url: URL;
  try { url = new URL(proxy.includes('://') ? proxy : `http://${proxy}`); } catch {
    throw new ProviderError('PROVIDER_PROXY_INVALID', '当前环境代理配置无效。', 500);
  }
  // socks5h differs only in resolver choice; destination DNS is validated and pinned before dispatch.
  if (url.protocol === 'socks5h:') url.protocol = 'socks5:';
  if (['socks:', 'socks5:'].includes(url.protocol)) {
    return new ProxyAgent({ uri: url.toString(), requestTls: { servername }, connections: 1 });
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ProviderError('PROVIDER_PROXY_INVALID', '当前环境代理协议不受支持。', 500);
  }
  return new ProxyAgent({ uri: url.toString(), requestTls: { servername }, connections: 1 });
}

function operationSignal(timeout: number, signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
}
function safeError(error: unknown, signal: AbortSignal): ProviderError {
  if (error instanceof ProviderError) return error;
  if (signal.aborted) {
    const timedOut = signal.reason?.name === 'TimeoutError';
    return new ProviderError(timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_ABORTED',
      timedOut ? '模型服务请求超时，请稍后重试。' : '模型服务请求已取消。', timedOut ? 504 : 499);
  }
  return new ProviderError('PROVIDER_UNAVAILABLE', '模型服务暂时无法连接，请检查网络和服务地址。');
}
function responseError(status: number, payload?: unknown): ProviderError {
  const root = record(payload);
  const code = String(record(root.error).code ?? root.code ?? '');
  // Only known public error codes influence these fixed messages. Never reflect
  // an upstream message/body (which can contain credentials or private inputs).
  if (['1113', 'insufficient_quota', 'quota_exceeded', 'Arrearage'].includes(code) || status === 402) return new ProviderError('PROVIDER_QUOTA_EXHAUSTED', '服务商账户余额不足或额度已用尽，请在服务商控制台检查余额和配额。', 400);
  if (['1311', '1315', '1314', '1309'].includes(code)) return new ProviderError('PROVIDER_AUTH_FAILED', '当前 Key 或套餐没有所选模型的调用权限，请检查模型标准 API Key、套餐类型和模型授权。', 400);
  if (['1211', 'model_not_found'].includes(code)) return new ProviderError('PROVIDER_MODEL_UNAVAILABLE', '模型不存在或当前账户无权调用，请核对模型 ID 和模型授权。', 400);
  if (code === '1212') return new ProviderError('PROVIDER_CAPABILITY_UNSUPPORTED', '所选模型不支持此调用接口，请检查聊天／向量模型类型。', 400);
  if (['1261', 'context_length_exceeded'].includes(code)) return new ProviderError('PROVIDER_CONTEXT_EXCEEDED', '输入超过所选模型的上下文限制，请缩短文本。', 400);
  if (status === 401 || status === 403) return new ProviderError('PROVIDER_AUTH_FAILED', '模型服务拒绝访问，请检查密钥类型和模型授权。', 400);
  if (status === 429) return new ProviderError('PROVIDER_RATE_LIMITED', '模型服务触发调用频率或额度限制，请稍后重试。', 429);
  if (status === 404) return new ProviderError('PROVIDER_MODEL_UNAVAILABLE', '模型或调用接口不可用，请检查模型名称和服务地址。', 400);
  if (status === 421) return new ProviderError('PROVIDER_HOST_REJECTED', '模型服务拒绝了目标域名路由，请检查服务地址和网络代理。', 502);
  if (status >= 300 && status < 400) return new ProviderError('PROVIDER_REDIRECT_BLOCKED', '模型服务返回重定向，请配置最终服务地址。', 400);
  if (status === 400 || status === 422) return invalidConfiguration();
  return new ProviderError('PROVIDER_UNAVAILABLE', '模型服务暂时不可用，请稍后重试。');
}
function retryDelay(value: string | null, attempt: number): number | null {
  const seconds = value == null ? NaN : Number(value);
  const parsed = Number.isFinite(seconds) ? seconds * 1000 : (value ? Date.parse(value) - Date.now() : NaN);
  // Do not ignore a long Retry-After by retrying earlier. Surface it to the caller instead.
  if (Number.isFinite(parsed) && parsed > 10_000) return null;
  return Math.max(0, Number.isFinite(parsed) ? parsed : 250 * 2 ** attempt);
}

async function request<T>(url: URL, apiKey: string, signal: AbortSignal,
  consume: (response: Response) => Promise<T>, body?: unknown): Promise<T> {
  if (apiKey.includes('\r') || apiKey.includes('\n')) throw invalidConfiguration();
  try {
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const address = await validateTarget(url, signal);
      const hostname = bareHostname(url.hostname);
      const dispatcher = createDispatcher(proxyFor(url), hostname);
      // Pin the validated address for direct connections AND proxy CONNECT/SOCKS targets.
      // Keep the configured HTTP Host and TLS server name for virtual hosting/certificate checks.
      const pinned = new URL(url);
      pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
      let response: Response | undefined;
      let wait: number | null = null;
      try {
        // fetch() rewrites Host to the pinned IP even when a Host header is supplied.
        // The lower-level request API preserves the virtual host while keeping DNS
        // pinning, TLS SNI/certificate verification and proxy routing intact.
        const upstream = await httpRequest(pinned, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { host: url.host, accept: 'application/json, text/event-stream', 'accept-encoding': 'identity',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal, dispatcher,
        });
        const headers = new Headers();
        for (const [name, values] of Object.entries(upstream.headers)) {
          if (values !== undefined) for (const value of Array.isArray(values) ? values : [values]) headers.append(name, value);
        }
        const noBody = [204, 205, 304].includes(upstream.statusCode);
        if (noBody) await upstream.body.dump();
        response = new Response(noBody ? null : upstream.body, { status: upstream.statusCode, headers });
        if (!response.ok) {
          const failure = responseError(response.status, await readJSON(response, 8192).catch(() => undefined));
          if (response.status !== 429 || failure.code !== 'PROVIDER_RATE_LIMITED' || attempt >= RETRIES) throw failure;
          wait = retryDelay(response.headers.get('retry-after'), attempt);
          if (wait === null) throw failure;
        } else {
          return await consume(response);
        }
      } finally {
        if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
        await dispatcher.destroy().catch(() => {});
      }
      if (wait !== null) await delay(wait, undefined, { signal });
    }
    throw responseError(429);
  } catch (error) { throw safeError(error, signal); }
}
async function readJSON(response: Response, maximum = MAX_JSON_BYTES): Promise<unknown> {
  if (Number(response.headers.get('content-length')) > maximum) {
    throw new ProviderError('PROVIDER_RESPONSE_TOO_LARGE', '模型服务响应超过大小限制。');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) throw invalidResponse();
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maximum) throw new ProviderError('PROVIDER_RESPONSE_TOO_LARGE', '模型服务响应超过大小限制。');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw invalidResponse(); }
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function modelId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && value.length <= 255 && !/[\r\n\0]/.test(value) ? value.trim() : null;
}
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function mergeModels(...groups: ModelEntry[][]): ModelEntry[] {
  const result = new Map<string, ModelEntry>();
  for (const group of groups) for (const model of group) result.set(`${model.id}\0${model.kind}`, { ...model });
  return [...result.values()];
}
function knownModel(id: string): ModelEntry | undefined {
  const canonical = id.endsWith(':latest') ? id.slice(0, -7) : id;
  return Object.values(defaults).flatMap(({ models }) => models).find(model => model.id === canonical || model.id === id);
}
function declaredKinds(row: Record<string, unknown>): ModelKind[] {
  const kinds = new Set<ModelKind>();
  const raw = [row.type, row.task, row.task_type, row.model_type, row.object];
  if (Array.isArray(row.supported_endpoint_types)) raw.push(...row.supported_endpoint_types);
  if (Array.isArray(row.capabilities)) raw.push(...row.capabilities);
  const capabilities = record(row.capabilities);
  for (const [name, value] of Object.entries(capabilities)) {
    if (value === true || record(value).supported === true) raw.push(name);
  }
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.toLowerCase();
    if (['embedding', 'embeddings', 'embed', 'text-embedding', 'text_embedding', 'tr', '/v1/embeddings'].includes(value)) kinds.add('embedding');
    if (['chat', 'completion', 'chat_completion', 'chat-completion', 'chat.completions', 'chat/completions', '/v1/chat/completions', 'text-generation', 'text_generation', 'tg'].includes(value)) kinds.add('chat');
  }
  return [...kinds];
}
function parsedEntry(row: Record<string, unknown>, id: string, kind: ModelKind): ModelEntry {
  const info = record(row.model_info);
  const known = knownModel(id);
  const contextWindow = positiveInteger(row.context_window ?? row.context_length ?? info.context_window);
  const dimensions = positiveInteger(row.dimensions ?? row.embedding_dimensions);
  return { ...(known?.kind === kind ? known : {}), id, kind, source: 'provider',
    ...(contextWindow ? { contextWindow } : {}), ...(dimensions ? { dimensions } : {}) };
}

/** Many /models responses contain only IDs. Recognize established families,
 * never interpret every untyped model (images, audio, rerank, etc.) as chat. */
function unsupportedTextTask(id: string): boolean {
  return /rerank|re-rank|async|tts|asr|whisper|transcrib|moderation|realtime|sora|image|cogview|cogvideo|(?:^|[-_])ocr(?:$|[-_])/.test(id.toLowerCase().split('/').at(-1)!);
}
function familyKind(id: string): ModelKind | undefined {
  const name = id.toLowerCase().split('/').at(-1)!;
  if (unsupportedTextTask(id)) return;
  const known = knownModel(id) ?? knownModel(name);
  if (known) return known.kind;
  if (/^(?:text-embedding-|embedding-\d|bge[-_:]|bce-embedding|nomic-embed|mxbai-embed|jina-embeddings-|gte[-_:]|all-minilm|snowflake-arctic-embed|qwen[\d.]*-(?:text-)?embedding)/.test(name)) return 'embedding';
  // An unrecognized embedding name must not fall through into a chat family.
  if (/embed|vector|audio|speech/.test(name)) return;
  if (/^(?:gpt-(?:\d|oss)|chatgpt-|o[134](?:$|[-.:])|glm-\d|qwen(?:\d|[-_:])|deepseek[-_:]|kimi[-_:]|claude[-_:]|gemini[-_:]|llama(?:\d|[-_:])|mistral[-_:]|mixtral[-_:]|gemma(?:\d|[-_:])|minimax[-_:]|yi[-_:]|command[-_:])/.test(name)) return 'chat';
}

function fatalDiscoveryError(error: unknown): boolean {
  return error instanceof ProviderError && ['PROVIDER_NETWORK_BLOCKED', 'PROVIDER_CONFIGURATION_INVALID', 'PROVIDER_PROXY_INVALID', 'PROVIDER_AUTH_FAILED'].includes(error.code);
}

export async function discoverModels(provider: Provider, apiKey: string): Promise<{ models: ModelEntry[]; warning?: string; notice?: string }> {
  configurationURL(provider);
  const manual = provider.models.filter(model => model.source === 'manual');
  const official = providerDefaults(provider.kind, provider.baseUrl).models;
  const signal = operationSignal(30_000);
  const models: ModelEntry[] = [];
  const unclassified: string[] = [];
  const warnings: string[] = [];
  const classify = (row: Record<string, unknown>, id: string) => {
    const kinds = declaredKinds(row);
    if (!kinds.length && unsupportedTextTask(id)) return;
    if (!kinds.length) { const inferred = familyKind(id); if (inferred) kinds.push(inferred); }
    if (!kinds.length) { unclassified.push(id); return; }
    for (const kind of kinds) models.push(parsedEntry(row, id, kind));
  };
  async function compatibleCatalog() {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let count = 0;
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const url = endpoint(provider, 'models');
      if (cursor) url.searchParams.set('after', cursor);
      const payload = record(await request(url, apiKey, signal, readJSON));
      if (!Array.isArray(payload.data)) throw invalidResponse();
      count += payload.data.length;
      if (count > MAX_MODELS) throw new ProviderError('PROVIDER_CATALOG_TOO_LARGE', '模型目录过大，请使用手动模型配置。', 400);
      for (const value of payload.data) {
        const row = record(value);
        const id = modelId(row.id ?? row.model ?? row.name);
        if (id) classify(row, id);
      }
      const next = modelId(payload.next_cursor) ?? (payload.has_more === true ? modelId(payload.last_id) ?? modelId(record(payload.data.at(-1)).id) : null);
      if (payload.has_more !== true && !next) return;
      if (!next || cursors.has(next)) throw invalidResponse();
      cursors.add(next); cursor = next;
    }
    throw new ProviderError('PROVIDER_CATALOG_TOO_LARGE', '模型目录分页超过限制，请使用手动模型配置。', 400);
  }
  try {
    if (provider.kind === 'qwen') {
      for (const capability of ['TG', 'TR']) {
        try {
          let completed = false;
          for (let page = 1; page <= MAX_MODEL_PAGES; page++) {
            const url = configurationURL(provider);
            url.pathname = url.pathname.replace(/\/compatible-mode\/v1$/, '') + '/api/v1/models';
            url.search = new URLSearchParams({ capabilities: capability, page_no: String(page), page_size: '200', language: 'zh-CN' }).toString();
            const payload = record(await request(url, apiKey, signal, readJSON));
            if (payload.success === false) throw invalidResponse();
            const output = record(payload.output);
            const rows = output.models;
            if (!Array.isArray(rows)) throw invalidResponse();
            for (const value of rows) {
              const row = record(value);
              const id = modelId(row.model ?? row.id);
              if (!id) continue;
              // TR is a shared category; rerank/async/multimodal models do not implement synchronous text embeddings.
              if (capability === 'TR' && (/rerank|re-rank|async|multimodal|multi-modal|vl-embedding/.test(id.toLowerCase()) || row.type === 'reranker')) continue;
              const explicit = declaredKinds(row);
              const kind: ModelKind = capability === 'TG' ? 'chat' : 'embedding';
              if (explicit.length && !explicit.includes(kind)) continue;
              models.push(parsedEntry(row, id, kind));
            }
            const total = positiveInteger(output.total);
            if (rows.length === 0 || (total ? page * 200 >= total : rows.length < 200)) { completed = true; break; }
          }
          if (!completed) throw new ProviderError('PROVIDER_CATALOG_TOO_LARGE', '供应商模型列表过大，请使用手动模型配置。', 400);
        } catch (error) {
          if (fatalDiscoveryError(error)) throw error;
          warnings.push(`${capability === 'TG' ? '聊天' : '向量'}模型目录暂未完整取得，保留已有候选。`);
        }
      }
      // Compatible gateways may expose /models without DashScope's native TG/TR API.
      if (!models.length) await compatibleCatalog();
    } else if (provider.kind === 'ollama') {
      const url = endpoint(provider, 'api/tags');
      const payload = record(await request(url, apiKey, signal, readJSON));
      const rows = payload.models;
      if (!Array.isArray(rows) || rows.length > MAX_MODELS) throw invalidResponse();
      const details: Array<{ row: Record<string, unknown>; id: string } | undefined> = new Array(rows.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
        while (next < rows.length) {
          const index = next++;
          const row = record(rows[index]);
          const id = modelId(row.model ?? row.name ?? row.id);
          if (!id) continue;
          try {
            // /tags does not describe tasks. /show reports installed model capabilities,
            // including arbitrary local names; it does not run or download a model.
            const detail = record(await request(endpoint(provider, 'api/show'), apiKey, signal, readJSON, { model: id, verbose: false }));
            const kinds = declaredKinds(detail);
            const info = record(detail.model_info);
            const dimension = kinds.includes('embedding') ? Object.entries(info).find(([name]) => name.endsWith('.embedding_length'))?.[1] : undefined;
            details[index] = { id, row: { ...row, ...detail, ...(positiveInteger(dimension) ? { dimensions: dimension } : {}) } };
          } catch (error) {
            if (fatalDiscoveryError(error)) throw error;
            warnings.push(`部分 Ollama 模型无法读取能力，已按可用目录信息识别。`);
            details[index] = { id, row };
          }
        }
      }));
      for (const detail of details) if (detail) classify(detail.row, detail.id);
    } else {
      // Zhipu currently serves a text catalog here too. Its embedding endpoints
      // need not appear in that catalog, so documented embedding candidates remain.
      await compatibleCatalog();
    }
    if (unclassified.length) warnings.push(`${unclassified.length} 个模型无法确定聊天／向量类型，未自动分类；可手动添加并指定类型（${unclassified.slice(0, 5).join('、')}）。`);
    const info = provider.kind === 'zhipu' ? '已读取智谱模型接口，并补充官方候选；接口未必列出向量及旧款模型。' : '已读取服务商模型目录，按能力元数据或已知模型命名识别类型。';
    const discovered = mergeModels(models);
    return { models: mergeModels(official, discovered, manual),
      notice: `${info} 本次发现 ${discovered.filter(model => model.kind === 'chat').length} 个聊天模型、${discovered.filter(model => model.kind === 'embedding').length} 个向量模型；其余标为官方候选或手动配置，请分别测试调用权限。`,
      ...(warnings.length ? { warning: [...new Set(warnings)].join(' ') } : {}) };
  } catch (error) {
    const mapped = safeError(error, signal);
    // Discovery failure must not discard configured/manual models or imply a failed key test.
    if (['PROVIDER_NETWORK_BLOCKED', 'PROVIDER_CONFIGURATION_INVALID', 'PROVIDER_PROXY_INVALID'].includes(mapped.code)) throw mapped;
    return { models: mergeModels(official, provider.models, models, manual), warning: `${mapped.message} 已保留已发现、官方候选和手动模型，可稍后刷新；目录未完成推理验证。` };
  }
}

function verifyIdentity(actual: unknown, requested: string, kind: ProviderKind): void {
  if (typeof actual !== 'string') throw invalidResponse();
  if (actual === requested || (kind === 'ollama' && !requested.includes(':') && actual === `${requested}:latest`)) return;
  // Official OpenAI chat aliases can legitimately return a dated snapshot ID.
  if (kind === 'openai' && /^(?:gpt-\d|o[134](?:$|[-.]))/.test(requested) && !/-\d{4}-\d{2}-\d{2}$/.test(requested) &&
      new RegExp(`^${requested.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{4}-\\d{2}-\\d{2}$`).test(actual)) return;
  throw new ProviderError('PROVIDER_MODEL_MISMATCH', '模型服务返回了不同模型，已停止处理。');
}
function validateVectors(vectors: unknown[], count: number, dimensions?: number): { vectors: number[][]; dimensions: number } {
  if (vectors.length !== count) throw invalidResponse();
  const dimension = Array.isArray(vectors[0]) ? vectors[0].length : 0;
  if (!dimension || dimension > MAX_DIMENSIONS || (dimensions != null && dimension !== dimensions)) {
    throw new ProviderError('EMBEDDING_DIMENSION_MISMATCH', '返回的向量维度与配置不一致。', 400);
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== dimension || !vector.every(value => typeof value === 'number' && Number.isFinite(value)) ||
        !vector.some(value => value !== 0)) throw invalidResponse();
  }
  return { vectors: vectors as number[][], dimensions: dimension };
}

export async function embed(provider: Provider, apiKey: string, selectedModel: string, inputs: string[],
  dimensions?: number, signal?: AbortSignal): Promise<{ vectors: number[][]; dimensions: number }> {
  if (!modelId(selectedModel) || !Array.isArray(inputs) || !inputs.length || inputs.length > 10_000 ||
      inputs.some(input => typeof input !== 'string' || !input.trim()) ||
      Buffer.byteLength(inputs.join('')) > MAX_JSON_BYTES ||
      (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS))) throw invalidConfiguration();
  if (provider.kind === 'zhipu' && selectedModel === 'embedding-3' && dimensions !== undefined && ![256, 512, 1024, 2048].includes(dimensions)) throw invalidConfiguration();
  const operation = operationSignal(120_000, signal);
  const batchSize = provider.kind === 'qwen' ? (['qwen3.7-text-embedding', 'qwen3.7-text-embedding-flash'].includes(selectedModel) ? 20 : 10) : 64;
  const vectors: number[][] = [];
  let dimension = dimensions;
  for (let offset = 0; offset < inputs.length; offset += batchSize) {
    const batch = inputs.slice(offset, offset + batchSize);
    const payload = record(await request(endpoint(provider, provider.kind === 'ollama' ? 'api/embed' : 'embeddings'), apiKey, operation, readJSON,
      { model: selectedModel, input: batch, ...(dimensions === undefined ? {} : { dimensions }), ...(provider.kind === 'ollama' ? { truncate: false } : {}) }));
    verifyIdentity(payload.model, selectedModel, provider.kind);
    let batchVectors: unknown[];
    if (provider.kind === 'ollama') {
      if (!Array.isArray(payload.embeddings)) throw invalidResponse();
      batchVectors = payload.embeddings;
    } else {
      if (!Array.isArray(payload.data) || payload.data.length !== batch.length) throw invalidResponse();
      batchVectors = Array.from({ length: batch.length });
      const seen = new Set<number>();
      // Upstream output order need not match input order. The explicit index is authoritative.
      for (const value of payload.data) {
        const row = record(value);
        const index = row.index;
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= batch.length || seen.has(index)) throw invalidResponse();
        seen.add(index);
        batchVectors[index] = row.embedding;
      }
    }
    const result = validateVectors(batchVectors, batch.length, dimension);
    dimension = result.dimensions;
    vectors.push(...result.vectors);
  }
  return { vectors, dimensions: dimension! };
}

type ChatInput = Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
export type ChatRequestOptions = { purpose?: 'category-routing' | 'knowledge-answer' | 'evidence-selection' };

/** Only opt documented official models into task-specific parameters; compatible gateways can differ. */
export function chatGenerationParameters(provider: Provider, selectedModel: string, options: ChatRequestOptions = {}): { reasoning_effort?: 'low' } {
  if (!['category-routing', 'knowledge-answer', 'evidence-selection'].includes(options.purpose ?? '') || provider.kind !== 'zhipu' ||
      !['glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal'].includes(selectedModel)) return {};
  const url = configurationURL(provider);
  if (url.protocol !== 'https:' || url.hostname !== 'open.bigmodel.cn' || url.port || url.pathname !== '/api/paas/v4') return {};
  // GLM-5.3 defaults to max and cannot disable thinking. Low keeps reasoning enabled
  // for bounded routing and evidence-based Q&A without a second deep-reasoning pass.
  // https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3
  // https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash
  return { reasoning_effort: 'low' };
}

export async function streamChat(provider: Provider, apiKey: string, selectedModel: string, messages: ChatInput,
  onDelta: (text: string) => void, signal?: AbortSignal, options: ChatRequestOptions = {}): Promise<void> {
  if (!modelId(selectedModel) || !Array.isArray(messages) || !messages.length || messages.length > 1000 ||
      messages.some(message => !['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string') ||
      Buffer.byteLength(JSON.stringify(messages)) > MAX_JSON_BYTES) throw invalidConfiguration();
  const operation = operationSignal(180_000, signal);
  const ollama = provider.kind === 'ollama';
  await request(endpoint(provider, ollama ? 'api/chat' : 'chat/completions'), apiKey, operation, async response => {
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.body || (!ollama && !contentType.includes('text/event-stream')) ||
        (ollama && !/ndjson|json/.test(contentType))) throw invalidResponse();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffered = '';
    let eventData: string[] = [];
    let bytes = 0;
    let finished = false;
    let sawIdentity = false;
    const parsePayload = (data: string) => {
      if (data.trim() === '[DONE]' && !ollama) { finished = true; return; }
      let payload: Record<string, unknown>;
      try { payload = record(JSON.parse(data)); } catch { throw invalidResponse(); }
      if (payload.error) throw new ProviderError('PROVIDER_STREAM_FAILED', '模型服务在生成过程中返回错误。');
      verifyIdentity(payload.model, selectedModel, provider.kind);
      sawIdentity = true;
      if (ollama) {
        const message = record(payload.message);
        if (typeof message.content === 'string' && message.content) onDelta(message.content);
        if (payload.done === true) finished = true;
      } else {
        if (!Array.isArray(payload.choices)) throw invalidResponse();
        // Usage-only events can have an empty choices array. Never mix multiple generated alternatives.
        for (const value of payload.choices) {
          const choice = record(value);
          if (choice.index !== undefined && choice.index !== 0) continue;
          const content = record(choice.delta).content;
          if (typeof content === 'string' && content) onDelta(content);
          else if (content !== undefined && content !== null && typeof content !== 'string') throw invalidResponse();
        }
      }
    };
    const parseLine = (line: string) => {
      if (finished) return;
      if (ollama) { if (line.trim()) parsePayload(line); return; }
      if (line === '') {
        if (eventData.length) parsePayload(eventData.join('\n'));
        eventData = [];
      } else if (line.startsWith('data:')) {
        eventData.push(line.slice(5).replace(/^ /, ''));
        if (eventData.reduce((size, item) => size + item.length, 0) > MAX_EVENT_BYTES) throw invalidResponse();
      }
    };
    try {
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > MAX_STREAM_BYTES) throw new ProviderError('PROVIDER_RESPONSE_TOO_LARGE', '模型生成内容超过大小限制。');
        buffered += decoder.decode(chunk, { stream: true });
        if (buffered.length > MAX_EVENT_BYTES && !buffered.includes('\n')) throw invalidResponse();
        let newline: number;
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline).replace(/\r$/, '');
          buffered = buffered.slice(newline + 1);
          parseLine(line);
        }
        if (finished) break;
      }
      buffered += decoder.decode();
      if (!finished && buffered) parseLine(buffered.replace(/\r$/, ''));
      if (!finished && !ollama && eventData.length) parsePayload(eventData.join('\n'));
      if (!finished || !sawIdentity) throw new ProviderError('PROVIDER_STREAM_INCOMPLETE', '模型响应提前结束，请重试。');
    } catch (error) {
      if (error instanceof TypeError && !operation.aborted) throw invalidResponse();
      throw error;
    }
  }, { model: selectedModel, messages, stream: true, ...chatGenerationParameters(provider, selectedModel, options) });
}
