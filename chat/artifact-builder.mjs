import { existsSync } from "node:fs";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import PptxGenJS from "pptxgenjs";

const MAX_ARTIFACT_CONTENT = 1_500_000;

const FORMATS = {
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  html: "text/html; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function cleanFilename(value, format) {
  const fallback = `chatgpt-file.${format}`;
  const cleaned = String(value || fallback)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || fallback;
  return cleaned.toLowerCase().endsWith(`.${format}`) ? cleaned : `${cleaned}.${format}`;
}

function markdownBlocks(content) {
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", text: paragraph.join(" ").trim() });
    paragraph = [];
  };

  for (const rawLine of content.replace(/\r/g, "").split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    const ordered = /^\d+[.)]\s+(.+)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
    } else if (bullet || ordered) {
      flush();
      blocks.push({ type: "bullet", text: (bullet || ordered)[1] });
    } else {
      paragraph.push(line.replace(/^>\s?/, ""));
    }
  }
  flush();
  return blocks.length ? blocks : [{ type: "paragraph", text: content }];
}

function parseCsv(content) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (quoted) {
      if (character === '"' && content[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n") {
      row.push(field.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.slice(0, 100_000);
}

async function buildDocx(content) {
  const children = markdownBlocks(content).map((block) => {
    if (block.type === "heading") {
      const heading = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3][block.level - 1];
      return new Paragraph({ text: block.text, heading, spacing: { before: 180, after: 100 } });
    }
    if (block.type === "bullet") {
      return new Paragraph({ text: block.text, bullet: { level: 0 }, spacing: { after: 70 } });
    }
    return new Paragraph({ children: [new TextRun(block.text)], spacing: { after: 110, line: 320 } });
  });
  const document = new Document({ sections: [{ properties: {}, children }] });
  return Packer.toBuffer(document);
}

function findPdfFont() {
  const candidates = [process.env.PDF_FONT_PATH, "/fonts/NotoSansCJKsc-Bold.otf"].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate) && !candidate.toLowerCase().endsWith(".ttc"));
}

async function buildPdf(content) {
  return new Promise((resolvePromise, reject) => {
    const document = new PDFDocument({
      size: "A4",
      margins: { top: 54, right: 54, bottom: 54, left: 54 },
      info: { Title: "团队对话 document" },
    });
    const chunks = [];
    document.on("data", (chunk) => chunks.push(chunk));
    document.on("error", reject);
    document.on("end", () => resolvePromise(Buffer.concat(chunks)));
    const font = findPdfFont();
    if (!font) throw new Error("缺少中文 PDF 字体，请检查 fonts 目录挂载。");
    document.font(font);
    for (const block of markdownBlocks(content)) {
      if (block.type === "heading") {
        document
          .moveDown(block.level === 1 ? 0.6 : 0.35)
          .fontSize(block.level === 1 ? 20 : block.level === 2 ? 16 : 13)
          .text(block.text, { lineGap: 4 });
      } else if (block.type === "bullet") {
        document.fontSize(10.5).text(`•  ${block.text}`, { indent: 12, lineGap: 3 });
      } else {
        document.fontSize(10.5).text(block.text, { lineGap: 4, paragraphGap: 7 });
      }
    }
    document.end();
  });
}

async function buildXlsx(content) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "团队对话";
  const sheet = workbook.addWorksheet("Sheet1", { views: [{ state: "frozen", ySplit: 1 }] });
  const rows = parseCsv(content);
  rows.forEach((row) => sheet.addRow(row));
  if (rows.length) {
    const header = sheet.getRow(1);
    header.font = { bold: true, color: { argb: "FFFFFFFF" } };
    header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2F6F5E" } };
  }
  const columnCount = Math.max(1, ...rows.map((row) => row.length));
  for (let index = 1; index <= columnCount; index += 1) {
    const values = rows.slice(0, 500).map((row) => String(row[index - 1] ?? ""));
    sheet.getColumn(index).width = Math.min(48, Math.max(10, ...values.map((value) => value.length + 2)));
  }
  const bytes = await workbook.xlsx.writeBuffer();
  return Buffer.from(bytes);
}

function parseSlides(content) {
  return content.split(/\n\s*---\s*\n/g).map((section, index) => {
    const lines = section.replace(/\r/g, "").split("\n").map((line) => line.trim()).filter(Boolean);
    const titleLine = lines.find((line) => /^#{1,2}\s+/.test(line));
    const title = titleLine ? titleLine.replace(/^#{1,2}\s+/, "") : `Slide ${index + 1}`;
    const bullets = lines
      .filter((line) => line !== titleLine)
      .map((line) => line.replace(/^[-*+]\s+/, ""))
      .slice(0, 10);
    return { title, bullets };
  }).slice(0, 80);
}

async function buildPptx(content) {
  const presentation = new PptxGenJS();
  presentation.layout = "LAYOUT_WIDE";
  presentation.author = "团队对话";
  presentation.subject = "Generated presentation";
  presentation.theme = { headFontFace: "Aptos Display", bodyFontFace: "Aptos", lang: "zh-CN" };
  for (const [index, item] of parseSlides(content).entries()) {
    const slide = presentation.addSlide();
    slide.background = { color: index % 2 ? "F7F7F5" : "FFFFFF" };
    slide.addShape(presentation.ShapeType.rect, {
      x: 0,
      y: 0,
      w: 0.12,
      h: 7.5,
      fill: { color: "2F6F5E" },
      line: { color: "2F6F5E" },
    });
    slide.addText(item.title, {
      x: 0.65,
      y: 0.55,
      w: 11.9,
      h: 0.7,
      fontFace: "Aptos Display",
      fontSize: 26,
      bold: true,
      color: "181818",
      margin: 0,
    });
    if (item.bullets.length) {
      slide.addText(
        item.bullets.map((text) => ({
          text,
          options: { bullet: { indent: 18 }, hanging: 4, breakLine: true },
        })),
        {
          x: 0.85,
          y: 1.55,
          w: 11.4,
          h: 4.9,
          fontFace: "Aptos",
          fontSize: 18,
          color: "2E2E2E",
          breakLine: true,
          valign: "top",
          margin: 0.08,
          paraSpaceAfterPt: 12,
        },
      );
    }
    slide.addText(String(index + 1), {
      x: 12.1,
      y: 7.0,
      w: 0.55,
      h: 0.25,
      fontSize: 9,
      color: "777777",
      align: "right",
      margin: 0,
    });
  }
  const bytes = await presentation.write({ outputType: "nodebuffer" });
  return Buffer.from(bytes);
}

export async function buildArtifact(input) {
  const format = String(input?.format || "").toLowerCase();
  if (!FORMATS[format]) throw new Error("不支持的输出文件格式");
  const content = String(input?.content || "");
  if (!content.trim()) throw new Error("文件内容为空");
  if (content.length > MAX_ARTIFACT_CONTENT) throw new Error("生成文件内容过大");
  const filename = cleanFilename(input?.filename, format);

  let buffer;
  if (["txt", "md", "csv", "json", "html"].includes(format)) buffer = Buffer.from(content, "utf8");
  else if (format === "docx") buffer = await buildDocx(content);
  else if (format === "pdf") buffer = await buildPdf(content);
  else if (format === "xlsx") buffer = await buildXlsx(content);
  else if (format === "pptx") buffer = await buildPptx(content);

  return { filename, format, mimeType: FORMATS[format], buffer };
}

export { MAX_ARTIFACT_CONTENT };
