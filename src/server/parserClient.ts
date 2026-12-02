import { Agent } from 'undici';
import type { Dispatcher } from 'undici';
import { AppError } from './security.ts';

export const PDF_REQUEST_TIMEOUT_MS = 1_250_000;

export async function limitedJSON<T>(response: Response, maximum = 48 * 1024 * 1024): Promise<T> {
  if (Number(response.headers.get('content-length')) > maximum) {
    await response.body?.cancel().catch(() => {});
    throw new AppError('INTERNAL_RESPONSE_TOO_LARGE', '内部服务响应过大。', 502);
  }
  let size = 0;
  const parts: Uint8Array[] = [];
  if (!response.body) throw new AppError('INTERNAL_RESPONSE_INVALID', '内部服务响应无效。', 502);
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) { await reader.cancel().catch(() => {}); throw new AppError('INTERNAL_RESPONSE_TOO_LARGE', '内部服务响应过大。', 502); }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')) as T; }
  catch { throw new AppError('INTERNAL_RESPONSE_INVALID', '内部服务响应无效。', 502); }
}

/** Private service only: do not change the provider/proxy or global dispatcher. */
export function createParserClient(url: string, token: string, transportTimeoutMs = PDF_REQUEST_TIMEOUT_MS + 1000) {
  const dispatcher = new Agent({ headersTimeout: transportTimeoutMs, bodyTimeout: transportTimeoutMs, connections: 8 });
  async function request<T>(route: string, body: object | FormData, signal?: AbortSignal, timeout = 120000, maximum = 48 * 1024 * 1024): Promise<T> {
    const deadline = AbortSignal.timeout(timeout);
    const operation = AbortSignal.any([deadline, ...(signal ? [signal] : [])]);
    const parsing = route === '/parse/pdf' || route === '/preview/pdf';
    try {
      const init: RequestInit & { dispatcher: Dispatcher } = {
        method: 'POST', dispatcher, redirect: 'error', signal: operation,
        headers: { authorization: `Bearer ${token}`, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) },
        body: body instanceof FormData ? body : JSON.stringify(body),
      };
      const response = await fetch(`${url}${route}`, init);
      if (!response.ok) {
        const error = await limitedJSON<{ detail?: string }>(response, 4096).catch(() => ({} as { detail?: string }));
        if (response.status === 401 || response.status === 403) throw new AppError('INTERNAL_SERVICE_AUTH', '内部服务鉴权失败，请检查服务配置。', 503);
        const code = typeof error.detail === 'string' && /^[A-Z0-9_]{1,100}$/.test(error.detail) ? error.detail : parsing ? 'STRUCTURED_PARSER_UNAVAILABLE' : 'VECTOR_STORE_UNAVAILABLE';
        const text = code === 'DOCLING_RESOURCE_PRESSURE' ? '解析服务资源不足，请稍后重试；如持续失败，请检查解析池资源预算。'
          : code === 'DOCLING_PARSE_QUEUE_FULL' ? '解析队列繁忙，请稍后重试。'
          : code === 'DOCLING_PARSE_TIMEOUT' ? 'PDF 解析超时，请稍后重试或拆分文件。'
          : code.includes('DIMENSION') ? '向量维度已变化，请重新配置并重建知识库。'
          : parsing ? '文档解析服务未能完成处理。' : '向量服务未能完成处理。';
        throw new AppError(code, text, response.status);
      }
      return await limitedJSON<T>(response, maximum);
    } catch (error) {
      if (signal?.aborted) throw new AppError('OPERATION_CANCELLED', '操作已取消。', 499);
      if (error instanceof AppError) throw error;
      const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : undefined;
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
      if (deadline.aborted || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
        throw new AppError(parsing ? 'DOCLING_PARSE_TIMEOUT' : 'VECTOR_STORE_TIMEOUT', parsing ? 'PDF 解析请求超时，请稍后重试。' : '向量服务请求超时，请稍后重试。', 504);
      }
      throw new AppError(parsing ? 'STRUCTURED_PARSER_UNAVAILABLE' : 'VECTOR_STORE_UNAVAILABLE', parsing ? '文档解析服务暂时不可用。' : '向量服务暂时不可用。', 503);
    }
  }
  return { request, close: () => dispatcher.close() };
}
