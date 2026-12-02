import { uiCopy } from "./community/advanced-copy.ts";
import type { KnowledgeDocument } from "../../src/shared/types";
import { RequestError } from "./api";
import { authSignal, getAuthEpoch, isAuthEpoch, resolveUnauthorized, staleAuthError } from "./session";

export const MAX_UPLOAD_FILES = 2000;
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const UPLOAD_CONCURRENCY = 2;

export type UploadItem = {
  id: string;
  file: File;
  status: "waiting" | "uploading" | "uploaded" | "error";
  progress: number;
  error?: string;
};

export function fileUploadError(file: File): string | undefined {
  if (!/\.(pdf|docx|md|markdown|txt)$/i.test(file.name)) return uiCopy("仅支持 PDF、DOCX、Markdown 和 TXT。");
  if (file.size > MAX_UPLOAD_BYTES) return uiCopy("文件超过 15 MiB，请压缩或拆分后重新选择。");
  if (!file.size) return uiCopy("文件为空，请检查后重新选择。");
}

/** Keep the upload ID stable across retries, including a lost successful response. */
export function uploadDocument(baseId: string, categoryId: string | null, item: UploadItem, onProgress: (progress: number) => void): Promise<KnowledgeDocument[]> {
  const epoch = getAuthEpoch(), signal = authSignal();
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(staleAuthError()); return; }
    const request = new XMLHttpRequest();
    let settled = false;
    const finish = (error?: Error, value?: KnowledgeDocument[]) => {
      if (settled) return;
      settled = true; signal.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value!);
    };
    const abort = () => { request.abort(); finish(staleAuthError()); };
    request.open("POST", `/api/knowledge-bases/${encodeURIComponent(baseId)}/documents`);
    request.withCredentials = true;
    request.responseType = "json";
    request.timeout = 120_000;
    request.upload.onprogress = event => {
      if (isAuthEpoch(epoch) && event.lengthComputable) onProgress(Math.min(100, Math.round(event.loaded / event.total * 100)));
    };
    request.onload = async () => {
      if (!isAuthEpoch(epoch)) { finish(staleAuthError()); return; }
      if (request.status >= 200 && request.status < 300) { finish(undefined, request.response); return; }
      if (request.status === 401) await resolveUnauthorized(request.response?.code, request.response?.error, epoch);
      finish(new RequestError(request.response?.error || uiCopy("上传失败（{0}）", request.status), request.status, request.response?.code));
    };
    request.onerror = () => finish(new Error(uiCopy("网络连接中断，可重试此文件。")));
    request.ontimeout = () => finish(new Error(uiCopy("上传等待超时，可重试此文件。")));
    request.onabort = () => finish(staleAuthError());
    const form = new FormData();
    form.append("files", item.file);
    if (categoryId) form.append("categoryId", categoryId);
    form.append("uploadIds", JSON.stringify([item.id]));
    signal.addEventListener("abort", abort, { once: true });
    try { request.send(form); } catch (error) { finish(error instanceof Error ? error : new Error(uiCopy("无法开始上传。"))); }
  });
}
