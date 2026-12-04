// The app-texts actions of the admin API, with fakes.
//
//   deno test -A --config supabase/functions/deno.json supabase/functions/admin/texts_handler_test.ts
import assert from "node:assert/strict";
import { makeHandler, type Claims, type DbError } from "./handler.ts";

const ADMIN = "00000000-0000-0000-0000-0000000000ad";
const admin: Claims = { sub: ADMIN, role: "authenticated", aal: "aal2", app_metadata: { saohlin_admin: true } };

function setup(result: { data?: unknown; error?: DbError } = {}) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const handle = makeHandler({
    verify: () => Promise.resolve(admin),
    rpc: (fn, args) => {
      calls.push({ fn, args });
      return Promise.resolve({ data: result.data ?? { ok: true }, error: result.error ?? null });
    },
    log: () => {},
    embed: () => Promise.reject(new Error("not used")),
    art: { signUpload: () => Promise.resolve(null), remove: () => Promise.resolve() },
  });
  return { handle, calls };
}

const post = (action: string, payload: unknown) =>
  new Request("http://x/admin", {
    method: "POST",
    headers: { Authorization: "Bearer tok" },
    body: JSON.stringify({ action, payload }),
  });

Deno.test("texts.list, save and reset call their functions with the admin from the token", async () => {
  const { handle, calls } = setup();
  const spoof = "99999999-9999-4999-8999-999999999999";
  assert.equal((await handle(post("texts.list", { locale: "cs", p_admin: spoof }))).status, 200);
  await handle(post("texts.save", { key: "membership.gateTitle", locale: "cs", value: "  Vítej  " }));
  await handle(post("texts.save", { key: "legal:terms", locale: "cs", value: "# Podmínky" }));
  await handle(post("texts.reset", { key: "chat.voiceDone", locale: "en" }));
  assert.deepEqual(calls, [
    { fn: "admin_texts_list", args: { p_admin: ADMIN, p_locale: "cs" } },
    { fn: "admin_texts_save", args: { p_admin: ADMIN, p_key: "membership.gateTitle", p_locale: "cs", p_value: "Vítej" } },
    { fn: "admin_texts_save", args: { p_admin: ADMIN, p_key: "legal:terms", p_locale: "cs", p_value: "# Podmínky" } },
    { fn: "admin_texts_reset", args: { p_admin: ADMIN, p_key: "chat.voiceDone", p_locale: "en" } },
  ]);
});

Deno.test("bad keys, languages and values never reach the database", async () => {
  const { handle, calls } = setup();
  for (const [action, payload] of [
    ["texts.list", { locale: "de" }],
    ["texts.save", { key: "Bad Key", locale: "cs", value: "x" }],
    ["texts.save", { key: "legal:other", locale: "cs", value: "x" }],
    ["texts.save", { key: "a.b", locale: "cs", value: "   " }],
    ["texts.save", { key: "a.b", locale: "cs", value: "x".repeat(30_001) }],
    ["texts.reset", { key: "a", locale: "cs" }],
    ["texts.catalog", { rows: [] }],
    ["texts.catalog", { rows: [{ key: "a.b", locale: "cs" }] }],
  ] as const) {
    assert.equal((await handle(post(action, payload))).status, 400, `${action} ${JSON.stringify(payload).slice(0, 60)}`);
  }
  assert.equal(calls.length, 0);
});

Deno.test("texts.catalog passes the checked rows", async () => {
  const { handle, calls } = setup({ data: { rows: 2 } });
  const rows = [
    { key: "membership.gateTitle", locale: "cs", value: "Vítej v SAOHLIN", extra: "dropped" },
    { key: "legal:ai", locale: "cs", value: "# O CLAUDIA AI" },
  ];
  const res = await handle(post("texts.catalog", { rows }));
  assert.equal(res.status, 200);
  assert.deepEqual(calls[0].args.p_rows, [
    { key: "membership.gateTitle", locale: "cs", value: "Vítej v SAOHLIN" },
    { key: "legal:ai", locale: "cs", value: "# O CLAUDIA AI" },
  ]);
});

Deno.test("a lost placeholder comes back as 409 PLACEHOLDERS", async () => {
  const { handle } = setup({ error: { code: "P0001", message: "PLACEHOLDERS" } });
  const res = await handle(post("texts.save", { key: "membership.renewNoteWithPrice", locale: "cs", value: "Bez ceny" }));
  assert.deepEqual({ status: res.status, body: await res.json() }, { status: 409, body: { code: "PLACEHOLDERS" } });
});

Deno.test("membership: period limited to 7, 30 or 90 days", async () => {
  const { handle, calls } = setup();
  await handle(post("membership", { days: 7 }));
  await handle(post("membership", { days: 365 }));
  await handle(post("membership", {}));
  assert.deepEqual(calls.map((c) => c.args), [
    { p_admin: ADMIN, p_days: 7 },
    { p_admin: ADMIN, p_days: 30 },
    { p_admin: ADMIN, p_days: 30 },
  ]);
});
