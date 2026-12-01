// ═══════════════════════════════════════════════════════════════
//  POST /api/whatsapp-payment-webhook  (served by api/whatsapp-webhook.js)
//  Lives in _lib so it doesn't count as its own serverless function
//  (Hobby plan cap: 12). vercel.json rewrites the public URL to
//  /api/whatsapp-webhook?razorpay=1, which hands the request here.
//
//  Razorpay calls this when a WhatsApp Payment Link is paid. This
//  mirrors api/razorpay-webhook.js (same HMAC-verify-then-confirm
//  pattern) but matches on razorpay_payment_link_id instead of
//  razorpay_order_id, and additionally sends a WhatsApp confirmation
//  message to the customer once the order flips to 'paid'.
//
//  Required env vars:
//    RAZORPAY_WHATSAPP_WEBHOOK_SECRET   set when you create THIS webhook
//                                        in the Razorpay dashboard (it is
//                                        a separate secret from the one
//                                        used by /api/razorpay-webhook)
//    SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY   (already set for the site)
//    META_ACCESS_TOKEN / META_PHONE_NUMBER_ID   (already set for the bot)
//
//  Webhook URL to register in Razorpay Dashboard → Settings → Webhooks:
//    https://www.angadi.farm/api/whatsapp-payment-webhook
//  Active events: payment_link.paid
// ═══════════════════════════════════════════════════════════════

const crypto = require('crypto');

function readRaw(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sbHeaders(key) {
  return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

async function patchOrderByLinkId(env, linkId, fields) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/orders?razorpay_payment_link_id=eq.${encodeURIComponent(linkId)}`, {
    method: 'PATCH',
    headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=representation' },
    body: JSON.stringify(fields),
  });
}

async function sendWhatsAppText(env, to, body) {
  if (!env.META_ACCESS_TOKEN || !env.META_PHONE_NUMBER_ID) return;
  try {
    await fetch(`https://graph.facebook.com/v25.0/${env.META_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } }),
    });
  } catch (e) { console.error('WA confirmation send failed', e); }
}

// Marks the WhatsApp order paid for a payment link and messages the
// customer. Shared by: this webhook, api/razorpay-webhook.js (when the
// site's existing Razorpay webhook also has payment_link.paid ticked), and
// the bot's "paid?" check. Returns {status, body} for the HTTP caller.
async function markPaymentLinkPaid(env, { linkId, amountPaid, paymentId }) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = env;
  if (!linkId) return { status: 200, body: { error: 'No payment link id in payload' } };
  const lookup = await fetch(
    `${SUPABASE_URL}/rest/v1/orders?razorpay_payment_link_id=eq.${encodeURIComponent(linkId)}&select=order_id,total,status,customer,payment,payment_id`,
    { headers: sbHeaders(SUPABASE_SERVICE_ROLE_KEY) }
  );
  const rows = await lookup.json();
  const order = Array.isArray(rows) ? rows[0] : null;
  if (!order) { console.warn('No matching order for link', linkId); return { status: 200, body: { error: 'Order not found' } }; }
  if (order.status === 'paid' || order.payment_id) return { status: 200, body: { ok: true, note: 'already paid' } };

  const expectedPaise = Math.round(Number(order.total) * 100);
  if (Number(amountPaid) !== expectedPaise) {
    console.error('Amount mismatch', { linkId, amountPaid, expectedPaise });
    await patchOrderByLinkId(env, linkId, { status: 'amount_mismatch', payment_id: paymentId });
    return { status: 200, body: { error: 'Amount mismatch' } };
  }

  // Only flip an order still waiting for payment (not one cancelled meanwhile).
  const upd = await fetch(
    `${SUPABASE_URL}/rest/v1/orders?razorpay_payment_link_id=eq.${encodeURIComponent(linkId)}&status=eq.pending`,
    { method: 'PATCH', headers: { ...sbHeaders(SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=representation' },
      body: JSON.stringify({ status: 'paid', payment_id: paymentId }) }
  );
  if (!upd.ok) {
    console.error('Failed to mark paid', upd.status, await upd.text());
    return { status: 500, body: { error: 'Update failed' } };
  }
  const changed = await upd.json();
  if (!changed.length) {
    console.warn('Payment received for an order that is no longer pending', order.order_id, order.status);
    await patchOrderByLinkId(env, linkId, { payment_id: paymentId });
    if (order.customer?.phone) {
      await sendWhatsAppText(env, order.customer.phone, `We received ₹${Math.round(Number(order.total))} for order *${order.order_id}*, but that order was already ${order.status}. Our team will contact you about it. 🙏`);
    }
    return { status: 200, body: { ok: true, note: 'order not pending' } };
  }
  const phone = order.customer?.phone;
  if (phone) {
    await sendWhatsAppText(env, phone, `✅ Payment of ₹${Math.round(Number(order.total))} received for order *${order.order_id}*!\nYour order is confirmed. We'll message you here when it's out for delivery. 🐐`);
  }
  return { status: 200, body: { ok: true } };
}

// Event payload from Razorpay → markPaymentLinkPaid.
async function processPaymentLinkEvent(env, event) {
  if (event.event !== 'payment_link.paid') return { status: 200, body: { ignored: event.event } };
  const link = event.payload?.payment_link?.entity;
  const payment = event.payload?.payment?.entity;
  return markPaymentLinkPaid(env, {
    linkId: link?.id,
    amountPaid: payment?.amount ?? link?.amount_paid,
    paymentId: payment?.id || null,
  });
}

// Asks Razorpay directly whether a link has been paid (used when the
// customer says they paid, in case the webhook hasn't arrived).
async function checkPaymentLink(env, linkId) {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET || !linkId) return { paid: false };
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
  try {
    const r = await fetch(`https://api.razorpay.com/v1/payment_links/${encodeURIComponent(linkId)}`, { headers: { Authorization: `Basic ${auth}` } });
    const data = await r.json();
    if (!r.ok || data.status !== 'paid') return { paid: false, status: data.status };
    const p = (data.payments || []).find((x) => x.status === 'captured') || (data.payments || [])[0] || {};
    const res = await markPaymentLinkPaid(env, { linkId, amountPaid: data.amount_paid, paymentId: p.payment_id || null });
    return { paid: true, result: res };
  } catch (e) {
    console.error('checkPaymentLink error', e);
    return { paid: false };
  }
}

// Legacy URL /api/whatsapp-payment-webhook (its own Razorpay webhook +
// RAZORPAY_WHATSAPP_WEBHOOK_SECRET). Still works if someone sets it up.
async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  const env = process.env;
  const { RAZORPAY_WHATSAPP_WEBHOOK_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = env;
  if (!RAZORPAY_WHATSAPP_WEBHOOK_SECRET || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('WhatsApp payment webhook not configured');
    res.status(500).json({ error: 'Webhook not configured' });
    return;
  }
  const raw = await readRaw(req);
  const expected = crypto.createHmac('sha256', RAZORPAY_WHATSAPP_WEBHOOK_SECRET).update(raw).digest('hex');
  const received = req.headers['x-razorpay-signature'] || '';
  const valid = received.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
  if (!valid) { console.warn('Invalid WhatsApp payment webhook signature'); res.status(400).json({ error: 'Invalid signature' }); return; }
  let event;
  try { event = JSON.parse(raw); } catch { res.status(400).json({ error: 'Bad payload' }); return; }
  try {
    const out = await processPaymentLinkEvent(env, event);
    res.status(out.status).json(out.body);
  } catch (e) {
    console.error('WhatsApp payment webhook processing error', e);
    res.status(500).json({ error: 'Processing error' });
  }
}

module.exports = handler;
module.exports.processPaymentLinkEvent = processPaymentLinkEvent;
module.exports.checkPaymentLink = checkPaymentLink;
