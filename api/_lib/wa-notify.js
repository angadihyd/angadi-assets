// ═══════════════════════════════════════════════════════════════
//  WhatsApp order-status messages for orders placed through the bot.
//
//  When a WhatsApp order changes status anywhere (customer cancels on the
//  website, admin updates it, delivery partner marks it out / delivered),
//  the customer gets a WhatsApp message about it in their language, and
//  after delivery a "How was your order?" rating question.
//
//  WhatsApp rule: a normal message is only allowed within 24 h of the
//  customer's last message. Outside that, the approved template
//  "order_update" is used instead (body: "Update on your Angadi order
//  {{1}}: {{2}}"). If that template isn't approved yet, the send fails
//  quietly and is logged.
//
//  Orders with customer.source === 'whatsapp' get every status message.
//  Orders with customer.source === 'website' (set by api/create-order.js) get
//  'placed', 'out_for_delivery' and 'delivered'. Admin-added orders are never messaged.
//  Never throws: a failed WhatsApp send must not fail the status change.
// ═══════════════════════════════════════════════════════════════

const GRAPH_VERSION = 'v25.0';
// Website orders get these messages (WhatsApp-bot orders get all of them).
const WEB_STATUSES = ['placed', 'out_for_delivery', 'delivered'];

function rupees(n) { return '₹' + Math.round(Number(n || 0)).toLocaleString('en-IN'); }
function formatDay(d) {
  try { return new Date(`${d}T00:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'short' }); }
  catch { return String(d); }
}
function itemLines(o) {
  return (Array.isArray(o.items) ? o.items : []).map((i) => `• ${i.name} × ${i.qty}`).join('\n');
}
function waNumber(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d.length === 10 ? '91' + d : d;
}
function paidOnline(o) { return o.payment !== 'cod' && !!o.payment_id; }

const MESSAGES = {
  en: {
    placed: (o) => `✅ Thank you! Your Angadi order *${o.order_id}* is confirmed.\n\n${itemLines(o)}\n\n*Total: ${rupees(o.total)}* (${paidOnline(o) ? 'paid online' : 'pay on delivery'})`
      + ((o.customer || {}).delivery_date ? `\n🗓 Delivery: ${formatDay(o.customer.delivery_date)}` : '')
      + `\n\nWe'll message you here when it's out for delivery. 🐐`,
    cancelled: (o) => `❌ Your Angadi order *${o.order_id}* has been *cancelled*.\n\nIf this was a mistake, type *hi* to order again, or *talk* to reach our team.`,
    confirmed: (o) => `👍 Your Angadi order *${o.order_id}* is confirmed and will be prepared for delivery.`,
    preparing: (o) => `🔪 Your order *${o.order_id}* is being freshly prepared.`,
    out_for_delivery: (o) => `🛵 Your Angadi order *${o.order_id}* is *out for delivery*!`
      + (paidOnline(o) ? '' : `\nPlease keep ${rupees(o.total)} ready (cash or UPI).`),
    delivered: (o) => `✅ Order *${o.order_id}* delivered. Thank you for choosing Angadi! 🙏\n\n*How was your order?*`,
  },
  te: {
    cancelled: (o) => `❌ మీ అంగడి ఆర్డర్ *${o.order_id}* *రద్దు* అయింది.\n\nపొరపాటు అయితే మళ్ళీ ఆర్డర్ చేయడానికి *hi*, మా టీమ్‌తో మాట్లాడటానికి *talk* అని టైప్ చేయండి.`,
    confirmed: (o) => `👍 మీ అంగడి ఆర్డర్ *${o.order_id}* కన్ఫర్మ్ అయింది, డెలివరీకి సిద్ధం చేస్తున్నాం.`,
    preparing: (o) => `🔪 మీ ఆర్డర్ *${o.order_id}* తాజాగా సిద్ధం అవుతోంది.`,
    out_for_delivery: (o) => `🛵 మీ అంగడి ఆర్డర్ *${o.order_id}* *డెలివరీకి బయలుదేరింది*!`
      + (paidOnline(o) ? '' : `\nదయచేసి ${rupees(o.total)} సిద్ధంగా ఉంచండి (క్యాష్ లేదా UPI).`),
    delivered: (o) => `✅ ఆర్డర్ *${o.order_id}* డెలివరీ అయింది. అంగడిని ఎంచుకున్నందుకు ధన్యవాదాలు! 🙏\n\n*మీ ఆర్డర్ ఎలా ఉంది?*`,
  },
};
// Short words for the template's {{2}} (outside the 24 h window).
const SHORT = {
  placed: 'confirmed — we will message you when it is out for delivery',
  cancelled: 'cancelled', confirmed: 'confirmed', preparing: 'being prepared',
  out_for_delivery: 'out for delivery', delivered: 'delivered — thank you!',
};
const RATE = {
  en: ['😍 Loved it', '🙂 It was okay', '😞 Not happy'],
  te: ['😍 చాలా బాగుంది', '🙂 పర్వాలేదు', '😞 బాగాలేదు'],
};

async function graphSend(payload) {
  const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
  const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${META_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
    signal: AbortSignal.timeout(7000),
  });
  if (!r.ok) console.error('WA status notify failed', r.status, await r.text());
  return r.ok;
}

async function logOut(to, body) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/wa_messages`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify([{ wa_id: to, direction: 'out', sender: 'bot', msg_type: 'status', body: String(body).slice(0, 4000) }]),
    });
  } catch (e) { /* optional */ }
}

// WhatsApp may ACCEPT a free-form message to someone outside the 24 h window
// and then fail to deliver it, so the template must be chosen up front.
// Window open = the customer messaged us in the last 24 h.
async function windowOpen(waId) {
  try {
    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return false;
    const r = await fetch(`${SUPABASE_URL}/rest/v1/wa_customers?wa_id=eq.${encodeURIComponent(waId)}&select=last_inbound_at&limit=1`, {
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
      signal: AbortSignal.timeout(5000),
    });
    const row = r.ok ? (await r.json())[0] : null;
    return !!(row && row.last_inbound_at && Date.now() - new Date(row.last_inbound_at).getTime() < 23.5 * 3600 * 1000);
  } catch (e) { return false; }
}

async function notifyWhatsAppStatus(order, status) {
  try {
    const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
    if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID || !order) return false;
    const c = order.customer || {};
    const web = c.source === 'website' && WEB_STATUSES.includes(status);
    if ((c.source !== 'whatsapp' && !web) || !c.phone) return false;
    const lang = c.lang === 'te' ? 'te' : 'en';
    const make = MESSAGES[lang][status];
    if (!make) return false;
    const to = waNumber(c.phone);
    const text = make(order);

    const tpl = () => graphSend({
      to, type: 'template',
      template: { name: 'order_update', language: { code: 'en' }, components: [{ type: 'body', parameters: [
        { type: 'text', text: String(order.order_id) }, { type: 'text', text: SHORT[status] || status },
      ] }] },
    });

    // Window closed → approved template straight away (no silent undelivered text).
    if (!(await windowOpen(to))) {
      const t = await tpl();
      if (t) await logOut(to, `[template order_update] ${order.order_id}: ${SHORT[status] || status}`);
      return t;
    }

    let ok;
    if (status === 'delivered') {
      ok = await graphSend({
        to, type: 'interactive',
        interactive: {
          type: 'button', body: { text },
          action: { buttons: [5, 3, 1].map((stars, i) => ({ type: 'reply', reply: { id: `rate:${order.order_id}:${stars}`, title: RATE[lang][i] } })) },
        },
      });
    } else {
      ok = await graphSend({ to, type: 'text', text: { body: text } });
    }
    if (ok) { await logOut(to, text); return true; }

    // Probably outside the 24 h window → approved template.
    const tplOk = await tpl();
    if (tplOk) await logOut(to, `[template order_update] ${order.order_id}: ${SHORT[status] || status}`);
    return tplOk;
  } catch (e) {
    console.error('WA status notify error', e);
    return false;
  }
}

module.exports = { notifyWhatsAppStatus, MESSAGES, graphSend, windowOpen, rupees };
