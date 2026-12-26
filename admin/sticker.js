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
  // ── Same sticker as a picture, for label apps on the phone that can only insert an image ──
  // Drawn on the printer's own dot grid (203 dpi = 8 dots/mm, 400 × 200) and saved at 3×, so QR squares stay sharp.
  var logo = new Image(); logo.src = '../angadi/icon-512.png';
  function fit(g, text, max) {
    text = String(text == null ? '' : text);
    if (g.measureText(text).width <= max) return text;
    while (text && g.measureText(text + '…').width > max) text = text.slice(0, -1);
    return text.trim() + '…';
  }
  function bestQr(text, room) { // biggest whole-dot squares that fit; M error correction unless L prints larger
    var pick = null;
    ['M', 'L'].forEach(function (ecc) {
      var q = AngadiQR.build(text, ecc), dot = Math.floor(room / (q.size + 2));
      if (!pick || dot > pick.dot) pick = { q: q, dot: dot };
    });
    return pick;
  }
  // b: as in html(), plus qrText (the link itself)
  function canvas(b) {
    var K = 3, c = document.createElement('canvas'); c.width = 400 * K; c.height = 200 * K;
    var g = c.getContext('2d'); g.scale(K, K);
    var font = function (px, w) { g.font = (w || 700) + ' ' + px + 'px Arial, sans-serif'; };
    g.fillStyle = '#fff'; g.fillRect(0, 0, 400, 200); g.fillStyle = '#000'; g.textBaseline = 'alphabetic';
    var x = 16;
    if (logo.complete && logo.naturalWidth) {
      g.save(); g.beginPath(); g.rect(x, 7, 48, 38); g.clip(); g.filter = 'grayscale(1) contrast(1.4)';
      g.drawImage(logo, x - 13, 7 - 9, 74, 74); g.restore(); x += 56;
    }
    font(26, 800); g.fillText('ANGADI', x, 36);
    var px = x + g.measureText('ANGADI').width + 12;
    font(20); g.textAlign = 'right'; g.fillText(fit(g, b.place, 384 - px), 384, 35); g.textAlign = 'left';
    g.fillRect(16, 47, 368, 2);
    var textW = 368;
    if (b.qrText) {
      var r = bestQr(b.qrText, 146), side = r.q.size * r.dot, qx = 384 - side, qy = 52 + Math.floor((146 - side) / 2);
      for (var i = 0; i < r.q.size; i++) for (var j = 0; j < r.q.size; j++) if (r.q.modules[i][j]) g.fillRect(qx + j * r.dot, qy + i * r.dot, r.dot, r.dot);
      textW = qx - 16 - 4 * r.dot;
    }
    font(25); g.fillText(fit(g, b.name, textW), 16, 74);
    font(15, 800); g.fillText('FREE RANGE', 16, 92);
    var items = (b.items || []).map(shortName);
    if (items.length > 3) items = items.slice(0, 2).concat('+ ' + (items.length - 2) + ' more items');
    font(19, 700); items.forEach(function (t, n) { g.fillText(fit(g, t, textW), 16, 114 + n * 21); });
    var label = b.cod ? 'COLLECT' : 'PAID';
    font(17, 800); g.fillText(label, 16, 189); var lw = g.measureText(label).width + 8;
    font(31, 800); g.fillText('₹' + Number(b.amount || 0).toLocaleString('en-IN'), 16 + lw, 189);
    return c;
  }
  // Opens the sticker on screen. Press-and-hold saving works even where the share menu or
  // downloads are blocked (installed app, WhatsApp/Instagram browser), so it is the main route.
  function saveImage(b, fileName) {
    return new Promise(function (ok, no) {
      var url = canvas(b).toDataURL('image/png'), bin = atob(url.split(',')[1]), bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var file = new File([bytes], fileName, { type: 'image/png' });
      var old = document.getElementById('stickerView'); if (old) old.remove();
      var v = document.createElement('div'); v.id = 'stickerView'; v.setAttribute('role', 'dialog'); v.setAttribute('aria-label', 'Sticker image');
      v.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.88);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:16px;box-sizing:border-box';
      var btn = 'width:100%;max-width:480px;padding:14px;border:0;border-radius:10px;font:700 16px Arial,sans-serif;text-align:center;text-decoration:none;box-sizing:border-box;cursor:pointer;';
      v.innerHTML = '<img alt="Sticker" style="width:100%;max-width:480px;background:#fff;-webkit-touch-callout:default;-webkit-user-select:auto;user-select:auto">'
        + '<div style="color:#fff;font:700 17px/1.4 Arial,sans-serif;text-align:center">Press and hold the sticker,<br>then tap “Save to Photos” or “Download image”</div>'
        + '<button type="button" data-s="share" style="' + btn + 'background:#fff;color:#000">Share / Save</button>'
        + '<a data-s="down" style="' + btn + 'background:#444;color:#fff">Download</a>'
        + '<button type="button" data-s="close" style="' + btn + 'background:transparent;color:#fff">Close</button>'
        + '<div data-s="msg" role="status" style="color:#ffd27a;font:15px/1.4 Arial,sans-serif;text-align:center;min-height:21px"></div>';
      var el = function (n) { return v.querySelector('[data-s="' + n + '"]'); };
      v.querySelector('img').src = url;
      el('down').href = url; el('down').download = fileName;
      var can = false; try { can = !!(navigator.canShare && navigator.canShare({ files: [file] })); } catch (e) {}
      if (!can) el('share').remove();
      else el('share').onclick = function () {
        navigator.share({ files: [file] }).catch(function (e) {
          if (e.name !== 'AbortError') el('msg').textContent = 'Share did not open. Press and hold the sticker to save it.';
        });
      };
      el('close').onclick = function () { v.remove(); };
      v.addEventListener('click', function (e) { if (e.target === v) v.remove(); });
      document.body.appendChild(v); ok();
    });
  }
  window.AngadiSticker = {
    canvas: canvas,
    saveImage: saveImage,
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
