-- Imported contacts + private send history for WhatsApp marketing.
-- wa_customers has RLS with no public policy, so these stay private.
alter table wa_customers add column if not exists source text;
alter table wa_customers add column if not exists invited_at timestamptz;
alter table wa_customers add column if not exists winback_at timestamptz;
