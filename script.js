// anything-to-3d — playground and page behaviour. No dependencies; the 3D viewer
// (viewer.js + vendor/three) is loaded the first time a result has to be shown.
//
// The page talks to one endpoint and does not care which model is behind it: a
// video-to-3D model answers with a scene (points, and the cameras of the
// frames), an image-to-3D model with an object (a mesh). What the server says
// about itself in /models, when it says anything, only tunes the wording and
// which options are sent.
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
  pictures: 'together', // several pictures dropped at once: together (one request, one result of them all) | each (one result each)
  // for a model that makes scenes
  confidence: '',
  maxPoints: '',
  cameras: true,
  // for a model that makes objects
  seed: '',
  steps: '',
  guidance: '',
  background: '',
  texture: true,
};
const STORE = 'anything-to-3d-settings';
const OLD_STORE = 'video-to-3d-settings'; // the page this one grew out of: its endpoint and key carry over

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || localStorage.getItem(OLD_STORE) || '{}') };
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

// What the server says about its model in /models, as far as this page uses it:
// { type: 'scene' | 'object' | '', pipelines: [..], formats: [..] | null }.
// A server or gateway that says nothing gives type '', and nothing is assumed.
function describeServer(data, s) {
  const list = data && Array.isArray(data.data) ? data.data : [];
  const entry = (s.model && list.find((m) => m && m.id === s.model)) || list.find((m) => m && m.meta && m.meta.type) || null;
  const meta = (entry && entry.meta) || {};
  const said = String(meta.type || '');
  const strings = (value) => (Array.isArray(value) ? value.map(String) : []);
  return {
    type: /video|scene/.test(said) ? 'scene' : /image-to-3d|mesh|object/.test(said) ? 'object' : '',
    pipelines: strings(meta.pipelines),
    formats: Array.isArray(meta.output_formats) ? strings(meta.output_formats) : null,
    maxImages: Number(meta.max_images) > 0 ? Number(meta.max_images) : 0, // pictures one request may hold; 0 = not said
  };
}
const NO_SERVER = { type: '', pipelines: [], formats: null, maxImages: 0 };
let server = NO_SERVER; // of the endpoint in the settings, as last probed

// { ok, label, detail, server }. The label says online or not, and never which model file the server runs.
async function probe(s = settings) {
  if (!s.endpoint) return { ok: false, unset: true, label: 'offline', detail: 'No API endpoint yet: enter the address of your 3D server in Settings.' };
  const base = apiBase(s.endpoint);
  try {
    const { res, data } = await fetchJson(base + '/models', s);
    if (res.status === 401 || res.status === 403) return { ok: false, label: 'key rejected', detail: 'The server answered, but refused the API key. Set it in Settings.' };
    if (!res.ok) return { ok: false, label: 'error ' + res.status, detail: `The server answered ${res.status} for ${base}/models.` };
    return { ok: true, label: 'online', detail: '', server: describeServer(data, s) };
  } catch {
    return { ok: false, label: 'offline', detail: 'No answer from the server. ' + unreachableReason(s.endpoint) };
  }
}

const MAKES = { scene: 'a scene from a video or pictures', object: 'a 3D object from one or more pictures' };

// The words of the page that depend on what the server's model makes.
function showServer() {
  const type = server.type;
  $('drop-title').textContent = type === 'scene' ? 'Drop a video here' : type === 'object' ? 'Drop a picture here' : 'Drop a video or a picture here';
  $('drop-text').textContent =
    type === 'scene' ? 'or click to choose. Each video becomes one 3D scene, and reconstruction starts right away. Several pictures of one place, dropped together, work as well.'
      : type === 'object' ? 'or click to choose. A picture becomes one 3D object, and the work starts right away. ' + (server.maxImages === 1 ? 'This model takes one picture at a time: several dropped together become an object each.' : 'Several pictures of the object, dropped together, go in as one request.')
        : 'or click to choose. A video becomes a 3D scene, a picture a scene or a 3D object, and the work starts right away. Several pictures dropped together go in as one request.';
  const list = $('pipelines');
  list.textContent = '';
  for (const value of server.pipelines) list.append(new Option(value, value));
  $('pipeline-hint').textContent = server.pipelines.length
    ? `This server's model takes: ${server.pipelines.join(', ')}. Empty means its own default.`
    : "What the server's model calls its resolutions or pipelines. Empty means its own default.";
}

async function refreshConnection() {
  const conn = $('conn');
  conn.className = 'conn';
  $('conn-text').textContent = 'checking';
  const state = await probe();
  server = state.server || NO_SERVER;
  showServer();
  conn.className = 'conn ' + (state.ok ? 'ok' : 'bad');
  $('conn-text').textContent = state.label;
  conn.title = state.ok ? `Connected to ${settings.endpoint}` + (server.type ? `: makes ${MAKES[server.type]}` : '') : state.unset ? 'No API endpoint set' : `Cannot reach ${settings.endpoint}`;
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
  form.pictures.value = s.pictures === 'each' ? 'each' : 'together';
  form.confidence.value = s.confidence;
  form.maxPoints.value = s.maxPoints;
  form.cameras.checked = !!s.cameras;
  form.seed.value = s.seed;
  form.steps.value = s.steps;
  form.guidance.value = s.guidance;
  form.background.value = s.background;
  form.texture.checked = !!s.texture;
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
    pipeline: form.pipeline.value.trim(),
    format: form.format.value,
    pictures: form.pictures.value,
    confidence: form.confidence.value.trim(),
    maxPoints: form.maxPoints.value.trim(),
    cameras: form.cameras.checked,
    seed: form.seed.value.trim(),
    steps: form.steps.value.trim(),
    guidance: form.guidance.value.trim(),
    background: form.background.value,
    texture: form.texture.checked,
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
  out.textContent = state.ok ? 'Connected.' + (state.server.type ? ` Its model makes ${MAKES[state.server.type]}.` : '') : state.unset ? 'Enter an API endpoint first.' : state.detail;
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
  // what was dropped before there was an endpoint has been waiting for one
  for (const j of jobs) if (j.status === 'error' && j.error === UNREACHED) j.status = 'queued';
  renderQueue();
  // once the server has said what it makes: that decides which options go with a request
  refreshConnection().then(pump);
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
// a 3D file from disk is not made anew: it is opened in the viewer, to look at or to edit
const SCENE_NAMES = /\.(glb|ply|obj)$/i;

// The form fields of a request, as the settings describe it. The video itself
// (or each of the pictures) is an `image` file part. A server ignores the
// options of the other kind of model, but which kind it is decides what is
// worth sending, when that is known.
function buildFields(job) {
  const fields = {};
  if (settings.model) fields.model = settings.model;
  if (settings.pipeline) fields.pipeline = settings.pipeline;
  if (requestFormat() !== 'glb') fields.output_format = requestFormat();
  if (server.type !== 'object') {
    if (settings.fps !== '' && job.input === 'video') fields.fps = Number(settings.fps);
    if (settings.maxFrames !== '') fields.max_frames = Number(settings.maxFrames);
    if (settings.confidence !== '') fields.confidence = Number(settings.confidence);
    if (settings.maxPoints !== '') fields.max_points = Number(settings.maxPoints);
    if (!settings.cameras) fields.cameras = false;
  }
  if (server.type !== 'scene' && job.input !== 'video') {
    if (settings.seed !== '') fields.seed = Number(settings.seed);
    if (settings.steps !== '') fields.steps = Number(settings.steps);
    if (settings.guidance !== '') fields.guidance = Number(settings.guidance);
    if (settings.background) fields.background = settings.background;
    if (!settings.texture) fields.texture = false;
  }
  return fields;
}

// the file format asked for: the one in the settings, unless the server says it does not write it
const requestFormat = () => (server.formats && !server.formats.includes(settings.format) ? 'glb' : settings.format);

// what a file is, by how it begins; `fallback` when that does not say
function sniffFormat(bytes, fallback) {
  const head = bytes ? String.fromCharCode(...bytes.subarray(0, 4)) : '';
  return head === 'glTF' ? 'glb' : head.startsWith('ply') ? 'ply' : fallback;
}

// base64 -> bytes, for a gateway that answers with OpenAI's images object instead of the file
function decodeBase64(text) {
  const bin = atob(text.replace(/^data:[^,]*,/, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Sends one video (or one picture, or one set of pictures) and resolves to { blob, format, info } once the result has arrived.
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
    if (res.status === 413) message = 'The server refused the upload as too large. Trim the video, or send smaller or fewer pictures.';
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
  const count = (name) => Number(res.headers.get(name)) || 0;
  // a scene server counts points and cameras, a mesh server vertices and triangles
  const info = {
    points: count('x-scene-points'),
    cameras: count('x-scene-cameras'),
    frameSize: res.headers.get('x-scene-frame-size') || '',
    vertices: count('x-mesh-vertices'),
    triangles: count('x-mesh-triangles'),
    seed: res.headers.get('x-seed'),
    cost: res.headers.get('x-gateway-cost-usd'),
  };
  if (type === 'application/json') {
    const data = JSON.parse(await new Blob(chunks).text());
    const b64 = data && data.data && data.data[0] && data.data[0].b64_json;
    if (!b64) throw new Error('The server answered with JSON that holds no 3D file (data[0].b64_json).');
    const scene = data.scene || {}, mesh = data.mesh || {};
    const bytes = decodeBase64(b64);
    return {
      blob: new Blob([bytes]),
      format: sniffFormat(bytes, data.output_format || job.format),
      info: {
        ...info,
        points: scene.points || 0,
        cameras: scene.frames || 0,
        frameSize: scene.frame_width ? `${scene.frame_width}x${scene.frame_height}` : '',
        vertices: mesh.vertices || 0,
        triangles: mesh.triangles || 0,
        seed: mesh.seed !== undefined ? String(mesh.seed) : info.seed,
      },
    };
  }
  const format = type === 'model/gltf-binary' ? 'glb' : sniffFormat(chunks[0], job.format);
  return { blob: new Blob(chunks, { type: type || 'application/octet-stream' }), format, info };
}

// ───────────────────────────── the queue: one video or picture, one result, one at a time

const UNREACHED = 'Could not reach the server.';

// The working animation over the stage: the maze game of chase.js.
function setBusy(on) {
  $('stage-busy').hidden = !on;
  if (on) Chase.start($('chase'));
  else Chase.stop();
}

const jobs = []; // { id, files, input: 'video' | 'pictures', name, thumb, stem, status, error, fields, endpoint, format, result, counted, took }

// what is being done to a job, in a word: a scene is reconstructed, an object generated
const doing = (job) => (job.input === 'video' || job.files.length > 1 || server.type === 'scene' ? 'Reconstructing' : server.type === 'object' ? 'Generating' : 'Working on');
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
    else if (job.status === 'running') state.textContent = doing(job).toLowerCase().replace(' on', '') + '…';
    else if (job.status === 'stopped') state.textContent = 'stopped';
    else if (job.status === 'error') {
      state.textContent = job.error;
      state.classList.add('bad');
    } else {
      const r = job.result, c = counts(job);
      state.textContent = [c.points ? fmtCount(c.points) + ' points' : '', c.cameras ? c.cameras + ' frames' : '', c.triangles ? fmtCount(c.triangles) + ' triangles' : '', fmtBytes(r.blob.size), job.parts ? 'merged' : job.local ? 'opened from disk' : fmtSeconds(job.took)].filter(Boolean).join(' · ');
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
    if (job.status === 'done' && job.id !== shownId) button('View', 'Show it in the viewer', () => showJob(job));
    if (job.status === 'error' || job.status === 'stopped') button('Retry', 'Send it again', () => retryJob(job));
    if (job.status !== 'running') button('✕', 'Remove', () => removeJob(job));

    li.append(img, text, btns);
    list.append(li);
  }
  syncSource();
}

// What a finished job holds, as the server said it or, failing that, as the viewer counted it.
function counts(job) {
  const info = job.result.info, seen = job.counted || {};
  return {
    points: info.points || seen.points || 0,
    cameras: info.cameras || seen.cameras || 0,
    vertices: info.vertices || seen.vertices || 0,
    triangles: info.triangles || seen.triangles || 0,
  };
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
  // several .glb files that arrive together are one scene: they are merged
  const together = files.filter((file) => /\.glb$/i.test(file.name));
  const merge = together.length > 1;
  for (const file of files) {
    if (merge && together.includes(file)) continue;
    if (SCENE_NAMES.test(file.name)) {
      jobs.push((opened = localJob(file)));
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
      skipped = `${file.name || 'That file'} is not a video, nor a picture (PNG, JPEG, WebP, BMP), nor a .glb, .ply or .obj file.`;
      continue;
    }
    const job = {
      id: nextId++,
      files: [file],
      input: 'video',
      name: file.name,
      thumb: 'logo.png',
      stem: file.name.replace(/\.[^.]+$/, '') || 'scene',
      status: 'queued',
    };
    jobs.push(job);
    videoThumb(job);
    added++;
  }
  // Pictures that arrive together belong together - views of one place, or of
  // one object - and go in as one request, for one result. The settings can
  // say otherwise, and so can the server, when its model takes one picture
  // at a time: then each is a request of its own.
  if (pictures.length) {
    pictures.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const each = settings.pictures === 'each' || server.maxImages === 1;
    for (const group of each ? pictures.map((picture) => [picture]) : [pictures]) {
      const stem = group[0].name.replace(/\.[^.]+$/, '') || 'result';
      jobs.push({
        id: nextId++,
        files: group,
        input: 'pictures',
        name: group.length === 1 ? group[0].name : `${group.length} pictures: ${group[0].name} …`,
        thumb: URL.createObjectURL(group[0]),
        ownThumb: true,
        stem: group.length === 1 ? stem : stem + '-' + group.length,
        status: 'queued',
      });
      added++;
    }
  }
  if (skipped) setStatus(skipped, 'bad');
  else if (added || opened) setStatus('');
  if (added) {
    renderQueue();
    pump();
  }
  if (merge) openMerged(together);
  else if (opened) showJob(opened);
}

// a 3D file from disk, as a job that is done already
function localJob(file) {
  const format = file.name.split('.').pop().toLowerCase();
  return {
    id: nextId++,
    files: [file],
    name: file.name,
    thumb: 'logo.png',
    stem: file.name.replace(/\.[^.]+$/, '') || 'result',
    status: 'done',
    local: true,
    format,
    result: { blob: file, format, info: {}, url: URL.createObjectURL(file) },
  };
}

// Several .glb files as one job: one new .glb holding all of them, each as it
// is - meshes, textures, cameras - which is then opened like any file from disk.
// job.row: the files side by side, or each where its own coordinates put it.
async function mergedResult(job) {
  const { mergeGlbs } = await import('./merge.js');
  const files = await Promise.all(job.parts.map(async (file) => ({ name: file.name, buffer: await file.arrayBuffer() })));
  const blob = new Blob(mergeGlbs(files, { row: job.row }), { type: 'model/gltf-binary' });
  return { blob, format: 'glb', info: {}, url: URL.createObjectURL(blob) };
}

async function openMerged(files) {
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const job = {
    id: nextId++,
    files,
    parts: files,
    row: true,
    name: `${files.length} files merged: ${files.map((file) => file.name).join(' + ')}`,
    thumb: 'logo.png',
    stem: `${files[0].name.replace(/\.[^.]+$/, '') || 'scene'}-merged-${files.length}`,
    status: 'done',
    local: true,
    format: 'glb',
  };
  setStatus(`Merging ${files.length} files…`, 'spin');
  try {
    job.result = await mergedResult(job);
  } catch (e) {
    console.error(e);
    // what cannot be merged can still be looked at: one by one
    const singles = files.map(localJob);
    jobs.push(...singles);
    await showJob(singles[singles.length - 1]);
    setStatus(`Could not merge the files: ${e instanceof RangeError ? 'not enough memory for that here.' : e.message} They are opened one by one instead.`, 'bad');
    return;
  }
  jobs.push(job);
  setStatus(`Merged ${files.length} files into one scene.`, 'ok');
  await showJob(job);
}

function removeJob(job) {
  const i = jobs.indexOf(job);
  if (i < 0) return;
  jobs.splice(i, 1);
  if (job.ownThumb) URL.revokeObjectURL(job.thumb);
  if (job.result) URL.revokeObjectURL(job.result.url);
  if (job.videoUrl) {
    if (sourceOf === job) showSource(null);
    URL.revokeObjectURL(job.videoUrl);
  }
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

// Starts the next waiting job, if nothing is being worked on.
async function pump() {
  if (running) return;
  const job = jobs.find((j) => j.status === 'queued');
  if (!job) return;

  if (!settings.endpoint) {
    setStatus('Set the API endpoint first: your files wait here until then.', 'bad');
    openSettings();
    return;
  }
  if (job.input === 'video' && server.type === 'object') {
    job.status = 'error';
    job.error = "The server's model makes 3D objects from pictures: it does not take a video.";
    setStatus(job.error, 'bad');
    renderQueue();
    return pump();
  }
  job.fields = buildFields(job);
  job.endpoint = settings.endpoint;
  job.format = requestFormat();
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
  $('busy-text').textContent = `${doing(job)} ${job.name}…`;
  $('busy-hint').textContent = waiting ? `${waiting} more waiting` : `${fmtBytes(bytes)} sent. The result arrives in one piece when it is done.`;
  $('busy-time').textContent = '0:00';
  running.timer = setInterval(() => ($('busy-time').textContent = fmtClock(performance.now() - t0)), 500);
  setStatus(doing(job).replace(' on', '') + '…', 'spin');
  renderQueue();

  try {
    const result = await requestScene(job, controller.signal, (received, total) => {
      $('busy-text').textContent = total ? `Receiving the result… ${fmtBytes(received)} of ${fmtBytes(total)}` : `Receiving the result… ${fmtBytes(received)}`;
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
      setStatus('Stopped waiting. The server still finishes what it started before it takes the next request.');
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
  // a server that cannot be reached will not take the next one either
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
  // Stop means stop: what is still waiting is not sent either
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
// a file dropped beside the box should not replace the page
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
  viewer.setWireframe(pressed('tog-wire'));
  viewer.setPointSize(pointSize());
  // the flight ends by itself, or when the scene is taken hold of
  viewer.onFlight = (on) => {
    $('tog-fly').setAttribute('aria-pressed', String(on));
    $('stage-tag').hidden = !on;
    if (!on) following = false;
    $('stage-tag').textContent = following ? 'following the video · drag to stop' : 'following the camera · drag to stop';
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

// The motion route is the cameras: a result without them has none to show, and two make a flight.
function showRouteState(cameras) {
  $('tog-route').disabled = !cameras;
  $('tog-fly').disabled = cameras < 2;
  $('tog-route').title = cameras
    ? 'The way the camera went: a line from the first frame (red) to the last (violet), with each frame\'s camera on it'
    : 'There are no cameras in this file, so there is no motion route to show. Edit can draw one.';
}

// The buttons under the viewer that depend on what is in it: a mesh has triangles to show, points have a size.
function syncViewbar() {
  const mesh = !!viewer && !!viewer.solid && !viewer.asPoints;
  $('tog-wire').hidden = !mesh;
  $('view-size').closest('label').hidden = mesh;
  $('tog-clay').title = mesh ? 'The shape alone, in plain grey, without its colours' : 'The points without their colours, darker with distance';
}

function showJobMeta(job) {
  const r = job.result, c = counts(job);
  const items = [];
  if (job.parts) items.push(['merged', `${job.parts.length} files`]);
  if (c.points) items.push(['points', fmtCount(c.points)]);
  if (c.cameras) items.push(['frames', String(c.cameras)]);
  if (r.info.frameSize) items.push(['seen at', r.info.frameSize.replace('x', ' × ')]);
  if (c.triangles) items.push(['triangles', fmtCount(c.triangles)]);
  if (c.vertices) items.push(['vertices', fmtCount(c.vertices)]);
  if (r.info.seed !== null && r.info.seed !== undefined) items.push(['seed', String(r.info.seed)]);
  items.push(['size', fmtBytes(r.blob.size)]);
  if (!job.local) items.push(['took', fmtSeconds(job.took)]);
  if (r.info.cost !== null && r.info.cost !== undefined) items.push(['cost', '$' + r.info.cost]);
  showMeta(items);
}

async function showJob(job) {
  const r = job.result;
  keepEdits();
  askReset(false);
  setEditStatus('');
  shownId = job.id;
  renderQueue();

  $('download').href = r.url;
  $('download').download = `${job.stem}.${r.format}`;
  $('download').textContent = `Download .${r.format}`;
  $('download').title = job.parts ? 'The merged scene as one file, every mesh and texture as it was' : '';
  $('tog-row').hidden = !job.parts;
  $('tog-row').setAttribute('aria-pressed', String(!!job.row));
  $('tog-row').disabled = !!job.edited;
  $('out').hidden = false;
  $('stage-empty').hidden = true;
  $('out').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  showJobMeta(job);

  if (viewerFailed) return;
  const busy = !running;
  if (busy) {
    setBusy(true);
    $('busy-time').textContent = '';
    $('busy-text').textContent = 'Opening it…';
    $('busy-hint').textContent = '';
    $('busy-bar').className = 'bar';
  }
  try {
    await openShown(job);
  } catch (e) {
    console.error(e);
    // the file is fine either way: it can still be downloaded
    const hint = location.protocol === 'file:' ? 'The 3D preview needs this page served over http(s): run "python -m http.server" in its folder. ' : 'The 3D preview could not start in this browser (WebGL is needed). ';
    if (!viewer) viewerFailed = hint;
    setStatus((viewer ? 'This file could not be displayed. ' : hint) + 'The download works regardless.', 'bad');
  } finally {
    if (busy && !running) setBusy(false);
  }
}

// Puts the file of a job into the viewer - as it was left, if it was edited -
// and, while the Edit panel is open, into the editor.
async function openShown(job) {
  const r = job.result;
  const v = await getViewer();
  const counted = job.edited ? await v.show(await job.edited.arrayBuffer(), 'glb') : await v.show(await r.blob.arrayBuffer(), r.format);
  if (shownId !== job.id) return;
  if (!job.edited) {
    job.counted = counted;
    // the route as it arrived: the one the frames of the video stand on
    job.route0 = v.cameras.map((camera) => [...camera.matrix]);
    showJobMeta(job);
    renderQueue();
  }
  showRouteState(counted.cameras);
  if (editing) await getEditor();
  syncViewbar();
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
toggle('tog-wire', (v, on) => v.setWireframe(on));
$('tog-fly').addEventListener('click', () => {
  if (!viewer) return;
  if (viewer.flight) {
    if (following) sourceVideo.pause();
    viewer.stopRoute();
  } else if (canFollow()) {
    // with the video beside it, the two play as one: the video keeps the time
    if (sourceVideo.ended || sourceVideo.currentTime >= sourceVideo.duration - 0.05) sourceVideo.currentTime = 0;
    follow();
    sourceVideo.play().catch(() => {});
  } else {
    if (editor) setTool('orbit'); // the view cannot be drawn on while it flies
    viewer.playRoute();
  }
});

// ───────────────────────────── the source video, beside the scene made of it
//
// The video that was dropped plays in a pane of its own, left of the viewer.
// Once its scene is there, the two are one: while the video plays, or is
// scrubbed, the view flies along the motion route to where the camera was at
// that moment of the video, so what was filmed and what was reconstructed can
// be compared frame for frame. Taking hold of the scene sets the view free
// again; the video plays on.

const sourceVideo = $('source-video');
let sourceOf = null; // the job whose video is in the pane
let following = false; // the flight in the viewer runs on the video's clock

// Which job's video belongs in the pane: that of the result in the viewer;
// before there is one, the video being worked on, or the next one waiting.
function sourceJob() {
  const job = shownJob() || (running && running.job) || jobs.find((j) => j.status === 'queued' && j.input === 'video') || [...jobs].reverse().find((j) => j.input === 'video');
  return job && job.input === 'video' ? job : null;
}

function showSource(job) {
  if (sourceOf === job) return;
  if (following && viewer) viewer.stopRoute();
  sourceOf = job;
  if (job) {
    if (!job.videoUrl) job.videoUrl = URL.createObjectURL(job.files[0]);
    $('source').style.removeProperty('--ar');
    $('source-tag').textContent = 'source video';
    sourceVideo.src = job.videoUrl;
  } else {
    sourceVideo.pause();
    sourceVideo.removeAttribute('src');
    sourceVideo.load();
  }
}

// Called whenever the list of jobs changed: the pane shows what belongs in it now.
function syncSource() {
  const job = sourceJob();
  const button = $('tog-video');
  button.hidden = !job;
  button.disabled = !!(job && job.unplayable);
  button.title = job && job.unplayable
    ? 'This browser cannot play that video file (the server could still read it), so there is nothing to show beside the scene.'
    : 'The video that was dropped, beside the scene. Playing it flies the view along the motion route, frame for frame, and Play route plays it';
  // the same switch on the scene itself: there before a result is, and in full screen
  const onStage = $('btn-source');
  onStage.hidden = button.hidden || button.disabled;
  onStage.setAttribute('aria-pressed', String(pressed('tog-video')));
  onStage.setAttribute('aria-label', pressed('tog-video') ? 'Fold the source video away' : 'Show the source video');
  showSource(job && !job.unplayable ? job : null);
  // folded away, the video stays loaded where it stood: it only stops, and lets go of the view
  const folded = !sourceOf || !pressed('tog-video');
  if (folded && sourceOf) {
    if (following && viewer) viewer.stopRoute();
    sourceVideo.pause();
  }
  $('source').hidden = folded;
}

function foldSource(on = !pressed('tog-video')) {
  $('tog-video').setAttribute('aria-pressed', String(on));
  syncSource();
}
$('tog-video').addEventListener('click', () => foldSource());
$('btn-source').addEventListener('click', () => foldSource());
$('btn-source-close').addEventListener('click', () => {
  foldSource(false);
  $('btn-source').focus();
});

// a file the server reads is not always one the browser plays (.mkv, .avi, a codec it lacks)
function sourceFailed() {
  const job = sourceOf;
  if (!job) return;
  job.unplayable = true;
  syncSource();
  toast('This browser cannot play that video file');
}
sourceVideo.addEventListener('error', sourceFailed);
sourceVideo.addEventListener('loadedmetadata', () => {
  if (!sourceVideo.videoWidth) return sourceFailed(); // sound alone: nothing to compare
  $('source').style.setProperty('--ar', String(sourceVideo.videoWidth / sourceVideo.videoHeight));
});

// The seconds of the video the route runs through. The server takes a frame
// every 1/fps seconds from the start, so camera i stands at i/fps. When the
// page did not ask for a rate, the frames are taken to span the whole video,
// short of the last gap between two of them.
function routeSeconds(job, cameras) {
  const duration = sourceVideo.duration;
  if (!isFinite(duration) || duration <= 0 || cameras < 2) return 0;
  const fps = Number(job.fields && job.fields.fps);
  if (fps > 0 && (cameras - 1) / fps <= duration + 0.5 / fps) return (cameras - 1) / fps;
  return (duration * (cameras - 1)) / (cameras - 0.5);
}

// Is the route in the viewer still the one the video was filmed along? One
// drawn or changed in the editor has nothing to do with the video any more.
function routeIsVideos(job) {
  const now = viewer.cameras, was = job.route0;
  if (!was || was.length !== now.length) return false;
  for (let i = 0; i < now.length; i++) {
    const a = now[i].matrix, b = was[i];
    for (let k = 0; k < 16; k++) if (Math.abs(a[k] - b[k]) > 1e-3 * (1 + Math.abs(b[k]))) return false;
  }
  return true;
}

function canFollow() {
  const job = sourceOf;
  return !!job && !$('source').hidden && !!viewer && job.id === shownId && sourceVideo.readyState >= 1 && viewer.cameras.length > 1 && !!viewer.curve && routeIsVideos(job);
}

// Ties the view to the video: from here on it stands where the camera stood
// at the moment the video shows, until the scene is taken hold of.
function follow() {
  if (following && viewer.flight) return true;
  if (!canFollow()) return false;
  const seconds = routeSeconds(sourceOf, viewer.cameras.length);
  if (!seconds) return false;
  if (editor) setTool('orbit'); // the view cannot be drawn on while it flies
  following = true;
  if (!viewer.playRoute(() => sourceVideo.currentTime / seconds)) following = false;
  else viewer.onFlight(true);
  return following;
}

sourceVideo.addEventListener('play', follow);
// scrubbing a video that stands still shows that moment in the scene as well
sourceVideo.addEventListener('seeking', follow);
// A merged scene: its files side by side, or each where its own coordinates put it.
let arranging = false;
$('tog-row').addEventListener('click', async () => {
  const job = shownJob();
  if (!job || !job.parts || arranging || editBusy) return;
  arranging = true;
  try {
    job.row = !job.row;
    const result = await mergedResult(job);
    URL.revokeObjectURL(job.result.url);
    job.result = result;
    job.counted = null;
    if (jobs.includes(job) && shownId === job.id) await showJob(job);
  } catch (e) {
    console.error(e);
    job.row = !job.row;
    setStatus('Could not arrange the files anew: ' + e.message, 'bad');
  } finally {
    arranging = false;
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
    // the editor works on points: a mesh is edited as the points sampled from its surface
    `${state.points.toLocaleString()} points${viewer && viewer.solid ? ', sampled from the mesh to edit it (Download still gives the mesh as it arrived)' : ''}. ` +
    (none ? 'Nothing selected: Colour, Clean up and Surface work on all of them.' : `${state.selected.toLocaleString()} selected: Region, Clean up and Surface work on them.`);
  $('ed-crop').disabled = $('ed-delete').disabled = $('ed-grow').disabled = $('ed-size').disabled = none;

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
  $$('#editor [data-trim]').forEach((b) => (b.disabled = !state.trimmed));
  $('ed-trim-off').disabled = !state.trimmed;
  $('ed-trim').setAttribute('aria-pressed', String(!!state.trimmed));
  showTrimEstimate();

  $('ed-undo').disabled = !state.canUndo;
  $('ed-redo').disabled = !state.canRedo;
  const job = shownJob();
  $('ed-reset').disabled = !state.dirty && !(job && job.edited);
  $('tog-row').disabled = !$('ed-reset').disabled; // the edits were made to this arrangement
}

// The editor, holding what the viewer shows; null when there is nothing.
// A mesh is shown as points from here on: those are what the editor changes.
async function getEditor() {
  if (!viewer || !viewer.model) return null;
  if (!editor) {
    const { Editor } = await import('./editor.js');
    if (!editor) editor = new Editor(viewer, showEditState);
    editor.brushSize = Number($('ed-brush').value);
    editor.tolerance = Number($('ed-tolerance').value) / 100;
    editor.visibleOnly = $('ed-visible').checked;
    viewer.insetOn = $('ed-cam-inset').checked;
    editor.say = (text) => setEditStatus(text);
  }
  if (!viewer.model) return null;
  if (viewer.solid && !viewer.setAsPoints(true)) return null;
  syncViewbar();
  if (!editor.active) {
    if (!editor.open()) return null;
    setTool(currentTool());
  }
  return editor;
}

// Before something else takes the viewer: the edits made to this one stay with it.
function keepEdits() {
  const job = shownJob();
  if (job && editor && editor.active && editor.dirty) job.edited = editor.exportBlob();
}

// Runs one operation of the editor, with a word in the status line before and after.
async function edit(label, fn) {
  if (editBusy) return;
  editBusy = true;
  askReset(false);
  try {
    const ed = await getEditor();
    if (!ed) {
      setEditStatus('There is nothing in the viewer to edit.', 'bad');
      return;
    }
    if (label) {
      setEditStatus(label, 'spin');
      await new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0))); // let the label show
    }
    const said = await fn(ed);
    if (said !== undefined) setEditStatus(said, 'ok');
  } catch (e) {
    console.error(e);
    setEditStatus(e instanceof RangeError ? 'Not enough memory for that here.' : 'That did not work: ' + e.message, 'bad');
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
          : tool === 'object' ? 'Click an object to select all of it, then drag to move it, Shift-drag to turn it, Shift and the wheel (or the size slider) to resize it. Shift-click takes an object away. The right button turns the scene.'
          : tool === 'move' ? 'Drag the selected part to where it belongs: it moves across the picture. Shift-drag turns it, Shift and the wheel resize it. The right button turns the scene, to move it the other way.'
          : tool === 'turn' ? 'Drag to turn the selected part about its middle. Shift-drag moves it, Shift and the wheel resize it. The right button turns the scene.'
          : 'Click a colour to select its area. Shift-click takes away. The right button turns the scene.'
    );
  } else if (/right button|Click a camera|an object of|of its size|Undo puts/.test($('ed-status').textContent)) setEditStatus('');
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
    askReset(false);
    setTool('orbit');
    if (editor && editor.active) editor.selectCamera(-1);
    // a mesh that was only looked at as points is a mesh again
    const job = shownJob();
    if (viewer && viewer.solid && !(editor && editor.active && editor.dirty) && !(job && job.edited)) viewer.setAsPoints(false);
    syncViewbar();
    return;
  }
  if (viewerFailed) {
    setEditStatus('The editor needs the 3D preview, which could not start in this browser.', 'bad');
    return;
  }
  setEditStatus('Preparing…', 'spin');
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
// the size of the selected part: the slider is a factor, 1/4 to 4, and goes back to the middle once let go
$('ed-size').addEventListener('input', (e) => {
  if (!editor || !editor.active || editBusy) return;
  const factor = Math.pow(4, Number(e.target.value) / 100);
  if (editor.resizeSelection(factor)) setEditStatus(`${Math.round(factor * 100)}% of its size.`);
  else setEditStatus('Select the part to resize first, with Brush, Box or Wand.');
});
$('ed-size').addEventListener('change', (e) => {
  e.target.value = 0;
  if (editor && editor.moving) {
    editor.endMove();
    setEditStatus(`Resized ${editor.selected.toLocaleString()} points. Undo puts them back.`, 'ok');
  }
});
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
      if (!blob) return 'Convert the points to a mesh first.';
      const job = shownJob();
      const name = saveBlob(blob, `${job ? job.stem : 'result'}-asset.${b.dataset.mesh}`);
      return `Saved ${name}, ${fmtBytes(blob.size)}.`;
    })
  )
);

// ─── Trim: the mesh made small enough for a browser or a phone
$('ed-trim').addEventListener('click', () =>
  edit('Starting the trimmer…', async (ed) => {
    setTool('orbit');
    const said = await ed.trim(trimOptions(), (text) => setEditStatus(text, 'spin'));
    if (!ed.trimmed || said === undefined) return said;
    const job = shownJob(), blob = ed.trimBlob('glb', $('ed-trim-tight').checked);
    return `${said} Saved as a .glb it is ${fmtBytes(blob.size)}${job && job.result.format === 'glb' && !ed.mesh ? `, where it arrived as ${fmtBytes(job.result.blob.size)}` : ''}.`;
  })
);
// what the trim would come to, as the options are chosen
function trimOptions() {
  const colours = $('ed-trim-colours').value;
  return { triangles: Number($('ed-trim-size').value), colours: colours === 'vertex' ? 'vertex' : 'texture', textureSize: Number(colours) || 1024 };
}
function showTrimEstimate() {
  const about = $('ed-trim-about');
  const bytes = editor && editor.active ? editor.trimEstimate({ ...trimOptions(), tight: $('ed-trim-tight').checked }) : 0;
  const job = shownJob();
  about.textContent = bytes ? `about ${fmtBytes(bytes)}${job && job.result && job.result.format === 'glb' && !editor.mesh ? `, from ${fmtBytes(job.result.blob.size)}` : ''}` : '';
}
['ed-trim-size', 'ed-trim-colours', 'ed-trim-tight'].forEach((id) => $(id).addEventListener('change', showTrimEstimate));

$('ed-trim-off').addEventListener('click', () =>
  edit('', (ed) => {
    const built = ed.mesh;
    ed.dropMesh();
    if (built) {
      // the mesh the points were converted to was what got trimmed: that again
      ed.mesh = built;
      ed.viewer.showMesh(built);
      ed.report();
    }
    return 'As it was before trimming.';
  })
);
$('ed-trim-edges').addEventListener('change', (e) => viewer && viewer.setEdges(e.target.checked));
$$('#editor [data-trim]').forEach((b) =>
  b.addEventListener('click', () =>
    edit('Writing the file…', (ed) => {
      const blob = ed.trimBlob(b.dataset.trim, $('ed-trim-tight').checked);
      if (!blob) return 'Trim the mesh first.';
      const job = shownJob();
      const name = saveBlob(blob, `${job ? job.stem : 'result'}-trimmed.${b.dataset.trim}`);
      return `Saved ${name}, ${fmtBytes(blob.size)}.`;
    })
  )
);

$('ed-undo').addEventListener('click', () => edit('', (ed) => (ed.undo(), 'Undone.')));
$('ed-redo').addEventListener('click', () => edit('', (ed) => (ed.redo(), 'Redone.')));

// ─── Reset: every edit discarded. It cannot be undone, so it asks first - in
// the panel itself, with no window popping up: a confirm() box stops the page,
// and throws the viewer out of full screen.
function askReset(on) {
  const ask = $('ed-reset-ask'), button = $('ed-reset');
  if (ask.hidden === !on) return;
  const held = ask.contains(document.activeElement);
  ask.hidden = !on;
  button.hidden = on;
  button.setAttribute('aria-expanded', String(on));
  clearTimeout(askReset.timer);
  if (on) {
    $('ed-reset-no').focus(); // the answer that loses nothing is the one under Enter
    askReset.timer = setTimeout(() => askReset(false), 20000);
  } else if (held && !button.disabled) button.focus();
}
$('ed-reset').addEventListener('click', () => {
  if (shownJob() && !editBusy) askReset(true);
});
$('ed-reset-no').addEventListener('click', () => askReset(false));
$('ed-reset-ask').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  askReset(false);
});
$('ed-reset-yes').addEventListener('click', async () => {
  const job = shownJob();
  askReset(false);
  if (!job || editBusy || !viewer) return;
  editBusy = true;
  $('editor').classList.add('busy');
  setEditStatus('Going back to the original…', 'spin');
  try {
    await new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0))); // let the line show
    viewer.stopRoute();
    // the file comes back where it stood, so the view can stay where it is -
    // unless what was in the viewer was an earlier, cut-down version of it
    const view = job.edited ? null : { position: viewer.camera.position.clone(), target: viewer.controls.target.clone() };
    job.edited = null;
    if (editor) editor.dirty = false; // nothing of it is to be kept
    await openShown(job);
    if (view && shownId === job.id) {
      viewer.camera.position.copy(view.position);
      viewer.controls.target.copy(view.target);
      viewer.controls.update();
      viewer.dirty = true;
    }
    setEditStatus('Every edit discarded: this is the result as it arrived.', 'ok');
  } catch (e) {
    console.error(e);
    setEditStatus('Could not go back to the original: ' + e.message, 'bad');
  } finally {
    editBusy = false;
    $('editor').classList.remove('busy');
  }
});

$('ed-save').addEventListener('click', () =>
  edit('Writing the file…', (ed) => {
    const job = shownJob();
    const blob = ed.exportBlob();
    const name = saveBlob(blob, `${job ? job.stem : 'result'}-edited.glb`);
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
// so what is in it can be turned, flown through and edited there.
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
    localStorage.setItem('anything-to-3d-theme', root.dataset.theme);
  } catch {}
});

showServer();
refreshConnection();
