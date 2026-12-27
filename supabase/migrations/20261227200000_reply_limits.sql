-- The size of one CLAUDIA AI reply, so its cost has a ceiling (about €0.05 on gpt-5.6-terra).
-- Versions B, C and D only. Measured on 156 live D replies (27 Dec 2026):
--   input  13,442 on average, 19,103 at most
--   output 305 on average, 525 at the 95th percentile, 602 at most, hidden reasoning included
-- Input: the oldest messages of the conversation are left out first; the message itself,
-- her instructions and the knowledge base never are. Output: crisis replies are not held to it.
-- Changing a value here needs no deploy; without a row the function uses its old, generous limit.
insert into public.app_config (key, value, description, public) values
  ('chat.reply_max_input',  '20000', 'Most input tokens for one reply (estimated); older messages are left out first', false),
  ('chat.reply_max_output', '1000',  'Most output tokens for one reply, hidden reasoning included; crisis replies are exempt', false)
on conflict (key) do nothing;
