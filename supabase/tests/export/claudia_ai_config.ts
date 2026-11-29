// Read-only export of CLAUDIA AI's live configuration, for Claudia.
// Writes supabase/tests/export/out/claudia_ai_config.json. Nothing is changed:
// everything runs inside a READ ONLY transaction.
//
//   cd supabase && deno run --allow-read --allow-write --allow-env --allow-net tests/export/claudia_ai_config.ts
import postgres from "npm:postgres@3";

const file: Record<string, string> = {};
const text = Deno.readTextFileSync(new URL("../../.env.journeys", import.meta.url));
for (const line of text.split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !line.trim().startsWith("#")) file[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
}
const url = Deno.env.get("DATABASE_URL") ?? file.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing in supabase/.env.journeys");
const sql = postgres(url, { max: 1, prepare: false, ssl: "require", onnotice: () => {} });

const out: Record<string, unknown> = { exported_at: new Date().toISOString() };
try {
  await sql.begin("read only", async (tx) => {
    out.persona = await tx`select version, active, created_at, identity_sentence, style_card
      from kb.persona_versions order by active desc, created_at desc`;
    out.documents = await tx`
      select d.collection, d.title, d.source_file, d.status::text as status, d.personal_reading,
             coalesce(d.added_by_admin, false) as added_by_admin, d.created_at,
             count(c.id)::int as passages,
             count(c.id) filter (where c.status = 'approved' and not c.excluded and not c.personal_reading)::int as passages_in_use,
             coalesce(sum(c.word_count), 0)::int as words,
             bool_or(coalesce((c.meta->>'always')::boolean, false)) as always_sent
      from kb.documents d left join kb.chunks c on c.document_id = d.id
      group by d.id order by d.collection, d.title`;
    out.style_sources = await tx`
      select d.title, d.source_file, c.chunk_index, coalesce((c.meta->>'always')::boolean, false) as always,
             c.status::text as status, c.excluded, c.text
      from kb.chunks c join kb.documents d on d.id = c.document_id
      where c.collection = 'style_source' order by d.source_file, c.chunk_index`;
    out.exemplars = await tx`select bank, approved_by_claudia, (excluded_reason is not null) as excluded, count(*)::int as n
      from kb.exemplars group by 1, 2, 3 order by 1, 2, 3`;
    out.config = await tx`select key, value from public.app_config
      where key like 'model.%' or key like 'chat.%' or key like 'crisis.%' or key like 'retrieval.%' or key like 'trial.%'
      order by key`;
    out.variant_accounts = await tx`
      select v.key as user_id, u.email, v.value #>> '{}' as variant
      from public.app_config a, jsonb_each(a.value) v left join auth.users u on u.id::text = v.key
      where a.key = 'chat.variants'`;
  });
} finally {
  await sql.end({ timeout: 5 });
}
const dir = new URL("./out/", import.meta.url);
Deno.mkdirSync(dir, { recursive: true });
const dest = new URL("claudia_ai_config.json", dir);
Deno.writeTextFileSync(dest, JSON.stringify(out, null, 2));
const docs = out.documents as unknown[];
console.log(`Done: ${docs.length} documents. Written to ${dest.pathname}`);
