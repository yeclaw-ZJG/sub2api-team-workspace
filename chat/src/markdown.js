import katex from "katex";
import { Marked } from "marked";
import markedKatex from "marked-katex-extension";

const KATEX_OPTIONS = {
  throwOnError: false,
  strict: false,
  trust: false,
};

const markdown = new Marked({ gfm: true, breaks: true });

markdown.use(markedKatex(KATEX_OPTIONS));
markdown.use({
  extensions: [
    {
      name: "backslashBlockKatex",
      level: "block",
      start(source) {
        const index = source.indexOf("\\[");
        return index >= 0 ? index : undefined;
      },
      tokenizer(source) {
        const match = /^\\\[\s*\n?([\s\S]*?)\n?\s*\\\](?:\n|$)/.exec(source);
        if (!match) return undefined;
        return {
          type: "backslashBlockKatex",
          raw: match[0],
          text: match[1].trim(),
        };
      },
      renderer(token) {
        return `${katex.renderToString(token.text, { ...KATEX_OPTIONS, displayMode: true })}\n`;
      },
    },
    {
      name: "backslashInlineKatex",
      level: "inline",
      start(source) {
        const index = source.indexOf("\\(");
        return index >= 0 ? index : undefined;
      },
      tokenizer(source) {
        const match = /^\\\(((?:\\.|[^\\\n])*?)\\\)/.exec(source);
        if (!match) return undefined;
        return {
          type: "backslashInlineKatex",
          raw: match[0],
          text: match[1].trim(),
        };
      },
      renderer(token) {
        return katex.renderToString(token.text, { ...KATEX_OPTIONS, displayMode: false });
      },
    },
  ],
});

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

markdown.use({
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    image({ href, title, text }) {
      const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttribute} loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
    },
  },
});

export function renderMarkdown(source) {
  return markdown.parse(String(source || ""));
}
