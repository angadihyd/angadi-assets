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
//  Only orders with customer.source === 'whatsapp' are messaged.
//  Never throws: a failed WhatsApp send must not fail the status change.
// ═══════════════════════════════════════════════════════════════

const GRAPH_VERSION = 'v25.0';

function rupees(n) { return '₹' + Math.round(Number(n || 0)).toLocaleString('en-IN'); }
function paidOnline(o) { return o.payment !== 'cod' && !!o.payment_id; }

const MESSAGES = {
  en: {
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

async function notifyWhatsAppStatus(order, status) {
  try {
    const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
    if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID || !order) return false;
    const c = order.customer || {};
    if (c.source !== 'whatsapp' || !c.phone) return false;
    const lang = c.lang === 'te' ? 'te' : 'en';
    const make = MESSAGES[lang][status];
    if (!make) return false;
    const to = String(c.phone);
    const text = make(order);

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
    const tplOk = await graphSend({
      to, type: 'template',
      template: { name: 'order_update', language: { code: 'en' }, components: [{ type: 'body', parameters: [
        { type: 'text', text: String(order.order_id) }, { type: 'text', text: SHORT[status] || status },
      ] }] },
    });
    if (tplOk) await logOut(to, `[template order_update] ${order.order_id}: ${SHORT[status] || status}`);
    return tplOk;
  } catch (e) {
    console.error('WA status notify error', e);
    return false;
  }
}

module.exports = { notifyWhatsAppStatus, MESSAGES };
