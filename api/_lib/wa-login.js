// ═══════════════════════════════════════════════════════════════
//  "Login with WhatsApp"  (used by api/whatsapp-webhook.js)
//
//  The customer taps the button on login.html, WhatsApp opens with
//  "LOGIN checkout" typed in, they press Send. WhatsApp itself tells
//  us which phone sent it, so that number is verified. Because THEY
//  messaged us first, the bot may reply freely (no template needed).
//
//  We reply with a one-time link. The link carries a Supabase token
//  made with the admin "generate_link" API, so Supabase itself makes
//  it single-use and time-limited. login.html swaps it for a session.
//
//  The account is keyed on the phone number. Supabase needs an email,
//  so we give each phone a private placeholder address
//  wa-<hmac>@wa.angadi.farm. The hmac uses a server-only secret, so
//  nobody can pre-register a customer's placeholder address.
//  Pages treat @wa.angadi.farm addresses as "no email".
// ═══════════════════════════════════════════════════════════════

const crypto = require('crypto');

const REDIRECTS = {
  checkout: 'checkout.html',
  cart: 'cart.html',
  orders: 'my-orders.html',
  profile: 'my-profile.html',
  shop: 'shop.html',
};
const SITE = 'https://www.angadi.farm';

function isLoginRequest(text) {
  return /^\s*login\b/i.test(String(text || ''));
}

function placeholderEmail(env, phone10) {
  const h = crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY)
    .update('wa-login:' + phone10).digest('hex').slice(0, 24);
  return `wa-${h}@wa.angadi.farm`;
}

// send(text) delivers a WhatsApp text without writing it to the chat
// history (the link is a login credential).
async function handleLogin(env, from, text, profileName, send) {
  const phone10 = String(from || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone10) || !String(from).startsWith('91')) {
    await send('Login with WhatsApp works for Indian mobile numbers only.');
    return;
  }
  const m = String(text).match(/^\s*login\b\s*([a-z]*)/i);
  const redirect = REDIRECTS[(m && m[1] || '').toLowerCase()] || 'shop.html';

  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      type: 'magiclink',
      email: placeholderEmail(env, phone10),
      // Only used when the account is created for the first time.
      data: { name: String(profileName || '').slice(0, 60), phone: '+91' + phone10, via: 'whatsapp' },
    }),
  });
  const j = await r.json().catch(() => ({}));
  const props = j.properties || j;
  const token = props.hashed_token;
  if (!r.ok || !token) {
    console.error('WA login link failed', r.status, JSON.stringify(j).slice(0, 300));
    await send('Sorry, we could not log you in just now. Please try again in a minute, or type *talk* to reach us.');
    return;
  }
  const type = ['magiclink', 'signup', 'email'].includes(props.verification_type) ? props.verification_type : 'magiclink';
  const link = `${SITE}/login.html?wa=${encodeURIComponent(token)}&t=${type}&redirect=${encodeURIComponent(redirect)}`;
  await send(`Tap this link to log in to Angadi:\n\n${link}\n\nIt works once and expires in an hour. If you did not ask for this, just ignore it.`);
}

module.exports = { isLoginRequest, handleLogin, placeholderEmail };
