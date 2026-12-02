import { uiCopy } from "./community/advanced-copy.ts";
/** Convert a local raster image into a small, metadata-free avatar draft. */
export async function prepareKnowledgeAvatar(file: File): Promise<string> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error(uiCopy("请选择 PNG、JPG 或 WebP 图片。"));
  if (file.size > 5 * 1024 * 1024) throw new Error(uiCopy("头像图片不能超过 5 MiB。"));
  let image: ImageBitmap;
  try { image = await createImageBitmap(file); }
  catch { throw new Error(uiCopy("无法读取这张图片，请重新选择。")); }
  try {
    if (!image.width || !image.height || image.width > 8192 || image.height > 8192 || image.width * image.height > 20_000_000) throw new Error(uiCopy("图片尺寸过大，请选择较小的图片。"));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const context = canvas.getContext("2d");
    if (!context) throw new Error(uiCopy("浏览器无法处理图片，请重新尝试。"));
    const side = Math.min(image.width, image.height);
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 128, 128);
    return canvas.toDataURL("image/png");
  } finally { image.close(); }
}
