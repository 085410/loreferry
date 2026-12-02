import { uiCopy } from "./community/advanced-copy.ts";
type ClientRandomSource = {
  randomUUID?: () => string;
  getRandomValues: (bytes: Uint8Array) => Uint8Array;
};

/** UUID v4 for UI/upload identities, including ordinary LAN HTTP origins.
 * randomUUID is secure-context-only; getRandomValues is also exposed on HTTP.
 * Keep cryptographic randomness rather than falling back to Math.random.
 */
export function createClientId(source: ClientRandomSource | undefined = globalThis.crypto): string {
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  if (typeof source?.getRandomValues !== "function")
    throw new Error(uiCopy("当前浏览器无法生成文件或消息标识，请使用较新版本的浏览器后重试。"));
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
