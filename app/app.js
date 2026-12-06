'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|flac)$/i;
const STAGES = ['未着手', '開本スロー', '開本ナチュラル', '閉本ナチュラル'];
const fmt = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const S = {
  tracks: [],
  cur: null,
  segs: [],
  i: 0,
  tok: 0,
  openGen: 0,
  playing: false,
  rec: {},
  res: {},
  prog: load('hanon.progress', {}),
  set: Object.assign({ rate: 1, pauseMult: 1, repeatOne: false, loop: false, auto: false, mic: false }, load('hanon.settings', {})),
};
const M = { stream: null, an: null, buf: null, noise: 0.004 };

/* ---------- 保存（IndexedDB） ---------- */
let dbp;
function db() {
  return (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('hanon', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('tracks', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function store(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction('tracks', mode);
    const rq = fn(t.objectStore('tracks'));
    t.oncomplete = () => res(rq && rq.result);
    t.onerror = t.onabort = () => rej(t.error);
  });
}

/* ---------- ファイル名の解釈と並べ替え ---------- */
function parseName(path) {
  const parts = path.split('/');
  const base = parts.pop().replace(AUDIO_EXT, '');
  const folder = parts.length ? parts[parts.length - 1] : '';
  const seq = +((base.match(/^(\d+)/) || [])[1] || 0);
  const m = base.match(/Unit\s*(\d+)\s*[.\-_]\s*(\d+)/i);
  if (m) return { group: `Unit ${+m[1]}`, major: +m[1], minor: +m[2], seq, label: `${+m[1]}.${+m[2]}`, base };
  return { group: folder || 'その他', major: Infinity, minor: 0, seq, label: base, base };
}
function sortTracks(a, b) {
  const x = a.meta, y = b.meta;
  if (x.major !== y.major) return x.major - y.major;
  if (x.major === Infinity && x.group !== y.group) return x.group.localeCompare(y.group, 'ja', { numeric: true });
  return x.minor - y.minor || x.seq - y.seq || x.base.localeCompare(y.base, 'ja', { numeric: true });
}

/* ---------- 取り込み ---------- */
async function importFiles(files) {
  const list = [...files].filter((f) => AUDIO_EXT.test(f.name));
  if (!list.length) { say('音声ファイルが見つかりませんでした。'); return 0; }
  say(`${list.length} 件を取り込み中…`);
  const known = new Map(S.tracks.map((t) => [t.id, t]));
  let failed = 0;
  for (const f of list) {
    const id = f._path || f.webkitRelativePath || f.name;
    const old = known.get(id);
    if (old && old.size === f.size && old.lastModified === f.lastModified) continue;
    try {
      await store('readwrite', (s) => s.put({ id, blob: f, size: f.size, lastModified: f.lastModified }));
    } catch { failed++; }
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await refresh();
  say(failed
    ? `${list.length - failed} 件を取り込みました。${failed} 件は保存できませんでした（空き容量を確認してください）。`
    : `${list.length} 件を取り込みました。`);
  return list.length - failed;
}

function readEntry(entry, prefix, out) {
  return new Promise((res) => {
    if (entry.isFile) {
      entry.file((f) => { f._path = prefix + f.name; out.push(f); res(); }, () => res());
    } else if (entry.isDirectory) {
      const rd = entry.createReader();
      const all = [];
      const step = () => rd.readEntries(async (es) => {
        if (!es.length) {
          for (const e of all) await readEntry(e, `${prefix}${entry.name}/`, out);
          res();
        } else { all.push(...es); step(); }
      }, () => res());
      step();
    } else res();
  });
}

async function refresh() {
  const rows = (await store('readonly', (s) => s.getAll())) || [];
  S.tracks = rows.map((r) => ({ id: r.id, size: r.size, lastModified: r.lastModified, meta: parseName(r.id) })).sort(sortTracks);
  renderList();
  $('#empty').hidden = S.tracks.length > 0 && !!S.cur;
  if (S.tracks.length && !S.cur) $('#empty').querySelector('.big').textContent = '左の一覧からユニットを選んでください';
}

/* ---------- 無音検出による文単位の分割 ---------- */
function detectSegments(buf) {
  const sr = buf.sampleRate;
  const ch = buf.getChannelData(0);
  const frame = Math.floor(sr * 0.01);
  const n = Math.floor(ch.length / frame);
  const thr = Math.pow(10, -35 / 20);
  const runs = [];
  let start = -1;
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let k = f * frame, e = k + frame; k < e; k++) sum += ch[k] * ch[k];
    const loud = Math.sqrt(sum / frame) > thr;
    if (loud && start < 0) start = f;
    if (!loud && start >= 0) { runs.push([start, f]); start = -1; }
  }
  if (start >= 0) runs.push([start, n]);
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && (r[0] - last[1]) * 0.01 < 0.6) last[1] = r[1];
    else merged.push([...r]);
  }
  const voiced = merged.filter((r) => (r[1] - r[0]) * 0.01 >= 0.08);
  const dur = buf.duration;
  return voiced.map((r, k) => {
    const s = Math.max(0, r[0] * 0.01 - 0.08);
    const nextStart = k < voiced.length - 1 ? voiced[k + 1][0] * 0.01 - 0.08 : dur;
    const e = Math.min(r[1] * 0.01 + 0.12, nextStart);
    return { start: +s.toFixed(3), end: +e.toFixed(3), gap: +Math.max(0.3, nextStart - e).toFixed(3) };
  });
}

async function analyse(blob) {
  const ab = await blob.arrayBuffer();
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(1, 1, 44100);
  const buf = await new Promise((res, rej) => {
    const p = ctx.decodeAudioData(ab, res, rej);
    if (p && p.then) p.then(res, rej);
  });
  return { segments: detectSegments(buf), duration: buf.duration };
}

/* ---------- ユニットを開く ---------- */
async function openTrack(id, autoplay) {
  stop();
  const gen = ++S.openGen;
  const rec = await store('readonly', (s) => s.get(id));
  if (!rec || gen !== S.openGen) return;
  if (!rec.segments) {
    say('文の区切りを解析中…');
    try {
      Object.assign(rec, await analyse(rec.blob));
      await store('readwrite', (s) => s.put(rec));
    } catch (e) {
      if (gen === S.openGen) say('この音声は解析できませんでした。');
      return;
    }
    if (gen !== S.openGen) return;
  }
  stop();
  Object.values(S.rec).forEach((u) => URL.revokeObjectURL(u));
  S.rec = {}; S.res = {}; S.i = 0;
  const au = $('#au');
  if (au.src) URL.revokeObjectURL(au.src);
  au.src = URL.createObjectURL(rec.blob);
  S.cur = { id, meta: parseName(id), duration: rec.duration };
  S.segs = rec.segments;
  save('hanon.last', id);
  document.body.classList.add('playing-view');
  $('#empty').hidden = true;
  $('#player').hidden = false;
  say(S.segs.length ? '' : '音声の区切りが見つかりませんでした。');
  renderList(); renderPlayer();
  if (autoplay) play();
}

/* ---------- 再生エンジン ---------- */
function playRange(a, b, tok) {
  return new Promise((res) => {
    const au = $('#au');
    au.playbackRate = S.set.rate;
    let ready = au.readyState >= 1;
    if (ready) au.currentTime = a;
    else au.addEventListener('loadedmetadata', () => { if (tok === S.tok) au.currentTime = a; ready = true; }, { once: true });
    const p = au.play();
    if (p) p.catch(() => { if (tok === S.tok) { say('再生を開始できませんでした。もう一度 ▶ を押してください。'); stop(); } });
    let acc = 0, cnt = 0;
    const t = setInterval(() => {
      if (tok !== S.tok) { clearInterval(t); res(); return; }
      if (!ready) return;
      if (M.an && S.set.mic) { acc += micLevel(); cnt++; }
      if (au.currentTime >= b || au.ended) {
        clearInterval(t);
        au.pause();
        if (cnt > 5) M.noise = M.noise * 0.5 + (acc / cnt) * 0.5;
        res();
      }
    }, 15);
  });
}

function micLevel() {
  M.an.getFloatTimeDomainData(M.buf);
  let s = 0;
  for (let k = 0; k < M.buf.length; k++) s += M.buf[k] * M.buf[k];
  return Math.sqrt(s / M.buf.length);
}

function listenFor(ms, tok, i) {
  return new Promise((res) => {
    const useMic = !!(M.stream && S.set.mic);
    const thr = Math.max(0.012, M.noise * 3);
    const t0 = performance.now();
    let voiced = 0, last = -1, prev = t0, rec = null, cancelled = false;
    const chunks = [];
    if (useMic && window.MediaRecorder) {
      try {
        rec = new MediaRecorder(M.stream);
        rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        rec.onstop = () => {
          if (!chunks.length || cancelled) return;
          if (S.rec[i]) URL.revokeObjectURL(S.rec[i]);
          S.rec[i] = URL.createObjectURL(new Blob(chunks, { type: rec.mimeType }));
          renderSegs();
        };
        rec.start();
      } catch { rec = null; }
    }
    const bar = $('#bar'), remain = $('#remain');
    const t = setInterval(() => {
      const now = performance.now();
      const el = now - t0;
      if (useMic && M.an && micLevel() > thr) { voiced += now - prev; last = el; }
      prev = now;
      bar.style.width = `${Math.min(100, (el / ms) * 100)}%`;
      remain.textContent = `残り ${Math.max(0, (ms - el) / 1000).toFixed(1)} 秒`;
      if (tok !== S.tok || el >= ms) {
        clearInterval(t);
        cancelled = tok !== S.tok;
        if (rec && rec.state !== 'inactive') rec.stop();
        if (!useMic || tok !== S.tok) return res(null);
        res(voiced < 240 ? 'none' : last >= ms - 120 ? 'late' : 'ok');
      }
    }, 30);
  });
}

async function run(tok) {
  while (tok === S.tok && S.segs.length) {
    const i = S.i;
    const seg = S.segs[i];
    setPhase('model');
    renderSegs(true);
    await playRange(seg.start, seg.end, tok);
    if (tok !== S.tok) return;
    setPhase('you');
    const r = await listenFor((seg.gap / S.set.rate) * S.set.pauseMult * 1000, tok, i);
    if (tok !== S.tok) return;
    if (r) { S.res[i] = r; renderSegs(); }
    if (S.set.repeatOne) continue;
    if (i < S.segs.length - 1) { S.i = i + 1; continue; }
    finishPass();
    if (S.set.loop) { S.i = 0; S.res = {}; continue; }
    const idx = S.tracks.findIndex((t) => t.id === S.cur.id);
    if (S.set.auto && idx >= 0 && idx < S.tracks.length - 1) { openTrack(S.tracks[idx + 1].id, true); return; }
    S.i = 0;
    stop();
    return;
  }
}

function finishPass() {
  const p = (S.prog[S.cur.id] ||= { stage: 0, plays: 0 });
  p.plays++;
  const vals = Object.values(S.res);
  if (vals.length === S.segs.length) p.score = Math.round((vals.filter((v) => v === 'ok').length / vals.length) * 100);
  save('hanon.progress', S.prog);
  renderList(); renderPlayer();
  say(p.score != null && vals.length === S.segs.length ? `1周完了。ポーズ内に言えた割合は ${p.score}% でした。` : '1周完了。');
}

function play() {
  if (!S.cur || !S.segs.length) return;
  $('#au2').pause();
  S.playing = true;
  const tok = ++S.tok;
  renderCtrl();
  run(tok);
}
function stop() {
  S.tok++;
  S.playing = false;
  $('#au').pause();
  $('#au2').pause();
  setPhase('idle');
  renderCtrl();
}
function jump(i, autoplay) {
  if (!S.segs.length) return;
  S.i = Math.max(0, Math.min(S.segs.length - 1, i));
  if (autoplay || S.playing) play(); else renderSegs(true);
}

async function compare(i) {
  if (!S.rec[i]) { say('この文の録音はまだありません。'); return; }
  stop();
  S.i = i;
  const tok = ++S.tok;
  const seg = S.segs[i];
  setPhase('model'); renderSegs(true);
  await playRange(seg.start, seg.end, tok);
  if (tok !== S.tok) return;
  setPhase('mine');
  const a2 = $('#au2');
  a2.src = S.rec[i];
  await new Promise((res) => {
    const done = () => { a2.onended = a2.onerror = null; clearInterval(t); res(); };
    const t = setInterval(() => { if (tok !== S.tok) { a2.pause(); done(); } }, 50);
    a2.onended = a2.onerror = done;
    const p = a2.play();
    if (p) p.catch(done);
  });
  if (tok === S.tok) setPhase('idle');
}

/* ---------- マイク ---------- */
async function toggleMic() {
  stop();
  if (S.set.mic && M.stream) {
    M.stream.getTracks().forEach((t) => t.stop());
    M.stream = null; M.an = null;
    if (M.ctx) { M.ctx.close(); M.ctx = null; }
    S.set.mic = false;
  } else {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { say('このブラウザではマイクを使えません（https または localhost で開く必要があります）。'); return; }
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    try {
      M.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch {
      ctx.close();
      say('マイクの使用が許可されませんでした。'); return;
    }
    M.ctx = ctx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    M.an = M.ctx.createAnalyser();
    M.an.fftSize = 1024;
    M.buf = new Float32Array(M.an.fftSize);
    M.ctx.createMediaStreamSource(M.stream).connect(M.an);
    S.set.mic = true;
    say('マイクを使用中。お手本の音を拾わないよう、イヤホンで練習してください。');
  }
  save('hanon.settings', S.set);
  renderCtrl();
}

/* ---------- 描画 ---------- */
function say(t) { $('#msg').textContent = t; if (!S.cur && t) $('#store').dataset.msg = t; renderStore(); }

function renderStore() {
  const total = S.tracks.reduce((a, t) => a + (t.size || 0), 0);
  $('#store').innerHTML = S.tracks.length
    ? `<span>${S.tracks.length} 件・${(total / 1048576).toFixed(1)} MB（この端末内のみ）</span><span class="fbtn">${Object.keys(S.prog).length ? '<button id="resetAll" type="button">記録をリセット</button>' : ''}<button id="wipe" type="button">音声を削除</button></span>`
    : `<span>${esc($('#store').dataset.msg || '音声は未登録です')}</span>`;
}

function statusText(p) {
  if (!p) return STAGES[0];
  const score = p.score != null ? `${p.score}%` : '';
  if (!p.stage) return p.plays ? `${p.plays}周 ${score}`.trim() : STAGES[0];
  return `${STAGES[p.stage]} ${score}`.trim();
}

function resetProgress(ids) {
  for (const id of ids) delete S.prog[id];
  save('hanon.progress', S.prog);
  if (S.cur && ids.includes(S.cur.id)) { S.res = {}; renderPlayer(); }
  renderList();
}

function renderList() {
  let html = '', grp = null;
  for (const t of S.tracks) {
    if (t.meta.group !== grp) {
      grp = t.meta.group;
      const has = S.tracks.some((x) => x.meta.group === grp && S.prog[x.id]);
      html += `<div class="grp"><span>${esc(grp)}</span>${has ? `<button type="button" class="rst" data-grp="${esc(grp)}" aria-label="${esc(grp)} の記録をリセット">リセット</button>` : ''}</div>`;
    }
    const p = S.prog[t.id];
    const st = statusText(p);
    html += `<button type="button" class="trk${S.cur && S.cur.id === t.id ? ' cur' : ''}" data-id="${esc(t.id)}">
      <span class="nm"><b>${esc(t.meta.label)}</b><small>${esc(t.meta.base)}</small></span>
      <span class="st${p && p.stage === 3 ? ' done' : ''}">${esc(st)}</span></button>`;
  }
  $('#list').innerHTML = html;
  renderStore();
}

function renderPlayer() {
  $('#tTitle').textContent = S.cur.meta.major === Infinity ? S.cur.meta.label : `Unit ${S.cur.meta.label}`;
  $('#tSub').textContent = `${S.cur.id}　${fmt(S.cur.duration || 0)}・${S.segs.length} 文`;
  const stage = (S.prog[S.cur.id] || {}).stage || 0;
  $('#stages').innerHTML = STAGES.map((s, k) => `<button type="button" data-stage="${k}" aria-pressed="${k === stage}">${s}</button>`).join('')
    + (S.prog[S.cur.id] ? '<button type="button" id="rstOne" class="rst">記録を消す</button>' : '');
  renderSegs(true);
  renderCtrl();
}

const RS = { ok: ['ok', '言えた'], late: ['late', 'はみ出し'], none: ['none', '無言'] };
function renderSegs(scroll) {
  const max = Math.max(1, ...S.segs.map((s) => s.end - s.start));
  $('#segs').innerHTML = S.segs.map((s, k) => {
    const r = RS[S.res[k]];
    return `<li data-i="${k}" class="${k === S.i ? 'cur' : ''}">
      <span class="no">${k + 1}</span><span class="tm">${fmt(s.start)}</span>
      <span class="len"><i style="width:${(((s.end - s.start) / max) * 100).toFixed(0)}%"></i></span>
      <span class="rs ${r ? r[0] : ''}">${r ? r[1] : ''}</span>
      ${S.rec[k] ? `<button type="button" class="ear" data-cmp="${k}" aria-label="${k + 1} 番の録音を聞く">聞く</button>` : '<span></span>'}</li>`;
  }).join('');
  if (scroll) { const c = $('#segs li.cur'); if (c) c.scrollIntoView({ block: 'nearest' }); }
}

function setPhase(p) {
  const now = $('#now');
  now.classList.toggle('you', p === 'you');
  $('#phase').textContent = { idle: '停止中', model: `お手本（${S.i + 1} / ${S.segs.length}）`, you: 'あなたの番', mine: 'あなたの録音' }[p];
  if (p !== 'you') { $('#bar').style.width = '0%'; $('#remain').textContent = ''; }
}

function renderCtrl() {
  const b = $('#play');
  b.textContent = S.playing ? '❚❚' : '▶';
  b.setAttribute('aria-label', S.playing ? '一時停止' : '再生');
  $('#rep').setAttribute('aria-pressed', S.set.repeatOne);
  $('#mic').setAttribute('aria-pressed', !!(S.set.mic && M.stream));
  $('#mic').textContent = S.set.mic && M.stream ? 'マイク使用中' : 'マイクを使う';
  $('#rate').value = String(S.set.rate);
  $('#pause').value = S.set.pauseMult;
  $('#pauseOut').textContent = `×${(+S.set.pauseMult).toFixed(1)}`;
  $('#loop').checked = S.set.loop;
  $('#auto').checked = S.set.auto;
}

/* ---------- 操作 ---------- */
function bind() {
  if (!('webkitdirectory' in $('#inDir'))) $('#btnDir').hidden = true;
  $('#btnDir').onclick = () => $('#inDir').click();
  $('#btnFiles').onclick = () => $('#inFiles').click();
  for (const id of ['#inDir', '#inFiles']) $(id).onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };

  $('#list').onclick = (e) => {
    const r = e.target.closest('[data-grp]');
    if (r) {
      const g = r.dataset.grp;
      if (confirm(`${g} の練習記録（段階・周回数・%）を消します。よろしいですか？`)) resetProgress(S.tracks.filter((t) => t.meta.group === g).map((t) => t.id));
      return;
    }
    const b = e.target.closest('.trk');
    if (b) openTrack(b.dataset.id);
  };
  $('#store').onclick = async (e) => {
    if (e.target.id === 'resetAll') {
      if (confirm('すべてのユニットの練習記録（段階・周回数・%）を消します。音声は残ります。よろしいですか？')) resetProgress(Object.keys(S.prog));
      return;
    }
    if (e.target.id !== 'wipe') return;
    if (!confirm('取り込んだ音声をこの端末からすべて削除します。練習の記録は残ります。よろしいですか？')) return;
    stop();
    await store('readwrite', (s) => s.clear());
    S.cur = null; S.segs = [];
    $('#player').hidden = true; $('#empty').hidden = false;
    document.body.classList.remove('playing-view');
    refresh();
  };
  $('#back').onclick = () => { stop(); document.body.classList.remove('playing-view'); };
  $('#stages').onclick = (e) => {
    if (e.target.id === 'rstOne') { resetProgress([S.cur.id]); return; }
    const b = e.target.closest('[data-stage]');
    if (!b) return;
    (S.prog[S.cur.id] ||= { stage: 0, plays: 0 }).stage = +b.dataset.stage;
    save('hanon.progress', S.prog);
    renderPlayer(); renderList();
  };
  $('#segs').onclick = (e) => {
    const c = e.target.closest('[data-cmp]');
    if (c) return compare(+c.dataset.cmp);
    const li = e.target.closest('li');
    if (li) jump(+li.dataset.i, true);
  };
  $('#play').onclick = () => (S.playing ? stop() : play());
  $('#prev').onclick = () => jump(S.i - 1);
  $('#next').onclick = () => jump(S.i + 1);
  $('#cmp').onclick = () => compare(S.i);
  $('#rep').onclick = () => { S.set.repeatOne = !S.set.repeatOne; save('hanon.settings', S.set); renderCtrl(); };
  $('#mic').onclick = toggleMic;
  $('#rate').onchange = (e) => { S.set.rate = +e.target.value; save('hanon.settings', S.set); };
  $('#pause').oninput = (e) => { S.set.pauseMult = +e.target.value; save('hanon.settings', S.set); renderCtrl(); };
  $('#loop').onchange = (e) => { S.set.loop = e.target.checked; save('hanon.settings', S.set); };
  $('#auto').onchange = (e) => { S.set.auto = e.target.checked; save('hanon.settings', S.set); };

  document.addEventListener('keydown', (e) => {
    if (!S.cur || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    const k = e.key;
    if (k === ' ') { e.preventDefault(); S.playing ? stop() : play(); }
    else if (k === 'ArrowLeft') jump(S.i - 1);
    else if (k === 'ArrowRight') jump(S.i + 1);
    else if (k === 'r' || k === 'R') $('#rep').click();
    else if (k === 'ArrowUp' || k === 'ArrowDown') {
      e.preventDefault();
      const idx = S.tracks.findIndex((t) => t.id === S.cur.id) + (k === 'ArrowUp' ? -1 : 1);
      if (S.tracks[idx]) openTrack(S.tracks[idx].id);
    }
  });

  const unlock = () => {
    const n = 2205, v = new DataView(new ArrayBuffer(44 + n * 2));
    const w = (o, s) => [...s].forEach((c, k) => v.setUint8(o + k, c.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 44100, true); v.setUint32(28, 88200, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
    const a2 = $('#au2');
    a2.src = URL.createObjectURL(new Blob([v.buffer], { type: 'audio/wav' }));
    const p = a2.play();
    if (p) p.catch(() => {});
  };
  window.addEventListener('pointerdown', unlock, { once: true });

  let depth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; document.body.classList.add('drag'); });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; document.body.classList.remove('drag'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0; document.body.classList.remove('drag');
    const items = [...(e.dataTransfer.items || [])].map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
    if (items.length) {
      const out = [];
      for (const en of items) await readEntry(en, '', out);
      importFiles(out);
    } else importFiles(e.dataTransfer.files);
  });
}

async function init() {
  bind();
  S.set.mic = false;
  renderCtrl();
  await refresh();
  const last = load('hanon.last', null);
  if (last && S.tracks.some((t) => t.id === last) && window.matchMedia('(min-width: 721px)').matches) openTrack(last);
}

window.hanon = { importFiles, S };
init();
