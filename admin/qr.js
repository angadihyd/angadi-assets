/* Tiny QR code maker (byte mode, versions 1-10, error level L or M).
   Runs inside the page, so no customer data is sent to any outside QR website.
   Use:  AngadiQR.svg('https://…')  ->  <svg> string you can drop in a page.   */
(function (root) {
  'use strict';
  var ECC_PER_BLOCK = { L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18], M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26] };
  var NUM_BLOCKS    = { L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],          M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5] };
  var FORMAT_BITS   = { L: 1, M: 0 };

  function rawModules(ver) {
    var r = (16 * ver + 128) * ver + 64;
    if (ver >= 2) { var a = Math.floor(ver / 7) + 2; r -= (25 * a - 10) * a - 55; if (ver >= 7) r -= 36; }
    return r;
  }
  function dataCodewords(ver, ecc) { return Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ecc][ver] * NUM_BLOCKS[ecc][ver]; }

  function rsMul(x, y) { var z = 0; for (var i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z; }
  function rsDivisor(degree) {
    var r = [], i, j; for (i = 0; i < degree - 1; i++) r.push(0); r.push(1);
    var root = 1;
    for (i = 0; i < degree; i++) { for (j = 0; j < r.length; j++) { r[j] = rsMul(r[j], root); if (j + 1 < r.length) r[j] ^= r[j + 1]; } root = rsMul(root, 2); }
    return r;
  }
  function rsRemainder(data, divisor) {
    var r = divisor.map(function () { return 0; });
    data.forEach(function (b) { var f = b ^ r.shift(); r.push(0); divisor.forEach(function (c, i) { r[i] ^= rsMul(c, f); }); });
    return r;
  }

  function utf8(text) {
    var s = unescape(encodeURIComponent(String(text))), out = [];
    for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
    return out;
  }

  function makeCodewords(bytes, ecc) {
    var ver, bits;
    for (ver = 1; ver <= 10; ver++) {
      var need = 4 + (ver < 10 ? 8 : 16) + bytes.length * 8;
      if (need <= dataCodewords(ver, ecc) * 8) break;
    }
    if (ver > 10) throw new Error('QR text too long');
    bits = [];
    function put(val, len) { for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); }
    put(4, 4); put(bytes.length, ver < 10 ? 8 : 16);
    bytes.forEach(function (b) { put(b, 8); });
    var cap = dataCodewords(ver, ecc) * 8;
    put(0, Math.min(4, cap - bits.length));
    put(0, (8 - bits.length % 8) % 8);
    var data = [], i;
    for (i = 0; i < bits.length; i += 8) { var v = 0; for (var t = 0; t < 8; t++) v = (v << 1) | bits[i + t]; data.push(v); }
    for (var pad = 0xEC; data.length < dataCodewords(ver, ecc); pad ^= 0xEC ^ 0x11) data.push(pad);

    var nb = NUM_BLOCKS[ecc][ver], eccLen = ECC_PER_BLOCK[ecc][ver], raw = Math.floor(rawModules(ver) / 8);
    var shortBlocks = nb - raw % nb, shortLen = Math.floor(raw / nb), blocks = [], div = rsDivisor(eccLen), j, at = 0;
    for (i = 0; i < nb; i++) {
      var dat = data.slice(at, at + shortLen - eccLen + (i < shortBlocks ? 0 : 1)); at += dat.length;
      var e = rsRemainder(dat, div);
      if (i < shortBlocks) dat.push(0);
      blocks.push(dat.concat(e));
    }
    var out = [];
    for (i = 0; i < blocks[0].length; i++) for (j = 0; j < blocks.length; j++) if (i !== shortLen - eccLen || j >= shortBlocks) out.push(blocks[j][i]);
    return { ver: ver, codewords: out };
  }
  function build(text, ecc, forceMask) {
    ecc = ecc === 'L' ? 'L' : 'M';
    var made = makeCodewords(utf8(text), ecc), ver = made.ver, size = ver * 4 + 17;
    var mod = [], fn = [], x, y;
    for (y = 0; y < size; y++) { mod.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
    function setFn(px, py, dark) { mod[py][px] = !!dark; fn[py][px] = true; }

    for (x = 0; x < size; x++) { setFn(6, x, x % 2 === 0); setFn(x, 6, x % 2 === 0); }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(function (p) {
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var d = Math.max(Math.abs(dx), Math.abs(dy)), xx = p[0] + dx, yy = p[1] + dy;
        if (xx >= 0 && xx < size && yy >= 0 && yy < size) setFn(xx, yy, d !== 2 && d !== 4);
      }
    });
    var pos = [];
    if (ver > 1) {
      var n = Math.floor(ver / 7) + 2, step = Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
      pos = [6]; for (var pp = size - 7; pos.length < n; pp -= step) pos.splice(1, 0, pp);
    }
    pos.forEach(function (ax, i) { pos.forEach(function (ay, j) {
      if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) return;
      for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) setFn(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }); });

    function formatBits(mask) {
      var d = FORMAT_BITS[ecc] << 3 | mask, r = d;
      for (var i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
      var bits = (d << 10 | r) ^ 0x5412;
      function b(i) { return ((bits >>> i) & 1) !== 0; }
      for (i = 0; i <= 5; i++) setFn(8, i, b(i));
      setFn(8, 7, b(6)); setFn(8, 8, b(7)); setFn(7, 8, b(8));
      for (i = 9; i < 15; i++) setFn(14 - i, 8, b(i));
      for (i = 0; i < 8; i++) setFn(size - 1 - i, 8, b(i));
      for (i = 8; i < 15; i++) setFn(8, size - 15 + i, b(i));
      setFn(8, size - 8, true);
    }
    formatBits(0);
    if (ver >= 7) {
      var rem = ver; for (var i2 = 0; i2 < 12; i2++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
      var vb = ver << 12 | rem;
      for (i2 = 0; i2 < 18; i2++) { var bit = ((vb >>> i2) & 1) !== 0, a = size - 11 + i2 % 3, b2 = Math.floor(i2 / 3); setFn(a, b2, bit); setFn(b2, a, bit); }
    }

    var cw = made.codewords, bi = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) for (var j = 0; j < 2; j++) {
        var xx = right - j, up = ((right + 1) & 2) === 0, yy = up ? size - 1 - vert : vert;
        if (!fn[yy][xx] && bi < cw.length * 8) { mod[yy][xx] = ((cw[bi >>> 3] >>> (7 - (bi & 7))) & 1) !== 0; bi++; }
      }
    }

    function mask(m) {
      for (var yy = 0; yy < size; yy++) for (var xx = 0; xx < size; xx++) {
        var inv;
        switch (m) {
          case 0: inv = (xx + yy) % 2 === 0; break;
          case 1: inv = yy % 2 === 0; break;
          case 2: inv = xx % 3 === 0; break;
          case 3: inv = (xx + yy) % 3 === 0; break;
          case 4: inv = (Math.floor(xx / 3) + Math.floor(yy / 2)) % 2 === 0; break;
          case 5: inv = xx * yy % 2 + xx * yy % 3 === 0; break;
          case 6: inv = (xx * yy % 2 + xx * yy % 3) % 2 === 0; break;
          default: inv = ((xx + yy) % 2 + xx * yy % 3) % 2 === 0;
        }
        if (!fn[yy][xx] && inv) mod[yy][xx] = !mod[yy][xx];
      }
    }
    function penalty() {
      var p = 0, dark = 0, a, b, run, c;
      for (a = 0; a < size; a++) {
        for (var dir = 0; dir < 2; dir++) {
          run = 1; var line = [];
          for (b = 0; b < size; b++) {
            c = dir ? mod[b][a] : mod[a][b];
            line.push(c ? 1 : 0);
            if (b > 0) {
              var prev = dir ? mod[b - 1][a] : mod[a][b - 1];
              if (c === prev) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else { run = 1; }
            }
          }
          for (b = 0; b + 11 <= size; b++) {
            var s = line.slice(b, b + 11).join('');
            if (s === '10111010000' || s === '00001011101') p += 40;
          }
        }
      }
      for (a = 0; a < size; a++) for (b = 0; b < size; b++) {
        if (mod[a][b]) dark++;
        if (a + 1 < size && b + 1 < size && mod[a][b] === mod[a][b + 1] && mod[a][b] === mod[a + 1][b] && mod[a][b] === mod[a + 1][b + 1]) p += 3;
      }
      var total = size * size, kk = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
      return p + Math.max(0, kk) * 10;
    }

    var best = 0;
    if (typeof forceMask === 'number') best = forceMask;
    else {
      var bestScore = Infinity;
      for (var m = 0; m < 8; m++) { mask(m); formatBits(m); var sc = penalty(); if (sc < bestScore) { bestScore = sc; best = m; } mask(m); }
    }
    mask(best); formatBits(best);
    return { size: size, version: ver, mask: best, modules: mod };
  }

  function svg(text, opts) {
    opts = opts || {};
    var q = build(text, opts.ecc, opts.mask), border = opts.border == null ? 2 : opts.border, n = q.size + border * 2, d = '';
    for (var y = 0; y < q.size; y++) for (var x = 0; x < q.size; x++) if (q.modules[y][x]) d += 'M' + (x + border) + ',' + (y + border) + 'h1v1h-1z';
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + ' ' + n + '" shape-rendering="crispEdges" role="img" aria-label="QR code">'
      + '<rect width="' + n + '" height="' + n + '" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
  }

  root.AngadiQR = { build: build, svg: svg };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.AngadiQR;
})(typeof window !== 'undefined' ? window : globalThis);
