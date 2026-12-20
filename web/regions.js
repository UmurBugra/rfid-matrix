/*
 * Bölge şablonları: yelek haritasındaki tagların hangi vücut bölgesine düştüğü.
 *
 * Her bölge bir ya da birkaç dikdörtgendir: [u0, v0, u1, v1]
 *   u: haritada soldan sağa 0..1 (en soldaki tagın merkezi 0, en sağdaki 1)
 *   v: yukarıdan aşağı 0..1 (satır r'nin merkezi (r - 0.5) / satır sayısı)
 * Bir tag, listede kendisini içeren İLK bölgeye girer; bu yüzden küçük bölgeler
 * (kalp) büyüklerden (akciğer) önce yazılır. Sınırlar yaklaşık; tek tek taglar
 * sayfada elle başka bölgeye alınabilir.
 *
 * Yön: yeleğe karşıdan bakan kişinin gördüğü gibi (çizimlerdeki gibi).
 *
 * Şablonun haritaya oturtulması (fit): her şablon, o yüzdeki tagların beklenen
 * yerleşimini de taşır (layout: satır satır, yarım tag birimiyle başlangıç ve
 * adet). Yeni bir harita bu yerleşimin üzerine kaydırılarak denenir; en çok tagın
 * beklenen bir yere düştüğü kayma seçilir. Böylece bazı tagları okunmayan, bir
 * kenarı ya da satırı eksik kalan ya da baş aşağı taranmış bir harita da doğru
 * bölgelere ayrılır: hizayı kenarlar değil yeleğin genel biçimi belirler.
 */
(function (root) {
  'use strict';

  // Ön taraf: 12 satır göğüs + 2 satır boşluk + 3 satır bağırsak = 17 satır.
  // Satır sınırları 17'de bir, sütun sınırları tag aralığı (1/14) cinsinden.
  const R = (n) => n / 17;
  const MID = 0.5;
  const K_L = 10 / 28;     // kalp sütununun sol kenarı (orta hattın 2 tag solu)
  const K_R = 17.9 / 28;   // kalp sütununun sağ kenarı (orta hattın 2 tag sağı)

  const ON = {
    name: 'Ön (A, K, Bowel)',
    rows: 17,
    cols: 28,
    // Referans yerleşim: [satır, [[başlangıç (yarım tag), adet], ...]]
    layout: [[1, [[5, 4], [17, 4]]], [2, [[4, 11]]], [3, [[3, 12]]], [4, [[4, 11]]], [5, [[3, 12]]],
      [6, [[0, 14]]], [7, [[1, 14]]], [8, [[0, 15]]], [9, [[1, 14]]], [10, [[0, 15]]], [11, [[1, 14]]],
      [12, [[0, 15]]], [15, [[5, 9]]], [16, [[6, 8]]], [17, [[5, 9]]]],
    regions: [
      { id: 'K1', color: '#ef4444', rects: [[K_L, R(1), MID, R(3)]] },
      { id: 'K2', color: '#f97316', rects: [[MID, R(1), K_R, R(2)]] },
      { id: 'K3', color: '#eab308', rects: [[MID, R(2), K_R, R(4)]] },
      { id: 'K4', color: '#dc2626', rects: [[MID, R(4), K_R, R(6)]] },
      { id: 'K5', color: '#fb7185', rects: [[MID, R(6), 0.86, R(7)]] },
      { id: 'A1', color: '#38bdf8', rects: [[MID, 0, 1, R(3)]] },
      { id: 'A2', color: '#34d399', rects: [[0, 0, MID, R(3)]] },
      { id: 'A3', color: '#a3e635', rects: [[0, R(3), MID, R(7)]] },
      { id: 'A4', color: '#818cf8', rects: [[MID, R(3), 1, R(7)]] },
      { id: 'A5', color: '#2dd4bf', rects: [[MID, R(7), 1, R(9)]] },
      { id: 'A6', color: '#fbbf24', rects: [[0, R(7), MID, R(9)]] },
      { id: 'A7', color: '#c084fc', rects: [[0, R(9), MID, R(12.5)]] },
      { id: 'A8', color: '#60a5fa', rects: [[MID, R(9), 1, R(12.5)]] },
      { id: 'Bowel', color: '#94a3b8', rects: [[0, R(12.5), 1, 1]] },
    ],
  };

  // Sırt: 15 satır, orta hattın solu ve sağı, dört kuşak.
  const S = (n) => n / 15;
  const SIRT = {
    name: 'Sırt (P)',
    rows: 15,
    cols: 28,
    layout: [[1, [[6, 9]]], [2, [[5, 10]]], [3, [[6, 10]]], [4, [[5, 10]]], [5, [[4, 11]]], [6, [[3, 12]]],
      [7, [[4, 12]]], [8, [[3, 12]]], [9, [[2, 13]]], [10, [[1, 14]]], [11, [[0, 15]]], [12, [[1, 14]]],
      [13, [[0, 15]]], [14, [[1, 14]]], [15, [[0, 15]]]],
    regions: [
      { id: 'P1', color: '#34d399', rects: [[0, 0, MID, S(4)]] },
      { id: 'P2', color: '#38bdf8', rects: [[MID, 0, 1, S(4)]] },
      { id: 'P3', color: '#818cf8', rects: [[MID, S(4), 1, S(8)]] },
      { id: 'P4', color: '#a3e635', rects: [[0, S(4), MID, S(8)]] },
      { id: 'P5', color: '#fbbf24', rects: [[0, S(8), MID, S(11)]] },
      { id: 'P6', color: '#2dd4bf', rects: [[MID, S(8), 1, S(11)]] },
      { id: 'P7', color: '#60a5fa', rects: [[MID, S(11), 1, 1]] },
      { id: 'P8', color: '#c084fc', rects: [[0, S(11), MID, 1]] },
    ],
  };

  const TEMPLATES = { on: ON, sirt: SIRT };

  // (u, v) noktasının bölgesi; hiçbirine düşmüyorsa null
  function regionAt(tpl, u, v) {
    const e = 1e-9;
    for (const reg of tpl.regions) {
      for (const [u0, v0, u1, v1] of reg.rects) {
        if (u >= u0 - e && (u < u1 - e || (u1 >= 1 && u <= 1 + e)) &&
            v >= v0 - e && (v < v1 - e || (v1 >= 1 && v <= 1 + e))) return reg.id;
      }
    }
    return null;
  }

  const KEY = (row, hx) => row * 1000 + hx;

  function maskOf(tpl) {
    if (!tpl._mask) {
      tpl._mask = new Set();
      for (const [row, segs] of tpl.layout) {
        for (const [start, n] of segs) for (let i = 0; i < n; i++) tpl._mask.add(KEY(row, start + 2 * i));
      }
    }
    return tpl._mask;
  }

  const mainCells = (grid) => grid.cells.filter((c) => (c.part || 1) === 1);

  /*
   * Şablonu haritaya oturtur. Dönen değer:
   *   { dr, dh, flip, matched, total, score }
   * Harita hücresi (row, hx) -> şablon hücresi: flip ise önce 180° çevrilir, sonra
   * (row + dr, hx + dh). score: 2·eşleşen / (harita tagı + şablon tagı), 0..1.
   *
   * Puan: beklenen yere düşen tag sayısı, eksi haritanın kapladığı alanın hemen
   * çevresinde şablonun tag beklediği ama haritada olmayan yerler (küçük bir
   * taramanın yanlış yere oturmasını önler).
   */
  function fit(tpl, grid) {
    const cells = mainCells(grid);
    if (!grid.hex || !cells.length) return null;
    const mask = maskOf(tpl);
    let r0 = Infinity, r1 = -Infinity, h0 = Infinity, h1 = -Infinity;
    for (const c of cells) {
      r0 = Math.min(r0, c.row); r1 = Math.max(r1, c.row);
      h0 = Math.min(h0, c.hx); h1 = Math.max(h1, c.hx);
    }
    let best = null;
    for (const flip of [false, true]) {
      // Haritayı (0,0) köşesine taşı; flip ise 180° çevir
      const pts = cells.map((c) => (flip ? [r1 - c.row, h1 - c.hx] : [c.row - r0, c.hx - h0]));
      const R = r1 - r0, H = h1 - h0;
      const have = new Set(pts.map(([r, h]) => KEY(r + 100, h + 100)));
      for (let dr = 1 - R - 2; dr <= tpl.rows + 2; dr++) {
        for (let dh = -H - 2; dh <= tpl.cols + 2; dh++) {
          let matched = 0;
          for (const [r, h] of pts) if (mask.has(KEY(r + dr, h + dh))) matched++;
          if (!matched || (best && matched < best.matched - 8)) continue;
          // Haritanın çevresinde (1 satır, 1 tag pay) şablonun beklediği ama haritada olmayan yerler
          let missing = 0;
          for (const k of mask) {
            const row = Math.floor(k / 1000), hx = k - row * 1000;
            const r = row - dr, h = hx - dh;
            if (r < -1 || r > R + 1 || h < -2 || h > H + 2) continue;
            if (!have.has(KEY(r + 100, h + 100))) missing++;
          }
          const points = matched - 0.5 * missing - (flip ? 0.01 : 0);
          if (!best || points > best.points) {
            best = { points, matched, flip, dr: dr - (flip ? -r1 : r0), dh: dh - (flip ? -h1 : h0) };
          }
        }
      }
    }
    if (!best) return null;
    // Baş aşağı sonucu yalnızca düz halinden belirgin biçimde iyiyse kabul et
    return {
      dr: best.dr, dh: best.dh, flip: best.flip, matched: best.matched, total: cells.length,
      score: (2 * best.matched) / (cells.length + mask.size),
    };
  }

  // Oturtulmuş şablona göre her tagın bölgesi: Map uid -> bölge adı
  function assignFit(tpl, grid, f) {
    const out = new Map();
    const clamp = (x) => Math.max(0, Math.min(1, x));
    for (const c of mainCells(grid)) {
      const row = (f.flip ? -c.row : c.row) + f.dr;
      const hx = (f.flip ? -c.hx : c.hx) + f.dh;
      const id = regionAt(tpl, clamp(hx / tpl.cols), clamp((row - 0.5) / tpl.rows));
      if (id) out.set(c.uid, id);
    }
    return out;
  }

  // Dikdörtgen ızgarada (petek değil) yerleşim bilinmez: şablon haritanın dış sınırına gerilir
  function assignBox(tpl, grid) {
    const out = new Map();
    const cells = mainCells(grid);
    if (!cells.length) return out;
    const xOf = (c) => (grid.hex ? c.hx : c.col);
    let x0 = Infinity, x1 = -Infinity, r0 = Infinity, r1 = -Infinity;
    for (const c of cells) {
      x0 = Math.min(x0, xOf(c)); x1 = Math.max(x1, xOf(c));
      r0 = Math.min(r0, c.row); r1 = Math.max(r1, c.row);
    }
    const rows = r1 - r0 + 1;
    for (const c of cells) {
      const u = x1 > x0 ? (xOf(c) - x0) / (x1 - x0) : 0.5;
      const id = regionAt(tpl, u, (c.row - r0 + 0.5) / rows);
      if (id) out.set(c.uid, id);
    }
    return out;
  }

  /*
   * Haritayı bölgelere ayırır. want: 'on' | 'sirt' | 'auto'.
   * Dönen değer: { key, tpl, of: Map uid -> bölge, fit } ya da (otomatikte hiçbir
   * şablon yeterince oturmuyorsa) null.
   */
  function locate(grid, want) {
    const keys = want === 'auto' ? Object.keys(TEMPLATES) : [want];
    let best = null;
    for (const key of keys) {
      const tpl = TEMPLATES[key];
      if (!tpl) continue;
      const f = fit(tpl, grid);
      if (!f) {
        if (want !== 'auto') return { key, tpl, of: assignBox(tpl, grid), fit: null };
        continue;
      }
      if (!best || f.score > best.fit.score) best = { key, tpl, fit: f };
    }
    if (!best) return null;
    if (want === 'auto' && best.fit.score < AUTO_MIN_SCORE) return null;
    best.of = assignFit(best.tpl, grid, best.fit);
    return best;
  }
  const AUTO_MIN_SCORE = 0.5;

  const api = { TEMPLATES, regionAt, fit, assignFit, assignBox, locate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Regions = api;
})(typeof self !== 'undefined' ? self : this);
