#!/usr/bin/env bash
# Credits under real parallel connections. pgTAP runs in one connection, so it
# cannot show a race; this can. Run after run_local_tests.sh, which leaves the
# migrated test database behind. Never point it at a real project.
#
#   PGHOST=/tmp PGPORT=54322 PGUSER=postgres supabase/tests/local/credits_parallel.sh
set -euo pipefail
db="${TEST_DB:-saohlin_test}"
case "${PGHOST:-}" in /*|localhost|127.0.0.1) ;; *) echo "refusing: PGHOST must be a local database"; exit 2 ;; esac
q() { psql -X -q -At -v ON_ERROR_STOP=1 -d "$db" -c "$1"; }
u=00000000-0000-0000-0000-00000000c0de
fail=0
check() { if [ "$2" = "$3" ]; then echo "✓ $1 ($2)"; else echo "✗ $1: got $2, expected $3"; fail=1; fi; }
reset() {
  q "delete from auth.users where id = '$u'"
  q "insert into auth.users (id, email) values ('$u', 'parallel@test.local')"
  q "select private.credit_add('$u', 'purchase', $1, 'purchase:parallel')" >/dev/null
}
export db u
trap 'q "delete from auth.users where id = '"'$u'"'" || true' EXIT

# 1. 50 different messages at once, credits for 10.
reset 100
ok=$(seq 50 | xargs -P 50 -I{} psql -X -q -At -d "$db" -c "select private.credit_hold('$u', 'reply', 'reply:p{}', 10) ->> 'ok'" | grep -c true || true)
check "50 messages at once on 100 credits: accepted" "$ok" 10
check "balance and held" "$(q "select balance || '/' || held from public.credit_accounts where user_id = '$u'")" "100/100"

# 2. The same message settled 50 times at once.
reset 100
q "select private.credit_hold('$u', 'reply', 'reply:same', 10)" >/dev/null
sum=$(seq 50 | xargs -P 50 -I{} psql -X -q -At -d "$db" -c "select private.credit_settle('$u', 'reply:same')" | paste -sd+ | bc)
check "one reply settled 50 times at once: charged" "$sum" 10
check "balance and held" "$(q "select balance || '/' || held from public.credit_accounts where user_id = '$u'")" "90/0"

# 3. The same purchase delivered 50 times at once.
reset 100
n=$(seq 50 | xargs -P 50 -I{} psql -X -q -At -d "$db" -c "select private.credit_add('$u', 'purchase', 400, 'purchase:dup')" | grep -c '^t$' || true)
check "one purchase delivered 50 times at once: added" "$n" 1

# 3b. The same store purchase from the webhook and the app, then its refund, 50 times at once.
reset 100
buy() { echo "select public.credits_purchase('$u', '$1', '{\"store\":\"app_store\",\"transactionId\":\"par-$2\",\"productId\":\"saohlin_credits_400\",\"sandbox\":false,\"eventMs\":$3}') ->> 'changed'"; }
q "delete from ops.credit_used"
sum=$(for i in $(seq 50); do buy purchase 1 1; done | xargs -P 50 -d '\n' -I{} psql -X -q -At -d "$db" -c "{}" | paste -sd+ | bc)
check "one store purchase reported 50 times at once: added" "$sum" 400
sum=$(for i in $(seq 25); do buy purchase 2 1; buy refund 2 2; done | xargs -P 50 -d '\n' -I{} psql -X -q -At -d "$db" -c "{}" | paste -sd+ | sed 's/+-/-/g' | bc)
check "a purchase and its refund, 25 times each, mixed: added" "$sum" 0
check "balance" "$(q "select balance from public.credit_accounts where user_id = '$u'")" 500

# 4. Random holds, settles, releases, sweeps and purchases, with repeated keys.
reset 5000
script=$(mktemp)
cat > "$script" <<SQL
\set k random(1, 400)
\set act random(1, 10)
\set amt random(1, 5)
\if :act <= 4
select private.credit_hold('$u', 'reply', 'reply:s' || :k, :amt * 10);
\elif :act <= 7
select private.credit_settle('$u', key) from (select key from public.credit_holds where user_id = '$u' and key = 'reply:s' || :k limit 1) x;
\elif :act <= 9
select private.credit_release('$u', 'reply:s' || :k);
\else
select private.credit_add('$u', 'purchase', 10, 'purchase:s' || :k);
\endif
SQL
errors=$(pgbench -n -f "$script" -c 32 -j 2 -t 300 "$db" 2>&1 | grep -ciE "error|abort|deadlock" || true)
rm -f "$script"
check "9,600 random operations from 32 connections: errors" "$errors" 0
check "accounts that do not match the ledger" "$(q "select count(*) from ops.credit_mismatches()")" 0
check "messages charged more than once" "$(q "select count(*) from (select key from public.credit_ledger where user_id = '$u' group by key having count(*) > 1) x")" 0
exit $fail
