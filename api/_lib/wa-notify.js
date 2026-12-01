// ═══════════════════════════════════════════════════════════════
//  WhatsApp order-status messages for orders placed through the bot.
//
//  When a WhatsApp order changes status anywhere (customer cancels on the
//  website, admin updates it, delivery partner marks it out / delivered),
//  the customer gets a WhatsApp message about it, instead of the chat still
//  saying "Order confirmed".
//
//  Only orders with customer.source === 'whatsapp' are messaged: those
//  customers have been chatting with the bot recently, so a normal text
//  message is allowed. (Messaging a website-only customer out of the blue
//  would need a pre-approved Meta template.)
//
//  Never throws: a failed WhatsApp send must not fail the status change.
// ═══════════════════════════════════════════════════════════════

const GRAPH_VERSION = 'v25.0';

function rupees(n) { return '₹' + Math.round(Number(n || 0)).toLocaleString('en-IN'); }

function paidOnline(o) { return o.payment !== 'cod' && !!o.payment_id; }

const MESSAGES = {
  cancelled: (o) => `❌ Your Angadi order *${o.order_id}* has been *cancelled*.\n\nIf this was a mistake, type *hi* to order again, or *talk* to reach our team.`,
  confirmed: (o) => `👍 Your Angadi order *${o.order_id}* is confirmed and will be prepared for delivery.`,
  preparing: (o) => `🔪 Your order *${o.order_id}* is being freshly prepared.`,
  out_for_delivery: (o) => `🛵 Your Angadi order *${o.order_id}* is *out for delivery*!`
    + (paidOnline(o) ? '' : `\nPlease keep ${rupees(o.total)} ready (cash or UPI).`),
  delivered: (o) => `✅ Order *${o.order_id}* delivered. Thank you for choosing Angadi! 🙏\n\nType *hi* anytime to order again.`,
};

async function notifyWhatsAppStatus(order, status) {
  try {
    const { META_ACCESS_TOKEN, META_PHONE_NUMBER_ID } = process.env;
    if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID || !order) return false;
    const c = order.customer || {};
    if (c.source !== 'whatsapp' || !c.phone) return false;
    const make = MESSAGES[status];
    if (!make) return false;
    const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${META_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: String(c.phone), type: 'text', text: { body: make(order) } }),
    });
    if (!r.ok) console.error('WA status notify failed', status, r.status, await r.text());
    return r.ok;
  } catch (e) {
    console.error('WA status notify error', e);
    return false;
  }
}

module.exports = { notifyWhatsAppStatus, MESSAGES };
