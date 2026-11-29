// Upload the catalogue of app texts (every text as shipped, Czech and English,
// plus the four legal documents) so the admin panel's Texts page lists them.
// Run after every release that changes texts; Claudia's changes are kept.
//
//   cd ~/Documents/projects/saohlin
//   deno run --allow-read --allow-write --allow-env --allow-net --no-check --unstable-sloppy-imports \
//     --config supabase/functions/deno.json supabase/tests/export/texts_catalog.ts
//
// Add --dry-run to only write supabase/tests/export/out/texts_catalog.json.
import postgres from "npm:postgres@3";

import { cs } from "../../../i18n/cs.ts";
import { en } from "../../../i18n/en.ts";
import { LEGAL_DOCUMENTS } from "../../../lib/legalDocuments.ts";
import { legalToText } from "../../../lib/legalText.ts";

type Row = { key: string; locale: "cs" | "en"; value: string };

/** "a.b.c" paths to every string; a plural's forms become "a.b.one", "a.b.other", ... */
function flatten(node: unknown, locale: "cs" | "en", prefix = "", out: Row[] = []): Row[] {
  if (typeof node === "string") out.push({ key: prefix, locale, value: node });
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) flatten(v, locale, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

const rows: Row[] = [
  ...flatten(cs, "cs"),
  ...flatten(en, "en"),
  ...Object.values(LEGAL_DOCUMENTS).map((d) => ({ key: `legal:${d.id}`, locale: "cs" as const, value: legalToText(d) })),
];
const KEY = /^([a-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+){1,5}|legal:(terms|privacy|membership|ai))$/;
const bad = rows.filter((r) => !KEY.test(r.key) || r.value.length > 30000);
if (bad.length) throw new Error(`Keys the database would refuse: ${bad.map((r) => r.key).join(", ")}`);

const out = new URL("./out/", import.meta.url);
Deno.mkdirSync(out, { recursive: true });
Deno.writeTextFileSync(new URL("texts_catalog.json", out), JSON.stringify(rows, null, 2));
console.log(`${rows.length} texts (${rows.filter((r) => r.locale === "cs").length} Czech, ${rows.filter((r) => r.locale === "en").length} English).`);
if (Deno.args.includes("--dry-run")) Deno.exit(0);

const file: Record<string, string> = {};
for (const line of Deno.readTextFileSync(new URL("../../.env.journeys", import.meta.url)).split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !line.trim().startsWith("#")) file[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
}
const sql = postgres(Deno.env.get("DATABASE_URL") ?? file.DATABASE_URL, { max: 1, prepare: false, ssl: "require", onnotice: () => {} });
try {
  await sql.begin(async (tx) => {
    await tx`delete from public.app_text_defaults`;
    for (let i = 0; i < rows.length; i += 500) {
      await tx`insert into public.app_text_defaults ${tx(rows.slice(i, i + 500), "key", "locale", "value")}`;
    }
  });
  const [{ n }] = await sql`select count(*)::int as n from public.app_text_defaults`;
  const [{ changed }] = await sql`select count(*)::int as changed from public.app_texts`;
  console.log(`Uploaded: ${n} texts in the catalogue; ${changed} changed by Claudia (kept).`);
} finally {
  await sql.end({ timeout: 5 });
}
