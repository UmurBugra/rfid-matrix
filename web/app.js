'use strict';

const $ = (id) => document.getElementById(id);
// Okuyucu sayısı: 9 (3x3 tarayıcı). ESP32'den gelen veri 4 okuyuculuysa
// (eski 2x2 yazılım) ya da eski bir harita açılırsa otomatik 4'e geçer.
let READERS = 9;

const state = {
  port: null,
  reader: null,
  scanning: false,
  frames: [],          // kayıttaki ham turlar
  seen: new Set(),
  readerOk: null,
  startT: 0,
  firstFrameT: null,
  lastFrameT: null,
  map: null,
  mapSource: '',
  angle: 0,
  dirty: false,
  computing: false,
  screen: [],          // çizimdeki tag ekran konumları (fare ile seçim için)
};

// Haritadan toplu yazma: seçili taglar, taglara atanmış veri ve yazma durumu
const job = {
  sel: new Set(),       // haritada seçili UID'ler
  data: new Map(),      // uid -> { page, hex, text } yazılacak veri ya da { erase: true } silinecek
  done: new Map(),      // uid -> 'ok' | 'err'
  retryAt: new Map(),   // uid -> başarısız denemeden sonra bekleme süresi
  active: false,
  drag: null,           // haritada kutu seçimi
};
// Bölgeler: şablondan gelen ve elle düzeltilen bölge atamaları
const reg = {
  base: new Map(),      // uid -> bölge adı: "Bölgeleri belirle" ile şablondan gelen
  fix: new Map(),       // uid -> bölge adı: elle taşınan taglar
  of: new Map(),        // uid -> bölge adı: geçerli sonuç (base + fix)
  tpl: null,            // etkin şablon (Regions.TEMPLATES içinden)
  key: '',              // etkin şablonun adı ('on' / 'sirt')
  chipKey: '',
  autoText: '',         // veri kutusuna bölge adı olarak yazılan son değer
};
// Elle taşınan taglar. Yalnızca çizim katmanıdır: harita hesabına (Mapper) ve
// ham tarama verisine dokunmaz. Her kayıt, tagın hesaplanan hücresinden ne kadar
// kaydırıldığını tutar; aynı veriden harita yeniden hesaplanınca yerinde kalır.
const moves = {
  on: false,            // "Tag taşı" kipi
  by: new Map(),        // uid -> { dr, dh }: satır ve yarım tag cinsinden kayma
  cache: null,
};
const JOB_PENDING = '#a855f7';
const JOB_ERASE = '#ec4899';

// ---------------------------------------------------------------------
// Ayarlar
// ---------------------------------------------------------------------

// Okuyucu düzeni: üstten bakınca okuyucu numaraları, soldan sağa ve yukarıdan
// aşağı. 3x3 için 9 hane ("123456789"), eski 2x2 için 4 hane ("3412").
const DEFAULT_LAYOUTS = { 4: '3412', 9: '123456789' };

function savedLayout(count) {
  try {
    const s = localStorage.getItem('yelek.layout.' + count)
      || (count === 4 ? localStorage.getItem('yelek.layout') : null);
    if (Mapper.isGridLayout(s) && s.length === count) return s;
  } catch (e) { /* tarayıcı depolaması kapalı olabilir */ }
  return DEFAULT_LAYOUTS[count];
}
let layout = savedLayout(READERS);

// Eski dosyalardaki adlandırılmış 2x2 düzenleri ("z", "saat", "n") hane dizisine çevirir
function toGridLayout(l) {
  if (Mapper.isGridLayout(l)) return l;
  const cells = Mapper.layoutCells(l);
  return Mapper.CORNERS.map(([c, r]) => String(cells.findIndex(([cc, rr]) => cc === c && rr === r) + 1)).join('');
}

function layoutSelects() {
  return [...$('layoutGrid').children];
}

// Düzen seçim kutularını geçerli okuyucu sayısına göre (3x3 ya da 2x2) kurar
function buildLayoutUI() {
  const box = $('layoutGrid');
  const dim = Mapper.gridDim(layout);
  box.innerHTML = '';
  box.style.gridTemplateColumns = `repeat(${dim}, 64px)`;
  for (let p = 0; p < layout.length; p++) {
    const sel = document.createElement('select');
    sel.title = `${Math.floor(p / dim) + 1}. sıra, ${(p % dim) + 1}. sütun`;
    for (let n = 1; n <= layout.length; n++) {
      const o = document.createElement('option');
      o.value = o.textContent = String(n);
      sel.appendChild(o);
    }
    sel.value = layout[p];
    sel.onchange = onLayoutChange;
    box.appendChild(sel);
  }
  $('layoutWarn').style.display = 'none';
}

function onLayoutChange() {
  const l = layoutSelects().map((sel) => sel.value).join('');
  const ok = Mapper.isGridLayout(l);
  $('layoutWarn').style.display = ok ? 'none' : 'block';
  if (!ok) return;
  layout = l;
  try { localStorage.setItem('yelek.layout.' + l.length, l); } catch (e) { /* yok say */ }
  renderReaders(null);
  // Düzen sonradan düzeltilirse mevcut taramadan harita yeniden hesaplanır
  if (!state.scanning && framesMatchLayout()) compute(120, 'yeniden');
}

// Düzeni (ve onunla birlikte okuyucu sayısını) değiştirir
function setLayout(l) {
  layout = l;
  READERS = l.length;
  buildLayoutUI();
  $('readers').innerHTML = '';
  renderReaders(null);
}

// Gelen veri farklı sayıda okuyucu içeriyorsa (4 <-> 9) arayüzü ona uydurur
function setReaderCount(n) {
  if (n === READERS) return true;
  if (!DEFAULT_LAYOUTS[n]) return false;
  setLayout(savedLayout(n));
  log(`Okuyucu sayısı ${n} olarak algılandı (${Mapper.gridDim(layout)}x${Mapper.gridDim(layout)} düzen).`);
  if (state.scanning && state.frames.length) {
    state.frames = [];
    state.seen = new Set();
    state.firstFrameT = null;
    log('Okuyucu sayısı değişti: tarama verisi sıfırlandı.');
  }
  return true;
}

// Kayıttaki turlar geçerli düzenle aynı sayıda okuyucudan mı geliyor?
function framesMatchLayout() {
  return state.frames.length > 0 && state.frames[0].r.length === READERS;
}

function settings() {
  const sx = Number($('spX').value) || 45;
  const sy = Number($('spY').value) || 51;
  // Okuma mesafesi kullanıcıdan istenmez; algoritma için okuyucu aralığının yarısı yeterli
  return { layout, sx, sy, readRadius: 0.5 * Math.min(sx, sy), offsets: Mapper.readerOffsets(layout, sx, sy) };
}

function log(msg) {
  const el = $('log');
  const t = new Date().toLocaleTimeString('tr-TR');
  el.textContent = `${t}  ${msg}\n` + el.textContent;
}

// ---------------------------------------------------------------------
// Canlı okuyucu kutuları
// ---------------------------------------------------------------------

// Tam UID gösterilir: aynı seriden taglarda UID'nin sonu aynıdır, ayırt eden baytlar baştadır.
// Tag haritadaysa harita numarası da yazılır.
function uidLabel(u) {
  const m = state.map;
  if (m && m.tags && (!state.noOf || state.noOf.map !== m)) {
    state.noOf = { map: m, no: new Map(m.tags.map((t) => [t.uid, t.no])) };
  }
  const no = m && state.noOf ? state.noOf.no.get(u) : undefined;
  return (no !== undefined ? `<span class="tagno">#${no}</span> ` : '') + u;
}

function renderReaders(frame) {
  const cells = Mapper.layoutCells(layout);
  const box = $('readers');
  box.style.gridTemplateColumns = `repeat(${Mapper.gridDim(layout)}, 1fr)`;
  if (box.children.length !== READERS) {
    box.innerHTML = '';
    for (let i = 0; i < READERS; i++) {
      const d = document.createElement('div');
      d.className = 'reader';
      box.appendChild(d);
    }
  }
  // Kutuları tarayıcı üzerindeki fiziksel yerlerine göre diz
  for (let i = 0; i < READERS; i++) {
    const d = box.children[i];
    const [c, r] = cells[i];
    d.style.gridColumn = String(c + 1);
    d.style.gridRow = String(r + 1);
    const ok = !state.readerOk || state.readerOk[i];
    const list = frame ? frame.r[i] || [] : [];
    d.className = 'reader' + (list.length ? ' active' : '') + (ok ? '' : ' off');
    d.innerHTML = `<b>Okuyucu ${i + 1}${ok ? '' : ' (cevap yok)'}</b>` +
      (list.length ? list.map(uidLabel).join('<br>') : '<span style="opacity:.5">—</span>');
  }
}
buildLayoutUI();
renderReaders(null);

// ---------------------------------------------------------------------
// Seri port (Web Serial)
// ---------------------------------------------------------------------

function setConn(on) {
  $('connDot').classList.toggle('on', on);
  $('connText').textContent = on ? 'Bağlı' : 'Bağlı değil';
  $('btnConnect').textContent = on ? 'Bağlantıyı kes' : "ESP32'ye bağlan";
  $('btnStart').disabled = !on || state.scanning;
  for (const id of ['devPrint', 'devLock', 'devReset']) $(id).disabled = !on;
  memButtons();
  if (!on && state.scanning) stopScan();
}

// ---------------------------------------------------------------------
// Kart üstü harita: monitördeki tuş komutları ve kartın yazdığı metin
// ---------------------------------------------------------------------

// Karta tek tuş gönderir (h = haritayı yaz, k = referans olarak kilitle, s = sıfırla)
async function sendKey(ch) {
  if (!state.port || !state.port.writable) return;
  const w = state.port.writable.getWriter();
  try {
    await w.write(new TextEncoder().encode(ch));
  } catch (e) {
    log('Komut gönderilemedi: ' + e.message);
  } finally {
    w.releaseLock();
  }
}

// Kartın '@' ile başlamayan satırları (canlı durum, olaylar, tag haritası)
const devLines = [];
let devDirty = false;
function devLine(line) {
  devLines.push(line);
  if (devLines.length > 600) devLines.splice(0, devLines.length - 600);
  if (devDirty) return;
  devDirty = true;
  requestAnimationFrame(() => {
    devDirty = false;
    const el = $('devOut');
    const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
    el.textContent = devLines.join('\n');
    if (stick) el.scrollTop = el.scrollHeight;
  });
}

async function connect() {
  if (state.port) { await disconnect(); return; }
  if (!('serial' in navigator)) {
    alert('Bu tarayıcı Web Serial desteklemiyor. Microsoft Edge veya Google Chrome kullanın.');
    return;
  }
  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    // DTR/RTS bırakılmazsa ESP32 resette kalabilir
    try { await port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch (e) { /* yok say */ }
    state.port = port;
    setConn(true);
    log('ESP32 bağlandı.');
    readLoop(port);
  } catch (e) {
    if (e.name !== 'NotFoundError') log('Bağlantı hatası: ' + e.message + ' (Port başka programda açık olabilir: idf.py monitor vb.)');
  }
}

async function disconnect() {
  if (state.reader) {
    try { await state.reader.cancel(); } catch (e) { /* yok say */ }
  }
}

async function readLoop(port) {
  const decoder = new TextDecoderStream();
  const piped = port.readable.pipeTo(decoder.writable).catch(() => {});
  const reader = decoder.readable.getReader();
  state.reader = reader;
  let buf = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
  } catch (e) {
    log('Seri port okunamadı: ' + e.message);
  } finally {
    reader.releaseLock();
  }
  await piped;
  try { await port.close(); } catch (e) { /* yok say */ }
  state.port = null;
  state.reader = null;
  setConn(false);
  log('Bağlantı kapandı.');
}

let lineCount = 0;
function handleLine(line) {
  lineCount++;
  if (lineCount === 1) log('ESP32\'den veri geliyor.');
  $('stLines').textContent = lineCount;
  if (!line.startsWith('@')) { devLine(line.replace(/\r$/, '')); return; }
  if (memLine(line)) return;
  const st = Mapper.parseStatusLine(line);
  if (st) {
    if (!setReaderCount(st.count)) {
      if (state.badCount !== st.count) log(`Desteklenmeyen okuyucu sayısı: ${st.count} (4 ya da 9 olmalı).`);
      state.badCount = st.count;
      return;
    }
    const changed = JSON.stringify(st.ok) !== JSON.stringify(state.readerOk);
    state.readerOk = st.ok;
    if (changed) {
      renderReaders(null);
      const bad = st.ok.map((ok, i) => (ok ? null : i + 1)).filter(Boolean);
      log(bad.length ? `Cevap vermeyen okuyucu: ${bad.join(', ')}` : `${st.count} okuyucu hazır.`);
    }
    return;
  }
  const f = Mapper.parseFrameLine(line);
  if (!f) return;
  if (!setReaderCount(f.r.length)) return;
  renderReaders(f);
  memSeen(f);
  jobTick(f);
  if (!state.scanning) return;
  state.frames.push(f);
  if (state.firstFrameT === null) state.firstFrameT = f.t;
  state.lastFrameT = f.t;
  for (const list of f.r) for (const u of list) state.seen.add(u);
  state.dirty = true;
}

// ---------------------------------------------------------------------
// Tag verisi: belleği okuma ve yazma (MIFARE Ultralight / NTAG21x)
// Kart komutları: @D,<okuyucu>,<uid>   @W,<okuyucu>,<uid>,<sayfa>,<8 hex>   @X,<okuyucu>,<uid>
// ---------------------------------------------------------------------

const mem = {
  seen: new Map(),   // uid -> { reader, t }: okuyucuların son gördüğü taglar
  listKey: '',
  pending: null,     // karttan cevabı beklenen komut
  building: null,    // gelmekte olan bellek dökümü
  dump: null,        // son okunan bellek
  busy: false,
};

const hex2 = (b) => b.toString(16).toUpperCase().padStart(2, '0');
const toHex = (bytes) => Array.from(bytes, hex2).join('');

function memSeen(frame) {
  const now = Date.now();
  frame.r.forEach((list, i) => { for (const u of list) mem.seen.set(u, { reader: i + 1, t: now }); });
}

function memSelected() {
  const v = $('memTag').value;
  if (!v) return null;
  const [reader, uid] = v.split('|');
  return { reader: Number(reader), uid };
}

function memButtons() {
  const on = !!(state.port && state.port.writable) && !!memSelected() && !mem.busy;
  $('memRead').disabled = !on;
  $('memWrite').disabled = !on;
  $('memErase').disabled = !on;
  jobRender();
}

// Listeyi yenile: son 3 saniyede görülen taglar
function memRefreshList() {
  const now = Date.now();
  for (const [u, s] of mem.seen) if (now - s.t > 3000) mem.seen.delete(u);
  const items = [...mem.seen].sort((a, b) => a[1].reader - b[1].reader || (a[0] < b[0] ? -1 : 1));
  const key = items.map(([u, s]) => s.reader + '|' + u).join(',');
  const sel = $('memTag');
  if (key === mem.listKey || document.activeElement === sel || mem.busy) return;
  mem.listKey = key;
  const cur = memSelected();
  sel.innerHTML = '';
  if (!items.length) sel.add(new Option('Okuyucularda tag yok', ''));
  for (const [u, s] of items) {
    const no = state.noOf && state.noOf.no.get(u);
    sel.add(new Option(`Okuyucu ${s.reader} — ${no !== undefined ? '#' + no + ' ' : ''}${u}`, s.reader + '|' + u));
  }
  // Aynı tag başka okuyucuya geçmiş olsa da seçili kalsın
  const keep = cur && items.find(([u]) => u === cur.uid);
  if (keep) sel.value = keep[1].reader + '|' + keep[0];
  memButtons();
}
setInterval(memRefreshList, 500);
$('memTag').onchange = memButtons;

async function sendLine(text) {
  if (!state.port || !state.port.writable) throw new Error('ESP32 bağlı değil.');
  const w = state.port.writable.getWriter();
  try {
    await w.write(new TextEncoder().encode(text + '\n'));
  } finally {
    w.releaseLock();
  }
}

// Komutu gönderir, kartın cevabını (ya da hatasını) bekler
function memRequest(line) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      mem.pending = null;
      reject(new Error('Kart cevap vermedi. Karttaki yazılım güncel mi?'));
    }, 5000);
    mem.pending = {
      resolve: (v) => { clearTimeout(timer); mem.pending = null; resolve(v); },
      reject: (e) => { clearTimeout(timer); mem.pending = null; reject(e); },
    };
    sendLine(line).catch((e) => mem.pending && mem.pending.reject(e));
  });
}

// Kartın bellek cevaplarını işler; satır bunlardan biriyse true döner
function memLine(raw) {
  const p = raw.trim().split(',');
  const done = (fn, v) => { if (mem.pending) mem.pending[fn](v); };
  switch (p[0]) {
    case '@V': {
      const pages = Number(p[4]);
      mem.building = {
        reader: Number(p[1]), uid: p[2], version: p[3] === '-' ? null : p[3],
        pages, lastUser: Number(p[5]), bytes: new Uint8Array(pages * 4),
      };
      return true;
    }
    case '@M': {
      const d = mem.building;
      if (!d || d.uid !== p[2]) return true;
      const at = Number(p[3]) * 4;
      // Belleğin sonunda tag başa sarar; fazlasını alma
      for (let i = 0; i * 2 < p[4].length && at + i < d.bytes.length; i++) {
        d.bytes[at + i] = parseInt(p[4].substr(i * 2, 2), 16);
      }
      return true;
    }
    case '@D':
      if (p[1] === 'ok') { const d = mem.building; mem.building = null; done('resolve', d); }
      return true;
    case '@W':
      if (p[1] === 'ok') done('resolve', { page: Number(p[4]), hex: p[5] });
      return true;
    case '@X':
      if (p[1] === 'ok') done('resolve', { written: Number(p[4]) });
      return true;
    case '@E':
      mem.building = null;
      done('reject', new Error(p.slice(2).join(',')));
      return true;
    default:
      return false;
  }
}

function memTypeName(d) {
  if (!d.version) return 'tipi bilinmiyor (Ultralight sayıldı)';
  const size = d.version.substr(12, 2);
  if (d.version.substr(4, 2) === '04') return { '0F': 'NTAG213', '11': 'NTAG215', '13': 'NTAG216' }[size] || 'NTAG (bilinmeyen boyut)';
  return { '0B': 'Ultralight EV1 (48 bayt)', '0E': 'Ultralight EV1 (128 bayt)' }[size] || 'tipi tanınmadı (Ultralight sayıldı)';
}

function memStatus(text, cls) {
  const el = $('memStatus');
  el.textContent = text;
  el.className = cls || '';
}

function memRender() {
  const d = mem.dump;
  $('memWrap').style.display = d ? '' : 'none';
  if (!d) { $('memInfo').textContent = ''; return; }
  $('memInfo').textContent = `${d.uid} — ${memTypeName(d)}, ${d.pages} sayfa. Yazılabilir sayfalar: 4–${d.lastUser} (${(d.lastUser - 3) * 4} bayt).`;
  $('memPage').max = d.lastUser;
  let h = '';
  for (let pg = 0; pg < d.pages; pg++) {
    const b = d.bytes.subarray(pg * 4, pg * 4 + 4);
    const txt = Array.from(b, (c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : '·')).join('');
    const user = pg >= 4 && pg <= d.lastUser;
    const note = pg < 2 ? 'UID' : pg === 2 ? 'UID / kilit' : pg === 3 ? 'OTP / CC' : user ? '' : 'kilit / ayar';
    h += `<tr class="${user ? '' : 'sys'}"><td>${pg}</td><td class="mono">${Array.from(b, hex2).join(' ')}</td>` +
      `<td class="mono">${txt.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</td><td>${note}</td></tr>`;
  }
  $('memTable').innerHTML = h;
}

// Giriş kutusundaki veriyi 4 baytlık sayfalara çevirir (sonu 00 ile doldurulur)
function memInput(pre = 'mem') {
  const raw = $(pre + 'Data').value;
  let bytes;
  if ($(pre + 'Mode').value === 'hex') {
    const h = raw.replace(/[\s:,-]/g, '');
    if (!h.length) return { error: '' };
    if (!/^[0-9a-fA-F]*$/.test(h) || h.length % 2) return { error: 'Hex veri çift sayıda 0–9 / A–F karakteri olmalı.' };
    bytes = Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
  } else {
    if (!raw.length) return { error: '' };
    bytes = new TextEncoder().encode(raw);
  }
  const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
  padded.set(bytes);
  return { bytes: padded, length: bytes.length, first: Number($(pre + 'Page').value) };
}

function memPreview(pre) {
  const inp = memInput(pre);
  const el = $(pre + 'Preview');
  if (inp.error !== undefined) { el.textContent = inp.error; return; }
  const n = inp.bytes.length / 4;
  el.textContent = `${inp.length} bayt → sayfa ${inp.first}${n > 1 ? '–' + (inp.first + n - 1) : ''}: ${toHex(inp.bytes).match(/.{8}/g).join(' ')}`;
}
for (const pre of ['mem', 'job']) {
  for (const k of ['Data', 'Page', 'Mode']) $(pre + k).addEventListener('input', () => memPreview(pre));
}

// Tek tag işlemi tagın içeriğini değiştirdi: haritadaki durumu buna uydur
function jobForget(uid, dropPlan) {
  job.done.delete(uid);
  job.retryAt.delete(uid);
  if (dropPlan) job.data.delete(uid);
  drawMap();
  jobRender();
}

async function memReadTag(target) {
  const d = await memRequest(`@D,${target.reader},${target.uid}`);
  mem.dump = d;
  memRender();
  return d;
}

async function memRun(fn) {
  if (mem.busy) return;
  mem.busy = true;
  memButtons();
  try {
    await fn();
  } catch (e) {
    memStatus('Hata: ' + e.message, 'bad');
  } finally {
    mem.busy = false;
    memButtons();
  }
}

$('memRead').onclick = () => memRun(async () => {
  const target = memSelected();
  memStatus('Okunuyor…');
  const d = await memReadTag(target);
  memStatus(`${d.uid} okundu (okuyucu ${d.reader}).`, 'ok');
});

$('memWrite').onclick = () => memRun(async () => {
  const target = memSelected();
  const inp = memInput();
  if (inp.error !== undefined) { memStatus(inp.error || 'Yazılacak veriyi girin.', 'bad'); return; }
  // Sınırları ve eski içeriği bilmek için önce tagı oku
  memStatus('Tag okunuyor…');
  const before = await memReadTag(target);
  const n = inp.bytes.length / 4;
  const last = inp.first + n - 1;
  if (!Number.isInteger(inp.first) || inp.first < 4 || last > before.lastUser) {
    memStatus(`Veri sığmıyor: sayfa ${inp.first}–${last} istendi, yazılabilir aralık 4–${before.lastUser}.`, 'bad');
    return;
  }
  const old = toHex(before.bytes.subarray(inp.first * 4, (last + 1) * 4)).match(/.{8}/g).join(' ');
  if (!confirm(`${target.uid} tagının ${n > 1 ? inp.first + '–' + last + '. sayfalarına' : inp.first + '. sayfasına'} yazılacak.\n\n` +
    `Şimdiki içerik: ${old}\nYeni içerik:    ${toHex(inp.bytes).match(/.{8}/g).join(' ')}\n\nEski içerik silinir. Devam edilsin mi?`)) {
    memStatus('Yazma iptal edildi.');
    return;
  }
  for (let i = 0; i < n; i++) {
    memStatus(`Yazılıyor: sayfa ${inp.first + i} (${i + 1}/${n})…`);
    await memRequest(`@W,${target.reader},${target.uid},${inp.first + i},${toHex(inp.bytes.subarray(i * 4, i * 4 + 4))}`);
  }
  // Tagdan yeniden oku ve yazılanla karşılaştır
  const after = await memReadTag(target);
  const got = toHex(after.bytes.subarray(inp.first * 4, (last + 1) * 4));
  if (got === toHex(inp.bytes)) {
    memStatus(`Yazıldı ve doğrulandı: ${target.uid}, sayfa ${inp.first}${n > 1 ? '–' + last : ''}.`, 'ok');
    jobForget(target.uid, false);
    log(`Taga yazıldı: ${target.uid} sayfa ${inp.first}${n > 1 ? '–' + last : ''} = ${got}`);
  } else {
    memStatus(`Yazma sonrası okunan veri farklı: ${got}`, 'bad');
  }
});

// Tüm kullanıcı sayfalarını (4..son) sıfırlar; UID, kilit ve ayar sayfalarına dokunmaz
$('memErase').onclick = () => memRun(async () => {
  const target = memSelected();
  memStatus('Tag okunuyor…');
  const before = await memReadTag(target);
  const user = before.bytes.subarray(16, (before.lastUser + 1) * 4);
  let used = 0;
  for (let i = 0; i < user.length; i += 4) if (user[i] | user[i + 1] | user[i + 2] | user[i + 3]) used++;
  if (!used) { memStatus(`${target.uid} zaten boş (sayfa 4–${before.lastUser}).`, 'ok'); jobForget(target.uid, true); return; }
  if (!confirm(`${target.uid} tagının tüm verisi silinecek: sayfa 4–${before.lastUser}, ${used} dolu sayfa.\n\nBu işlem geri alınamaz. Devam edilsin mi?`)) {
    memStatus('Silme iptal edildi.');
    return;
  }
  memStatus('Siliniyor… tagı oynatmayın.');
  const res = await memRequest(`@X,${target.reader},${target.uid}`);
  const after = await memReadTag(target);
  if (after.bytes.subarray(16, (after.lastUser + 1) * 4).some((b) => b)) {
    memStatus('Silme sonrası tagda hâlâ veri var; yeniden deneyin.', 'bad');
    return;
  }
  memStatus(`Silindi ve doğrulandı: ${target.uid}, ${res.written} sayfa sıfırlandı.`, 'ok');
  jobForget(target.uid, true);        // silinen tag haritada maviye döner
  log(`Tag silindi: ${target.uid} (${res.written} sayfa)`);
});

// ---------------------------------------------------------------------
// Haritadan toplu yazma: haritada seçilen taglara veri atanır; yazma
// başlatılınca okuyucuların gördüğü her atanmış taga verisi yazılır.
// Eşleştirme yalnızca UID ile yapılır.
// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// Tag taşıma: hesaplanan haritada bir iki tagın yerini elle düzeltmek için
// ---------------------------------------------------------------------

function tagAt(x, y) {
  let best = null, bd = Infinity;
  for (const [sx, sy, t] of state.screen) {
    const d = Math.hypot(sx - x, sy - y);
    if (d < bd) { bd = d; best = t; }
  }
  return best && bd <= (state.tagRadius || 6) + 4 ? best : null;
}

// Hesaplanan ızgaraya elle taşımaları uygular (ızgaranın kendisini değiştirmez)
function movesApply(grid) {
  if (!moves.by.size || !grid.hex) return grid;
  const c = moves.cache;
  if (c && c.base === grid && c.ver === moves.ver) return c.out;
  const cells = grid.cells.map((t) => {
    const mv = moves.by.get(t.uid);
    return mv ? { ...t, row: t.row + mv.dr, hx: t.hx + mv.dh, moved: true } : t;
  });
  // Satır içi sıra numarası (sütun) taşımadan sonra yeniden verilir
  const byRow = new Map();
  for (const t of cells) {
    const k = (t.part || 1) + ':' + t.row;
    if (!byRow.has(k)) byRow.set(k, []);
    byRow.get(k).push(t);
  }
  const out = { ...grid, cells: [] };
  for (const list of byRow.values()) {
    list.sort((a, b) => a.hx - b.hx);
    list.forEach((t, i) => out.cells.push(t.col === i + 1 ? t : { ...t, col: i + 1 }));
  }
  moves.cache = { base: grid, ver: moves.ver, out };
  return out;
}

// Ekran noktasına en yakın petek hücresi (ızgara sınırları içinde)
function moveTarget(x, y) {
  const v = state.view, g = state.grid;
  if (!v || !v.hex || !g) return null;
  const row = Math.max(1, Math.min(g.rows, Math.round((y - v.oy) / (v.ROW_H * v.cell) - 0.5) + 1));
  // Petekte komşu satırlar yarım tag kaydırmalıdır: satırın tek/çift düzeni bilinen bir tagdan çıkar
  const ref = state.baseGrid.cells[0];
  const parity = (((ref.hx + ref.row + row) % 2) + 2) % 2;
  let hx = Math.round(((x - v.ox) / v.cell - 0.5) * 2);
  if ((((hx % 2) + 2) % 2) !== parity) {
    const exact = ((x - v.ox) / v.cell - 0.5) * 2;
    hx += exact >= hx ? 1 : -1;
  }
  let maxHx = g.halfCols - 2;
  if ((((maxHx % 2) + 2) % 2) !== parity) maxHx -= 1;
  hx = Math.max(parity, Math.min(maxHx, hx));
  return { row, hx };
}

function moveDrop(uid, x, y) {
  const to = moveTarget(x, y);
  const cur = state.grid.cells.find((t) => t.uid === uid);
  if (!to || !cur || (to.row === cur.row && to.hx === cur.hx)) return;
  const baseOf = new Map(state.baseGrid.cells.map((t) => [t.uid, t]));
  const put = (u, row, hx) => {
    const b = baseOf.get(u);
    if (b.row === row && b.hx === hx) moves.by.delete(u);
    else moves.by.set(u, { dr: row - b.row, dh: hx - b.hx });
  };
  // Hedefte başka tag varsa ikisi yer değiştirir
  const other = state.grid.cells.find((t) => (t.part || 1) === (cur.part || 1) && t.row === to.row && t.hx === to.hx);
  if (other) put(other.uid, cur.row, cur.hx);
  put(uid, to.row, to.hx);
  moves.ver = (moves.ver || 0) + 1;
  log(other ? `Yer değiştirildi: #${cur.no} ile #${other.no}` : `Tag taşındı: #${cur.no} → satır ${to.row}`);
}

function movesClear(why) {
  if (!moves.by.size) return;
  moves.by.clear();
  moves.ver = (moves.ver || 0) + 1;
  if (why) log(why);
}

function moveButtons() {
  const hex = $('gridMode').value === 'hex';
  $('moveMode').disabled = !hex || state.scanning || !state.grid;
  $('moveMode').classList.toggle('on', moves.on);
  $('moveMode').textContent = moves.on ? 'Tag taşı: açık' : 'Tag taşı';
  $('map').classList.toggle('moving', moves.on);
  $('moveUndo').style.display = moves.by.size ? '' : 'none';
}

$('moveMode').onclick = () => { moves.on = !moves.on; moveButtons(); };
$('moveUndo').onclick = () => { movesClear('Elle taşımalar geri alındı.'); drawMap(); renderSummary(); };

// ---------------------------------------------------------------------
// Bölgeler: şablon haritaya oturtulur, her tag bir bölgeye düşer
// ---------------------------------------------------------------------

// Bölgeler harita çıkarılırken hesaplanmaz. Harita tamamlandıktan sonra
// "Bölgeleri belirle" ile bir kez belirlenir ve tag (UID) bazında sabit kalır;
// harita yeniden çizilse ya da döndürülse de değişmez.
function regionDetermine() {
  const grid = state.grid;
  if (!grid || state.scanning) return;
  const want = $('regionTpl').value;
  const loc = Regions.locate(grid, want);
  if (!loc) {
    jobStatus('Bölgeler belirlenemedi: harita ön ya da sırt şablonuna benzemiyor (küçük ya da kısmi tarama). Şablonu elle seçip yeniden deneyin.', 'bad');
    log('Bölgeler belirlenemedi: uygun şablon bulunamadı.');
    return;
  }
  reg.key = loc.key;
  reg.tpl = loc.tpl;
  reg.fit = loc.fit;
  reg.base = loc.of;
  reg.fix = new Map();
  regionApply();
  const f = loc.fit;
  log(`Bölgeler belirlendi: ${loc.tpl.name}` + (f ? `, ${f.matched}/${f.total} tag beklenen yerde${f.flip ? ', harita baş aşağı' : ''}.` : '.'));
  jobStatus(`Bölgeler belirlendi: ${loc.tpl.name}.`, 'ok');
  drawMap();
  renderSummary();
  jobRender();
}

function regionApply() {
  reg.of = new Map(reg.base);
  const ids = new Set(reg.tpl ? reg.tpl.regions.map((g) => g.id) : []);
  for (const [uid, id] of reg.fix) if (ids.has(id)) reg.of.set(uid, id);
}

function regionReset() {
  reg.key = ''; reg.tpl = null; reg.fit = null;
  reg.base = new Map(); reg.fix = new Map(); reg.of = new Map();
  reg.chipKey = '';
}

function regionButtons() {
  $('regionRun').disabled = state.scanning || !state.grid || !state.grid.cells.length;
  $('regionRun').textContent = reg.tpl ? 'Yeniden belirle' : 'Bölgeleri belirle';
  $('regionRun').className = reg.tpl ? '' : 'primary';
  $('regionClear').style.display = reg.tpl ? '' : 'none';
  const cells = state.grid ? state.grid.cells.length : 0;
  $('jobSelAll').disabled = !cells || job.sel.size === cells;
}

function regionUids(id) {
  const out = [];
  for (const [uid, r] of reg.of) if (r === id) out.push(uid);
  return out;
}

// Bölge düğmeleri: tıklayınca o bölgenin tagları seçilir (yeniden tıklayınca bırakılır)
function regionChips() {
  const show = !!reg.tpl;
  $('regionRow').style.display = show ? '' : 'none';
  $('regionMoveRow').style.display = show ? '' : 'none';
  if (!show) { reg.chipKey = ''; return; }
  const list = reg.tpl.regions.map((g) => {
    const uids = regionUids(g.id);
    return { g, n: uids.length, on: uids.length > 0 && uids.every((u) => job.sel.has(u)) };
  });
  const key = reg.key + '|' + list.map((x) => x.n + (x.on ? '+' : '')).join(',');
  if (key === reg.chipKey) return;
  reg.chipKey = key;
  const box = $('regionChips');
  box.innerHTML = '';
  for (const { g, n, on } of list) {
    const b = document.createElement('button');
    b.className = 'chip' + (on ? ' on' : '');
    b.disabled = !n;
    b.innerHTML = `<i style="background:${g.color}"></i>${g.id} <small>${n}</small>`;
    b.onclick = () => regionToggle(g.id);
    box.appendChild(b);
  }
  const mv = $('regionMove');
  mv.innerHTML = '<option value="">Seçili tagları şu bölgeye al…</option>' +
    reg.tpl.regions.map((g) => `<option value="${g.id}">${g.id}</option>`).join('') +
    '<option value="*">Şablondaki yerine geri al</option>';
  mv.disabled = !job.sel.size;
}

function regionToggle(id) {
  const uids = regionUids(id);
  const all = uids.every((u) => job.sel.has(u));
  for (const u of uids) { if (all) job.sel.delete(u); else job.sel.add(u); }
  // Seçim tam olarak tek bir bölgeyse veri kutusuna bölgenin adını öner
  const box = $('jobData');
  if (!box.value || box.value === reg.autoText) {
    const only = !all && job.sel.size === uids.length ? id : '';
    box.value = only;
    reg.autoText = only;
    memPreview('job');
  }
  drawMap();
  jobRender();
}

$('regionRun').onclick = regionDetermine;
$('regionClear').onclick = () => { regionReset(); drawMap(); renderSummary(); jobRender(); };

$('regionMove').onchange = () => {
  const to = $('regionMove').value;
  if (!to || !job.sel.size) return;
  const n = job.sel.size;
  for (const u of job.sel) { if (to === '*') reg.fix.delete(u); else reg.fix.set(u, to); }
  regionApply();
  job.sel.clear();
  jobStatus(to === '*' ? `${n} tag şablondaki bölgesine geri alındı.` : `${n} tag ${to} bölgesine alındı.`);
  drawMap();
  jobRender();
};

function jobCounts() {
  let ok = 0, err = 0, write = 0, erase = 0;
  for (const [u, d] of job.data) {
    const st = job.done.get(u);
    if (st === 'ok') ok++; else if (st === 'err') err++; else if (d.erase) erase++; else write++;
  }
  return { total: job.data.size, ok, err, write, erase, left: write + erase };
}

function jobRender() {
  const connected = !!(state.port && state.port.writable);
  const c = jobCounts();
  const n = job.sel.size;
  $('jobSel').textContent = n ? `Seçili: ${selDescribe()}.` : 'Haritada taglara tıklayın ya da sürükleyip kutu çizin.';
  $('jobClearSel').disabled = !n;
  $('jobSelAll').disabled = !state.grid || !state.grid.cells.length || n === state.grid.cells.length;
  $('regionMove').disabled = !n;
  reg.chipKey = '';
  regionChips();
  $('jobAssign').disabled = !n;
  $('jobErase').disabled = !n;
  $('jobUnassign').disabled = ![...job.sel].some((u) => job.data.has(u));
  $('jobStart').disabled = !job.active && (!connected || !c.left);
  $('jobStart').textContent = job.active ? 'Durdur' : 'Başlat';
  const parts = [];
  if (c.write) parts.push(`${c.write} tag yazılacak`);
  if (c.erase) parts.push(`${c.erase} tag silinecek`);
  if (c.ok) parts.push(`${c.ok} yazıldı`);
  if (c.err) parts.push(`${c.err} yazılamadı`);
  $('jobStats').textContent = parts.length ? parts.join(' · ')
    : 'Bekleyen işlem yok.' + (connected ? '' : " Başlatmak için ESP32'ye bağlanın.");
  if (c.left && !connected) $('jobStats').textContent += " · Başlatmak için ESP32'ye bağlanın.";
}

function jobStatus(text, cls) {
  const el = $('jobStatus');
  el.textContent = text;
  el.style.color = cls === 'ok' ? 'var(--ok)' : cls === 'bad' ? 'var(--bad)' : '';
}

function jobMark(make, message) {
  const n = job.sel.size;
  for (const u of job.sel) {
    const d = make(u);
    if (d) job.data.set(u, d); else job.data.delete(u);
    job.done.delete(u);
    job.retryAt.delete(u);
  }
  job.sel.clear();
  jobStatus(message(n) + (job.active || !jobCounts().left ? '' : ' Şimdi "Başlat"a basın.'));
  drawMap();
  jobRender();
}

$('jobClearSel').onclick = () => { job.sel.clear(); drawMap(); jobRender(); };
$('jobSelAll').onclick = () => { for (const c of state.grid.cells) job.sel.add(c.uid); drawMap(); jobRender(); };

// Seçimdeki tagların bölgelere göre dökümü: "A1, K2 bölgeleri (13 tag)"
function selDescribe() {
  const n = job.sel.size;
  if (!reg.tpl) return `${n} tag`;
  const full = reg.tpl.regions.filter((g) => { const u = regionUids(g.id); return u.length && u.every((x) => job.sel.has(x)); });
  const covered = full.reduce((a, g) => a + regionUids(g.id).length, 0);
  if (!full.length) return `${n} tag`;
  const names = full.map((g) => g.id).join(', ') + (full.length > 1 ? ' bölgeleri' : ' bölgesi');
  return covered === n ? `${names} (${n} tag)` : `${names} ve ${n - covered} tag daha (${n} tag)`;
}

$('jobAssign').onclick = () => {
  const inp = memInput('job');
  if (inp.error !== undefined) { jobStatus(inp.error || 'Önce yazılacak veriyi girin.', 'bad'); $('jobData').focus(); return; }
  if (!Number.isInteger(inp.first) || inp.first < 4) { jobStatus('Başlangıç sayfası 4 ya da daha büyük olmalı.', 'bad'); return; }
  const text = $('jobMode').value === 'hex' ? toHex(inp.bytes) : $('jobData').value;
  const hex = toHex(inp.bytes);
  jobMark(() => ({ page: inp.first, hex, text }), (n) => `${n} tag "${text}" yazılacak olarak işaretlendi.`);
};

$('jobErase').onclick = () => {
  const what = selDescribe();
  jobMark(() => ({ erase: true }), () => `${what} silinecek olarak işaretlendi.`);
};

$('jobUnassign').onclick = () => jobMark(() => null, (n) => `${n} tagdaki işlem kaldırıldı.`);

$('jobStart').onclick = () => {
  job.active = !job.active;
  jobStatus(job.active ? 'Açık: tarayıcıyı işaretli tagların üzerine tutup bekleyin.' : 'Durduruldu.');
  jobRender();
};

// Her turda: okuyucuların gördüğü, verisi atanmış ve henüz yazılmamış bir tag varsa yaz
function jobTick(frame) {
  if (!job.active || mem.busy) return;
  const now = Date.now();
  for (let i = 0; i < frame.r.length; i++) {
    for (const u of frame.r[i]) {
      if (!job.data.has(u) || job.done.has(u) || (job.retryAt.get(u) || 0) > now) continue;
      jobWrite(i + 1, u);
      return;
    }
  }
}

async function jobWrite(reader, uid) {
  const plan = job.data.get(uid);
  const no = state.noOf && state.noOf.no.get(uid);
  const name = (no !== undefined ? '#' + no + ' ' : '') + uid;
  mem.busy = true;
  memButtons();
  try {
    const before = await memRequest(`@D,${reader},${uid}`);
    if (plan.erase) {
      if (before.bytes.subarray(16, (before.lastUser + 1) * 4).some((b) => b)) await memRequest(`@X,${reader},${uid}`);
      // Silinen tagda bekleyen işlem kalmaz: haritada maviye döner
      job.data.delete(uid);
      job.done.delete(uid);
      jobStatus(`${name}: silindi. Kalan: ${jobCounts().left}.`, 'ok');
      log(`Toplu işlem: ${name} silindi`);
    } else {
      const n = plan.hex.length / 8;
      if (plan.page + n - 1 > before.lastUser) {
        job.done.set(uid, 'err');
        jobStatus(`${name}: veri sığmıyor (yazılabilir sayfalar 4–${before.lastUser}).`, 'bad');
        return;
      }
      const slice = (d) => toHex(d.bytes.subarray(plan.page * 4, (plan.page + n) * 4));
      const cur = slice(before);
      let wrote = 0;
      for (let i = 0; i < n; i++) {
        const want = plan.hex.substr(i * 8, 8);
        if (cur.substr(i * 8, 8) === want) continue;     // bu sayfa zaten doğru
        await memRequest(`@W,${reader},${uid},${plan.page + i},${want}`);
        wrote++;
      }
      if (wrote && slice(await memRequest(`@D,${reader},${uid}`)) !== plan.hex) throw new Error('yazılan veri geri okunamadı');
      job.done.set(uid, 'ok');
      jobStatus(`${name}: ${wrote ? 'yazıldı ve doğrulandı' : 'zaten bu veriyi taşıyor'}. Kalan: ${jobCounts().left}.`, 'ok');
      log(`Toplu işlem: ${name} ← "${plan.text}" (sayfa ${plan.page})`);
    }
    const c = jobCounts();
    if (!c.left) {
      job.active = false;
      jobStatus(`Bitti: bekleyen işlem kalmadı${c.err ? ' (' + c.err + ' tag yazılamadı)' : ''}.`, 'ok');
    }
  } catch (e) {
    // Tag uzaklaşmış olabilir: beklemede kalır, yeniden görülünce tekrar denenir
    job.retryAt.set(uid, Date.now() + 700);
    jobStatus(`${name}: ${e.message}. Tagın üzerinde sabit durun; yeniden denenecek.`, 'bad');
  } finally {
    mem.busy = false;
    memButtons();
    drawMap();
  }
}

// ---------------------------------------------------------------------
// Tarama
// ---------------------------------------------------------------------

let statsTimer = null;
let liveTimer = null;

function startScan() {
  state.scanning = true;
  state.frames = [];
  state.seen = new Set();
  state.firstFrameT = null;
  state.startT = Date.now();
  state.map = null;
  state.angle = 0;
  regionReset();             // yeni tarama: bölgeler harita tamamlanınca yeniden belirlenir
  movesClear();
  moves.on = false;
  $('btnStart').disabled = true;
  $('btnStop').disabled = false;
  $('btnSave').disabled = true;
  $('summary').textContent = 'Tarama sürüyor… Harita birkaç saniyede bir güncellenir.';
  drawMap();
  statsTimer = setInterval(updateStats, 300);
  liveTimer = setInterval(() => { if (state.dirty) compute(30, 'canlı'); }, 3000);
  log('Tarama başladı.');
}

function stopScan() {
  state.scanning = false;
  clearInterval(statsTimer);
  clearInterval(liveTimer);
  updateStats();
  $('btnStop').disabled = true;
  $('btnStart').disabled = !state.port;
  log(`Tarama bitti: ${state.frames.length} tur, ${state.seen.size} tag.`);
  compute(120, 'tarama');
}

function updateStats() {
  const sec = (Date.now() - state.startT) / 1000;
  $('stTime').textContent = `${Math.floor(sec)} sn`;
  $('stFrames').textContent = state.frames.length;
  $('stTags').textContent = state.seen.size;
  const span = state.firstFrameT !== null ? (state.lastFrameT - state.firstFrameT) / 1000 : 0;
  $('stRate').textContent = span > 1 ? (state.frames.length / span).toFixed(1) : '–';
}

// ---------------------------------------------------------------------
// Harita hesaplama
// ---------------------------------------------------------------------

function compute(iterations, source) {
  if (state.computing || !state.frames.length) return;
  if (!framesMatchLayout()) {
    log(`Harita yeniden hesaplanamadı: kayıt ${state.frames[0].r.length} okuyuculu, geçerli düzen ${READERS} okuyuculu.`);
    return;
  }
  state.computing = true;
  state.dirty = false;
  const s = settings();
  // Arayüz donmadan önce "hesaplanıyor" yazısı görünsün
  if (source !== 'canlı') $('summary').textContent = 'Harita hesaplanıyor…';
  setTimeout(() => {
    try {
      const t0 = performance.now();
      const res = Mapper.buildMap(state.frames, { offsets: s.offsets, readRadius: s.readRadius, iterations });
      res.ms = Math.round(performance.now() - t0);
      state.map = res;
      state.mapSource = source;
      drawMap();
      renderSummary();
      $('btnSave').disabled = !res.tags.length || state.scanning;
    } catch (e) {
      log('Harita hesaplanamadı: ' + e.message);
      console.error(e);
    } finally {
      state.computing = false;
    }
  }, 30);
}

function renderSummary() {
  const m = state.map;
  if (!m || !m.tags.length) { $('summary').textContent = 'Haritada tag yok.'; return; }
  const weak = m.tags.filter((t) => t.obs < 3).length;
  const parts = [];
  parts.push(`<b>${m.tags.length}</b> tag haritalandı`);
  if (m.frames) parts.push(`${m.frames} farklı tur`);
  if (state.grid) parts.push(state.grid.hex
    ? `${state.grid.rows} satır (petek, en uzun satır ${state.grid.cols} tag)`
    : `${state.grid.rows} satır × ${state.grid.cols} sütun`);
  if (reg.tpl) {
    parts.push(`bölge şablonu: ${reg.tpl.name}` +
      (reg.fit ? ` (${reg.fit.matched}/${reg.fit.total} tag beklenen yerde)` : ' (ızgaraya gerildi)'));
  }
  if (state.mapSource === 'demo') parts.push('(demo verisi)');
  let html = parts.join(' · ');
  html += '<br>Yön keyfi: haritayı yelekle aynı yöne getirmek için döndürme düğmelerini kullanın.';
  if (reg.fit && reg.fit.matched < reg.fit.total * 0.85) {
    html += '<br><span class="warn">Bölge şablonu haritaya tam oturmadı: bölgeleri kontrol edin, gerekirse "Bölgeyi düzelt" ile taşıyın.</span>';
  }
  if (moves.by.size) html += `<br>${moves.by.size} tag elle taşındı.`;
  if (!reg.tpl && !state.scanning && state.grid && state.grid.cells.length) {
    html += '<br>Bölgeler henüz belirlenmedi: harita doğru görünüyorsa sağ üstteki "Bölgeleri belirle"ye basın.';
  }
  if (reg.tpl) {
    const none = state.grid ? state.grid.cells.filter((c) => !reg.of.has(c.uid)).length : 0;
    if (none) html += `<br><span class="warn">${none} tagın bölgesi yok (bölgeler belirlendikten sonra haritaya eklenmiş). "Yeniden belirle"ye basın.</span>`;
  }
  if (m.components > 1) {
    html += `<br><span class="warn">Harita ${m.components} ayrı parçadan oluşuyor: parçalar arasındaki bölgeyi tekrar tarayın (parçalar yan yana gösterildi).</span>`;
  }
  if (weak) html += `<br><span class="warn">${weak} tag çok az okundu (turuncu): bu tagların çevresini tekrar tarayın.</span>`;
  $('summary').innerHTML = html;
}

// ---------------------------------------------------------------------
// Çizim
// ---------------------------------------------------------------------

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function drawMap() {
  const cv = $('map');
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  state.screen = [];

  const m = state.map;
  if (!m || !m.tags.length) {
    state.grid = null;
    regionButtons();
    renderTable();
    ctx.fillStyle = cssVar('--muted');
    ctx.font = '14px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(state.scanning ? 'Tag bekleniyor…' : 'Harita yok', W / 2, H / 2);
    return;
  }

  // Tagları üst üste binmeyen hücrelere yerleştir: petek (yarım kaydırmalı satırlar) ya da dikdörtgen ızgara
  const hex = $('gridMode').value === 'hex';
  let grid;
  if (hex) {
    // Petek oturtma pahalı: harita ve açı değişmedikçe yeniden hesaplanmaz
    const hc = state.hexCache;
    // Tag aralığı biliniyorsa (mm) kafes onun çevresinde aranır; okuyucu aralığı mm girilmemişse otomatik
    const pitch = settings().sx > 10 ? Number($('tagPitch').value) || 0 : 0;
    if (hc && hc.map === m && hc.angle === state.angle && hc.pitch === pitch) grid = hc.grid;
    else { grid = Mapper.toHex(m.tags, state.angle, { pitch }); state.hexCache = { map: m, angle: state.angle, pitch, grid }; }
  } else {
    grid = Mapper.toGrid(m.tags, state.angle);
  }
  state.baseGrid = grid;
  grid = movesApply(grid);
  state.grid = grid;
  regionButtons();
  moveButtons();
  const pad = 36;
  const ROW_H = hex ? 0.866 : 1;                       // petekte satırlar birbirine geçer
  const wCells = hex ? grid.halfCols / 2 : grid.cols;  // yatay genişlik (hücre)
  const cell = Math.min((W - 2 * pad) / wCells, (H - 2 * pad) / (grid.rows * ROW_H + (1 - ROW_H)), 56);
  const ox = (W - wCells * cell) / 2;
  const oy = (H - (grid.rows * ROW_H + (1 - ROW_H)) * cell) / 2;
  const cellX = (t) => (hex ? ox + (t.hx / 2 + 0.5) * cell : ox + (t.col - 0.5) * cell);
  const cellY = (t) => oy + ((t.row - 1) * ROW_H + 0.5) * cell;
  state.view = { hex, ox, oy, cell, ROW_H };

  // Hücre çizgileri (sadece dikdörtgen ızgarada)
  if (!hex) {
    ctx.strokeStyle = cssVar('--grid');
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= grid.cols; i++) { ctx.moveTo(ox + i * cell, oy); ctx.lineTo(ox + i * cell, oy + grid.rows * cell); }
    for (let i = 0; i <= grid.rows; i++) { ctx.moveTo(ox, oy + i * cell); ctx.lineTo(ox + grid.cols * cell, oy + i * cell); }
    ctx.stroke();
  }

  const zoned = !!reg.tpl;
  const r = Math.max(3, cell * (zoned ? 0.36 : 0.42));
  // Bölge zemini: her tagın arkasında bölgesinin renginde, komşusuyla birleşen bir leke
  if (zoned) {
    const colorOf = new Map(reg.tpl.regions.map((g) => [g.id, g.color]));
    ctx.globalAlpha = 0.5;
    for (const t of grid.cells) {
      const c = colorOf.get(reg.of.get(t.uid));
      if (!c) continue;
      ctx.beginPath();
      ctx.arc(cellX(t), cellY(t), cell * 0.6, 0, Math.PI * 2);
      ctx.fillStyle = c;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${Math.max(9, Math.min(r * 0.85, 14))}px system-ui, sans-serif`;
  for (const t of grid.cells) {
    const x = cellX(t), y = cellY(t);
    state.screen.push([x, y, t]);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    const jst = job.done.get(t.uid);
    ctx.fillStyle = jst === 'ok' ? cssVar('--ok') : jst === 'err' ? cssVar('--bad')
      : job.data.has(t.uid) ? (job.data.get(t.uid).erase ? JOB_ERASE : JOB_PENDING) : t.obs < 3 ? cssVar('--tag-weak') : cssVar('--tag');
    ctx.fill();
    if (job.sel.has(t.uid)) {
      ctx.lineWidth = Math.max(2, r * 0.22);
      ctx.strokeStyle = cssVar('--text');
      ctx.stroke();
    }
    if (r >= 8) {
      ctx.fillStyle = '#fff';
      ctx.fillText(String(t.no), x, y + 0.5);
    }
  }
  state.tagRadius = r;
  // Bölge adları: bölgenin taglarının ortasında
  if (zoned) {
    const sum = new Map();
    for (const t of grid.cells) {
      const id = reg.of.get(t.uid);
      if (!id) continue;
      const a = sum.get(id) || [0, 0, 0];
      a[0] += cellX(t); a[1] += cellY(t); a[2]++;
      sum.set(id, a);
    }
    ctx.font = `600 ${Math.max(11, Math.min(cell * 0.5, 17))}px system-ui, sans-serif`;
    for (const [id, [sx, sy, n]] of sum) {
      const x = sx / n, y = sy / n;
      const w = ctx.measureText(id).width + 12, h = Math.max(16, cell * 0.62);
      ctx.fillStyle = 'rgba(15, 18, 25, 0.82)';
      ctx.beginPath();
      ctx.roundRect(x - w / 2, y - h / 2, w, h, h / 2);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(id, x, y + 0.5);
    }
  }
  regionChips();
  if (job.drag && job.drag.moveUid) {
    // Taşınan tag: bırakılacağı hücrede yarı saydam bir hedef
    const d = job.drag;
    const to = d.moved ? moveTarget(d.x1, d.y1) : null;
    if (to) {
      ctx.beginPath();
      ctx.arc(ox + (to.hx / 2 + 0.5) * cell, oy + ((to.row - 1) * ROW_H + 0.5) * cell, r + 3, 0, Math.PI * 2);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = cssVar('--text');
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  } else if (job.drag && job.drag.moved) {
    const d = job.drag;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = cssVar('--text');
    ctx.strokeRect(Math.min(d.x0, d.x1), Math.min(d.y0, d.y1), Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
    ctx.setLineDash([]);
  }
  renderTable();
}

function renderTable() {
  if (!state.grid) { $('tagTable').innerHTML = ''; return; }
  const rows = state.grid.cells.slice()
    .sort((a, b) => a.row - b.row || a.col - b.col)
    .map((t) => `<tr><td>${t.no}</td><td class="mono">${t.uid}</td><td>${reg.of.get(t.uid) || ''}</td><td>${t.row}</td><td>${t.col}</td><td>${t.obs}</td></tr>`);
  $('tagTable').innerHTML = rows.join('');
}

$('map').addEventListener('mousemove', (e) => {
  const rect = e.target.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  let best = null, bd = Infinity;
  for (const [x, y, t] of state.screen) {
    const d = Math.hypot(x - mx, y - my);
    if (d < bd) { bd = d; best = [x, y, t]; }
  }
  const tip = $('tip');
  if (best && bd <= (state.tagRadius || 6) + 4) {
    const t = best[2];
    const jd = job.data.get(t.uid);
    tip.textContent = `#${t.no}  ${reg.of.get(t.uid) ? reg.of.get(t.uid) + '  ·  ' : ''}${t.uid}  ·  ${t.obs} okuma` +
      (!jd ? '' : jd.erase ? '  ·  silinecek'
        : `  ·  ${job.done.get(t.uid) === 'ok' ? 'yazıldı' : job.done.get(t.uid) === 'err' ? 'yazılamadı' : 'yazılacak'}: ${jd.text}`);
    tip.style.display = 'block';
    tip.style.left = Math.min(best[0] + 12, rect.width - tip.offsetWidth - 8) + 'px';
    tip.style.top = (e.target.offsetTop + best[1] + 12) + 'px';
  } else {
    tip.style.display = 'none';
  }
});
$('map').addEventListener('mouseleave', () => { $('tip').style.display = 'none'; });

// Haritada seçim: tıklama tek tagı seçer / bırakır, sürükleme kutudaki tagları seçer
$('map').addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  const rect = e.target.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  job.drag = { x0: x, y0: y, x1: x, y1: y, moved: false, rect };
  if (moves.on) {
    const hit = tagAt(x, y);
    if (hit) job.drag.moveUid = hit.uid; else job.drag = null;
  }
});
window.addEventListener('mousemove', (e) => {
  const d = job.drag;
  if (!d) return;
  d.x1 = e.clientX - d.rect.left;
  d.y1 = e.clientY - d.rect.top;
  if (Math.hypot(d.x1 - d.x0, d.y1 - d.y0) > 5) d.moved = true;
  if (d.moved) drawMap();
});
window.addEventListener('mouseup', () => {
  const d = job.drag;
  if (!d) return;
  job.drag = null;
  if (d.moveUid) {
    if (d.moved) moveDrop(d.moveUid, d.x1, d.y1);
    drawMap();
    renderSummary();
    return;
  }
  if (d.moved) {
    const xa = Math.min(d.x0, d.x1), xb = Math.max(d.x0, d.x1), ya = Math.min(d.y0, d.y1), yb = Math.max(d.y0, d.y1);
    for (const [x, y, t] of state.screen) if (x >= xa && x <= xb && y >= ya && y <= yb) job.sel.add(t.uid);
  } else {
    let best = null, bd = Infinity;
    for (const [x, y, t] of state.screen) {
      const dist = Math.hypot(x - d.x0, y - d.y0);
      if (dist < bd) { bd = dist; best = t; }
    }
    if (best && bd <= (state.tagRadius || 6) + 4) {
      if (job.sel.has(best.uid)) job.sel.delete(best.uid); else job.sel.add(best.uid);
    }
  }
  drawMap();
  jobRender();
});

window.addEventListener('resize', drawMap);

// ---------------------------------------------------------------------
// Kaydet / aç
// ---------------------------------------------------------------------

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

async function saveMap() {
  const m = state.map;
  if (!m) return;
  const s = settings();
  const data = {
    format: 'rfid-yelek-harita',
    version: 1,
    created: new Date().toISOString(),
    scanner: { layout: s.layout, spacingX: s.sx, spacingY: s.sy, readRadius: s.readRadius, tagPitch: Number($('tagPitch').value) || 0 },
    summary: { tags: m.tags.length, components: m.components, rms: Number(m.rms.toFixed(3)) },
    grid: state.grid ? { rows: state.grid.rows, cols: state.grid.cols, type: state.grid.hex ? 'petek' : 'dikdortgen' } : null,
    // row/col: ekrandaki ızgara (satır 1 = üst, sütun 1 = sol).
    // x, y: iç konum tahmini; harita yeniden döndürülürken kullanılır.
    tags: (state.grid ? state.grid.cells : m.tags).map((t) => ({
      no: t.no, uid: t.uid, region: reg.of.get(t.uid) || null, row: t.row, col: t.col, obs: t.obs,
      x: +t.x.toFixed(2), y: +t.y.toFixed(2), part: t.part,
    })),
    view: { angleDeg: Math.round((state.angle * 180) / Math.PI) },
    moves: [...moves.by].map(([uid, mv]) => ({ uid, dr: mv.dr, dh: mv.dh })),
    regions: reg.tpl ? { key: reg.key, base: [...reg.base], fixes: [...reg.fix] } : null,
    // Ham tarama verisi: algoritma geliştikçe haritayı yeniden hesaplamak için
    writePlan: [...job.data].map(([uid, d]) => (d.erase ? { uid, erase: true }
      : { uid, page: d.page, hex: d.hex, text: d.text, done: job.done.get(uid) === 'ok' })),
    frames: state.frames,
  };
  const text = JSON.stringify(data);
  const name = `yelek-harita-${stamp()}.json`;
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({
        suggestedName: name,
        startIn: 'desktop',
        types: [{ description: 'Yelek haritası (JSON)', accept: { 'application/json': ['.json'] } }],
      });
      const w = await h.createWritable();
      await w.write(text);
      await w.close();
      log(`Kaydedildi: ${h.name}`);
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
      log('Kaydetme penceresi açılamadı, İndirilenler klasörüne kaydediliyor.');
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  log(`İndirildi: ${name}`);
}

async function loadMap(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.format !== 'rfid-yelek-harita') throw new Error('Bu dosya bir yelek haritası değil.');
    if (data.scanner) {
      setLayout(toGridLayout(data.scanner.layout || '3412'));
      $('spX').value = data.scanner.spacingX ?? 2;
      $('spY').value = data.scanner.spacingY ?? 2;
      if (data.scanner.tagPitch !== undefined) $('tagPitch').value = data.scanner.tagPitch;
    }
    state.angle = ((data.view && data.view.angleDeg) || 0) * Math.PI / 180;
    state.frames = data.frames || [];
    state.map = {
      tags: data.tags, components: (data.summary && data.summary.components) || 1,
      rms: (data.summary && data.summary.rms) || 0, frames: 0,
    };
    state.mapSource = 'dosya';
    job.sel.clear(); job.data.clear(); job.done.clear(); job.retryAt.clear(); job.active = false;
    for (const w of data.writePlan || []) {
      job.data.set(w.uid, w.erase ? { erase: true } : { page: w.page, hex: w.hex, text: w.text });
      if (w.done) job.done.set(w.uid, 'ok');
    }
    moves.by = new Map((data.moves || []).map((mv) => [mv.uid, { dr: mv.dr, dh: mv.dh }]));
    moves.ver = (moves.ver || 0) + 1;
    moves.on = false;
    // Dosyada belirlenmiş bölgeler varsa aynen geri yüklenir; yoksa harita bölgesiz açılır
    regionReset();
    const rg = data.regions;
    if (rg && rg.key && Regions.TEMPLATES[rg.key] && rg.base) {
      reg.key = rg.key;
      reg.tpl = Regions.TEMPLATES[rg.key];
      reg.base = new Map(rg.base);
      reg.fix = new Map(rg.fixes || []);
      regionApply();
    }
    jobRender();
    drawMap();
    renderSummary();
    $('btnSave').disabled = false;
    log(`Açıldı: ${file.name} (${data.tags.length} tag)`);
    // Ham turlar kayıtlıysa haritayı güncel algoritmayla yeniden hesapla
    if (framesMatchLayout()) compute(120, 'dosya');
  } catch (e) {
    log('Dosya açılamadı: ' + e.message);
  }
}

// ---------------------------------------------------------------------
// Demo
// ---------------------------------------------------------------------

function runDemo() {
  if (state.scanning) return;
  const s = settings();
  const sim = Sim.simulate({ offsets: s.offsets, readRadius: 0.75, seed: Math.floor(Math.random() * 1e6) });
  state.frames = sim.frames;
  state.angle = 0;
  log(`Demo: ${sim.tags.length} tag bal peteği düzeninde, ${sim.frames.length} tur simüle edildi.`);
  compute(120, 'demo');
}

// ---------------------------------------------------------------------

$('btnConnect').onclick = connect;
$('btnStart').onclick = startScan;
$('btnStop').onclick = stopScan;
$('btnSave').onclick = saveMap;
$('btnLoad').onclick = () => $('fileIn').click();
$('fileIn').onchange = (e) => { if (e.target.files[0]) loadMap(e.target.files[0]); e.target.value = ''; };
$('btnDemo').onclick = runDemo;
$('devPrint').onclick = () => sendKey('h');
$('devLock').onclick = () => sendKey('k');
$('devReset').onclick = () => { if (confirm('Kart üstündeki harita (kilitli referans dahil) silinsin mi?')) sendKey('s'); };
$('devClear').onclick = () => { devLines.length = 0; $('devOut').textContent = ''; };
$('rotL').onclick = () => { state.angle -= Math.PI / 12; movesClear('Harita yeniden dizildi: elle taşımalar geri alındı.'); drawMap(); renderSummary(); };
$('rotR').onclick = () => { state.angle += Math.PI / 12; movesClear('Harita yeniden dizildi: elle taşımalar geri alındı.'); drawMap(); renderSummary(); };
$('gridMode').onchange = () => { movesClear('Harita yeniden dizildi: elle taşımalar geri alındı.'); drawMap(); renderSummary(); };
$('tagPitch').onchange = () => { movesClear('Harita yeniden dizildi: elle taşımalar geri alındı.'); drawMap(); renderSummary(); };
$('rot0').onclick = () => { state.angle = 0; movesClear('Harita yeniden dizildi: elle taşımalar geri alındı.'); drawMap(); renderSummary(); };

if ('serial' in navigator) {
  navigator.serial.addEventListener('disconnect', () => log('ESP32 USB bağlantısı koptu.'));
} else {
  log('Uyarı: bu tarayıcıda Web Serial yok. Microsoft Edge veya Chrome ile açın.');
}
drawMap();
if (location.hash === '#demo') runDemo();
