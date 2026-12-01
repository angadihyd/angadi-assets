// ═══════════════════════════════════════════════════════════════
//  WhatsApp Flow: one-screen checkout form ("big brand" style).
//
//  Replaces 5 chat questions (area → name → address → time → payment)
//  with a single native WhatsApp form. Areas, time slots, payment options
//  and the customer's saved name/address are passed in when the form is
//  sent, so the same published flow works for every customer. No flow
//  endpoint/encryption is needed: the customer's answers come back to the
//  normal webhook as an "nfm_reply" message.
//
//  One flow per language. Created/published by Admin API action
//  "wa-flow-setup"; ids stored in site_settings key "wa_flows".
// ═══════════════════════════════════════════════════════════════

const LABELS = {
  en: {
    title: 'Delivery details', heading: 'Where should we deliver?',
    name: 'Your name', area: 'Delivery area', address: 'House / flat no., street, landmark',
    slot: 'Delivery time', pay: 'Payment', submit: 'Place order',
    note: 'Tip: after ordering you can send your location pin in the chat so our rider finds you easily.',
  },
  te: {
    title: 'డెలివరీ వివరాలు', heading: 'ఎక్కడ డెలివరీ చేయాలి?',
    name: 'మీ పేరు', area: 'డెలివరీ ఏరియా', address: 'ఇంటి/ఫ్లాట్ నం., వీధి, ల్యాండ్‌మార్క్',
    slot: 'డెలివరీ సమయం', pay: 'చెల్లింపు', submit: 'ఆర్డర్ చేయండి',
    note: 'ఆర్డర్ తర్వాత చాట్‌లో మీ లొకేషన్ పిన్ పంపితే మా రైడర్ సులభంగా కనుగొంటారు.',
  },
};

const OPTION_LIST = {
  type: 'array',
  items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' } } },
};

function buildCheckoutFlow(lang) {
  const L = LABELS[lang] || LABELS.en;
  return {
    version: '6.0',
    screens: [{
      id: 'CHECKOUT',
      title: L.title,
      terminal: true,
      success: true,
      data: {
        areas: { ...OPTION_LIST, __example__: [{ id: 'a1', title: 'Miyapur', description: 'Delivery ₹50' }] },
        slots: { ...OPTION_LIST, __example__: [{ id: 'slot_m', title: 'Morning 7 AM – 12 PM', description: '' }] },
        pays: { ...OPTION_LIST, __example__: [{ id: 'cod', title: 'Cash / UPI at delivery', description: '' }] },
        name: { type: 'string', __example__: 'Ravi' },
        address: { type: 'string', __example__: 'Flat 12, Sai Towers' },
        area_id: { type: 'string', __example__: 'a1' },
        summary: { type: 'string', __example__: '1 kg Mutton · ₹1,099' },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextSubheading', text: L.heading },
          { type: 'TextBody', text: '${data.summary}' },
          { type: 'TextInput', name: 'name', label: L.name, 'input-type': 'text', required: true, 'init-value': '${data.name}' },
          { type: 'Dropdown', name: 'area', label: L.area, required: true, 'data-source': '${data.areas}', 'init-value': '${data.area_id}' },
          { type: 'TextArea', name: 'address', label: L.address, required: true, 'init-value': '${data.address}' },
          { type: 'RadioButtonsGroup', name: 'slot', label: L.slot, required: true, 'data-source': '${data.slots}' },
          { type: 'RadioButtonsGroup', name: 'pay', label: L.pay, required: true, 'data-source': '${data.pays}' },
          { type: 'TextCaption', text: L.note },
          {
            type: 'Footer', label: L.submit,
            'on-click-action': {
              name: 'complete',
              payload: { name: '${form.name}', area: '${form.area}', address: '${form.address}', slot: '${form.slot}', pay: '${form.pay}' },
            },
          },
        ],
      },
    }],
  };
}

module.exports = { buildCheckoutFlow, LABELS };
