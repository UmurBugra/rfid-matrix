// Yatay kaydirma testi: tarayici dik tutulup yatay kaydiriliyor -> harita yatay olmali
const M = require('../web/mapper.js'); const Sim = require('../web/sim.js');
const off = M.readerOffsets('3412', 2, 2);
for (const [name, cols, rows] of [['yatay serit', 30, 4], ['dikey serit', 4, 30], ['genis alan', 15, 16]]) {
  const sim = Sim.simulate({ offsets: off, readRadius: 0.75, seed: 5, cols, rows, wobbleDeg: 15, fixedHeading: true });
  // simulasyondaki taramayi tarayici hep dik (aci ~0) olacak sekilde yeniden uret
  const res = M.buildMap(sim.frames, { offsets: off, readRadius: 1 });
  const g = M.toGrid(res.tags, 0);
  // gercekteki sol-sag / ust-alt yonleri haritada korunmus mu (rotasyonsuz)?
  const T = new Map(sim.tags.map(t => [t.uid, t]));
  let ok = 0, tot = 0;
  for (const a of g.cells) for (const b of g.cells) {
    const A = T.get(a.uid), B = T.get(b.uid);
    if (Math.abs(B.x - A.x) > 3) { tot++; if (Math.sign(b.col - a.col) === Math.sign(B.x - A.x)) ok++; }
    if (Math.abs(B.y - A.y) > 3) { tot++; if (Math.sign(b.row - a.row) === Math.sign(B.y - A.y)) ok++; }
  }
  console.log(`${name}: gercek ${cols}x${rows}, harita ${g.cols} sutun x ${g.rows} satir, dondurmeden yon dogrulugu %${(100*ok/tot).toFixed(1)}`);
}
