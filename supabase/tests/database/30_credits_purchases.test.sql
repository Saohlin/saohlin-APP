begin;
select plan(96);

-- a, b, c: ordinary users. t: a tester. u: unlimited test access.
insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data)
select ('00000000-0000-0000-0000-0000000000' || n)::uuid, n || '@test.local',
  '{"profile":{"displayName":"Jana","vocative":"Jano","dateOfBirth":"1990-01-01","gender":"female"},"consent":{"accepted":true}}', '{}'
from unnest(array['a1','a2','a3','a4','a5']) n;
select ops.set_tester('a4@test.local', true);

create function pg_temp.a() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a1'::uuid $$;
create function pg_temp.b() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a2'::uuid $$;
create function pg_temp.c() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a3'::uuid $$;
create function pg_temp.t() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000000a4'::uuid $$;
create function pg_temp.bal(u uuid) returns int language sql as $$
  select coalesce((select balance from public.credit_accounts where user_id = u), 0) $$;
create function pg_temp.buy(u uuid, kind text, tx text, ms bigint default null, more jsonb default '{}') returns text language sql as $$
  select coalesce(r ->> 'changed', r ->> 'reason') || coalesce(' ' || (r ->> 'note'), '')
  from public.credits_purchase(u, kind, jsonb_build_object('store', 'app_store', 'transactionId', tx,
    'productId', 'saohlin_credits_400', 'sandbox', false, 'eventMs', ms) || more) r $$;

-- Packs --------------------------------------------------------------------------------------
select is((select string_agg(product_id || '=' || credits, ' ' order by position) from public.credit_products),
  'saohlin_credits_400=400 saohlin_credits_850=850 saohlin_credits_2200=2200 saohlin_credits_4000=4000', 'the four packs');
select is(public.payments_config() ->> 'syncPurchases', 'false', 'adding packs from the app''s request starts off');
select is(jsonb_array_length(public.payments_config() -> 'packs'), 4, 'the function gets the list of packs');
select is(public.payments_config() ->> 'entitlement', 'members', 'the entitlement is unchanged');

-- Purchase --------------------------------------------------------------------------------------
select is(pg_temp.buy(pg_temp.a(), 'purchase', 'p1', 10,
  '{"price":129,"priceUsd":5.8,"currency":"CZK","taxRate":0.1736,"storeRate":0.1239,"purchasedMs":1798000000000}'), '400', 'a pack adds 400');
select is(pg_temp.bal(pg_temp.a()), 400, 'balance 400, although there is no membership: it is paid for');
select is(pg_temp.buy(pg_temp.a(), 'purchase', 'p1', 10), '0', 'the same event again adds nothing');
select is(pg_temp.buy(pg_temp.a(), 'purchase', 'p1'), '0', 'nor does the app reporting it');
select is(pg_temp.bal(pg_temp.a()), 400, 'balance still 400');
select is((select kind || ' ' || amount || ' ' || key from public.credit_ledger where user_id = pg_temp.a()),
  'purchase 400 purchase:app_store:p1', 'one ledger entry, named after the store transaction');
select is((select row(price, currency, price_usd, tax_rate, store_rate, purchased_at)::text from public.credit_purchases where transaction_id = 'p1'),
  row(129.0000::numeric(12,4), 'CZK', 5.8::numeric(12,4), 0.1736::numeric(6,4), 0.1239::numeric(6,4), to_timestamp(1798000000))::text, 'price, currency and fees are kept');
select is(pg_temp.buy(pg_temp.a(), 'purchase', 'p1', 10, '{"store":"play_store"}'), '400', 'the same number in another store is another purchase');
select is(pg_temp.buy(pg_temp.a(), 'purchase', 'p2', 10, '{"productId":"saohlin_credits_4000","quantity":2}'), '8000', 'quantity 2 counts twice');
select is(pg_temp.bal(pg_temp.a()), 8800, 'balance adds up');
select is(pg_temp.buy(pg_temp.a(), 'purchase', 'p3', 10, '{"productId":"free_million"}'), 'unknown_product', 'an unknown product adds nothing');
select is(pg_temp.buy('00000000-0000-0000-0000-0000000000ff', 'purchase', 'p3', 10), 'no_user', 'an unknown user adds nothing');
select is((select count(*)::int from public.credit_purchases where transaction_id = 'p3'), 0, 'and nothing is stored for either');
update public.credit_products set active = false where product_id = 'saohlin_credits_850';
select is(pg_temp.buy(pg_temp.b(), 'purchase', 'p4', 10, '{"productId":"saohlin_credits_850"}'), '850', 'a pack taken off sale still counts when paid for');
update public.credit_products set active = true, credits = 900 where product_id = 'saohlin_credits_850';
select is(pg_temp.buy(pg_temp.b(), 'purchase', 'p4', 10, '{"productId":"saohlin_credits_850"}'), '0', 'changing a pack does not change old purchases');
select is(pg_temp.buy(pg_temp.b(), 'refund', 'p4', 20, '{"productId":"saohlin_credits_850"}'), '-850', 'a refund takes what was given then');
update public.credit_products set credits = 850 where product_id = 'saohlin_credits_850';
select throws_ok($$ select pg_temp.buy(pg_temp.a(), 'gift', 'x') $$, '22023', null, 'an unknown kind is refused');
select throws_ok($$ select pg_temp.buy(pg_temp.a(), 'purchase', null) $$, '22023', null, 'no transaction is refused');
select throws_ok($$ select pg_temp.buy(pg_temp.a(), 'purchase', 'x', 1, '{"store":"promotional"}') $$, '23514', null, 'a gift from the dashboard is not a purchase');
select throws_ok($$ select pg_temp.buy(pg_temp.t(), 'purchase', 'x', 1, '{"store":"test_store"}') $$, '22023', null, 'the test store can only be a test');

-- The app first (no price), the webhook second ----------------------------------------------------
select is(pg_temp.buy(pg_temp.c(), 'purchase', 'q1'), '400', 'the app is first: credited at once');
select is(pg_temp.buy(pg_temp.c(), 'purchase', 'q1', 5, '{"price":129,"currency":"CZK"}'), '0', 'the webhook adds nothing');
select is((select price::int || currency from public.credit_purchases where transaction_id = 'q1'), '129CZK', 'but fills in the price');

-- Refund, reversal, any order -----------------------------------------------------------------------
select is(pg_temp.buy(pg_temp.c(), 'refund', 'q1', 100), '-400', 'a refund takes 400 back');
select is(pg_temp.buy(pg_temp.c(), 'refund', 'q1', 100), '0', 'only once');
select is(pg_temp.buy(pg_temp.c(), 'purchase', 'q1', 5), '0', 'the purchase event again does not bring them back');
select is(pg_temp.bal(pg_temp.c()), 0, 'balance 0');
select is(pg_temp.buy(pg_temp.c(), 'reversed', 'q1', 200), '400', 'a reversed refund gives them again');
select is(pg_temp.buy(pg_temp.c(), 'refund', 'q1', 100), '0', 'the old refund, late, changes nothing');
select is(pg_temp.buy(pg_temp.c(), 'refund', 'q1', 300), '-400', 'a new refund does');
select is(pg_temp.buy(pg_temp.c(), 'reversed', 'q1', 400), '400', 'and a new reversal');
select is((select string_agg(kind || amount, ' ' order by id) from public.credit_ledger where user_id = pg_temp.c()),
  'purchase400 refund-400 refund_reversed400 refund-400 refund_reversed400', 'every step is in the ledger');

select is(pg_temp.buy(pg_temp.c(), 'refund', 'q2', 100), '0', 'a refund before its purchase takes nothing');
select is(pg_temp.buy(pg_temp.c(), 'purchase', 'q2', 50), '0', 'and the late purchase adds nothing');
select is(pg_temp.buy(pg_temp.c(), 'reversed', 'q2', 150), '400', 'until the refund is reversed');
select is((select kind from public.credit_ledger where key = 'purchase:app_store:q2'), 'purchase', 'which is its first credit');
select is(pg_temp.buy(pg_temp.c(), 'reversed', 'q3', 200), '0', 'reversal first: nothing known yet');
select is(pg_temp.buy(pg_temp.c(), 'refund', 'q3', 100), '0', 'its older refund is ignored');
select is(pg_temp.buy(pg_temp.c(), 'purchase', 'q3', 50), '400', 'the purchase then counts');
select is(pg_temp.bal(pg_temp.c()), 1200, 'balance 1200');

-- Refund after spending
update public.app_config set value = '"all"' where key = 'credits.access';
select is(pg_temp.buy(pg_temp.b(), 'purchase', 's1', 10), '400', 'b buys 400');
select private.credit_hold(pg_temp.b(), 'reply', 'reply:s1', 10);
select private.credit_settle(pg_temp.b(), 'reply:s1');
select is(pg_temp.buy(pg_temp.b(), 'refund', 's1', 20), '-400', 'refunded after one reply');
select is(pg_temp.bal(pg_temp.b()), -10, 'the balance goes below zero');
select is(private.credit_hold(pg_temp.b(), 'reply', 'reply:s2', 10) ->> 'ok', 'false', 'and nothing can be spent');
select is(pg_temp.buy(pg_temp.b(), 'purchase', 's2', 30), '400', 'the next pack');
select is(pg_temp.bal(pg_temp.b()), 390, 'covers the debt first');

-- Another account -----------------------------------------------------------------------------------
select is(pg_temp.buy(pg_temp.b(), 'purchase', 'q3', 60), '0 other_account', 'restored on another account: nothing');
select is(pg_temp.bal(pg_temp.b()), 390, 'that balance is unchanged');
select is(pg_temp.buy(pg_temp.b(), 'refund', 'q3', 300), '-400 other_account', 'a refund reported there');
select is(pg_temp.bal(pg_temp.c()), 800, 'is taken from the buyer');
select is(pg_temp.bal(pg_temp.b()), 390, 'not from the other');

-- Test purchases ---------------------------------------------------------------------------------------
select is(pg_temp.buy(pg_temp.a(), 'purchase', 't1', 1, '{"sandbox":true}'), '0 sandbox_ignored', 'a test purchase gives an ordinary user nothing');
select is(pg_temp.buy(pg_temp.t(), 'purchase', 't2', 1, '{"sandbox":true}'), '400', 'a tester gets the credits');
select is(pg_temp.buy(pg_temp.t(), 'purchase', 't3', 1, '{"sandbox":true,"store":"test_store"}'), '400', 'also from the test store');
update public.app_config set value = jsonb_build_array(pg_temp.a()) where key = 'credits.sandbox_accounts';
select is(pg_temp.buy(pg_temp.a(), 'purchase', 't1', 1, '{"sandbox":true}'), '400', 'a listed account (App Review) too, once it is listed');
update public.app_config set value = '"typo"' where key = 'credits.sandbox_accounts';
select is(pg_temp.buy(pg_temp.a(), 'purchase', 't4', 1, '{"sandbox":true}'), '0 sandbox_ignored', 'a broken list means nobody');
select ops.set_tester('a4@test.local', false);
select is(pg_temp.buy(pg_temp.t(), 'purchase', 't2', 1, '{"sandbox":true}'), '0', 'no longer a tester: what was given stays');
select ops.set_tester('a4@test.local', true);

-- Welcome credits ------------------------------------------------------------------------------------------
create function pg_temp.pay(u uuid, active boolean, ev text, type text, wkey text, test boolean default false) returns text language sql as $$
  select public.payments_apply(u, active, 'saohlin_monthly', 'app_store', now() + interval '20 days', true, ev, type, false, wkey, test) ->> 'ok' $$;
create function pg_temp.welcome(u uuid) returns int language sql as $$
  select coalesce(sum(amount), 0)::int from public.credit_ledger where user_id = u and kind = 'welcome' $$;
update public.app_config set value = '"off"' where key = 'credits.access';
select pg_temp.pay(pg_temp.a(), true, 'w0', 'INITIAL_PURCHASE', 'app_store:100');
select is(pg_temp.welcome(pg_temp.a()), 0, 'credits off: no welcome credits');
update public.app_config set value = '"all"' where key = 'credits.access';
select is(pg_temp.pay(pg_temp.a(), true, 'w1', 'RENEWAL', 'app_store:100'), 'true', 'a member at the next event');
select is(pg_temp.welcome(pg_temp.a()), 100, 'gets 100 welcome credits');
select pg_temp.pay(pg_temp.a(), true, 'w1', 'RENEWAL', 'app_store:100');
select pg_temp.pay(pg_temp.a(), true, 'w2', 'RENEWAL', 'app_store:100');
select pg_temp.pay(pg_temp.a(), true, 'w3', 'INITIAL_PURCHASE', 'app_store:101');
select is(pg_temp.welcome(pg_temp.a()), 100, 'once: not at a renewal, not for a second subscription');
select pg_temp.pay(pg_temp.b(), true, 'w4', 'RENEWAL', 'app_store:100');
select is(pg_temp.welcome(pg_temp.b()), 0, 'the same subscription on another account brings none');
select pg_temp.pay(pg_temp.c(), true, null, null, null);
select is(pg_temp.welcome(pg_temp.c()), 0, 'the app''s own sync brings none: the webhook does');
select pg_temp.pay(pg_temp.c(), false, 'w5', 'EXPIRATION', 'app_store:300');
select is(pg_temp.welcome(pg_temp.c()), 0, 'an ended membership brings none');
select pg_temp.pay(pg_temp.c(), true, 'w6', 'INITIAL_PURCHASE', 'app_store:300', true);
select is(pg_temp.welcome(pg_temp.c()), 0, 'a test subscription brings none');
select pg_temp.pay(pg_temp.c(), true, 'w7', 'INITIAL_PURCHASE', 'app_store:300');
select is(pg_temp.welcome(pg_temp.c()), 100, 'and has not used it up: the real one does');
select pg_temp.pay(pg_temp.t(), true, 'w8', 'INITIAL_PURCHASE', 'app_store:400', true);
select is(pg_temp.welcome(pg_temp.t()), 100, 'a tester gets them for a test subscription');

-- A deleted account ----------------------------------------------------------------------------------------
delete from auth.users where id = pg_temp.c();
select is((select count(*)::int from public.credit_purchases where user_id = pg_temp.c()), 0, 'deleting the account deletes its purchases');
select is(pg_temp.buy(pg_temp.b(), 'purchase', 'q1', 5), '0 used_by_deleted_account', 'they cannot be credited to a new account');
select is(pg_temp.buy(pg_temp.b(), 'refund', 'q1', 900), '0 used_by_deleted_account', 'nor taken from one');
select pg_temp.pay(pg_temp.b(), true, 'w9', 'RENEWAL', 'app_store:300');
select is(pg_temp.welcome(pg_temp.b()), 0, 'nor does its subscription bring welcome credits again');
select ok(not exists (select 1 from ops.credit_used where fingerprint !~ '^[0-9a-f]{64}$'), 'only fingerprints remain');
select is((select count(*)::int from information_schema.columns where table_schema = 'ops' and table_name = 'credit_used'), 2, 'without a user');

-- Event details -----------------------------------------------------------------------------------------------
select public.payments_event('w1', pg_temp.a(), 'RENEWAL', '{"productId":"saohlin_monthly","store":"app_store","sandbox":false,"price":220,"priceUsd":10.1,"currency":"CZK","taxRate":0.17,"storeRate":0.12}');
select is((select row(type, product_id, price::int, currency, sandbox)::text from ops.payment_events where id = 'w1'),
  '(RENEWAL,saohlin_monthly,220,CZK,f)', 'price and product are added to the event');
select public.payments_event('new', pg_temp.a(), 'CANCELLATION', '{"productId":"saohlin_monthly","sandbox":false,"reason":"CUSTOMER_SUPPORT","price":-220,"currency":"CZK"}');
select is((select reason || price::int from ops.payment_events where id = 'new'), 'CUSTOMER_SUPPORT-220', 'an event not stored before is stored, a refund is negative');
select public.payments_event('gone', '00000000-0000-0000-0000-0000000000ff', 'RENEWAL', '{}');
select ok((select user_id is null from ops.payment_events where id = 'gone'), 'of a deleted user: without the user');

-- Nightly check -------------------------------------------------------------------------------------------------
select is(public.purchases_missing('[{"store":"app_store","transactionId":"p1"},{"store":"app_store","transactionId":"q1"},{"store":"app_store","transactionId":"zz"}]'),
  '["zz"]'::jsonb, 'finds the purchase nobody told us about; one of a deleted account is known');
select pg_temp.buy(pg_temp.a(), 'refund', 'zz', 5);
select is(public.purchases_missing('[{"store":"app_store","transactionId":"zz"}]'), '["zz"]'::jsonb, 'also when only its refund arrived');
select is(public.purchases_missing('[]'), '[]'::jsonb, 'nothing to compare');
select ok(pg_temp.a() in (select public.purchases_people()), 'members are checked');
update public.entitlements set period_ends_at = now() - interval '36 days' where user_id = pg_temp.a();
select ok(pg_temp.a() not in (select public.purchases_people()), 'not those who left long ago');
select public.purchases_checked(3, 2, 1, 0, 0);
select is((select missing from ops.purchase_checks), 1, 'the result is kept for the admin page');
select lives_ok($$ select ops.purchases_tick() $$, 'without a secret the nightly job does nothing');

-- By hand ----------------------------------------------------------------------------------------------------------
select is(ops.correct_credits('A4@test.local ', 50, 'Test'), 'balance now ' || pg_temp.bal(pg_temp.t()), 'credits by hand');
select is(ops.correct_credits('nobody@test.local', 50, 'Test'), 'no account with that email', 'a typo in the email is told');
select throws_ok($$ select ops.correct_credits('a4@test.local', 50, null) $$, '23514', null, 'a reason is needed');

-- Books and rights ---------------------------------------------------------------------------------------------------
select is((select count(*)::int from ops.credit_mismatches()), 0, 'every balance matches its ledger');
select is((select count(*)::int from public.credit_purchases p where p.applied <> (select coalesce(sum(l.amount), 0) from public.credit_ledger l
  where l.key like '%:' || p.store || ':' || p.transaction_id or l.key like '%:' || p.store || ':' || p.transaction_id || ':%')), 0, 'every purchase matches its entries');
select ok(not exists (select 1 from unnest(array['public.credits_purchase(uuid,text,jsonb)', 'public.payments_event(text,uuid,text,jsonb)',
    'public.purchases_people(integer)', 'public.purchases_missing(jsonb)', 'public.purchases_checked(integer,integer,integer,integer,integer)',
    'public.payments_apply(uuid,boolean,text,text,timestamptz,boolean,text,text,boolean,text,boolean)']) f, unnest(array['anon', 'authenticated']) r
  where has_function_privilege(r, f, 'execute')), 'users cannot call any of it');
select ok(not has_table_privilege('authenticated', 'public.credit_purchases', 'select')
  and not has_table_privilege('service_role', 'public.credit_purchases', 'insert'), 'nobody writes or reads purchases directly');
select ok(has_table_privilege('authenticated', 'public.credit_products', 'select')
  and not has_table_privilege('authenticated', 'public.credit_products', 'update'), 'the app can read the packs, not change them');
select ok(has_function_privilege('service_role', 'public.credits_purchase(uuid,text,jsonb)', 'execute'), 'the function can');

select * from finish();
rollback;
