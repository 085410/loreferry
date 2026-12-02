import { interfaceLocale } from './language.ts';

const messages: Record<string, string> = {
  INVALID_CREDENTIALS: 'Check your email and password.',
  AUTH_INPUT_INVALID: 'Enter a valid email, name and password (8–256 characters).',
  AUTH_RATE_LIMITED: 'Too many attempts. Try again in two minutes.',
  AUTH_BUSY: 'Sign-in is busy. Try again shortly.',
  EMAIL_ALREADY_REGISTERED: 'This email is already registered. Sign in to continue.',
  REGISTRATION_DISABLED: 'Registration is closed.',
  AUTH_REQUIRED: 'Sign in to continue.',
  SESSION_REPLACED: 'This account signed in on another device. Sign in again to continue here.',
  CURRENT_PASSWORD_INCORRECT: 'Check your current password.',
  PASSWORD_INPUT_INVALID: 'Enter your current password and a new password of 8–256 characters.',
  PASSWORD_UNCHANGED: 'Choose a password different from the current one.',
  PROFILE_INPUT_INVALID: 'Check the display name and profile picture.',
  AVATAR_INVALID: 'Choose a valid PNG, JPG or WebP picture.',
  API_KEY_REQUIRED: 'Enter an API key for this provider.',
  API_TOKEN_INVALID: 'The access token is invalid or revoked.',
  PROVIDER_NETWORK_BLOCKED: 'The server network policy blocks this provider address.',
  PROVIDER_AUTH_FAILED: 'The provider rejected the credentials.',
  PROVIDER_DNS_FAILED: 'The server could not resolve the provider hostname.',
  PROVIDER_QUOTA_EXHAUSTED: 'Check the available balance or quota at the provider.',
  PROVIDER_RATE_LIMITED: 'The provider is rate limiting requests. Try again later.',
  PROVIDER_TIMEOUT: 'The provider did not respond in time.',
  PROVIDER_UNAVAILABLE: 'The model service is unavailable. Check the endpoint and try again.',
  PROVIDER_CAPABILITY_UNSUPPORTED: 'The configured endpoint does not support this model capability.',
  PROVIDER_IN_USE: 'A knowledge base still uses this provider.',
  PROVIDER_MODEL_UNAVAILABLE: 'Test the model ID and access permissions with the provider.',
  PROVIDER_CONFIGURATION_INVALID: 'Check the provider URL, model ID and connection settings.',
  MODEL_NOT_CONFIGURED: 'Select the default models in Model connections.',
  EMBEDDING_MODEL_REQUIRED: 'Choose an embedding model.',
  EMBEDDING_DIMENSION_MISMATCH: 'The embedding dimensions changed. Check the model and rebuild the index.',
  CHAT_MODEL_REQUIRED: 'Choose a chat model.',
  ROUTING_MODEL_REQUIRED: 'Choose a chat model for category routing.',
  DOCUMENT_NOT_READY: 'This document is still being indexed.',
  DOCUMENT_NOT_FOUND: 'This document is unavailable.',
  EVIDENCE_NOT_FOUND: 'This evidence is unavailable. Search again for the current revision.',
  KNOWLEDGE_BASE_NOT_FOUND: 'The selected knowledge base is unavailable.',
  KNOWLEDGE_BASE_BUSY: 'The knowledge base is busy. Try again after processing finishes.',
  CATEGORY_HAS_DOCUMENTS: 'Move the files out of this category before deleting it.',
  CATEGORY_ROUTING_TAGS_REQUIRED: 'Add a category description and three distinct example questions.',
  INDEX_ALREADY_RUNNING: 'An indexing task is already running for this file.',
  FILE_INVALID: 'Choose a valid PDF, DOCX, Markdown or TXT file up to 15 MiB.',
  LIMIT_FILE_SIZE: 'Each file can be up to 15 MiB.',
  UPLOAD_BUSY: 'All upload slots are busy. Try again shortly.',
  STORAGE_BUSY: 'File storage is full. Free space and retry.',
  SCOPE_REQUIRED: 'Choose at least one knowledge base.',
  SCOPE_NOT_FOUND: 'A source in this scope is unavailable.',
  RETRIEVAL_UNAVAILABLE: 'Search is temporarily unavailable. Try again shortly.',
  ORIGIN_REJECTED: 'The server rejected this origin. Check the public URL setting.',
};

const details: Record<string, string> = {
  'PDF 需要密码，请解密后重新上传。': 'Decrypt this PDF and upload it again.',
  'PDF 内容损坏或文字编码无效，请检查原文件。': 'The PDF is damaged or its text encoding is invalid.',
  'PDF 无法打开，请检查原文件。': 'The PDF could not be opened. Check the original file.',
  'PDF 页数超过处理上限，请拆分后上传。': 'Split this PDF into smaller files to stay within the page limit.',
  '文件提取的文字过多，请拆分后上传。': 'The extracted text exceeds the processing limit. Split the document and retry.',
  'PDF 单页内容超过处理上限，请检查或拆分原文件。': 'A page exceeds the complexity limit. Simplify or split the PDF.',
  '文件部分页面未能完整解析，可重新处理或检查原文件。': 'Some pages could not be parsed completely. Check the original or retry.',
  '该文件需要结构或文字识别服务，请稍后重试。': 'This file needs the layout or OCR service. Check parser health and retry.',
  '文档处理失败，请检查格式、模型配置后重试。': 'Check the file format and embedding model connection, then retry.',
  '部分分类说明尚未完善，本次仅检索授权范围内的未分类文件。': 'Some category descriptions are missing. Only authorized uncategorized files were searched.',
  '分类路由服务暂时不可用，本次仅检索授权范围内的未分类文件。': 'Category routing is unavailable. Only authorized uncategorized files were searched.',
  '智能路由未找到与问题相关的分类，请调整问题、完善分类的适用场景和示例问题。': 'No related category was found. Rephrase the question or update the category guidance.',
  '部分语义检索暂时不可用，本次使用当前文档版本的可用证据。': 'Some semantic results are unavailable. Showing available evidence from the current revision.',
  '部分关键词检索暂时不可用，本次使用可用的检索证据。': 'Some keyword results are unavailable. Showing available evidence.',
  '关键词检索暂时不可用，本次仅使用可用的语义证据。': 'Keyword retrieval is unavailable. Showing semantic evidence.',
};

// Call only for service diagnostics. Source text, filenames and model IDs are user data.
export function serviceMessage(raw: string, fallback: string, code?: string) {
  if (interfaceLocale() === 'zh-CN') return raw;
  if (details[raw]) return details[raw];
  if (code && messages[code]) return messages[code];
  if (raw && !/\p{Script=Han}/u.test(raw)) return raw;
  return code ? fallback + ' (' + code + ')' : fallback;
}
