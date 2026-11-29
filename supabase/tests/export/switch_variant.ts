// Switch one account to a CLAUDIA AI version (A, B, C or D), after saving the
// live settings. Used for Claudia's test: C → D (her knowledge base), and back.
//
//   cd ~/Documents/projects/saohlin
//   deno run --allow-read --allow-write --allow-env --allow-net --config supabase/functions/deno.json \
//     supabase/tests/export/switch_variant.ts claudiasimon@email.cz D
//
// Before changing anything it writes supabase/tests/export/out/variant_backup_<time>.json
// with every chat and model setting, so the previous state can always be put back.
// A means "no entry": the account gets the default version everyone else has.
import postgres from "npm:postgres@3";

const [email, variant] = Deno.args;
if (!email || !["A", "B", "C", "D"].includes(variant ?? "")) {
  throw new Error("Usage: switch_variant.ts <email> <A|B|C|D>");
}
const file: Record<string, string> = {};
for (const line of Deno.readTextFileSync(new URL("../../.env.journeys", import.meta.url)).split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !line.trim().startsWith("#")) file[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
}
const sql = postgres(Deno.env.get("DATABASE_URL") ?? file.DATABASE_URL, { max: 1, prepare: false, ssl: "require", onnotice: () => {} });

try {
  await sql.begin(async (tx) => {
    const [user] = await tx`select id from auth.users where lower(email) = lower(${email})`;
    if (!user) throw new Error(`No account with the email ${email}.`);
    const uid = String(user.id);

    // 1. Backup of every setting that shapes CLAUDIA AI's replies.
    const settings = await tx`select key, value from public.app_config
      where key like 'chat.%' or key like 'model.%' or key like 'retrieval.%' order by key`;
    const out = new URL("./out/", import.meta.url);
    Deno.mkdirSync(out, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = new URL(`variant_backup_${stamp}.json`, out);
    Deno.writeTextFileSync(backup, JSON.stringify({ savedAt: new Date().toISOString(), account: email, settings }, null, 2));

    // 2. The switch.
    const [row] = await tx`select value from public.app_config where key = 'chat.variants'`;
    const map: Record<string, string> = row?.value && typeof row.value === "object" ? { ...(row.value as Record<string, string>) } : {};
    const before = map[uid] ?? "A";
    if (variant === "A") delete map[uid];
    else map[uid] = variant;
    if (row) {
      await tx`update public.app_config set value = ${tx.json(map)} where key = 'chat.variants'`;
    } else {
      await tx`insert into public.app_config (key, value, description, public)
               values ('chat.variants', ${tx.json(map)}, 'Per-account CLAUDIA AI version for testing (A default)', false)`;
    }
    console.log(`Backup saved: ${backup.pathname}`);
    console.log(`${email}: version ${before} → ${variant}`);
  });
} finally {
  await sql.end({ timeout: 5 });
}
