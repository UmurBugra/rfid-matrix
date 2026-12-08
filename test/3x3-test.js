// 3x3 (9 okuyucu) tarayıcı testi: node test/3x3-test.js
const M = require('../web/mapper.js'); const Sim = require('../web/sim.js');

// Düzen: üstten bakınca 1 2 3 / 4 5 6 / 7 8 9
const cells = M.layoutCells('123456789');
console.log('123456789 hucreleri [sutun,satir]:', JSON.stringify(cells));
const off = M.readerOffsets('123456789', 2, 2);
console.log('okuyucu konumlari:', JSON.stringify(off));
console.assert(off.length === 9 && off[4][0] === 0 && off[4][1] === 0, 'okuyucu 5 merkezde olmali');
console.assert(off[0][0] === -2 && off[0][1] === -2 && off[8][0] === 2 && off[8][1] === 2, 'kose konumlari');
console.assert(M.isGridLayout('123456789') && M.isGridLayout('3412'), 'gecerli duzenler');
console.assert(!M.isGridLayout('123456788') && !M.isGridLayout('12345') && !M.isGridLayout('1235'), 'gecersiz duzenler');

// Seri satiri: 9 alanli tur
const f = M.parseFrameLine('@F,1500,04A1B2C3D4E5F6,,,,04112233445566;04AABBCCDDEEFF,,,,04010203040506');
console.assert(f.r.length === 9 && f.r[4].length === 2 && f.r[8][0] === '04010203040506', '9 okuyuculu tur');
const st = M.parseStatusLine('@R,9,111101111');
console.assert(st.count === 9 && st.ok.length === 9 && st.ok[4] === false, 'durum satiri');

// Simulasyon: ayni yuzey 2x2 ve 3x3 tarayiciyla
for (const [name, layout] of [['2x2', '3412'], ['3x3', '123456789']]) {
  const o = M.readerOffsets(layout, 2, 2);
  for (const seed of [1, 2, 3]) {
    const sim = Sim.simulate({ offsets: o, readRadius: 0.75, seed });
    const t0 = Date.now();
    const res = M.buildMap(sim.frames, { offsets: o, readRadius: 1 });
    const ms = Date.now() - t0;
    // gercege hizala (donme + oteleme), hata olc
    const T = new Map(sim.tags.map((t) => [t.uid, t]));
    const n = res.tags.length;
    const mb = [res.tags.reduce((s, t) => s + t.x, 0) / n, res.tags.reduce((s, t) => s + t.y, 0) / n];
    const ma = [res.tags.reduce((s, t) => s + T.get(t.uid).x, 0) / n, res.tags.reduce((s, t) => s + T.get(t.uid).y, 0) / n];
    let dot = 0, cross = 0;
    for (const t of res.tags) { const g = T.get(t.uid); const bx = t.x - mb[0], by = t.y - mb[1], ax = g.x - ma[0], ay = g.y - ma[1]; dot += bx * ax + by * ay; cross += bx * ay - by * ax; }
    const th = Math.atan2(cross, dot), c = Math.cos(th), s = Math.sin(th);
    const err = res.tags.map((t) => { const g = T.get(t.uid); const bx = t.x - mb[0], by = t.y - mb[1]; return Math.hypot(c * bx - s * by - (g.x - ma[0]), s * bx + c * by - (g.y - ma[1])); }).sort((a, b) => a - b);
    console.log(`${name} seed ${seed}: ${n}/${sim.tags.length} tag, ${res.components} parca, ${ms} ms | hata medyan ${err[n >> 1].toFixed(2)} p95 ${err[Math.floor(n * 0.95)].toFixed(2)}`);
  }
}
