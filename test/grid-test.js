const M = require('../web/mapper.js'); const Sim = require('../web/sim.js');
const off = M.readerOffsets('3412', 2, 2);
for (const seed of [1,2,3]) {
  const sim = Sim.simulate({ offsets: off, readRadius: 0.75, seed });
  const res = M.buildMap(sim.frames, { offsets: off, readRadius: 1 });
  const T = new Map(sim.tags.map(t => [t.uid, t]));
  // haritayi gercege hizala (yalniz donme) -> ayni yonde grid
  let dot=0, cross=0; const mx=res.tags.reduce((s,t)=>s+t.x,0)/res.tags.length, my=res.tags.reduce((s,t)=>s+t.y,0)/res.tags.length;
  const tx=sim.tags.reduce((s,t)=>s+t.x,0)/sim.tags.length, ty=sim.tags.reduce((s,t)=>s+t.y,0)/sim.tags.length;
  for (const t of res.tags) { const g=T.get(t.uid); const bx=t.x-mx, by=t.y-my, ax=g.x-tx, ay=g.y-ty; dot+=bx*ax+by*ay; cross+=bx*ay-by*ax; }
  const g = M.toGrid(res.tags, Math.atan2(cross, dot));
  const keys = new Set(g.cells.map(c => c.row + ',' + c.col));
  let ok=0, bad=0, same=0;
  const C = g.cells;
  for (let i=0;i<C.length;i++) for (let j=0;j<C.length;j++) { if (i===j) continue;
    const a=T.get(C[i].uid), b=T.get(C[j].uid); const dx=b.x-a.x, dy=b.y-a.y;
    if (Math.hypot(dx,dy) > 1.3) continue;            // sadece gercek komsular
    if (Math.abs(dx) > 0.7) { const dc=C[j].col-C[i].col; if (Math.sign(dc)===Math.sign(dx)) ok++; else if (dc===0) same++; else bad++; }
    if (Math.abs(dy) > 0.7) { const dr=C[j].row-C[i].row; if (Math.sign(dr)===Math.sign(dy)) ok++; else if (dr===0) same++; else bad++; }
  }
  console.log(`seed ${seed}: ${C.length} tag, ${g.rows}x${g.cols} izgara, ayni hucre: ${C.length-keys.size} | komsu yonleri dogru %${(100*ok/(ok+bad+same)).toFixed(1)}, ayni hizada %${(100*same/(ok+bad+same)).toFixed(1)}, ters %${(100*bad/(ok+bad+same)).toFixed(1)}`);
}
