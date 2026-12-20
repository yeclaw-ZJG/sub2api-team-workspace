import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createReadStream, existsSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Readable } from "node:stream";
import { buildArtifact } from "./artifact-builder.mjs";
import { CHAT_BASE, employeeId, modelName } from "./workspace.js";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const DIST = join(ROOT, "dist");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const API_BASE = (process.env.OPENAI_BASE_URL || "").replace(/\/+$/, "");
const gateway = URL.canParse(API_BASE) ? new URL(API_BASE) : null;
if (!gateway || !["http:", "https:"].includes(gateway.protocol) || gateway.username || gateway.password || gateway.search || gateway.hash) {
  throw new Error("OPENAI_BASE_URL 必须为工作台内网网关地址");
}
const IMAGE_MODEL = String(process.env.IMAGE_MODEL || "gpt-image-2.5-sunburst").trim() || "gpt-image-2.5-sunburst";
const IMAGE_SIZE = String(process.env.IMAGE_SIZE || "1024x1024").trim() || "1024x1024";
const IMAGE_QUALITY = String(process.env.IMAGE_QUALITY || "").trim();
const IMAGE_OUTPUT_FORMAT = String(process.env.IMAGE_OUTPUT_FORMAT || "").trim();
const TRANSCRIBE_MODEL = process.env.TRANSCRIBE_MODEL || "whisper-1";
const VOICE_LANGUAGE = String(process.env.VOICE_LANGUAGE || "zh").trim().slice(0, 16) || "zh";
const SHARE_DIR = resolve(process.env.SHARE_DIR || "/data/shares");
const SHARE_TTL_MS = positiveInteger(process.env.SHARE_TTL_MS, 24 * 60 * 60_000);
const SHARE_CLEANUP_INTERVAL_MS = positiveInteger(process.env.SHARE_CLEANUP_INTERVAL_MS, 15 * 60_000);
const SHARE_MAX_BYTES = positiveInteger(process.env.SHARE_MAX_BYTES, 12 * 1024 * 1024);
const SHARE_MAX_FILES = positiveInteger(process.env.SHARE_MAX_FILES, 200);
const SHARE_MAX_DISK_BYTES = positiveInteger(process.env.SHARE_MAX_DISK_BYTES, 256 * 1024 * 1024);
const SHARE_RATE_WINDOW_MS = positiveInteger(process.env.SHARE_RATE_WINDOW_MS, 10 * 60_000);
const SHARE_CREATE_RATE_MAX = positiveInteger(process.env.SHARE_CREATE_RATE_MAX, 20);
const SHARE_READ_RATE_MAX = positiveInteger(process.env.SHARE_READ_RATE_MAX, 240);
const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SHARE_FILE_PATTERN = /^([A-Za-z0-9_-]{43})\.json$/;
const SHARE_TEMP_PATTERN = /^\.tmp-[0-9]+-[a-f0-9]{24}$/;
const SHARE_MAX_MESSAGES = 2000;
const SHARE_MAX_TEXT_CHARS = 180_000;
const SHARE_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CONTEXT_MESSAGES = positiveInteger(process.env.MAX_CONTEXT_MESSAGES, 10000);
const COMPACTION_THRESHOLD = positiveInteger(process.env.COMPACTION_THRESHOLD, 100_000);
const MAX_COMPACTION_BYTES = positiveInteger(process.env.MAX_COMPACTION_BYTES, 4 * 1024 * 1024);
const MAX_MESSAGE_CHARS = positiveInteger(process.env.MAX_MESSAGE_CHARS, 180_000);
const MAX_ACTIVE_CHATS = positiveInteger(process.env.MAX_ACTIVE_CHATS, 4);
const MAX_ACTIVE_IMAGES = positiveInteger(process.env.MAX_ACTIVE_IMAGES, 2);
const MAX_ARTIFACT_BYTES = positiveInteger(process.env.MAX_ARTIFACT_BYTES, 32 * 1024 * 1024);
const MAX_ARTIFACT_TOTAL_BYTES = positiveInteger(process.env.MAX_ARTIFACT_TOTAL_BYTES, 128 * 1024 * 1024);
let shareMutationQueue = Promise.resolve();
const shareExpiryTimers = new Map();
const shareCreateAttempts = new Map();
const shareReadAttempts = new Map();
const WEB_SEARCH_TOOL = { type: "web_search" };
const RESPONSE_PHASES = new Set(["commentary", "final_answer"]);
const artifacts = new Map();
let artifactMemoryBytes = 0;
let activeChats = 0;
let activeImages = 0;
const ARTIFACT_TTL_MS = 30 * 60_000;
const MAX_INPUT_FILE_DATA = 29_000_000;
const MAX_TRANSCRIBE_BYTES = 6 * 1024 * 1024;
const MAX_TRANSCRIBE_JSON_BYTES = 9 * 1024 * 1024;
const TRANSCRIBE_TIMEOUT_MS = 60_000;
let transcribeBusy = false;
const CREATE_FILE_TOOL = {
  type: "function",
  name: "create_file",
  description: "Create a real downloadable file for the user. Call this whenever the user explicitly asks to create, edit, rewrite, translate, convert, export, or return a file. For DOCX/PDF use Markdown content; for XLSX use valid CSV; for PPTX use Markdown slides separated by a line containing only ---; for other formats use the exact file text.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      filename: {
        type: "string",
        description: "A concise safe filename including the desired extension.",
      },
      format: {
        type: "string",
        enum: ["txt", "md", "csv", "json", "html", "docx", "pdf", "xlsx", "pptx"],
      },
      content: {
        type: "string",
        description: "The complete final file content. Never use placeholders or omit unchanged content.",
      },
    },
    required: ["filename", "format", "content"],
    additionalProperties: false,
  },
};
const GENERATE_IMAGE_TOOL = {
  type: "function",
  name: "generate_image",
  description: "Generate or edit a bitmap image for the user. Call this tool whenever the user's intended result is a newly created, drawn, rendered, designed, or edited image, regardless of their exact wording or language. Do not claim image generation is unavailable. Pass the user's requested image faithfully without adding new content constraints; only resolve conversational references when necessary. When exactly one image is attached to the latest user message, it is automatically used as the edit reference. If multiple reference images are attached, ask the user to keep one instead of calling this tool. Call at most once per response.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "The user's requested image prompt, faithfully preserved. Only resolve necessary conversational references and preserve requested visible text exactly.",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};
const CHAT_INSTRUCTIONS = [
  "You are a helpful assistant.",
  "Always answer in Simplified Chinese unless the user explicitly requests another language. Keep the conversation, explanations, labels, and conclusions in Simplified Chinese.",
  "Be accurate, clear, and helpful. Use Markdown when it improves readability.",
  "Use web search whenever the user asks for current, recent, real-time, changing, or explicitly verified information, and cite sources near the claims.",
  "You can read attached original files.",
  "You can create images by calling generate_image. When the user's intended result is a newly generated, drawn, designed, rendered, or edited image, call generate_image based on the semantic intent, even if they do not use a fixed phrase. Never say that you cannot generate an image while this tool is available. Do not use create_file for image requests.",
  "Whenever the user explicitly asks you to create, modify, rewrite, translate, convert, export, or return a downloadable non-image file, call create_file with the complete final content and the requested or source-compatible format. Do not merely show a code block and do not claim a file exists unless you call create_file.",
].join(" ");

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function withShareMutation(task) {
  const pending = shareMutationQueue.then(task, task);
  shareMutationQueue = pending.catch(() => {});
  return pending;
}

function sharePath(token) {
  if (!SHARE_TOKEN_PATTERN.test(token)) return "";
  return join(SHARE_DIR, `${token}.json`);
}

function sanitizeShareText(value, maxChars = SHARE_MAX_TEXT_CHARS) {
  return typeof value === "string" ? value.replace(/\u0000/g, "").slice(0, maxChars) : "";
}

function sanitizeShareName(value, fallback = "文件") {
  return sanitizeShareText(value, 180).replace(/[<>\\/\r\n\u0000-\u001f]/g, "-").trim() || fallback;
}

function sanitizeShareImageUrl(value) {
  const url = typeof value === "string" ? value.trim() : "";
  const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([a-z0-9+/]*={0,2})$/i.exec(url);
  if (!match || !match[2] || match[2].length % 4 === 1) return "";
  let bytes;
  try {
    bytes = Buffer.from(match[2], "base64");
  } catch {
    return "";
  }
  if (!bytes.length || bytes.length > SHARE_MAX_IMAGE_BYTES) return "";
  const encoded = bytes.toString("base64");
  if (encoded.replace(/=+$/, "") !== match[2].replace(/=+$/, "")) return "";
  const declared = match[1].toLowerCase().replace("image/jpg", "image/jpeg");
  const isPng = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isGif = bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"));
  const isWebp = bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  if ((declared === "image/png" && !isPng)
    || (declared === "image/jpeg" && !isJpeg)
    || (declared === "image/gif" && !isGif)
    || (declared === "image/webp" && !isWebp)) return "";
  return `data:${declared};base64,${encoded}`;
}

function sanitizeShareAttachment(attachment, index) {
  if (!attachment || typeof attachment !== "object") return null;
  const kind = attachment.kind === "image" ? "image" : "document";
  const result = {
    id: `attachment-${index + 1}`,
    kind,
    name: sanitizeShareName(attachment.name),
    type: sanitizeShareText(attachment.type, 100),
    size: Number.isSafeInteger(attachment.size) && attachment.size >= 0
      ? Math.min(attachment.size, 100 * 1024 * 1024)
      : 0,
  };
  if (kind === "image") {
    const dataUrl = sanitizeShareImageUrl(attachment.dataUrl);
    if (dataUrl) result.dataUrl = dataUrl;
  }
  return result;
}

function sanitizeShareMessage(message, index) {
  if (!message || typeof message !== "object" || !["user", "assistant"].includes(message.role)) return null;
  const content = sanitizeShareText(message.content);
  const imageUrl = message.role === "assistant" ? sanitizeShareImageUrl(message.imageUrl) : "";
  const attachments = message.role === "user" && Array.isArray(message.attachments)
    ? message.attachments.slice(0, 10).map(sanitizeShareAttachment).filter(Boolean)
    : [];
  if (!content.trim() && !imageUrl && !attachments.length) return null;
  const result = {
    id: `message-${index + 1}`,
    role: message.role,
    content,
  };
  if (message.role === "assistant" && message.kind === "image") result.kind = "image";
  if (message.role === "assistant" && imageUrl) result.imageUrl = imageUrl;
  if (message.role === "assistant" && message.kind === "image") {
    const prompt = sanitizeShareText(message.prompt, 32_000);
    if (prompt) result.prompt = prompt;
  }
  if (attachments.length) result.attachments = attachments;
  return result;
}

function sanitizeShareSnapshot(payload, ownerId, model, now = Date.now()) {
  if (!Array.isArray(payload?.messages) || !payload.messages.length || payload.messages.length > SHARE_MAX_MESSAGES) {
    throw Object.assign(new Error(`分享内容必须包含 1-${SHARE_MAX_MESSAGES} 条有效消息`), { status: 400 });
  }
  const messages = payload.messages.map(sanitizeShareMessage).filter(Boolean);
  if (!messages.length) throw Object.assign(new Error("当前对话没有可分享的内容"), { status: 400 });
  const createdAt = new Date(now).toISOString();
  return {
    version: 1,
    title: sanitizeShareText(payload.title, 120).trim() || "分享的对话",
    ownerId,
    model,
    messages,
    createdAt,
    expiresAt: new Date(now + SHARE_TTL_MS).toISOString(),
    readOnly: true,
  };
}

async function ensureShareDirectory() {
  await mkdir(SHARE_DIR, { recursive: true, mode: 0o700 });
  await chmod(SHARE_DIR, 0o700);
}

async function removeShareFile(pathname) {
  await rm(pathname, { force: true }).catch(() => {});
}

function scheduleShareExpiry(token, expiresAt) {
  const deadline = Date.parse(expiresAt);
  if (!SHARE_TOKEN_PATTERN.test(token) || !Number.isFinite(deadline)) return;
  const existing = shareExpiryTimers.get(token);
  if (existing) clearTimeout(existing);
  const delay = Math.max(0, Math.min(deadline - Date.now() + 25, 2_147_000_000));
  const timer = setTimeout(() => {
    shareExpiryTimers.delete(token);
    if (deadline > Date.now()) {
      scheduleShareExpiry(token, expiresAt);
      return;
    }
    void withShareMutation(() => removeShareFile(sharePath(token))).catch((cause) => {
      console.error("Share expiry cleanup failed:", cause?.message || cause);
    });
  }, delay);
  timer.unref?.();
  shareExpiryTimers.set(token, timer);
}

async function inspectShareStore(now = Date.now()) {
  await ensureShareDirectory();
  const entries = await readdir(SHARE_DIR, { withFileTypes: true });
  let count = 0;
  let bytes = 0;
  for (const entry of entries) {
    const match = SHARE_FILE_PATTERN.exec(entry.name);
    const pathname = join(SHARE_DIR, entry.name);
    if (!match) {
      if (SHARE_TEMP_PATTERN.test(entry.name)) {
        const info = await lstat(pathname).catch(() => null);
        if (info?.isFile() && now - info.mtimeMs > 60 * 60_000) await removeShareFile(pathname);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const info = await lstat(pathname).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink()) continue;
    if (info.size <= 0 || info.size > SHARE_MAX_BYTES) {
      await removeShareFile(pathname);
      continue;
    }
    try {
      const stored = JSON.parse(await readFile(pathname, "utf8"));
      const expiresAt = Date.parse(stored?.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now || stored?.version !== 1 || stored?.readOnly !== true) {
        await removeShareFile(pathname);
        const timer = shareExpiryTimers.get(match[1]);
        if (timer) clearTimeout(timer);
        shareExpiryTimers.delete(match[1]);
        continue;
      }
      scheduleShareExpiry(match[1], stored.expiresAt);
    } catch {
      await removeShareFile(pathname);
      continue;
    }
    count += 1;
    bytes += info.size;
  }
  return { count, bytes };
}

async function createShare(payload, ownerId, model) {
  const snapshot = sanitizeShareSnapshot(payload, ownerId, model);
  const encoded = Buffer.from(`${JSON.stringify(snapshot)}\n`, "utf8");
  if (encoded.length > SHARE_MAX_BYTES) {
    throw Object.assign(new Error("分享内容过大，请缩短对话或减少图片后重试"), { status: 413 });
  }
  return withShareMutation(async () => {
    const usage = await inspectShareStore();
    if (usage.count >= SHARE_MAX_FILES || usage.bytes + encoded.length > SHARE_MAX_DISK_BYTES) {
      throw Object.assign(new Error("分享存储空间已满，请稍后重试"), { status: 507 });
    }
    let token;
    let pathname;
    do {
      token = randomBytes(32).toString("base64url");
      pathname = sharePath(token);
    } while (existsSync(pathname));
    const temporary = join(SHARE_DIR, `.tmp-${process.pid}-${randomBytes(12).toString("hex")}`);
    try {
      await writeFile(temporary, encoded, { flag: "wx", mode: 0o600 });
      await rename(temporary, pathname);
      await chmod(pathname, 0o600);
      scheduleShareExpiry(token, snapshot.expiresAt);
    } catch (cause) {
      await removeShareFile(temporary);
      throw cause;
    }
    return { token, snapshot };
  });
}

async function readShare(token) {
  const pathname = sharePath(token);
  if (!pathname) return null;
  try {
    const info = await lstat(pathname);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > SHARE_MAX_BYTES) {
      await removeShareFile(pathname);
      return null;
    }
    const snapshot = JSON.parse(await readFile(pathname, "utf8"));
    const expiresAt = Date.parse(snapshot?.expiresAt);
    if (snapshot?.version !== 1 || snapshot?.readOnly !== true || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      await removeShareFile(pathname);
      const timer = shareExpiryTimers.get(token);
      if (timer) clearTimeout(timer);
      shareExpiryTimers.delete(token);
      return null;
    }
    scheduleShareExpiry(token, snapshot.expiresAt);
    const { ownerId, ...shared } = snapshot;
    return shared;
  } catch (cause) {
    if (cause?.code !== "ENOENT") await removeShareFile(pathname);
    return null;
  }
}

function deleteArtifact(token) {
  const artifact = artifacts.get(token);
  if (!artifact) return false;
  if (Buffer.isBuffer(artifact.buffer)) {
    artifactMemoryBytes = Math.max(0, artifactMemoryBytes - artifact.buffer.length);
  }
  return artifacts.delete(token);
}

function makeArtifactRoom(requiredBytes = 0) {
  for (const [token, artifact] of artifacts) {
    if (artifact.expiresAt <= Date.now()) deleteArtifact(token);
  }
  while (artifacts.size >= 100 || artifactMemoryBytes + requiredBytes > MAX_ARTIFACT_TOTAL_BYTES) {
    const oldest = artifacts.keys().next().value;
    if (!oldest) break;
    deleteArtifact(oldest);
  }
}

function storeArtifact(artifact, ownerId) {
  if (!Buffer.isBuffer(artifact?.buffer) || artifact.buffer.length <= 0) {
    throw Object.assign(new Error("生成文件内容无效"), { status: 500 });
  }
  if (artifact.buffer.length > MAX_ARTIFACT_BYTES) {
    throw Object.assign(new Error("生成文件超过 32 MB，请缩小内容后重试"), { status: 413 });
  }
  makeArtifactRoom(artifact.buffer.length);
  if (artifactMemoryBytes + artifact.buffer.length > MAX_ARTIFACT_TOTAL_BYTES) {
    throw Object.assign(new Error("临时文件空间不足，请稍后重试"), { status: 503 });
  }
  const token = randomUUID();
  const expiresAt = Date.now() + ARTIFACT_TTL_MS;
  artifacts.set(token, { ...artifact, ownerId, expiresAt });
  artifactMemoryBytes += artifact.buffer.length;
  const timer = setTimeout(() => deleteArtifact(token), ARTIFACT_TTL_MS + 1000);
  timer.unref?.();
  return {
    token,
    filename: artifact.filename,
    mimeType: artifact.mimeType,
    size: artifact.buffer.length,
    expiresAt,
    url: `${CHAT_BASE}api/artifacts/${token}`,
  };
}

function storeRemoteArtifact({ filename, mimeType, containerId, fileId }, ownerId) {
  makeArtifactRoom();
  const token = randomUUID();
  const expiresAt = Date.now() + ARTIFACT_TTL_MS;
  const safeName = String(filename || "chatgpt-file")
    .replace(/[\\\/\r\n\x00-\x1f]/g, "-")
    .slice(0, 180) || "chatgpt-file";
  artifacts.set(token, {
    ownerId,
    filename: safeName,
    mimeType: String(mimeType || "application/octet-stream"),
    containerId: String(containerId || "").slice(0, 180),
    fileId: String(fileId || "").slice(0, 180),
    remote: true,
    expiresAt,
  });
  const timer = setTimeout(() => deleteArtifact(token), ARTIFACT_TTL_MS + 1000);
  timer.unref?.();
  return { token, filename: safeName, mimeType: String(mimeType || "application/octet-stream"), expiresAt, url: `${CHAT_BASE}api/artifacts/${token}` };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

function securityHeaders(extra = {}) {
  return {
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob: https: http:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Permissions-Policy": "camera=(), microphone=(self), geolocation=()",
    ...extra,
  };
}

function sendJson(res, status, body, extra = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, securityHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    ...extra,
  }));
  res.end(data);
}

function consumeRateLimit(store, key, maximum, now = Date.now()) {
  if (store.size > 1000) {
    for (const [candidate, entry] of store) {
      if (now - entry.started >= SHARE_RATE_WINDOW_MS) store.delete(candidate);
    }
  }
  const existing = store.get(key);
  if (!existing || now - existing.started >= SHARE_RATE_WINDOW_MS) {
    store.set(key, { started: now, count: 1 });
    return 0;
  }
  if (existing.count >= maximum) {
    return Math.max(1, Math.ceil((SHARE_RATE_WINDOW_MS - (now - existing.started)) / 1000));
  }
  existing.count += 1;
  return 0;
}

function readJson(req, maxBytes = 1024 * 1024) {
  return new Promise((resolvePromise, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const fail = (cause) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(cause);
    };
    const declaredSize = Number(req.headers["content-length"] || 0);
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      req.resume();
      fail(Object.assign(new Error("请求内容过大"), { status: 413 }));
      return;
    }
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(Object.assign(new Error("请求内容过大"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        settled = true;
        resolvePromise(parsed);
      } catch {
        fail(Object.assign(new Error("无效的 JSON"), { status: 400 }));
      }
    });
    req.on("error", fail);
  });
}

function compactionItem(value, strict = false) {
  const invalid = (message, status = 400) => {
    if (strict) throw Object.assign(new Error(message), { status });
    return null;
  };
  if (!value || typeof value !== "object" || Array.isArray(value) || value.type !== "compaction") {
    return invalid("压缩上下文无效");
  }
  const id = typeof value.id === "string" ? value.id : "";
  const encryptedContent = typeof value.encrypted_content === "string" ? value.encrypted_content : "";
  if (!id || id.length > 512 || !encryptedContent) return invalid("压缩上下文无效");
  const item = { id, type: "compaction", encrypted_content: encryptedContent };
  if (Buffer.byteLength(JSON.stringify(item)) > MAX_COMPACTION_BYTES) {
    return invalid("压缩上下文过大", 413);
  }
  return item;
}

function safeResponseInput(input, compaction = null) {
  if (!Array.isArray(input) || (!input.length && !compaction) || input.length > MAX_CONTEXT_MESSAGES) {
    throw Object.assign(new Error("消息上下文无效"), { status: 400 });
  }
  let encodedFileChars = 0;

  const messages = input.map((message) => {
    const role = message?.role === "assistant" ? "assistant" : "user";
    const text = String(message?.content || "");
    if (text.length > MAX_MESSAGE_CHARS) {
      throw Object.assign(new Error(`单条消息超过 ${MAX_MESSAGE_CHARS.toLocaleString("zh-CN")} 个字符，请缩短后重试`), { status: 413 });
    }
    const images = [];
    const files = [];
    const fallbackDocuments = [];

    if (role === "user" && Array.isArray(message?.attachments)) {
      for (const attachment of message.attachments.slice(0, 10)) {
        const name = String(attachment?.name || "文件").replace(/[<>\r\n]/g, "").slice(0, 180);
        const dataUrl = String(attachment?.dataUrl || "");
        if (attachment?.kind === "image") {
          if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(dataUrl)) {
            throw Object.assign(new Error(`${name} 不是支持的图片格式`), { status: 400 });
          }
          encodedFileChars += dataUrl.length;
          images.push(dataUrl);
        } else if (attachment?.kind === "document" && /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) {
          encodedFileChars += dataUrl.length;
          files.push({ type: "input_file", filename: name, file_data: dataUrl });
        } else if (attachment?.kind === "document" && typeof attachment.content === "string") {
          if (attachment.content.length > MAX_MESSAGE_CHARS) {
            throw Object.assign(new Error(`${name} 的文本内容过长，请拆分文件后重试`), { status: 413 });
          }
          fallbackDocuments.push(`<document name="${name}">\n${attachment.content}\n</document>`);
        } else {
          throw Object.assign(new Error(`${name} 缺少可用的文件内容`), { status: 400 });
        }
        if (encodedFileChars > MAX_INPUT_FILE_DATA) throw Object.assign(new Error("当前对话的附件总量超过 20 MB，请移除部分附件或开始新对话"), { status: 413 });
      }
    }

    if (role === "assistant") {
      if (!text.trim()) return null;
      const result = { role, content: [{ type: "output_text", text }] };
      const phase = normalizeResponsePhase(message?.phase);
      if (phase) result.phase = phase;
      return result;
    }
    const combinedText = [text, ...fallbackDocuments].filter(Boolean).join("\n\n");
    return {
      role,
      content: [
        ...files,
        ...images.map((url) => ({ type: "input_image", image_url: url, detail: "auto" })),
        { type: "input_text", text: combinedText || (images.length ? "请分析这些图片。" : "请分析附件。") },
      ],
    };
  }).filter(Boolean);
  return compaction ? [compaction, ...messages] : messages;
}

async function readBytes(stream, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("上游响应过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readStream(stream, maxBytes) {
  return (await readBytes(stream, maxBytes)).toString("utf8");
}

function requireCall(req) {
  const call = req.headers["x-team-call"];
  if (!call || !call.trim()) {
    throw Object.assign(new Error("工作台暂无可用的 Key，请检查当前选择"), { status: 503 });
  }
  return call;
}

// Fail closed if a gateway accidentally sends its bearer value back on a successful
// response. Keep just an unfinished match so normal SSE frames are flushed immediately.
async function* checkedBody(source, call) {
  const marker = Buffer.from(call, "latin1");
  let pending = Buffer.alloc(0);
  for await (const chunk of source) {
    const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    if (data.includes(marker)) throw Object.assign(new Error("网关响应异常，请重试"), { status: 502 });
    let start = Math.max(0, data.length - marker.length + 1);
    while (start < data.length) {
      start = data.indexOf(marker[0], start);
      if (start === -1) { start = data.length; break; }
      if (data.subarray(start).equals(marker.subarray(0, data.length - start))) break;
      start++;
    }
    pending = data.subarray(start);
    if (start) yield data.subarray(0, start);
  }
  if (pending.length) yield pending;
}

// The call lives on this request only. Never inherit browser headers, follow redirects,
// or include gateway diagnostics in the client response or the application logs.
function upstreamRequest(req, endpoint, { method = "GET", headers = {}, body, signal } = {}) {
  const call = requireCall(req);
  const target = new URL(API_BASE + "/v1/" + endpoint);
  return new Promise((resolvePromise, reject) => {
    const request = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
      method,
      headers: { ...headers, Authorization: `Bearer ${call}` },
      signal,
    }, (response) => {
      resolvePromise({
        ok: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode,
        headers: response.headers,
        body: response.statusCode >= 200 && response.statusCode < 300
          ? Readable.from(checkedBody(response, call), { objectMode: false }) : response,
      });
    });
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

function gatewayFailure(response, fallback) {
  response.body.on("error", () => {}).resume();
  if ([401, 403].includes(response.status)) return "工作台网关拒绝调用，请检查所选 Key 的权限";
  if (response.status === 429) return "请求过于频繁或额度不足，请稍后重试";
  return fallback;
}

function gatewayStatus(status) {
  return status >= 400 && status <= 599 && status !== 401 && status !== 403 ? status : 502;
}

function addCitation(citations, annotation) {
  if (annotation?.type !== "url_citation" || !annotation.url) return;
  citations.set(annotation.url, {
    url: annotation.url,
    title: String(annotation.title || annotation.url).replace(/[\[\]]/g, ""),
  });
}

function collectResponseCitations(response, citations) {
  for (const output of response?.output || []) {
    for (const part of output?.content || []) {
      for (const annotation of part?.annotations || []) addCitation(citations, annotation);
    }
  }
}

function collectContainerArtifact(state, annotation) {
  if (annotation?.type !== "container_file_citation") return;
  const containerId = String(annotation.container_id || "").trim();
  const fileId = String(annotation.file_id || "").trim();
  const filename = String(annotation.filename || "").trim();
  const validId = (id) => /^[\w.-]{1,180}$/.test(id) && id !== "." && id !== "..";
  if (!validId(containerId) || !validId(fileId) || !filename) return;
  const key = containerId + ":" + fileId;
  state.remoteArtifacts.set(key, {
    containerId,
    fileId,
    filename,
    mimeType: annotation.mime_type || "application/octet-stream",
  });
}

function collectResponseArtifacts(response, state) {
  for (const output of response?.output || []) {
    for (const part of output?.content || []) {
      for (const annotation of part?.annotations || []) collectContainerArtifact(state, annotation);
    }
  }
}

function collectFunctionCall(state, item, outputIndex) {
  if (item?.type !== "function_call") return;
  const key = String(outputIndex ?? item.id ?? item.call_id ?? state.functionCalls.size);
  const previous = state.functionCalls.get(key) || {};
  state.functionCalls.set(key, {
    ...previous,
    ...item,
    arguments: typeof item.arguments === "string" && item.arguments.length
      ? item.arguments
      : (previous.arguments || ""),
  });
}

function normalizeResponsePhase(value) {
  return RESPONSE_PHASES.has(value) ? value : "";
}

function writeAssistantPhase(res, state, phase) {
  const normalized = normalizeResponsePhase(phase);
  if (!normalized || state.phase === normalized) return;
  state.phase = normalized;
  res.write(`data: ${JSON.stringify({ type: "assistant_phase", phase: normalized })}\n\n`);
}

function collectCompaction(state, item, includesResponse = false) {
  const normalized = compactionItem(item);
  if (!normalized) return;
  state.compaction = normalized;
  state.compactionIncludesResponse = includesResponse;
}

function writeArtifact(res, artifact) {
  res.write(`data: ${JSON.stringify({ type: "artifact", artifact })}\n\n`);
}

function writeGeneratedImage(res, image) {
  res.write(`data: ${JSON.stringify({ type: "image", ...image })}\n\n`);
}

function writeStreamError(res, error) {
  res.write(`data: ${JSON.stringify({ type: "stream_error", error })}\n\n`);
}

function writeCompaction(res, item, includesResponse) {
  res.write(`data: ${JSON.stringify({
    type: "compaction",
    item,
    through: includesResponse ? "assistant" : "user",
  })}\n\n`);
}

function writeChatDelta(res, content, finishReason = null) {
  const delta = content ? { content } : {};
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
}

function writeChatStatus(res, state, status) {
  if (state.status === status) return;
  state.status = status;
  res.write(`data: ${JSON.stringify({ type: "status", status })}\n\n`);
}

function parseResponseFrame(frame, state, res) {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data || data === "[DONE]") return;

  let event;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }

  if (event.type === "response.created" || event.type === "response.in_progress") {
    writeChatStatus(res, state, "thinking");
  } else if (event.type === "response.web_search_call.in_progress" || event.type === "response.web_search_call.searching") {
    writeChatStatus(res, state, "searching");
  } else if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
    collectFunctionCall(state, event.item, event.output_index);
    writeChatStatus(res, state, event.item.name === "generate_image" ? "imaging" : "working");
  } else if (event.type === "response.output_item.added" && event.item?.type === "compaction") {
    if (!state.text) writeChatStatus(res, state, "compacting");
  } else if (event.type === "response.output_item.added" && event.item?.type === "message") {
    writeAssistantPhase(res, state, event.item.phase);
  } else if (event.type === "response.function_call_arguments.delta") {
    const key = String(event.output_index ?? event.item_id);
    const current = state.functionCalls.get(key) || { name: "", arguments: "" };
    current.arguments += String(event.delta || "");
    state.functionCalls.set(key, current);
    writeChatStatus(res, state, current.name === "generate_image" ? "imaging" : "working");
  } else if (event.type === "response.function_call_arguments.done") {
    const key = String(event.output_index ?? event.item_id);
    const current = state.functionCalls.get(key) || { name: "" };
    current.arguments = String(event.arguments || current.arguments || "");
    state.functionCalls.set(key, current);
  } else if (event.type === "response.output_item.done" && event.item?.type === "function_call") {
    collectFunctionCall(state, event.item, event.output_index);
  } else if (event.type === "response.output_item.done" && event.item?.type === "message") {
    writeAssistantPhase(res, state, event.item.phase);
  } else if (event.type === "response.output_item.done" && event.item?.type === "compaction") {
    collectCompaction(state, event.item, Boolean(state.text));
    writeChatStatus(res, state, state.text ? "" : "thinking");
  } else if (event.type === "response.web_search_call.completed") {
    writeChatStatus(res, state, "reading");
  } else if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
    state.text += event.delta;
    state.status = "";
    writeChatDelta(res, event.delta);
  } else if (event.type === "response.output_text.annotation.added") {
    addCitation(state.citations, event.annotation);
    collectContainerArtifact(state, event.annotation);
  } else if (event.type === "response.completed") {
    state.upstreamCompleted = true;
    collectResponseArtifacts(event.response, state);
    collectResponseCitations(event.response, state.citations);
    const output = event.response?.output || [];
    const lastMessageIndex = output.reduce((latest, item, index) => (
      item?.type === "message" ? index : latest
    ), -1);
    const lastCompactionIndex = output.reduce((latest, item, index) => (
      item?.type === "compaction" ? index : latest
    ), -1);
    for (const [index, item] of output.entries()) {
      collectFunctionCall(state, item, index);
      if (item?.type === "message") writeAssistantPhase(res, state, item.phase);
      if (index === lastCompactionIndex) {
        collectCompaction(state, item, lastMessageIndex >= 0 && index > lastMessageIndex);
      }
    }
  } else if (event.type === "response.failed" || event.type === "response.incomplete") {
    state.upstreamFailed = true;
    state.failure = event.response?.incomplete_details?.reason === "max_output_tokens"
      ? "输出达到长度限制，已保留收到的部分内容"
      : "上游响应未完整结束，请重试";
  }
}

function latestUserImageReferences(messages) {
  if (!Array.isArray(messages)) return [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    return Array.isArray(message.attachments)
      ? message.attachments.filter((attachment) => attachment?.kind === "image")
      : [];
  }
  return [];
}

function latestUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return String(messages[index].content || "").trim();
  }
  return "";
}

async function handleChat(req, res) {
  const payload = await readJson(req, 35 * 1024 * 1024);
  const model = req.chatModel;
  const compaction = payload.compaction == null ? null : compactionItem(payload.compaction, true);
  const input = safeResponseInput(payload.messages, compaction);
  const imageReferences = latestUserImageReferences(payload.messages);
  const userImagePrompt = latestUserText(payload.messages);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10 * 60_000);
  let heartbeat;
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const tools = payload.webSearch === true
      ? [WEB_SEARCH_TOOL]
      : [WEB_SEARCH_TOOL, CREATE_FILE_TOOL, GENERATE_IMAGE_TOOL];
    const requestBody = JSON.stringify({
      model,
      stream: true,
      store: false,
      reasoning: { effort: "high" },
      instructions: CHAT_INSTRUCTIONS,
      input,
      context_management: [{ type: "compaction", compact_threshold: COMPACTION_THRESHOLD }],
      tools,
      tool_choice: payload.webSearch === true ? "required" : "auto",
    });
    const upstream = await upstreamRequest(req, "responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(requestBody),
      },
      body: requestBody,
      signal: controller.signal,
    });

    if (!upstream.ok) {
      sendJson(res, gatewayStatus(upstream.status), {
        error: gatewayFailure(upstream, "上游模型请求失败"),
        ...(compaction && [400, 422].includes(upstream.status) ? { resetCompaction: true } : {}),
      });
      return;
    }

    res.writeHead(200, securityHeaders({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    }));
    res.flushHeaders?.();

    const decoder = new TextDecoder();
    const state = {
      text: "",
      citations: new Map(),
      functionCalls: new Map(),
      remoteArtifacts: new Map(),
      compaction: null,
      compactionIncludesResponse: false,
      upstreamCompleted: false,
      upstreamFailed: false,
      failure: "",
      status: "",
      phase: "",
    };
    writeChatStatus(res, state, "thinking");
    heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": keep-alive\n\n");
    }, 15_000);
    heartbeat.unref?.();
    let buffer = "";
    for await (const chunk of upstream.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || "";
      for (const frame of frames) parseResponseFrame(frame, state, res);
    }
    buffer += decoder.decode();
    if (buffer.trim()) parseResponseFrame(buffer, state, res);

    if (!state.upstreamCompleted || state.upstreamFailed) {
      const failure = state.failure || "上游响应意外中断，已保留收到的部分内容，请重试";
      console.error(JSON.stringify({ event: "incomplete_chat_stream", requestId: req.requestId }));
      writeStreamError(res, failure);
      res.end();
      return;
    }

    const generatedArtifacts = [];
    const seenFunctionCalls = new Set();
    let imageAttempted = false;
    for (const call of state.functionCalls.values()) {
      if (!["create_file", "generate_image"].includes(call.name)) continue;
      const identity = `${call.name}:${String(call.call_id || call.id || call.arguments || "")}`;
      if (seenFunctionCalls.has(identity)) continue;
      seenFunctionCalls.add(identity);
      if (call.name === "create_file") {
        try {
          const artifact = storeArtifact(await buildArtifact(JSON.parse(call.arguments || "{}")), req.employee);
          generatedArtifacts.push(artifact);
          writeArtifact(res, artifact);
        } catch (cause) {
          state.failure = `文件生成失败：${cause?.message || "工具参数无效"}`;
        }
        continue;
      }
      if (imageAttempted) continue;
      imageAttempted = true;
      try {
        const parameters = JSON.parse(call.arguments || "{}");
        const prompt = String(userImagePrompt || parameters.prompt || "").trim().slice(0, 32_000);
        if (!prompt) throw new Error("图片提示词为空");
        writeChatStatus(res, state, "imaging");
        // The portal can issue a separate grant for the image endpoint. A client
        // advertising this capability reuses its original attachment without a round trip.
        if (payload.separateImageRequest === true) {
          res.write("data: " + JSON.stringify({ type: "image_request", prompt }) + "\n\n");
          continue;
        }
        const generated = await requestImage({ req, prompt, references: imageReferences, signal: controller.signal });
        writeGeneratedImage(res, {
          image: generated.image,
          prompt,
          revisedPrompt: generated.revisedPrompt,
        });
        state.status = "";
      } catch (cause) {
        state.failure = `图片生成失败：${cause?.message || "工具参数无效"}`;
      }
    }
    if (generatedArtifacts.length) {
      const labels = generatedArtifacts.map((artifact) => `**${artifact.filename}**`).join("、");
      const message = state.text.trim()
        ? `\n\n已生成可下载文件：${labels}`
        : `已生成可下载文件：${labels}`;
      writeChatDelta(res, message);
      state.text += message;
    }

    const remoteArtifacts = [];
    for (const remote of state.remoteArtifacts.values()) {
      try {
        const artifact = storeRemoteArtifact(remote, req.employee);
        remoteArtifacts.push(artifact);
        writeArtifact(res, artifact);
      } catch (cause) {
        state.failure = "文件引用失败：" + (cause?.message || "文件信息无效");
      }
    }
    if (remoteArtifacts.length) {
      const labels = remoteArtifacts.map((artifact) => "**" + artifact.filename + "**").join("、");
      const message = state.text.trim() ? "\n\n已生成可下载文件：" + labels : "已生成可下载文件：" + labels;
      writeChatDelta(res, message);
      state.text += message;

    }
    const missingCitations = [...state.citations.values()].filter(({ url }) => !state.text.includes(url));
    if (missingCitations.length) {
      const sources = `\n\n**来源**\n${missingCitations.map(({ title, url }) => `- [${title}](${url.replace(/\)/g, "%29")})`).join("\n")}`;
      writeChatDelta(res, sources);
    }
    if (state.failure) writeChatDelta(res, `\n\n> ${state.failure}`);
    if (state.compaction && state.upstreamCompleted && !state.upstreamFailed) {
      writeCompaction(res, state.compaction, state.compactionIncludesResponse);
    }
    writeChatDelta(res, "", "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    clearTimeout(timeout);
  }
}

function dataUrlToImage(item) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(item.dataUrl || "");
  if (!match) throw Object.assign(new Error("参考图片格式无效"), { status: 400 });
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > 20 * 1024 * 1024) throw Object.assign(new Error("参考图片过大"), { status: 413 });
  return {
    buffer: bytes,
    type: match[1],
    name: String(item.name || "reference.png").replace(/["\r\n]/g, "_").slice(0, 180),
  };
}

function imageEditBody(prompt, item) {
  const boundary = `----gptweb${Date.now().toString(16)}`;
  const image = dataUrlToImage(item);
  const chunks = [];
  const addField = (name, value) => {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  };
  addField("model", IMAGE_MODEL);
  addField("prompt", prompt);
  addField("size", IMAGE_SIZE);
  if (IMAGE_QUALITY) addField("quality", IMAGE_QUALITY);
  if (IMAGE_OUTPUT_FORMAT) addField("output_format", IMAGE_OUTPUT_FORMAT);
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${image.name}"\r\nContent-Type: ${image.type}\r\n\r\n`,
  ));
  chunks.push(image.buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(chunks) };
}

async function imageData(req, item, signal) {
  if (typeof item.b64_json === "string" && /^[a-z0-9+/]+={0,2}$/i.test(item.b64_json)) {
    const format = String(item.output_format || IMAGE_OUTPUT_FORMAT).toLowerCase();
    const type = /^(?:png|webp|jpeg|jpg|gif)$/.test(format) ? format.replace("jpg", "jpeg") : "png";
    return `data:image/${type};base64,${item.b64_json}`;
  }
  if (typeof item.url !== "string" || !item.url) {
    throw Object.assign(new Error("上游没有返回图片"), { status: 502 });
  }
  if (/^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(item.url)) return item.url;

  // Providers can return a file reference instead of inline data. Resolve it only
  // through this gateway; never forward a grant to a provider-supplied origin.
  const root = new URL(API_BASE + "/v1/");
  const target = URL.canParse(item.url, root) ? new URL(item.url, root) : null;
  if (!target?.href.startsWith(root.href) || target.hash) {
    throw Object.assign(new Error("请将生图网关配置为返回内嵌图片或网关内的图片地址"), { status: 502 });
  }
  const media = await upstreamRequest(req, target.href.slice(root.href.length), { signal });
  const type = String(media.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!media.ok || !/^image\/(?:png|webp|jpeg|gif)$/.test(type)) {
    media.body.destroy();
    throw Object.assign(new Error("网关图片读取失败，请重试"), { status: 502 });
  }
  const data = await readBytes(media.body, 22 * 1024 * 1024);
  if (!data.length) throw Object.assign(new Error("网关返回的图片为空"), { status: 502 });
  return `data:${type};base64,${data.toString("base64")}`;
}

async function requestImageUpstreamOnce({ req, prompt, references = [], signal }) {
  const normalizedPrompt = String(prompt || "").trim().slice(0, 32_000);
  if (!normalizedPrompt) throw Object.assign(new Error("请输入图片描述"), { status: 400 });
  if (!Array.isArray(references) || references.length > 1) {
    throw Object.assign(new Error("图片编辑一次只支持一张参考图"), { status: 400 });
  }

  let endpoint;
  const headers = {};
  let body;
  if (references.length) {
    endpoint = "images/edits";
    const multipart = imageEditBody(normalizedPrompt, references[0]);
    body = multipart.body;
    headers["Content-Type"] = `multipart/form-data; boundary=${multipart.boundary}`;
  } else {
    endpoint = "images/generations";
    headers["Content-Type"] = "application/json";
    body = Buffer.from(JSON.stringify({
      model: IMAGE_MODEL,
      prompt: normalizedPrompt,
      size: IMAGE_SIZE,
      ...(IMAGE_QUALITY ? { quality: IMAGE_QUALITY } : {}),
      ...(IMAGE_OUTPUT_FORMAT ? { output_format: IMAGE_OUTPUT_FORMAT } : {}),
      n: 1,
    }));
  }
  headers["Content-Length"] = body.length;

  const upstream = await upstreamRequest(req, endpoint, { method: "POST", headers, body, signal });
  if (!upstream.ok) {
    const detail = await readStream(upstream.body);
    const unavailable = /upstream service temporarily unavailable|no available compatible accounts/i.test(detail);
    const retryable = [502, 503].includes(upstream.status) && unavailable;
    const message = unavailable
      ? "生图服务暂时没有可用通道，请稍后重试或检查中转服务的账号状态。"
      : /upstream access forbidden/i.test(detail)
        ? "生图通道被上游拒绝访问，请检查中转服务的账号权限。"
        : [401, 403].includes(upstream.status)
          ? "生图接口鉴权失败，请检查中转服务的接口配置和账号权限。"
          : "图片生成请求失败，请检查所选 Key 和图片设置";
    const status = gatewayStatus(upstream.status);
    throw Object.assign(new Error(message), { status, imageRetryable: retryable });
  }

  let result;
  try {
    result = JSON.parse(await readStream(upstream.body, 30 * 1024 * 1024));
  } catch (cause) {
    if (signal?.aborted) signal.throwIfAborted();
    if (cause?.name === "AbortError") throw cause;
    throw Object.assign(new Error("图片服务返回了无效响应"), { status: 502 });
  }
  const item = result.data?.[0] || result.output?.[0] || {};
  const image = await imageData(req, item, signal);
  return { image, revisedPrompt: String(item.revised_prompt || "").slice(0, 32_000) };
}

async function requestImageUpstream(options) {
  const retryDelays = [2_000, 5_000];
  for (let attempt = 0; ; attempt += 1) {
    options.signal?.throwIfAborted();
    try {
      return await requestImageUpstreamOnce(options);
    } catch (cause) {
      if (options.signal?.aborted) options.signal.throwIfAborted();
      if (!cause?.imageRetryable) throw cause;
      if (attempt >= retryDelays.length) {
        throw Object.assign(new Error("生图服务暂时没有可用通道，自动重试后仍不可用。请稍后重试或检查中转服务的账号状态。"), { status: 503 });
      }
      await delay(retryDelays[attempt], undefined, { signal: options.signal });
    }
  }
}

async function requestImage(options) {
  if (activeImages >= MAX_ACTIVE_IMAGES) {
    throw Object.assign(new Error("图片任务较多，请稍后重试"), { status: 429, retryAfter: 5 });
  }
  activeImages += 1;
  try {
    return await requestImageUpstream(options);
  } finally {
    activeImages -= 1;
  }
}

function dataUrlToAudio(value) {
  const match = /^data:((?:audio\/[a-z0-9.+-]+)(?:;[^;,\s]+)*);base64,([a-z0-9+/]*={0,2})$/i.exec(String(value || ""));
  if (!match) throw Object.assign(new Error("音频格式无效"), { status: 400 });

  const encoded = match[2];
  if (!encoded || encoded.length % 4 === 1) throw Object.assign(new Error("音频内容无效"), { status: 400 });
  const normalized = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=");
  const padding = normalized.endsWith("==") ? 2 : (normalized.endsWith("=") ? 1 : 0);
  const decodedSize = (normalized.length / 4) * 3 - padding;
  if (decodedSize > MAX_TRANSCRIBE_BYTES) throw Object.assign(new Error("音频超过 6 MB 限制"), { status: 413 });

  const buffer = Buffer.from(normalized, "base64");
  const canonical = buffer.toString("base64").replace(/=+$/, "");
  if (!buffer.length || buffer.length !== decodedSize || canonical !== encoded.replace(/=+$/, "")) {
    throw Object.assign(new Error("音频内容无效"), { status: 400 });
  }
  const type = match[1].toLowerCase();
  const mediaType = type.split(";", 1)[0];
  const allowed = new Set(["audio/aac", "audio/flac", "audio/mp4", "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm", "audio/x-m4a", "audio/x-wav", "audio/3gpp"]);
  if (!allowed.has(mediaType)) throw Object.assign(new Error("暂不支持该音频格式"), { status: 400 });
  return { buffer, type };
}

function audioFilename(type) {
  const mediaType = type.split(";", 1)[0];
  const known = {
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/webm": "webm",
    "audio/x-m4a": "m4a",
    "audio/x-wav": "wav",
    "audio/3gpp": "3gp",
  };
  const fallback = mediaType.split("/")[1]?.replace(/[^a-z0-9]/g, "").slice(0, 10) || "bin";
  return `audio.${known[mediaType] || fallback}`;
}

function transcribeBody(audio) {
  const boundary = `----gptweb${randomUUID().replace(/-/g, "")}`;
  const chunks = [];
  const addField = (name, value) => {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  };
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${audioFilename(audio.type)}"\r\nContent-Type: ${audio.type}\r\n\r\n`,
  ));
  chunks.push(audio.buffer);
  chunks.push(Buffer.from("\r\n"));
  addField("model", TRANSCRIBE_MODEL);
  addField("response_format", "json");
  addField("temperature", "0");
  addField("language", VOICE_LANGUAGE);
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(chunks) };
}

async function handleTranscribe(req, res) {
  if (transcribeBusy) {
    sendJson(res, 429, { error: "语音转写服务正忙，请稍后重试" }, { "Retry-After": "1" });
    return;
  }

  transcribeBusy = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
  timeout.unref?.();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const payload = await readJson(req, MAX_TRANSCRIBE_JSON_BYTES);
    const multipart = transcribeBody(dataUrlToAudio(payload.audio));
    let upstream;
    try {
      upstream = await upstreamRequest(req, "audio/transcriptions", {
        method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${multipart.boundary}`,
          "Content-Length": multipart.body.length,
        },
        body: multipart.body,
        signal: controller.signal,
      });
    } catch (cause) {
      if (cause?.name === "AbortError") throw Object.assign(new Error("语音转写超时，请重试"), { status: 504 });
      throw Object.assign(new Error("语音转写服务不可用"), { status: 502 });
    }

    if (!upstream.ok) {
      sendJson(res, upstream.status >= 500 ? 502 : gatewayStatus(upstream.status), { error: gatewayFailure(upstream, "语音转写失败") });
      return;
    }

    let result;
    try {
      result = JSON.parse(await readStream(upstream.body, 1024 * 1024));
    } catch {
      throw Object.assign(new Error("语音转写服务返回了无效响应"), { status: 502 });
    }
    const text = typeof result?.text === "string" ? result.text.trim() : "";
    if (!text) {
      sendJson(res, 422, { error: "未识别到语音内容" });
      return;
    }
    sendJson(res, 200, { text });
  } finally {
    clearTimeout(timeout);
    transcribeBusy = false;
  }
}

async function handleImages(req, res) {
  if (activeImages >= MAX_ACTIVE_IMAGES) {
    throw Object.assign(new Error("图片任务较多，请稍后重试"), { status: 429, retryAfter: 5 });
  }
  activeImages += 1;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10 * 60_000);
  timeout.unref?.();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const payload = await readJson(req, 25 * 1024 * 1024);
    const result = await requestImageUpstream({
      req,
      prompt: payload.prompt,
      references: Array.isArray(payload.images) ? payload.images : [],
      signal: controller.signal,
    });
    sendJson(res, 200, result);
  } finally {
    clearTimeout(timeout);
    activeImages -= 1;
  }
}

async function handleRemoteArtifactDownload(req, res, artifact) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const endpoint = 'containers/' + encodeURIComponent(artifact.containerId) + '/files/' + encodeURIComponent(artifact.fileId) + '/content';
  const encodedName = encodeURIComponent(artifact.filename).replace(/['()*]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase());
  const baseHeaders = {
    'Content-Type': artifact.mimeType || 'application/octet-stream',
    'Content-Disposition': "attachment; filename=\"download\"; filename*=UTF-8''" + encodedName,
    'Cache-Control': 'no-store',
  };
  try {
    const upstream = await upstreamRequest(req, endpoint, {
      signal: controller.signal,
    });
    if (!upstream.ok) {
      const detail = gatewayFailure(upstream, '文件已失效，请重新生成');
      if (!res.headersSent) sendJson(res, upstream.status === 404 ? 404 : 502, { error: detail });
      return;
    }
    if (req.method === 'HEAD') {
      upstream.body.on('error', () => {}).resume();
      res.writeHead(200, securityHeaders(baseHeaders));
      res.end();
      return;
    }
    const headers = { ...baseHeaders };
    if (upstream.headers['content-length']) headers['Content-Length'] = upstream.headers['content-length'];
    res.writeHead(200, securityHeaders(headers));
    upstream.body.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    upstream.body.pipe(res);
  } catch (cause) {
    if (!res.headersSent) sendJson(res, cause?.name === 'AbortError' ? 499 : 502, { error: '文件下载失败，请重试' });
    else if (!res.writableEnded) res.destroy();
  }
}

function handleArtifactDownload(req, res, token) {
  const artifact = artifacts.get(token);
  if (!artifact || artifact.ownerId !== req.employee || artifact.expiresAt <= Date.now()) {
    if (artifact?.expiresAt <= Date.now()) deleteArtifact(token);
    sendJson(res, 404, { error: '文件已失效，请重新生成' });
    return;
  }
  if (artifact.remote) {
    requireCall(req);
    return handleRemoteArtifactDownload(req, res, artifact);
  }
  const encodedName = encodeURIComponent(artifact.filename).replace(/['()*]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase());
  const format = artifact.format || 'bin';
  res.writeHead(200, securityHeaders({
    'Content-Type': artifact.mimeType,
    'Content-Length': artifact.buffer.length,
    'Content-Disposition': "attachment; filename=\"download." + format + "\"; filename*=UTF-8''" + encodedName,
    'Cache-Control': 'no-store',
  }));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(artifact.buffer);
}


function serveStatic(req, res, pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  } catch {
    sendJson(res, 400, { error: "无效路径" });
    return;
  }
  const requested = resolve(DIST, `.${normalize(relative)}`);
  const distRoot = resolve(DIST);
  const withinDist = requested.startsWith(`${distRoot}${sep}`);
  const file = withinDist && existsSync(requested) && statSync(requested).isFile()
    ? requested
    : join(DIST, "index.html");

  if (!existsSync(file)) {
    sendJson(res, 503, { error: "前端尚未构建" });
    return;
  }

  const extension = extname(file).toLowerCase();
  const immutable = file.startsWith(`${join(DIST, "assets")}${sep}`);
  const sharedPage = pathname.startsWith("/share/");
  const fileInfo = statSync(file);
  res.writeHead(200, securityHeaders({
    "Content-Type": MIME[extension] || "application/octet-stream",
    "Content-Length": fileInfo.size,
    "Cache-Control": sharedPage ? "no-store, max-age=0" : (immutable ? "public, max-age=31536000, immutable" : "no-cache"),
    ...(sharedPage ? { "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet" } : {}),
  }));
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

const server = createServer(async (req, res) => {
  const pathname = (req.url || "/").split("?", 1)[0];
  const requestId = randomUUID();
  const requestStartedAt = Date.now();
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  res.once("finish", () => {
    if (res.statusCode < 400) return;
    console.warn(JSON.stringify({
      event: "http_error",
      requestId,
      method: req.method,
      status: res.statusCode,
      durationMs: Date.now() - requestStartedAt,
    }));
  });
  try {
    req.employee = employeeId(req.headers["x-team-user"]);
    if (!req.employee) {
      sendJson(res, 401, { error: "请从工作台登录后再使用 Chat" });
      return;
    }
    // A stale iframe must never submit the previous employee's open chat as a new user.
    const expectedOwner = req.headers["x-chat-owner"];
    if (expectedOwner !== undefined && expectedOwner !== req.employee) {
      sendJson(res, 409, { error: "工作台账号已切换，请重新打开对话", accountChanged: true });
      return;
    }
    req.chatModel = modelName(req.headers["x-team-model"]);
    if (req.method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (req.method === "GET" && pathname === "/api/session") {
      sendJson(res, 200, { authenticated: true, userId: req.employee, model: req.chatModel });
      return;
    }
    if (req.method === "POST" && ["/api/chat", "/api/images", "/api/transcribe"].includes(pathname)) {
      requireCall(req);
      if (pathname === "/api/chat" && !req.chatModel) {
        sendJson(res, 400, { error: "请在工作台选择有效的对话模型" });
        return;
      }
    }
    const publicShareMatch = /^\/api\/shares\/([A-Za-z0-9_-]{43})$/.exec(pathname);
    if (req.method === "GET" && publicShareMatch) {
      const retryAfter = consumeRateLimit(shareReadAttempts, req.employee, SHARE_READ_RATE_MAX);
      if (retryAfter) {
        sendJson(res, 429, { error: "访问过于频繁，请稍后重试" }, { "Retry-After": String(retryAfter) });
        return;
      }
      const snapshot = await readShare(publicShareMatch[1]);
      const shareHeaders = { "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet" };
      if (!snapshot) sendJson(res, 404, { error: "分享不存在或已过期" }, shareHeaders);
      else sendJson(res, 200, snapshot, shareHeaders);
      return;
    }
    if (req.method === "GET" && pathname.startsWith("/api/shares/")) {
      sendJson(res, 404, { error: "分享不存在或已过期" }, {
        "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
      });
      return;
    }
    if (req.method === "POST" && pathname === "/api/shares") {
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) {
        sendJson(res, 415, { error: "分享请求必须使用 JSON" });
        return;
      }
      const retryAfter = consumeRateLimit(shareCreateAttempts, req.employee, SHARE_CREATE_RATE_MAX);
      if (retryAfter) {
        sendJson(res, 429, { error: "创建分享过于频繁，请稍后重试" }, { "Retry-After": String(retryAfter) });
        return;
      }
      const payload = await readJson(req, SHARE_MAX_BYTES + 64 * 1024);
      const { token, snapshot } = await createShare(payload, req.employee, req.chatModel);
      sendJson(res, 201, {
        token,
        url: `/workspace/chat/?share=${token}`,
        createdAt: snapshot.createdAt,
        expiresAt: snapshot.expiresAt,
      });
      return;
    }
    const artifactMatch = /^\/api\/artifacts\/([0-9a-f-]{36})$/i.exec(pathname);
    if ((req.method === "GET" || req.method === "HEAD") && artifactMatch) {
      await handleArtifactDownload(req, res, artifactMatch[1]);
      return;
    }
    if (req.method === "POST" && pathname === "/api/chat") {
      if (activeChats >= MAX_ACTIVE_CHATS) {
        sendJson(res, 429, { error: "当前请求较多，请稍后重试" }, { "Retry-After": "5" });
        return;
      }
      activeChats += 1;
      try {
        await handleChat(req, res);
      } finally {
        activeChats -= 1;
      }
      return;
    }
    if (req.method === "POST" && pathname === "/api/images") {
      await handleImages(req, res);
      return;
    }
    if (req.method === "POST" && pathname === "/api/transcribe") {
      await handleTranscribe(req, res);
      return;
    }
    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "接口不存在" });
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      serveStatic(req, res, pathname);
      return;
    }
    sendJson(res, 405, { error: "方法不允许" }, { Allow: "GET, HEAD, POST" });
  } catch (cause) {
    console.error(JSON.stringify({
      event: "request_failure",
      requestId,
      method: req.method,
      error: cause?.name || "Error",
      durationMs: Date.now() - requestStartedAt,
    }));
    if (!res.headersSent) {
      const timedOut = cause?.name === "AbortError";
      const upstreamNetworkError = ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"].includes(cause?.code);
      sendJson(res, timedOut ? 504 : (cause?.status || (upstreamNetworkError ? 502 : 500)), {
        error: timedOut
          ? "请求超时"
          : (upstreamNetworkError ? "上游服务暂时不可用，请稍后重试" : (cause?.message || "服务器内部错误")),
      }, cause?.retryAfter ? { "Retry-After": String(cause.retryAfter) } : {});
    } else if (!res.writableEnded) {
      if (pathname === "/api/chat") writeStreamError(res, "上游响应中断，请重试");
      res.end();
    }
  }
});

server.requestTimeout = 11 * 60_000;
server.headersTimeout = 65_000;
await ensureShareDirectory();
await withShareMutation(() => inspectShareStore());
const shareCleanupTimer = setInterval(() => {
  void withShareMutation(() => inspectShareStore()).catch((cause) => {
    console.error("Share cleanup failed:", cause?.message || cause);
  });
}, SHARE_CLEANUP_INTERVAL_MS);
shareCleanupTimer.unref?.();
server.listen(PORT, HOST, () => console.log(`Team chat listening on http://${HOST}:${server.address().port}`));

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; draining active requests.`);
  server.close((cause) => {
    if (cause) console.error("Server shutdown failed:", cause.message || cause);
    process.exit(cause ? 1 : 0);
  });
  const forceTimer = setTimeout(() => {
    console.error("Server drain timed out; closing remaining connections.");
    server.closeAllConnections?.();
    process.exit(1);
  }, 30_000);
  forceTimer.unref?.();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
