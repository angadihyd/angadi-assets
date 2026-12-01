-- ═══════════════════════════════════════════════════
--  ANGADI — WhatsApp chat history + language preference
--  Run in: Supabase Dashboard → SQL Editor → Run. Safe to run again.
--
--  wa_messages: every message to/from the bot number, so Admin → Chats can
--  show conversations and staff can reply FROM the Angadi bot number.
--  Service-role only (phone numbers + message text are personal data).
-- ═══════════════════════════════════════════════════
create table if not exists wa_messages (
  id          bigint generated always as identity primary key,
  wa_id       text not null,                 -- customer's WhatsApp number (91XXXXXXXXXX)
  direction   text not null check (direction in ('in', 'out')),
  sender      text default 'bot',            -- 'customer' | 'bot' | 'staff'
  msg_type    text,                          -- text | interactive | location | image | ...
  body        text,                          -- readable text of the message
  created_at  timestamptz default now()
);
create index if not exists wa_messages_thread on wa_messages (wa_id, created_at desc);
create index if not exists wa_messages_recent on wa_messages (created_at desc);
alter table wa_messages enable row level security;   -- no policies: service role only

-- Customer's chosen language ('en' | 'te') and when they last messaged
-- (WhatsApp only allows free replies within 24 h of that).
alter table wa_customers add column if not exists lang text;            -- null until they pick
alter table wa_customers alter column lang drop default;
alter table wa_customers add column if not exists opted_out boolean default false; -- replied STOP to offers
alter table wa_customers add column if not exists last_inbound_at timestamptz;

-- Star ratings asked for after delivery ("How was your order?").
alter table orders add column if not exists wa_rating int;
-- ═══════════════════════════════════════════════════
