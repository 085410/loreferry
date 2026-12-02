import { serviceMessage } from "./community/server-messages.ts";
import { uiCopy } from "./community/advanced-copy.ts";
import type { Settings, User } from "../../src/shared/types.ts";

export type SessionEndCode = "SESSION_REPLACED" | "AUTH_REQUIRED";
export type SessionEndNotice = { code: SessionEndCode; message: string };
export type UnauthorizedDetail = SessionEndNotice & { epoch: number };
export type VerifiedSessionDetail = { epoch: number; user?: User; settings?: Settings };

const noticeKey = "loreferry:session-ended";
let epoch = 0;
let controller = new AbortController();
let rotation: Promise<void> | null = null;
type SessionVerification = {
  epoch: number; promise: Promise<void>; terminal?: SessionEndNotice;
  timeout?: ReturnType<typeof setTimeout>;
};
let verification: SessionVerification | null = null;

export const getAuthEpoch = () => epoch;
export const isAuthEpoch = (value: number) => value === epoch;
export const authSignal = () => controller.signal;
export const staleAuthError = () => new DOMException(uiCopy("登录状态已改变。"), "AbortError");

// A new identity or a terminated session invalidates every request from the old workspace.
export function advanceAuthEpoch() {
  const previous = controller;
  epoch += 1;
  controller = new AbortController();
  previous.abort(staleAuthError());
  return epoch;
}

export function renewAuthEpoch(session?: { user: User; settings: Settings }) {
  const nextEpoch = advanceAuthEpoch();
  window.dispatchEvent(new CustomEvent<VerifiedSessionDetail>("loreferry:session-verified", {
    detail: { epoch: nextEpoch, ...session },
  }));
  return nextEpoch;
}

// Requests sent with the previous opaque cookie may finish during a password change.
export function beginSessionRotation() {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  rotation = pending;
  return () => {
    if (rotation === pending) rotation = null;
    finish();
  };
}

export async function resolveUnauthorized(code?: string, message?: string, requestEpoch = getAuthEpoch(), skipRotationWait = false) {
  if (!skipRotationWait && rotation) await rotation;
  if (!isAuthEpoch(requestEpoch)) return;
  const trustedTerminal = code === "SESSION_REPLACED" || skipRotationWait;
  const promoteTerminal = (pending: SessionVerification) => {
    if (!trustedTerminal) return;
    if (!pending.terminal || code === "SESSION_REPLACED") pending.terminal = sessionEndNotice(code, message);
    window.dispatchEvent(new CustomEvent("loreferry:session-checking", { detail: { epoch: requestEpoch } }));
    pending.timeout ??= setTimeout(() => {
      reportUnauthorized(pending.terminal!.code, pending.terminal!.message, requestEpoch);
    }, 2000);
  };
  if (verification?.epoch === requestEpoch) {
    promoteTerminal(verification);
    return verification.promise;
  }
  const pending: SessionVerification = { epoch: requestEpoch, promise: Promise.resolve() };
  promoteTerminal(pending);
  const promise = (async () => {
    try {
      // A sibling tab may already have installed a newer cookie. Never sign it out
      // or clear that cookie in response to the older request/EventSource.
      const response = await fetch("/api/auth/me", {
        credentials: "same-origin", cache: "no-store",
        signal: AbortSignal.any([authSignal(), AbortSignal.timeout(10000)]),
      });
      if (!isAuthEpoch(requestEpoch)) return;
      const data = await response.json().catch(() => null);
      if (!isAuthEpoch(requestEpoch)) return;
      if (response.ok && data?.user?.id && data?.settings) {
        renewAuthEpoch(data);
      } else if (response.status === 401) {
        const reason = pending.terminal?.code === "SESSION_REPLACED" ? "SESSION_REPLACED" : data?.code;
        reportUnauthorized(reason, data?.error || message, requestEpoch);
      } else if (pending.terminal) {
        reportUnauthorized(pending.terminal.code, pending.terminal.message, requestEpoch);
      }
    } catch {
      // Explicit server revocation remains authoritative if cookie revalidation is
      // unavailable. A transport-only disconnect never reaches this terminal path.
      if (pending.terminal) reportUnauthorized(pending.terminal.code, pending.terminal.message, requestEpoch);
    }
  })();
  pending.promise = promise;
  verification = pending;
  try { await promise; }
  finally {
    clearTimeout(pending.timeout);
    if (verification?.promise === promise) verification = null;
  }
}

export function sessionEndNotice(code?: string, message?: string): SessionEndNotice {
  if (code === "SESSION_REPLACED")
    return { code, message: uiCopy("您的账号已在其他设备登录，当前设备已下线。") };
  return { code: "AUTH_REQUIRED", message: serviceMessage(message || uiCopy("登录已失效，请重新登录。"), "Your session expired. Sign in again.", "AUTH_REQUIRED") };
}

export function reportUnauthorized(code?: string, message?: string, requestEpoch = getAuthEpoch()) {
  if (!isAuthEpoch(requestEpoch)) return false;
  const notice = sessionEndNotice(code, message);
  const nextEpoch = advanceAuthEpoch();
  window.dispatchEvent(new CustomEvent<UnauthorizedDetail>("loreferry:unauthorized", {
    detail: { ...notice, epoch: nextEpoch },
  }));
  return true;
}

export function readSessionNotice(): SessionEndNotice | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(noticeKey) || "null");
    if (value && (value.code === "SESSION_REPLACED" || value.code === "AUTH_REQUIRED"))
      return sessionEndNotice(value.code, typeof value.message === "string" ? value.message : undefined);
  } catch { /* A disabled storage area must not prevent signing in. */ }
  return null;
}

export function saveSessionNotice(notice: SessionEndNotice | null) {
  try {
    if (notice) sessionStorage.setItem(noticeKey, JSON.stringify(notice));
    else sessionStorage.removeItem(noticeKey);
  } catch { /* The current page can still show the notice without storage. */ }
}
