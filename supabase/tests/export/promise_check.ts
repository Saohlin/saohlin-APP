// Read-only check of what Claudia was promised (email 20 Nov 2026 + her voice request).
// Nothing is changed: one READ ONLY transaction.
//
//   cd ~/Documents/projects/saohlin
//   deno run --allow-read --allow-env --allow-net --config supabase/functions/deno.json \
//     supabase/tests/export/promise_check.ts
import postgres from "npm:postgres@3";

const CLAUDIA = "claudiasimon@email.cz";
const file: Record<string, string> = {};
for (const line of Deno.readTextFileSync(new URL("../../.env.journeys", import.meta.url)).split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !line.trim().startsWith("#")) file[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
}
const sql = postgres(Deno.env.get("DATABASE_URL") ?? file.DATABASE_URL, { max: 1, prepare: false, ssl: "require", onnotice: () => {} });
const rows: [string, boolean, string][] = [];
const add = (name: string, ok: boolean, detail: string) => rows.push([name, ok, detail]);

try {
  await sql.begin("read only", async (tx) => {
    const applied = new Set((await tx`select version from supabase_migrations.schema_migrations`).map((r) => String(r.version)));
    const mig = (v: string) => applied.has(v);

    const [cards] = await tx`select count(*) filter (where status = 'published')::int as published, count(*)::int as total from public.cards`;
    add("1  49 cards published", cards.published === 49, `${cards.published} published of ${cards.total}`);

    const [c40] = await tx`select name, keywords from public.cards where position = 40`;
    add("1  card 40 (question to Claudia)", true, c40 ? `${c40.name}: ${JSON.stringify(c40.keywords)}` : "no card 40");

    add("2  card reading migration", mig("20261111100000"), "20261111100000_card_reading");
    const [kc] = await tx`select count(*)::int as n from kb.documents d join kb.chunks c on c.document_id = d.id
                          where d.collection = 'card' and c.status = 'approved' and not c.excluded`;
    add("2  card meanings in knowledge base", mig("20261116120000") && kc.n === 49, `migration ${mig("20261116120000") ? "applied" : "MISSING"}, ${kc.n}/49 passages in use`);
    const [ke] = await tx`select count(*)::int as n from kb.documents d join kb.chunks c on c.document_id = d.id
                          where d.collection = 'card' and c.embedding is not null`;
    add("2  card meanings searchable by meaning", ke.n === 49, `${ke.n}/49 have vectors (0 = save one card in the admin)`);

    add("3  card history (no migration needed)", true, "app only: in the 16 Nov TestFlight build");

    const [acc] = await tx`
      select u.id,
             exists (select 1 from private.testers t where t.user_id = u.id) as tester,
             coalesce(e.unlimited and e.active, false) as unlimited,
             (select value ->> u.id::text from public.app_config where key = 'chat.variants') as variant
      from auth.users u left join public.entitlements e on e.user_id = u.id
      where lower(u.email) = ${CLAUDIA}`;
    if (!acc) add("4  Claudia's account", false, `${CLAUDIA} not found`);
    else {
      add("4  unlimited card draws (tester)", acc.tester && mig("20261116100000"), `tester ${acc.tester}, migration ${mig("20261116100000") ? "applied" : "MISSING"}`);
      add("4  unlimited replies (test access)", acc.unlimited, `unlimited ${acc.unlimited}`);
      add("4  her account runs version C", acc.variant === "C", `variant ${acc.variant ?? "A (not listed)"}`);
    }

    const [rules] = await tx`select value from public.app_config where key = 'chat.communication_rules'`;
    add("5  rules for everyone switched on", !rules || rules.value !== false, rules ? `config row = ${JSON.stringify(rules.value)}` : "no row = on (needs the chat deploy, see below)");

    add("6  voice migration", mig("20261120100000"), mig("20261120100000") ? "applied" : "MISSING: run supabase db push");
    if (mig("20261120100000")) {
      const [acc2] = await tx`select value #>> '{}' as v from public.app_config where key = 'stt.access'`;
      const [bkt] = await tx`select count(*)::int as n from storage.buckets where id = 'stt-temp'`;
      add("6  voice on for testers, bucket ready", acc2?.v !== "off" && bkt.n === 1, `stt.access ${acc2?.v}, bucket ${bkt.n === 1 ? "ok" : "missing"}`);
    }
  });
} finally {
  await sql.end({ timeout: 5 });
}

for (const [name, ok, detail] of rows) console.log(`${ok ? "OK     " : "NOT YET"}  ${name.padEnd(42)} ${detail}`);
console.log("\nAlso run:  supabase functions list   (chat and stt should show today's date after the deploy)");
