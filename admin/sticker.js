/* 50 × 25 mm die-cut sticker for the PSF20 label printer. One sticker per bag. */
(function () {
  var css = '#stickers{display:none}'
    + '.st{display:flex;flex-direction:column;width:50mm;height:24.5mm;padding:.8mm 2mm;overflow:hidden;color:#000;background:#fff;font:8pt/1.25 Arial,sans-serif;box-sizing:border-box}'
    + '.st .hd{display:flex;align-items:center;gap:1.2mm;border-bottom:.3mm solid #000;padding-bottom:.6mm}'
    + '.st .lg{width:6mm;height:5mm;overflow:hidden;flex-shrink:0}.st .lg img{display:block;width:9.2mm;margin:-1.1mm 0 0 -1.6mm;filter:grayscale(1) contrast(1.4)}'
    + '.st .br{font-weight:800;font-size:9pt;letter-spacing:.3mm}.st .fr{font-size:5.5pt;font-weight:800;line-height:1;letter-spacing:.35mm}.st .pl{margin-left:auto;min-width:0;font-size:7pt;font-weight:700}'
    + '.st .bd{flex:1;display:flex;align-items:center;gap:2mm;min-height:0}'
    + '.st .l{flex:1;min-width:0;height:100%;display:flex;flex-direction:column;justify-content:space-between;padding-top:.3mm}.st .l>*{flex-shrink:0}'
    + '.st .one{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    + '.st .nm{font-weight:700;font-size:8.5pt;line-height:1.15}'
    + '.st .it{font-size:6.5pt;line-height:1.08}'
    + '.st .amt{font-weight:800;font-size:11pt;line-height:1.05;white-space:nowrap}.st .amt small{font-size:6pt;margin-right:1mm}'
    + '.st .q{width:16.5mm;flex-shrink:0}.st .q svg{width:16.5mm;height:16.5mm;display:block}'
    + '@media print{html,body{margin:0!important;padding:0!important;background:#fff!important;min-height:0!important;max-width:none!important}'
    + 'body.print-stickers>*{display:none!important}body.print-stickers>#stickers{display:block!important}'
    + '.st:not(:last-child){break-after:page;page-break-after:always}}';
  var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  // list: [{name, place, items: ['Mutton 1 kg'], amount, cod, qr}] ; qr is an SVG string or ''
  // Product titles are long ("Village Pottel mutton (Goat Meat)"); print the plain name.
  function shortName(t) {
    return String(t)
      .replace(/\s*\((goat meat|meka mamsam|nati kodi|nati guddu)\)/ig, '')
      .replace(/po[t]+el mutton|goat meat/ig, 'Goat Mutton')
      .replace(/\b(village|fresh|desi) /ig, '');
  }
  function html(list) {
    return list.map(function (b) {
      var items = (b.items || []).map(shortName);
      if (items.length > 3) items = items.slice(0, 2).concat('+ ' + (items.length - 2) + ' more items');
      return '<div class="st"><div class="hd"><div class="lg"><img src="../angadi/icon-512.png" alt=""></div><div class="br">ANGADI</div><div class="pl one">' + esc(b.place) + '</div></div>'
        + '<div class="bd"><div class="l">'
        + '<div class="one nm">' + esc(b.name) + '</div>'
        + '<div class="fr">FREE RANGE</div>'
        + '<div class="it">' + items.map(function (t) { return '<div class="one">' + esc(t) + '</div>'; }).join('') + '</div>'
        + '<div class="amt"><small>' + (b.cod ? 'COLLECT' : 'PAID') + '</small>₹' + Number(b.amount || 0).toLocaleString('en-IN') + '</div>'
        + '</div>' + (b.qr ? '<div class="q">' + b.qr + '</div>' : '') + '</div></div>';
    }).join('');
  }
  window.AngadiSticker = {
    html: html,
    print: function (list, done) {
      var box = document.getElementById('stickers');
      if (!box) { box = document.createElement('div'); box.id = 'stickers'; document.body.appendChild(box); }
      box.innerHTML = html(list);
      var page = document.createElement('style'); page.textContent = '@page{size:50mm 25mm;margin:0}'; document.head.appendChild(page);
      document.body.classList.add('print-stickers');
      window.addEventListener('afterprint', function () { document.body.classList.remove('print-stickers'); page.remove(); if (done) done(); }, { once: true });
      Promise.all(Array.prototype.map.call(box.querySelectorAll('img'), function (i) { return i.decode().catch(function () {}); })).then(function () { window.print(); });
    }
  };
})();
