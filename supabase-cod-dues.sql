-- ═══════════════════════════════════════════════════
--  ANGADI — Cash-on-delivery collection + unpaid dues
--  Run in: Supabase Dashboard → SQL Editor → Run
--  Safe to run more than once.
--
--  When a partner delivers a pay-on-delivery order, they now record how it
--  was paid. Orders marked 'unpaid' become dues: they show up in
--  Admin → Dues, and that phone number can't choose Cash on Delivery again
--  (on the website or the WhatsApp bot) until the admin marks it paid.
--
--  cod_collection values:
--    cash        — cash handed over at the door
--    upi         — paid by UPI at the door
--    unpaid      — customer took the order but did not pay (a due)
--    paid_later  — was unpaid, admin has since marked it paid
-- ═══════════════════════════════════════════════════
alter table orders add column if not exists cod_collection   text;
alter table orders add column if not exists cod_collected_at timestamptz;
alter table orders add column if not exists cod_collected_by text;

alter table orders drop constraint if exists orders_cod_collection_check;
alter table orders add constraint orders_cod_collection_check
  check (cod_collection is null or cod_collection in ('cash', 'upi', 'unpaid', 'paid_later'));

-- Dues are looked up by phone at checkout; keep that lookup cheap.
create index if not exists orders_cod_unpaid
  on orders ((customer->>'phone'))
  where cod_collection = 'unpaid';
-- ═══════════════════════════════════════════════════
