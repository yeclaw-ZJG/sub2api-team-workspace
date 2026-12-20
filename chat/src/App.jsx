import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { CHAT_BASE, employeeId, modelName } from "../workspace.js";
import { apiClient, listenForModel, selection, themeKey } from "./portal.js";
import { contextFromCheckpoint } from "./conversation-context.js";
import { renderMarkdown } from "./markdown.js";
import {
  ArrowUp,
  Check,
  Copy,
  Download,
  File,
  FileDown,
  FileText,
  Image as ImageIcon,
  LoaderCircle,
  Menu,
  Moon,
  Paperclip,
  PanelLeftClose,
  PanelLeftOpen,
  PictureInPicture2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Share,
  Sparkles,
  Square,
  Sun,
  ThumbsDown,
  ThumbsUp,
  X,
} from "lucide-react";

const Workspace = createContext(null);

const QUICK_ACTIONS = [
  { label: "生成图片", prompt: "", image: true, Icon: ImageIcon },
  { label: "撰写或编辑", prompt: "帮我撰写或编辑：", Icon: Pencil },
  { label: "查找资料", prompt: "", search: true, Icon: Search },
];

const MAX_ATTACHMENTS = 10;
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const MAX_CONVERSATION_FILES = 20 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 180_000;
const MIN_COMPACTION_STATUS_MS = 600;
const STREAM_RENDER_INTERVAL_MS = 50;
const CHAT_IDLE_TIMEOUT_MS = 180_000;
const IMAGE_IDLE_TIMEOUT_MS = 9 * 60_000;
const ASSISTANT_PHASES = new Set(["commentary", "final_answer"]);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml",
  "html", "css", "js", "jsx", "ts", "tsx", "py", "java", "c", "cpp", "h", "hpp",
  "go", "rs", "rb", "php", "swift", "kt", "kts", "sql", "sh", "ps1", "log", "ini",
  "toml", "env", "tex", "rtf",
]);
const DOCUMENT_EXTENSIONS = new Set([
  ...TEXT_EXTENSIONS,
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
]);
const MIME_BY_EXTENSION = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
};
const FILE_ACCEPT = [
  "image/png", "image/jpeg", "image/webp", "image/gif",
  ...Array.from(DOCUMENT_EXTENSIONS, (extension) => `.${extension}`),
].join(",");

const uid = () => crypto.randomUUID();

function getInitialTheme(userId) {
  try {
    const saved = window.localStorage.getItem(themeKey(userId));
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // Browser privacy settings can disable persistent UI preferences.
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

async function copyTextToClipboard(value) {
  if (navigator.clipboard?.writeText) {
    let timeout;
    try {
      await Promise.race([
        navigator.clipboard.writeText(value),
        new Promise((_, reject) => {
          timeout = window.setTimeout(() => reject(new Error("clipboard-timeout")), 1500);
        }),
      ]);
      return true;
    } catch {
      // Fall through to the legacy path when permission is denied or the API stalls.
    } finally {
      window.clearTimeout(timeout);
    }
  }

  const input = document.createElement("textarea");
  input.value = value;
  input.readOnly = true;
  input.setAttribute("aria-hidden", "true");
  input.style.position = "fixed";
  input.style.left = "-9999px";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.focus();
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  return copied;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clientErrorMessage(cause, fallback) {
  const message = String(cause?.message || "");
  if (cause?.name === "TypeError" || /failed to fetch|networkerror|load failed/i.test(message)) {
    return navigator.onLine === false ? "网络连接已断开，请恢复网络后重试" : "网络连接失败，请稍后重试";
  }
  return message || fallback;
}

function Logo({ size = 30 }) {
  return (
    <img className="logo-mark" src={CHAT_BASE + "team.svg"} width={size} height={size} alt="" aria-hidden="true" />
  );
}

function Markdown({ children, streaming = false, allowImages = true }) {
  const ref = useRef(null);
  const html = useMemo(
    () => DOMPurify.sanitize(renderMarkdown(children || ""), {
      USE_PROFILES: { html: true, mathMl: true, svg: true, svgFilters: true },
      ...(allowImages ? {} : { FORBID_TAGS: ["img", "picture", "source"] }),
    }),
    [allowImages, children],
  );

  useEffect(() => {
    const root = ref.current;
    if (!root) return undefined;

    root.querySelectorAll("a[href]").forEach((link) => {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    });

    root.querySelectorAll("img").forEach((image) => {
      image.loading = "lazy";
      image.decoding = "async";
      image.referrerPolicy = "no-referrer";
    });

    root.querySelectorAll("table").forEach((table) => {
      if (table.parentElement?.classList.contains("table-scroll")) return;
      const wrapper = document.createElement("div");
      wrapper.className = "table-scroll";
      wrapper.tabIndex = 0;
      wrapper.setAttribute("role", "region");
      wrapper.setAttribute("aria-label", "表格，可横向滚动");
      table.before(wrapper);
      wrapper.append(table);
    });

    root.querySelectorAll('li > input[type="checkbox"]').forEach((checkbox) => {
      checkbox.tabIndex = -1;
      checkbox.closest("li")?.classList.add("task-list-item");
      checkbox.parentElement?.parentElement?.classList.add("contains-task-list");
    });

    const timers = [];
    if (!streaming) root.querySelectorAll("pre").forEach((pre) => {
      const block = pre.querySelector("code");
      if (!block || pre.querySelector(".code-toolbar")) return;
      const toolbar = document.createElement("div");
      toolbar.className = "code-toolbar";
      const language = block.className.match(/language-([\w-]+)/)?.[1];
      if (language) {
        const label = document.createElement("span");
        label.textContent = language;
        toolbar.append(label);
      }
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "code-copy";
      copy.title = "复制代码";
      copy.setAttribute("aria-label", "复制代码");
      copy.textContent = "复制";
      let timer;
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(block.textContent || "");
          copy.textContent = "已复制";
        } catch {
          copy.textContent = "复制失败";
        }
        window.clearTimeout(timer);
        timer = window.setTimeout(() => { copy.textContent = "复制"; }, 1600);
      });
      toolbar.append(copy);
      pre.prepend(toolbar);
      timers.push(() => window.clearTimeout(timer));
      });

    if (!streaming) root.querySelectorAll("pre code").forEach((block) => {
      if (!block.dataset.highlighted) hljs.highlightElement(block);
    });
    return () => timers.forEach((clear) => clear());
  }, [html, streaming]);

  return <div ref={ref} className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

async function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`无法读取 ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function parseFile(file, source = "picker") {
  const extension = file.name.split(".").pop()?.toLowerCase() || "";
  const inferredType = file.type || MIME_BY_EXTENSION[extension] || "";
  const fallbackName = source === "paste" && IMAGE_TYPES.has(inferredType)
    ? `粘贴的图片-${new Date().toISOString().replace(/[:.]/g, "-")}.png`
    : "未命名文件";
  const name = file.name && file.name !== "image.png" ? file.name : fallbackName;
  if (!file.size) throw new Error(`${name} 是空文件`);
  if (file.size > MAX_FILE_SIZE) throw new Error(`${name} 超过 20 MB`);

  if (inferredType.startsWith("image/")) {
    if (!IMAGE_TYPES.has(inferredType)) {
      throw new Error(`${name} 暂不支持，请转换为 PNG、JPG、WEBP 或 GIF`);
    }
    let dataUrl = await readAsDataUrl(file);
    if (dataUrl.startsWith("data:;base64,")) dataUrl = dataUrl.replace("data:;base64,", `data:${inferredType};base64,`);
    return { id: uid(), name, type: inferredType, size: file.size, kind: "image", dataUrl };
  }

  if (DOCUMENT_EXTENSIONS.has(extension)) {
    const type = file.type || MIME_BY_EXTENSION[extension] || "application/octet-stream";
    let dataUrl = await readAsDataUrl(file);
    if (dataUrl.startsWith("data:;base64,")) dataUrl = dataUrl.replace("data:;base64,", `data:${type};base64,`);
    return {
      id: uid(), name, type, size: file.size, kind: "document", dataUrl,
    };
  }

  throw new Error(`暂不支持 ${name}，请上传图片、PDF、Office 或文本文件`);
}

function Sidebar({
  open, collapsed, interactive, title, onClose, onCollapse, onNew, onSelectCurrent,
  theme, onTheme, sidebarRef, closeRef,
}) {
  return (
    <>
      {open && <button type="button" tabIndex={-1} className="sidebar-scrim" aria-label="关闭侧边栏" onClick={onClose} />}
      <aside
        id="app-sidebar"
        ref={sidebarRef}
        className={`sidebar ${open ? "mobile-open" : ""} ${collapsed ? "collapsed" : ""}`}
        aria-label="侧边栏"
        aria-hidden={!interactive}
        inert={!interactive}
      >
        <div className="sidebar-top">
          <div className="sidebar-brand"><Logo size={28} /></div>
          <button type="button" className="icon-button collapse-button" title={collapsed ? "展开侧边栏" : "收起侧边栏"} aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"} aria-expanded={!collapsed} onClick={onCollapse}>
            {collapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
          </button>
          <button ref={closeRef} type="button" className="icon-button mobile-close" title="关闭侧边栏" aria-label="关闭侧边栏" onClick={onClose}><X size={20} /></button>
        </div>
        <button type="button" className={`new-chat-button ${title ? "" : "active"}`} onClick={onNew} title="新对话">
          <Pencil size={18} /><span>新对话</span>
        </button>
        <div className="chat-history">
          <div className="history-label">最近</div>
          {title && (
            <button type="button" className="history-item active" title={title} aria-current="page" onClick={onSelectCurrent}>
              <span>{title}</span>
            </button>
          )}
        </div>
        <div className="sidebar-bottom">
          <button type="button" className="sidebar-action" onClick={onTheme} title={theme === "dark" ? "浅色模式" : "深色模式"}>
            {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
            <span>{theme === "dark" ? "浅色模式" : "深色模式"}</span>
          </button>
        </div>
      </aside>
    </>
  );
}

function Attachment({ item, removable, onRemove, onPreview }) {
  const previewUrl = item.dataUrl || item.url;
  const typeLabel = item.kind === "image"
    ? "图片"
    : (item.name.split(".").pop()?.toUpperCase() || "文件");
  return (
    <div className={`attachment ${item.kind === "image" ? "image-attachment" : ""}`}>
      {item.kind === "image" && previewUrl ? (
        <button
          className="attachment-image-button"
          type="button"
          title="预览图片"
          onClick={() => onPreview?.({ ...item, dataUrl: previewUrl })}
        >
          <img src={previewUrl} alt={item.name} referrerPolicy="no-referrer" />
        </button>
      ) : (
        <span className="file-icon"><FileText size={19} /></span>
      )}
      <div className="attachment-text">
        <strong>{item.name}</strong>
        <span>{typeLabel}{item.size ? ` · ${formatBytes(item.size)}` : ""}</span>
      </div>
      {removable && (
        <button type="button" className="remove-attachment" aria-label={`移除 ${item.name}`} onClick={() => onRemove(item.id)}><X size={15} /></button>
      )}
    </div>
  );
}

function saveDownload(url, filename) {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  if (url.startsWith("blob:")) window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function ArtifactCard({ artifact }) {
  const { api } = useContext(Workspace);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const response = await api("artifacts/" + encodeURIComponent(artifact.token));
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || "文件下载失败，请重试");
      }
      saveDownload(URL.createObjectURL(await response.blob()), artifact.filename);
    } catch (cause) {
      setError(clientErrorMessage(cause, "文件下载失败，请重试"));
    } finally {
      setPending(false);
    }
  }
  return (
    <button type="button" className="artifact-card" onClick={download} disabled={pending}>
      <span className="artifact-icon"><FileDown size={21} /></span>
      <span className="artifact-copy">
        <strong>{artifact.filename}</strong>
        {error ? <small role="alert">{error}</small> :
          <small>{artifact.mimeType?.split(";")[0] || "文件"}{artifact.size ? " · " + formatBytes(artifact.size) : ""}</small>}
      </span>
      {pending ? <LoaderCircle className="spin-icon" size={18} /> : <Download size={18} />}
    </button>
  );
}

function ToolStatus({ status, startedAt }) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!startedAt) return undefined;
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  const label = status === "searching"
    ? "正在搜索网页"
    : status === "reading"
      ? "正在整理结果"
      : status === "compacting"
        ? "正在压缩上下文"
      : status === "imaging"
        ? "正在创建图片"
      : status === "working"
        ? "正在生成文件"
        : "正在思考";
  return (
    <div className="tool-status" role="status" aria-live="polite">
      {status === "searching" ? <Search size={16} /> : <Sparkles size={16} />}
      <span>{label}{elapsed >= 8 && <span aria-hidden="true"> · {elapsed} 秒</span>}</span>
      <span className="status-pulse"><i /><i /><i /></span>
    </div>
  );
}

function Message({ message, isLast, streaming, onCopy, copiedId, onRegenerate, onDownload, onPreview, onFeedback, feedback, readOnly = false }) {
  if (message.role === "user") {
    return (
      <article className="message-row user-row" aria-label="用户消息">
        <div className="user-message">
          {!!message.attachments?.length && (
            <div className="message-attachments">
              {message.attachments.map((item) => <Attachment key={item.id} item={item} onPreview={onPreview} />)}
            </div>
          )}
          {message.content && <div className="user-text">{message.content}</div>}
        </div>
      </article>
    );
  }

  return (
    <article className="message-row assistant-row" aria-label="团队对话 回复">
      <div className="assistant-content" aria-busy={streaming || undefined}>
        {streaming && <span className="sr-only" role="status">正在生成回复</span>}
        {message.kind === "image" ? (
          <div className="generated-block">
            {message.imageUrl ? (
              <div className="generated-image-wrap">
                <button
                  type="button"
                  className="generated-image-button"
                  aria-label="查看生成的图片"
                  onClick={() => onPreview?.({ name: message.prompt || "生成的图片", dataUrl: message.imageUrl })}
                >
                  <img className="generated-image" src={message.imageUrl} alt={message.prompt || "生成的图片"} referrerPolicy="no-referrer" />
                </button>
                {!readOnly && <button type="button" className="image-download" title="下载图片" aria-label="下载生成的图片" onClick={() => onDownload(message.imageUrl)}><Download size={18} /></button>}
              </div>
            ) : message.error || message.stopped ? null : (
              <div className="image-skeleton" role="status" aria-live="polite"><Sparkles size={24} /><span>正在创建图片…</span></div>
            )}
            {message.content && <Markdown streaming={streaming} allowImages={!readOnly}>{message.content}</Markdown>}
          </div>
        ) : message.content ? (
          <Markdown streaming={streaming} allowImages={!readOnly}>{message.content}</Markdown>
        ) : message.error || message.stopped ? null : (
          message.status ? <ToolStatus status={message.status} startedAt={message.startedAt} /> : <div className="thinking"><i /><i /><i /></div>
        )}
        {!!message.artifacts?.length && (
          <div className="artifact-list">
            {message.artifacts.map((artifact) => <ArtifactCard key={artifact.token} artifact={artifact} />)}
          </div>
        )}
        {message.content && message.status && <ToolStatus status={message.status} startedAt={message.startedAt} />}
        {message.stopped && !message.error && <div className="message-stopped" role="status">已停止生成</div>}
        {message.error && <div className="message-error" role="alert">{message.error}</div>}
        {!readOnly && !streaming && !message.error && (message.content || message.imageUrl) && (
          <div className="message-actions">
            {message.content && (
              <button type="button" title="复制" aria-label={copiedId === message.id ? "已复制回复" : "复制回复"} onClick={() => onCopy(message)}>
                {copiedId === message.id ? <Check size={16} /> : <Copy size={16} />}
              </button>
            )}
            <button
              type="button"
              title="好回答"
              aria-label="标记为好回答"
              aria-pressed={feedback === "up"}
              style={feedback === "up" ? { color: "var(--accent)" } : undefined}
              onClick={() => onFeedback?.(message.id, feedback === "up" ? "" : "up")}
            >
              <ThumbsUp size={16} />
            </button>
            <button
              type="button"
              title="差回答"
              aria-label="标记为差回答"
              aria-pressed={feedback === "down"}
              style={feedback === "down" ? { color: "var(--danger)" } : undefined}
              onClick={() => onFeedback?.(message.id, feedback === "down" ? "" : "down")}
            >
              <ThumbsDown size={16} />
            </button>
            {isLast && <button type="button" title="重新生成" aria-label="重新生成回复" onClick={onRegenerate}><RefreshCw size={16} /></button>}
          </div>
        )}
        {!streaming && message.error && isLast && (
          <button type="button" className="message-retry" onClick={onRegenerate}>
            <RefreshCw size={15} />重试
          </button>
        )}
      </div>
    </article>
  );
}

function formatShareExpiry(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "分享创建后 24 小时";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function getShareToken() {
  const path = window.location.pathname;
  if (!path.startsWith(CHAT_BASE)) return "";
  const match = path.slice(CHAT_BASE.length).match(/^share\/([^/]+)\/?$/);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return "";
  }
}

function SharedConversation({ token }) {
  const { userId, api } = useContext(Workspace);
  const [share, setShare] = useState(null);
  const [state, setState] = useState("loading");
  const [previewImage, setPreviewImage] = useState(null);
  const lightboxCloseRef = useRef(null);
  const previewTriggerRef = useRef(null);

  function openPreview(item) {
    previewTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPreviewImage(item);
  }

  function closePreview() {
    setPreviewImage(null);
    window.requestAnimationFrame(() => previewTriggerRef.current?.focus());
  }

  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    api(`shares/${encodeURIComponent(token)}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (response.status === 404 || response.status === 410) throw new Error("expired");
          throw new Error(data.error || "load");
        }
        const conversation = data.conversation || data;
        if (!Array.isArray(conversation.messages)) throw new Error("load");
        setShare(conversation);
        setState("ready");
      })
      .catch((cause) => {
        if (cause.name === "AbortError") return;
        setState(cause.message === "expired" ? "expired" : "error");
      });
    return () => controller.abort();
  }, [token, api]);

  useEffect(() => {
    const theme = getInitialTheme(userId);
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#212121" : "#ffffff");
  }, [userId]);

  useEffect(() => {
    document.title = state === "ready" && share?.title ? `${share.title} - 团队对话` : "团队对话 共享对话";
    return () => { document.title = "团队对话"; };
  }, [share?.title, state]);

  useEffect(() => {
    if (state !== "ready" || !share?.expiresAt) return undefined;
    const remaining = Date.parse(share.expiresAt) - Date.now();
    if (remaining <= 0) {
      setPreviewImage(null);
      setShare(null);
      setState("expired");
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setPreviewImage(null);
      setShare(null);
      setState("expired");
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [share?.expiresAt, state]);

  useEffect(() => {
    if (!previewImage) return undefined;
    const keepFocusInDialog = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePreview();
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        lightboxCloseRef.current?.focus();
      }
    };
    window.requestAnimationFrame(() => lightboxCloseRef.current?.focus());
    window.addEventListener("keydown", keepFocusInDialog);
    return () => window.removeEventListener("keydown", keepFocusInDialog);
  }, [previewImage]);

  if (state !== "ready") {
    const expired = state === "expired";
    return (
      <main className="shared-status-page">
        <Logo size={42} />
        {state === "loading" ? (
          <><h1>正在打开分享对话</h1><p role="status">正在加载…</p></>
        ) : (
          <>
            <h1>{expired ? "这个分享链接已失效" : "暂时无法打开分享对话"}</h1>
            <p role="alert">{expired ? "分享链接仅保留 24 小时，到期后会自动销毁。" : "请检查网络连接后刷新页面重试。"}</p>
          </>
        )}
      </main>
    );
  }

  const messages = share.messages || [];
  return (
    <div className="shared-page">
      <header className="shared-header" inert={previewImage ? true : undefined}>
        <a className="shared-brand" href={CHAT_BASE} aria-label="打开 团队对话"><Logo size={26} /><strong>团队对话</strong></a>
        <span className="shared-badge">共享对话</span>
      </header>
      <main className="shared-main" inert={previewImage ? true : undefined}>
        <div className="shared-intro">
          <h1>{share.title || "团队对话 对话"}</h1>
          <p>只读分享 · 将于 {formatShareExpiry(share.expiresAt)} 到期</p>
        </div>
        <section className="messages shared-messages" aria-label="共享的对话内容">
          {messages.map((message, index) => (
            <Message
              key={message.id || `${message.role}-${index}`}
              message={message}
              isLast={false}
              streaming={false}
              onPreview={openPreview}
              readOnly
            />
          ))}
        </section>
      </main>
      <footer className="shared-footer" inert={previewImage ? true : undefined}>此链接将在到期后自动销毁</footer>
      {previewImage && (
        <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={previewImage.name || "图片预览"}>
          <button type="button" tabIndex={-1} className="lightbox-backdrop" aria-label="关闭图片预览" onClick={closePreview} />
          <div className="lightbox-content">
            <img src={previewImage.dataUrl} alt={previewImage.name || "图片预览"} referrerPolicy="no-referrer" />
            <div className="lightbox-caption">{previewImage.name || "图片预览"}</div>
            <button ref={lightboxCloseRef} type="button" className="lightbox-close" aria-label="关闭图片预览" onClick={closePreview}><X size={20} /></button>
          </div>
        </div>
      )}
    </div>
  );
}

function Composer({
  draft, setDraft, attachments, setAttachments, imageMode, setImageMode,
  webSearchMode, setWebSearchMode, busy, onSend, onStop, error, setError, centered = false,
  attachmentBudgetUsed = 0, onPreview, onResize, attachmentGenerationRef, online = true,
}) {
  const areaRef = useRef(null);
  const fileInput = useRef(null);
  const textarea = useRef(null);
  const menuRef = useRef(null);
  const toolButton = useRef(null);
  const attachmentsRef = useRef(attachments);
  const processingRef = useRef(false);
  const dragDepth = useRef(0);
  const [toolMenu, setToolMenu] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [processingLabel, setProcessingLabel] = useState("");
  const [dragActive, setDragActive] = useState(false);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "0px";
    element.style.height = `${Math.min(element.scrollHeight, 176)}px`;
  }, [draft]);

  useEffect(() => {
    if (!toolMenu) return undefined;
    const close = (event) => {
      if (!menuRef.current?.contains(event.target)) setToolMenu(false);
    };
    const escape = (event) => {
      if (event.key !== "Escape") return;
      setToolMenu(false);
      toolButton.current?.focus();
    };
    const focus = (event) => {
      if (!menuRef.current?.contains(event.target)) setToolMenu(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    document.addEventListener("focusin", focus);
    window.requestAnimationFrame(() => menuRef.current?.querySelector('[role="menuitem"]')?.focus());
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
      document.removeEventListener("focusin", focus);
    };
  }, [toolMenu]);

  useEffect(() => {
    if (busy) setToolMenu(false);
  }, [busy]);

  useEffect(() => {
    if (centered || !areaRef.current || typeof ResizeObserver === "undefined") return undefined;
    const update = () => {
      const height = Math.ceil(areaRef.current?.getBoundingClientRect().height || 0);
      document.documentElement.style.setProperty("--composer-height", `${height}px`);
      onResize?.();
    };
    const observer = new ResizeObserver(update);
    observer.observe(areaRef.current);
    update();
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--composer-height");
    };
  }, [centered, onResize]);

  useEffect(() => {
    const carriesFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
    const enter = (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragActive(true);
    };
    const over = (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const leave = (event) => {
      if (!carriesFiles(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragActive(false);
    };
    const drop = (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragActive(false);
      void ingestFiles(Array.from(event.dataTransfer?.files || []), "drop");
    };
    document.addEventListener("dragenter", enter);
    document.addEventListener("dragover", over);
    document.addEventListener("dragleave", leave);
    document.addEventListener("drop", drop);
    return () => {
      document.removeEventListener("dragenter", enter);
      document.removeEventListener("dragover", over);
      document.removeEventListener("dragleave", leave);
      document.removeEventListener("drop", drop);
    };
  }, [busy, attachmentBudgetUsed]);

  async function ingestFiles(files, source) {
    if (!files.length) return;
    const attachmentGeneration = attachmentGenerationRef.current;
    if (busy) {
      setError("请等待当前回复结束后再添加文件");
      return;
    }
    if (processingRef.current) {
      setError("正在处理上一批文件，请稍候");
      return;
    }
    const current = attachmentsRef.current;
    const room = Math.max(0, MAX_ATTACHMENTS - current.length);
    if (!room) {
      setError("每条消息最多添加 10 个文件");
      return;
    }
    const candidates = [];
    const preflightProblems = [];
    let remainingBytes = Math.max(
      0,
      MAX_CONVERSATION_FILES
        - attachmentBudgetUsed
        - current.reduce((sum, item) => sum + (item.size || 0), 0),
    );
    files.slice(0, room).forEach((file) => {
      if (file.size > remainingBytes) {
        preflightProblems.push(`${file.name || "文件"} 会使当前对话附件超过 20 MB`);
        return;
      }
      remainingBytes -= file.size || 0;
      candidates.push(file);
    });
    if (!candidates.length) {
      setError(preflightProblems.slice(0, 3).join("；") || "没有可添加的文件");
      return;
    }
    processingRef.current = true;
    setProcessing(true);
    setProcessingLabel(`正在读取 ${candidates.length} 个文件`);
    setError("");
    try {
      const results = await Promise.allSettled(candidates.map((file) => parseFile(file, source)));
      if (attachmentGeneration !== attachmentGenerationRef.current) return;
      const accepted = [];
      const problems = [...preflightProblems];
      let usedBytes = attachmentBudgetUsed + current.reduce((sum, item) => sum + (item.size || 0), 0);
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          problems.push(result.reason?.message || `${candidates[index].name} 处理失败`);
          return;
        }
        if (usedBytes + result.value.size > MAX_CONVERSATION_FILES) {
          problems.push(`${result.value.name} 会使当前对话附件超过 20 MB`);
          return;
        }
        usedBytes += result.value.size;
        accepted.push(result.value);
      });
      if (files.length > room) problems.push("每条消息最多添加 10 个文件，多余文件未添加");
      if (accepted.length) {
        const next = [...current, ...accepted];
        attachmentsRef.current = next;
        setAttachments(next);
      }
      if (problems.length) setError(problems.slice(0, 3).join("；"));
    } finally {
      processingRef.current = false;
      setProcessing(false);
      setProcessingLabel("");
    }
  }

  function addFiles(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    void ingestFiles(files, "picker");
  }

  function paste(event) {
    const files = Array.from(event.clipboardData?.items || [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain") || "";
    if (text) setDraft((current) => current + text);
    void ingestFiles(files, "paste");
  }

  function keyDown(event) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      if (busy) return;
      event.preventDefault();
      if (ready) onSend();
    }
  }

  function menuKeyDown(event) {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const items = Array.from(event.currentTarget.querySelectorAll('[role="menuitem"]'));
    const index = items.indexOf(document.activeElement);
    const next = event.key === "ArrowDown"
      ? (index + 1) % items.length
      : (index - 1 + items.length) % items.length;
    event.preventDefault();
    items[next]?.focus();
  }

  const ready = (draft.trim() || attachments.length) && !processing && online;

  return (
    <div ref={areaRef} className={`composer-area ${centered ? "centered" : ""}`}>
      {dragActive && (
        <div className="drop-overlay" role="status">
          <PictureInPicture2 size={28} />
          <strong>松开即可添加文件</strong>
          <span>支持图片、PDF、Office 和文本文件</span>
        </div>
      )}
      <div className="composer-shell">
        {!!attachments.length && (
          <div className="composer-attachments">
            {attachments.map((item) => (
              <Attachment
                key={item.id}
                item={item}
                removable
                onPreview={onPreview}
                onRemove={(id) => {
                  const next = attachmentsRef.current.filter((item) => item.id !== id);
                  attachmentsRef.current = next;
                  setAttachments(next);
                }}
              />
            ))}
          </div>
        )}
        {processing && (
          <div className="composer-processing" role="status" aria-live="polite">
            <LoaderCircle size={15} />{processingLabel}
          </div>
        )}
        {imageMode && (
          <button type="button" className="active-tool" disabled={busy} onClick={() => setImageMode(false)}>
            <ImageIcon size={16} />创建图片<X size={14} />
          </button>
        )}
        {webSearchMode && (
          <button type="button" className="active-tool" disabled={busy} onClick={() => setWebSearchMode(false)}>
            <Search size={16} />网页搜索<X size={14} />
          </button>
        )}
        <div className="composer-input-row">
          <div className="composer-tools">
            <div className="tool-menu-wrap" ref={menuRef}>
              <button ref={toolButton} type="button" className="round-tool-button" aria-label="添加照片和文件" aria-haspopup="menu" aria-expanded={toolMenu} disabled={busy || processing} onClick={() => setToolMenu((value) => !value)}><Plus size={20} /></button>
              {toolMenu && (
                <div className="tool-menu" role="menu" onKeyDown={menuKeyDown}>
                  <button type="button" role="menuitem" onClick={() => { fileInput.current?.click(); setToolMenu(false); }}>
                    <Paperclip size={19} />
                    <span className="tool-option-copy"><strong>添加照片和文件</strong><small>从电脑上传</small></span>
                  </button>
                  <button type="button" role="menuitem" onClick={() => { setImageMode(true); setWebSearchMode(false); setToolMenu(false); textarea.current?.focus(); }}>
                    <ImageIcon size={19} />
                    <span className="tool-option-copy"><strong>创建图片</strong><small>可视化呈现任何内容</small></span>
                  </button>
                  <button type="button" role="menuitem" onClick={() => { setWebSearchMode(true); setImageMode(false); setToolMenu(false); textarea.current?.focus(); }}>
                    <Search size={19} />
                    <span className="tool-option-copy"><strong>网页搜索</strong><small>查找实时新闻和信息</small></span>
                  </button>
                </div>
              )}
            </div>
            <input
              ref={fileInput}
              hidden
              type="file"
              multiple
              accept={FILE_ACCEPT}
              disabled={busy || processing}
              onChange={addFiles}
            />
          </div>
          <textarea
            ref={textarea}
            rows={1}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={keyDown}
            onPaste={paste}
            placeholder={imageMode ? "描述你想创建的图片" : "有问题，尽管问"}
            aria-label="消息"
          />
          {busy ? (
            <button type="button" className="send-button" aria-label="停止生成" onClick={onStop}><Square size={14} fill="currentColor" /></button>
          ) : (
            <button type="button" className="send-button" aria-label="发送消息" disabled={!ready} onClick={onSend}><ArrowUp size={20} />
            </button>
          )}
        </div>
      </div>
      {error && (
        <div className="composer-error" role="alert">
          <span>{error}</span>
          <button type="button" aria-label="关闭错误提示" onClick={() => setError("")}><X size={13} /></button>
        </div>
      )}
      {!centered && <div className="disclaimer">团队对话 可能会犯错。请核查重要信息。</div>}
    </div>
  );
}

function ChatApp() {
  const { userId, api, initialModel } = useContext(Workspace);
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState([]);
  const [model, setModel] = useState(() => selection().model || initialModel);
  useEffect(() => listenForModel(setModel), []);
  const [imageMode, setImageMode] = useState(false);
  const [webSearchMode, setWebSearchMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState("");
  const [shared, setShared] = useState(false);
  const [sharing, setSharing] = useState(false);
  const sharingRef = useRef(false);
  const [feedback, setFeedback] = useState({});
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [isMobile, setIsMobile] = useState(() => window.matchMedia?.("(max-width: 760px)").matches || false);
  const [theme, setTheme] = useState(() => getInitialTheme(userId));
  const [previewImage, setPreviewImage] = useState(null);
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const attachmentGenerationRef = useRef(0);
  const compactionRef = useRef(null);
  const lastTurnStartRef = useRef(null);
  const conversationEpochRef = useRef(0);
  const abortRef = useRef(null);
  const stopRequestedRef = useRef(false);
  const sidebarRef = useRef(null);
  const sidebarToggleRef = useRef(null);
  const sidebarCloseRef = useRef(null);
  const desktopExpandRef = useRef(null);
  const previewTriggerRef = useRef(null);
  const lightboxCloseRef = useRef(null);
  const conversationRef = useRef(null);
  const bottomRef = useRef(null);
  const shouldFollowRef = useRef(true);
  const forceScrollRef = useRef(false);

  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const media = window.matchMedia?.("(max-width: 760px)");
    if (!media) return undefined;
    const update = () => setIsMobile(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#212121" : "#ffffff");
    try {
      window.localStorage.setItem(themeKey(userId), theme);
    } catch {
      // The selected theme still applies for the current page.
    }
  }, [theme, userId]);

  useEffect(() => {
    if (!sidebarOpen || !isMobile) return undefined;
    const focusables = () => Array.from(sidebarRef.current?.querySelectorAll("button:not([disabled]), [href], input, textarea, select") || [])
      .filter((element) => element.getClientRects().length > 0 && window.getComputedStyle(element).visibility !== "hidden");
    const focusFirst = () => sidebarCloseRef.current?.focus();
    const keydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setSidebarOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.requestAnimationFrame(focusFirst);
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("keydown", keydown);
      window.requestAnimationFrame(() => sidebarToggleRef.current?.focus());
    };
  }, [isMobile, sidebarOpen]);

  function openPreview(item) {
    previewTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPreviewImage(item);
  }

  function closePreview() {
    setPreviewImage(null);
    window.requestAnimationFrame(() => previewTriggerRef.current?.focus());
  }

  useEffect(() => {
    if (!previewImage) return undefined;
    const focusables = () => [lightboxCloseRef.current, document.querySelector(".lightbox-backdrop")].filter(Boolean);
    const keydown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePreview();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length < 2) return;
      const index = items.indexOf(document.activeElement);
      const next = event.shiftKey ? (index - 1 + items.length) % items.length : (index + 1) % items.length;
      if (index < 0 || index === (event.shiftKey ? 0 : items.length - 1)) {
        event.preventDefault();
        items[next].focus();
      }
    };
    window.requestAnimationFrame(() => lightboxCloseRef.current?.focus());
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [previewImage]);

  useEffect(() => {
    if (!messages.length) {
      shouldFollowRef.current = true;
      forceScrollRef.current = false;
      return;
    }
    if (!forceScrollRef.current && !shouldFollowRef.current) return;
    const smooth = forceScrollRef.current && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const conversation = conversationRef.current;
    conversation?.scrollTo({ top: conversation.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    forceScrollRef.current = false;
    shouldFollowRef.current = true;
  }, [messages]);

  function handleConversationScroll(event) {
    const element = event.currentTarget;
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    shouldFollowRef.current = distanceFromBottom <= 160;
  }

  const handleComposerResize = useCallback(() => {
    if (!shouldFollowRef.current) return;
    window.requestAnimationFrame(() => {
      const conversation = conversationRef.current;
      conversation?.scrollTo({ top: conversation.scrollHeight, behavior: "auto" });
    });
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return undefined;
    const keepLatestVisible = () => {
      if (!shouldFollowRef.current) return;
      window.requestAnimationFrame(() => {
        const conversation = conversationRef.current;
        conversation?.scrollTo({ top: conversation.scrollHeight, behavior: "auto" });
      });
    };
    viewport.addEventListener("resize", keepLatestVisible);
    return () => viewport.removeEventListener("resize", keepLatestVisible);
  }, []);

  const hadMessagesRef = useRef(false);
  useEffect(() => {
    const hadMessages = hadMessagesRef.current;
    hadMessagesRef.current = messages.length > 0;
    if (hadMessages || !messages.length) return;
    window.requestAnimationFrame(() => document.querySelector(".composer-area:not(.centered) textarea")?.focus());
  }, [messages.length]);

  const title = useMemo(() => {
    const first = messages.find((message) => message.role === "user");
    const text = first?.content?.trim();
    return text ? text.slice(0, 34) : (first?.attachments?.[0]?.name || "");
  }, [messages]);
  const attachmentBudgetUsed = useMemo(
    () => messages.reduce((total, message) => total + (message.attachments || []).reduce((sum, item) => sum + (item.size || 0), 0), 0),
    [messages],
  );

  function resetChat() {
    conversationEpochRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    compactionRef.current = null;
    lastTurnStartRef.current = null;
    attachmentGenerationRef.current += 1;
    setMessages([]);
    setDraft("");
    setAttachments([]);
    setBusy(false);
    setImageMode(false);
    setWebSearchMode(false);
    setFeedback({});
    setShared(false);
    setError("");
    setSidebarOpen(false);
    setPreviewImage(null);
    shouldFollowRef.current = true;
    forceScrollRef.current = false;
  }

  function stopGeneration() {
    if (!abortRef.current) return;
    stopRequestedRef.current = true;
    abortRef.current.abort();
  }

  function toggleSidebarCollapsed() {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    window.requestAnimationFrame(() => {
      if (next) desktopExpandRef.current?.focus();
      else sidebarRef.current?.querySelector(".collapse-button")?.focus();
    });
  }

  function appendAssistant(id, patch) {
    setMessages((current) => current.map((message) => message.id === id ? { ...message, ...patch } : message));
  }

  function appendArtifact(id, artifact) {
    setMessages((current) => current.map((message) => {
      if (message.id !== id) return message;
      const artifacts = [...(message.artifacts || [])];
      if (!artifacts.some((item) => item.token === artifact.token)) artifacts.push(artifact);
      return { ...message, artifacts };
    }));
  }

  async function streamChat(context, assistantId, forceWebSearch = false, requestState = {}) {
    const requestModel = requestState.model || contextScope();
    const requestCheckpoint = Object.hasOwn(requestState, "checkpoint")
      ? requestState.checkpoint
      : compactionRef.current;
    const requestEpoch = Number.isSafeInteger(requestState.epoch)
      ? requestState.epoch
      : conversationEpochRef.current;
    let requestContext = contextFromCheckpoint(context, requestCheckpoint, requestModel);
    const controller = new AbortController();
    abortRef.current = controller;
    stopRequestedRef.current = false;
    setBusy(true);
    let text = "";
    let artifactCount = 0;
    let imageCount = 0;
    let imageNote = "";
    let assistantPhase = "final_answer";
    let idleTimer;
    let idleTimedOut = false;
    let pendingText = false;
    let pendingCompaction = null;
    let receivedDone = false;
    let compactingStartedAt = 0;
    let compactingLockUntil = 0;
    let compactingTimer = 0;
    let statusVersion = 0;
    let textTimer = 0;
    let streamFailure = "";
    let idleTimeoutMs = CHAT_IDLE_TIMEOUT_MS;
    const assistantContent = () => [text, imageNote].filter(Boolean).join("\n\n");
    const flushText = () => {
      textTimer = 0;
      if (!pendingText) return;
      pendingText = false;
      const patch = { content: assistantContent() };
      if (Date.now() >= compactingLockUntil) patch.status = "";
      appendAssistant(assistantId, patch);
    };
    const queueText = () => {
      pendingText = true;
      if (!textTimer) textTimer = window.setTimeout(flushText, STREAM_RENDER_INTERVAL_MS);
    };
    const flushPendingText = () => {
      if (textTimer) window.clearTimeout(textTimer);
      textTimer = 0;
      flushText();
    };
    const resetIdleTimer = () => {
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        idleTimedOut = true;
        controller.abort();
      }, idleTimeoutMs);
    };
    const showStatus = (status) => {
      idleTimeoutMs = status === "imaging" ? IMAGE_IDLE_TIMEOUT_MS : CHAT_IDLE_TIMEOUT_MS;
      resetIdleTimer();
      const version = ++statusVersion;
      window.clearTimeout(compactingTimer);
      compactingTimer = 0;
      if (status === "compacting") {
        compactingStartedAt = Date.now();
        compactingLockUntil = compactingStartedAt + MIN_COMPACTION_STATUS_MS;
        appendAssistant(assistantId, { status });
        return;
      }
      if (status === "thinking" && compactingLockUntil) {
        const remaining = compactingLockUntil - Date.now();
        if (remaining > 0) {
          compactingTimer = window.setTimeout(() => {
            compactingTimer = 0;
            compactingStartedAt = 0;
            compactingLockUntil = 0;
            if (version === statusVersion) appendAssistant(assistantId, { status: text ? "" : status });
          }, remaining);
          return;
        }
      }
      compactingStartedAt = 0;
      compactingLockUntil = 0;
      appendAssistant(assistantId, { status });
    };
    const clearPendingStatus = () => {
      const version = ++statusVersion;
      window.clearTimeout(compactingTimer);
      compactingTimer = 0;
      const remaining = compactingLockUntil - Date.now();
      if (remaining > 0) {
        compactingTimer = window.setTimeout(() => {
          compactingTimer = 0;
          compactingStartedAt = 0;
          compactingLockUntil = 0;
          if (version === statusVersion) appendAssistant(assistantId, { status: "" });
        }, remaining);
        return true;
      }
      compactingStartedAt = 0;
      compactingLockUntil = 0;
      appendAssistant(assistantId, { status: "" });
      return false;
    };
    try {
      resetIdleTimer();
      const requestChat = (candidate) => api("chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: candidate.messages,
          separateImageRequest: true,
          webSearch: forceWebSearch,
          ...(candidate.compaction ? { compaction: candidate.compaction } : {}),
        }),
        signal: controller.signal,
      });
      let response = await requestChat(requestContext);
      if (!response.ok && requestContext.compaction) {
        const detail = await response.json().catch(() => ({}));
        if (detail.resetCompaction === true) {
          if (compactionRef.current === requestCheckpoint) compactionRef.current = null;
          if (lastTurnStartRef.current?.checkpoint === requestCheckpoint) {
            lastTurnStartRef.current = { ...lastTurnStartRef.current, checkpoint: null };
          }
          requestContext = { messages: context, compaction: null };
          response = await requestChat(requestContext);
        } else {
          throw new Error(detail.error || `请求失败 (${response.status})`);
        }
      }
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || `请求失败 (${response.status})`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          resetIdleTimer();
          if (data === "[DONE]") {
            receivedDone = true;
            continue;
          }
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          if (event.type === "status") {
            showStatus(event.status);
            continue;
          }
          if (event.type === "stream_error") {
            streamFailure = String(event.error || "上游响应中断，请重试");
            continue;
          }
          if (event.type === "assistant_phase" && ASSISTANT_PHASES.has(event.phase)) {
            assistantPhase = event.phase;
            appendAssistant(assistantId, { phase: assistantPhase });
            continue;
          }
          if (event.type === "artifact" && event.artifact) {
            artifactCount += 1;
            appendArtifact(assistantId, event.artifact);
            continue;
          }
          if (event.type === "compaction" && event.item?.type === "compaction") {
            pendingCompaction = {
              item: event.item,
              through: event.through === "assistant" ? "assistant" : "user",
            };
            continue;
          }
          if (event.type === "image_request" && event.prompt && !imageCount) {
            showStatus("imaging");
            const refs = context.findLast((message) => message.role === "user")?.attachments || [];
            const result = await requestImage(event.prompt, refs.filter((item) => item.kind === "image"), controller.signal);
            event = { type: "image", ...result, prompt: event.prompt };
          }
          const eventImage = event.type === "image" ? (event.image || event.imageUrl) : "";
          if (typeof eventImage === "string" && eventImage) {
            clearPendingStatus();
            flushPendingText();
            imageCount += 1;
            imageNote = event.revisedPrompt
              ? `**优化后的描述：** ${String(event.revisedPrompt)}`
              : "";
            appendAssistant(assistantId, {
              kind: "image",
              imageUrl: eventImage,
              prompt: event.prompt || "生成的图片",
              content: assistantContent(),
              status: "",
              toolGenerated: true,
            });
            continue;
          }
          const delta = event.choices?.[0]?.delta?.content;
          if (delta) clearPendingStatus();
          if (typeof delta === "string") text += delta;
          else if (Array.isArray(delta)) text += delta.map((item) => item.text || "").join("");
          if (delta) queueText();
        }
      }
      flushPendingText();
      if (streamFailure) throw new Error(streamFailure);
      if (!receivedDone) throw new Error("连接意外中断，回复可能不完整，请重试");
      if (!text && !artifactCount && !imageCount) throw new Error("模型没有返回内容");
      appendAssistant(assistantId, { phase: assistantPhase });
      if (receivedDone && pendingCompaction && requestEpoch === conversationEpochRef.current) {
        const throughMessageId = pendingCompaction.through === "assistant"
          ? assistantId
          : context.at(-1)?.id;
        if (throughMessageId) {
          compactionRef.current = {
            model: requestModel,
            item: pendingCompaction.item,
            throughMessageId,
          };
        }
      }
    } catch (cause) {
      flushPendingText();
      if (cause.name === "AbortError") {
        if (idleTimedOut) appendAssistant(assistantId, { error: "响应超时，请重试", status: "" });
        else if (stopRequestedRef.current) appendAssistant(assistantId, { content: assistantContent(), status: "", stopped: true });
        else if (!text && !imageCount) appendAssistant(assistantId, { content: "已停止生成。" });
      } else {
        appendAssistant(assistantId, { error: clientErrorMessage(cause, "生成回复失败"), status: "" });
      }
    } finally {
      window.clearTimeout(idleTimer);
      clearPendingStatus();
      flushPendingText();
      if (abortRef.current === controller) {
        setBusy(false);
        abortRef.current = null;
      }
    }
  }

  async function requestImage(prompt, refs, signal) {
    const response = await api("images", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, images: refs.map(({ name, type, dataUrl }) => ({ name, type, dataUrl })) }),
      signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || (response.status === 504 ? "图片生成超时，请重试" : "图片生成失败 (" + response.status + ")"));
    }
    return data;
  }

  async function createImage(prompt, refs, assistantId) {
    const controller = new AbortController();
    abortRef.current = controller;
    stopRequestedRef.current = false;
    setBusy(true);
    try {
      const data = await requestImage(prompt, refs, controller.signal);
      appendAssistant(assistantId, { imageUrl: data.image, content: data.revisedPrompt ? `**优化后的描述：** ${data.revisedPrompt}` : "" });
    } catch (cause) {
      if (cause.name === "AbortError") {
        appendAssistant(assistantId, { error: "", stopped: true });
      }
      else appendAssistant(assistantId, { error: clientErrorMessage(cause, "图片生成失败") });
    } finally {
      if (abortRef.current === controller) {
        setBusy(false);
        abortRef.current = null;
      }
    }
  }

  // An opaque compaction checkpoint belongs to a single text Key and model.
  // Switching either keeps the visible history but sends it in full on the next turn.
  function contextScope() {
    const selected = selection();
    return selected.text + "|" + (selected.model || model);
  }

  function send(customText, forceImage = imageMode) {
    if (busy || abortRef.current) return;
    const content = (customText ?? draft).trim();
    if (!content && !attachments.length) return;
    if (content.length > MAX_MESSAGE_CHARS) {
      setError(`单条消息最多 ${MAX_MESSAGE_CHARS.toLocaleString("zh-CN")} 个字符，请缩短后再发送`);
      return;
    }
    if (forceImage) {
      const documentCount = attachments.filter((item) => item.kind !== "image").length;
      const imageCount = attachments.filter((item) => item.kind === "image").length;
      if (documentCount) {
        setError("创建图片模式只支持图片附件，请移除 PDF、Office 或文本文件后再发送");
        return;
      }
      if (imageCount > 1) {
        setError("当前图片编辑一次只支持一张参考图，请移除多余图片后再发送");
        return;
      }
    }
    const userMessage = { id: uid(), role: "user", content, attachments, webSearch: webSearchMode };
    const assistantId = uid();
    const next = [...messages, userMessage];
    const assistant = {
      id: assistantId,
      role: "assistant",
      content: "",
      kind: forceImage ? "image" : "chat",
      prompt: content,
      phase: "final_answer",
      status: forceImage ? "" : "thinking",
      startedAt: Date.now(),
    };
    forceScrollRef.current = true;
    setMessages([...next, assistant]);
    setDraft("");
    setAttachments([]);
    setImageMode(false);
    setError("");
    setWebSearchMode(false);
    if (forceImage) {
      const prompt = content || "请根据参考图片创作一张新的图片";
      createImage(prompt, userMessage.attachments.filter((item) => item.kind === "image"), assistantId);
    } else {
      const requestState = {
        model: contextScope(),
        checkpoint: compactionRef.current,
        epoch: conversationEpochRef.current,
      };
      lastTurnStartRef.current = { assistantId, ...requestState };
      streamChat(next, assistantId, webSearchMode, requestState);
    }
  }

  function regenerate() {
    if (busy || !messages.length) return;
    const last = messages[messages.length - 1];
    if (last.role !== "assistant") return;
    const context = messages.slice(0, -1);
    const assistantId = uid();
    const manualImage = last.kind === "image" && !last.toolGenerated;
    const replacement = { id: assistantId, role: "assistant", content: "", kind: manualImage ? "image" : "chat", prompt: last.prompt, phase: "final_answer", status: manualImage ? "" : "thinking", startedAt: Date.now() };
    forceScrollRef.current = true;
    setMessages([...context, replacement]);
    if (manualImage) {
      const user = [...context].reverse().find((message) => message.role === "user");
      createImage(last.prompt || user?.content || "创建一张图片", user?.attachments?.filter((item) => item.kind === "image") || [], assistantId);
    } else {
      const user = [...context].reverse().find((message) => message.role === "user");
      const priorTurn = lastTurnStartRef.current?.assistantId === last.id
        ? lastTurnStartRef.current
        : null;
      const scope = contextScope();
      const requestState = {
        model: scope,
        checkpoint: priorTurn?.model === scope ? priorTurn.checkpoint : null,
        epoch: conversationEpochRef.current,
      };
      compactionRef.current = requestState.checkpoint;
      lastTurnStartRef.current = { assistantId, ...requestState };
      streamChat(context, assistantId, Boolean(user?.webSearch), requestState);
    }
  }

  function setMessageFeedback(messageId, value) {
    setFeedback((current) => {
      const next = { ...current };
      if (value) next[messageId] = value;
      else delete next[messageId];
      return next;
    });
  }

  async function copyMessage(message) {
    try {
      await navigator.clipboard.writeText(message.content || "");
      setError("");
      setCopiedId(message.id);
      window.setTimeout(() => setCopiedId(""), 1600);
    } catch {
      setError("复制失败，请检查浏览器的剪贴板权限");
    }
  }

  async function shareConversation() {
    if (!messages.length || busy || sharingRef.current) {
      if (!messages.length) setError("当前没有可分享的对话");
      else if (busy) setError("请等待当前回复生成完成后再分享");
      return;
    }
    const sharedMessages = messages
      .map((message) => ({
        role: message.role,
        content: typeof message.content === "string" ? message.content : "",
        kind: message.kind === "image" ? "image" : "chat",
        ...(message.prompt ? { prompt: String(message.prompt) } : {}),
        ...(message.imageUrl ? { imageUrl: message.imageUrl } : {}),
        ...(message.attachments?.length ? {
          attachments: message.attachments.map((item) => ({
            name: String(item.name || "附件"),
            type: String(item.type || "application/octet-stream"),
            size: Number(item.size) || 0,
            kind: item.kind === "image" ? "image" : "document",
            ...(item.kind === "image" && item.dataUrl ? { dataUrl: item.dataUrl } : {}),
          })),
        } : {}),
      }))
      .filter((message) => message.content || message.imageUrl || message.attachments?.length);
    if (!sharedMessages.length) {
      setError("当前没有可分享的对话");
      return;
    }
    sharingRef.current = true;
    setSharing(true);
    let createdShareUrl = "";
    try {
      const response = await api("shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: title || "团队对话 对话", messages: sharedMessages }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || `创建分享链接失败 (${response.status})`);
      }
      createdShareUrl = new URL("/workspace/chat/?share=" + encodeURIComponent(data.token), window.location.origin).href;
      if (!(await copyTextToClipboard(createdShareUrl))) throw new Error("clipboard");
      setError("");
      setShared(true);
      window.setTimeout(() => setShared(false), 2200);
    } catch (cause) {
      setError(cause.message === "clipboard"
        ? `链接已创建，但自动复制失败，请手动复制：${createdShareUrl}`
        : clientErrorMessage(cause, "创建分享链接失败，请稍后重试"));
    } finally {
      sharingRef.current = false;
      setSharing(false);
    }
  }

  function downloadImage(url) {
    try {
      const type = /^data:image\/(png|jpeg|webp|gif);base64,/i.exec(url)?.[1];
      if (!type) throw new Error("图片内容无效");
      saveDownload(url, "chatgpt-image-" + Date.now() + "." + type);
      setError("");
    } catch {
      setError("图片下载失败，请稍后重试");
    }
  }

  return (
    <div className={`app ${sidebarCollapsed ? "sidebar-is-collapsed" : ""}`}>
      <Sidebar
        open={sidebarOpen}
        collapsed={sidebarCollapsed}
        interactive={!previewImage && (isMobile ? sidebarOpen : !sidebarCollapsed)}
        title={title}
        onClose={() => setSidebarOpen(false)}
        onCollapse={toggleSidebarCollapsed}
        onNew={resetChat}
        onSelectCurrent={() => {
          setSidebarOpen(false);
          window.requestAnimationFrame(() => {
            const conversation = conversationRef.current;
            conversation?.scrollTo({ top: conversation.scrollHeight, behavior: "auto" });
          });
        }}
        theme={theme}
        onTheme={() => setTheme((value) => value === "dark" ? "light" : "dark")}
        sidebarRef={sidebarRef}
        closeRef={sidebarCloseRef}
      />
      <main className="main-panel" aria-label="聊天区域" inert={previewImage || (isMobile && sidebarOpen) ? true : undefined}>
        <header className="topbar">
          <button
            ref={sidebarToggleRef}
            className="icon-button mobile-menu"
            title="打开侧边栏"
            aria-label="打开侧边栏"
            aria-expanded={sidebarOpen}
            aria-controls="app-sidebar"
            onClick={() => setSidebarOpen(true)}
          ><Menu size={21} /></button>
          {sidebarCollapsed && <button ref={desktopExpandRef} className="icon-button desktop-expand" title="展开侧边栏" aria-label="展开侧边栏" onClick={toggleSidebarCollapsed}><PanelLeftOpen size={20} /></button>}
          {model && <div className="model-label" aria-label="当前模型" title={model}><span>{model}</span></div>}
          <div className="topbar-spacer" />
          <button type="button" className="topbar-action" title={shared ? "分享链接已复制" : busy ? "回复生成完成后可分享" : "复制分享链接"} aria-label={shared ? "分享链接已复制" : "复制分享链接"} disabled={!messages.length || busy || sharing} onClick={shareConversation}>
            {sharing ? <LoaderCircle className="spin-icon" size={17} /> : shared ? <Check size={17} /> : <Share size={17} />}
            <span>{sharing ? "正在创建" : shared ? "已复制链接" : "分享"}</span>
          </button>
        </header>

        {!online && <div className="offline-banner" role="status" aria-live="polite">网络连接已断开，输入内容会保留</div>}

        <section
          ref={conversationRef}
          aria-label="对话内容"
          className={`conversation ${messages.length ? "has-messages" : "empty"}`}
          onScroll={handleConversationScroll}
        >
          {!messages.length ? (
            <div className="empty-state">
              <h1>准备好了，随时开始</h1>
              <Composer
                centered
                draft={draft}
                setDraft={setDraft}
                attachments={attachments}
                setAttachments={setAttachments}
                imageMode={imageMode}
                setImageMode={setImageMode}
                webSearchMode={webSearchMode}
                setWebSearchMode={setWebSearchMode}
                busy={busy}
                onSend={() => send()}
                onStop={stopGeneration}
                error={error}
                setError={setError}
                attachmentBudgetUsed={attachmentBudgetUsed}
                onPreview={openPreview}
                onResize={handleComposerResize}
                attachmentGenerationRef={attachmentGenerationRef}
                online={online}
              />
              <div className="quick-actions">
                {QUICK_ACTIONS.map(({ label, prompt, image, search, Icon }) => (
                  <button
                    type="button"
                    key={label}
                    onClick={() => {
                      setImageMode(Boolean(image));
                      setWebSearchMode(Boolean(search));
                      setDraft(prompt);
                      window.requestAnimationFrame(() => document.querySelector(".composer-area.centered textarea")?.focus());
                    }}
                  >
                    <Icon size={20} /><span>{label}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="messages">
              {messages.map((message, index) => (
                <Message
                  key={message.id}
                  message={message}
                  isLast={index === messages.length - 1}
                  streaming={busy && index === messages.length - 1}
                  onCopy={copyMessage}
                  copiedId={copiedId}
                  onRegenerate={regenerate}
                  onDownload={downloadImage}
                  onPreview={openPreview}
                  onFeedback={setMessageFeedback}
                  feedback={feedback[message.id]}
                />
              ))}
              <div ref={bottomRef} />
            </div>
          )}
        </section>

        {!!messages.length && (
          <Composer
            draft={draft}
            setDraft={setDraft}
            attachments={attachments}
            setAttachments={setAttachments}
            imageMode={imageMode}
            setImageMode={setImageMode}
            webSearchMode={webSearchMode}
            setWebSearchMode={setWebSearchMode}
            busy={busy}
            onSend={() => send()}
            onStop={stopGeneration}
            error={error}
            setError={setError}
            attachmentBudgetUsed={attachmentBudgetUsed}
            onPreview={openPreview}
            onResize={handleComposerResize}
            attachmentGenerationRef={attachmentGenerationRef}
            online={online}
          />
        )}
      </main>
      {previewImage && (
        <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={previewImage.name}>
          <button type="button" className="lightbox-backdrop" aria-label="关闭图片预览" onClick={closePreview} />
          <div className="lightbox-content">
            <img src={previewImage.dataUrl} alt={previewImage.name} />
            <div className="lightbox-caption">{previewImage.name}</div>
            <button ref={lightboxCloseRef} type="button" className="lightbox-close" aria-label="关闭图片预览" onClick={closePreview}>
              <X size={20} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const invalidate = useCallback(() => {
    setSession(null);
    setError("工作台登录已失效或账号已切换，请重新连接");
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    setError("");
    apiClient()("session", { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401) throw new Error("unauthorized");
        if (!response.ok) throw new Error("unavailable");
        const info = await response.json();
        const userId = employeeId(info.userId);
        if (!userId) throw new Error("unauthorized");
        if (!disposed) setSession({ userId, initialModel: modelName(info.model), api: apiClient(userId, invalidate) });
      })
      .catch((cause) => {
        if (disposed) return;
        setError(cause.message === "unauthorized" ? "请先登录工作台" : "无法连接工作台，请重试");
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [attempt, invalidate]);

  useEffect(() => {
    if (!session) return undefined;
    const controller = new AbortController();
    const checkOwner = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const response = await session.api("session", { signal: controller.signal });
        if (response.ok && (await response.json()).userId !== session.userId) invalidate();
      } catch {
        // A network interruption must not discard an unsent draft.
      }
    };
    const onRestore = (event) => { if (event.persisted) checkOwner(); };
    document.addEventListener("visibilitychange", checkOwner);
    window.addEventListener("pageshow", onRestore);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", checkOwner);
      window.removeEventListener("pageshow", onRestore);
    };
  }, [session, invalidate]);

  if (!session) {
    return (
      <main className="boot-screen">
        {error ? (
          <div className="connection-error">
            <Logo size={42} />
            <h1>暂时无法连接</h1>
            <p role="alert">{error}</p>
            <button type="button" className="primary-button" onClick={() => setAttempt((n) => n + 1)}>重试</button>
          </div>
        ) : (
          <div className="boot-content" role="status" aria-live="polite">
            <Logo size={42} />
            <span>正在连接…</span>
          </div>
        )}
      </main>
    );
  }
  const shareToken = getShareToken();
  return (
    <Workspace.Provider key={session.userId} value={session}>
      {shareToken ? <SharedConversation token={shareToken} /> : <ChatApp />}
    </Workspace.Provider>
  );
}
