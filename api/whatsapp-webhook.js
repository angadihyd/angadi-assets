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

const COD_LIMIT = 5000; // ₹ — matches the website's COD limit
const RESTART_WORDS = ['hi', 'hello', 'hey', 'menu', 'order', 'start'];
const HELP_WORDS = ['talk', 'help', 'human', 'agent', 'support', 'call', 'question'];
const GRAPH_VERSION = 'v25.0';

// ── Low-level helpers ──────────────────────────────────────────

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

async function sendMessage(env, to, payload) {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${env.META_PHONE_NUMBER_ID}/messages`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, ...payload }),
  });
  if (!r.ok) console.error('WA send failed', r.status, await r.text());
  return r;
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
      action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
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
        sections: [{ rows: rows.slice(0, 10).map((r) => ({ id: r.id, title: r.title.slice(0, 24), description: (r.description || '').slice(0, 72) })) }],
      },
    },
  });
}

// ── Conversation state ───────────────────────────────────────

async function getState(env, waId) {
  const rows = await sbGet(env, `/rest/v1/wa_conversation_state?wa_id=eq.${encodeURIComponent(waId)}&select=state,context&limit=1`);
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
  const now = new Date().toISOString();
  const rows = await sbGet(env, `/rest/v1/order_windows?is_active=eq.true&opens_at=lte.${now}&closes_at=gte.${now}&order=closes_at.asc&limit=1`);
  return rows[0] || null;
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
  const t = String(text || '').toLowerCase().replace(',', '.').trim();
  const num = parseFloat((t.match(/\d+(\.\d+)?/) || [])[0]);
  const u = unitOf(p);
  let q = null;
  if (u === 'egg') {
    const n = Number.isFinite(num) ? num : 1;
    if (/dozen|doz/.test(t)) q = n * 12;
    else if (/tray/.test(t)) q = n * 30;
    else if (Number.isFinite(num)) q = num;
  } else if (u === 'kg') {
    if (!Number.isFinite(num)) return null;
    q = (/\d\s*g(m|ms|rams?)?\b/.test(t) && !/kg/.test(t)) ? num / 1000 : num;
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

function qtyPrompt(p) {
  const u = unitOf(p);
  if (u === 'egg') return 'Type how many eggs, e.g. *18*, *2 dozen* or *1 tray* (30 eggs).';
  if (u === 'kg') return 'Type the weight, e.g. *1.5* (kg) or *750g*.';
  return `Type how many (${p.unit} each), e.g. *2*.`;
}

function cartLines(cart) {
  return cart.map((i) => `• ${i.label || `${i.qty} ${i.unit}`} ${i.name} — ${rupees(lineTotal(i))}`).join('\n');
}
function lineTotal(i) { return Math.round(i.price * i.qty); }
function cartSubtotal(cart) { return cart.reduce((s, i) => s + lineTotal(i), 0); }
// WhatsApp list titles are cut at 24 characters: drop a long "(…)" first.
function shortTitle(name) {
  const n = String(name || '');
  if (n.length <= 24) return n;
  const plain = n.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return plain.length <= 24 ? plain : plain.slice(0, 23) + '…';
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
    ...(ctx.geo ? { lat: ctx.geo.lat, lng: ctx.geo.lng } : {}),
  };
}
function orderCustomer(ctx, to) {
  return {
    name: ctx.name, phone: to, source: 'whatsapp',
    address: orderAddress(ctx), area: ctx.area?.name || '',
    ...(ctx.deliveryDate ? { delivery_date: ctx.deliveryDate } : {}),
  };
}
function orderItems(cart) {
  return cart.map((i) => ({ name: i.name, price: i.price, qty: i.qty, unit: i.unit, ...(i.label ? { label: i.label } : {}) }));
}

// ── Menu, areas, location ────────────────────────────────────

async function showProductList(env, to, ctx, page = 0) {
  const products = await sbGet(env, `/rest/v1/products?select=slug,name,price,unit,category,short_desc&active=eq.true&in_stock=eq.true&order=sort_order.asc`);
  if (!products.length) {
    await sendText(env, to, 'Sorry, nothing is available to order right now. Please check back soon.');
    return;
  }
  const pageSize = 9; // leaves room for a "more items" row (10-row cap)
  const start = page * pageSize;
  const slice = products.slice(start, start + pageSize);
  const rows = slice.map((p) => ({
    id: `prod:${p.slug}`,
    title: shortTitle(p.name),
    description: `${rupees(p.price)}/${p.unit}${p.short_desc ? ' · ' + p.short_desc : ''}`,
  }));
  if (start + pageSize < products.length) rows.push({ id: `prod_more:${page + 1}`, title: '➡️ More items' });
  const cart = (ctx && ctx.cart) || [];
  const body = cart.length
    ? `🛒 Cart: ${cart.length} item${cart.length > 1 ? 's' : ''} · ${rupees(cartSubtotal(cart))}\n\nPick another item:`
    : 'Tap *View Menu* to pick an item:';
  await sendList(env, to, body, 'View Menu', rows);
  await saveState(env, to, 'awaiting_menu_choice', { ...(ctx || {}), productPage: page });
}

async function showQtyChoices(env, to, ctx, p) {
  const rows = qtyOptions(p).map((q) => ({ id: `qty:${q}`, title: qtyLabel(p, q), description: rupees(p.price * q) }));
  rows.push({ id: 'qty:other', title: '✏️ Other amount', description: 'Type your own quantity' });
  const desc = p.short_desc ? `\n${p.short_desc}` : '';
  await sendList(env, to, `*${p.name}*\n${rupees(p.price)}/${p.unit}${desc}\n\nHow much would you like?`, 'Choose quantity', rows);
  await saveState(env, to, 'awaiting_qty', { ...ctx, pendingProduct: p });
}

async function addToCart(env, to, ctx, p, qty) {
  const label = qtyLabel(p, qty);
  const cart = [...(ctx.cart || []), { slug: p.slug, name: p.name, price: Number(p.price), unit: p.unit, qty, label }];
  await sendButtons(env, to,
    `✅ Added ${label} ${p.name} — ${rupees(p.price * qty)}\n\n🛒 *Your cart*\n${cartLines(cart)}\n\nSubtotal: *${rupees(cartSubtotal(cart))}*`,
    [
      { id: 'more_yes', title: '➕ Add more' },
      { id: 'more_no', title: '✅ Checkout' },
      { id: 'cart_clear', title: '🗑 Clear cart' },
    ]);
  await saveState(env, to, 'awaiting_more_items', { ...ctx, cart, pendingProduct: null });
}

async function showAreaList(env, to, ctx, page = 0) {
  const areas = await sbGet(env, `/rest/v1/delivery_areas?select=id,name,delivery_fee&active=eq.true&order=sort_order.asc`);
  const pageSize = 9; // leaves room for a "more areas" row (10-row cap)
  const start = page * pageSize;
  const slice = areas.slice(start, start + pageSize);
  const rows = slice.map((a) => ({ id: `area:${a.id}`, title: a.name, description: Number(a.delivery_fee) ? `Delivery ${rupees(a.delivery_fee)}` : 'Free delivery' }));
  if (start + pageSize < areas.length) rows.push({ id: `area_more:${page + 1}`, title: '➡️ More areas' });
  await sendList(env, to, '📍 Which area should we deliver to?', 'Choose Area', rows);
  await saveState(env, to, 'awaiting_area', { ...ctx, areaPage: page });
}

async function askLocation(env, to, ctx) {
  await sendMessage(env, to, {
    type: 'interactive',
    interactive: {
      type: 'location_request_message',
      body: { text: '📍 Please share your delivery location: tap *Send location* below (best when you are at home), so our delivery partner can find you easily.\n\nOr simply type your full address.' },
      action: { name: 'send_location' },
    },
  });
  await saveState(env, to, 'awaiting_location', ctx);
}

async function startOrder(env, to) {
  const win = await getOpenWindow(env);
  if (!win) {
    await sendText(env, to, "🙏 Namaste! *Angadi* orders are closed right now.\n\nWe take orders every week for the next delivery day. We'll be ready when the window opens.\n\nType *hi* anytime to check again, or *talk* to reach our team.");
    await saveState(env, to, 'idle', {});
    return;
  }
  const known = await sbGet(env, `/rest/v1/wa_customers?wa_id=eq.${encodeURIComponent(to)}&select=name&limit=1`);
  const first = known[0]?.name ? ` ${String(known[0].name).split(' ')[0]}` : '';
  await sendText(env, to,
    `🙏 Namaste${first}! Welcome to *Angadi*. Village-fresh meat, cut on the day of delivery.\n\n`
    + `🗓 Next delivery: *${formatDateIST(win.delivery_date)}*\n`
    + `⏰ Order before: *${formatIST(win.closes_at)}*\n\n`
    + 'Type *talk* anytime to chat with our team, or *cancel* to cancel an order.');
  await showProductList(env, to, { cart: [], windowId: win.id, deliveryDate: win.delivery_date }, 0);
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
    if (!live || live.active === false || live.in_stock === false) { unavailable.push(item.name); continue; }
    refreshed.push({ ...item, price: Number(live.price), name: live.name, unit: live.unit });
  }
  return { cart: refreshed, unavailable };
}

async function askPayment(env, to, ctx) {
  const { cart, unavailable } = await refreshCartPrices(env, ctx.cart);
  if (unavailable.length) {
    await sendText(env, to, `⚠️ Sorry, this became unavailable and was removed from your order: ${unavailable.join(', ')}`);
  }
  if (!cart.length) {
    await sendText(env, to, 'Your cart is now empty. Please pick items again.');
    await showProductList(env, to, { ...ctx, cart: [] }, 0);
    return;
  }
  const subtotal = cartSubtotal(cart);
  const fee = Number(ctx.area.delivery_fee || 0);
  const total = Math.round(subtotal + fee);
  await sendText(env, to,
    `🧾 *Order summary*\n${cartLines(cart)}\n\n`
    + `Delivery (${ctx.area.name}): ${fee ? rupees(fee) : 'Free'}\n`
    + `*Total: ${rupees(total)}*\n\n`
    + `👤 ${ctx.name}\n📍 ${addressLine(ctx)}${ctx.geo ? ' (location shared ✅)' : ''}`
    + (ctx.deliveryDate ? `\n🗓 Delivery: ${formatDateIST(ctx.deliveryDate)}` : ''));
  // Unpaid COD dues on this number → no COD (Admin → Dues).
  const dues = await findUnpaidDues(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, to);
  if (dues.count) {
    await sendText(env, to, `ℹ️ ${duesMessage(dues)}`);
    await sendButtons(env, to, 'How would you like to pay?', nonCodButtons(env));
  } else {
    await sendButtons(env, to, 'How would you like to pay?', [
      { id: 'pay_cod', title: '💵 Pay at delivery' },
      ...(onlinePayReady(env) ? [{ id: 'pay_online', title: '💳 Pay online now' }] : []),
      { id: 'human_help', title: '💬 Talk to us' },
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

function confirmationText(orderId, ctx, payLine) {
  return `✅ *Order confirmed!*\n\n`
    + `🧾 Order: *${orderId}*\n${cartLines(ctx.cart)}\n*Total: ${rupees(ctx.total)}*\n\n`
    + (ctx.deliveryDate ? `🗓 Delivery: *${formatDateIST(ctx.deliveryDate)}*\n` : '')
    + `📍 ${addressLine(ctx)}\n${payLine}\n\n`
    + "We'll message you here when it's out for delivery. Type *cancel* if you need to cancel.\n"
    + 'Thank you for choosing Angadi! 🙏';
}

async function finalizeCOD(env, to, ctx) {
  if (ctx.total > COD_LIMIT) {
    await sendText(env, to, `Cash on Delivery is available for orders up to ${rupees(COD_LIMIT)}.`);
    await sendButtons(env, to, 'How would you like to pay?', nonCodButtons(env));
    return;
  }
  // Re-check here too: an old "Cash on Delivery" button can still be tapped.
  const dues = await findUnpaidDues(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, to);
  if (dues.count) {
    await sendText(env, to, `ℹ️ ${duesMessage(dues)}`);
    await sendButtons(env, to, 'How would you like to pay?', nonCodButtons(env));
    return;
  }
  const orderId = newOrderId();
  const ok = await sbPost(env, '/rest/v1/orders', [{
    order_id: orderId,
    customer: orderCustomer(ctx, to),
    items: orderItems(ctx.cart),
    subtotal: ctx.subtotal, delivery: ctx.area.delivery_fee || 0, discount: 0, total: ctx.total,
    payment: 'cod', status: 'confirmed_cod',
  }]);
  if (!ok) { await sendText(env, to, 'Sorry, something went wrong saving your order. Please try again in a moment.'); return; }
  await upsertCustomer(env, to, ctx.name, JSON.stringify({ text: ctx.address, ...(ctx.geo || {}) }), ctx.area.name);
  await sendText(env, to, confirmationText(orderId, ctx, `💵 Pay *${rupees(ctx.total)}* in cash or UPI at delivery.`));
  await saveState(env, to, 'idle', {});
}

// Online payment: needs Razorpay keys. Payment is confirmed by the site's
// Razorpay webhook (with "payment_link.paid" ticked), or by the bot asking
// Razorpay directly when the customer types *paid*.
function onlinePayReady(env) {
  return !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

// Choices when Cash on Delivery isn't allowed: online pay if it's set up,
// and always a way to reach a person.
function nonCodButtons(env) {
  return [
    ...(onlinePayReady(env) ? [{ id: 'pay_online', title: '💳 Pay online now' }] : []),
    { id: 'human_help', title: '💬 Talk to us' },
  ];
}

async function finalizeOnline(env, to, ctx) {
  if (!onlinePayReady(env)) {
    await sendText(env, to, 'Online payment is not available right now. Please choose Cash/UPI at door, or type *talk* to reach us.');
    return;
  }
  const orderId = newOrderId();
  const link = await createRazorpayLink(env, { orderId, name: ctx.name, phone: to, amount: ctx.total });
  if (!link) {
    await sendText(env, to, 'Sorry, creating the payment link failed. Please try again in a moment, or choose Cash/UPI at door.');
    return;
  }
  const ok = await sbPost(env, '/rest/v1/orders', [{
    order_id: orderId,
    razorpay_payment_link_id: link.id,
    customer: orderCustomer(ctx, to),
    items: orderItems(ctx.cart),
    subtotal: ctx.subtotal, delivery: ctx.area.delivery_fee || 0, discount: 0, total: ctx.total,
    payment: 'razorpay_link', status: 'pending',
  }]);
  if (!ok) { await sendText(env, to, 'Sorry, something went wrong saving your order. Please try again in a moment.'); return; }
  await upsertCustomer(env, to, ctx.name, JSON.stringify({ text: ctx.address, ...(ctx.geo || {}) }), ctx.area.name);
  await sendText(env, to,
    `🧾 Order *${orderId}* saved. *${rupees(ctx.total)}*\n\n`
    + `💳 Pay securely here (UPI, cards, netbanking):\n${link.short_url}\n\n`
    + "Your order is confirmed as soon as the payment goes through. You'll get a message here. If it doesn't arrive, type *paid*.");
  await saveState(env, to, 'idle', {});
}

// ── Cancel / payment check ───────────────────────────────────

const BOT_CANCELLABLE = ['pending', 'confirmed', 'confirmed_cod'];

async function latestOpenOrder(env, phone) {
  const rows = await sbGet(env,
    `/rest/v1/orders?customer->>phone=eq.${encodeURIComponent(phone)}&status=in.(${BOT_CANCELLABLE.join(',')},paid)`
    + '&select=order_id,status,total,payment,payment_id,razorpay_payment_link_id,customer&order=placed_at.desc&limit=1');
  return rows[0] || null;
}

async function startCancel(env, from, ctx) {
  const o = await latestOpenOrder(env, from);
  if (!o) {
    if (ctx && ctx.cart && ctx.cart.length) {
      await sendText(env, from, '🗑 Your cart has been cleared. Type *hi* to start a new order.');
    } else {
      await sendText(env, from, "You don't have an open order to cancel. Type *hi* to place an order.");
    }
    await saveState(env, from, 'idle', {});
    return;
  }
  if (o.payment_id || o.status === 'paid') {
    await sendText(env, from, `Order *${o.order_id}* is already paid online, so our team will cancel it and arrange your refund.`);
    return requestHumanHelp(env, from, { ...ctx, cancelOrder: o.order_id });
  }
  await sendButtons(env, from, `Cancel order *${o.order_id}* (${rupees(o.total)})?`, [
    { id: `cancel_yes:${o.order_id}`, title: '❌ Yes, cancel it' },
    { id: 'cancel_no', title: '✅ Keep my order' },
  ]);
  await saveState(env, from, 'awaiting_cancel_confirm', { ...ctx });
}

async function confirmCancel(env, from, orderId) {
  const r = await fetch(
    `${env.SUPABASE_URL}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&customer->>phone=eq.${encodeURIComponent(from)}`
    + `&status=in.(${BOT_CANCELLABLE.join(',')})&payment_id=is.null`,
    { method: 'PATCH', headers: { ...sbHeaders(env.SUPABASE_SERVICE_ROLE_KEY), Prefer: 'return=representation' },
      body: JSON.stringify({ status: 'cancelled', cancelled_at: new Date().toISOString() }) });
  const rows = r.ok ? await r.json() : [];
  if (rows.length) {
    await sendText(env, from, `❌ Order *${orderId}* is cancelled.\n\nType *hi* anytime to order again. 🙏`);
  } else {
    await sendText(env, from, `Sorry, order *${orderId}* can't be cancelled here any more (it may already be on its way). Type *talk* and our team will help.`);
  }
  await saveState(env, from, 'idle', {});
}

async function checkPaid(env, from) {
  const o = await latestOpenOrder(env, from);
  if (!o || !o.razorpay_payment_link_id) {
    await sendText(env, from, "I couldn't find an unpaid online order for this number. Type *hi* to order, or *talk* to reach us.");
    return;
  }
  if (o.payment_id || o.status === 'paid') {
    await sendText(env, from, `✅ Payment for order *${o.order_id}* is already received. Your order is confirmed!`);
    return;
  }
  const res = await checkPaymentLink(env, o.razorpay_payment_link_id);
  if (!res.paid) {
    await sendText(env, from, `We haven't received the payment for *${o.order_id}* yet. If you just paid, wait a minute and type *paid* again, or *talk* to reach us.`);
  }
  // when paid, markPaymentLinkPaid already sent the confirmation message
}

// Hands the conversation off to a human. Notifies ADMIN_WHATSAPP_NUMBER (if
// set) and puts the customer's chat into 'human_handoff' — the bot goes
// quiet for that number until they type a restart word, so it doesn't talk
// over whoever picks up the conversation.
async function requestHumanHelp(env, from, ctx) {
  await sendText(env, from, "Got it! Our team will reply here shortly. 💬\nType *hi* anytime to go back to ordering.");
  if (env.ADMIN_WHATSAPP_NUMBER) {
    const label = ctx?.name ? `${ctx.name} (${from})` : from;
    const extra = ctx?.cancelOrder ? `\nWants to cancel PAID order ${ctx.cancelOrder} (refund needed).` : '';
    await sendText(env, env.ADMIN_WHATSAPP_NUMBER, `💬 Customer wants to talk: ${label}${extra}\nhttps://wa.me/${from}`);
  }
  await saveState(env, from, 'human_handoff', ctx || {});
}

// ── Main routing ──────────────────────────────────────────────

async function routeMessage(env, from, userInput, state) {
  const ctx = state.context || {};
  const word = userInput.kind === 'text' ? userInput.value.toLowerCase().replace(/[^a-z ]/g, '').trim() : '';

  const isHelp = HELP_WORDS.includes(word) || (userInput.kind === 'button' && userInput.value === 'human_help');
  if (isHelp) return requestHumanHelp(env, from, ctx);

  if (word === 'cancel' || word === 'cancel order') return startCancel(env, from, ctx);
  if (word === 'paid' || word === 'i paid' || word === 'payment done') return checkPaid(env, from);

  if (userInput.kind === 'button' && userInput.value.startsWith('cancel_yes:')) {
    return confirmCancel(env, from, userInput.value.slice('cancel_yes:'.length));
  }
  if (userInput.kind === 'button' && userInput.value === 'cancel_no') {
    await sendText(env, from, '👍 Your order stays as it is. Type *hi* to order something else.');
    await saveState(env, from, 'idle', {});
    return;
  }

  const isRestart = RESTART_WORDS.includes(word);

  // A human is expected to be handling this chat — stay quiet unless the
  // customer explicitly restarts the bot.
  if (state.state === 'human_handoff' && !isRestart) return;

  if (isRestart || state.state === 'idle' || state.state === 'awaiting_cancel_confirm') {
    return startOrder(env, from);
  }

  if (userInput.kind === 'list' && userInput.value.startsWith('prod_more:')) {
    const page = parseInt(userInput.value.split(':')[1], 10) || 0;
    await showProductList(env, from, ctx, page);
    return;
  }

  if (userInput.kind === 'list' && userInput.value.startsWith('prod:')) {
    const slug = userInput.value.slice(5);
    const rows = await sbGet(env, `/rest/v1/products?slug=eq.${encodeURIComponent(slug)}&active=eq.true&select=slug,name,price,unit,category,short_desc,in_stock&limit=1`);
    const product = rows[0];
    if (!product || product.in_stock === false) { await sendText(env, from, 'Sorry, that item is not available right now.'); await showProductList(env, from, ctx, ctx.productPage || 0); return; }
    await showQtyChoices(env, from, ctx, product);
    return;
  }

  if (state.state === 'awaiting_qty') {
    const p = ctx.pendingProduct;
    if (!p) { await sendText(env, from, "Sorry, let's pick that item again."); await showProductList(env, from, ctx, ctx.productPage || 0); return; }
    if (userInput.kind === 'list' && userInput.value === 'qty:other') {
      await sendText(env, from, qtyPrompt(p));
      return;
    }
    let qty = null;
    if (userInput.kind === 'list' && userInput.value.startsWith('qty:')) qty = parseQty(p, userInput.value.slice(4));
    else if (userInput.kind === 'text') qty = parseQty(p, userInput.value);
    if (qty === null) { await sendText(env, from, `Sorry, I couldn't read that amount. ${qtyPrompt(p)}`); return; }
    await addToCart(env, from, ctx, p, qty);
    return;
  }

  if (state.state === 'awaiting_more_items' && userInput.kind === 'button') {
    if (userInput.value === 'more_yes') { await showProductList(env, from, ctx, 0); return; }
    if (userInput.value === 'cart_clear') {
      await sendText(env, from, '🗑 Cart cleared.');
      await showProductList(env, from, { ...ctx, cart: [] }, 0);
      return;
    }
    if (userInput.value === 'more_no') {
      if (!ctx.cart || !ctx.cart.length) {
        await sendText(env, from, 'Your cart is empty. Please pick at least one item.');
        await showProductList(env, from, ctx, 0);
        return;
      }
      await showAreaList(env, from, ctx);
      return;
    }
  }

  if (userInput.kind === 'list' && userInput.value.startsWith('area_more:')) {
    const page = parseInt(userInput.value.split(':')[1], 10) || 0;
    await showAreaList(env, from, ctx, page);
    return;
  }

  if (state.state === 'awaiting_area' && userInput.kind === 'list' && userInput.value.startsWith('area:')) {
    const areaId = userInput.value.slice(5);
    const rows = await sbGet(env, `/rest/v1/delivery_areas?id=eq.${encodeURIComponent(areaId)}&select=id,name,delivery_fee&limit=1`);
    const area = rows[0];
    if (!area) { await sendText(env, from, 'Please pick an area from the list.'); return; }

    const known = await sbGet(env, `/rest/v1/wa_customers?wa_id=eq.${encodeURIComponent(from)}&select=name,last_address,last_area&limit=1`);
    const saved = parseSavedAddress(known[0]?.last_address);
    const newCtx = { ...ctx, area };
    // Offer the saved address only for the same area — a saved Miyapur
    // address is no use for a Kondapur delivery.
    const sameArea = !known[0]?.last_area || String(known[0].last_area).toLowerCase() === String(area.name).toLowerCase();
    if (known[0]?.name && saved?.text && sameArea) {
      newCtx.name = known[0].name;
      newCtx.saved = saved;
      await sendButtons(env, from, `Deliver to your saved address?\n👤 ${known[0].name}\n📍 ${saved.text}${saved.lat ? ' (location saved ✅)' : ''}`, [
        { id: 'addr_yes', title: '✅ Yes, same' },
        { id: 'addr_no', title: '📍 New address' },
      ]);
      await saveState(env, from, 'awaiting_address_confirm', newCtx);
    } else if (known[0]?.name) {
      await askLocation(env, from, { ...newCtx, name: known[0].name });
    } else {
      await sendText(env, from, '👤 What name should we put on the order?');
      await saveState(env, from, 'awaiting_name', newCtx);
    }
    return;
  }

  if (state.state === 'awaiting_address_confirm' && userInput.kind === 'button') {
    if (userInput.value === 'addr_yes' && ctx.saved) {
      const s = ctx.saved;
      await askPayment(env, from, { ...ctx, address: s.text, geo: s.lat ? { lat: s.lat, lng: s.lng } : null, saved: null });
    } else {
      await askLocation(env, from, { ...ctx, saved: null });
    }
    return;
  }

  if (state.state === 'awaiting_name' && userInput.kind === 'text') {
    const name = userInput.value.trim().slice(0, 80);
    if (name.length < 2) { await sendText(env, from, 'Please type the name for the order.'); return; }
    await askLocation(env, from, { ...ctx, name });
    return;
  }

  if (state.state === 'awaiting_location') {
    if (userInput.kind === 'location') {
      const g = userInput.value;
      await sendText(env, from, '📍 Got your location, thank you! ✅\n\nNow type your *house/flat no., building name and a landmark*.');
      await saveState(env, from, 'awaiting_address', { ...ctx, geo: { lat: g.lat, lng: g.lng }, geoLabel: g.address || g.name || '' });
      return;
    }
    if (userInput.kind === 'text' && userInput.value.trim().length >= 5) {
      await askPayment(env, from, { ...ctx, address: userInput.value.trim().slice(0, 300) });
      return;
    }
    await sendText(env, from, 'Please tap *Send location*, or type your full address (house no., street, landmark).');
    return;
  }

  if (state.state === 'awaiting_address' && userInput.kind === 'text') {
    const text = userInput.value.trim().slice(0, 300);
    const full = ctx.geoLabel && !text.includes(ctx.geoLabel) ? `${text} (${ctx.geoLabel})` : text;
    await askPayment(env, from, { ...ctx, address: full.slice(0, 300), geoLabel: null });
    return;
  }

  if (state.state === 'awaiting_payment' && userInput.kind === 'button') {
    if (userInput.value === 'pay_cod') await finalizeCOD(env, from, ctx);
    else if (userInput.value === 'pay_online') await finalizeOnline(env, from, ctx);
    return;
  }

  await sendText(env, from, "Sorry, I didn't understand that. 🙏\nType *hi* to start an order, *cancel* to cancel one, or *talk* to reach our team.");
}

// ── HTTP entry point ─────────────────────────────────────────

module.exports = async (req, res) => {
  const env = process.env;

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

    const claimed = await claimMessage(env, msg.id);
    if (!claimed) {
      // Meta retried this exact delivery, or we're racing a double-tap —
      // it was already (or is already being) processed. Don't do it twice.
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }

    let userInput;
    if (msg.type === 'text') userInput = { kind: 'text', value: (msg.text?.body || '').trim() };
    else if (msg.type === 'interactive' && msg.interactive?.type === 'list_reply') userInput = { kind: 'list', value: msg.interactive.list_reply.id };
    else if (msg.type === 'interactive' && msg.interactive?.type === 'button_reply') userInput = { kind: 'button', value: msg.interactive.button_reply.id };
    else if (msg.type === 'location' && msg.location) userInput = { kind: 'location', value: { lat: msg.location.latitude, lng: msg.location.longitude, name: msg.location.name || '', address: msg.location.address || '' } };
    else userInput = { kind: 'other', value: null };

    const state = await getState(env, from);
    await routeMessage(env, from, userInput, state);
  } catch (e) {
    console.error('WhatsApp webhook processing error', e);
    if (from) {
      try { await sendText(env, from, "Sorry, something went wrong on our end. Type *hi* to start over, or *talk* to reach us directly."); }
      catch (e2) { console.error('fallback send failed', e2); }
    }
  }

  res.status(200).json({ ok: true });
};
