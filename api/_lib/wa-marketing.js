// ═══════════════════════════════════════════════════════════════
//  WhatsApp marketing: audience segments, scheduled campaigns and the
//  abandoned-cart reminder. Used by Admin → Marketing and the daily cron
//  (/api/admin?cron=marketing).
//
//  Rules live in site_settings key "wa_marketing":
//    { rules: { weekly_open:{on}, last_call:{on}, winback:{on}, cart_reminder:{on} },
//      sent: { "open:<windowId>": iso, "last:<windowId>": iso }, photo }
//  site_settings is PUBLIC READ — never put phone numbers in it. Per-person
//  history lives in wa_customers (invited_at, winback_at), which is private.
//
//  Imported contacts (wa_customers.source = 'import') are kept in their own
//  group until they message the bot or order; they are never included in
//  "everyone" or the automatic messages.
//  Everything defaults OFF except the free cart reminder (only ever sent
//  inside the 24 h window, so it costs nothing).
//
//  Who can get a marketing template: customers who messaged the bot
//  (wa_customers) or ticked "WhatsApp updates" at website checkout
//  (orders.customer.wa_optin), minus anyone who replied STOP and anyone
//  who owes an unpaid COD.
// ═══════════════════════════════════════════════════════════════

const GRAPH = 'https://graph.facebook.com/v25.0';
const DAY = 86400000;
const IST = 5.5 * 3600000;

function rest(env, path, opts = {}) {
  return fetch(env.SUPABASE_URL + '/rest/v1/' + path, {
    ...opts,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
}
async function getJSON(env, path) {
  try { const r = await rest(env, path); return r.ok ? await r.json() : []; } catch (e) { return []; }
}

const DEFAULTS = {
  rules: { weekly_open: { on: false }, last_call: { on: false }, winback: { on: false }, cart_reminder: { on: true } },
  sent: {},
};
async function getSettings(env) {
  const rows = await getJSON(env, 'site_settings?key=eq.wa_marketing&select=value&limit=1');
  const v = (rows[0] && rows[0].value) || {};
  return { rules: { ...DEFAULTS.rules, ...(v.rules || {}) }, sent: v.sent || {}, photo: v.photo || '' };
}
async function saveSettings(env, value) {
  await rest(env, 'site_settings?on_conflict=key', {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ key: 'wa_marketing', value }),
  });
}

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);

// Everyone we may message, with order history, as a list of
// { wa, name, orders, lastOrder(ms|null), src:'chat'|'web' }.
async function loadAudience(env, opts = {}) {
  const [custs, orders] = await Promise.all([
    getJSON(env, 'wa_customers?select=wa_id,name,opted_out,last_inbound_at,source,invited_at,winback_at&limit=5000'),
    getJSON(env, 'orders?select=customer,placed_at,status,cod_collection&status=not.in.(cancelled,pending,amount_mismatch)&order=placed_at.desc&limit=5000'),
  ]);
  const people = new Map();
  const get = (p10) => {
    if (!people.has(p10)) people.set(p10, { wa: '91' + p10, name: '', orders: 0, lastOrder: null, chat: false, web: false, out: false, owes: false });
    return people.get(p10);
  };
  for (const c of custs) {
    const p10 = last10(c.wa_id);
    if (p10.length !== 10) continue;
    const x = get(p10);
    if (c.source === 'import' && !c.last_inbound_at) { x.imported = true; x.invitedAt = c.invited_at || null; }
    else x.chat = true;
    x.name = x.name || c.name || ''; if (c.opted_out) x.out = true; if (c.last_inbound_at) x.lastInbound = Date.parse(c.last_inbound_at); if (c.winback_at) x.winbackAt = Date.parse(c.winback_at);
  }
  for (const o of orders) {
    const cu = o.customer || {};
    const p10 = last10(cu.phone);
    if (p10.length !== 10) continue;
    const x = get(p10);
    x.orders++;
    const t = Date.parse(o.placed_at);
    if (t && (!x.lastOrder || t > x.lastOrder)) x.lastOrder = t;
    if (cu.wa_optin) x.web = true;
    x.name = x.name || String(cu.name || '').split(' ')[0];
    if (o.cod_collection === 'unpaid') x.owes = true;
  }
  return [...people.values()].filter((x) => (x.chat || x.web || x.imported) && (opts.includeStopped || !x.out) && !x.owes);
}

function segments(everyone, now = Date.now()) {
  // An imported contact who has since ordered or opted in is a normal customer.
  const cold = (x) => x.imported && !x.chat && !x.web && !x.orders;
  const list = everyone.filter((x) => !cold(x));
  const imported = everyone.filter(cold);
  return {
    imported: imported.filter((x) => !x.invitedAt),
    imported_done: imported.filter((x) => x.invitedAt),
    all: list,
    recent: list.filter((x) => x.lastOrder && now - x.lastOrder <= 56 * DAY),
    lapsed: list.filter((x) => x.lastOrder && now - x.lastOrder > 21 * DAY && now - x.lastOrder <= 120 * DAY),
    never: list.filter((x) => !x.orders),
    web: list.filter((x) => x.web),
  };
}

function fmtDay(d) {
  const dt = new Date(d);
  return dt.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
}
function fmtUntil(ms) {
  const dt = new Date(ms);
  const day = dt.toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' });
  const tm = dt.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).toUpperCase();
  return `${day} ${tm}`;
}

// With a photo, the "<name>_photo" template (image header) is used.
async function sendTemplate(env, to, name, params, image) {
  const components = [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t || '').replace(/\s+/g, ' ').trim().slice(0, 600) || 'there' })) }];
  if (image) { name += '_photo'; components.unshift({ type: 'header', parameters: [{ type: 'image', image: { link: image } }] }); }
  const r = await fetch(`${GRAPH}/${env.META_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template',
      template: { name, language: { code: 'en' }, components } }),
  });
  if (r.ok) return { ok: true };
  return { ok: false, err: (await r.text()).slice(0, 300) };
}

async function markPerson(env, wa, fields) {
  await rest(env, 'wa_customers?on_conflict=wa_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ wa_id: wa, ...fields }) });
}

// Adds contacts to the private customer table. Existing customers are left
// untouched. rows: [{ phone, name }] → { added, already, invalid }
const OWN_NUMBERS = ['9949950743', '6309250743'];
async function importContacts(env, rows) {
  const seen = new Map(); let invalid = 0;
  for (const r of rows.slice(0, 5000)) {
    let d = String((r && r.phone) || '').replace(/\D/g, '');
    if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
    if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
    if (!/^[6-9]\d{9}$/.test(d) || OWN_NUMBERS.includes(d)) { invalid++; continue; }
    if (!seen.has(d)) seen.set(d, String(r.name || '').trim().slice(0, 40));
  }
  const body = [...seen].map(([d, name]) => ({ wa_id: '91' + d, name: name || null, source: 'import' }));
  let added = 0;
  for (let i = 0; i < body.length; i += 500) {
    const res = await rest(env, 'wa_customers?on_conflict=wa_id&select=wa_id', { method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify(body.slice(i, i + 500)) });
    if (!res.ok) throw new Error((await res.text()).slice(0, 200));
    added += (await res.json()).length;
  }
  return { added, already: body.length - added, invalid };
}

// Your own message, with an optional photo or video and an order button.
// People who wrote to the bot in the last 24 hours get it exactly as typed,
// free. Everyone else gets it inside the approved "offer" template (one
// paragraph, paid). The button tells the bot what to open ("ghee", a
// product slug, or "menu").
const inDay = (x, now = Date.now()) => !!x.lastInbound && now - x.lastInbound < 23.5 * 3600000;
const BUTTON_LABELS = { ghee: '🧈 Order Ghee', 'goat-meat': '🐐 Order Mutton', boneless: '🥩 Boneless / Keema', 'country-chicken': '🐔 Order Chicken', 'country-eggs': '🥚 Order Eggs', 'goat-liver': 'Order Liver', 'goat-legs': 'Order Paya', menu: '📋 See menu' };
async function sendCustom(env, x, text, opts = {}) {
  const { image, video } = opts;
  const target = BUTTON_LABELS[opts.target] ? opts.target : 'menu';
  const free = inDay(x);
  let body;
  if (free) {
    const interactive = { type: 'button', body: { text: text.slice(0, 1024) },
      action: { buttons: [{ type: 'reply', reply: { id: 'shop:' + target, title: BUTTON_LABELS[target] } }] } };
    if (video) interactive.header = { type: 'video', video: { link: video } };
    else if (image) interactive.header = { type: 'image', image: { link: image } };
    body = { type: 'interactive', interactive };
  } else {
    const components = [
      { type: 'body', parameters: [x.name, text.replace(/\s*\n+\s*/g, ' • ')].map((v) => ({ type: 'text', text: String(v || '').replace(/\s+/g, ' ').trim().slice(0, 600) || 'there' })) },
      { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'shop:' + target }] },
    ];
    if (video) components.unshift({ type: 'header', parameters: [{ type: 'video', video: { link: video } }] });
    else if (image) components.unshift({ type: 'header', parameters: [{ type: 'image', image: { link: image } }] });
    body = { type: 'template', template: { name: video ? 'offer_video' : image ? 'offer_photo' : 'offer', language: { code: 'en' }, components } };
  }
  const r = await fetch(`${GRAPH}/${env.META_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: x.wa, ...body }),
  });
  return r.ok ? { ok: true } : { ok: false, err: (await r.text()).slice(0, 300) };
}
async function blastCustom(env, list, text, opts, onSent) {
  let sent = 0, failed = 0, firstError = null, templateFails = 0, templateOk = 0;
  for (const x of list.slice(0, 400)) {
    const free = inDay(x);
    if (!free && templateFails >= 3 && !templateOk) { failed++; continue; } // template not ready
    const r = await sendCustom(env, x, text, opts);
    if (r.ok) { sent++; if (!free) templateOk++; if (onSent) await onSent(x); }
    else { failed++; if (!free) templateFails++; firstError = firstError || r.err; }
  }
  return { sent, failed, firstError };
}

// Sends one template to a list; stops early if Meta rejects the first few
// (template not approved / no payment method) so we don't spam errors.
async function blast(env, list, name, paramsFor, cap = 400, image = '', onSent) {
  let sent = 0, failed = 0, firstError = null;
  for (const x of list.slice(0, cap)) {
    const r = await sendTemplate(env, x.wa, name, paramsFor(x), image);
    if (r.ok) { sent++; if (onSent) await onSent(x); } else { failed++; firstError = firstError || r.err; if (failed >= 3 && !sent) break; }
  }
  return { sent, failed, firstError };
}

async function currentWindow(env, now) {
  const iso = new Date(now).toISOString();
  const rows = await getJSON(env, `order_windows?is_active=eq.true&opens_at=lte.${iso}&closes_at=gte.${iso}&order=closes_at.asc&limit=1`);
  return rows[0] || null;
}

// Free reminder to people who left items in their cart (inside 24 h).
async function cartReminders(env, now) {
  const from = new Date(now - 22 * 3600000).toISOString(), to = new Date(now - 3 * 3600000).toISOString();
  const rows = await getJSON(env, `wa_conversation_state?updated_at=gte.${from}&updated_at=lte.${to}&select=wa_id,state,context&limit=200`);
  let sent = 0;
  for (const r of rows) {
    const c = r.context || {};
    if (!Array.isArray(c.cart) || !c.cart.length || c.reminded || /handoff|idle|pay/.test(r.state || '')) continue;
    const total = c.cart.reduce((s, i) => s + Number(i.price || 0) * Number(i.qty || 0), 0);
    const names = c.cart.slice(0, 3).map((i) => i.displayName || i.name).join(', ');
    const te = c.lang === 'te';
    const body = te
      ? `🛒 మీ కార్ట్‌లో ఇంకా ఉన్నాయి: ${names}.\nఆర్డర్ పూర్తి చేద్దామా?`
      : `🛒 You left something in your cart: ${names}.\nShall we finish your order?`;
    const resp = await fetch(`${GRAPH}/${env.META_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: r.wa_id, type: 'interactive', interactive: { type: 'button', body: { text: body },
        action: { buttons: [{ type: 'reply', reply: { id: 'cart_continue', title: te ? '✅ కొనసాగించండి' : '✅ Continue' } }, { type: 'reply', reply: { id: 'cart_clear', title: te ? '🗑 క్లియర్' : '🗑 Clear cart' } }] } } }),
    });
    if (resp.ok) {
      sent++;
      await rest(env, 'wa_conversation_state?on_conflict=wa_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ wa_id: r.wa_id, state: r.state, context: { ...c, reminded: true }, updated_at: new Date().toISOString() }) });
    }
  }
  return sent;
}

// Daily run: announces open windows, last call, win-back, cart reminders.
async function runMarketing(env, now = Date.now(), force = {}) {
  const st = await getSettings(env);
  const out = {};
  if (!env.META_ACCESS_TOKEN || !env.META_PHONE_NUMBER_ID) return { error: 'WhatsApp not configured' };
  const list = await loadAudience(env);
  const seg = segments(list, now);
  const win = await currentWindow(env, now);

  if (win && (st.rules.weekly_open.on || force.weekly_open) && !st.sent['open:' + win.id]) {
    st.sent['open:' + win.id] = new Date(now).toISOString();
    await saveSettings(env, st);
    out.weekly_open = await blast(env, seg.all, 'orders_open', () => [fmtDay(win.delivery_date), fmtUntil(Date.parse(win.closes_at))], 400, st.photo);
  }
  if (win && (st.rules.last_call.on || force.last_call) && !st.sent['last:' + win.id] && Date.parse(win.closes_at) - now <= 30 * 3600000) {
    st.sent['last:' + win.id] = new Date(now).toISOString();
    await saveSettings(env, st);
    // skip people who already ordered since the window opened
    const since = Date.parse(win.opens_at);
    const todo = seg.recent.filter((x) => !(x.lastOrder && x.lastOrder >= since));
    out.last_call = await blast(env, todo, 'last_call', () => [fmtDay(win.delivery_date), fmtUntil(Date.parse(win.closes_at))], 400, st.photo);
  }
  if (st.rules.winback.on || force.winback) {
    const todo = seg.lapsed.filter((x) => !x.winbackAt || now - x.winbackAt > 30 * DAY).slice(0, 50);
    // marked before sending so a retry can't message anyone twice
    for (const x of todo) await markPerson(env, x.wa, { winback_at: new Date(now).toISOString() });
    out.winback = await blast(env, todo, 'we_miss_you', (x) => [x.name], 400, st.photo);
  }
  if (st.rules.cart_reminder.on || force.cart_reminder) out.cart_reminder = await cartReminders(env, now);
  return out;
}

module.exports = { inDay, sendCustom, blastCustom, markPerson, importContacts, getSettings, saveSettings, loadAudience, segments, blast, sendTemplate, runMarketing, fmtDay, fmtUntil, currentWindow, cartReminders };
