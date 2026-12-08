/*
 * Tarama simülatörü: bal peteği düzeninde taglar ve yüzeyde kaydırılan,
 * dönen bir tarayıcı (okuyucu sayısı/düzeni offsets ile verilir: 3x3 veya 2x2). Gerçek donanım olmadan algoritmayı denemek için.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Sim = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function rng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hexUid(rand) {
    let s = '04';
    for (let i = 0; i < 6; i++) s += Math.floor(rand() * 256).toString(16).padStart(2, '0');
    return s.toUpperCase();
  }

  /**
   * opts: { cols, rows, pitch, jitter, offsets, readRadius, missRate,
   *         speed (cm/s), frameMs, wobbleDeg, seed }
   * returns { tags: [{uid,x,y}], frames: [{t, r}] }
   */
  function simulate(opts) {
    const o = Object.assign({
      cols: 15, rows: 16, pitch: 1.0, jitter: 0.12, readRadius: 0.75,
      missRate: 0.1, speed: 2.0, frameMs: 80, wobbleDeg: 25, seed: 1,
    }, opts);
    const rand = rng(o.seed);

    // Bal peteği: satırlar arası pitch*0.866, tek satırlar yarım kaydırılmış
    const tags = [];
    for (let r = 0; r < o.rows; r++)
      for (let c = 0; c < o.cols; c++) {
        tags.push({
          uid: hexUid(rand),
          x: c * o.pitch + (r % 2 ? o.pitch / 2 : 0) + (rand() - 0.5) * 2 * o.jitter,
          y: r * o.pitch * 0.866 + (rand() - 0.5) * 2 * o.jitter,
        });
      }
    const W = (o.cols - 0.5) * o.pitch, H = (o.rows - 1) * o.pitch * 0.866;

    // Yol: yatay zikzak, ardından dikey zikzak (farklı açılardan geçiş)
    const path = [];
    const step = 0.9;
    for (let y = -0.5; y <= H + 0.5; y += step) {
      const row = path.length % 2;
      path.push(row ? [[W + 1, y], [-1, y]] : [[-1, y], [W + 1, y]]);
    }
    for (let x = -0.5; x <= W + 0.5; x += step * 1.7) {
      const col = path.length % 2;
      path.push(col ? [[x, H + 1], [x, -1]] : [[x, -1], [x, H + 1]]);
    }

    const frames = [];
    let t = 0;
    let th = 0;
    const stepLen = o.speed * o.frameMs / 1000;
    const wob = (o.wobbleDeg * Math.PI) / 180;
    path.forEach(([[x0, y0], [x1, y1]], seg) => {
      const base = Math.atan2(y1 - y0, x1 - x0);
      const len = Math.hypot(x1 - x0, y1 - y0);
      for (let d = 0; d <= len; d += stepLen) {
        th += (rand() - 0.5) * 0.08;
        th = Math.max(-wob, Math.min(wob, th));
        // fixedHeading: tarayıcı hep dik tutulur (sadece el titremesi);
        // aksi halde hareket yönüyle birlikte döner
        const ang = o.fixedHeading ? th : base + th + (seg % 3) * 0.4;
        const cx = x0 + (x1 - x0) * d / len + (rand() - 0.5) * 0.1;
        const cy = y0 + (y1 - y0) * d / len + (rand() - 0.5) * 0.1;
        const c = Math.cos(ang), s = Math.sin(ang);
        const r = o.offsets.map(([ox, oy]) => {
          const wx = cx + c * ox - s * oy, wy = cy + s * ox + c * oy;
          return tags
            .filter((tg) => Math.hypot(tg.x - wx, tg.y - wy) < o.readRadius && rand() > o.missRate)
            .slice(0, 4)
            .map((tg) => tg.uid);
        });
        frames.push({ t, r });
        t += o.frameMs;
      }
      frames.push({ t, r: o.offsets.map(() => []) });   // kaldırıp yeniden koyma
      t += 500;
    });
    return { tags, frames };
  }

  return { simulate };
});
