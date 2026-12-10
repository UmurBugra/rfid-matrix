/*
 * RFID tag haritalama algoritması.
 *
 * Girdi: tarayıcının (3x3 = 9 okuyucu; eski 2x2 de desteklenir) tarama turları. Her turda her okuyucunun
 * gördüğü tag UID'leri bilinir. Okuyucuların tarayıcı üzerindeki yerleri
 * sabit ve bilinir; tarayıcının yüzey üzerindeki konumu ve açısı bilinmez.
 *
 * Yöntem:
 *  1) Aynı turda farklı okuyucularda görülen taglar arasındaki mesafe ≈ okuyucu
 *     aralığı; aynı okuyucuda görülenler birbirine çok yakın. Bu mesafelerden
 *     bir graf kurulur, en kısa yollar + klasik MDS ile ilk yerleşim bulunur.
 *  2) Dönüşümlü iyileştirme: (a) her turun tarayıcı konumu+açısı, o turdaki
 *     tagların konumlarına oturtulur (yansıma yok, sadece dönme+öteleme);
 *     (b) her tagın konumu, onu gören okuyucunun o anki konumlarının
 *     ortalaması yapılır. Okuyucu düzeni sabit olduğu için sağ/sol karışmaz;
 *     tarayıcı serbestçe döndürülebilir.
 *
 * Hem tarayıcıda (window.Mapper) hem Node'da (require) çalışır.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Mapper = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Eski 2x2 tarayıcı için adlandırılmış düzenler: her okuyucu için [sütun, satır].
  //   [1] [2]
  //   [3] [4]
  const LAYOUTS = {
    'z': { name: '1 2 / 3 4', cells: [[0, 0], [1, 0], [0, 1], [1, 1]] },
    'saat': { name: '1 2 / 4 3 (saat yönü)', cells: [[0, 0], [1, 0], [1, 1], [0, 1]] },
    'n': { name: '1 3 / 2 4', cells: [[0, 0], [0, 1], [1, 0], [1, 1]] },
  };

  // Düzen, üstten bakınca okuyucu numaralarının soldan sağa, yukarıdan aşağı
  // sıralanmasıyla verilir (kare ızgara):
  //   3x3: "123456789" = üst sıra 1 2 3, orta sıra 4 5 6, alt sıra 7 8 9
  //   2x2: "3412"      = sol üst 3, sağ üst 4, sol alt 1, sağ alt 2
  const CORNERS = [[0, 0], [1, 0], [0, 1], [1, 1]];   // 2x2: sol üst, sağ üst, sol alt, sağ alt

  // Düzenin kenar uzunluğu (2 veya 3); geçersizse 0
  function gridDim(layout) {
    if (typeof layout !== 'string') return 0;
    const d = Math.sqrt(layout.length);
    return d === 2 || d === 3 ? d : 0;
  }

  function isGridLayout(layout) {
    const d = gridDim(layout);
    if (!d) return false;
    const n = d * d;
    if (new Set(layout).size !== n) return false;
    for (const ch of layout) {
      const v = ch.charCodeAt(0) - 48;
      if (!(v >= 1 && v <= n)) return false;
    }
    return true;
  }

  function isCornerLayout(layout) {
    return isGridLayout(layout) && layout.length === 4;
  }

  function layoutCells(layout) {
    if (isGridLayout(layout)) {
      const d = gridDim(layout);
      const cells = [];
      for (let p = 0; p < layout.length; p++) cells[Number(layout[p]) - 1] = [p % d, Math.floor(p / d)];
      return cells;
    }
    return (LAYOUTS[layout] || LAYOUTS.z).cells;
  }

  // Okuyucuların tarayıcı merkezine göre konumları (ızgara ortalanır)
  function readerOffsets(layout, spacingX, spacingY) {
    const cells = layoutCells(layout);
    const mid = (Math.round(Math.sqrt(cells.length)) - 1) / 2;
    return cells.map(([c, r]) => [(c - mid) * spacingX, (r - mid) * spacingY]);
  }

  // "@F,<ms>,<o1>,<o2>,..." satırını çözer. Uygun değilse null.
  function parseFrameLine(line) {
    line = line.trim();
    if (!line.startsWith('@F,')) return null;
    const parts = line.split(',');
    const t = Number(parts[1]);
    if (!Number.isFinite(t)) return null;
    // Aynı okuyucu listesinde tekrar eden UID'ler tek sayılır
    const r = parts.slice(2).map((s) => (s
      ? [...new Set(s.toUpperCase().split(';').filter((u) => /^[0-9A-F]{8,20}$/.test(u)))]
      : []));
    return { t, r };
  }

  function parseStatusLine(line) {
    line = line.trim();
    if (!line.startsWith('@R,')) return null;
    const parts = line.split(',');
    const n = Number(parts[1]);
    const flags = (parts[2] || '').split('').map((c) => c === '1');
    return { count: n, ok: flags };
  }

  // ---------------------------------------------------------------------
  // Yardımcılar
  // ---------------------------------------------------------------------

  function frameKey(f) {
    return f.r.map((list) => list.slice().sort().join(';')).join('|');
  }

  // Ardışık aynı turları birleştir, boş turları "kesinti" olarak işaretle.
  function prepareFrames(rawFrames, maxGapMs) {
    const out = [];
    let segment = 0;
    let prev = null;
    for (const f of rawFrames) {
      const empty = f.r.every((l) => l.length === 0);
      if (empty) {
        segment++;
        prev = null;
        continue;
      }
      if (prev && f.t - prev.t > maxGapMs) segment++;
      const key = frameKey(f);
      if (prev && prev.key === key && prev.segment === segment) {
        prev.w++;
        prev.t = f.t;
        continue;
      }
      prev = { t: f.t, r: f.r, key, w: 1, segment };
      out.push(prev);
    }
    return out;
  }

  // Simetrik matrisin en büyük k özvektörü (kuvvet yöntemi + deflasyon)
  function topEigen(B, n, k) {
    const vecs = [];
    const vals = [];
    const M = Float64Array.from(B);
    for (let e = 0; e < k; e++) {
      let v = new Float64Array(n);
      for (let i = 0; i < n; i++) v[i] = Math.sin(i * 12.9898 + e * 78.233) + 0.01;
      let lambda = 0;
      for (let it = 0; it < 300; it++) {
        const w = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          let s = 0;
          const row = i * n;
          for (let j = 0; j < n; j++) s += M[row + j] * v[j];
          w[i] = s;
        }
        let norm = 0;
        for (let i = 0; i < n; i++) norm += w[i] * w[i];
        norm = Math.sqrt(norm);
        if (norm < 1e-12) break;
        for (let i = 0; i < n; i++) w[i] /= norm;
        lambda = norm;
        v = w;
      }
      vecs.push(v);
      vals.push(lambda);
      for (let i = 0; i < n; i++)
        for (let j = 0; j < n; j++) M[i * n + j] -= lambda * v[i] * v[j];
    }
    return { vecs, vals };
  }

  // Graf mesafelerinden 2B ilk yerleşim (en kısa yol + klasik MDS)
  function initialLayout(nodes, edges) {
    const n = nodes.length;
    const pos = new Map();
    if (n === 1) {
      pos.set(nodes[0], [0, 0]);
      return pos;
    }
    const idx = new Map(nodes.map((v, i) => [v, i]));
    const D = new Float64Array(n * n).fill(Infinity);
    for (let i = 0; i < n; i++) D[i * n + i] = 0;
    for (const v of nodes) {
      for (const [u, d] of edges.get(v)) {
        const a = idx.get(v), b = idx.get(u);
        if (b === undefined) continue;
        if (d < D[a * n + b]) { D[a * n + b] = d; D[b * n + a] = d; }
      }
    }
    for (let k = 0; k < n; k++)
      for (let i = 0; i < n; i++) {
        const dik = D[i * n + k];
        if (dik === Infinity) continue;
        for (let j = 0; j < n; j++) {
          const v = dik + D[k * n + j];
          if (v < D[i * n + j]) D[i * n + j] = v;
        }
      }
    // B = -1/2 J D² J
    const D2 = new Float64Array(n * n);
    for (let i = 0; i < n * n; i++) D2[i] = D[i] * D[i];
    const rowMean = new Float64Array(n);
    let total = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < n; j++) s += D2[i * n + j];
      rowMean[i] = s / n;
      total += s;
    }
    const grand = total / (n * n);
    const B = new Float64Array(n * n);
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++)
        B[i * n + j] = -0.5 * (D2[i * n + j] - rowMean[i] - rowMean[j] + grand);
    const { vecs, vals } = topEigen(B, n, 2);
    for (let i = 0; i < n; i++) {
      pos.set(nodes[i], [
        vecs[0][i] * Math.sqrt(Math.max(vals[0], 0)),
        vecs[1][i] * Math.sqrt(Math.max(vals[1], 0)),
      ]);
    }
    return pos;
  }

  // ---------------------------------------------------------------------
  // Dönüşümlü iyileştirme
  // ---------------------------------------------------------------------

  function refine(frames, offsets, pos, iterations, outlierDist) {
    const poses = new Array(frames.length).fill(null);
    let rms = Infinity;

    for (let it = 0; it < iterations; it++) {
      // (a) tur konumları
      for (let f = 0; f < frames.length; f++) {
        const fr = frames[f];
        let readersWithObs = 0;
        let sx = 0, sy = 0, px = 0, py = 0, cnt = 0;
        for (let r = 0; r < fr.r.length; r++) {
          const list = fr.r[r];
          if (!list.length) continue;
          readersWithObs++;
          for (const u of list) {
            if (fr.out && fr.out.has(r + u)) continue;
            const p = pos.get(u);
            sx += offsets[r][0]; sy += offsets[r][1];
            px += p[0]; py += p[1];
            cnt++;
          }
        }
        if (!cnt) { poses[f] = null; continue; }
        sx /= cnt; sy /= cnt; px /= cnt; py /= cnt;
        if (readersWithObs < 2) { poses[f] = { single: true, cx: px, cy: py, ox: sx, oy: sy }; continue; }
        let dot = 0, cross = 0;
        for (let r = 0; r < fr.r.length; r++) {
          for (const u of fr.r[r]) {
            if (fr.out && fr.out.has(r + u)) continue;
            const p = pos.get(u);
            const ox = offsets[r][0] - sx, oy = offsets[r][1] - sy;
            const qx = p[0] - px, qy = p[1] - py;
            dot += ox * qx + oy * qy;
            cross += ox * qy - oy * qx;
          }
        }
        const th = Math.atan2(cross, dot);
        const c = Math.cos(th), s = Math.sin(th);
        poses[f] = { th, c, s, tx: px - (c * sx - s * sy), ty: py - (s * sx + c * sy) };
      }
      // Tek okuyuculu turlar: açıyı aynı kesitteki en yakın turdan al
      for (let f = 0; f < frames.length; f++) {
        const p = poses[f];
        if (!p || !p.single) continue;
        let th = null;
        for (let d = 1; d < frames.length && th === null; d++) {
          for (const g of [f - d, f + d]) {
            if (g < 0 || g >= frames.length) continue;
            if (frames[g].segment !== frames[f].segment) continue;
            if (poses[g] && !poses[g].single) { th = poses[g].th; break; }
          }
          if (d > 30) break;
        }
        if (th === null) { poses[f] = null; continue; }
        const c = Math.cos(th), s = Math.sin(th);
        poses[f] = { th, c, s, tx: p.cx - (c * p.ox - s * p.oy), ty: p.cy - (s * p.ox + c * p.oy), weak: true };
      }

      // (b) tag konumları
      const acc = new Map();
      let err = 0, errW = 0;
      const resid = [];
      for (let f = 0; f < frames.length; f++) {
        const P = poses[f];
        if (!P) continue;
        const fr = frames[f];
        const w = fr.w * (P.weak ? 0.3 : 1);
        for (let r = 0; r < fr.r.length; r++) {
          const wx = P.c * offsets[r][0] - P.s * offsets[r][1] + P.tx;
          const wy = P.s * offsets[r][0] + P.c * offsets[r][1] + P.ty;
          for (const u of fr.r[r]) {
            const p = pos.get(u);
            const d = Math.hypot(wx - p[0], wy - p[1]);
            resid.push([f, r + u, d]);
            if (fr.out && fr.out.has(r + u)) continue;
            err += w * d * d; errW += w;
            let a = acc.get(u);
            if (!a) { a = [0, 0, 0]; acc.set(u, a); }
            a[0] += w * wx; a[1] += w * wy; a[2] += w;
          }
        }
      }
      for (const [u, a] of acc) pos.set(u, [a[0] / a[2], a[1] / a[2]]);
      rms = errW ? Math.sqrt(err / errW) : 0;

      // Aykırı okumaları (çok uzaktaki tagı okumuş gibi görünen) ayıkla
      if (outlierDist && it === Math.floor(iterations / 2)) {
        for (const fr of frames) fr.out = new Set();
        for (const [f, key, d] of resid) if (d > outlierDist) frames[f].out.add(key);
      }
    }
    return { rms, poses };
  }

  /*
   * Ölçek düzeltmesi. En küçük kareler çözümü haritayı sistematik olarak
   * küçültür (her tur sadece birkaç noktaya oturtulduğu için). Gerçek ölçek
   * veriden şöyle bulunur: aynı okuyucunun aynı turda gördüğü iki tagın
   * arası sadece okuma gürültüsüdür (E[m²] = α²·2σ²); farklı okuyucularda
   * okuyucu aralığı s eklenir (E[m²] = α²(s² + 2σ²)). Farktan α çıkar;
   * okuma yarıçapını bilmek gerekmez. Yetersiz veri varsa 1 döner.
   */
  function estimateScale(frames, offsets, pos) {
    let sameSum = 0, sameN = 0, diffSum = 0, diffN = 0, sSum = 0;
    for (const fr of frames) {
      const items = [];
      fr.r.forEach((list, r) => list.forEach((u) => {
        if (!(fr.out && fr.out.has(r + u))) items.push([r, pos.get(u)]);
      }));
      for (let i = 0; i < items.length; i++)
        for (let j = i + 1; j < items.length; j++) {
          const [ra, pa] = items[i], [rb, pb] = items[j];
          const m2 = (pa[0] - pb[0]) ** 2 + (pa[1] - pb[1]) ** 2;
          if (ra === rb) { sameSum += fr.w * m2; sameN += fr.w; }
          else {
            diffSum += fr.w * m2; diffN += fr.w;
            sSum += fr.w * ((offsets[ra][0] - offsets[rb][0]) ** 2 + (offsets[ra][1] - offsets[rb][1]) ** 2);
          }
        }
    }
    if (sameN < 20 || diffN < 20) return { alpha: 1, sameN };
    const a2 = (diffSum - (sameSum / sameN) * diffN) / sSum;
    if (!(a2 > 0.25 && a2 < 4)) return { alpha: 1, sameN };
    return { alpha: Math.sqrt(a2), sameN };
  }

  /*
   * Birlikte çözüm (son iyileştirme). refine() her okumayı "tag okuyucunun tam
   * altında" sayar; taglar okuyucu aralığından sık dizildiğinde bu, haritayı
   * şişirir ve az okunan tagları komşu satıra yapıştırır. Burada tag konumları
   * ile her turun tarayıcı duruşu tek maliyet fonksiyonunda çözülür:
   *   - okuma: tag, okuyucunun rho yarıçapı içindeyse serbest (hafif çekim),
   *     dışına taşarsa karesel ceza;
   *   - hareket: aynı kesitte art arda turlar arasında tarayıcı az yer değiştirir
   *     (hız + ivme cezası).
   * Ölçek, okuyucuların bilinen aralığından gelir. Adam ile iniş.
   */
  function jointRefine(frames, offsets, pos, poses0, rho, iters) {
    const uids = [...pos.keys()];
    const ix = new Map(uids.map((u, i) => [u, i]));
    const nT = uids.length, nF = frames.length, nR = offsets.length;
    const u = rho / 18;                       // birimden bağımsız ağırlıklar
    const kIn = 0.05, kOut = 1, kVel = 0.02, kAcc = 0.05, thLr = 0.03;
    const N = 2 * nT + 3 * nF, T0 = 2 * nT;
    const x = new Float64Array(N);
    uids.forEach((id, i) => { const p = pos.get(id); x[2 * i] = p[0]; x[2 * i + 1] = p[1]; });
    const obs = frames.map((f) => {
      const l = [];
      f.r.forEach((lst, r) => lst.forEach((id) => { if (ix.has(id) && !(f.out && f.out.has(r + id))) l.push(r, ix.get(id)); }));
      return l;
    });
    const wOf = frames.map((f) => Math.min(f.w || 1, 3));   // duran tarayıcı haritayı ezmesin
    for (let k = 0; k < nF; k++) {
      const th = poses0 && poses0[k] && isFinite(poses0[k]) ? poses0[k] : 0;
      const c = Math.cos(th), s = Math.sin(th), l = obs[k];
      let sx = 0, sy = 0;
      for (let q = 0; q < l.length; q += 2) {
        const o = offsets[l[q]];
        sx += x[2 * l[q + 1]] - (c * o[0] - s * o[1]);
        sy += x[2 * l[q + 1] + 1] - (s * o[0] + c * o[1]);
      }
      const n = l.length / 2 || 1;
      x[T0 + 3 * k] = sx / n; x[T0 + 3 * k + 1] = sy / n; x[T0 + 3 * k + 2] = th;
    }
    const g = new Float64Array(N), m = new Float64Array(N), v = new Float64Array(N);
    const rx = new Float64Array(nR), ry = new Float64Array(nR);
    const grad = () => {
      g.fill(0);
      for (let k = 0; k < nF; k++) {
        const b = T0 + 3 * k, tx = x[b], ty = x[b + 1], th = x[b + 2];
        const c = Math.cos(th), s = Math.sin(th), w = wOf[k], l = obs[k];
        for (let r = 0; r < nR; r++) {
          rx[r] = c * offsets[r][0] - s * offsets[r][1];
          ry[r] = s * offsets[r][0] + c * offsets[r][1];
        }
        for (let q = 0; q < l.length; q += 2) {
          const r = l[q], i = l[q + 1];
          const dx = x[2 * i] - rx[r] - tx, dy = x[2 * i + 1] - ry[r] - ty;
          const d = Math.hypot(dx, dy) || 1e-9;
          let f = 2 * kIn * d;
          if (d > rho) f += 2 * kOut * (d - rho);
          const fx = w * f * dx / d, fy = w * f * dy / d;
          g[2 * i] += fx; g[2 * i + 1] += fy;
          g[b] -= fx; g[b + 1] -= fy;
          g[b + 2] -= -ry[r] * fx + rx[r] * fy;
        }
        if (k > 0 && frames[k - 1].segment === frames[k].segment) {
          const a = b - 3;
          for (let q = 0; q < 2; q++) { const d = x[b + q] - x[a + q]; g[b + q] += 2 * kVel * d; g[a + q] -= 2 * kVel * d; }
          if (k > 1 && frames[k - 2].segment === frames[k].segment) {
            const z = a - 3;
            for (let q = 0; q < 2; q++) {
              const d = x[b + q] - 2 * x[a + q] + x[z + q];
              g[b + q] += 2 * kAcc * d; g[a + q] -= 4 * kAcc * d; g[z + q] += 2 * kAcc * d;
            }
          }
        }
      }
    };
    let b1 = 1, b2 = 1;
    for (let it = 1; it <= iters; it++) {
      grad();
      const lr = 0.6 * u * (it < iters * 0.7 ? 1 : 0.3);
      b1 *= 0.9; b2 *= 0.999;
      for (let j = 0; j < N; j++) {
        m[j] = 0.9 * m[j] + 0.1 * g[j];
        v[j] = 0.999 * v[j] + 0.001 * g[j] * g[j];
        const step = (m[j] / (1 - b1)) / (Math.sqrt(v[j] / (1 - b2)) + 1e-12);
        const isTh = j >= T0 && (j - T0) % 3 === 2;
        x[j] -= (isTh ? thLr * (it < iters * 0.7 ? 1 : 0.3) : lr) * step;
      }
    }
    uids.forEach((id, i) => pos.set(id, [x[2 * i], x[2 * i + 1]]));
    let cs = 0, sn = 0;
    for (let k = 0; k < nF; k++) { cs += wOf[k] * Math.cos(x[T0 + 3 * k + 2]); sn += wOf[k] * Math.sin(x[T0 + 3 * k + 2]); }
    return { meanTh: cs || sn ? Math.atan2(sn, cs) : 0 };
  }

  // ---------------------------------------------------------------------
  // Ana fonksiyon
  // ---------------------------------------------------------------------

  /**
   * @param rawFrames [{t, r: [[uid,...], ...]}]
   * @param opts { offsets, readRadius, iterations }
   * @returns { tags: [{uid, x, y, obs}], components, rms, frames }
   */
  function buildMap(rawFrames, opts) {
    const offsets = opts.offsets;
    const readRadius = opts.readRadius || 1.0;
    const iterations = opts.iterations || 80;
    const frames = prepareFrames(rawFrames, 400);

    // Gözlem sayıları ve ilk görülme sırası
    const obs = new Map();
    const firstSeen = [];
    for (const f of frames)
      for (const list of f.r)
        for (const u of list) {
          if (!obs.has(u)) { obs.set(u, 0); firstSeen.push(u); }
          obs.set(u, obs.get(u) + f.w);
        }
    if (!firstSeen.length) return { tags: [], components: 0, rms: 0, frames: 0 };

    // Mesafe grafı
    const sum = new Map();
    const addEdge = (a, b, d) => {
      if (a === b) return;
      const k = a < b ? a + '|' + b : b + '|' + a;
      const e = sum.get(k) || [0, 0];
      e[0] += d; e[1]++;
      sum.set(k, e);
    };
    for (let f = 0; f < frames.length; f++) {
      const fr = frames[f];
      const items = [];
      fr.r.forEach((list, r) => list.forEach((u) => items.push([r, u])));
      for (let i = 0; i < items.length; i++)
        for (let j = i + 1; j < items.length; j++) {
          const [ra, ua] = items[i], [rb, ub] = items[j];
          const d = ra === rb ? readRadius
            : Math.hypot(offsets[ra][0] - offsets[rb][0], offsets[ra][1] - offsets[rb][1]);
          addEdge(ua, ub, d);
        }
      // Kayarken aynı okuyucunun art arda gördüğü farklı taglar yakındır
      const nx = frames[f + 1];
      if (nx && nx.segment === fr.segment) {
        fr.r.forEach((list, r) => {
          for (const a of list) for (const b of nx.r[r] || []) addEdge(a, b, readRadius);
        });
      }
    }
    const edges = new Map(firstSeen.map((u) => [u, []]));
    for (const [k, [s, c]] of sum) {
      const [a, b] = k.split('|');
      edges.get(a).push([b, s / c]);
      edges.get(b).push([a, s / c]);
    }

    // Bağlı parçalar
    const comp = new Map();
    const components = [];
    for (const u of firstSeen) {
      if (comp.has(u)) continue;
      const list = [u];
      comp.set(u, components.length);
      for (let i = 0; i < list.length; i++)
        for (const [v] of edges.get(list[i]))
          if (!comp.has(v)) { comp.set(v, components.length); list.push(v); }
      components.push(list);
    }

    // Her parçayı ayrı çöz
    const finalPos = new Map();
    let rmsSum = 0, rmsN = 0;
    let offsetX = 0;
    const scales = [];
    components.sort((a, b) => b.length - a.length);
    for (const nodes of components) {
      const set = new Set(nodes);
      const cf = frames
        .filter((f) => f.r.some((l) => l.some((u) => set.has(u))))
        .map((f) => ({ ...f, out: null }));
      const init = initialLayout(nodes, edges);

      // MDS yansımalı da çıkabilir: iki yönü dene, hatası küçük olanı al
      const trial = (mirror) => {
        const p = new Map();
        for (const [u, [x, y]] of init) p.set(u, [mirror ? -x : x, y]);
        const frs = cf.map((f) => ({ ...f, out: null }));
        const res = refine(frs, offsets, p, 25, 0);
        return { p, frs, rms: res.rms };
      };
      const a = trial(false), b = trial(true);
      const best = a.rms <= b.rms ? a : b;
      const res = refine(best.frs, offsets, best.p, iterations, 3 * readRadius);
      rmsSum += res.rms * nodes.length; rmsN += nodes.length;
      const { alpha } = estimateScale(best.frs, offsets, best.p);
      for (const [u, p] of best.p) best.p.set(u, [p[0] / alpha, p[1] / alpha]);
      scales.push(alpha);

      // Tarayıcının ortalama duruşuna hizala: tarayıcının üst kenarı
      // (üstten bakınca üstteki okuyucular) haritada da yukarıda olur.
      let cs = 0, sn = 0;
      for (let f = 0; f < res.poses.length; f++) {
        const P = res.poses[f];
        if (!P || P.weak) continue;
        cs += best.frs[f].w * Math.cos(P.th);
        sn += best.frs[f].w * Math.sin(P.th);
      }
      let rot = cs || sn ? -Math.atan2(sn, cs) : 0;
      const turn = (ang) => {
        const c = Math.cos(ang), s = Math.sin(ang);
        for (const [u, p] of best.p) best.p.set(u, [c * p[0] - s * p[1], s * p[0] + c * p[1]]);
      };
      turn(rot);
      if (opts.joint !== false && nodes.length >= 3) {
        const th0 = res.poses.map((P) => (P ? P.th + rot : 0));
        const jr = jointRefine(best.frs, offsets, best.p, th0, 0.8 * readRadius, Math.round(iterations * 20));
        turn(-jr.meanTh);
      }
      let mx = 0, my = 0;
      for (const u of nodes) { const p = best.p.get(u); mx += p[0]; my += p[1]; }
      mx /= nodes.length; my /= nodes.length;
      const c = 1, s = 0;
      let minX = Infinity, maxX = -Infinity;
      const local = new Map();
      for (const u of nodes) {
        const p = best.p.get(u);
        const dx = p[0] - mx, dy = p[1] - my;
        const q = [c * dx - s * dy, s * dx + c * dy];
        local.set(u, q);
        minX = Math.min(minX, q[0]); maxX = Math.max(maxX, q[0]);
      }
      for (const [u, q] of local) finalPos.set(u, [q[0] - minX + offsetX, q[1]]);
      offsetX += (maxX - minX) + 4 * readRadius;
    }

    const tags = firstSeen.map((uid, i) => ({
      no: i + 1,
      uid,
      x: finalPos.get(uid)[0],
      y: finalPos.get(uid)[1],
      obs: obs.get(uid),
      part: components.findIndex((c) => c.includes(uid)) + 1,
    }));
    return {
      tags, components: components.length, rms: rmsN ? rmsSum / rmsN : 0,
      frames: frames.length, scaleCorrection: scales[0] ? 1 / scales[0] : 1,
    };
  }

  /*
   * Izgara yerleşimi: konum tahminlerini üst üste binmeyen (satır, sütun)
   * hücrelerine oturtur. Sadece sağ/sol ve yukarı/aşağı sırası korunur.
   * angle: haritanın ekrandaki dönüşü (radyan). Satır 1 = en üst.
   */
  function toGrid(tags, angle) {
    const n = tags.length;
    if (!n) return { cells: [], rows: 0, cols: 0 };
    const c = Math.cos(angle || 0), s = Math.sin(angle || 0);
    const P = tags.map((t) => [c * t.x - s * t.y, s * t.x + c * t.y]);

    // Hücre boyutu: en yakın komşu vektörlerinden (yatay ve dikey ayrı)
    const dxs = [], dys = [], all = [];
    for (let i = 0; i < n; i++) {
      let best = null, bd = Infinity;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const d = Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1]);
        if (d < bd) { bd = d; best = j; }
      }
      if (best === null) continue;
      all.push(bd);
      const dx = Math.abs(P[i][0] - P[best][0]), dy = Math.abs(P[i][1] - P[best][1]);
      (dx >= dy ? dxs : dys).push(dx >= dy ? dx : dy);
    }
    const q = (a, f) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length * f)] : 0);
    const typical = q(all, 0.6) || 1;
    // Çakışık (hep birlikte okunmuş) taglar çok küçük mesafe verir; onları sayma
    const fx = dxs.filter((d) => d > 0.4 * typical), fy = dys.filter((d) => d > 0.4 * typical);
    const cellX = q(fx, 0.5) || typical;
    const cellY = q(fy, 0.5) || typical;

    // Güvenilirliği yüksek (çok okunmuş) taglar önce yerini alır
    const order = tags.map((t, i) => i).sort((a, b) => tags[b].obs - tags[a].obs);
    const used = new Map();
    const cellOf = new Array(n);
    for (const i of order) {
      const gx = P[i][0] / cellX, gy = P[i][1] / cellY;
      const rx = Math.round(gx), ry = Math.round(gy);
      let best = null, bd = Infinity;
      for (let k = 0; best === null || k <= 2; k++) {
        for (let yy = ry - k; yy <= ry + k; yy++)
          for (let xx = rx - k; xx <= rx + k; xx++) {
            if (Math.max(Math.abs(xx - rx), Math.abs(yy - ry)) !== k) continue;
            if (used.has(xx + ',' + yy)) continue;
            const d = (xx - gx) ** 2 + (yy - gy) ** 2;
            if (d < bd) { bd = d; best = [xx, yy]; }
          }
        if (k > 50) break;
      }
      used.set(best[0] + ',' + best[1], i);
      cellOf[i] = best;
    }

    // Tamamen boş satır/sütunları at
    const xsU = [...new Set(cellOf.map((p) => p[0]))].sort((a, b) => a - b);
    const ysU = [...new Set(cellOf.map((p) => p[1]))].sort((a, b) => a - b);
    const xi = new Map(xsU.map((v, i) => [v, i + 1]));
    const yi = new Map(ysU.map((v, i) => [v, i + 1]));
    const cells = tags.map((t, i) => ({ ...t, col: xi.get(cellOf[i][0]), row: yi.get(cellOf[i][1]) }));
    return { cells, rows: ysU.length, cols: xsU.length };
  }

  /*
   * Petek (bal peteği) yerleşimi: yuvarlak taglar birbirine değecek şekilde
   * dizildiğinde satırlar yarım tag kaydırmalıdır; dikdörtgen ızgara (toGrid)
   * bu düzende satırları böler. Burada konumlara bir altıgen kafes oturtulur:
   * tag aralığı, eğim ve satır yüksekliği taranır, her tag en yakın boş düğüme
   * atanır. Her parça ayrı oturtulur, parçalar yan yana dizilir.
   *   opts.pitch: tag çapı biliniyorsa (harita birimi) aralık onun ±%15'inde aranır.
   * Dönüş: { cells: [{...tag, row, col, hx}], rows, cols, halfCols, hex: true, pitch }
   *   row 1 = en üst; col = satır içindeki sıra; hx = yarım adım cinsinden yatay konum.
   */
  function hexFit(tags, P, opts) {
    const n = tags.length;
    if (n < 4) {
      const o = P.map((p, i) => i).sort((a, b) => P[a][0] - P[b][0]);
      const node = new Array(n);
      o.forEach((i, k) => { node[i] = [0, k]; });
      return { node, par: 0, a: 0 };
    }
    const nn = P.map((p, i) => {
      let b = Infinity;
      for (let j = 0; j < n; j++) if (j !== i) b = Math.min(b, Math.hypot(p[0] - P[j][0], p[1] - P[j][1]));
      return b;
    }).sort((a, b) => a - b);
    const med = nn[Math.floor(n / 2)] || 1;
    // Tek sıra (şerit): noktalar bir doğru üzerindeyse kafes aranmaz, doğru boyunca sıralanır
    {
      let mx = 0, my = 0;
      for (const p of P) { mx += p[0]; my += p[1]; }
      mx /= n; my /= n;
      let sxx = 0, sxy = 0, syy = 0;
      for (const p of P) { sxx += (p[0] - mx) ** 2; sxy += (p[0] - mx) * (p[1] - my); syy += (p[1] - my) ** 2; }
      const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      const c = Math.cos(ang), s = Math.sin(ang);
      const minor = Math.sqrt(P.reduce((e, p) => e + (-s * (p[0] - mx) + c * (p[1] - my)) ** 2, 0) / n);
      if (minor < 0.3 * med && Math.abs(ang) < Math.PI / 4) {
        const o = P.map((p, i) => i).sort((a, b) => (c * P[a][0] + s * P[a][1]) - (c * P[b][0] + s * P[b][1]));
        const node = new Array(n);
        o.forEach((i, k) => { node[i] = [0, k]; });
        return { node, par: 0, a: med };
      }
    }
    const pitches = [];
    if (opts.pitch > 0) for (let k = 0.85; k <= 1.151; k += 0.025) pitches.push(opts.pitch * k);
    else for (let k = 0.8; k <= 2.6; k *= 1.04) pitches.push(med * k);
    const squash = [0.85, 0.925, 1, 1.075, 1.15];
    const TWO_PI = 2 * Math.PI;
    const mod2 = (v) => ((v % 2) + 2) % 2;
    const order = tags.map((t, i) => i).sort((a, b) => (tags[b].obs || 0) - (tags[a].obs || 0));
    const Q = P.map(() => [0, 0]);
    const rows = new Int32Array(n);

    // Hızlı ön puan: düğümlere uzaklık (atama yok). Küçük aralıklar a² ile bölündüğü için kazanamaz.
    const quick = (tilt, a, h) => {
      const c = Math.cos(-tilt), s = Math.sin(-tilt);
      let sc = 0, ss = 0;
      for (let i = 0; i < n; i++) {
        Q[i][0] = c * P[i][0] - s * P[i][1]; Q[i][1] = s * P[i][0] + c * P[i][1];
        const ph = TWO_PI * Q[i][1] / h; sc += Math.cos(ph); ss += Math.sin(ph);
      }
      const oy = Math.atan2(ss, sc) / TWO_PI;
      for (let i = 0; i < n; i++) rows[i] = Math.round(Q[i][1] / h - oy);
      let best = null;
      for (let par = 0; par < 2; par++) {
        sc = 0; ss = 0;
        for (let i = 0; i < n; i++) { const ph = TWO_PI * (Q[i][0] / a - 0.5 * mod2(rows[i] + par)); sc += Math.cos(ph); ss += Math.sin(ph); }
        const ox = Math.atan2(ss, sc) / TWO_PI;
        let e = 0;
        for (let i = 0; i < n; i++) {
          const gx = Q[i][0] / a - 0.5 * mod2(rows[i] + par) - ox;
          const dx = (gx - Math.round(gx)) * a, dy = (Q[i][1] / h - oy - rows[i]) * h;
          e += dx * dx + dy * dy;
        }
        if (!best || e < best.e) best = { e, par, ox, oy };
      }
      return best;
    };
    const full = (tilt, a, h) => {
      const q = quick(tilt, a, h);
      const used = new Set(), node = new Array(n);
      let moved = 0, e2 = 0;
      const key = (r, k) => (r + 4096) * 16384 + (k + 8192);
      for (const i of order) {
        const gy = Q[i][1] / h - q.oy, r0 = Math.round(gy);
        let bn = null, bd = Infinity;
        for (let rad = 2; !bn && rad <= 32; rad *= 2) {
          for (let r = r0 - rad; r <= r0 + rad; r++) {
            const gx = Q[i][0] / a - 0.5 * mod2(r + q.par) - q.ox, k0 = Math.round(gx);
            for (let k = k0 - rad; k <= k0 + rad; k++) {
              if (used.has(key(r, k))) continue;
              const d = ((k - gx) * a) ** 2 + ((r - gy) * h) ** 2;
              if (d < bd) { bd = d; bn = [r, k]; }
            }
          }
        }
        used.add(key(bn[0], bn[1])); node[i] = bn; e2 += bd;
        if (bn[0] !== r0 || bn[1] !== Math.round(Q[i][0] / a - 0.5 * mod2(r0 + q.par) - q.ox)) moved++;
      }
      const span = new Map();
      for (const [r, k] of node) {
        const sp = span.get(r) || [k, k, 0];
        sp[0] = Math.min(sp[0], k); sp[1] = Math.max(sp[1], k); sp[2]++;
        span.set(r, sp);
      }
      let holes = 0, slots = 0;
      for (const sp of span.values()) { slots += sp[1] - sp[0] + 1; holes += sp[1] - sp[0] + 1 - sp[2]; }
      // Satırlar çoğunlukla ekran yatayına yakındır: eşit uyumda az eğimli kafes seçilir
      const score = e2 / n / (a * a) + 0.35 * (holes / slots) + 0.25 * (moved / n)
        + 0.02 * Math.abs(Math.log(h / (a * 0.866))) + 0.08 * Math.abs(tilt) / (Math.PI / 6);
      return { score, node, par: q.par, a, h, tilt, ox: q.ox, oy: q.oy };
    };
    /*
     * Gevşetme: tek, katı bir kafes büyük haritadaki yerel sapmalara uymaz (az okunan satır
     * komşusuna doğru kayar, ölçek satırdan satıra biraz değişir). Her satırın gerçek
     * doğrusu (y = c + m·x) ve satır içi adımı (x = p·k + q) o satıra atanmış taglardan
     * çıkarılır; taglar bu yerel düğümlere yeniden atanır. Birkaç tur yeter.
     */
    const relax = (fit) => {
      const c = Math.cos(-fit.tilt), s = Math.sin(-fit.tilt);
      const R = P.map((p) => [c * p[0] - s * p[1], s * p[0] + c * p[1]]);
      const { a, h, par, ox, oy } = fit;
      const key = (r, k) => (r + 4096) * 16384 + (k + 8192);
      for (let round = 0; round < 6; round++) {
        const byRow = new Map();
        fit.node.forEach(([r, k], i) => { if (!byRow.has(r)) byRow.set(r, []); byRow.get(r).push([k, i]); });
        const model = new Map();
        for (const [r, list] of byRow) {
          const m = list.length;
          let sk = 0, sx = 0, sy = 0;
          for (const [k, i] of list) { sk += k; sx += R[i][0]; sy += R[i][1]; }
          sk /= m; sx /= m; sy /= m;
          let skk = 0, skx = 0, sxx = 0, sxy = 0;
          for (const [k, i] of list) {
            skk += (k - sk) ** 2; skx += (k - sk) * (R[i][0] - sx);
            sxx += (R[i][0] - sx) ** 2; sxy += (R[i][0] - sx) * (R[i][1] - sy);
          }
          // adım ve eğim az tagla güvenilmez: genel kafes değerine doğru çekilir
          const wgt = Math.max(0, Math.min(1, (m - 2) / 6));
          const pch = skk > 0 ? wgt * (skx / skk) + (1 - wgt) * a : a;
          const slope = sxx > 0 ? wgt * (sxy / sxx) : 0;
          model.set(r, { p: pch, q: sx - pch * sk, c0: sy - slope * sx, m: slope });
        }
        const nodePos = (r, k) => {
          const md = model.get(r);
          if (md) { const x = md.p * k + md.q; return [x, md.c0 + md.m * x]; }
          return [(k + 0.5 * mod2(r + par) + ox) * a, (r + oy) * h];
        };
        const used = new Set(), node = new Array(n);
        let changed = 0;
        for (const i of order) {
          const [r0, k0] = fit.node[i];
          let bn = null, bd = Infinity;
          for (let r = r0 - 2; r <= r0 + 2; r++)
            for (let k = k0 - 3; k <= k0 + 3; k++) {
              if (used.has(key(r, k))) continue;
              const q = nodePos(r, k);
              const d = (q[0] - R[i][0]) ** 2 + (q[1] - R[i][1]) ** 2;
              if (d < bd) { bd = d; bn = [r, k]; }
            }
          if (!bn) bn = [r0, k0];
          used.add(key(bn[0], bn[1])); node[i] = bn;
          if (bn[0] !== r0 || bn[1] !== k0) changed++;
        }
        fit.node = node;
        if (!changed) break;
      }
      /*
       * Kenar satırı içeri katlama. Bir ara satır yalnızca komşu satırın üstünden geçen
       * okuyucularla okunduysa, veride o satırın komşunun hangi yanında olduğu bilgisi yoktur;
       * taglar komşu satırla aynı hizada görünür ve dolu düğümlerden rastgele bir yana itilir.
       * En dış satırdaki bir tag komşu satırın doğrusuna yarım satırdan yakınsa (ayrı satır
       * olduğuna dair dikey kanıt yok) ve iki satır içerideki eş düğümü boşsa oraya alınır.
       */
      for (const dir of [-1, 1]) {
        const rs = fit.node.map((p) => p[0]);
        const edge = dir < 0 ? Math.min(...rs) : Math.max(...rs);
        const adj = edge - dir, target = edge - 2 * dir;
        const adjIdx = [];
        fit.node.forEach(([r], i) => { if (r === adj) adjIdx.push(i); });
        if (adjIdx.length < 2) continue;
        let sx = 0, sy = 0;
        for (const i of adjIdx) { sx += R[i][0]; sy += R[i][1]; }
        sx /= adjIdx.length; sy /= adjIdx.length;
        let sxx = 0, sxy = 0;
        for (const i of adjIdx) { sxx += (R[i][0] - sx) ** 2; sxy += (R[i][0] - sx) * (R[i][1] - sy); }
        const m = sxx > 0 && adjIdx.length >= 4 ? sxy / sxx : 0;
        const taken = new Set(fit.node.map(([r, k]) => key(r, k)));
        fit.node.forEach(([r, k], i) => {
          if (r !== edge) return;
          const dy = Math.abs(R[i][1] - (sy + m * (R[i][0] - sx)));
          if (dy < 0.5 * h && !taken.has(key(target, k))) {
            taken.delete(key(r, k)); taken.add(key(target, k));
            fit.node[i] = [target, k];
          }
        });
      }
    };

    // Altıgen kafesin üç ekseni 60° arayla: ±30° eğim her yönü kapsar
    const cand = [];
    for (let d = -30; d <= 30; d += 1.5) {
      const tilt = d * Math.PI / 180;
      for (const a of pitches) for (const k of squash) {
        const h = a * 0.866 * k;
        cand.push([quick(tilt, a, h).e / n / (a * a) + 0.002 * Math.abs(d) / 30, tilt, a, h]);
      }
    }
    cand.sort((p, q) => p[0] - q[0]);
    let best = null;
    for (const [, tilt, a, h] of cand.slice(0, 40)) {
      const f = full(tilt, a, h);
      if (!best || f.score < best.score) best = f;
    }
    relax(best);
    return best;
  }

  function toHex(tags, angle, opts) {
    opts = opts || {};
    if (!tags.length) return { cells: [], rows: 0, cols: 0, halfCols: 0, hex: true };
    const c0 = Math.cos(angle || 0), s0 = Math.sin(angle || 0);
    const mod2 = (v) => ((v % 2) + 2) % 2;
    const parts = [...new Set(tags.map((t) => t.part || 1))].sort((a, b) => a - b);
    const cells = new Array(tags.length);
    let hxOff = 0, rowsMax = 0, colsMax = 0, pitch = 0;
    for (const part of parts) {
      const idx = tags.map((t, i) => i).filter((i) => (tags[i].part || 1) === part);
      const sub = idx.map((i) => tags[i]);
      const P = sub.map((t) => [c0 * t.x - s0 * t.y, s0 * t.x + c0 * t.y]);
      const fit = hexFit(sub, P, opts);
      if (!pitch && fit.a) pitch = fit.a;
      const rMin = Math.min(...fit.node.map((p) => p[0])), rMax = Math.max(...fit.node.map((p) => p[0]));
      const hx = fit.node.map(([r, k]) => 2 * k + mod2(r + fit.par));
      const hMin = Math.min(...hx), hMax = Math.max(...hx);
      const local = sub.map((t, j) => ({ ...t, row: fit.node[j][0] - rMin + 1, hx: hx[j] - hMin + hxOff }));
      for (let r = 1; r <= rMax - rMin + 1; r++) {
        const rowCells = local.filter((cl) => cl.row === r).sort((a, b) => a.hx - b.hx);
        rowCells.forEach((cl, k) => { cl.col = k + 1; });
        colsMax = Math.max(colsMax, rowCells.length);
      }
      local.forEach((cl, j) => { cells[idx[j]] = cl; });
      rowsMax = Math.max(rowsMax, rMax - rMin + 1);
      hxOff += hMax - hMin + 2 + 3;   // parçalar arası boşluk
    }
    return { cells, rows: rowsMax, cols: colsMax, halfCols: hxOff - 3, hex: true, pitch };
  }

  return { LAYOUTS, CORNERS, toGrid, toHex, _jointRefine: jointRefine, gridDim, isGridLayout, isCornerLayout, layoutCells, readerOffsets, parseFrameLine, parseStatusLine, buildMap, _refine: refine, _prepareFrames: prepareFrames };
});
