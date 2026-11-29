// Gives one account unlimited card draws (tester) and unlimited CLAUDIA AI
// replies (promotional test access), then prints the account's state.
//
//   deno run --allow-read --allow-env --allow-net --config supabase/functions/deno.json \
//     supabase/tests/export/unlock_tester.ts claudiasimon@email.cz
import postgres from "npm:postgres@3";

const email = Deno.args[0];
if (!email) throw new Error("Give the account's email: ... unlock_tester.ts name@example.com");
const file: Record<string, string> = {};
const text = Deno.readTextFileSync(new URL("../../.env.journeys", import.meta.url));
for (const line of text.split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !line.trim().startsWith("#")) file[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
}
const sql = postgres(Deno.env.get("DATABASE_URL") ?? file.DATABASE_URL, { max: 1, prepare: false, ssl: "require", onnotice: () => {} });
try {
  const [col] = await sql`select exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'card_draws' and column_name = 'extra') as ok`;
  if (!col.ok) {
    console.log("STOP: the tester-draws migration (20261116100000_tester_extra_draws) is not on the database yet. Run `supabase db push` first.");
  } else {
    const [t] = await sql`select ops.set_tester(${email}, true) as r`;
    const [a] = await sql`select ops.grant_test_access(${email}, true) as r`;
    console.log(`Draws:   ${t.r}`);
    console.log(`Replies: ${a.r}`);
    const rows = await sql`
      select u.email,
             exists (select 1 from private.testers x where x.user_id = u.id) as tester,
             e.active, e.unlimited, e.store,
             (select count(*)::int from public.card_draws d where d.user_id = u.id) as draws_so_far
      from auth.users u left join public.entitlements e on e.user_id = u.id
      where lower(u.email) = lower(${email})`;
    console.log(rows[0] ?? "no such account");
  }
} finally {
  await sql.end({ timeout: 5 });
}
