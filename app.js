/* 跑走間歇 PWA
 * 鎖屏也能提示的關鍵：把「一整輪 跑+走」的提示音與語音預先合成為一段 WAV，
 * 用 <audio loop> 循環播放。iOS 鎖定螢幕時 audio 會繼續播，提示就不會斷。
 * 畫面上的時間以系統時鐘計算，回到畫面時再把音檔位置校正回來。
 */
'use strict';

const $ = (id) => document.getElementById(id);
const SR = 22050;                 // 合成音檔取樣率
const LIVE_KEY = 'rw_live';
const HIST_KEY = 'rw_history';
const SET_KEY = 'rw_settings';

// ---------- 設定 ----------
const settings = Object.assign(
  { run: 120, walk: 60, gps: true, wake: false, mix: false, say: true, debug: false },
  JSON.parse(localStorage.getItem(SET_KEY) || '{}')
);
const LIMIT = { run: [15, 600], walk: [15, 300] };

function saveSettings() { localStorage.setItem(SET_KEY, JSON.stringify(settings)); }

// ---------- 格式 ----------
const mmss = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const hms = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const pace = (secPerKm) => {
  if (!isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) return '--';
  const s = Math.round(secPerKm); return `${Math.floor(s / 60)}'${String(s % 60).padStart(2, '0')}"`;
};

// ---------- 音檔合成 ----------
const audio = new Audio();
audio.loop = true;
audio.preload = 'auto';
audio.setAttribute('playsinline', '');
let cycleSec = 0;
let builtKey = '';
let cycleUrl = null;
let voices = null;
let building = null;
// 「第 N 組」放在所有預錄聲音結束後才念，避免互相干擾（iOS 念語音時會壓低其他聲音）
const VOICE_AT = 0.5;          // 開始走路：嗶聲後 0.5 秒念 take a break!
const ROUND_AFTER_RUN = 1300;  // 號角約 0.91 秒，停 0.4 秒後念組數
const ROUND_AFTER_WALK = 2300; // take a break! 約 0.5～1.9 秒，停 0.4 秒後念組數

// ---------- 念組數（只在螢幕亮著時） ----------
// 用預錄的 rounds/N.m4a（第 1～300 組），經 Web Audio 精準排程播放；不用 iPhone 內建語音（時間不準、會壓低其他聲音）
const ROUND_MAX = 300;
const ROUND_CLIP_MAX = 1.4;    // 最長一段約 1.3 秒
let lastKey = -1;
let actx = null;
const roundCache = new Map();
function unlockSpeech() {   // iOS 需在使用者點按時建立並啟動 AudioContext
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state !== 'running') actx.resume();
    const b = actx.createBuffer(1, 1, actx.sampleRate), src = actx.createBufferSource();
    src.buffer = b; src.connect(actx.destination); src.start(0);
  } catch (e) { dbg('AudioContext 失敗 ' + e.message); }
}
function loadRound(n) {
  if (!actx || n < 1 || n > ROUND_MAX) return Promise.resolve(null);
  if (!roundCache.has(n)) {
    const pr = fetch(`rounds/${n}.m4a`).then((r) => r.arrayBuffer())
      .then((ab) => new Promise((ok, ng) => actx.decodeAudioData(ab, ok, ng)))
      .catch((e) => { dbg('組數音檔載入失敗 ' + n); roundCache.delete(n); return null; });
    roundCache.set(n, pr);
    if (roundCache.size > 6) roundCache.delete(roundCache.keys().next().value);
  }
  return roundCache.get(n);
}
// phaseLen：本段長度（秒），into：已進入本段幾秒
function sayRound(n, isRun, into, phaseLen) {
  if (!settings.say || !actx) return;
  const at = (isRun ? ROUND_AFTER_RUN : ROUND_AFTER_WALK) / 1000;
  const countdownAt = phaseLen >= 10 ? phaseLen - 3 : phaseLen;
  if (at + ROUND_CLIP_MAX + 0.3 > countdownAt) { dbg('本段太短，不念組數'); return; }
  const target = performance.now() + Math.max(0, at - into) * 1000;
  if (actx.state !== 'running') actx.resume();
  loadRound(n).then((buf) => {
    if (!buf || !S || S.pauseAt) return;
    const wait = (target - performance.now()) / 1000;
    if (wait < -0.3) { dbg('組數音檔太晚載入，略過'); return; }
    const src = actx.createBufferSource(); src.buffer = buf; src.connect(actx.destination);
    src.start(actx.currentTime + Math.max(0, wait));
    dbg(`排程念 第${n}組（${Math.max(0, wait).toFixed(2)}s 後）`);
  });
  loadRound(isRun ? n : n + 1);   // 預先載入下一段要念的
}

// 提示音若被停掉就接回去
function kickAudio(why) {
  if (!S || S.pauseAt) return;
  if (audio.paused) {
    dbg('接回提示音（' + why + '）');
    audio.currentTime = phaseInfo().pos;
    audio.play().catch((e) => dbg('接回失敗 ' + e.message));
  }
}

// ---------- 診斷 ----------
const dbgLog = [];
function dbg(msg) {
  const t = S ? (activeMs() / 1000).toFixed(1) : '-';
  dbgLog.push(t + 's ' + msg);
  if (dbgLog.length > 12) dbgLog.shift();
}
function renderDbg() {
  const el = $('dbg'); if (!el) return;
  el.hidden = !settings.debug;
  if (!settings.debug) return;
  const sess = ('audioSession' in navigator) ? navigator.audioSession.type : '無';
  el.textContent =
    `音檔：${audio.paused ? '暫停' : '播放'}｜位置 ${audio.currentTime.toFixed(1)}/${(audio.duration || 0).toFixed(0)}s｜` +
    `rs=${audio.readyState} ns=${audio.networkState}｜錯誤 ${audio.error ? audio.error.code : '無'}｜音量 ${audio.volume} 靜音 ${audio.muted}\n` +
    `組數音效：${actx ? actx.state : '未啟動'}｜session ${sess}｜iOS ${navigator.userAgent.match(/OS [\d_]+/) || ''}\n` +
    dbgLog.join('\n');
}

async function loadVoices(ctx) {
  if (voices) return voices;
  const get = async (f) => {
    const buf = await (await fetch(f)).arrayBuffer();
    return await new Promise((ok, ng) => ctx.decodeAudioData(buf, ok, ng));
  };
  voices = { run: await get('audio/run.wav'), walk: await get('audio/walk.wav') };
  return voices;
}

function beep(ctx, t, freq, dur, vol = 0.6) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.value = freq; o.type = 'sine';
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(vol, t + 0.01);
  g.gain.setValueAtTime(vol, t + dur - 0.02);
  g.gain.linearRampToValueAtTime(0, t + dur);
  o.connect(g).connect(ctx.destination);
  o.start(t); o.stop(t + dur);
}

function voice(ctx, buf, t) {
  const s = ctx.createBufferSource(), g = ctx.createGain();
  s.buffer = buf; g.gain.value = 1.0;
  s.connect(g).connect(ctx.destination); s.start(t);
}

async function buildCycle() {
  const run = settings.run, walk = settings.walk, total = run + walk;
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new OAC(1, total * SR, SR);
  const v = await loadVoices(ctx);

  // 開始跑步：號角（螢幕亮著時，號角結束後念「第 N 組」）
  voice(ctx, v.run, 0);
  // 開始走路：低音兩聲＋語音
  beep(ctx, run, 660, 0.15); beep(ctx, run + 0.22, 660, 0.15);
  voice(ctx, v.walk, run + VOICE_AT);
  // 切換前 3 秒倒數嗶聲
  if (run >= 10) [3, 2, 1].forEach((k) => beep(ctx, run - k, 880, 0.09, 0.45));
  if (walk >= 10) [3, 2, 1].forEach((k) => beep(ctx, total - k, 880, 0.09, 0.45));

  const rendered = await new Promise((ok, ng) => {
    ctx.oncomplete = (e) => ok(e.renderedBuffer);
    const p = ctx.startRendering();
    if (p && p.then) p.then(ok, ng);
  });
  const blob = toWav(rendered.getChannelData(0));
  if (cycleUrl) URL.revokeObjectURL(cycleUrl);
  cycleUrl = URL.createObjectURL(blob);
  audio.src = cycleUrl;
  audio.load();
  cycleSec = total;
  builtKey = run + ',' + walk;
}

function toWav(data) {
  const n = data.length, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, SR, true); dv.setUint32(28, SR * 2, true); dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const x = Math.max(-1, Math.min(1, data[i]));
    dv.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function rebuild() {
  $('btnStart').disabled = true;
  $('loadMsg').textContent = '準備提示音中…';
  building = buildCycle()
    .then(() => { $('loadMsg').textContent = ''; })
    .catch((e) => { $('loadMsg').textContent = '提示音建立失敗：' + e.message; })
    .finally(() => { $('btnStart').disabled = false; building = null; });
}
let rebuildTimer = null;
function rebuildSoon() { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(rebuild, 400); }

// ---------- 運動狀態 ----------
let S = null;   // 進行中的運動
let tickTimer = null;
let wakeLock = null;
let gpsWatch = null;

function newSession() {
  return { startAt: Date.now(), pausedMs: 0, pauseAt: null, run: settings.run, walk: settings.walk,
           dist: 0, prev: null, samples: [], acc: null, gpsAt: 0 };
}
const activeMs = () => (S.pauseAt ?? Date.now()) - S.startAt - S.pausedMs;

function phaseInfo() {
  const cyc = S.run + S.walk, t = activeMs() / 1000;
  const pos = t % cyc, round = Math.floor(t / cyc) + 1;
  const isRun = pos < S.run;
  const len = isRun ? S.run : S.walk;
  const into = isRun ? pos : pos - S.run;
  return { pos, round, isRun, into, left: len - into, frac: into / len };
}

function saveLive() {
  if (!S) return;
  const { prev, samples, ...rest } = S;
  localStorage.setItem(LIVE_KEY, JSON.stringify({ ...rest, savedAt: Date.now() }));
}

async function start(resumeFrom) {
  if (building) await building;
  if (audio.readyState === 0 || builtKey !== settings.run + ',' + settings.walk) await buildCycle();
  const dc = document.getElementById('btnDiscard'); if (dc) dc.remove();
  $('btnStart').textContent = '開始';
  lastKey = -1;
  S = resumeFrom ? Object.assign(newSession(), resumeFrom, { prev: null, samples: [] }) : newSession();
  if (resumeFrom && S.pauseAt) { S.pausedMs += Date.now() - S.pauseAt; S.pauseAt = null; }

  setAudioSession();
  audio.currentTime = phaseInfo().pos;
  audio.play().then(() => dbg('開始播放')).catch((e) => warn('無法播放提示音：' + e.message));

  showScreen('run');
  setupMediaSession();
  if (settings.gps) startGps();
  if (settings.wake) requestWake();
  tickTimer = setInterval(tick, 250);
  tick();
  saveLive();
}

function pause() {
  if (!S || S.pauseAt) return;
  S.pauseAt = Date.now();
  audio.pause();
  stopGps();
  $('btnPause').textContent = '繼續';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  tick(); saveLive();
}

function resume() {
  if (!S || !S.pauseAt) return;
  S.pausedMs += Date.now() - S.pauseAt;
  S.pauseAt = null;
  audio.currentTime = phaseInfo().pos;
  audio.play().catch((e) => warn('無法播放提示音：' + e.message));
  if (settings.gps) startGps();
  $('btnPause').textContent = '暫停';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  tick(); saveLive();
}

function finish() {
  if (!S) return;
  if (!S.pauseAt) S.pauseAt = Date.now();
  const rec = { at: S.startAt, active: activeMs(), dist: S.dist, rounds: phaseInfo().round,
                run: S.run, walk: S.walk };
  const hist = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
  hist.unshift(rec); localStorage.setItem(HIST_KEY, JSON.stringify(hist.slice(0, 50)));
  localStorage.removeItem(LIVE_KEY);

  audio.pause(); stopGps(); releaseWake(); clearInterval(tickTimer);
  $('summary').innerHTML = statHtml(rec);
  S = null;
  $('btnPause').textContent = '暫停';
  showScreen('done');
  renderHistory();
}

function statHtml(r) {
  const avg = r.dist > 0.05 ? (r.active / 1000) / r.dist : NaN;
  return `<div><b>${hms(r.active)}</b><small>總時間</small></div>
          <div><b>${r.dist.toFixed(2)}</b><small>公里</small></div>
          <div><b>${pace(avg)}</b><small>平均配速</small></div>
          <div><b>${r.rounds}</b><small>輪數</small></div>
          <div><b>${mmss(r.run)}</b><small>跑</small></div>
          <div><b>${mmss(r.walk)}</b><small>走</small></div>`;
}

// ---------- 畫面更新 ----------
let lastSave = 0, lastSync = 0, lastAT = -1, lastATMoved = Date.now();
function tick() {
  if (!S) return;
  const p = phaseInfo(), paused = !!S.pauseAt;
  const box = $('phaseBox');
  box.className = paused ? 'paused' : (p.isRun ? '' : 'walk');
  $('phaseName').textContent = paused ? '已暫停' : (p.isRun ? '跑步' : '走路');
  $('phaseLeft').textContent = mmss(Math.ceil(p.left));
  $('phaseBar').style.width = (p.frac * 100).toFixed(1) + '%';
  $('nextHint').textContent = `下一段：${p.isRun ? '走路 ' + mmss(S.walk) : '跑步 ' + mmss(S.run)}`;
  $('sTotal').textContent = hms(activeMs());
  $('sRound').textContent = p.round;
  $('sDist').textContent = S.dist.toFixed(2);
  $('sAvg').textContent = S.dist > 0.05 ? pace((activeMs() / 1000) / S.dist) : '--';
  $('sPace').textContent = currentPace();
  $('sGps').textContent = !settings.gps ? '關閉' : (S.acc == null ? '搜尋中'
    : (Date.now() - S.gpsAt > 15000 ? '中斷' : '±' + Math.round(S.acc) + 'm'));

  // 切換階段的瞬間、螢幕亮著 → 念「第 N 組」
  const key = p.round * 2 + (p.isRun ? 0 : 1);
  if (key !== lastKey) {
    if (!paused && document.visibilityState === 'visible' && p.into < 1.0)
      sayRound(p.round, p.isRun, p.into, p.isRun ? S.run : S.walk);
    lastKey = key;
  }

  // 音檔位置校正（例如被來電中斷後回來）：最多 10 秒一次、誤差 > 2 秒才校正，避免一直跳動造成無聲
  if (!paused && !audio.paused && document.visibilityState === 'visible' && Date.now() - lastSync > 10000) {
    let diff = audio.currentTime - p.pos;
    if (diff > cycleSec / 2) diff -= cycleSec;
    if (diff < -cycleSec / 2) diff += cycleSec;
    if (Math.abs(diff) > 2) { dbg('校正位置 差 ' + diff.toFixed(1) + 's'); audio.currentTime = p.pos; lastSync = Date.now(); }
  }
  // 卡住偵測：應該在播卻 4 秒沒前進 → 重播
  if (!paused && !audio.paused) {
    if (Math.abs(audio.currentTime - lastAT) > 0.05) { lastAT = audio.currentTime; lastATMoved = Date.now(); }
    else if (Date.now() - lastATMoved > 4000) {
      dbg('播放卡住，重播'); lastATMoved = Date.now();
      audio.pause(); audio.currentTime = p.pos; audio.play().catch((e) => dbg('重播失敗 ' + e.message));
    }
  }
  renderDbg();
  if (Date.now() - lastSave > 5000) { saveLive(); lastSave = Date.now(); }
}

function warn(msg) { const w = $('warn'); w.textContent = msg; w.hidden = !msg; }

// ---------- GPS ----------
function hav(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function onPos(pos) {
  if (!S || S.pauseAt) return;
  const c = pos.coords;
  S.acc = c.accuracy; S.gpsAt = Date.now();
  if (c.accuracy > 35) return;                       // 精度太差的點不採用
  const pt = { lat: c.latitude, lon: c.longitude, t: pos.timestamp, acc: c.accuracy };
  if (!S.prev) { S.prev = pt; return; }
  const d = hav(S.prev, pt), dt = (pt.t - S.prev.t) / 1000;
  if (dt <= 0) return;
  if (d / dt > 7) return;                            // 超過 25 km/h 視為飄移
  if (d < Math.max(4, (pt.acc + S.prev.acc) / 4)) return; // 原地抖動不累加
  S.dist += d / 1000;
  S.prev = pt;
  S.samples.push({ t: pt.t, dist: S.dist });
  const cut = pt.t - 90000;
  while (S.samples.length && S.samples[0].t < cut) S.samples.shift();
}

function currentPace() {
  if (!S || S.samples.length < 2 || S.pauseAt) return '--';
  const a = S.samples[0], b = S.samples[S.samples.length - 1];
  if (Date.now() - b.t > 20000) return '--';
  const km = b.dist - a.dist, sec = (b.t - a.t) / 1000;
  return km > 0.05 ? pace(sec / km) : '--';
}

function startGps() {
  if (!('geolocation' in navigator) || gpsWatch != null) return;
  S.prev = null;  // 暫停期間的移動不計入
  gpsWatch = navigator.geolocation.watchPosition(onPos,
    (e) => { if (e.code === 1) warn('未允許定位，無法記錄距離。可到「設定 > 隱私權 > 定位服務 > Safari 網站」開啟。'); },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
function stopGps() { if (gpsWatch != null) navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; }

// ---------- 螢幕常亮／音訊模式／鎖定畫面控制 ----------
async function requestWake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 不支援就略過 */ }
}
function releaseWake() { if (wakeLock) wakeLock.release().catch(() => {}); wakeLock = null; }

function setAudioSession() {
  if ('audioSession' in navigator) {
    try { navigator.audioSession.type = settings.mix ? 'ambient' : 'playback'; } catch (e) {}
  }
}

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: '跑走間歇', artist: `跑 ${mmss(S.run)}・走 ${mmss(S.walk)}`,
    artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }]
  });
  navigator.mediaSession.setActionHandler('play', () => { if (S && S.pauseAt) resume(); else audio.play(); });
  navigator.mediaSession.setActionHandler('pause', () => pause());
  navigator.mediaSession.playbackState = 'playing';
}

['pause', 'play', 'playing', 'waiting', 'stalled', 'ended', 'error', 'suspend', 'seeking', 'seeked'].forEach((ev) =>
  audio.addEventListener(ev, () => { if (S) dbg('音檔事件 ' + ev); }));
audio.addEventListener('pause', () => {
  if (S && !S.pauseAt) warn('提示音被中斷（可能是來電或其他 App 播放聲音）。時間仍在計算，按畫面任一處恢復提示。');
});
audio.addEventListener('playing', () => warn(''));
document.addEventListener('click', () => {
  if (S && !S.pauseAt && audio.paused) { audio.currentTime = phaseInfo().pos; audio.play().catch(() => {}); }
}, true);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !S) return;
  if (settings.wake && !S.pauseAt) requestWake();
  if (!S.pauseAt && audio.paused) { audio.currentTime = phaseInfo().pos; audio.play().catch(() => {}); }
  if (actx && actx.state !== 'running') actx.resume().catch(() => {});
  tick();
});
window.addEventListener('pagehide', saveLive);

// ---------- 設定畫面 ----------
function renderSetup() {
  $('runOut').textContent = mmss(settings.run);
  $('walkOut').textContent = mmss(settings.walk);
  $('optGps').checked = settings.gps;
  $('optWake').checked = settings.wake;
  $('optMix').checked = settings.mix;
  $('optSay').checked = settings.say;
  $('optDebug').checked = settings.debug;
}

document.querySelectorAll('.stepper').forEach((st) => {
  const key = st.dataset.key;
  st.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    const [lo, hi] = LIMIT[key];
    settings[key] = Math.min(hi, Math.max(lo, settings[key] + Number(b.dataset.d)));
    saveSettings(); renderSetup(); rebuildSoon();
  }));
});
document.querySelectorAll('.presets button').forEach((b) => b.addEventListener('click', () => {
  const [r, w] = b.dataset.p.split(',').map(Number);
  settings.run = r; settings.walk = w; saveSettings(); renderSetup(); rebuildSoon();
}));
['gps', 'wake', 'mix', 'say', 'debug'].forEach((k) => {
  const el = $('opt' + k[0].toUpperCase() + k.slice(1));
  el.addEventListener('change', () => { settings[k] = el.checked; saveSettings(); });
});

function renderHistory() {
  const hist = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
  $('history').innerHTML = hist.length ? hist.map((r) => {
    const d = new Date(r.at);
    return `<li>${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}
      ｜${hms(r.active)}｜${r.dist.toFixed(2)} km｜跑${mmss(r.run)}走${mmss(r.walk)}</li>`;
  }).join('') : '<li>尚無紀錄</li>';
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
}

// 開始／繼續上次
let pendingResume = null;
$('btnStart').addEventListener('click', () => {
  const r = pendingResume; pendingResume = null;
  unlockSpeech();
  if (r) { settings.run = r.run; settings.walk = r.walk; }
  start(r);
});
$('btnPause').addEventListener('click', () => (S && S.pauseAt ? resume() : pause()));

let stopArmed = null;
$('btnStop').addEventListener('click', () => {
  if (stopArmed) { clearTimeout(stopArmed); stopArmed = null; $('btnStop').textContent = '結束'; finish(); return; }
  $('btnStop').textContent = '再按一次結束';
  stopArmed = setTimeout(() => { stopArmed = null; $('btnStop').textContent = '結束'; }, 3000);
});
$('btnBack').addEventListener('click', () => { renderSetup(); showScreen('setup'); });

// ---------- 啟動 ----------
renderSetup();
renderHistory();

// App 若在運動中被系統關掉，重開時可接續（時間照實際經過計算）
const live = JSON.parse(localStorage.getItem(LIVE_KEY) || 'null');
if (live && Date.now() - live.savedAt < 12 * 3600 * 1000) {
  pendingResume = live;
  settings.run = live.run; settings.walk = live.walk; renderSetup();
  const el = (live.pauseAt ?? Date.now()) - live.startAt - live.pausedMs;
  $('btnStart').textContent = `繼續剛才的運動（已 ${hms(el)}）`;
  const discard = document.createElement('button');
  discard.className = 'big'; discard.id = 'btnDiscard'; discard.style.marginTop = '10px'; discard.textContent = '放棄剛才的運動，重新開始';
  discard.addEventListener('click', () => {
    localStorage.removeItem(LIVE_KEY); pendingResume = null;
    $('btnStart').textContent = '開始'; discard.remove();
  });
  $('btnStart').after(discard);
} else if (live) {
  localStorage.removeItem(LIVE_KEY);
}
rebuild();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
