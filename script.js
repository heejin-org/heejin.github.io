// video-to-3d — playground and page behaviour. No dependencies; the 3D viewer
// (viewer.js + vendor/three) is loaded the first time a scene has to be shown.
'use strict';

const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ───────────────────────────── settings

const DEFAULTS = {
  endpoint: '', // none until the user says where their server is
  apiKey: '',
  model: '',
  fps: '',
  maxFrames: '',
  pipeline: '',
  format: 'glb',
  confidence: '',
  maxPoints: '',
  cameras: true,
};
const STORE = 'video-to-3d-settings';

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}
let settings = loadSettings();

function saveSettings(next) {
  settings = { ...DEFAULTS, ...next };
  try {
    localStorage.setItem(STORE, JSON.stringify(settings));
  } catch {}
}

// http://host:8888/v1/images/edits -> http://host:8888/v1 (the model list lives next to it)
function apiBase(endpoint) {
  const trimmed = endpoint.replace(/\/+$/, '');
  if (/\/images\/edits$/.test(trimmed)) return trimmed.replace(/\/images\/edits$/, '');
  try {
    return new URL(endpoint).origin + '/v1';
  } catch {
    return trimmed;
  }
}

function authHeaders(s = settings) {
  return s.apiKey ? { Authorization: 'Bearer ' + s.apiKey } : {};
}

function toast(message) {
  const t = $('toast');
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2400);
}

// ───────────────────────────── connection status

async function fetchJson(url, s, timeoutMs = 4000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: authHeaders(s), signal: ctl.signal });
    const data = await res.json().catch(() => null);
    return { res, data };
  } finally {
    clearTimeout(timer);
  }
}

// Why a request to the endpoint cannot even leave the browser, in words.
function unreachableReason(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return 'That endpoint is not a valid URL. Open Settings to fix it.';
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (location.protocol === 'https:' && url.protocol === 'http:' && !local) {
    return 'This page is served over HTTPS, and browsers block plain http:// requests to other machines. Use an https:// endpoint (a tunnel or gateway), or open this page from your own machine.';
  }
  if (local) {
    return 'If the server is running, your browser may be asking for permission to reach devices on your local network: allow it for this site. Safari blocks local servers from HTTPS pages altogether.';
  }
  return 'Check the address, that the server is running, and that it allows requests from web pages (CORS).';
}

// { ok, label, detail }. The label says online or not, and never which model file the server runs.
async function probe(s = settings) {
  if (!s.endpoint) return { ok: false, unset: true, label: 'offline', detail: 'No API endpoint yet: enter the address of your video-to-3D server in Settings.' };
  const base = apiBase(s.endpoint);
  try {
    const { res } = await fetchJson(base + '/models', s);
    if (res.status === 401 || res.status === 403) return { ok: false, label: 'key rejected', detail: 'The server answered, but refused the API key. Set it in Settings.' };
    if (!res.ok) return { ok: false, label: 'error ' + res.status, detail: `The server answered ${res.status} for ${base}/models.` };
    return { ok: true, label: 'online', detail: '' };
  } catch {
    return { ok: false, label: 'offline', detail: 'No answer from the server. ' + unreachableReason(s.endpoint) };
  }
}

async function refreshConnection() {
  const conn = $('conn');
  conn.className = 'conn';
  $('conn-text').textContent = 'checking';
  const state = await probe();
  conn.className = 'conn ' + (state.ok ? 'ok' : 'bad');
  $('conn-text').textContent = state.label;
  conn.title = state.ok ? `Connected to ${settings.endpoint}` : state.unset ? 'No API endpoint set' : `Cannot reach ${settings.endpoint}`;
  $('offline').hidden = state.ok;
  $('offline-text').textContent = state.detail;
  $('btn-retry').hidden = !!state.unset;
  return state;
}

// ───────────────────────────── settings dialog

const dlg = $('dlg-settings');
const form = $('settings-form');

function fillSettingsForm(s) {
  form.endpoint.value = s.endpoint;
  form.apiKey.value = s.apiKey;
  form.model.value = s.model;
  form.fps.value = s.fps;
  form.maxFrames.value = s.maxFrames;
  form.pipeline.value = s.pipeline;
  form.format.value = s.format;
  form.confidence.value = s.confidence;
  form.maxPoints.value = s.maxPoints;
  form.cameras.checked = !!s.cameras;
  $('test-result').textContent = '';
  $('test-result').className = 'status';
}

function readSettingsForm() {
  return {
    endpoint: form.endpoint.value.trim(),
    apiKey: form.apiKey.value.trim(),
    model: form.model.value.trim(),
    fps: form.fps.value.trim(),
    maxFrames: form.maxFrames.value.trim(),
    pipeline: form.pipeline.value,
    format: form.format.value,
    confidence: form.confidence.value.trim(),
    maxPoints: form.maxPoints.value.trim(),
    cameras: form.cameras.checked,
  };
}


function openSettings() {
  fillSettingsForm(settings);
  dlg.showModal();
}
$('btn-settings').addEventListener('click', openSettings);
$$('[data-open-settings]').forEach((b) => b.addEventListener('click', openSettings));
$$('[data-close]', dlg).forEach((b) => b.addEventListener('click', () => dlg.close()));
dlg.addEventListener('click', (e) => {
  if (e.target === dlg) dlg.close(); // click on the backdrop
});

$('btn-reset').addEventListener('click', () => fillSettingsForm(DEFAULTS));
// the usual local address, one click instead of typing it
$('btn-local').addEventListener('click', (e) => {
  form.endpoint.value = e.currentTarget.textContent;
  form.endpoint.focus();
});

$('btn-test').addEventListener('click', async () => {
  const out = $('test-result');
  out.className = 'status spin';
  out.textContent = 'Connecting…';
  const state = await probe(readSettingsForm());
  out.className = 'status ' + (state.ok ? 'ok' : 'bad');
  out.textContent = state.ok ? 'Connected.' : state.unset ? 'Enter an API endpoint first.' : state.detail;
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const next = readSettingsForm();
  try {
    if (next.endpoint) new URL(next.endpoint);
  } catch {
    $('test-result').className = 'status bad';
    $('test-result').textContent = 'The endpoint is not a valid URL.';
    return;
  }
  saveSettings(next);
  dlg.close();
  toast('Settings saved');
  refreshConnection();
  // videos dropped before there was an endpoint have been waiting for one
  for (const j of jobs) if (j.status === 'error' && j.error === UNREACHED) j.status = 'queued';
  renderQueue();
  pump();
});

// ───────────────────────────── formatting

function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function fmtSeconds(s) {
  return s < 60 ? s.toFixed(s < 10 ? 1 : 0) + ' s' : Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s';
}
function fmtBytes(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
}
function fmtCount(n) {
  return n >= 1e6 ? (n / 1e6).toFixed(2) + ' M' : n >= 1e3 ? Math.round(n / 1e3) + ' k' : String(n);
}

// ───────────────────────────── the request

const VIDEO_TYPES = /^video\//;
const VIDEO_NAMES = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|mpg|mpeg|ts|3gp)$/i;
const IMAGE_TYPES = /^image\/(png|jpeg|webp|bmp)$/;
const IMAGE_NAMES = /\.(png|jpe?g|webp|bmp)$/i;
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // what the server takes
// a scene from disk is not reconstructed: it is opened in the viewer, to look at or to edit
const SCENE_NAMES = /\.(glb|ply)$/i;

// The form fields of a request, as the settings describe it. The video itself
// (or each of the pictures) is an `image` file part.
function buildFields() {
  const fields = {};
  if (settings.model) fields.model = settings.model;
  if (settings.fps !== '') fields.fps = Number(settings.fps);
  if (settings.maxFrames !== '') fields.max_frames = Number(settings.maxFrames);
  if (settings.pipeline) fields.pipeline = settings.pipeline;
  if (settings.confidence !== '') fields.confidence = Number(settings.confidence);
  if (settings.maxPoints !== '') fields.max_points = Number(settings.maxPoints);
  if (!settings.cameras) fields.cameras = false;
  if (settings.format !== 'glb') fields.output_format = settings.format;
  return fields;
}

// base64 -> bytes, for a gateway that answers with OpenAI's images object instead of the file
function decodeBase64(text) {
  const bin = atob(text.replace(/^data:[^,]*,/, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Sends one video (or one set of pictures) and resolves to { blob, format, info } once the scene has arrived.
async function requestScene(job, signal, onProgress) {
  const body = new FormData();
  for (const file of job.files) body.append('image', file, file.name);
  for (const [k, v] of Object.entries(job.fields)) body.append(k, String(v));

  const res = await fetch(job.endpoint, { method: 'POST', headers: authHeaders(), body, signal });
  if (!res.ok) {
    let message = `The server answered ${res.status}.`;
    try {
      const err = await res.json();
      if (err && err.error && err.error.message) message = err.error.message;
    } catch {}
    if (res.status === 401 || res.status === 403) message = message.replace(/\.?$/, '.') + ' Check the API key in Settings.';
    if (res.status === 413) message = 'The server refused the upload as too large. Trim the video, or send fewer pictures.';
    throw new Error(message);
  }

  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(received, total);
  }

  const type = (res.headers.get('content-type') || '').split(';')[0].trim();
  const info = {
    points: Number(res.headers.get('x-scene-points')) || 0,
    cameras: Number(res.headers.get('x-scene-cameras')) || 0,
    frameSize: res.headers.get('x-scene-frame-size') || '',
    cost: res.headers.get('x-gateway-cost-usd'),
  };
  if (type === 'application/json') {
    const data = JSON.parse(await new Blob(chunks).text());
    const b64 = data && data.data && data.data[0] && data.data[0].b64_json;
    if (!b64) throw new Error('The server answered with JSON that holds no scene (data[0].b64_json).');
    const scene = data.scene || {};
    return {
      blob: new Blob([decodeBase64(b64)]),
      format: data.output_format || job.format,
      info: { ...info, points: scene.points || 0, cameras: scene.frames || 0, frameSize: scene.frame_width ? `${scene.frame_width}x${scene.frame_height}` : '' },
    };
  }
  const format = type === 'model/gltf-binary' ? 'glb' : job.format;
  return { blob: new Blob(chunks, { type: type || 'application/octet-stream' }), format, info };
}

// ───────────────────────────── the queue: one video, one scene, one at a time

const UNREACHED = 'Could not reach the server.';

// The working animation over the stage: the maze game of chase.js.
function setBusy(on) {
  $('stage-busy').hidden = !on;
  if (on) Chase.start($('chase'));
  else Chase.stop();
}

const jobs = []; // { id, files, name, thumb, stem, status, error, fields, endpoint, format, result, took }
let nextId = 1;
let running = null; // { job, controller, t0, timer }
let shownId = 0;

function setStatus(text, cls = '') {
  const el = $('status');
  el.className = 'status ' + cls;
  el.textContent = text;
}

function renderQueue() {
  const list = $('queue');
  list.textContent = '';
  for (const job of jobs) {
    const li = document.createElement('li');
    if (job.id === shownId) li.className = 'current';

    const img = document.createElement('img');
    img.src = job.thumb;
    img.alt = '';

    const text = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'q-name';
    name.textContent = job.name;
    const state = document.createElement('div');
    state.className = 'q-state';
    if (job.status === 'queued') state.textContent = 'waiting';
    else if (job.status === 'running') state.textContent = 'reconstructing…';
    else if (job.status === 'stopped') state.textContent = 'stopped';
    else if (job.status === 'error') {
      state.textContent = job.error;
      state.classList.add('bad');
    } else {
      const r = job.result;
      state.textContent = [r.info.points ? fmtCount(r.info.points) + ' points' : '', r.info.cameras ? r.info.cameras + ' frames' : '', fmtBytes(r.blob.size), job.local ? 'opened from disk' : fmtSeconds(job.took)].filter(Boolean).join(' · ');
      state.classList.add('ok');
    }
    text.append(name, state);

    const btns = document.createElement('div');
    btns.className = 'q-btns';
    const button = (label, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', fn);
      btns.append(b);
    };
    if (job.status === 'done' && job.id !== shownId) button('View', 'Show this scene in the viewer', () => showJob(job));
    if (job.status === 'error' || job.status === 'stopped') button('Retry', 'Send it again', () => retryJob(job));
    if (job.status !== 'running') button('✕', 'Remove', () => removeJob(job));

    li.append(img, text, btns);
    list.append(li);
  }
}

// A frame of the video for the list, once the browser has decoded one; the logo until then
// (and for good, when the browser cannot play the file - the server may still).
function videoThumb(job) {
  const url = URL.createObjectURL(job.files[0]);
  const video = document.createElement('video');
  const done = () => {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  };
  video.muted = true;
  video.preload = 'auto';
  video.addEventListener('loadeddata', () => (video.currentTime = Math.min(0.5, (video.duration || 1) / 2)));
  video.addEventListener('seeked', () => {
    try {
      const size = 104;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const scale = Math.max(size / video.videoWidth, size / video.videoHeight);
      const w = video.videoWidth * scale, h = video.videoHeight * scale;
      canvas.getContext('2d').drawImage(video, (size - w) / 2, (size - h) / 2, w, h);
      job.thumb = canvas.toDataURL('image/jpeg', 0.8);
      if (video.duration && isFinite(video.duration)) job.seconds = video.duration;
      if (jobs.includes(job)) renderQueue();
    } catch {}
    done();
  });
  video.addEventListener('error', done);
  video.src = url;
}

function addFiles(files) {
  let added = 0;
  let skipped = '';
  let opened = null;
  const pictures = [];
  for (const file of files) {
    if (SCENE_NAMES.test(file.name)) {
      const format = file.name.split('.').pop().toLowerCase();
      opened = {
        id: nextId++,
        files: [file],
        name: file.name,
        thumb: 'logo.svg',
        stem: file.name.replace(/\.[^.]+$/, '') || 'scene',
        status: 'done',
        local: true,
        format,
        result: { blob: file, format, info: {}, url: URL.createObjectURL(file) },
      };
      jobs.push(opened);
      continue;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      skipped = `${file.name} is over 1 GB: trim it first.`;
      continue;
    }
    if (IMAGE_TYPES.test(file.type) || IMAGE_NAMES.test(file.name)) {
      pictures.push(file.name ? file : new File([file], `pasted-${nextId}-${pictures.length + 1}.png`, { type: file.type }));
      continue;
    }
    if (!VIDEO_TYPES.test(file.type) && !VIDEO_NAMES.test(file.name)) {
      skipped = `${file.name || 'That file'} is not a video, nor a picture (PNG, JPEG, WebP, BMP), nor a .glb or .ply scene.`;
      continue;
    }
    const job = {
      id: nextId++,
      files: [file],
      name: file.name,
      thumb: 'logo.svg',
      stem: file.name.replace(/\.[^.]+$/, '') || 'scene',
      status: 'queued',
    };
    jobs.push(job);
    videoThumb(job);
    added++;
  }
  // pictures that arrive together are views of one place: one scene
  if (pictures.length) {
    pictures.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const stem = pictures[0].name.replace(/\.[^.]+$/, '') || 'scene';
    jobs.push({
      id: nextId++,
      files: pictures,
      name: pictures.length === 1 ? pictures[0].name : `${pictures.length} pictures: ${pictures[0].name} …`,
      thumb: URL.createObjectURL(pictures[0]),
      ownThumb: true,
      stem: pictures.length === 1 ? stem : stem + '-scene',
      status: 'queued',
    });
    added++;
  }
  if (skipped) setStatus(skipped, 'bad');
  else if (added || opened) setStatus('');
  if (added) {
    renderQueue();
    pump();
  }
  if (opened) showJob(opened);
}

function removeJob(job) {
  const i = jobs.indexOf(job);
  if (i < 0) return;
  jobs.splice(i, 1);
  if (job.ownThumb) URL.revokeObjectURL(job.thumb);
  if (job.result) URL.revokeObjectURL(job.result.url);
  if (job.id === shownId) {
    shownId = 0;
    const other = [...jobs].reverse().find((j) => j.status === 'done');
    if (other) showJob(other);
    else clearViewer();
  }
  renderQueue();
}

function retryJob(job) {
  job.status = 'queued';
  job.error = '';
  renderQueue();
  pump();
}

// Starts the next waiting video, if nothing is being reconstructed.
async function pump() {
  if (running) return;
  const job = jobs.find((j) => j.status === 'queued');
  if (!job) return;

  if (!settings.endpoint) {
    setStatus('Set the API endpoint first: your videos wait here until then.', 'bad');
    openSettings();
    return;
  }
  job.fields = buildFields();
  job.endpoint = settings.endpoint;
  job.format = settings.format;
  job.status = 'running';

  const controller = new AbortController();
  const t0 = performance.now();
  running = { job, controller };
  const waiting = jobs.filter((j) => j.status === 'queued').length;
  const bytes = job.files.reduce((sum, f) => sum + f.size, 0);
  $('btn-stop').hidden = false;
  $('stage-empty').hidden = true;
  setBusy(true);
  $('busy-bar').className = 'bar';
  $('busy-text').textContent = `Reconstructing ${job.name}…`;
  $('busy-hint').textContent = waiting ? `${waiting} more waiting` : `${fmtBytes(bytes)} sent. The scene arrives in one piece when it is done.`;
  $('busy-time').textContent = '0:00';
  running.timer = setInterval(() => ($('busy-time').textContent = fmtClock(performance.now() - t0)), 500);
  setStatus('Reconstructing…', 'spin');
  renderQueue();

  try {
    const result = await requestScene(job, controller.signal, (received, total) => {
      $('busy-text').textContent = total ? `Receiving the scene… ${fmtBytes(received)} of ${fmtBytes(total)}` : `Receiving the scene… ${fmtBytes(received)}`;
      if (total) {
        $('busy-bar').className = 'bar known';
        $('busy-bar').firstElementChild.style.width = Math.round((received / total) * 100) + '%';
      }
    });
    job.took = (performance.now() - t0) / 1000;
    job.result = { ...result, url: URL.createObjectURL(result.blob) };
    job.format = result.format;
    job.status = 'done';
    setStatus(`Done in ${fmtSeconds(job.took)}`, 'ok');
    stopRunning();
    await showJob(job);
  } catch (e) {
    stopRunning();
    if (e.name === 'AbortError') {
      job.status = 'stopped';
      setStatus('Stopped waiting. The server still finishes the scene it started before it takes the next video.');
    } else if (e instanceof TypeError) {
      // fetch() itself failed: the request never got an answer
      job.status = 'error';
      job.error = UNREACHED;
      setStatus('Could not reach the server. ' + unreachableReason(job.endpoint), 'bad');
      refreshConnection();
    } else {
      job.status = 'error';
      job.error = e.message;
      setStatus(e.message, 'bad');
    }
  }
  renderQueue();
  // a server that cannot be reached will not take the next video either
  if (job.status === 'done' || (job.status === 'error' && job.error !== UNREACHED)) pump();
}

function stopRunning() {
  if (!running) return;
  clearInterval(running.timer);
  running = null;
  $('btn-stop').hidden = true;
  setBusy(false);
  $('busy-bar').firstElementChild.style.width = '';
  if (!shownId) $('stage-empty').hidden = false;
}

$('btn-stop').addEventListener('click', () => {
  if (!running) return;
  // Stop means stop: the videos still waiting are not sent either
  for (const j of jobs) if (j.status === 'queued') j.status = 'stopped';
  running.controller.abort();
});

// ───────────────────────────── the upload box

const drop = $('drop');
$('file-input').addEventListener('change', (e) => {
  addFiles([...e.target.files]);
  e.target.value = ''; // the same video can be chosen again
});
['dragenter', 'dragover'].forEach((type) =>
  drop.addEventListener(type, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  })
);
['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
});
// a video dropped beside the box should not replace the page
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  if (!e.defaultPrevented) {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
  }
});
document.addEventListener('paste', (e) => {
  if (e.target.closest && e.target.closest('input, textarea')) return;
  const files = [...((e.clipboardData && e.clipboardData.files) || [])];
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});

// ───────────────────────────── the viewer

let viewer = null;
let viewerFailed = '';

const pressed = (id) => $(id).getAttribute('aria-pressed') === 'true';
const pointSize = () => Math.pow(2, Number($('view-size').value) / 5); // 0.25x to 4x

async function getViewer() {
  if (viewer) return viewer;
  const { Viewer } = await import('./viewer.js');
  viewer = new Viewer($('stage'));
  viewer.setAutoRotate(pressed('tog-rotate'));
  viewer.setRoute(pressed('tog-route'));
  viewer.setClay(pressed('tog-clay'));
  viewer.setPointSize(pointSize());
  // the flight ends by itself, or when the scene is taken hold of
  viewer.onFlight = (on) => {
    $('tog-fly').setAttribute('aria-pressed', String(on));
    $('stage-tag').hidden = !on;
  };
  return viewer;
}

function clearViewer() {
  if (viewer) viewer.clear();
  $('out').hidden = true;
  $('stage-empty').hidden = !!running;
}

function showMeta(items) {
  const meta = $('meta');
  meta.textContent = '';
  for (const [k, v] of items) {
    const div = document.createElement('div');
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = k;
    dd.textContent = v;
    dd.title = v;
    div.append(dt, dd);
    meta.append(div);
  }
}

// The motion route is the cameras: a scene without them has none to show, and two make a flight.
function showRouteState(cameras) {
  $('tog-route').disabled = !cameras;
  $('tog-fly').disabled = cameras < 2;
  $('tog-route').title = cameras
    ? 'The way the camera went: a line from the first frame (red) to the last (violet), with each frame\'s camera on it'
    : 'This scene holds no cameras, so there is no motion route to show. Edit can draw one.';
}

async function showJob(job) {
  const r = job.result;
  keepEdits();
  setEditStatus('');
  shownId = job.id;
  renderQueue();

  $('download').href = r.url;
  $('download').download = `${job.stem}.${r.format}`;
  $('download').textContent = `Download .${r.format}`;
  $('out').hidden = false;
  $('stage-empty').hidden = true;
  $('out').scrollIntoView({ block: 'nearest', behavior: 'smooth' });

  const meta = (counted) => {
    const points = r.info.points || (counted && counted.points) || 0;
    const cameras = r.info.cameras || (counted && counted.cameras) || 0;
    const items = [];
    if (points) items.push(['points', fmtCount(points)]);
    if (cameras) items.push(['frames', String(cameras)]);
    if (r.info.frameSize) items.push(['seen at', r.info.frameSize.replace('x', ' × ')]);
    items.push(['size', fmtBytes(r.blob.size)]);
    if (!job.local) items.push(['took', fmtSeconds(job.took)]);
    if (r.info.cost !== null && r.info.cost !== undefined) items.push(['cost', '$' + r.info.cost]);
    showMeta(items);
  };
  meta(null);

  if (viewerFailed) return;
  const busy = !running;
  if (busy) {
    setBusy(true);
    $('busy-time').textContent = '';
    $('busy-text').textContent = 'Opening the scene…';
    $('busy-hint').textContent = '';
    $('busy-bar').className = 'bar';
  }
  try {
    const v = await getViewer();
    // a scene that was edited comes back as it was left
    const counted = job.edited ? await v.show(await job.edited.arrayBuffer(), 'glb') : await v.show(await r.blob.arrayBuffer(), r.format);
    if (shownId === job.id) {
      if (!job.edited) meta(counted);
      showRouteState(counted.cameras);
      if (editing) await getEditor();
    }
  } catch (e) {
    console.error(e);
    // the scene is fine either way: it can still be downloaded
    const hint = location.protocol === 'file:' ? 'The 3D preview needs this page served over http(s): run "python -m http.server" in its folder. ' : 'The 3D preview could not start in this browser (WebGL is needed). ';
    if (!viewer) viewerFailed = hint;
    setStatus((viewer ? 'This scene could not be displayed. ' : hint) + 'The download works regardless.', 'bad');
  } finally {
    if (busy && !running) setBusy(false);
  }
}

function toggle(id, apply) {
  $(id).addEventListener('click', () => {
    const on = $(id).getAttribute('aria-pressed') !== 'true';
    $(id).setAttribute('aria-pressed', String(on));
    if (viewer) apply(viewer, on);
  });
}
toggle('tog-rotate', (v, on) => v.setAutoRotate(on));
toggle('tog-route', (v, on) => v.setRoute(on));
toggle('tog-clay', (v, on) => v.setClay(on));
$('tog-fly').addEventListener('click', () => {
  if (!viewer) return;
  if (viewer.flight) viewer.stopRoute();
  else {
    if (editor) setTool('orbit'); // the view cannot be drawn on while it flies
    viewer.playRoute();
  }
});
$('view-size').addEventListener('input', () => viewer && viewer.setPointSize(pointSize()));
$('btn-reset-view').addEventListener('click', () => viewer && viewer.resetView());

$('btn-retry').addEventListener('click', async () => {
  const state = await refreshConnection();
  if (state.ok) {
    for (const j of jobs) if (j.status === 'error' && j.error === UNREACHED) j.status = 'queued';
    renderQueue();
    pump();
  }
});

// ───────────────────────────── the editor: changes to the scene in the viewer

let editor = null; // editor.js, loaded the first time Edit is opened
let editing = false; // the Edit panel is open
let editBusy = false;

const shownJob = () => jobs.find((j) => j.id === shownId);

function setEditStatus(text, cls = '') {
  const el = $('ed-status');
  el.className = 'status ' + cls;
  el.textContent = text;
}

let angleEpoch = -1; // the editor's, as the angle sliders last saw it

function showEditState(state) {
  const none = !state.selected;
  $('ed-hint').textContent =
    `${state.points.toLocaleString()} points. ` +
    (none ? 'Nothing selected: Colour, Clean up and Surface work on the whole scene.' : `${state.selected.toLocaleString()} selected: Region, Clean up and Surface work on them.`);
  $('ed-crop').disabled = $('ed-delete').disabled = $('ed-grow').disabled = none;

  // the route and the camera picked from it
  const held = state.camera >= 0;
  $('ed-cam-label').textContent = held ? `camera ${state.camera + 1} of ${state.cameras}` : state.cameras ? `${state.cameras} cameras` : 'no cameras';
  $('ed-cam-prev').disabled = $('ed-cam-next').disabled = !state.cameras;
  $('ed-cam-set').disabled = $('ed-cam-look').disabled = $('ed-cam-delete').disabled = !held;
  $$('#editor [data-angle]').forEach((input) => (input.disabled = !held));
  if (state.angleEpoch !== angleEpoch) {
    angleEpoch = state.angleEpoch;
    $('ed-cam-pan').value = $('ed-cam-tilt').value = $('ed-cam-roll').value = 0;
    if (held) $('ed-cam-fov').value = Math.round(state.fov);
  }
  $('ed-route-remove').disabled = $('ed-route-reverse').disabled = !state.cameras;
  $('ed-route-smooth').disabled = state.cameras < 3;
  showRouteState(state.cameras);

  // the mesh, once the scene was converted
  $$('#editor [data-mesh]').forEach((b) => (b.disabled = !state.mesh));
  $('ed-mesh-off').disabled = !state.mesh;
  $('ed-mesh').setAttribute('aria-pressed', String(!!state.mesh));

  $('ed-undo').disabled = !state.canUndo;
  $('ed-redo').disabled = !state.canRedo;
  const job = shownJob();
  $('ed-reset').disabled = !state.dirty && !(job && job.edited);
}

// The editor, holding the scene the viewer shows; null when there is none.
async function getEditor() {
  if (!viewer || !viewer.cloud) return null;
  if (!editor) {
    const { Editor } = await import('./editor.js');
    if (!editor) editor = new Editor(viewer, showEditState);
    editor.brushSize = Number($('ed-brush').value);
    editor.tolerance = Number($('ed-tolerance').value) / 100;
    editor.visibleOnly = $('ed-visible').checked;
    viewer.insetOn = $('ed-cam-inset').checked;
  }
  if (!viewer.cloud) return null;
  if (!editor.active) {
    if (!editor.open()) return null;
    setTool(currentTool());
  }
  return editor;
}

// Before another scene takes the viewer: the edits made to this one stay with it.
function keepEdits() {
  const job = shownJob();
  if (job && editor && editor.active && editor.dirty) job.edited = editor.exportBlob();
}

// Runs one operation of the editor, with a word in the status line before and after.
async function edit(label, fn) {
  if (editBusy) return;
  editBusy = true;
  try {
    const ed = await getEditor();
    if (!ed) {
      setEditStatus('There is no scene in the viewer to edit.', 'bad');
      return;
    }
    if (label) {
      setEditStatus(label, 'spin');
      await new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0))); // let the label show
    }
    const said = fn(ed);
    if (said !== undefined) setEditStatus(said, 'ok');
  } catch (e) {
    console.error(e);
    setEditStatus(e instanceof RangeError ? 'Not enough memory for that on this scene.' : 'That did not work: ' + e.message, 'bad');
  } finally {
    editBusy = false;
  }
}

const currentTool = () => (document.querySelector('#editor [data-tool][aria-pressed="true"]') || {}).dataset.tool || 'orbit';

function setTool(tool) {
  $$('#editor [data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool)));
  $('ed-brush-opt').hidden = tool !== 'brush';
  $('ed-box-opt').hidden = tool !== 'box';
  $('ed-wand-opt').hidden = tool !== 'wand';
  if (tool === 'camera') {
    // the cameras have to be in sight, and to stand still, to be taken hold of
    $('tog-rotate').setAttribute('aria-pressed', 'false');
    if (viewer) {
      viewer.stopRoute();
      viewer.setAutoRotate(false);
    }
    showRoute();
    setEditStatus('Click a camera of the route to pick it, drag it to move it. Dragging elsewhere turns the scene.');
  } else if (tool !== 'orbit') {
    // a scene that turns by itself cannot be drawn on
    $('tog-rotate').setAttribute('aria-pressed', 'false');
    if (viewer) {
      viewer.stopRoute();
      viewer.setAutoRotate(false);
    }
    setEditStatus(
      tool === 'brush' ? 'Drag over the scene to select. Shift-drag takes away. The right button turns the scene.'
        : tool === 'box' ? 'Drag a rectangle to select. Shift-drag takes away. The right button turns the scene.'
          : 'Click a colour to select its area. Shift-click takes away. The right button turns the scene.'
    );
  } else if (/right button|Click a camera/.test($('ed-status').textContent)) setEditStatus('');
  if (editor) editor.setTool(tool);
}

// the route drawn, whatever the "Motion route" button said: it is being worked on
function showRoute() {
  $('tog-route').setAttribute('aria-pressed', 'true');
  if (viewer) viewer.setRoute(true);
}

$('tog-edit').addEventListener('click', async () => {
  editing = $('tog-edit').getAttribute('aria-pressed') !== 'true';
  $('tog-edit').setAttribute('aria-pressed', String(editing));
  $('editor').hidden = !editing;
  if (!editing) {
    // the edits stay; only the selecting stops, and no camera is held
    setTool('orbit');
    if (editor && editor.active) editor.selectCamera(-1);
    return;
  }
  if (viewerFailed) {
    setEditStatus('The editor needs the 3D preview, which could not start in this browser.', 'bad');
    return;
  }
  setEditStatus('Preparing the scene…', 'spin');
  await edit('', () => '');
  $('editor').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

$$('#editor [data-tool]').forEach((b) =>
  b.addEventListener('click', async () => {
    await getEditor();
    setTool(b.dataset.tool);
  })
);
$('ed-brush').addEventListener('input', (e) => editor && (editor.brushSize = Number(e.target.value)));
$('ed-tolerance').addEventListener('input', (e) => editor && (editor.tolerance = Number(e.target.value) / 100));
$('ed-visible').addEventListener('change', (e) => editor && (editor.visibleOnly = e.target.checked));

$('ed-all').addEventListener('click', () => edit('', (ed) => ed.selectAll()));
$('ed-none').addEventListener('click', () => edit('', (ed) => ed.selectNone()));
$('ed-invert').addEventListener('click', () => edit('', (ed) => ed.invertSelection()));
$('ed-grow').addEventListener('click', () => edit('', (ed) => ed.growSelection()));

$('ed-crop').addEventListener('click', () => edit('Cropping…', (ed) => ed.crop()));
$('ed-delete').addEventListener('click', () => edit('Deleting…', (ed) => ed.remove()));
$('ed-paint').addEventListener('click', () => edit('Colouring…', (ed) => ed.paint($('ed-color').value)));
$('ed-lighten').addEventListener('click', () => edit('Lightening…', (ed) => ed.brighten(0.12)));
$('ed-darken').addEventListener('click', () => edit('Darkening…', (ed) => ed.brighten(-0.12)));
$('ed-stray').addEventListener('click', () => edit('Looking for stray points…', (ed) => ed.removeStray(Number($('ed-stray-n').value))));
$('ed-thin').addEventListener('click', () => edit('Thinning out…', (ed) => ed.thin()));

// ─── what the surface is made of
$('ed-surface').addEventListener('click', () => edit('Working out the surface…', (ed) => ed.applyMaterial(Number($('ed-material').value))));
$('ed-surface-off').addEventListener('click', () => edit('', (ed) => ed.applyMaterial(0)));

// ─── the motion route and its cameras
const routeEdit = (id, label, fn) =>
  $(id).addEventListener('click', () =>
    edit(label, (ed) => {
      showRoute();
      return fn(ed);
    })
  );
routeEdit('ed-route-new', '', (ed) => {
  if (ed.cameras.length) ed.removeRoute();
  setTool('camera');
  return 'A new route. Move the view to where it starts and press "Add at view"; then on to the next place, and so on.';
});
routeEdit('ed-route-circle', '', (ed) => ed.circleRoute());
routeEdit('ed-route-smooth', '', (ed) => ed.smoothRoute());
routeEdit('ed-route-reverse', '', (ed) => ed.reverseRoute());
routeEdit('ed-route-remove', '', (ed) => ed.removeRoute());
routeEdit('ed-cam-prev', '', (ed) => ed.stepCamera(-1));
routeEdit('ed-cam-next', '', (ed) => ed.stepCamera(1));
routeEdit('ed-cam-add', '', (ed) => ed.addCamera());
routeEdit('ed-cam-set', '', (ed) => ed.cameraFromView());
routeEdit('ed-cam-delete', '', (ed) => ed.deleteCamera());
$('ed-cam-look').addEventListener('click', () =>
  edit('', (ed) => {
    $('tog-rotate').setAttribute('aria-pressed', 'false');
    return ed.lookThrough();
  })
);
$$('#editor [data-angle]').forEach((input) => {
  input.addEventListener('input', () => {
    if (!editor || !editor.active) return;
    showRoute();
    editor.adjustCamera({ pan: Number($('ed-cam-pan').value), tilt: Number($('ed-cam-tilt').value), roll: Number($('ed-cam-roll').value), fov: Number($('ed-cam-fov').value) });
  });
  input.addEventListener('change', () => editor && editor.active && editor.endAdjust());
});
$('ed-cam-inset').addEventListener('change', (e) => {
  if (!viewer) return;
  viewer.insetOn = e.target.checked;
  viewer.dirty = true;
});

// ─── the scene as a 3D asset
$('ed-mesh').addEventListener('click', () =>
  edit('Making a surface of the points…', (ed) => {
    setTool('orbit');
    return ed.buildMesh(Number($('ed-mesh-detail').value));
  })
);
$('ed-mesh-off').addEventListener('click', () => edit('', (ed) => (ed.dropMesh(), 'The points again.')));
$$('#editor [data-mesh]').forEach((b) =>
  b.addEventListener('click', () =>
    edit('Writing the file…', (ed) => {
      const blob = ed.meshBlob(b.dataset.mesh);
      if (!blob) return 'Convert the scene to a mesh first.';
      const job = shownJob();
      const name = saveBlob(blob, `${job ? job.stem : 'scene'}-asset.${b.dataset.mesh}`);
      return `Saved ${name}, ${fmtBytes(blob.size)}.`;
    })
  )
);

$('ed-undo').addEventListener('click', () => edit('', (ed) => (ed.undo(), 'Undone.')));
$('ed-redo').addEventListener('click', () => edit('', (ed) => (ed.redo(), 'Redone.')));
$('ed-reset').addEventListener('click', () => {
  const job = shownJob();
  if (!job || editBusy || !confirm('Discard every edit and go back to the scene as it was?')) return;
  job.edited = null;
  if (editor) editor.dirty = false;
  showJob(job).then(() => setEditStatus('Back to the original.', 'ok'));
});

$('ed-save').addEventListener('click', () =>
  edit('Writing the file…', (ed) => {
    const job = shownJob();
    const blob = ed.exportBlob();
    const name = saveBlob(blob, `${job ? job.stem : 'scene'}-edited.glb`);
    return `Saved ${name}, ${fmtBytes(blob.size)}.`;
  })
);

// hands a file to the browser to save; returns its name
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return name;
}

document.addEventListener('keydown', (e) => {
  if (!editing || !(e.ctrlKey || e.metaKey) || e.altKey || e.target.closest('input, textarea, select, dialog')) return;
  const key = e.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  e.preventDefault();
  $(key === 'y' || e.shiftKey ? 'ed-redo' : 'ed-undo').click();
});

// ───────────────────────────── expand, full screen

// Expand: the viewer takes the page's width. Full screen: the viewer and its buttons take the screen,
// so a scene can be turned, flown through and edited there.
const playOut = $('play-out');

$('btn-expand').addEventListener('click', () => {
  const on = $('play').classList.toggle('wide');
  $('btn-expand').setAttribute('aria-pressed', String(on));
  $('btn-expand').title = on ? 'Shrink' : 'Expand';
  $('btn-expand').setAttribute('aria-label', on ? 'Shrink the viewer' : 'Expand the viewer');
  playOut.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
const isFull = () => playOut.classList.contains('fs');

function showFull(on) {
  playOut.classList.toggle('fs', on);
  // without the Fullscreen API (iPhone) the class alone fills the window
  document.documentElement.classList.toggle('fs-lock', on && !fsElement());
  $('btn-full').setAttribute('aria-pressed', String(on));
  $('btn-full').title = on ? 'Leave full screen (Esc)' : 'Full screen';
  $('btn-full').setAttribute('aria-label', on ? 'Leave full screen' : 'Full screen');
}

async function toggleFull() {
  if (isFull()) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (fsElement() && exit) await exit.call(document).catch(() => {});
    showFull(false);
    return;
  }
  const enter = playOut.requestFullscreen || playOut.webkitRequestFullscreen;
  try {
    if (enter) await enter.call(playOut);
  } catch {}
  showFull(true);
}

$('btn-full').addEventListener('click', toggleFull);
for (const type of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(type, () => showFull(fsElement() === playOut));
// double-click on the scene, unless a selection tool is drawing on it
$('stage').addEventListener('dblclick', (e) => {
  if (e.target.tagName === 'CANVAS' && !$('stage').classList.contains('selecting')) toggleFull();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isFull() && !fsElement() && !dlg.open) showFull(false);
});

// ───────────────────────────── theme

$('btn-theme').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try {
    localStorage.setItem('video-to-3d-theme', root.dataset.theme);
  } catch {}
});

refreshConnection();
