// ═══════════════════════════════════════════════════════════════
//  GET/POST /api/whatsapp-webhook
//  Meta WhatsApp Cloud API webhook. GET handles the one-time
//  verification handshake; POST receives every inbound message and
//  runs the ordering conversation (product list → quantity →
//  delivery area → name/address → payment method).
//
//  Orders are written straight into the EXISTING `orders` table
//  (same one checkout.html uses) tagged customer.source='whatsapp',
//  so they show up in admin/orders.html and trigger the existing
//  push-notification webhook (api/notify.js) with no extra work.
//
//  Safety/reliability:
//   - Every inbound message id is claimed via an INSERT into
//     wa_processed_messages (unique constraint on msg_id). If Meta
//     retries a webhook delivery, or a customer double-taps a
//     button before the first tap finishes processing, the second
//     attempt is dropped before it can create a duplicate order.
//   - Cart prices are re-fetched from the live `products` table
//     right before payment (see askPayment/refreshCartPrices) —
//     a price cached earlier in a long conversation can never be
//     the one actually charged, mirroring api/create-order.js.
//   - Any uncaught error still tells the customer something broke
//     instead of leaving them with silence.
//
//  Required env vars:
//    META_ACCESS_TOKEN     Meta Cloud API access token
//    META_PHONE_NUMBER_ID  the "Phone number ID" from Meta app dashboard
//    META_VERIFY_TOKEN     any string you choose; must match what you
//                           enter in Meta → WhatsApp → Configuration
//    META_APP_SECRET       (recommended) verifies inbound webhook signature
//    ADMIN_WHATSAPP_NUMBER (optional) your own WhatsApp number — customers
//                           who ask to talk to a person get routed here
//    RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET   (already set for the site)
//    SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (already set for the site)
//
//  Webhook URL to register in Meta → WhatsApp → Configuration:
//    https://www.angadi.farm/api/whatsapp-webhook
//  Subscribe to field: messages
// ═══════════════════════════════════════════════════════════════

const crypto = require('crypto');
const { findUnpaidDues, duesMessage } = require('./_lib/cod-dues');
const handleRazorpayPaymentLink = require('./_lib/wa-payment-webhook');
const { checkPaymentLink } = handleRazorpayPaymentLink;
const { t } = require('./_lib/wa-i18n');
const waLogin = require('./_lib/wa-login');
const waOrderConfirm = require('./_lib/wa-order-confirm');

const COD_LIMIT = 5000; // ₹ — matches the website's COD limit
const RESTART_WORDS = ['hi', 'hello', 'hey', 'menu', 'order', 'start'];
const HELP_WORDS = ['talk', 'help', 'human', 'agent', 'support', 'call', 'question'];
const GRAPH_VERSION = 'v25.0';

// ── Low-level helpers ──────────────────────────────────────────

// Writes the customer doesn't wait for (chat history, last-seen). They run
// while the reply is being prepared and are awaited just before the
// function returns, so the reply is not delayed by them.
const bgJobs = [];
function track(promise) { bgJobs.push(Promise.resolve(promise).catch((e) => console.error('bg job failed', e))); }

// Tiny in-memory cache (per warm server instance) for data that rarely
// changes: saves a database trip on most messages.
const memo = {};
async function cached(key, ttlMs, loader) {
  const hit = memo[key];
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await loader();
  memo[key] = { at: Date.now(), value };
  return value;
}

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

async function sbGet(env, path) {
  const r = await fetch(`${env.SUPABASE_URL}${path}`, { headers: sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY) });
  if (!r.ok) { console.error('Supabase GET failed', path, r.status, await r.text()); return []; }
  return r.json();
}

// First-order offer (Admin → Settings): free delivery and/or a discount for a number that never ordered.
// Returns the area with its fee zeroed when applicable, plus the discount amount.
async function offerFor(env, waId, area, subtotal) {
  const o = await require('./_lib/first-order').firstOrderOffer(env, waId, subtotal);
  if (!o.first) return { area, discount: 0 };
  return { area: o.freeDelivery && area ? { ...area, delivery_fee: 0 } : area, discount: o.discount || 0 };
}

async function sbPost(env, path, rows) {
  const r = await fetch(`${env.SUPABASE_URL}${path}`, {
    method: 'POST',
    headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=minimal' },
    body: JSON.stringify(rows),
  });
  if (!r.ok) console.error('Supabase POST failed', path, r.status, await r.text());
  return r.ok;
}

async function sbUpsert(env, path, rows) {
  const r = await fetch(`${env.SUPABASE_URL}${path}`, {
    method: 'POST',
    headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(rows),
  });
  if (!r.ok) console.error('Supabase upsert failed', path, r.status, await r.text());
  return r.ok;
}

// Atomically claims a Meta message id via the wa_processed_messages unique
// constraint. Returns true only for the request that actually won the
// insert — a retried/duplicate delivery gets an empty result and must not
// process the message again. Fails OPEN (returns true) on any DB error so
// a Supabase hiccup never silently swallows a real customer message.
async function claimMessage(env, msgId) {
  if (!msgId) return true;
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/wa_processed_messages`, {
      method: 'POST',
      headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify([{ msg_id: msgId }]),
    });
    if (!r.ok) { console.error('claimMessage failed', r.status, await r.text()); return true; }
    const rows = await r.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch (e) { console.error('claimMessage error', e); return true; }
}

function newOrderId() {
  const r = () => Math.random().toString(36).slice(2, 7).toUpperCase();
  return `ANG-${r()}-${r()}`;
}

function formatIST(iso) {
  try {
    return new Date(iso).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
    });
  } catch { return iso; }
}
function formatDateIST(dateStr) {
  try {
    return new Date(`${dateStr}T00:00:00+05:30`).toLocaleDateString('en-IN', {
      timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'short',
    });
  } catch { return dateStr; }
}

// ── WhatsApp send helpers ────────────────────────────────────

async function sendMessage(env, to, payload, opts) {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${env.META_PHONE_NUMBER_ID}/messages`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, ...payload }),
  });
  if (!r.ok) console.error('WA send failed', r.status, await r.text());
  else if (!(opts && opts.noLog)) track(logMessage(env, to, 'out', 'bot', payload.type, describePayload(payload)));
  return r;
}

// Readable text of an outgoing message, for Admin → Chats.
function describePayload(p) {
  if (p.type === 'text') return p.text.body;
  if (p.type === 'image') return `[photo] ${p.image.caption || ''}`;
  if (p.type === 'template') return `[template] ${p.template.name}`;
  const i = p.interactive || {};
  const body = (i.body && i.body.text) || '';
  if (i.type === 'button') return `${body}\n[${(i.action.buttons || []).map((b) => b.reply.title).join(' | ')}]`;
  if (i.type === 'list') return `${body}\n[list: ${(i.action.sections || [])[0]?.rows?.map((r) => r.title).join(', ') || ''}]`;
  if (i.type === 'location_request_message') return `${body}\n[Send location button]`;
  return body || `[${p.type}]`;
}

// Chat history for Admin → Chats (table from supabase-wa-chats.sql).
// Best effort: never blocks or breaks the conversation.
async function logMessage(env, waId, direction, sender, msgType, body) {
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/wa_messages`, {
      method: 'POST',
      headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=minimal' },
      body: JSON.stringify([{ wa_id: waId, direction, sender, msg_type: msgType || null, body: String(body || '').slice(0, 4000) }]),
    });
  } catch (e) { /* history is optional */ }
}

function sendText(env, to, body) {
  return sendMessage(env, to, { type: 'text', text: { body } });
}

function sendButtons(env, to, bodyText, buttons) {
  // buttons: [{id, title}], max 3 — WhatsApp button title limit is 20 chars
  return sendMessage(env, to, {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: bodyText },
      action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: [...b.title].slice(0, 20).join('') } })) },
    },
  });
}

function sendList(env, to, bodyText, buttonLabel, rows) {
  // rows: [{id, title, description}] — WhatsApp list rows: 24-char title,
  // 72-char description, MAX 10 rows total per message. Callers must
  // paginate if they have more than 10 options (see showProductList /
  // showAreaList below).
  return sendMessage(env, to, {
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: bodyText },
      action: {
        button: buttonLabel.slice(0, 20),
        sections: [{ rows: rows.slice(0, 10).map((r) => ({ id: r.id, title: [...r.title].slice(0, 24).join(''), description: [...(r.description || '')].slice(0, 72).join('') })) }],
      },
    },
  });
}

// ── Conversation state ───────────────────────────────────────

async function getState(env, waId) {
  const rows = await sbGet(env, `/rest/v1/wa_conversation_state?wa_id=eq.${encodeURIComponent(waId)}&select=state,context,updated_at&limit=1`);
  return rows[0] || { state: 'idle', context: {} };
}

async function saveState(env, waId, state, context) {
  await sbUpsert(env, '/rest/v1/wa_conversation_state', [{ wa_id: waId, state, context, updated_at: new Date().toISOString() }]);
}

async function upsertCustomer(env, waId, name, address, area) {
  await sbUpsert(env, '/rest/v1/wa_customers', [{ wa_id: waId, name, last_address: address, last_area: area, updated_at: new Date().toISOString() }]);
}

// ── Business logic ───────────────────────────────────────────

async function getOpenWindow(env) {
  return cached('window', 20000, async () => {
    const now = new Date().toISOString();
    const rows = await sbGet(env, `/rest/v1/order_windows?is_active=eq.true&opens_at=lte.${now}&closes_at=gte.${now}&order=closes_at.asc&limit=1`);
    return rows[0] || null;
  });
}

// All active products (60 s cache). Callers filter in_stock themselves.
async function getProducts(env) {
  return cached('products', 60000, () => sbGet(env, `/rest/v1/products?select=slug,name,name_te,price,unit,category,short_desc,in_stock&active=eq.true&order=sort_order.asc`));
}

// ── Product quantities ───────────────────────────────────────
// Quick choices per product unit, so customers tap instead of guessing
// what "1.5" means. Eggs are priced per egg; packs (ghee jars, "4 pcs",
// head) are counted in whole units.

function unitOf(p) { return String(p.unit || '').trim().toLowerCase(); }

function rupees(n) { return '₹' + Math.round(Number(n || 0)).toLocaleString('en-IN'); }

function qtyLabel(p, q) {
  const u = unitOf(p);
  if (u === 'egg') {
    if (q % 30 === 0) return `${q} eggs (${q / 30} tray${q / 30 > 1 ? 's' : ''})`;
    if (q % 12 === 0) return `${q} eggs (${q / 12} dozen)`;
    return `${q} egg${q === 1 ? '' : 's'}`;
  }
  if (u === 'kg') return q < 1 ? `${Math.round(q * 1000)} g` : `${q} kg`;
  return q === 1 ? `1 × ${p.unit}` : `${q} × ${p.unit}`;
}

function qtyOptions(p) {
  const u = unitOf(p);
  if (u === 'egg') return [6, 12, 24, 30, 60];
  if (u === 'kg' && p.category === 'garden') return [5, 10, 25, 50];
  if (u === 'kg') return [0.5, 1, 1.5, 2, 3, 5];
  return [1, 2, 3, 4];
}

function qtyLimits(p) {
  const u = unitOf(p);
  if (u === 'egg') return { min: 1, max: 600, whole: true };
  if (u === 'kg' && p.category === 'garden') return { min: 1, max: 500, whole: false };
  if (u === 'kg') return { min: 0.25, max: 50, whole: false };
  return { min: 1, max: 50, whole: true };
}

// "1.5", "750g", "2 kg", "2 dozen", "1 tray", "18" → a number in the
// product's own unit, or null.
function parseQty(p, text) {
  const tx = String(text || '').toLowerCase().replace(',', '.').trim();
  const num = parseFloat((tx.match(/\d+(\.\d+)?/) || [])[0]);
  const u = unitOf(p);
  let q = null;
  if (u === 'egg') {
    const n = Number.isFinite(num) ? num : 1;
    if (/dozen|doz|డజ/.test(tx)) q = n * 12;
    else if (/tray|ట్రే/.test(tx)) q = n * 30;
    else if (Number.isFinite(num)) q = num;
  } else if (u === 'kg') {
    if (!Number.isFinite(num)) return null;
    q = (/\d\s*g(m|ms|rams?)?\b/.test(tx) && !/kg/.test(tx)) ? num / 1000 : num;
  } else if (Number.isFinite(num)) {
    q = num;
  }
  if (q === null || !Number.isFinite(q)) return null;
  const { min, max, whole } = qtyLimits(p);
  if (whole) q = Math.round(q);
  else q = Math.round(q * 1000) / 1000;
  if (q < min || q > max) return null;
  return q;
}

function qtyPrompt(lang, p) {
  const u = unitOf(p);
  if (u === 'egg') return t(lang, 'qty_egg');
  if (u === 'kg') return t(lang, 'qty_kg');
  return t(lang, 'qty_pack', { unit: p.unit });
}

// Cut choices, same as the website's product pages.
const CUTS = {
  'goat-meat': ['Curry Cut', 'Biryani Cut', 'Boneless', 'Keema', 'Mixed'],
  'country-chicken': ['Curry Cut', 'Biryani Cut', 'Whole', 'Boneless Breast', 'Leg Pieces'],
  'goat-legs': ['Full Legs', 'Split into 2', 'Curry Cut'],
  'goat-liver': ['Thin Sliced', 'Cubed (Fry)', 'Curry Cut'],
  'goat-head': ['Whole (Split)', 'Curry Cut Pieces', 'Brain Separate'],
};

// Product photos as JPG (WhatsApp image messages can't use .webp).
const PHOTOS = {
  'goat-meat': 'goat-meat', 'country-chicken': 'country-chicken', 'country-eggs': 'country-eggs',
  'goat-legs': 'goat-legs', 'goat-liver': 'goat-liver', 'goat-head': 'goat-head',
  'bilona-ghee-1kg': 'bilona-ghee', 'bilona-ghee-500g': 'bilona-ghee', 'bilona-ghee-250g': 'bilona-ghee',
  'garden-goat-pellets': 'garden-goat-pellets',
};
const SITE = 'https://www.angadi.farm';

// One-line story per item (menu list description + photo card).
const TAGS = {
  en: {
    'goat-meat': 'Free-range local goat, handpicked from our farmers',
    'goat-legs': 'Paya from our free-range village goats',
    'goat-liver': 'Fresh liver from free-range local goats',
    'goat-head': 'From our free-range village goats',
    'country-chicken': 'Free-range natu kodi from village farms',
    'boneless-mutton': 'Free-range local goat, cleaned boneless',
    'mutton-kheemahand---cut': 'Hand-cut keema from free-range local goat',
    'boti-set': 'Fresh boti from our village goats',
    'bain': 'From our free-range village goats',
    'garden-goat-pellets': 'Natural goat manure for your plants',
    'garden-goat-rumen-manure': 'Natural rumen manure for your garden',
    'country-eggs': 'Free-range natu kodi eggs',
    'bilona-ghee-1kg': 'Bilona ghee from our village farms',
    'bilona-ghee-500g': 'Bilona ghee from our village farms',
    'bilona-ghee-250g': 'Bilona ghee from our village farms',
  },
  te: {
    'goat-meat': 'స్వేచ్ఛగా మేసే లోకల్ మేక, మా రైతుల నుండి ఎంచుకున్నది',
    'goat-legs': 'మా గ్రామ మేకల పాయా',
    'goat-liver': 'లోకల్ మేక తాజా లివర్',
    'goat-head': 'మా గ్రామ మేకల నుండి',
    'country-chicken': 'గ్రామాల నుండి నాటు కోడి',
    'boneless-mutton': 'లోకల్ మేక, బోన్‌లెస్',
    'mutton-kheemahand---cut': 'చేతితో కొట్టిన లోకల్ మేక కీమా',
    'boti-set': 'మా గ్రామ మేకల తాజా బోటి',
    'bain': 'మా గ్రామ మేకల నుండి',
    'garden-goat-pellets': 'మొక్కలకు సహజ మేక ఎరువు',
    'garden-goat-rumen-manure': 'తోటకు సహజ ఎరువు',
    'country-eggs': 'నాటు కోడి గుడ్లు',
    'bilona-ghee-1kg': 'మా గ్రామాల బిలోనా నెయ్యి',
    'bilona-ghee-500g': 'మా గ్రామాల బిలోనా నెయ్యి',
    'bilona-ghee-250g': 'మా గ్రామాల బిలోనా నెయ్యి',
  },
};
const SHORT = {
  en: { 'boneless-mutton': '🥩 Boneless', 'mutton-kheemahand---cut': '🍖 Keema', 'garden-goat-pellets': '🌱 Goat pellets', 'garden-goat-rumen-manure': '🌿 Rumen manure' },
  te: { 'boneless-mutton': '🥩 బోన్‌లెస్', 'mutton-kheemahand---cut': '🍖 కీమా', 'garden-goat-pellets': '🌱 మేక ఎరువు', 'garden-goat-rumen-manure': '🌿 రూమెన్ ఎరువు' },
};
function tagOf(lang, p) { return (TAGS[lang] && TAGS[lang][p.slug]) || TAGS.en[p.slug] || p.short_desc || ''; }

// Delivery time slots, worded exactly as the website stores them.
const SLOTS = {
  slot_m: 'Morning (7 AM – 12 PM)',
  slot_a: 'Afternoon (12 PM – 5 PM)',
  slot_e: 'Evening (5 PM – 8 PM)',
};

function pName(lang, p) { return (lang === 'te' && p.name_te) ? p.name_te : p.name; }

function lineTotal(i) { return Math.round(i.price * i.qty); }
function cartSubtotal(cart) { return cart.reduce((s, i) => s + lineTotal(i), 0); }
// WhatsApp list titles are cut at 24 characters: drop a long "(…)" first.
function shortTitle(name) {
  const n = String(name || '');
  if (n.length <= 24) return n;
  const plain = n.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return plain.length <= 24 ? plain : plain.slice(0, 23) + '…';
}
function itemText(i) {
  return `${i.label || `${i.qty} ${i.unit}`} ${i.displayName || i.name}${i.cut ? ` (${i.cut})` : ''}`;
}
function cartLines(cart) {
  return cart.map((i) => `• ${itemText(i)} — ${rupees(lineTotal(i))}`).join('\n');
}

// ── Saved addresses ──────────────────────────────────────────
// wa_customers.last_address is text; newer rows hold JSON {text, lat, lng}.
function parseSavedAddress(raw) {
  if (!raw) return null;
  try { const o = JSON.parse(raw); if (o && typeof o === 'object' && o.text) return o; } catch (e) { /* plain text */ }
  return { text: String(raw) };
}
function addressLine(ctx) {
  return [ctx.address, ctx.area?.name].filter(Boolean).join(', ');
}
// Same shape the website stores, so admin, delivery app and maps all work.
function orderAddress(ctx) {
  return {
    flat: ctx.address || '',
    area: ctx.area?.name || '',
    city: 'Hyderabad',
    ...(ctx.geo ? { lat: ctx.geo.lat, lng: ctx.geo.lng } : { unpinned: true }),
  };
}
function orderCustomer(ctx, to) {
  return {
    name: ctx.name, phone: to, source: 'whatsapp',
    address: orderAddress(ctx), area: ctx.area?.name || '',
    ...(ctx.deliveryDate ? { delivery_date: ctx.deliveryDate } : {}),
    ...(ctx.slot ? { slot: ctx.slot } : {}),
    ...(ctx.lang ? { lang: ctx.lang } : {}),
  };
}
function orderItems(cart) {
  return cart.map((i) => ({
    name: i.cut ? `${i.name} · ${i.cut}` : i.name,
    slug: i.slug, price: i.price, qty: i.qty, unit: i.unit,
    ...(i.label ? { label: i.label } : {}), ...(i.cut ? { cut: i.cut } : {}),
  }));
}

// ── Customer record ──────────────────────────────────────────

async function getCustomer(env, waId) {
  const rows = await sbGet(env, `/rest/v1/wa_customers?wa_id=eq.${encodeURIComponent(waId)}&select=name,last_address,last_area,lang&limit=1`);
  return rows[0] || null;
}
async function setLang(env, waId, lang) {
  await sbUpsert(env, '/rest/v1/wa_customers', [{ wa_id: waId, lang, updated_at: new Date().toISOString() }]);
}

// Tells the owner about every new WhatsApp order. (A free message to the
// admin number only works within 24 h of them messaging the bot; the
// website's push notification still fires for every order either way.)
async function alertAdminNewOrder(env, orderId, ctx, how) {
  if (!env.ADMIN_WHATSAPP_NUMBER) return;
  const text = `🆕 *New WhatsApp order* ${orderId}\n${cartLines(ctx.cart)}\n*Total: ${rupees(ctx.total)}* · ${how}\n👤 ${ctx.name}\n📍 ${addressLine(ctx)}`
    + (ctx.slot ? `\n🕒 ${ctx.slot}` : '') + (ctx.geo ? `\n🗺 https://maps.google.com/?q=${ctx.geo.lat},${ctx.geo.lng}` : '\n⚠️ NO MAP PIN — call the customer before delivery');
  const r = await sendMessage(env, env.ADMIN_WHATSAPP_NUMBER, { type: 'text', text: { body: text } }, { noLog: true });
  if (!r.ok) await sendOwnerTemplate(env, 'new_order_alert', [orderId, rupees(ctx.total), ctx.area?.name || '']);
}

// Approved template fallback (see WHATSAPP-SETUP.md). Silent if the
// template doesn't exist yet.
async function sendOwnerTemplate(env, name, params) {
  try {
    await sendMessage(env, env.ADMIN_WHATSAPP_NUMBER, {
      type: 'template',
      template: { name, language: { code: 'en' }, components: [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p) })) }] },
    }, { noLog: true });
  } catch (e) { /* best effort */ }
}

// ── Menu, areas, location ────────────────────────────────────

// WhatsApp lists hold at most 10 rows, so sizes/variants of the same
// thing share one row; tapping it shows the variants as buttons.
const GROUPS = [
  { id: 'boneless', slugs: ['boneless-mutton', 'mutton-kheemahand---cut'], en: 'Boneless & Keema', te: 'బోన్‌లెస్ & కీమా', add: false },
  { id: 'ghee', slugs: ['bilona-ghee-1kg', 'bilona-ghee-500g', 'bilona-ghee-250g'], en: 'Bilona Ghee', te: 'బిలోనా నెయ్యి', add: true },
  { id: 'garden', slugs: ['garden-goat-pellets', 'garden-goat-rumen-manure'], en: 'Garden manure', te: 'తోట ఎరువు', add: false },
];
function menuEntries(products) {
  const used = new Set(), entries = [];
  for (const p of products) {
    if (used.has(p.slug)) continue;
    const g = GROUPS.find((x) => x.slugs.includes(p.slug));
    const members = g ? products.filter((x) => g.slugs.includes(x.slug)) : [];
    if (g && members.length > 1) { members.forEach((m) => used.add(m.slug)); entries.push({ group: g, members }); }
    else { used.add(p.slug); entries.push({ product: p }); }
  }
  // Boneless & Keema right under mutton; garden items at the end.
  const rank = (e, i) => (e.group && e.group.id === 'boneless') ? 0.5 : (e.group && e.group.id === 'garden') ? 999 : i;
  return entries.map((e, i) => [rank(e, i), e]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
}
function entryRow(lang, e) {
  if (e.product) {
    const p = e.product;
    return { id: `prod:${p.slug}`, title: shortTitle(pName(lang, p)),
      description: [...`${rupees(p.price)}/${p.unit}${tagOf(lang, p) ? ' · ' + tagOf(lang, p) : ''}`].slice(0, 72).join('') };
  }
  const min = Math.min(...e.members.map((m) => Number(m.price)));
  const tag = tagOf(lang, e.members[0]);
  return { id: `grp:${e.group.id}`, title: shortTitle(e.group[lang] || e.group.en),
    description: [...`${lang === 'te' ? 'నుండి' : 'from'} ${rupees(min)}${tag ? ' · ' + tag : ''}`].slice(0, 72).join('') };
}

async function showProductList(env, to, ctx, page = 0) {
  const lang = ctx.lang || 'en';
  // While meat ordering is closed, only ghee can be added.
  const products = (await getProducts(env)).filter((p) => p.in_stock !== false && (!ctx.gheeOnly || p.slug.startsWith('bilona')));
  if (!products.length) {
    await sendText(env, to, t(lang, 'nothing'));
    return;
  }
  const entries = menuEntries(products);
  // Everything on one screen when it fits (10 rows); otherwise page.
  const pageSize = entries.length <= 10 ? 10 : 9;
  const start = page * pageSize;
  const rows = entries.slice(start, start + pageSize).map((e) => entryRow(lang, e));
  if (start + pageSize < entries.length) rows.push({ id: `prod_more:${page + 1}`, title: t(lang, 'more_items') });
  const cart = ctx.cart || [];
  const body = cart.length
    ? t(lang, 'menu_cart', { n: cart.length, total: rupees(cartSubtotal(cart)) })
    : t(lang, 'menu_empty');
  await sendList(env, to, body, t(lang, 'view_menu'), rows);
  await saveState(env, to, 'awaiting_menu_choice', { ...ctx, productPage: page });
}

// A grouped row was tapped: show its variants as buttons (photo on top).
async function showGroup(env, to, ctx, gid) {
  const lang = ctx.lang || 'en';
  const g = GROUPS.find((x) => x.id === gid);
  const members = g ? (await getProducts(env)).filter((p) => g.slugs.includes(p.slug) && p.in_stock !== false) : [];
  if (!members.length) return showProductList(env, to, ctx, 0);
  if (members.length === 1) return showProduct(env, to, ctx, members[0]);
  const tag = tagOf(lang, members[0]);
  const body = `*${g[lang] || g.en}*${tag ? `\n🌿 ${tag}` : ''}\n\n` + members.map((m) => `• ${pName(lang, m)}: ${rupees(m.price)}/${m.unit}`).join('\n');
  const buttons = members.slice(0, 3).map((m) => ({
    id: g.add ? `p:${m.slug}:1` : `show:${m.slug}`,
    title: g.add ? `${m.unit} · ${rupees(m.price)}` : `${(SHORT[lang] && SHORT[lang][m.slug]) || SHORT.en[m.slug] || pName(lang, m)} · ${rupees(m.price)}`,
  }));
  const interactive = { type: 'button', body: { text: body }, action: { buttons: buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: [...b.title].slice(0, 20).join('') } })) } };
  const photo = members.map((m) => PHOTOS[m.slug]).find(Boolean);
  if (photo) interactive.header = { type: 'image', image: { link: `${SITE}/product/wa/${photo}.jpg` } };
  await sendMessage(env, to, { type: 'interactive', interactive });
}

// Product card like the big apps: photo on top, price, and the two most
// common sizes as one-tap buttons. "Other sizes" opens the full list.
function quickSizes(p) {
  const u = unitOf(p);
  if (u === 'egg') return [12, 30];
  if (u === 'kg' && p.category === 'garden') return [5, 10];
  if (u === 'kg') return [1, 0.5];
  return [1, 2];
}
async function showProduct(env, to, ctx, p) {
  const lang = ctx.lang || 'en';
  const body = t(lang, 'card_body', { name: pName(lang, p), price: rupees(p.price), unit: p.unit, desc: tagOf(lang, p) ? `\n🌿 ${tagOf(lang, p)}` : '' });
  const buttons = [
    ...quickSizes(p).map((q) => ({ id: `p:${p.slug}:${q}`, title: `${qtyLabel(p, q).replace(/ \(.*\)$/, '')} · ${rupees(p.price * q)}` })),
    { id: `pm:${p.slug}`, title: t(lang, 'b_more_sizes') },
  ];
  const interactive = { type: 'button', body: { text: body }, action: { buttons: buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: [...b.title].slice(0, 20).join('') } })) } };
  if (PHOTOS[p.slug]) interactive.header = { type: 'image', image: { link: `${SITE}/product/wa/${PHOTOS[p.slug]}.jpg` } };
  await sendMessage(env, to, { type: 'interactive', interactive });
}

async function showMoreSizes(env, to, ctx, p) {
  const lang = ctx.lang || 'en';
  const rows = qtyOptions(p).map((q) => ({ id: `qty:${q}`, title: qtyLabel(p, q), description: rupees(p.price * q) }));
  rows.push({ id: 'qty:other', title: t(lang, 'other_amount'), description: t(lang, 'other_amount_d') });
  await sendList(env, to, `*${pName(lang, p)}*\n${t(lang, 'qty_ask')}`, t(lang, 'choose_qty'), rows);
  await saveState(env, to, 'awaiting_qty', { ...ctx, pendingProduct: p, pendingQty: null });
}

// The menu is ONE list message (all items, price + one-line story). The
// photo card appears only for the item the customer picks, so the chat
// isn't flooded with pictures.
async function showMenu(env, to, ctx, page = 0) {
  return showProductList(env, to, ctx, page);
}

async function askCut(env, to, ctx, p, qty) {
  const lang = ctx.lang || 'en';
  const rows = CUTS[p.slug].map((c, i) => ({ id: `cut:${i}`, title: c }));
  await sendList(env, to, t(lang, 'cut_ask', { name: pName(lang, p) }), t(lang, 'choose_cut'), rows);
  await saveState(env, to, 'awaiting_cut', { ...ctx, pendingProduct: p, pendingQty: qty });
}

async function addToCart(env, to, ctx, p, qty, cut) {
  const lang = ctx.lang || 'en';
  const label = qtyLabel(p, qty);
  const item = { slug: p.slug, name: p.name, displayName: pName(lang, p), price: Number(p.price), unit: p.unit, qty, label, ...(cut ? { cut } : {}) };
  const cart = [...(ctx.cart || []), item];
  await sendButtons(env, to,
    t(lang, 'added', { label, name: item.displayName + (cut ? ` (${cut})` : ''), price: rupees(lineTotal(item)), lines: cartLines(cart), sub: rupees(cartSubtotal(cart)) }),
    [
      { id: 'more_no', title: t(lang, 'b_checkout') },
      { id: 'more_yes', title: t(lang, 'b_add_more') },
      { id: 'cart_clear', title: t(lang, 'b_clear') },
    ]);
  await saveState(env, to, 'awaiting_more_items', { ...ctx, cart, pendingProduct: null, pendingQty: null });
}

async function loadAreas(env) {
  return cached('areas', 60000, () => sbGet(env, `/rest/v1/delivery_areas?select=id,name,delivery_fee&active=eq.true&order=sort_order.asc`));
}
function areaRow(lang, a) {
  return { id: `area:${a.id}`, title: a.name, description: Number(a.delivery_fee) ? t(lang, 'fee', { x: rupees(a.delivery_fee) }) : t(lang, 'free') };
}
async function showAreaList(env, to, ctx, page = 0, intro) {
  const lang = ctx.lang || 'en';
  const areas = await loadAreas(env);
  const pageSize = 9; // leaves room for a "more areas" row (10-row cap)
  const start = page * pageSize;
  const rows = areas.slice(start, start + pageSize).map((a) => areaRow(lang, a));
  if (start + pageSize < areas.length) rows.push({ id: `area_more:${page + 1}`, title: t(lang, 'more_areas') });
  await sendList(env, to, intro || t(lang, 'area_ask'), t(lang, 'choose_area'), rows);
  await saveState(env, to, 'awaiting_area', { ...ctx, areaPage: page });
}

// Customer typed their area instead of scrolling the list.
async function searchArea(env, to, ctx, query) {
  const lang = ctx.lang || 'en';
  const q = String(query || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  if (q.length < 3) return showAreaList(env, to, ctx, 0, t(lang, 'area_none', { q: query }));
  const areas = await loadAreas(env);
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, '');
  let hits = areas.filter((a) => norm(a.name) === q);
  if (!hits.length) hits = areas.filter((a) => norm(a.name).includes(q) || q.includes(norm(a.name)));
  if (!hits.length) hits = areas.filter((a) => norm(a.name).split(' ').some((w) => w.length > 3 && q.includes(w.slice(0, 4))));
  if (hits.length === 1) return chooseArea(env, to, ctx, hits[0]);
  if (!hits.length) return showAreaList(env, to, ctx, 0, t(lang, 'area_none', { q: query }));
  await sendList(env, to, t(lang, 'area_matches'), t(lang, 'choose_area'), hits.slice(0, 10).map((a) => areaRow(lang, a)));
  await saveState(env, to, 'awaiting_area', ctx);
}

async function chooseArea(env, to, ctx, area) {
  const lang = ctx.lang || 'en';
  const known = await getCustomer(env, to);
  const saved = parseSavedAddress(known?.last_address);
  const newCtx = { ...ctx, area };
  // Offer the saved address only for the same area — a saved Miyapur
  // address is no use for a Kondapur delivery.
  const sameArea = !known?.last_area || String(known.last_area).toLowerCase() === String(area.name).toLowerCase();
  if (known?.name && saved?.text && sameArea) {
    newCtx.name = known.name;
    newCtx.saved = saved;
    await sendButtons(env, to, t(lang, 'saved_addr', { name: known.name, text: saved.text, loc: saved.lat ? t(lang, 'loc_saved') : '' }), [
      { id: 'addr_yes', title: t(lang, 'b_same') },
      { id: 'addr_no', title: t(lang, 'b_new_addr') },
    ]);
    await saveState(env, to, 'awaiting_address_confirm', newCtx);
  } else if (known?.name || ctx.profileName) {
    // Use their saved or WhatsApp profile name instead of asking.
    await askLocation(env, to, { ...newCtx, name: known?.name || ctx.profileName });
  } else {
    await sendText(env, to, t(lang, 'name_ask'));
    await saveState(env, to, 'awaiting_name', newCtx);
  }
}

async function askLocation(env, to, ctx) {
  await sendMessage(env, to, {
    type: 'interactive',
    interactive: {
      type: 'location_request_message',
      body: { text: t(ctx.lang, 'loc_ask') },
      action: { name: 'send_location' },
    },
  });
  await saveState(env, to, 'awaiting_location', ctx);
}

async function askSlot(env, to, ctx) {
  const lang = ctx.lang || 'en';
  const day = ctx.deliveryDate ? (lang === 'te' ? formatDateIST(ctx.deliveryDate) : ` on ${formatDateIST(ctx.deliveryDate)}`) : '';
  await sendButtons(env, to, t(lang, 'slot_ask', { day }), [
    { id: 'slot_m', title: t(lang, 'slot_m') },
    { id: 'slot_a', title: t(lang, 'slot_a') },
    { id: 'slot_e', title: t(lang, 'slot_e') },
  ]);
  await saveState(env, to, 'awaiting_slot', ctx);
}

async function askLanguage(env, to) {
  await sendButtons(env, to, t('en', 'lang_ask'), [
    { id: 'lang:en', title: 'English' },
    { id: 'lang:te', title: 'తెలుగు' },
  ]);
  await saveState(env, to, 'awaiting_lang', {});
}

// Last real order of this number (cart priced again at today's prices,
// plus the delivery details used), for the 1-tap re-order.
async function lastOrder(env, to, lang) {
  const [rows, products] = await Promise.all([
    sbGet(env, `/rest/v1/orders?customer->>phone=eq.${encodeURIComponent(to)}&status=not.in.(cancelled,pending,amount_mismatch)&select=items,customer,payment&order=placed_at.desc&limit=1`),
    getProducts(env),
  ]);
  const o = rows[0];
  if (!o || !Array.isArray(o.items) || !o.items.length) return null;
  const bySlug = {}; const byName = {};
  for (const p of products) { bySlug[p.slug] = p; byName[p.name.toLowerCase()] = p; }
  const cart = [];
  for (const it of o.items) {
    const base = String(it.name || '').split(' · ')[0].toLowerCase();
    const p = (it.slug && bySlug[it.slug]) || byName[base];
    if (!p || p.in_stock === false || !(Number(it.qty) > 0)) continue;
    cart.push({ slug: p.slug, name: p.name, displayName: pName(lang, p), price: Number(p.price), unit: p.unit, qty: Number(it.qty), label: qtyLabel(p, Number(it.qty)), ...(it.cut ? { cut: it.cut } : {}) });
  }
  if (!cart.length) return null;
  const c = o.customer || {}; const a = c.address || {};
  let area = null;
  const areaName = a.area || c.area;
  if (areaName) {
    area = (await loadAreas(env)).find((x) => x.name.toLowerCase() === String(areaName).toLowerCase()) || null;
  }
  return {
    cart, area,
    name: c.name || '', address: a.flat || (typeof a === 'string' ? a : ''),
    geo: a.lat ? { lat: a.lat, lng: a.lng } : null,
    slot: c.slot || SLOTS.slot_m,
    online: o.payment !== 'cod',
  };
}

function detectLang(text) { return /[ఀ-౿]/.test(String(text || '')) ? 'te' : 'en'; }

async function startOrder(env, to, langHint, ctxIn) {
  const pre = (ctxIn && ctxIn.pre) || {};
  const [known, win] = await Promise.all([
    pre.customer !== undefined ? pre.customer : getCustomer(env, to),
    pre.win !== undefined ? pre.win : getOpenWindow(env),
  ]);
  let lang = langHint || known?.lang || null;
  if (!lang) {
    // No "choose language" step: Telugu letters in their first message → Telugu.
    lang = detectLang(ctxIn && ctxIn.firstText);
    track(setLang(env, to, lang));
  }
  if (!win) {
    await sendText(env, to, t(lang, 'closed'));
    await saveState(env, to, 'idle', { lang });
    return;
  }
  const profileName = (ctxIn && ctxIn.profileName) || '';
  const nameForHi = known?.name || profileName;
  const first = nameForHi ? ` ${String(nameForHi).split(' ')[0]}` : '';
  const ctx = { cart: [], windowId: win.id, deliveryDate: win.delivery_date, lang, profileName };
  // Send the welcome right away; look up the last order while it is sent.
  const welcome = t(lang, 'welcome', { name: first, day: formatDateIST(win.delivery_date), deadline: formatIST(win.closes_at) });
  const last = known ? await lastOrder(env, to, lang) : null;
  const hero = { type: 'image', image: { link: `${SITE}/product/wa/welcome.jpg` } };
  if (!(last && last.area && last.address)) {
    // New / first-time: one photo message, three buttons.
    await sendMessage(env, to, { type: 'interactive', interactive: {
      type: 'button', header: hero, body: { text: welcome }, footer: { text: t(lang, 'welcome_foot') },
      action: { buttons: [
        { type: 'reply', reply: { id: 'menu_list', title: t(lang, 'b_see_menu') } },
        { type: 'reply', reply: { id: 'show:goat-meat', title: t(lang, 'b_mutton') } },
        { type: 'reply', reply: { id: 'human_help', title: t(lang, 'b_talk') } },
      ] } } });
    await saveState(env, to, 'awaiting_menu_choice', ctx);
    return;
  }
  await sendMessage(env, to, { type: 'image', image: { link: `${SITE}/product/wa/welcome.jpg`, caption: welcome } });
  if (last && last.area && last.address) {
    const lo = await offerFor(env, to, last.area, cartSubtotal(last.cart));
    const total = cartSubtotal(last.cart) - lo.discount + Number(lo.area.delivery_fee || 0);
    await sendButtons(env, to, t(lang, 'reorder_card', {
      lines: cartLines(last.cart), addr: `${last.address}, ${last.area.name}`, slot: last.slot,
      pay: t(lang, last.online ? 'pay_online_word' : 'pay_cod_word'), total: rupees(total),
    }), [
      { id: 'reorder_go', title: t(lang, 'b_order_same') },
      { id: 'reorder_edit', title: t(lang, 'b_change') },
      { id: 'new_order', title: t(lang, 'b_new_order') },
    ]);
    await saveState(env, to, 'awaiting_reorder', { ...ctx, reorder: last });
    return;
  }
}

// ── Checkout ─────────────────────────────────────────────────

let flowCache = { at: 0, ids: null };
async function getFlowIds(env) {
  if (Date.now() - flowCache.at < 5 * 60 * 1000) return flowCache.ids;
  const rows = await sbGet(env, `/rest/v1/site_settings?key=eq.wa_flows&select=value&limit=1`);
  flowCache = { at: Date.now(), ids: rows[0]?.value || null };
  return flowCache.ids;
}

// One native WhatsApp form for area + name + address + time + payment.
// Falls back to the step-by-step chat if the form isn't set up.
async function startCheckout(env, to, ctx) {
  const lang = ctx.lang || 'en';
  const flows = await getFlowIds(env);
  const flowId = flows && (flows[`checkout_${lang}`] || flows.checkout_en);
  if (!flowId) return showAreaList(env, to, ctx);

  const [areas, known, dues] = await Promise.all([
    loadAreas(env), getCustomer(env, to),
    findUnpaidDues(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, to),
  ]);
  const saved = parseSavedAddress(known?.last_address);
  const savedArea = areas.find((a) => known?.last_area && a.name.toLowerCase() === String(known.last_area).toLowerCase());
  const pays = [];
  if (!dues.count && cartSubtotal(ctx.cart) <= COD_LIMIT) pays.push({ id: 'cod', title: t(lang, 'pay_cod_opt'), description: '' });
  if (onlinePayReady(env)) pays.push({ id: 'online', title: t(lang, 'pay_online_opt'), description: '' });
  if (!pays.length) return requestHumanHelp(env, to, ctx);

  const sub = cartSubtotal(ctx.cart);
  const data = {
    areas: areas.slice(0, 200).map((a) => ({ id: String(a.id), title: [...a.name].slice(0, 30).join(''), description: Number(a.delivery_fee) ? t(lang, 'fee', { x: rupees(a.delivery_fee) }) : t(lang, 'free') })),
    slots: ['slot_m', 'slot_a', 'slot_e'].map((k) => ({ id: k, title: t(lang, `flow_${k}`), description: '' })),
    pays,
    name: ctx.name || known?.name || ctx.profileName || '',
    address: saved?.text || '',
    area_id: savedArea ? String(savedArea.id) : '',
    summary: `${ctx.cart.map((i) => itemText(i)).join(', ')} · ${rupees(sub)}`.slice(0, 900),
  };
  if (dues.count) await sendText(env, to, `ℹ️ ${duesMessage(dues)}`);
  await sendMessage(env, to, {
    type: 'interactive',
    interactive: {
      type: 'flow',
      body: { text: t(lang, 'form_body', { lines: cartLines(ctx.cart), sub: rupees(sub) }) },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_token: `chk_${to}_${Date.now()}`,
          flow_id: flowId,
          flow_cta: t(lang, 'flow_cta'),
          flow_action: 'navigate',
          flow_action_payload: { screen: 'CHECKOUT', data },
        },
      },
    },
  });
  await saveState(env, to, 'awaiting_checkout_form', { ...ctx, savedGeo: saved?.lat ? { lat: saved.lat, lng: saved.lng, text: saved.text } : null });
}

// Prices the cart again and places the order with the chosen payment.
async function placeOrder(env, to, ctx, pay) {
  const lang = ctx.lang || 'en';
  const { cart, unavailable } = await refreshCartPrices(env, ctx.cart);
  if (unavailable.length) await sendText(env, to, t(lang, 'removed', { x: unavailable.join(', ') }));
  if (!cart.length) { await sendText(env, to, t(lang, 'cart_now_empty')); return showProductList(env, to, { ...ctx, cart: [] }, 0); }
  const subtotal = cartSubtotal(cart);
  const { area, discount } = await offerFor(env, to, ctx.area, subtotal);
  const total = Math.round(subtotal - discount + Number(area.delivery_fee || 0));
  const full = { ...ctx, area, cart, subtotal, discount, total };
  await saveState(env, to, 'awaiting_payment', full);
  if (pay === 'online') return finalizeOnline(env, to, full);
  return finalizeCOD(env, to, full);
}

// Re-fetches live prices for everything in the cart right before payment,
// so a price that changed mid-conversation (or a product that went out of
// stock) is never what actually gets charged. Mirrors the server-side
// price validation api/create-order.js already does for web checkout.
async function refreshCartPrices(env, cart) {
  const slugs = [...new Set(cart.map((i) => i.slug).filter(Boolean))];
  const bySlug = {};
  if (slugs.length) {
    const inList = slugs.map((s) => `"${s}"`).join(',');
    const rows = await sbGet(env, `/rest/v1/products?slug=in.(${inList})&select=slug,name,price,unit,in_stock,active`);
    for (const r of rows) bySlug[r.slug] = r;
  }
  const refreshed = [];
  const unavailable = [];
  for (const item of cart) {
    if (!item.slug) { refreshed.push(item); continue; } // can't verify — keep as-is defensively
    const live = bySlug[item.slug];
    if (!live || live.active === false || live.in_stock === false) { unavailable.push(item.displayName || item.name); continue; }
    refreshed.push({ ...item, price: Number(live.price), name: live.name, unit: live.unit });
  }
  return { cart: refreshed, unavailable };
}

async function askPayment(env, to, ctx) {
  const lang = ctx.lang || 'en';
  const { cart, unavailable } = await refreshCartPrices(env, ctx.cart);
  if (unavailable.length) await sendText(env, to, t(lang, 'removed', { x: unavailable.join(', ') }));
  if (!cart.length) {
    await sendText(env, to, t(lang, 'cart_now_empty'));
    await showProductList(env, to, { ...ctx, cart: [] }, 0);
    return;
  }
  const subtotal = cartSubtotal(cart);
  const so = await offerFor(env, to, ctx.area, subtotal);
  const fee = Number(so.area.delivery_fee || 0);
  const total = Math.round(subtotal - so.discount + fee);
  await sendText(env, to, t(lang, 'summary', {
    lines: cartLines(cart), area: ctx.area.name, fee: fee ? rupees(fee) : t(lang, 'free_short'), total: rupees(total),
    name: ctx.name, addr: addressLine(ctx), loc: ctx.geo ? t(lang, 'loc_shared') : '',
    day: ctx.deliveryDate ? t(lang, 'day_line', { day: formatDateIST(ctx.deliveryDate) }) : '',
    slot: ctx.slot ? t(lang, 'slot_line', { slot: ctx.slot }) : '',
  }));
  if (so.discount > 0) await sendText(env, to, (lang === 'te' ? '🎁 మొదటి ఆర్డర్ డిస్కౌంట్: −' : '🎁 First order discount: −') + rupees(so.discount) + (lang === 'te' ? ' (పై మొత్తంలో కలిపి ఉంది)' : ' (already included in the total above)'));
  // Unpaid COD dues on this number → no COD (Admin → Dues).
  const dues = await findUnpaidDues(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, to);
  if (dues.count) {
    await sendText(env, to, `ℹ️ ${duesMessage(dues)}`);
    await sendButtons(env, to, t(lang, 'pay_ask'), nonCodButtons(env, lang));
  } else {
    await sendButtons(env, to, t(lang, 'pay_ask'), [
      { id: 'pay_cod', title: t(lang, 'b_pay_cod') },
      ...(onlinePayReady(env) ? [{ id: 'pay_online', title: t(lang, 'b_pay_online') }] : []),
      { id: 'human_help', title: t(lang, 'b_talk') },
    ]);
  }
  await saveState(env, to, 'awaiting_payment', { ...ctx, cart, subtotal, total });
}

async function createRazorpayLink(env, { orderId, name, phone, amount }) {
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const r = await fetch('https://api.razorpay.com/v1/payment_links', {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount: Math.round(amount * 100),
      currency: 'INR',
      reference_id: orderId,
      description: `Angadi order ${orderId}`,
      customer: { name: name || 'Angadi Customer', contact: `+${phone}` },
      notify: { sms: false, email: false },
      reminder_enable: true,
      notes: { orderId, source: 'whatsapp' },
    }),
  });
  const data = await r.json();
  if (!r.ok || !data.id) { console.error('Razorpay link failed', data); return null; }
  return data;
}

function confirmationText(lang, orderId, ctx, payline) {
  const day = ctx.deliveryDate
    ? t(lang, 'confirmed_day', { day: formatDateIST(ctx.deliveryDate), slot: ctx.slot ? `, ${ctx.slot}` : '' })
    : '';
  return t(lang, 'confirmed', { id: orderId, lines: cartLines(ctx.cart), total: rupees(ctx.total), day, addr: addressLine(ctx), payline })
    + (ctx.geo ? '' : t(lang, 'loc_tip'));
}

async function saveCustomerAfterOrder(env, to, ctx) {
  await sbUpsert(env, '/rest/v1/wa_customers', [{
    wa_id: to, name: ctx.name, last_address: JSON.stringify({ text: ctx.address, ...(ctx.geo || {}) }),
    last_area: ctx.area.name, lang: ctx.lang || 'en', updated_at: new Date().toISOString(),
  }]);
}

async function finalizeCOD(env, to, ctx) {
  const lang = ctx.lang || 'en';
  if (ctx.total > COD_LIMIT) {
    await sendText(env, to, t(lang, 'cod_limit', { x: rupees(COD_LIMIT) }));
    await sendButtons(env, to, t(lang, 'pay_ask'), nonCodButtons(env, lang));
    return;
  }
  // Re-check here too: an old "Pay at delivery" button can still be tapped.
  const dues = await findUnpaidDues(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, to);
  if (dues.count) {
    await sendText(env, to, `ℹ️ ${duesMessage(dues)}`);
    await sendButtons(env, to, t(lang, 'pay_ask'), nonCodButtons(env, lang));
    return;
  }
  const orderId = newOrderId();
  const ok = await sbPost(env, '/rest/v1/orders', [{
    order_id: orderId,
    customer: orderCustomer(ctx, to),
    items: orderItems(ctx.cart),
    subtotal: ctx.subtotal, delivery: ctx.area.delivery_fee || 0, discount: ctx.discount || 0, total: ctx.total,
    payment: 'cod', status: 'confirmed_cod',
  }]);
  if (!ok) { await sendText(env, to, t(lang, 'save_failed')); return; }
  await saveCustomerAfterOrder(env, to, ctx);
  await sendText(env, to, confirmationText(lang, orderId, ctx, t(lang, 'payline_cod', { x: rupees(ctx.total) })));
  await saveState(env, to, 'idle', { lang });
  await alertAdminNewOrder(env, orderId, ctx, 'Pay at delivery');
}

// Online payment: needs Razorpay keys. Payment is confirmed by the site's
// Razorpay webhook (with "payment_link.paid" ticked), or by the bot asking
// Razorpay directly when the customer types *paid*.
function onlinePayReady(env) {
  return !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

// Choices when Cash on Delivery isn't allowed: online pay if it's set up,
// and always a way to reach a person.
function nonCodButtons(env, lang) {
  return [
    ...(onlinePayReady(env) ? [{ id: 'pay_online', title: t(lang, 'b_pay_online') }] : []),
    { id: 'human_help', title: t(lang, 'b_talk') },
  ];
}

async function finalizeOnline(env, to, ctx) {
  const lang = ctx.lang || 'en';
  if (!onlinePayReady(env)) { await sendText(env, to, t(lang, 'online_off')); return; }
  const orderId = newOrderId();
  const link = await createRazorpayLink(env, { orderId, name: ctx.name, phone: to, amount: ctx.total });
  if (!link) { await sendText(env, to, t(lang, 'link_failed')); return; }
  const ok = await sbPost(env, '/rest/v1/orders', [{
    order_id: orderId,
    razorpay_payment_link_id: link.id,
    customer: orderCustomer(ctx, to),
    items: orderItems(ctx.cart),
    subtotal: ctx.subtotal, delivery: ctx.area.delivery_fee || 0, discount: ctx.discount || 0, total: ctx.total,
    payment: 'razorpay_link', status: 'pending',
  }]);
  if (!ok) { await sendText(env, to, t(lang, 'save_failed')); return; }
  await saveCustomerAfterOrder(env, to, ctx);
  await sendText(env, to, t(lang, 'link_msg', { id: orderId, x: rupees(ctx.total), url: link.short_url }));
  await saveState(env, to, 'idle', { lang });
  await alertAdminNewOrder(env, orderId, ctx, 'Online (awaiting payment)');
}

// ── Cancel / payment check / rating ──────────────────────────

const BOT_CANCELLABLE = ['pending', 'confirmed', 'confirmed_cod'];

async function latestOpenOrder(env, phone) {
  const rows = await sbGet(env,
    `/rest/v1/orders?customer->>phone=eq.${encodeURIComponent(phone)}&status=in.(${BOT_CANCELLABLE.join(',')},paid)`
    + '&select=order_id,status,total,payment,payment_id,razorpay_payment_link_id,customer&order=placed_at.desc&limit=1');
  return rows[0] || null;
}

async function startCancel(env, from, ctx) {
  const lang = ctx.lang || 'en';
  const o = await latestOpenOrder(env, from);
  if (!o) {
    await sendText(env, from, t(lang, (ctx.cart && ctx.cart.length) ? 'cancel_cart' : 'cancel_none'));
    await saveState(env, from, 'idle', { lang });
    return;
  }
  if (o.payment_id || o.status === 'paid') {
    await sendText(env, from, t(lang, 'cancel_paid', { id: o.order_id }));
    return requestHumanHelp(env, from, { ...ctx, cancelOrder: o.order_id });
  }
  await sendButtons(env, from, t(lang, 'cancel_ask', { id: o.order_id, x: rupees(o.total) }), [
    { id: `cancel_yes:${o.order_id}`, title: t(lang, 'b_cancel_yes') },
    { id: 'cancel_no', title: t(lang, 'b_keep') },
  ]);
  await saveState(env, from, 'awaiting_cancel_confirm', ctx);
}

async function confirmCancel(env, from, orderId, lang) {
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&customer->>phone=eq.${encodeURIComponent(from)}`
    + `&status=in.(${BOT_CANCELLABLE.join(',')})&payment_id=is.null`,
    { method: 'PATCH', headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=representation' },
      body: JSON.stringify({ status: 'cancelled', cancelled_at: new Date().toISOString() }) });
  const rows = r.ok ? await r.json() : [];
  await sendText(env, from, t(lang, rows.length ? 'cancelled' : 'cancel_late', { id: orderId }));
  if (rows.length && env.ADMIN_WHATSAPP_NUMBER) {
    await sendMessage(env, env.ADMIN_WHATSAPP_NUMBER, { type: 'text', text: { body: `❌ Customer cancelled WhatsApp order ${orderId} (${from}).` } }, { noLog: true });
  }
  await saveState(env, from, 'idle', { lang });
}

async function checkPaid(env, from, lang) {
  const o = await latestOpenOrder(env, from);
  if (!o || !o.razorpay_payment_link_id) { await sendText(env, from, t(lang, 'paid_none')); return; }
  if (o.payment_id || o.status === 'paid') { await sendText(env, from, t(lang, 'paid_already', { id: o.order_id })); return; }
  const res = await checkPaymentLink(env, o.razorpay_payment_link_id);
  if (!res.paid) await sendText(env, from, t(lang, 'paid_not_yet', { id: o.order_id }));
  // when paid, markPaymentLinkPaid already sent the confirmation message
}

async function saveRating(env, from, orderId, stars, lang) {
  await fetch(`${env.SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&customer->>phone=eq.${encodeURIComponent(from)}`,
    { method: 'PATCH', headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=minimal' }, body: JSON.stringify({ wa_rating: stars }) });
  if (stars >= 5) await sendText(env, from, t(lang, 'rated_good'));
  else if (stars >= 3) await sendText(env, from, t(lang, 'rated_ok'));
  else {
    await sendText(env, from, t(lang, 'rated_bad'));
    if (env.ADMIN_WHATSAPP_NUMBER) {
      await sendMessage(env, env.ADMIN_WHATSAPP_NUMBER, { type: 'text', text: { body: `😞 Unhappy customer on order ${orderId}: ${from}\nhttps://wa.me/${from}\nReply from Admin → Chats.` } }, { noLog: true });
    }
    await saveState(env, from, 'human_handoff', { lang });
  }
}

// Hands the conversation off to a human. Notifies ADMIN_WHATSAPP_NUMBER (if
// set) and puts the customer's chat into 'human_handoff' — the bot goes
// quiet for that number until they type a restart word (or after
// HANDOFF_RESUME_HOURS with no staff reply), so it doesn't talk over staff.
async function requestHumanHelp(env, from, ctx, auto) {
  const lang = ctx.lang || 'en';
  if (auto) await sendText(env, from, t(lang, 'auto_handoff'));
  await sendText(env, from, t(lang, 'handoff'));
  if (env.ADMIN_WHATSAPP_NUMBER) {
    const label = ctx?.name ? `${ctx.name} (${from})` : from;
    const extra = ctx?.cancelOrder ? `\nWants to cancel PAID order ${ctx.cancelOrder} (refund needed).` : '';
    await sendMessage(env, env.ADMIN_WHATSAPP_NUMBER, { type: 'text', text: { body: `💬 Customer wants to talk: ${label}${extra}\nReply from Admin → Chats, or https://wa.me/${from}` } }, { noLog: true });
  }
  await saveState(env, from, 'human_handoff', { ...ctx, fails: 0 });
}

// ── Open one product straight away ───────────────────────────
// Used by the "Order" button on broadcasts and by replies like "ghee".
// Ghee can be ordered any day (same rule as the website); everything
// else needs an open order window.
const PRODUCT_WORDS = [
  ['ghee', /ghee|neyyi|నెయ్యి/i],
  ['boneless', /boneless|kheema|keema|బోన్|కీమా/i],
  ['goat-liver', /liver|లివర్/i],
  ['goat-legs', /\bpaya\b|\blegs?\b|పాయా/i],
  ['country-eggs', /\beggs?\b|guddu|గుడ్/i],
  ['country-chicken', /chicken|\bkodi\b|చికెన్|కోడి/i],
  ['goat-meat', /mutton|మటన్/i],
];
function productFromText(text) {
  const tx = String(text || '').trim();
  if (!tx || tx.length > 40) return null;
  const hit = PRODUCT_WORDS.find(([, re]) => re.test(tx));
  return hit ? hit[0] : null;
}
async function openTarget(env, to, target, lang, ctx, pre) {
  const win = pre && pre.win !== undefined ? pre.win : await getOpenWindow(env);
  const isGhee = target === 'ghee' || String(target).startsWith('bilona');
  if (target === 'menu' || !target) return startOrder(env, to, ctx.lang, { profileName: ctx.profileName, pre });
  if (!win && !isGhee) {
    await sendText(env, to, t(lang, 'closed'));
    await saveState(env, to, 'idle', { lang });
    return;
  }
  const keep = win ? ctx.windowId === win.id : !!ctx.gheeOnly;
  const next = { cart: keep ? (ctx.cart || []) : [], lang, profileName: ctx.profileName,
    ...(win ? { windowId: win.id, deliveryDate: win.delivery_date } : { gheeOnly: true }) };
  await saveState(env, to, 'awaiting_menu_choice', next);
  if (GROUPS.some((g) => g.id === target)) return showGroup(env, to, next, target);
  const prod = (await getProducts(env)).find((p) => p.slug === target && p.in_stock !== false);
  if (!prod) { await sendText(env, to, t(lang, 'item_gone')); return showProductList(env, to, next, 0); }
  return showProduct(env, to, next, prod);
}

// ── Main routing ──────────────────────────────────────────────

const HANDOFF_RESUME_HOURS = 6;

async function routeMessage(env, from, userInput, state) {
  const fails = (state.context && state.context.fails) || 0;
  const ctx = { ...(state.context || {}), fails: 0 };
  let lang = ctx.lang || null;
  const word = userInput.kind === 'text' ? userInput.value.toLowerCase().replace(/[^a-zఀ-౿ ]/g, '').trim() : '';
  if (userInput.profileName && !ctx.profileName) ctx.profileName = userInput.profileName;
  const startCtx = { profileName: ctx.profileName, firstText: userInput.kind === 'text' ? userInput.value : '', pre: state.pre };

  // Language switch (anytime)
  if (userInput.kind === 'button' && userInput.value.startsWith('lang:')) {
    lang = userInput.value.slice(5) === 'te' ? 'te' : 'en';
    await setLang(env, from, lang);
    return startOrder(env, from, lang, startCtx);
  }
  if (['telugu', 'తెలుగు'].includes(word) || word === 'english') {
    lang = word === 'english' ? 'en' : 'te';
    await setLang(env, from, lang);
    return startOrder(env, from, lang, startCtx);
  }
  // chosenLang: what they picked (null = never asked yet → startOrder asks).
  let chosenLang = lang;
  if (!lang) {
    const known = await getCustomer(env, from);
    chosenLang = known?.lang || null;
    lang = chosenLang || 'en';
    ctx.lang = lang;
  }

  if (word === 'stop' || word === 'unsubscribe') {
    await sbUpsert(env, '/rest/v1/wa_customers', [{ wa_id: from, opted_out: true, updated_at: new Date().toISOString() }]);
    await sendText(env, from, t(lang, 'stopped'));
    return;
  }

  const isHelp = HELP_WORDS.includes(word) || (userInput.kind === 'button' && userInput.value === 'human_help');
  if (isHelp) return requestHumanHelp(env, from, ctx);

  if (word === 'cancel' || word === 'cancel order') return startCancel(env, from, ctx);
  if (word === 'paid' || word === 'i paid' || word === 'payment done') return checkPaid(env, from, lang);

  if (userInput.kind === 'button' && userInput.value.startsWith('cancel_yes:')) {
    return confirmCancel(env, from, userInput.value.slice('cancel_yes:'.length), lang);
  }
  if (userInput.kind === 'button' && userInput.value === 'cancel_no') {
    await sendText(env, from, t(lang, 'kept'));
    await saveState(env, from, 'idle', { lang });
    return;
  }
  if (userInput.kind === 'button' && userInput.value.startsWith('rate:')) {
    const [, orderId, stars] = userInput.value.split(':');
    return saveRating(env, from, orderId, parseInt(stars, 10) || 3, lang);
  }

  if (userInput.kind === 'button' && userInput.value.startsWith('shop:')) {
    return openTarget(env, from, userInput.value.slice(5), lang, ctx, state.pre);
  }
  // "ghee", "mutton" … typed at the start or while browsing → that item only.
  // (Not during checkout, where free text is a name or address.)
  if (userInput.kind === 'text' && (!state.state || ['idle', 'awaiting_menu_choice', 'awaiting_reorder', 'awaiting_more_items'].includes(state.state))) {
    const target = productFromText(userInput.value);
    if (target) return openTarget(env, from, target, lang, ctx, state.pre);
  }

  const isRestart = RESTART_WORDS.includes(word);

  // A human is handling this chat — stay quiet unless the customer
  // restarts, or nobody has replied for a long time.
  if (state.state === 'human_handoff' && !isRestart) {
    const age = state.updated_at ? (Date.now() - new Date(state.updated_at).getTime()) / 3600000 : 0;
    if (age < HANDOFF_RESUME_HOURS) return;
    return startOrder(env, from, chosenLang, startCtx);
  }

  if (userInput.kind === 'location' && !['awaiting_location'].includes(state.state)) {
    const o = await latestOpenOrder(env, from);
    if (o) {
      const c = o.customer || {}; const a = (c.address && typeof c.address === 'object') ? c.address : { flat: String(c.address || '') };
      const g = userInput.value;
      await fetch(`${env.SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(o.order_id)}`, {
        method: 'PATCH', headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=minimal' },
        body: JSON.stringify({ customer: { ...c, address: { ...a, lat: g.lat, lng: g.lng } } }) });
      const known = await getCustomer(env, from);
      const saved = parseSavedAddress(known?.last_address) || { text: a.flat || '' };
      await sbUpsert(env, '/rest/v1/wa_customers', [{ wa_id: from, last_address: JSON.stringify({ ...saved, lat: g.lat, lng: g.lng }), updated_at: new Date().toISOString() }]);
      await sendText(env, from, t(lang, 'loc_attached', { id: o.order_id }));
      return;
    }
  }

  if (isRestart || ['idle', 'awaiting_cancel_confirm', 'awaiting_lang'].includes(state.state)) {
    return startOrder(env, from, chosenLang, startCtx);
  }

  // Checkout form submitted.
  if (userInput.kind === 'form') {
    const f = userInput.value || {};
    if (!ctx.cart || !ctx.cart.length) return startOrder(env, from, chosenLang, startCtx);
    const rows = await sbGet(env, `/rest/v1/delivery_areas?id=eq.${encodeURIComponent(String(f.area || ''))}&select=id,name,delivery_fee&limit=1`);
    if (!rows[0]) { await sendText(env, from, t(lang, 'form_area_bad')); return startCheckout(env, from, ctx); }
    const address = String(f.address || '').trim().slice(0, 300);
    const sg = ctx.savedGeo;
    const geo = sg && sg.text && address === sg.text ? { lat: sg.lat, lng: sg.lng } : null;
    const next = { ...ctx, area: rows[0], name: String(f.name || ctx.profileName || '').trim().slice(0, 80) || 'Customer',
      address, geo, slot: SLOTS[f.slot] || SLOTS.slot_m, savedGeo: null };
    return placeOrder(env, from, next, f.pay === 'online' ? 'online' : 'cod');
  }

  // Photo-card taps: the button itself says which item and size, so it
  // works from any step (and for cards scrolled up in the chat).
  if (userInput.kind === 'button' && (userInput.value.startsWith('p:') || userInput.value.startsWith('pm:'))) {
    const [kind, slug, q] = userInput.value.split(':');
    const prod = (await getProducts(env)).find((x) => x.slug === slug && x.in_stock !== false);
    if (!prod) { await sendText(env, from, t(lang, 'item_gone')); return showMenu(env, from, ctx, 0); }
    if (kind === 'pm') return showMoreSizes(env, from, ctx, prod);
    const qty = parseQty(prod, q);
    if (qty === null) return showMoreSizes(env, from, ctx, prod);
    if (CUTS[prod.slug]) return askCut(env, from, { ...ctx }, prod, qty);
    return addToCart(env, from, ctx, prod, qty);
  }
  if (userInput.kind === 'button' && userInput.value.startsWith('show:')) {
    const prod = (await getProducts(env)).find((x) => x.slug === userInput.value.slice(5) && x.in_stock !== false);
    if (!prod) return showProductList(env, from, ctx, 0);
    return showProduct(env, from, ctx, prod);
  }
  if (userInput.kind === 'button' && userInput.value === 'cart_continue') return showMenu(env, from, { ...ctx, reminded: false }, 0);
  if (userInput.kind === 'button' && userInput.value === 'cart_clear') return showMenu(env, from, { ...ctx, cart: [], reminded: false }, 0);
  if (userInput.kind === 'button' && userInput.value === 'menu_list') return showProductList(env, from, ctx, 0);
  if (userInput.kind === 'button' && userInput.value.startsWith('menu_more:')) return showMenu(env, from, ctx, parseInt(userInput.value.split(':')[1], 10) || 0);

  if (state.state === 'awaiting_reorder' && userInput.kind === 'button') {
    const r = ctx.reorder;
    if (userInput.value === 'reorder_go' && r) {
      // 1 tap: same items, same address, same time, same way of paying.
      const dues = await findUnpaidDues(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, from);
      const pay = (r.online || dues.count || cartSubtotal(r.cart) > COD_LIMIT) && onlinePayReady(env) ? 'online' : 'cod';
      return placeOrder(env, from, { ...ctx, reorder: null, cart: r.cart, area: r.area, name: r.name || ctx.profileName, address: r.address, geo: r.geo, slot: r.slot }, pay);
    }
    if (userInput.value === 'reorder_edit' && r) return startCheckout(env, from, { ...ctx, reorder: null, cart: r.cart });
    return showMenu(env, from, { ...ctx, reorder: null }, 0);
  }

  if (userInput.kind === 'list' && userInput.value.startsWith('prod_more:')) {
    const page = parseInt(userInput.value.split(':')[1], 10) || 0;
    return showProductList(env, from, ctx, page);
  }

  if (userInput.kind === 'list' && userInput.value.startsWith('grp:')) return showGroup(env, from, ctx, userInput.value.slice(4));

  if (userInput.kind === 'list' && userInput.value.startsWith('prod:')) {
    const slug = userInput.value.slice(5);
    const rows = await sbGet(env, `/rest/v1/products?slug=eq.${encodeURIComponent(slug)}&active=eq.true&select=slug,name,name_te,price,unit,category,short_desc,in_stock&limit=1`);
    const product = rows[0];
    if (!product || product.in_stock === false) { await sendText(env, from, t(lang, 'item_gone')); return showProductList(env, from, ctx, ctx.productPage || 0); }
    return showProduct(env, from, ctx, product);
  }

  if (state.state === 'awaiting_qty') {
    const p = ctx.pendingProduct;
    if (!p) return showProductList(env, from, ctx, ctx.productPage || 0);
    if (userInput.kind === 'list' && userInput.value === 'qty:other') { await sendText(env, from, qtyPrompt(lang, p)); return; }
    if (userInput.kind === 'button' && userInput.value === 'qty:more') return showMoreSizes(env, from, ctx, p);
    let qty = null;
    if ((userInput.kind === 'list' || userInput.kind === 'button') && userInput.value.startsWith('qty:')) qty = parseQty(p, userInput.value.slice(4));
    else if (userInput.kind === 'text') qty = parseQty(p, userInput.value);
    if (qty === null) { await sendText(env, from, t(lang, 'qty_bad') + qtyPrompt(lang, p)); return; }
    if (CUTS[p.slug]) return askCut(env, from, ctx, p, qty);
    return addToCart(env, from, ctx, p, qty);
  }

  if (state.state === 'awaiting_cut' && ctx.pendingProduct) {
    const cuts = CUTS[ctx.pendingProduct.slug] || [];
    let cut = null;
    if (userInput.kind === 'list' && userInput.value.startsWith('cut:')) cut = cuts[parseInt(userInput.value.slice(4), 10)];
    else if (userInput.kind === 'text') cut = cuts.find((c) => c.toLowerCase().startsWith(word.slice(0, 4))) || userInput.value.slice(0, 40);
    if (cut) return addToCart(env, from, ctx, ctx.pendingProduct, ctx.pendingQty, cut);
  }

  if (state.state === 'awaiting_more_items' && userInput.kind === 'button') {
    if (userInput.value === 'more_yes') return showMenu(env, from, ctx, 0);
    if (userInput.value === 'cart_clear') {
      await sendText(env, from, t(lang, 'cart_cleared'));
      return showMenu(env, from, { ...ctx, cart: [] }, 0);
    }
    if (userInput.value === 'more_no') {
      if (!ctx.cart || !ctx.cart.length) { await sendText(env, from, t(lang, 'cart_empty')); return showProductList(env, from, ctx, 0); }
      return startCheckout(env, from, ctx);
    }
  }

  if (userInput.kind === 'list' && userInput.value.startsWith('area_more:')) {
    const page = parseInt(userInput.value.split(':')[1], 10) || 0;
    return showAreaList(env, from, ctx, page);
  }

  if (state.state === 'awaiting_area') {
    if (userInput.kind === 'list' && userInput.value.startsWith('area:')) {
      const rows = await sbGet(env, `/rest/v1/delivery_areas?id=eq.${encodeURIComponent(userInput.value.slice(5))}&select=id,name,delivery_fee&limit=1`);
      if (rows[0]) return chooseArea(env, from, ctx, rows[0]);
    }
    if (userInput.kind === 'text') return searchArea(env, from, ctx, userInput.value);
  }

  if (state.state === 'awaiting_address_confirm' && userInput.kind === 'button') {
    if (userInput.value === 'addr_yes' && ctx.saved) {
      const s = ctx.saved;
      return askSlot(env, from, { ...ctx, address: s.text, geo: s.lat ? { lat: s.lat, lng: s.lng } : null, saved: null });
    }
    return askLocation(env, from, { ...ctx, saved: null });
  }

  if (state.state === 'awaiting_name' && userInput.kind === 'text') {
    const name = userInput.value.trim().slice(0, 80);
    if (name.length < 2) { await sendText(env, from, t(lang, 'name_bad')); return; }
    return askLocation(env, from, { ...ctx, name });
  }

  if (state.state === 'awaiting_location') {
    if (userInput.kind === 'location') {
      const g = userInput.value;
      await sendText(env, from, t(lang, 'loc_got'));
      await saveState(env, from, 'awaiting_address', { ...ctx, geo: { lat: g.lat, lng: g.lng }, geoLabel: g.address || g.name || '' });
      return;
    }
    if (userInput.kind === 'text' && userInput.value.trim().length >= 5) {
      const typed = userInput.value.trim().slice(0, 300);
      // A typed address alone is how riders end up at the wrong house: ask for the
      // map pin once more. If they type again instead, accept it, but the order is
      // flagged "no pin" so the packing sheet shows it and we call before dispatch.
      if (!ctx.pinAsked) {
        await sendText(env, from, t(lang, 'loc_need_pin'));
        await saveState(env, from, 'awaiting_location', { ...ctx, pinAsked: true, address: typed });
        return;
      }
      return askSlot(env, from, { ...ctx, address: typed });
    }
    await sendText(env, from, t(lang, 'loc_retry'));
    return;
  }

  if (state.state === 'awaiting_address' && userInput.kind === 'text') {
    const text = userInput.value.trim().slice(0, 300);
    const full = ctx.geoLabel && !text.includes(ctx.geoLabel) ? `${text} (${ctx.geoLabel})` : text;
    return askSlot(env, from, { ...ctx, address: full.slice(0, 300), geoLabel: null });
  }

  if (state.state === 'awaiting_slot' && userInput.kind === 'button' && SLOTS[userInput.value]) {
    return askPayment(env, from, { ...ctx, slot: SLOTS[userInput.value] });
  }

  if (state.state === 'awaiting_payment' && userInput.kind === 'button') {
    if (userInput.value === 'pay_cod') return finalizeCOD(env, from, ctx);
    if (userInput.value === 'pay_online') return finalizeOnline(env, from, ctx);
  }

  // Not understood. The second time in a row, hand over to a person
  // instead of repeating the same help text.
  if (fails >= 1) return requestHumanHelp(env, from, ctx, true);
  await sendText(env, from, t(lang, 'not_understood'));
  await saveState(env, from, state.state, { ...ctx, fails: fails + 1 });
}

// ── HTTP entry point ─────────────────────────────────────────

module.exports = async (req, res) => {
  const env = process.env;

  // Supabase "Send SMS" hook (public URL /api/send-otp is rewritten here):
  // delivers the login code on WhatsApp. It checks its own signature.
  if ((req.query && req.query.otp === '1') || /[?&]otp=1\b/.test(req.url || '')
      || req.headers['webhook-signature']) {
    return require('./_lib/send-otp')(req, res);
  }

  // Razorpay Payment Link webhook (public URL /api/whatsapp-payment-webhook
  // is rewritten here by vercel.json). Merged into this function to stay
  // within the Hobby plan's 12-function limit.
  const isRazorpay = (req.query && req.query.razorpay === '1')
    || /[?&]razorpay=1\b/.test(req.url || '')
    || !!req.headers['x-razorpay-signature'];
  if (isRazorpay) return handleRazorpayPaymentLink(req, res);

  if (req.method === 'GET') {
    const url = new URL(req.url, 'http://x');
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && token === env.META_VERIFY_TOKEN) {
      res.status(200).send(challenge);
    } else {
      res.status(403).send('Forbidden');
    }
    return;
  }

  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

  if (!env.META_ACCESS_TOKEN || !env.META_PHONE_NUMBER_ID || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('WhatsApp webhook not configured');
    res.status(200).json({ ok: true }); // ack anyway so Meta doesn't retry-storm
    return;
  }

  const raw = await readRaw(req);

  // Required, not optional: without it anyone who finds this URL could post
  // fake "messages" and create orders in any customer's name.
  if (!env.META_APP_SECRET) {
    console.error('META_APP_SECRET not set — refusing unsigned WhatsApp webhook');
    res.status(200).json({ ok: true }); // ack so Meta doesn't retry-storm
    return;
  }
  {
    const expected = 'sha256=' + crypto.createHmac('sha256', env.META_APP_SECRET).update(raw).digest('hex');
    const received = req.headers['x-hub-signature-256'] || '';
    const valid = received.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
    if (!valid) { res.status(403).json({ error: 'Invalid signature' }); return; }
  }

  let body;
  try { body = JSON.parse(raw); } catch { res.status(200).json({ ok: true }); return; }

  let from; // hoisted so the catch block below can still message the customer
  try {
    const value = body.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];

    if (!msg) {
      // Status callbacks (sent/delivered/read) — nothing to do.
      res.status(200).json({ ignored: true });
      return;
    }

    from = msg.from;

    // (the duplicate check is run together with the reads below)
    let userInput;
    if (msg.type === 'text') userInput = { kind: 'text', value: (msg.text?.body || '').trim() };
    else if (msg.type === 'interactive' && msg.interactive?.type === 'nfm_reply') {
      let form = {};
      try { form = JSON.parse(msg.interactive.nfm_reply.response_json || '{}'); } catch (e) { form = {}; }
      userInput = { kind: 'form', value: form };
    }
    // Quick-reply button on a broadcast: payload says what to open.
    else if (msg.type === 'button' && String(msg.button?.payload || '').startsWith('shop:')) userInput = { kind: 'button', value: msg.button.payload };
    else if (msg.type === 'button') userInput = { kind: 'text', value: (msg.button?.text || '').trim() };
    else if (msg.type === 'interactive' && msg.interactive?.type === 'list_reply') userInput = { kind: 'list', value: msg.interactive.list_reply.id };
    else if (msg.type === 'interactive' && msg.interactive?.type === 'button_reply') userInput = { kind: 'button', value: msg.interactive.button_reply.id };
    else if (msg.type === 'location' && msg.location) userInput = { kind: 'location', value: { lat: msg.location.latitude, lng: msg.location.longitude, name: msg.location.name || '', address: msg.location.address || '' } };
    else userInput = { kind: 'other', value: null };

    // History for Admin → Chats + when they last wrote (24 h reply rule).
    const inText = userInput.kind === 'text' ? userInput.value
      : userInput.kind === 'location' ? `[location] ${userInput.value.address || userInput.value.name || ''} https://maps.google.com/?q=${userInput.value.lat},${userInput.value.lng}`
      : userInput.kind === 'form' ? `[form] ${['name', 'address', 'slot', 'pay'].map((k) => userInput.value[k]).filter(Boolean).join(' · ')}`
      : (msg.type === 'interactive' ? `[tapped] ${msg.interactive?.list_reply?.title || msg.interactive?.button_reply?.title || ''}` : msg.type === 'button' ? `[tapped] ${msg.button?.text || ''}` : `[${msg.type}]`);
    userInput.profileName = String(value?.contacts?.[0]?.profile?.name || '').slice(0, 60);

    // "Confirm on WhatsApp" button on the website order page: reply with the
    // order confirmation (only to the number that placed the order).
    if (userInput.kind === 'text' && waOrderConfirm.isOrderConfirmRequest(userInput.value)) {
      const [claimed, confirmText] = await Promise.all([
        claimMessage(env, msg.id),
        waOrderConfirm.buildReply(env, from, userInput.value),
      ]);
      if (!claimed) { res.status(200).json({ ok: true, duplicate: true }); return; }
      track(logMessage(env, from, 'in', 'customer', msg.type, inText));
      track(sbUpsert(env, '/rest/v1/wa_customers', [{ wa_id: from, last_inbound_at: new Date().toISOString() }]));
      await sendMessage(env, from, { type: 'text', text: { body: confirmText, preview_url: false } }, { noLog: true });
      track(logMessage(env, from, 'out', 'bot', 'text', '[order confirmation sent]'));
      await Promise.all(bgJobs.splice(0));
      res.status(200).json({ ok: true });
      return;
    }

    // "Login with WhatsApp" from the website: reply with a one-time login link.
    // Fast path: skips the ordering-flow reads, and builds the link while the
    // duplicate check runs. Works even if the chat is handed off to a human.
    if (userInput.kind === 'text' && waLogin.isLoginRequest(userInput.value)) {
      const [claimed, loginText] = await Promise.all([
        claimMessage(env, msg.id),
        waLogin.prepareLogin(env, from, userInput.value, userInput.profileName),
      ]);
      if (!claimed) { res.status(200).json({ ok: true, duplicate: true }); return; }
      track(logMessage(env, from, 'in', 'customer', msg.type, inText));
      track(sbUpsert(env, '/rest/v1/wa_customers', [{ wa_id: from, last_inbound_at: new Date().toISOString() }]));
      await sendMessage(env, from, { type: 'text', text: { body: loginText, preview_url: false } }, { noLog: true });
      track(logMessage(env, from, 'out', 'bot', 'text', '[login link sent]'));
      await Promise.all(bgJobs.splice(0));
      res.status(200).json({ ok: true });
      return;
    }

    // One round of parallel reads instead of five in a row.
    const [claimed, state, customer, win] = await Promise.all([
      claimMessage(env, msg.id), getState(env, from), getCustomer(env, from), getOpenWindow(env),
    ]);
    if (!claimed) {
      // Meta retried this exact delivery, or we're racing a double-tap —
      // it was already (or is already being) processed. Don't do it twice.
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }
    track(logMessage(env, from, 'in', 'customer', msg.type, inText));
    track(sbUpsert(env, '/rest/v1/wa_customers', [{ wa_id: from, last_inbound_at: new Date().toISOString() }]));
    state.pre = { customer, win };
    await routeMessage(env, from, userInput, state);
  } catch (e) {
    console.error('WhatsApp webhook processing error', e);
    if (from) {
      try { await sendText(env, from, "Sorry, something went wrong on our end. Type *hi* to start over, or *talk* to reach us directly."); }
      catch (e2) { console.error('fallback send failed', e2); }
    }
  }

  await Promise.all(bgJobs.splice(0));
  res.status(200).json({ ok: true });
};
