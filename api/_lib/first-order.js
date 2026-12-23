// ═══════════════════════════════════════════════════════════════
//  "Free delivery on the first order" — one rule for every order source
//  (website checkout, WhatsApp bot, admin New WhatsApp Order).
//
//  A customer is "new" when their 10-digit phone has no earlier order that
//  was really placed. Cancelled, unpaid-pending and amount-mismatch rows do
//  not count, so abandoned checkouts never use up the free delivery.
//  If the lookup fails we return false (charge the normal fee) rather than
//  give away delivery by mistake.
// ═══════════════════════════════════════════════════════════════
async function isFirstOrder(env, phone) {
  const p10 = String(phone || '').replace(/\D/g, '').slice(-10);
  if (!/^\d{10}$/.test(p10)) return false;
  try {
    const url = `${env.SUPABASE_URL}/rest/v1/orders?select=order_id&customer->>phone=like.*${p10}`
      + `&status=not.in.(cancelled,pending,amount_mismatch)&limit=1`;
    const r = await fetch(url, { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } });
    if (!r.ok) return false;
    const rows = await r.json();
    return Array.isArray(rows) && rows.length === 0;
  } catch (e) { return false; }
}

// Admin-controlled first-order offer (Admin → Settings → "First order offer").
// site_settings key 'first_order' = { free_delivery:true, discount_type:'none'|'flat'|'percent', discount_value:0 }
async function firstOrderOffer(env, phone, subtotal) {
  const none = { first: false, freeDelivery: false, discount: 0 };
  if (!(await isFirstOrder(env, phone))) return none;
  let cfg = { free_delivery: true, discount_type: 'none', discount_value: 0 };
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/site_settings?key=eq.first_order&select=value`,
      { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` } });
    if (r.ok) { const rows = await r.json(); if (rows[0] && rows[0].value) cfg = { ...cfg, ...rows[0].value }; }
  } catch (e) { /* defaults */ }
  const v = Math.max(0, Number(cfg.discount_value) || 0);
  let discount = 0;
  if (cfg.discount_type === 'flat') discount = v;
  else if (cfg.discount_type === 'percent') discount = Math.round((Number(subtotal) || 0) * Math.min(v, 100) / 100);
  discount = Math.min(discount, Number(subtotal) || 0);
  return { first: true, freeDelivery: cfg.free_delivery !== false, discount };
}
module.exports = { isFirstOrder, firstOrderOffer };
