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
      var q = AngadiQR.build(text, ecc), dot = Math.floor(room / q.size);
      if (!pick || dot > pick.dot) pick = { q: q, dot: dot };
    });
    return pick;
  }
  // b: as in html(), plus qrText (the short link itself). The QR fills the label height, because
  // label apps soften inserted pictures and small squares then stop scanning.
  function canvas(b) {
    var K = 3, c = document.createElement('canvas'); c.width = 400 * K; c.height = 200 * K;
    var g = c.getContext('2d'); g.scale(K, K);
    var font = function (px, w) { g.font = (w || 700) + ' ' + px + 'px Arial, sans-serif'; };
    g.fillStyle = '#fff'; g.fillRect(0, 0, 400, 200); g.fillStyle = '#000'; g.textBaseline = 'alphabetic';
    var W = 368;
    if (b.qrText) {
      var r = bestQr(b.qrText, 176), side = r.q.size * r.dot, qx = 388 - side, qy = Math.floor((200 - side) / 2);
      for (var i = 0; i < r.q.size; i++) for (var j = 0; j < r.q.size; j++) if (r.q.modules[i][j]) g.fillRect(qx + j * r.dot, qy + i * r.dot, r.dot, r.dot);
      W = qx - 14 - 3 * r.dot;
    }
    var x = 14;
    if (logo.complete && logo.naturalWidth) {
      g.save(); g.beginPath(); g.rect(x, 10, 48, 38); g.clip(); g.filter = 'grayscale(1) contrast(1.4)';
      g.drawImage(logo, x - 13, 1, 74, 74); g.restore(); x += 54;
    }
    font(26, 800); g.fillText('ANGADI', x, 31); font(13, 800); g.fillText('FREE RANGE', x, 45);
    g.fillRect(14, 50, W, 2);
    font(25, 800); g.fillText(fit(g, b.name, W), 14, 77);
    font(18); g.fillText(fit(g, b.place, W), 14, 98);
    var items = (b.items || []).map(function (t) { return shortName(t).replace(/\s*\(\d+ × [^)]*\)$/, '').replace(' — ', ', '); });
    if (items.length > 3) items = items.slice(0, 2).concat('+ ' + (items.length - 2) + ' more items');
    items.forEach(function (t, n) { // shrink long lines: the quantity is at the end and must never be cut off
      var size = 18; font(size); while (size > 11 && g.measureText(t).width > W) font(--size);
      if (g.measureText(t).width > W) { var m = t.match(/^(.*?)( [\d.]+ .*)$/); if (m) t = fit(g, m[1], W - g.measureText(m[2]).width) + m[2]; }
      g.fillText(t, 14, 120 + n * 19, W);
    });
    var label = b.cod ? 'COLLECT' : 'PAID';
    font(14, 800); g.fillText(label, 14, 189); var lw = g.measureText(label).width + 5;
    font(29, 800); g.fillText('₹' + Number(b.amount || 0).toLocaleString('en-IN'), 14 + lw, 189);
    return c;
  }
  // PNG bytes marked with the real print size (1200 px = 50 mm), for apps that respect it.
  function pngBytes(c) {
    var bin = atob(c.toDataURL('image/png').split(',')[1]), src = new Uint8Array(bin.length), i;
    for (i = 0; i < bin.length; i++) src[i] = bin.charCodeAt(i);
    var chunk = new Uint8Array(21), dv = new DataView(chunk.buffer), perMetre = Math.round(c.width / 0.05);
    dv.setUint32(0, 9); chunk.set([112, 72, 89, 115], 4); dv.setUint32(8, perMetre); dv.setUint32(12, perMetre); chunk[16] = 1; // pHYs
    var crc = 0xFFFFFFFF;
    for (i = 4; i < 17; i++) { crc ^= chunk[i]; for (var k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xEDB88320 : crc >>> 1; }
    dv.setUint32(17, (crc ^ 0xFFFFFFFF) >>> 0);
    var out = new Uint8Array(src.length + 21);
    out.set(src.subarray(0, 33)); out.set(chunk, 33); out.set(src.subarray(33), 54); // right after the header block
    return out;
  }
  // Opens the sticker on screen. Press-and-hold saving works even where the share menu or
  // downloads are blocked (installed app, WhatsApp/Instagram browser), so it is the main route.
  function saveImage(b, fileName) {
    return new Promise(function (ok, no) {
      var bytes = pngBytes(canvas(b)), str = '';
      for (var i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
      var url = 'data:image/png;base64,' + btoa(str);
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
    pngBytes: pngBytes,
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
