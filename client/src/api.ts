import { serviceMessage } from "./community/server-messages.ts";
import { uiCopy } from "./community/advanced-copy.ts";
import type { APIError } from "../../src/shared/types.ts";
import { authSignal, beginSessionRotation, getAuthEpoch, isAuthEpoch, renewAuthEpoch, resolveUnauthorized, staleAuthError } from "./session.ts";

export class RequestError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(serviceMessage(message, "Request failed (HTTP " + status + ").", code));
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const epoch = getAuthEpoch();
  const finishRotation = path === "/auth/password" && options.method === "POST" ? beginSessionRotation() : null;
  try {
  const headers = new Headers(options.headers);
  if (options.body && !(options.body instanceof FormData))
    headers.set("Content-Type", "application/json");
  const response = await fetch(`/api${path}`, {
    ...options,
    headers,
    credentials: "same-origin",
    signal: options.signal ? AbortSignal.any([options.signal, authSignal()]) : authSignal(),
  });
  if (!isAuthEpoch(epoch)) throw staleAuthError();
  if (!response.ok) {
    const data = (await response
      .json()
      .catch(() => ({ error: uiCopy("服务暂时不可用，请稍后重试。") }))) as APIError;
    if (!isAuthEpoch(epoch)) throw staleAuthError();
    if (response.status === 401 && path !== "/auth/login" && path !== "/auth/register") {
      await resolveUnauthorized(data.code, data.error, epoch, Boolean(finishRotation));
      if (!isAuthEpoch(epoch)) throw staleAuthError();
    }
    throw new RequestError(
      data.error || uiCopy("请求失败（{0}）", response.status),
      response.status,
      data.code,
    );
  }
  if (response.status === 204) {
    if (finishRotation) renewAuthEpoch();
    return undefined as T;
  }
  const result = await response.json();
  if (!isAuthEpoch(epoch)) throw staleAuthError();
  if (finishRotation) renewAuthEpoch();
  return result;
  } finally { finishRotation?.(); }
}

export const post = <T>(path: string, body?: unknown) =>
  api<T>(path, {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
export const put = <T>(path: string, body: unknown) =>
  api<T>(path, { method: "PUT", body: JSON.stringify(body) });
export const remove = (path: string) => api<void>(path, { method: "DELETE" });
export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : uiCopy("操作未完成，请稍后重试。");

export async function streamChat(
  body: unknown,
  signal: AbortSignal,
  onEvent: (type: string, data: any) => void,
) {
  const epoch = getAuthEpoch();
  const combinedSignal = AbortSignal.any([signal, authSignal()]);
  const response = await fetch("/api/chat", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: combinedSignal,
  });
  if (!isAuthEpoch(epoch)) throw staleAuthError();
  if (!response.ok) {
    const data = await response
      .json()
      .catch(() => ({ error: uiCopy("聊天服务暂时不可用。") }));
    if (!isAuthEpoch(epoch)) throw staleAuthError();
    if (response.status === 401) {
      await resolveUnauthorized(data.code, data.error, epoch);
      if (!isAuthEpoch(epoch)) throw staleAuthError();
    }
    throw new RequestError(
      data.error || uiCopy("无法开始回答。"),
      response.status,
      data.code,
    );
  }
  if (!response.body) throw new Error(uiCopy("浏览器未收到响应流。"));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const consume = (frame: string) => {
    if (!isAuthEpoch(epoch)) throw staleAuthError();
    let event = "message";
    const values: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) values.push(line.slice(5).trimStart());
    }
    if (!values.length) return;
    let data: unknown;
    try {
      data = JSON.parse(values.join("\n"));
    } catch {
      throw new Error(uiCopy("响应流格式异常，请重新发起对话。"));
    }
    if (event === "error" && data && typeof data === "object" && "code" in data &&
      (data.code === "SESSION_REPLACED" || data.code === "AUTH_REQUIRED")) {
      void resolveUnauthorized(data.code, "error" in data && typeof data.error === "string" ? data.error : undefined, epoch, true);
      return;
    }
    onEvent(event, data);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (!isAuthEpoch(epoch)) throw staleAuthError();
      buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        consume(frame);
      }
      if (done) {
        if (buffer.trim()) consume(buffer);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
