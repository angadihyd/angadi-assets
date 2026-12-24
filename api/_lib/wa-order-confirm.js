// ═══════════════════════════════════════════════════════════════
//  "Confirm on WhatsApp" from the order page (order-confirm.html).
//
//  The customer taps the button, WhatsApp opens with
//  "Hi! My Angadi order ANG-XXXXX-XXXXX is confirmed…", they press Send.
//  Because THEY messaged us first, the 24 h window is open and the bot
//  can reply with the full confirmation, no template needed.
//
//  Privacy: the order is only described if the sender's WhatsApp number
//  matches the phone on the order (last 10 digits).
// ═══════════════════════════════════════════════════════════════
const { MESSAGES } = require('./wa-notify');

const ID_RE = /\bANG-[A-Z0-9]{5}-[A-Z0-9]{5}\b/i;

function isOrderConfirmRequest(text) {
  const t = String(text || '');
  return /angadi order/i.test(t) && ID_RE.test(t);
}

async function buildReply(env, from, text) {
  const id = String(text).match(ID_RE)[0].toUpperCase();
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(id)}&select=order_id,items,total,payment,payment_id,status,customer&limit=1`,
    { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } });
  const rows = r.ok ? await r.json() : [];
  const o = Array.isArray(rows) ? rows[0] : null;
  const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  if (!o || last10(o.customer && o.customer.phone) !== last10(from)) {
    return `Sorry, we couldn't find order *${id}* under this WhatsApp number. Type *talk* to reach our team.`;
  }
  if (o.status === 'cancelled') return `Order *${id}* has been cancelled. Type *hi* to order again, or *talk* to reach our team.`;
  if (o.status === 'pending') return `We haven't received the payment for order *${id}* yet. If you've already paid, it will confirm in a minute — or type *talk* to reach our team.`;
  return MESSAGES.en.placed(o);
}

module.exports = { isOrderConfirmRequest, buildReply };
