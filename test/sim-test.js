// Simülasyonla harita algoritmasını dener: node test/sim-test.js
const Mapper = require('../web/mapper.js');
const Sim = require('../web/sim.js');

function evaluate(truth, result) {
  const T = new Map(truth.map((t) => [t.uid, t]));
  const pairs = result.tags.filter((t) => T.has(t.uid)).map((t) => [T.get(t.uid), t]);
  const best = (mirror) => {
    const A = pairs.map(([a]) => [a.x, a.y]);
    const B = pairs.map(([, b]) => [mirror ? -b.x : b.x, b.y]);
    const ma = A.reduce((s, p) => [s[0] + p[0], s[1] + p[1]], [0, 0]).map((v) => v / A.length);
    const mb = B.reduce((s, p) => [s[0] + p[0], s[1] + p[1]], [0, 0]).map((v) => v / B.length);
    let dot = 0, cross = 0;
    for (let i = 0; i < A.length; i++) {
      const bx = B[i][0] - mb[0], by = B[i][1] - mb[1];
      const ax = A[i][0] - ma[0], ay = A[i][1] - ma[1];
      dot += bx * ax + by * ay; cross += bx * ay - by * ax;
    }
    const th = Math.atan2(cross, dot), c = Math.cos(th), s = Math.sin(th);
    const err = A.map((a, i) => {
      const bx = B[i][0] - mb[0], by = B[i][1] - mb[1];
      return Math.hypot(c * bx - s * by - (a[0] - ma[0]), s * bx + c * by - (a[1] - ma[1]));
    });
    err.sort((x, y) => x - y);
    return {
      rms: Math.sqrt(err.reduce((s, e) => s + e * e, 0) / err.length),
      median: err[Math.floor(err.length / 2)],
      p95: err[Math.floor(err.length * 0.95)],
    };
  };
  // Komşuluk doğruluğu: her tagın gerçek en yakın 6 komşusundan kaçı haritada da ilk 6'da
  const knn = (pts, i, k) => pts.map((p, j) => [j, Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1])])
    .filter(([j]) => j !== i).sort((a, b) => a[1] - b[1]).slice(0, k).map(([j]) => j);
  const A = pairs.map(([a]) => [a.x, a.y]), B = pairs.map(([, b]) => [b.x, b.y]);
  let hit = 0, tot = 0;
  for (let i = 0; i < A.length; i++) {
    const ka = new Set(knn(A, i, 6));
    for (const j of knn(B, i, 6)) { if (ka.has(j)) hit++; tot++; }
  }
  return { normal: best(false), mirrored: best(true), knn: hit / tot, found: pairs.length };
}

const spacing = Number(process.argv[2] || 2);
const readRadius = Number(process.argv[3] || 0.75);
const offsets = Mapper.readerOffsets('z', spacing, spacing);
for (const seed of [1, 2, 3]) {
  const sim = Sim.simulate({ offsets, readRadius, seed });
  const t0 = Date.now();
  const res = Mapper.buildMap(sim.frames, { offsets, readRadius });
  const ms = Date.now() - t0;
  const ev = evaluate(sim.tags, res);
  console.log(
    `seed ${seed}: ${ev.found}/${sim.tags.length} tag, ${sim.frames.length} tur -> ${res.frames} birlesik, ` +
    `${res.components} parca, ${ms} ms | hata(cm) medyan ${ev.normal.median.toFixed(2)} ` +
    `p95 ${ev.normal.p95.toFixed(2)} rms ${ev.normal.rms.toFixed(2)} | aynali rms ${ev.mirrored.rms.toFixed(2)} | ` +
    `komsuluk %${(ev.knn * 100).toFixed(0)}`
  );
}
