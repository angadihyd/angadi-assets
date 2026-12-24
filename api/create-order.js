// ═══════════════════════════════════════════════════════════════
//  POST /api/create-order
//  The ONLY way an order is created (online payment AND cash on
//  delivery). Prices are validated server-side against the Supabase
//  products table, so the browser can never set the amount.
//
//  Body: { items, slot, promoCode, customer, userId, payment }
//    payment: 'razorpay' (default) | 'cod'
//
//  Razorpay → creates a Razorpay order, stores a PENDING order,
//             returns { keyId, razorpayOrderId, amount, orderId }
//  COD      → stores a CONFIRMED_COD order (limit ₹5,000),
//             returns { cod:true, orderId, subtotal, delivery,
//                       discount, total }
//
//  Required env vars:
//    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//    RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET   (online payment only)
// ═══════════════════════════════════════════════════════════════

const { findUnpaidDues, duesMessage } = require('./_lib/cod-dues');
const { notifyOrderPlaced } = require('./_lib/order-placed');

// ── Fallback prices if the products table is unreachable ──
// Only currently-active products belong here — this list is used when the
// products table is unreachable, so anything listed is sellable at that moment.
const FALLBACK_PRICES = {
  'Village Pottel mutton (Goat Meat)': 1099,
  'Boneless Mutton':          1325,
  'Mutton Kheema(Hand - Cut)': 1325,
  'Country Chicken':    900,
  'Country Eggs':        18,
  'Goat Legs':          400,
  'Goat Liver':        1000,
  'Goat Head':          520,
};

// NOTE: there is deliberately no hardcoded promo-code fallback here. Coupons
// live only in the `coupons` table so that deactivating one in admin actually
// stops it working — a fallback list silently resurrected codes the admin had
// switched off, with no expiry and no way to kill them without a deploy.

const COD_LIMIT = 5000;          // ₹ — matches the note shown at checkout
const PRICE_TOLERANCE = 2;       // ₹ rounding slack on computed line prices

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function newOrderId() {
  const r = () => Math.random().toString(36).slice(2, 7).toUpperCase();
  return `ANG-${r()}-${r()}`;
}

function sbHeaders(key) {
  return { 'apikey': key, 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' };
}

// Parse a quantity factor out of the item name suffix, e.g.
//   "Village Goat Meat · 500 g"  → 0.5   (of the per-kg price)
//   "Goat Liver · 1.5kg · Curry Cut" → 1.5
//   "Country Eggs · 12 eggs"     → 12    (of the per-egg price)
//   "Full Goat"                  → 1
// Returns every quantity found in the name, not just the first. Taking the
// first match let a crafted name carry two quantities — "… · 0.01 kg · 1 kg ·
// Curry Cut" priced at 0.01 kg while the packing slip read "1 kg". More than
// one quantity is always malformed, and the caller rejects the order.
function parseFactors(name) {
  const parts = String(name).split(' · ').slice(1);
  const found = [];
  for (const part of parts) {
    const kg = part.match(/^([\d.]+)\s*kg$/i);
    if (kg) { found.push(parseFloat(kg[1])); continue; }
    const g = part.match(/^([\d.]+)\s*g$/i);
    if (g) { found.push(parseFloat(g[1]) / 1000); continue; }
    const count = part.match(/^([\d.]+)\s*(eggs?|pcs?|pieces?|heads?|goats?)$/i);
    if (count) { found.push(parseFloat(count[1])); continue; }
  }
  return found;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const {
    RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
  } = process.env;

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    res.status(500).json({ error: 'Ordering not configured. Missing server environment variables.' });
    return;
  }

  let payload;
  try { payload = await readJson(req); }
  catch { res.status(400).json({ error: 'Invalid request body' }); return; }

  const { items, slot, promoCode, customer, userId, deliveryDate: requestedDate } = payload;
  const isCOD = payload.payment === 'cod';

  if (!isCOD && (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET)) {
    res.status(500).json({ error: 'Online payment not configured.' });
    return;
  }
  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: 'Cart is empty' });
    return;
  }

  // ── Name and phone are required, and checked HERE, not just in the browser ──
  // The phone number is the only reliable way to reach someone about their
  // delivery, and it's the key their order is looked up by in "My Orders",
  // guest tracking and the per-customer coupon limit. Only the browser was
  // enforcing it, so an order could still reach the database with no usable
  // number — leaving an order nobody could deliver or trace.
  const digits = String((customer && customer.phone) || '').replace(/\D/g, '');
  const phone10 = digits.slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone10)) {
    res.status(400).json({ error: 'A valid 10-digit mobile number is required so we can contact you about your delivery.' });
    return;
  }
  const customerName = String((customer && customer.name) || '').trim();
  if (customerName.length < 2) {
    res.status(400).json({ error: 'Please enter your name so we know who to deliver to.' });
    return;
  }
  // Stored in one consistent 10-digit form. It used to be saved exactly as
  // typed ("+91 98765 43210", "098765…"), which is why every lookup had to
  // fuzzy-match on the last digits.
  // Email is the second half of the guest "find my orders" key (phone + email).
  const customerEmail = String((customer && customer.email) || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(customerEmail)) {
    res.status(400).json({ error: 'Please enter a valid email address — you use it with your phone number to see your orders later.' });
    return;
  }
  const normalisedCustomer = { ...(customer || {}), name: customerName, phone: phone10, email: customerEmail, source: 'website' };

  // ── Load the live catalog (source of truth for prices) ──
  // The query filters active=true, so a disabled product is simply ABSENT from
  // the rows — it is never returned as active:false. Seeding this map from
  // FALLBACK_PRICES and merging on top therefore left every disabled product
  // still priced and orderable. Build it only from live rows, and fall back to
  // the hardcoded list solely when the catalog is genuinely unreachable.
  let catalog = null;
  const stockOut = new Set();
  const ambiguous = new Set();
  const gheeNames = new Set();   // ghee is a pantry item — not tied to the Sunday meat delivery window
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/products?select=name,price,in_stock,category&active=eq.true`,
      { headers: sbHeaders(SUPABASE_SERVICE_ROLE_KEY) }
    );
    if (r.ok) {
      const rows = await r.json();
      catalog = {};
      for (const p of rows) {
        // Two live products sharing one name would make the price depend on row
        // order (e.g. 250 g / 500 g / 1 kg variants all called "Bilona Ghee").
        // Fail closed rather than charge the wrong price.
        if (p.name in catalog) ambiguous.add(p.name);
        catalog[p.name] = Number(p.price);
        if (p.category === 'ghee') gheeNames.add(p.name);
        if (p.in_stock === false) stockOut.add(p.name);
      }
    }
  } catch (e) { /* handled below */ }
  if (!catalog) catalog = { ...FALLBACK_PRICES };

  // ── Ordering is open for any not-yet-closed delivery date (see
  // admin/order-windows.html) — no separate "opens at" concept, a date is
  // orderable from the moment it's added until its own cutoff. Multiple
  // dates can be open at once; the checkout UI lets the customer pick one
  // when that happens and sends it as `deliveryDate`. Re-validated here
  // server-side (never trust the client's chosen date as-is) so this can't
  // be bypassed by calling the API directly — this is the one place an
  // order actually gets created.
  // Exception: a cart containing ONLY ghee can be ordered any day, so skip the
  // window entirely (no delivery date). Any meat item in the cart → normal window rules.
  const gheeOnly = items.every((it) => gheeNames.has(String((it && it.name) || '').split(' · ')[0].trim()));
  let deliveryDate = null;
  if (!gheeOnly) try {
    const now = new Date().toISOString();
    const wr = await fetch(
      `${SUPABASE_URL}/rest/v1/order_windows?select=delivery_date&is_active=eq.true&closes_at=gte.${now}&order=closes_at.asc`,
      { headers: sbHeaders(SUPABASE_SERVICE_ROLE_KEY) }
    );
    const win = wr.ok ? await wr.json() : [];
    if (!win.length) {
      res.status(400).json({ error: 'Ordering is currently closed. Please check back when the next order window opens.' });
      return;
    }
    if (requestedDate) {
      const match = win.find((w) => w.delivery_date === requestedDate);
      if (!match) {
        res.status(400).json({ error: 'That delivery date is no longer available. Please refresh and pick again.' });
        return;
      }
      deliveryDate = match.delivery_date;
    } else {
      deliveryDate = win[0].delivery_date; // no choice sent (single-date case) → soonest
    }
  } catch (e) {
    res.status(500).json({ error: 'Could not verify the order window. Please try again.' });
    return;
  }

  // ── Validate & recompute every line ──
  let subtotal = 0;
  const validatedItems = [];
  for (const it of items) {
    const baseName = String(it.name || '').split(' · ')[0].trim();
    const unitPrice = catalog[baseName];
    if (unitPrice == null) {
      res.status(400).json({ error: `"${baseName}" is not in our catalog. Please refresh the page and try again.` });
      return;
    }
    if (ambiguous.has(baseName)) {
      res.status(400).json({ error: `"${baseName}" is temporarily unavailable. Please try again shortly.` });
      return;
    }
    if (stockOut.has(baseName)) {
      res.status(400).json({ error: `"${baseName}" is out of stock right now. Please remove it from your cart.` });
      return;
    }
    const qty = parseInt(it.qty, 10);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
      res.status(400).json({ error: `Invalid quantity for ${baseName}` });
      return;
    }
    const factors = parseFactors(it.name);
    if (factors.length > 1) {
      res.status(400).json({ error: `Invalid item "${baseName}". Please refresh the page and add it to your cart again.` });
      return;
    }
    const factor = factors.length ? factors[0] : 1;
    if (!Number.isFinite(factor) || factor <= 0 || factor > 200) {
      res.status(400).json({ error: `Invalid weight for ${baseName}` });
      return;
    }
    const expected = Math.round(unitPrice * factor);
    const clientPrice = Math.round(Number(it.price));
    // The client's line price must match what we compute from the
    // catalog (± rounding). Anything else is stale or tampered.
    const linePrice = Math.abs(clientPrice - expected) <= PRICE_TOLERANCE ? clientPrice : expected;
    subtotal += linePrice * qty;
    validatedItems.push({ name: it.name, price: linePrice, qty });
  }

  // ── Delivery (admin-configurable via site_settings 'delivery') ──
  // Express delivery is disabled — doesn't fit a fixed weekly delivery-day model.
  let dcfg = { standard_fee: 50, free_above: 3000 };
  try {
    const sr = await fetch(
      `${SUPABASE_URL}/rest/v1/site_settings?key=eq.delivery&select=value`,
      { headers: sbHeaders(SUPABASE_SERVICE_ROLE_KEY) }
    );
    if (sr.ok) {
      const rows = await sr.json();
      const v = Array.isArray(rows) && rows[0] && rows[0].value;
      if (v) dcfg = {
        standard_fee: Number(v.standard_fee ?? dcfg.standard_fee),
        free_above:   Number(v.free_above   ?? dcfg.free_above),
      };
    }
  } catch (e) { /* fall back to defaults */ }

  // First order is always free delivery (same rule as the WhatsApp bot and admin).
  const offer = await require('./_lib/first-order').firstOrderOffer(
    { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, phone10, subtotal);
  const delivery = ((offer.first && offer.freeDelivery) || subtotal >= dcfg.free_above) ? 0 : dcfg.standard_fee;

  // ── Discount — coupons live only in the DB (admin/coupons.html) ──
  let discount = 0;
  let appliedCode = null;
  if (promoCode) {
    const code = String(promoCode).toUpperCase();
    let promo = null;
    try {
      const cr = await fetch(
        `${SUPABASE_URL}/rest/v1/coupons?code=eq.${encodeURIComponent(code)}&active=eq.true&select=type,value,min_order,expires_at,max_uses_per_customer`,
        { headers: sbHeaders(SUPABASE_SERVICE_ROLE_KEY) }
      );
      if (cr.ok) {
        const rows = await cr.json();
        if (rows.length) promo = rows[0];
      }
    } catch (e) { /* no coupon applied */ }
    if (promo) {
      const expired = promo.expires_at && new Date(promo.expires_at) < new Date();
      const belowMin = Number(promo.min_order || 0) > subtotal;

      // ── Per-customer usage limit ──
      // Identity is the delivery phone number first: it's required to order,
      // it's how the order actually reaches someone, and it's the same for a
      // guest checkout as for a signed-in account. The account id is checked
      // too, in case the customer ordered under a different number.
      let limitReached = false;
      const perCustomer = Number(promo.max_uses_per_customer || 0);
      if (!expired && !belowMin && perCustomer > 0) {
        const phone10 = String((customer && customer.phone) || '').replace(/\D/g, '').slice(-10);
        // user_id is a uuid column — a malformed value makes the whole lookup
        // error, and this check fails open, so a junk userId would have been a
        // way to bypass the limit. Only include it when it really is a uuid.
        const isUuid = typeof userId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId);
        const idParts = [];
        if (phone10.length === 10) idParts.push(`customer->>phone.like.*${phone10.slice(-4)}*`);
        if (isUuid) idParts.push(`user_id.eq.${userId}`);
        if (idParts.length) {
          try {
            // An abandoned checkout ('pending', never paid) and a cancelled
            // order must not burn the customer's one use.
            const ur = await fetch(
              `${SUPABASE_URL}/rest/v1/orders?promo_code=eq.${encodeURIComponent(code)}` +
              `&status=not.in.(cancelled,pending)&or=(${idParts.join(',')})` +
              `&select=customer,user_id&limit=200`,
              { headers: sbHeaders(SUPABASE_SERVICE_ROLE_KEY) }
            );
            if (ur.ok) {
              const prior = await ur.json();
              const used = (prior || []).filter((o) => {
                const oPhone = String((o.customer && o.customer.phone) || '').replace(/\D/g, '').slice(-10);
                return (phone10.length === 10 && oPhone === phone10) || (isUuid && o.user_id === userId);
              }).length;
              limitReached = used >= perCustomer;
            }
          } catch (e) { /* lookup failed — fall through and allow */ }
        }
      }
      if (limitReached) {
        res.status(400).json({ error: `You've already used ${code}. It can only be used once per customer.` });
        return;
      }

      if (!expired && !belowMin) {
        discount = promo.type === 'percent'
          ? Math.round(subtotal * Number(promo.value) / 100)
          : Math.round(Number(promo.value));
        if (discount > 0) appliedCode = code;
      }
    }
  }
  discount = Math.min(discount + (offer.discount || 0), subtotal); // first-order offer stacks with a coupon; never below zero

  const total = subtotal - discount + delivery;
  if (total < 1) {
    res.status(400).json({ error: 'Order total must be at least ₹1' });
    return;
  }

  const orderId = newOrderId();

  // ═══ CASH ON DELIVERY — insert directly as confirmed_cod ═══
  if (isCOD) {
    if (total > COD_LIMIT) {
      res.status(400).json({ error: `Cash on Delivery is available for orders up to ₹${COD_LIMIT.toLocaleString('en-IN')}. Please pay online for this order.` });
      return;
    }
    // A customer who took an earlier COD order without paying can still
    // order, just not on cash until that's cleared (Admin → Dues).
    const dues = await findUnpaidDues(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, phone10);
    if (dues.count) {
      res.status(400).json({ error: duesMessage(dues), codBlocked: true });
      return;
    }
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/orders`, {
        method: 'POST',
        headers: { ...sbHeaders(SUPABASE_SERVICE_ROLE_KEY), 'Prefer': 'return=minimal' },
        body: JSON.stringify([{
          order_id: orderId,
          user_id: userId || null,
          customer: { ...normalisedCustomer, delivery_date: deliveryDate, ...(gheeOnly ? { ghee_only: true } : {}) },
          items: validatedItems,
          subtotal, delivery, discount, total,
          promo_code: appliedCode,
          payment: 'cod',
          status: 'confirmed_cod',
        }]),
      });
      if (!r.ok) {
        const txt = await r.text();
        console.error('COD insert failed', r.status, txt);
        res.status(500).json({ error: 'Could not save order. Please try again or order on WhatsApp.' });
        return;
      }
    } catch (e) {
      console.error('COD insert error', e);
      res.status(500).json({ error: 'Could not save order. Please try again or order on WhatsApp.' });
      return;
    }
    // WhatsApp + email confirmation (never throws; a failed send must not fail the order).
    await notifyOrderPlaced({
      order_id: orderId, items: validatedItems, subtotal, delivery, discount, total, payment: 'cod',
      customer: { ...normalisedCustomer, delivery_date: deliveryDate },
    });
    res.status(200).json({ cod: true, orderId, subtotal, delivery, discount, total });
    return;
  }

  // ═══ ONLINE — create the Razorpay order (amount locked here) ═══
  let rzpOrder;
  try {
    const auth = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
    const r = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: total * 100,
        currency: 'INR',
        receipt: orderId,
        notes: { orderId, customerName, phone: phone10 },
      }),
    });
    rzpOrder = await r.json();
    if (r.status === 401) {
      console.error('Razorpay auth failed', rzpOrder);
      res.status(401).json({ error: 'Payment gateway authentication failed' });
      return;
    }
    if (!r.ok || !rzpOrder.id) {
      console.error('Razorpay order failed', rzpOrder);
      res.status(500).json({ error: 'Could not create payment order' });
      return;
    }
  } catch (e) {
    console.error('Razorpay request error', e);
    res.status(502).json({ error: 'Payment gateway unreachable' });
    return;
  }

  // ── Store a PENDING order (service role → bypasses RLS) ──
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/orders`, {
      method: 'POST',
      headers: { ...sbHeaders(SUPABASE_SERVICE_ROLE_KEY), 'Prefer': 'return=minimal' },
      body: JSON.stringify([{
        order_id: orderId,
        razorpay_order_id: rzpOrder.id,
        user_id: userId || null,
        customer: { ...normalisedCustomer, delivery_date: deliveryDate, ...(gheeOnly ? { ghee_only: true } : {}) },
        items: validatedItems,
        subtotal, delivery, discount, total,
        promo_code: appliedCode,
        payment: 'razorpay',
        status: 'pending',
      }]),
    });
    if (!r.ok) {
      const txt = await r.text();
      console.error('Supabase insert failed', r.status, txt);
      res.status(500).json({ error: 'Could not save order' });
      return;
    }
  } catch (e) {
    console.error('Supabase request error', e);
    res.status(500).json({ error: 'Could not save order' });
    return;
  }

  res.status(200).json({
    keyId: RAZORPAY_KEY_ID,
    razorpayOrderId: rzpOrder.id,
    amount: total * 100,
    orderId,
  });
};
