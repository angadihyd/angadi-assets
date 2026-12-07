// ═══════════════════════════════════════════════════════════════
//  POST /api/send-otp   — Supabase "Send SMS" auth hook
//  (rewritten by vercel.json to api/whatsapp-webhook.js?otp=1, to stay
//  within the Hobby plan's 12-function limit)
//
//  Supabase can't send SMS by itself. With this hook switched on it
//  calls this endpoint instead of Twilio, and we deliver the login
//  code as a WhatsApp message through the Meta Cloud API (~₹0.12 per
//  code versus ~₹6-7 for an Indian SMS).
//
//  Supabase sends: { user: { phone, ... }, sms: { otp } }
//  signed with the Standard Webhooks scheme (webhook-id,
//  webhook-timestamp, webhook-signature headers).
//
//  Required env vars:
//    SEND_SMS_HOOK_SECRET   the "v1,whsec_..." secret Supabase shows
//                           when you create the hook
//    META_ACCESS_TOKEN, META_PHONE_NUMBER_ID   (same as the ordering bot)
//  Optional:
//    WHATSAPP_OTP_TEMPLATE  approved authentication template name
//                           (default: angadi_login_otp)
//    WHATSAPP_OTP_LANG      template language (default: en)
//
//  The template must be an AUTHENTICATION template with a
//  "copy code" button; Meta supplies the body text.
// ═══════════════════════════════════════════════════════════════

const crypto = require('crypto');
const GRAPH_VERSION = 'v25.0';

function readRaw(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function verifySignature(raw, headers, secret) {
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sigHeader = headers['webhook-signature'] || '';
  if (!id || !ts || !sigHeader) return false;
  // Reject anything older than 5 minutes (replay protection)
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(String(secret).replace(/^v1,whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64');
  return sigHeader.split(' ').some((part) => {
    const sig = part.replace(/^v1,/, '');
    const a = Buffer.from(sig); const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

function fail(res, code, message) {
  res.status(code).json({ error: { http_code: code, message } });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }

  const env = process.env;
  if (!env.SEND_SMS_HOOK_SECRET || !env.META_ACCESS_TOKEN || !env.META_PHONE_NUMBER_ID) {
    fail(res, 500, 'OTP sending is not configured');
    return;
  }

  const raw = await readRaw(req);
  if (!verifySignature(raw, req.headers, env.SEND_SMS_HOOK_SECRET)) {
    fail(res, 401, 'Bad signature');
    return;
  }

  let payload;
  try { payload = JSON.parse(raw); } catch { fail(res, 400, 'Bad JSON'); return; }

  const phone = String(payload?.user?.phone || '').replace(/\D/g, '');
  const otp = String(payload?.sms?.otp || '');
  if (!phone || !otp) { fail(res, 400, 'Missing phone or code'); return; }
  // Indian mobiles only: stops bots running up the bill with foreign numbers.
  if (!/^91[6-9]\d{9}$/.test(phone)) { fail(res, 400, 'Only Indian mobile numbers are supported'); return; }

  const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${env.META_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template: {
        name: env.WHATSAPP_OTP_TEMPLATE || 'angadi_login_otp',
        language: { code: env.WHATSAPP_OTP_LANG || 'en' },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: otp }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: otp }] },
        ],
      },
    }),
  });

  if (!r.ok) {
    console.error('OTP WhatsApp send failed', r.status, await r.text());
    fail(res, 502, 'Could not send the code on WhatsApp. Please try again.');
    return;
  }
  res.status(200).json({});
};
