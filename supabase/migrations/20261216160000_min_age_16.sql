-- Minimum age 16 (App Store rating 16+; GDPR digital consent age is 16 in
-- Slovakia and several other EU countries). Must match MIN_AGE in lib/config.ts.
update public.app_config
   set value = '16'
 where key = 'onboarding.min_age';
