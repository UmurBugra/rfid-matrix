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
  if (!state.scanning) return;
  state.frames.push(f);
  if (state.firstFrameT === null) state.firstFrameT = f.t;
  state.lastFrameT = f.t;
  for (const list of f.r) for (const u of list) state.seen.add(u);
  state.dirty = true;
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
  if (state.mapSource === 'demo') parts.push('(demo verisi)');
  let html = parts.join(' · ');
  html += '<br>Yön keyfi: haritayı yelekle aynı yöne getirmek için döndürme düğmelerini kullanın.';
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
  state.grid = grid;
  const pad = 36;
  const ROW_H = hex ? 0.866 : 1;                       // petekte satırlar birbirine geçer
  const wCells = hex ? grid.halfCols / 2 : grid.cols;  // yatay genişlik (hücre)
  const cell = Math.min((W - 2 * pad) / wCells, (H - 2 * pad) / (grid.rows * ROW_H + (1 - ROW_H)), 56);
  const ox = (W - wCells * cell) / 2;
  const oy = (H - (grid.rows * ROW_H + (1 - ROW_H)) * cell) / 2;
  const cellX = (t) => (hex ? ox + (t.hx / 2 + 0.5) * cell : ox + (t.col - 0.5) * cell);
  const cellY = (t) => oy + ((t.row - 1) * ROW_H + 0.5) * cell;

  // Hücre çizgileri (sadece dikdörtgen ızgarada)
  if (!hex) {
    ctx.strokeStyle = cssVar('--grid');
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= grid.cols; i++) { ctx.moveTo(ox + i * cell, oy); ctx.lineTo(ox + i * cell, oy + grid.rows * cell); }
    for (let i = 0; i <= grid.rows; i++) { ctx.moveTo(ox, oy + i * cell); ctx.lineTo(ox + grid.cols * cell, oy + i * cell); }
    ctx.stroke();
  }

  const r = Math.max(3, cell * 0.42);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${Math.max(9, Math.min(r * 0.85, 14))}px system-ui, sans-serif`;
  for (const t of grid.cells) {
    const x = cellX(t), y = cellY(t);
    state.screen.push([x, y, t]);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = t.obs < 3 ? cssVar('--tag-weak') : cssVar('--tag');
    ctx.fill();
    if (r >= 8) {
      ctx.fillStyle = '#fff';
      ctx.fillText(String(t.no), x, y + 0.5);
    }
  }
  state.tagRadius = r;
  renderTable();
}

function renderTable() {
  if (!state.grid) { $('tagTable').innerHTML = ''; return; }
  const rows = state.grid.cells.slice()
    .sort((a, b) => a.row - b.row || a.col - b.col)
    .map((t) => `<tr><td>${t.no}</td><td class="mono">${t.uid}</td><td>${t.row}</td><td>${t.col}</td><td>${t.obs}</td></tr>`);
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
    tip.textContent = `#${t.no}  ${t.uid}  ·  ${t.obs} okuma`;
    tip.style.display = 'block';
    tip.style.left = Math.min(best[0] + 12, rect.width - tip.offsetWidth - 8) + 'px';
    tip.style.top = (best[1] + 12) + 'px';
  } else {
    tip.style.display = 'none';
  }
});
$('map').addEventListener('mouseleave', () => { $('tip').style.display = 'none'; });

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
      no: t.no, uid: t.uid, row: t.row, col: t.col, obs: t.obs,
      x: +t.x.toFixed(2), y: +t.y.toFixed(2), part: t.part,
    })),
    view: { angleDeg: Math.round((state.angle * 180) / Math.PI) },
    // Ham tarama verisi: algoritma geliştikçe haritayı yeniden hesaplamak için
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
$('rotL').onclick = () => { state.angle -= Math.PI / 12; drawMap(); renderSummary(); };
$('rotR').onclick = () => { state.angle += Math.PI / 12; drawMap(); renderSummary(); };
$('gridMode').onchange = () => { drawMap(); renderSummary(); };
$('tagPitch').onchange = () => { drawMap(); renderSummary(); };
$('rot0').onclick = () => { state.angle = 0; drawMap(); renderSummary(); };

if ('serial' in navigator) {
  navigator.serial.addEventListener('disconnect', () => log('ESP32 USB bağlantısı koptu.'));
} else {
  log('Uyarı: bu tarayıcıda Web Serial yok. Microsoft Edge veya Chrome ile açın.');
}
drawMap();
if (location.hash === '#demo') runDemo();
