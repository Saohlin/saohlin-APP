/**
 * The legal documents as plain text, so Claudia can edit them in the admin
 * panel (Texts > Legal). One simple form, read back into the blocks the page
 * draws:
 *
 *   # Title                     the first line
 *   ## 1. Heading               a section heading
 *   A paragraph on one line.    a block of one line
 *   **Claudia Šimonová**        a block of several lines is an address block;
 *   IČO: 01093461               **bold** marks a line drawn in bold
 *   - first point               lines starting "- " are a bullet list
 *   - second point
 *
 * Blocks are separated by an empty line.
 */
import type { LegalBlock, LegalDocument, LegalDocId } from './legalDocuments';

export function legalToText(doc: LegalDocument): string {
  const out = [`# ${doc.title}`];
  for (const b of doc.blocks) {
    if (b.kind === 'heading') out.push(`## ${b.text}`);
    else if (b.kind === 'paragraph') out.push(b.text);
    else if (b.kind === 'bullets') out.push(b.items.map((i) => `- ${i}`).join('\n'));
    else out.push(b.lines.map((l) => (l.strong ? `**${l.text}**` : l.text)).join('\n'));
  }
  return out.join('\n\n');
}

const BOLD = /^\*\*(.+)\*\*$/;

/** Text back into a document. Null when it has no title or no content, so the shipped one is used. */
export function legalFromText(id: LegalDocId, text: string): LegalDocument | null {
  const chunks = text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((c) => c.split('\n').map((l) => l.trim()).filter(Boolean))
    .filter((c) => c.length > 0);
  const first = chunks.shift();
  if (!first || !first[0].startsWith('# ')) return null;
  const title = first[0].slice(2).trim();
  // Anything under the title in the same block counts as a first paragraph.
  if (first.length > 1) chunks.unshift(first.slice(1));
  const blocks: LegalBlock[] = [];
  for (const chunk of chunks) {
    // A heading is its own block even when the next line follows without a gap.
    const lines = [...chunk];
    while (lines.length && lines[0].startsWith('## ')) {
      blocks.push({ kind: 'heading', text: lines.shift()!.slice(3).trim() });
    }
    if (!lines.length) continue;
    if (lines.every((l) => l.startsWith('- '))) {
      blocks.push({ kind: 'bullets', items: lines.map((l) => l.slice(2).trim()) });
    } else if (lines.length === 1) {
      blocks.push({ kind: 'paragraph', text: lines[0] });
    } else {
      blocks.push({
        kind: 'lines',
        lines: lines.map((l) => {
          const m = BOLD.exec(l);
          return m ? { text: m[1], strong: true } : { text: l };
        }),
      });
    }
  }
  return title && blocks.length ? { id, title, blocks } : null;
}
