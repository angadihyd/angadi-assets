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
module.exports = { isFirstOrder };
