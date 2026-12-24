// ═══════════════════════════════════════════════════════════════
//  Sent once when a WEBSITE order is confirmed (COD placed, or online
//  payment received): a WhatsApp message + an email.
//
//  Email uses Resend (https://resend.com). It is OFF until set up:
//    RESEND_API_KEY   API key from Resend
//    EMAIL_FROM       e.g.  Angadi <orders@angadi.farm>  (domain must be
//                     verified in Resend, otherwise Resend rejects it)
//    EMAIL_REPLY_TO   optional, defaults to angadihyd@gmail.com
//  With no RESEND_API_KEY the email step is skipped silently.
//
//  Never throws: a failed message must not fail the order.
// ═══════════════════════════════════════════════════════════════
const { notifyWhatsAppStatus } = require('./wa-notify');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = (n) => '₹' + Math.round(Number(n || 0)).toLocaleString('en-IN');
function day(d) {
  try { return new Date(`${d}T00:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long' }); }
  catch { return String(d); }
}

function buildEmail(o) {
  const c = o.customer || {};
  const paid = o.payment !== 'cod' && !!o.payment_id;
  const rows = (o.items || []).map((i) =>
    `<tr><td style="padding:6px 0">${esc(i.name)} × ${esc(i.qty)}</td><td style="padding:6px 0;text-align:right">${rs(Number(i.price) * Number(i.qty))}</td></tr>`).join('');
  const line = (label, v) => (Number(v) ? `<tr><td style="padding:3px 0;color:#666">${label}</td><td style="padding:3px 0;text-align:right;color:#666">${v < 0 ? '−' : ''}${rs(Math.abs(v))}</td></tr>` : '');
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#222">
<h2 style="color:#a8501f;margin-bottom:4px">Thank you, ${esc(c.name || 'there')}! 🐐</h2>
<p style="margin-top:0">Your Angadi order <b>${esc(o.order_id)}</b> is confirmed.</p>
${c.delivery_date ? `<p>🗓 <b>Delivery:</b> ${esc(day(c.delivery_date))}</p>` : ''}
<table style="width:100%;border-collapse:collapse;border-top:1px solid #ddd;border-bottom:1px solid #ddd">${rows}</table>
<table style="width:100%;border-collapse:collapse;margin-top:8px">
${line('Subtotal', o.subtotal)}${line('Delivery', o.delivery)}${line('Discount', -Number(o.discount || 0))}
<tr><td style="padding:6px 0"><b>Total</b></td><td style="padding:6px 0;text-align:right"><b>${rs(o.total)}</b></td></tr></table>
<p>${paid ? '✅ Paid online.' : `💵 Please keep ${rs(o.total)} ready for the delivery partner (cash or UPI).`}</p>
<p style="color:#666;font-size:13px">We'll also update you on WhatsApp. Questions? Reply to this email or WhatsApp us on +91 99499 50743.</p>
<p style="color:#999;font-size:12px">Angadi · Healthy, Hygienic &amp; Handpicked</p></div>`;
  const text = `Thank you${c.name ? ', ' + c.name : ''}! Your Angadi order ${o.order_id} is confirmed.\n`
    + (c.delivery_date ? `Delivery: ${day(c.delivery_date)}\n` : '')
    + (o.items || []).map((i) => `- ${i.name} x ${i.qty}`).join('\n')
    + `\nTotal: ${rs(o.total)} (${paid ? 'paid online' : 'pay on delivery'})`;
  return { subject: `Your Angadi order ${o.order_id} is confirmed`, html, text };
}

async function sendOrderEmail(order) {
  try {
    const { RESEND_API_KEY, EMAIL_FROM, EMAIL_REPLY_TO } = process.env;
    const c = (order && order.customer) || {};
    if (!RESEND_API_KEY || c.source !== 'website' || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(c.email || '')) return false;
    // Placeholder emails created for WhatsApp-login accounts are not real inboxes.
    if (/@wa\.angadi\.farm$/i.test(c.email)) return false;
    const m = buildEmail(order);
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: EMAIL_FROM || 'Angadi <orders@angadi.farm>',
        to: [c.email], reply_to: EMAIL_REPLY_TO || 'angadihyd@gmail.com',
        subject: m.subject, html: m.html, text: m.text,
      }),
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) console.error('order email failed', r.status, await r.text());
    return r.ok;
  } catch (e) { console.error('order email error', e); return false; }
}

// WhatsApp + email together; each independent.
async function notifyOrderPlaced(order) {
  await Promise.allSettled([notifyWhatsAppStatus(order, 'placed'), sendOrderEmail(order)]);
}

module.exports = { notifyOrderPlaced, sendOrderEmail, buildEmail };
