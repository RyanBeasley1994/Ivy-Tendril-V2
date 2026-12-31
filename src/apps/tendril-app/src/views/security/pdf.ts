/**
 * A small PDF writer for Strix reports: headings, paragraphs, lists, quotes and code, in the standard
 * PDF fonts, so nothing is installed and no print dialog is needed. The browser's print panel does not
 * exist in the desktop app's webview, which is why the old "print to PDF" export did nothing there.
 * Text is reduced to plain ASCII (the standard fonts have no wider glyphs).
 */

// Helvetica glyph widths (1/1000 em) for ASCII 32..126.
const HELV = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const widthOf = (s: string, size: number, mono: boolean) =>
  mono ? s.length * 0.6 * size : [...s].reduce((w, c) => w + (HELV[c.charCodeAt(0) - 32] ?? 556), 0) * size / 1000;

const PAGE = { w: 595, h: 842, margin: 56 };
const TEXT_W = PAGE.w - PAGE.margin * 2;

type Font = "F1" | "F2" | "F3"; // Helvetica, Helvetica-Bold, Courier

const ascii = (s: string): string =>
  s
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u2022/g, "*")
    .replace(/\t/g, "    ")
    .replace(/[^\x20-\x7e]/g, "?");

const inline = (s: string) =>
  s
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "$1");

/** Breaks one paragraph into lines no wider than `max`, splitting words that are longer than a line. */
function wrap(text: string, size: number, mono: boolean, max: number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (let word of text.split(" ")) {
    while (widthOf(word, size, mono) > max) {
      let cut = word.length;
      while (cut > 1 && widthOf(word.slice(0, cut), size, mono) > max) cut--;
      if (cur) {
        lines.push(cur);
        cur = "";
      }
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    const next = cur ? `${cur} ${word}` : word;
    if (cur && widthOf(next, size, mono) > max) {
      lines.push(cur);
      cur = word;
    } else cur = next;
  }
  if (cur || lines.length === 0) lines.push(cur);
  return lines;
}

interface Line {
  text: string;
  font: Font;
  size: number;
  indent: number;
  gapBefore: number;
}

function layout(markdown: string): Line[] {
  const out: Line[] = [];
  const push = (text: string, font: Font, size: number, indent: number, gapBefore: number, prefix = "") => {
    const mono = font === "F3";
    const parts = wrap(ascii(text), size, mono, TEXT_W - indent - (prefix ? 14 : 0));
    parts.forEach((p, i) => out.push({ text: i === 0 && prefix ? prefix + p : p, font, size, indent: i === 0 || !prefix ? indent : indent + 14, gapBefore: i === 0 ? gapBefore : 0 }));
  };
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      i++;
      let first = true;
      while (i < lines.length && !/^```/.test(lines[i])) {
        push(lines[i] || " ", "F3", 9, 8, first ? 6 : 0);
        first = false;
        i++;
      }
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      push(inline(h[2]), "F2", level === 1 ? 20 : level === 2 ? 15 : 12.5, 0, level === 1 ? 10 : 14);
      continue;
    }
    if (/^\s*([-*]\s*){3,}$/.test(line)) {
      push("_".repeat(60), "F1", 8, 0, 8);
      continue;
    }
    const li = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      push(inline(li[1]), "F1", 10.5, 12, 3, /^\s*\d/.test(line) ? `${/(\d+)\./.exec(line)?.[1]}. ` : "* ");
      continue;
    }
    const q = /^>\s?(.*)$/.exec(line);
    if (q) {
      push(inline(q[1]), "F1", 10.5, 14, 3);
      continue;
    }
    if (line.trim()) push(inline(line.trim()), "F1", 10.5, 0, 6);
  }
  return out;
}

const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);

/** The report as the bytes of a PDF file. */
export function markdownToPdf(markdown: string): Uint8Array {
  const lines = layout(markdown);
  const pages: string[] = [];
  let ops: string[] = [];
  let y = PAGE.h - PAGE.margin;
  const flush = () => {
    pages.push(ops.join("\n"));
    ops = [];
    y = PAGE.h - PAGE.margin;
  };
  for (const l of lines) {
    const lead = l.size * 1.4;
    y -= l.gapBefore;
    if (y - lead < PAGE.margin) {
      flush();
    }
    y -= lead;
    ops.push(`BT /${l.font} ${l.size} Tf ${PAGE.margin + l.indent} ${y.toFixed(1)} Td (${esc(l.text)}) Tj ET`);
  }
  if (ops.length || pages.length === 0) flush();

  // Objects: 1 catalog, 2 page tree, 3-5 fonts, then a page and its content stream for each page.
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 6 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  objects[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>";
  pages.forEach((content, i) => {
    const id = 6 + i * 2;
    objects[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${id + 1} 0 R >>`;
    objects[id + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = body.length;
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  const bytes = new Uint8Array(body.length);
  for (let i = 0; i < body.length; i++) bytes[i] = body.charCodeAt(i) & 0xff;
  return bytes;
}
