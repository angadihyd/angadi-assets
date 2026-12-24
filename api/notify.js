// Receives a Supabase Database Webhook on the `orders` table (INSERT + UPDATE)
// and sends Web Push to the right audience.
//   - New order (INSERT)            → push to all admins
//   - Order becomes 'ready' (UPDATE)→ push to all delivery partners
// Required Vercel env vars: VAPID_PUBLIC, VAPID_PRIVATE, (optional) VAPID_SUBJECT
// ORDER_WEBHOOK_SECRET: once set, requests must send the same value in an
// `x-webhook-secret` header (added on the Supabase webhook). Until it is set,
// unsigned requests are accepted so no order notification is lost in rollout.
const crypto = require('crypto');
const webpush = require('web-push');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ijvkvgmzjjhwvrwtladj.supabase.co';
// Service-role key: push_subscriptions is no longer publicly readable.
const DB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Public key is safe to ship; private key MUST come from a Vercel env var (secret).
const VAPID_PUBLIC  = process.env.VAPID_PUBLIC  || 'BPiQcgEVyRxp96djwa3O-eX7XSOvp5lN4PTpP9V1QN2EKBZ9kOINNdK-bppKo4qGOgYrzO3HPaasuBdWjMTVTuQ';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE;
if (VAPID_PRIVATE) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:angadihyd@gmail.com', VAPID_PUBLIC, VAPID_PRIVATE);
}

function authorized(req) {
  const secret = (process.env.ORDER_WEBHOOK_SECRET || '').trim();
  if (!secret) return true;
  // Hash both sides so timingSafeEqual gets equal-length buffers.
  const hash = v => crypto.createHash('sha256').update(v).digest();
  const given = String((req.headers && req.headers['x-webhook-secret']) || '').trim();
  return crypto.timingSafeEqual(hash(given), hash(secret));
}

async function subsFor(role) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?select=*&role=eq.' + role, {
    headers: { apikey: DB_KEY, Authorization: 'Bearer ' + DB_KEY }
  });
  return r.ok ? r.json() : [];
}
async function deleteSub(endpoint) {
  await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?endpoint=eq.' + encodeURIComponent(endpoint), {
    method: 'DELETE', headers: { apikey: DB_KEY, Authorization: 'Bearer ' + DB_KEY }
  });
}

module.exports = async (req, res) => {
  try {
    if (!authorized(req)) {
      // Shows in Vercel logs if the two values ever stop matching.
      console.warn('notify: rejected request with missing or wrong x-webhook-secret');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    if (!VAPID_PRIVATE) { res.status(200).json({ error: 'VAPID_PRIVATE env not set on Vercel' }); return; }
    if (!DB_KEY) { res.status(200).json({ error: 'SUPABASE_SERVICE_ROLE_KEY env not set on Vercel' }); return; }
    const payload = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const type = payload.type;
    const rec  = payload.record || {};
    const old  = payload.old_record || {};

    let role, title, body, url;
    if (type === 'INSERT' && rec.payment === 'cod') {
      // COD is confirmed the moment it's placed (create-order.js inserts it
      // as status 'confirmed_cod' directly) — safe to notify immediately.
      role = 'admin';
      title = '🛒 New Angadi Order';
      body = `${(rec.customer && rec.customer.name) || 'Customer'} · ₹${rec.total || 0} · COD`;
      url = '/admin/orders.html';
    } else if (type === 'INSERT' && rec.payment !== 'cod') {
      // A Razorpay order row is inserted as 'pending' the instant checkout
      // *starts* — before the customer has actually paid (or even if they
      // abandon it). Notifying here previously told the admin "Paid" for an
      // order nobody had paid for yet. Wait for the UPDATE to 'paid' below.
      res.status(200).json({ skipped: 'razorpay order pending payment' });
      return;
    } else if (type === 'UPDATE' && rec.status === 'paid' && old.status !== 'paid') {
      // This is the actual moment money was captured (set by
      // verify-payment.js / razorpay-webhook.js) — the real "new paid order".
      role = 'admin';
      const wasPayLater = old.status === 'confirmed_cod';
      title = wasPayLater ? '💰 Pay-later order is now PAID' : '🛒 New Angadi Order';
      body = wasPayLater
        // Otherwise the delivery partner would still turn up asking for cash.
        ? `${(rec.customer && rec.customer.name) || 'Customer'} · ₹${rec.total || 0} · paid online — do NOT collect cash`
        : `${(rec.customer && rec.customer.name) || 'Customer'} · ₹${rec.total || 0} · Paid`;
      url = '/admin/orders.html';
    } else if (type === 'UPDATE' && rec.status === 'cancelled' && old.status !== 'cancelled' && rec.payment !== 'cod' && rec.payment_id) {
      // A customer can cancel their own order from my-orders. If they already
      // paid online, a refund is owed and nothing else would tell anyone.
      role = 'admin';
      title = '↩️ Paid order cancelled — refund due';
      body = `${(rec.customer && rec.customer.name) || 'Customer'} · ₹${rec.total || 0} · refund not yet issued`;
      url = '/admin/orders.html';
    } else if (type === 'UPDATE' && rec.status === 'ready' && old.status !== 'ready') {
      role = 'partner';
      title = '🛵 New delivery available';
      const area = (rec.customer && rec.customer.address && rec.customer.address.area) || '';
      body = `${(rec.customer && rec.customer.name) || ''} · ${area} · ₹${rec.total || 0}`;
      url = '/admin/delivery-partner.html';
    } else {
      res.status(200).json({ skipped: true });
      return;
    }

    // Orders the admin typed in (WF-, admin/new-order.html) or imported from a
    // sheet (WA-, delivery-day.html and _lib/sheet-orders.js) are already known
    // to the admin. Website and WhatsApp-bot orders are ANG-.
    if (role === 'admin' && /^(WF|WA)-/.test(rec.order_id || '')) {
      res.status(200).json({ skipped: 'admin-added order' });
      return;
    }

    const subs = await subsFor(role);
    const data = JSON.stringify({ title, body, url });
    let sent = 0;
    await Promise.all((subs || []).map(s =>
      webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, data)
        .then(() => { sent++; })
        .catch(async err => {
          if (err && (err.statusCode === 404 || err.statusCode === 410)) await deleteSub(s.endpoint);
        })
    ));
    res.status(200).json({ role, sent, total: (subs || []).length });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
};
