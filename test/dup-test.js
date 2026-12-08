const M = require('../web/mapper.js'); const Sim = require('../web/sim.js');
const lines = [
  '@F,0,04AAAAAAAAAAAA,04BBBBBBBBBBBB,04CCCCCCCCCCCC,04DDDDDDDDDDDD',
  '@F,80,04AAAAAAAAAAAA;04aaaaaaaaaaaa,04AAAAAAAAAAAA,04CCCCCCCCCCCC,04DDDDDDDDDDDD', // ayni tag iki okuyucuda + tekrar
  '@F,160,04BBBBBBBBBBBB,04EEEEEEEEEEEE,04DDDDDDDDDDDD,04FFFFFFFFFFFF',
  '@F,240,,,,',
  '@F,900,04AAAAAAAAAAAA,04BBBBBBBBBBBB,04CCCCCCCCCCCC,04DDDDDDDDDDDD', // ayni bolge tekrar taraniyor
];
let frames = lines.map(M.parseFrameLine);
const off = M.readerOffsets('3412', 2, 2);
let res = M.buildMap(frames, { offsets: off });
const uids = res.tags.map(t => t.uid);
console.log('elle test:', uids.length, 'tag, benzersiz:', new Set(uids).size, '->', uids.join(' '));
// Simulasyon: ayni alan 3 kez taraniyor
const sim = Sim.simulate({ offsets: off, readRadius: 0.75, seed: 4 });
res = M.buildMap([...sim.frames, ...sim.frames.map(f => ({...f, t: f.t + 1e6})), ...sim.frames.map(f => ({...f, t: f.t + 2e6}))], { offsets: off });
console.log('3 kez taranan simulasyon:', res.tags.length, 'tag (gercek', sim.tags.length + '), benzersiz:', new Set(res.tags.map(t=>t.uid)).size);
console.log('3412 duzeni hucreleri:', JSON.stringify(M.layoutCells('3412')));
