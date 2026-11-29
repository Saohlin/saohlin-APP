// The legal documents' text form (lib/legalText.ts).
//
//   deno test -A --no-check lib/legalText.test.ts
import { deepStrictEqual } from 'node:assert';

import { LEGAL_DOCUMENTS } from './legalDocuments.ts';
import { legalFromText, legalToText } from './legalText.ts';

Deno.test('every shipped document survives text and back unchanged', () => {
  for (const doc of Object.values(LEGAL_DOCUMENTS)) deepStrictEqual(legalFromText(doc.id, legalToText(doc)), doc);
});

Deno.test('no title, or a title and nothing else: null, so the shipped text is used', () => {
  deepStrictEqual(legalFromText('ai', 'Bez nadpisu\n\nText'), null);
  deepStrictEqual(legalFromText('ai', '# Jen nadpis'), null);
});

Deno.test('an edit is read the way it is written', () => {
  const d = legalFromText('ai', '# O CLAUDIA AI\r\n\r\n## 1. Co je\nŘádek hned pod nadpisem.\n\n- a\n- b\n\n**Jméno**\nAdresa\n\n\n\nPoslední odstavec.');
  deepStrictEqual(d, {
    id: 'ai',
    title: 'O CLAUDIA AI',
    blocks: [
      { kind: 'heading', text: '1. Co je' },
      { kind: 'paragraph', text: 'Řádek hned pod nadpisem.' },
      { kind: 'bullets', items: ['a', 'b'] },
      { kind: 'lines', lines: [{ text: 'Jméno', strong: true }, { text: 'Adresa' }] },
      { kind: 'paragraph', text: 'Poslední odstavec.' },
    ],
  });
});
