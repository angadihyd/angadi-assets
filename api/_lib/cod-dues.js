// ═══════════════════════════════════════════════════════════════
//  Unpaid cash-on-delivery dues, looked up by phone number.
//
//  A delivered COD order the partner marked "Not paid" has
//  orders.cod_collection = 'unpaid' (see supabase-cod-dues.sql). While a
//  phone number has any of those, it may not choose Cash on Delivery
//  again — on the website (create-order, convert-to-cod) or the WhatsApp
//  bot. Online payment is still allowed.
//
//  Fails OPEN: if the lookup errors (e.g. the SQL hasn't been run yet),
//  it reports no dues rather than blocking every COD order.
// ═══════════════════════════════════════════════════════════════

function last10(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

// Website orders store the phone as 10 digits; WhatsApp orders store the
// wa_id, which is "91" + 10 digits. Match both.
async function findUnpaidDues(supabaseUrl, serviceKey, phone) {
  const p10 = last10(phone);
  if (p10.length !== 10) return { count: 0, total: 0, orders: [] };
  try {
    const url = `${supabaseUrl}/rest/v1/orders?select=order_id,total,refunded_amount,delivered_at`
      + `&cod_collection=eq.unpaid`
      + `&or=(customer->>phone.eq.${p10},customer->>phone.eq.91${p10})`
      + `&limit=20`;
    const r = await fetch(url, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    });
    if (!r.ok) return { count: 0, total: 0, orders: [] };
    const rows = await r.json();
    const total = rows.reduce((s, o) => s + Math.max(0, Number(o.total || 0) - Number(o.refunded_amount || 0)), 0);
    return { count: rows.length, total: Math.round(total), orders: rows.map((o) => o.order_id) };
  } catch (e) {
    return { count: 0, total: 0, orders: [] };
  }
}

function duesMessage(dues) {
  const amt = '₹' + Number(dues.total || 0).toLocaleString('en-IN');
  const which = dues.orders && dues.orders.length ? ` (order ${dues.orders.join(', ')})` : '';
  return `There is ${amt} still pending from an earlier Cash on Delivery order${which}. `
    + 'Please pay online for this order, or message us on WhatsApp to clear the pending amount first.';
}

module.exports = { findUnpaidDues, duesMessage, last10 };
