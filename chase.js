// anything-to-3d — the working animation, which is a little game of tag in a maze, a new maze each
// time. A green monster wears a mask and five others, each a different colour, want it. Whoever
// catches the one in the mask takes the mask and is chased in turn, the green one too: then it
// has to catch the mask back. The round ends when the mask leaves by the exit: on the green
// monster's face that is an escape, on another's the mask is lost. Arrow keys (or WASD, or a
// swipe) run the green monster; space (or a tap on it) is a hop while it wears the mask, which
// leaves those nearby seeing stars. The Auto button hands the green monster to the page, and so
// it begins, and quietly: the tune and the sounds are for the one who plays (M, or the button by
// the score, turns them off). Chase.start(el) / Chase.stop().
'use strict';

window.Chase = (() => {
  const INK = '#1b1b1f';
  const HAND = '#ff8a1e';
  const RATIO = 76 / 72; // the drawing's height over its width

  const eyes =
    `<circle cx="35" cy="25" r="6.5" fill="#fff"/><circle cx="47.5" cy="26" r="6" fill="#fff"/>` +
    `<circle cx="37.6" cy="25.4" r="2.4" fill="${INK}" stroke="none"/><circle cx="50" cy="26.4" r="2.2" fill="${INK}" stroke="none"/>`;
  const FACES = {
    mask:
      `<path fill="#fff" d="M22 14h26q2 0 2 2v15c0 11-7 19-15 19s-15-8-15-19V16q0-2 2-2z"/>` +
      `<path d="M24.5 25q4-4.5 8 0M37.5 25q4-4.5 8 0" stroke-width="2.3"/>` +
      `<ellipse cx="25" cy="32.5" rx="3.3" ry="2.1" fill="#f0323c" stroke="none"/><ellipse cx="45" cy="32.5" rx="3.3" ry="2.1" fill="#f0323c" stroke="none"/>` +
      `<path d="M26.5 35.5q4.5 4.5 8.5 1q4 3.5 8.5-1" stroke-width="2"/>` +
      `<path d="M30.5 41.5q4.5 3 9 0M35 44.5v3.5" stroke-width="1.5"/>`,
    shout: eyes + `<path fill="#e8323c" d="M33 37q8-4 16 0q1 10-8 10t-8-10z"/><path fill="#fff" stroke-width="1" d="M36.5 37h9v2.6h-9z"/>`,
    smile: eyes + `<path d="M36 36.5q5.5 4.5 11 0"/>`,
    grin: eyes + `<path fill="#e8323c" d="M35.5 36q6 8 12 0z"/>`,
    ooh: eyes + `<ellipse cx="41.5" cy="38.5" rx="2.6" ry="3.2" fill="#7a1f2b"/>`,
  };

  // the one who starts in the mask (and is the player's) first, then the five who want it
  const CAST = [
    ['#22c55e', 'grin'],
    ['#8ee9f6', 'shout'],
    ['#b8f21a', 'smile'],
    ['#f7e8ad', 'ooh'],
    ['#ffb21c', 'grin'],
    ['#ffa6c9', 'smile'],
  ];
  const WANT = ['mask!', 'mine!', 'gimme!', 'wait up!', 'share?', 'ooh, mask!', 'my turn!', 'pleeease', 'so cool!', 'get it!'];
  const TEASE = ['nope!', 'hehe', 'catch me!', 'too slow!', 'my mask!', 'la la la'];

  const sprite = (fill, face) =>
    `<svg viewBox="-4 -8 72 76"><g fill="none" stroke="${INK}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="M25 9l-3-9M32 7l1-10M39 9l4-8"/>` +
    `<path fill="${fill}" d="M14 66C7 50 9 22 21 12c8-7 20-7 27 1c10 13 9 37 2 53z"/>` +
    `<path d="M32 8c-2 20 1 40 0 58M11 42c13 3 31 3 43-1" stroke-width="1.3" opacity=".7"/>` +
    `<g class="mon-face">${FACES[face]}</g><g class="mon-mask">${FACES.mask}</g>` + // the mask goes from face to face
    `<circle class="mon-hand" cx="7" cy="38" r="6.5" fill="${HAND}"/><circle class="mon-hand b" cx="57" cy="38" r="6.5" fill="${HAND}"/>` +
    `</g></svg>`;

  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const touch = matchMedia('(pointer: coarse)');
  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // directions: 0 up, 1 right, 2 down, 3 left
  const DX = [0, 1, 0, -1];
  const DY = [-1, 0, 1, 0];
  const KEYS = { arrowup: 0, w: 0, arrowright: 1, d: 1, arrowdown: 2, s: 2, arrowleft: 3, a: 3 };

  const PACE = 4; // the runner's speed, cells a second
  const AIR = 0.55; // seconds a hop lasts
  const HOP_EVERY = 3.5; // seconds between the player's hops
  const HOP_BOT = 6; // and between those of a monster that runs by itself
  const IDLE = 12; // seconds without a key before the green monster runs by itself again

  let host = null, canvas = null, ctx = null, hud = null, hudText = null, hudHop = null, hudAuto = null, hudSound = null;
  let mons = [];
  let raf = 0, last = 0, clock = 0, talk = 0;
  let W = 0, H = 0, size = 0, cell = 0, ox = 0, oy = 0, dpr = 1;
  let ink = INK, accent = '#4553d6', paintIn = 0;

  // the maze: for each cell, a bit per direction that is open
  let cols = 0, rows = 0, open = null, crumbs = null, toExit = null;
  let startCell = 0, exitCell = 0;
  let mode = 'play', modeT = 0; // play | won (the mask is out of the door, whoever wore it)
  let holder = 0; // who wears the mask
  let escapes = 0, lost = 0, level = 0;
  let auto = true, idle = 0, played = false, hudKey = '';
  let swipe = null;

  // ── the tune and the sounds, all made here: a few oscillators, no files

  const Sound = (() => {
    const BARS = [
      // the root of the bar's chord, then its eight notes (0 is a rest)
      [48, 72, 76, 79, 76, 72, 76, 79, 84],
      [45, 81, 76, 72, 76, 81, 76, 72, 0],
      [41, 77, 81, 84, 81, 77, 81, 84, 81],
      [43, 79, 83, 86, 83, 79, 77, 74, 0],
      [48, 84, 0, 79, 76, 84, 0, 79, 76],
      [45, 81, 0, 76, 72, 81, 84, 81, 76],
      [41, 77, 79, 81, 84, 86, 84, 81, 77],
      [43, 79, 0, 83, 0, 86, 83, 79, 0],
    ];
    const hz = (note) => 440 * Math.pow(2, (note - 69) / 12);
    let ac = null, master = null, music = null, soft = null, hiss = null;
    let on = false, timer = 0, next = 0, beat = 0, crumb = 0, pace = 1;
    let muted = false;
    try {
      muted = localStorage.getItem('anything-to-3d-sound') === 'off';
    } catch {}

    function wake() {
      if (!ac) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return false;
        ac = new AC();
        master = ac.createGain();
        master.gain.value = muted ? 0 : 1;
        master.connect(ac.destination);
        music = ac.createGain();
        music.gain.value = 0;
        soft = ac.createBiquadFilter(); // takes the edge off the square wave
        soft.type = 'lowpass';
        soft.frequency.value = 2200;
        soft.connect(music);
        music.connect(master);
        hiss = ac.createBuffer(1, Math.floor(ac.sampleRate * 0.2), ac.sampleRate);
        const data = hiss.getChannelData(0);
        for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      }
      if (ac.state === 'suspended') ac.resume().catch(() => {});
      return true;
    }

    // one note: from f0 to f1 over its length, quick in, fading out
    function tone(out, type, f0, f1, t, len, vol) {
      const osc = ac.createOscillator(), gain = ac.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(f0, t);
      if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(f1, t + len);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(vol, t + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + len);
      osc.connect(gain).connect(out);
      osc.start(t);
      osc.stop(t + len + 0.02);
    }

    function tick(out, t, len, vol) {
      const src = ac.createBufferSource(), gain = ac.createGain(), high = ac.createBiquadFilter();
      src.buffer = hiss;
      high.type = 'highpass';
      high.frequency.value = 6000;
      gain.gain.setValueAtTime(vol, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + len);
      src.connect(high).connect(gain).connect(out);
      src.start(t);
      src.stop(t + len);
    }

    // the tune is written a little ahead of the clock, an eighth note at a time
    function schedule() {
      if (document.hidden) return;
      if (next < ac.currentTime) next = ac.currentTime + 0.05;
      const len = 0.21 / pace;
      while (next < ac.currentTime + 0.25) {
        const bar = BARS[Math.floor(beat / 8) % BARS.length], i = beat % 8;
        const note = bar[1 + i];
        if (note) tone(soft, 'square', hz(note), hz(note), next, len * 0.92, 0.07);
        if (i % 2 === 0) tone(music, 'triangle', hz(bar[0] + (i % 4 ? 7 : 0)), hz(bar[0] + (i % 4 ? 7 : 0)), next, len * 1.7, 0.22);
        else tick(music, next, 0.04, 0.05);
        next += len;
        beat++;
      }
    }

    const FX = {
      hop: (t) => tone(master, 'square', 300, 900, t, 0.22, 0.09),
      stars: (t) => {
        tone(master, 'triangle', 500, 140, t + 0.1, 0.3, 0.2);
        tick(master, t + 0.1, 0.12, 0.1);
      },
      crumb: (t) => tone(master, 'triangle', (crumb ^= 1) ? 990 : 1320, 1500, t, 0.06, 0.07),
      caught: (t) => [466, 392, 330, 233].forEach((f, i) => tone(master, 'sawtooth', f, f * 0.94, t + i * 0.15, 0.2, 0.07)),
      won: (t) => [72, 76, 79, 84, 79, 84, 88].forEach((n, i) => tone(master, 'square', hz(n), hz(n), t + i * 0.085, i === 6 ? 0.45 : 0.12, 0.08)),
      back: (t) => [67, 72, 79].forEach((n, i) => tone(master, 'triangle', hz(n), hz(n), t + i * 0.07, 0.14, 0.14)),
      swap: (t) => tone(master, 'triangle', 660, 880, t, 0.08, 0.05),
    };

    return {
      // the player is at the keys: the tune starts (a key or a tap is also what lets a page make sound)
      play() {
        if (on || !wake()) return;
        on = true;
        music.gain.cancelScheduledValues(ac.currentTime);
        music.gain.setTargetAtTime(0.55, ac.currentTime, 0.12);
        next = 0;
        beat = 0;
        clearInterval(timer);
        timer = setInterval(schedule, 60);
        schedule();
      },
      rest() {
        if (!on) return;
        on = false;
        clearInterval(timer);
        music.gain.cancelScheduledValues(ac.currentTime);
        music.gain.setTargetAtTime(0, ac.currentTime, 0.1);
      },
      fx(name) {
        if (on && !document.hidden) FX[name](ac.currentTime);
      },
      faster(level) {
        pace = Math.min(1.24, 1 + level * 0.03);
      },
      get muted() {
        return muted;
      },
      mute(off) {
        muted = off;
        if (master) master.gain.setTargetAtTime(off ? 0 : 1, ac.currentTime, 0.03);
        try {
          localStorage.setItem('anything-to-3d-sound', off ? 'off' : 'on');
        } catch {}
      },
    };
  })();

  // ── the maze

  function distances(from) {
    const dist = new Int16Array(cols * rows).fill(-1);
    const queue = [];
    for (const c of from) if (dist[c] < 0) (dist[c] = 0), queue.push(c);
    for (let i = 0; i < queue.length; i++) {
      const c = queue[i];
      for (let d = 0; d < 4; d++) {
        if (!(open[c] & (1 << d))) continue;
        const n = c + DX[d] + DY[d] * cols;
        if (dist[n] < 0) (dist[n] = dist[c] + 1), queue.push(n);
      }
    }
    return dist;
  }

  function newMaze() {
    const count = cols * rows;
    open = new Uint8Array(count);
    const link = (c, d) => {
      open[c] |= 1 << d;
      open[c + DX[d] + DY[d] * cols] |= 1 << ((d + 2) % 4);
    };
    const inside = (c, d) => {
      const x = (c % cols) + DX[d], y = Math.floor(c / cols) + DY[d];
      return x >= 0 && y >= 0 && x < cols && y < rows;
    };
    // one winding path to every cell…
    const seen = new Uint8Array(count);
    const stack = [Math.floor(Math.random() * count)];
    seen[stack[0]] = 1;
    while (stack.length) {
      const c = stack[stack.length - 1];
      const ways = [0, 1, 2, 3].filter((d) => inside(c, d) && !seen[c + DX[d] + DY[d] * cols]);
      if (!ways.length) {
        stack.pop();
        continue;
      }
      const d = pick(ways);
      link(c, d);
      seen[c + DX[d] + DY[d] * cols] = 1;
      stack.push(c + DX[d] + DY[d] * cols);
    }
    // …then holes in it, most of all at dead ends: a way round is what makes a chase
    const ends = (c) => [1, 2, 4, 8].includes(open[c]);
    for (let c = 0; c < count; c++) {
      for (const d of [1, 2]) {
        if (!inside(c, d) || open[c] & (1 << d)) continue;
        const n = c + DX[d] + DY[d] * cols;
        if (Math.random() < (ends(c) || ends(n) ? 0.6 : 0.14)) link(c, d);
      }
    }

    // in at the left, out at the right, as far apart as the maze allows
    startCell = Math.floor(Math.random() * rows) * cols;
    const fromStart = distances([startCell]);
    exitCell = cols - 1;
    for (let y = 0; y < rows; y++) {
      const c = y * cols + cols - 1;
      if (fromStart[c] > fromStart[exitCell]) exitCell = c;
    }
    toExit = distances([exitCell]);
    crumbs = new Uint8Array(count).fill(1);

    // the five start well away from the door the runner comes in by
    const far = [];
    for (let c = 0; c < count; c++) if (c !== exitCell) far.push(c);
    far.sort((a, b) => fromStart[b] - fromStart[a]);
    const pool = far.slice(0, Math.max(5, Math.floor(count * 0.45)));
    mons.forEach((m, i) => {
      if (!i) return;
      m.home = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
    });
    placeAll();
    mode = 'play';
  }

  function place(m, c) {
    Object.assign(m, { cx: c % cols, cy: Math.floor(c / cols), d: -1, t: 0, last: -1, want: -1, air: 0, lift: 0, spin: 0, stun: 0, jig: 0, shield: 0, hopIn: 0 });
    m.el.classList.remove('dizzy');
  }

  // a new maze: the mask is on the green face again
  function placeAll() {
    holder = 0;
    mons.forEach((m, i) => {
      place(m, i ? m.home : startCell);
      m.el.classList.toggle('masked', !i);
    });
    mons[0].shield = 1.6;
    crumbs[startCell] = 0;
  }

  // The mask changes faces: the one who lost it sees stars for a moment, the one who has it gets a head start.
  function take(by) {
    const from = mons[holder];
    holder = mons.indexOf(by);
    from.el.classList.remove('masked');
    by.el.classList.add('masked');
    Object.assign(from, { stun: 1.1, air: 0, lift: 0, spin: 0 });
    from.el.classList.add('dizzy');
    Object.assign(by, { shield: 1.2, hopIn: 2.5, last: -1 });
    say(by, pick(['got it!', 'my mask!', 'mine now!', 'tag!']), 1.2);
    Sound.fx(by === mons[0] ? 'back' : from === mons[0] ? 'caught' : 'swap');
  }

  // ── the page

  function build(el) {
    host = el;
    canvas = document.createElement('canvas');
    ctx = canvas.getContext('2d');
    hud = document.createElement('div');
    hud.className = 'chase-hud';
    hud.innerHTML =
      '<span></span><i>hop</i><button type="button" class="chase-auto" title="Auto: the green monster plays by itself">Auto</button><button type="button" class="chase-snd">' +
      '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z" fill="currentColor"/><path class="snd-on" d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/><path class="snd-off" d="M16 9.5l5 5M21 9.5l-5 5"/></svg></button>';
    hudText = hud.children[0];
    hudHop = hud.children[1];
    hudAuto = hud.children[2];
    hudSound = hud.children[3];
    hudAuto.addEventListener('click', () => (auto ? took() : setAuto()));
    hudSound.addEventListener('click', () => sound(Sound.muted));
    for (const button of [hudAuto, hudSound]) {
      for (const type of ['pointerdown', 'pointerup']) button.addEventListener(type, (e) => e.stopPropagation()); // not a tap on the maze
      button.addEventListener('click', (e) => e.detail && button.blur()); // after a mouse click, space is a hop again
    }
    sound(!Sound.muted);
    host.append(canvas, hud);
    mons = CAST.map(([fill, face], i) => {
      const m = document.createElement('div');
      m.className = 'mon';
      m.innerHTML = `<div class="mon-shadow"></div><div class="mon-body">${sprite(fill, face)}</div><div class="mon-stars">✶✶✶</div><div class="mon-say"></div>`;
      host.append(m);
      return {
        el: m, shadow: m.children[0], body: m.children[1], sayEl: m.children[3],
        cx: 0, cy: 0, d: -1, t: 0, last: -1, want: -1, face: 1, phase: rand(0, 6), sayT: 0,
        air: 0, lift: 0, spin: 0, stun: 0, jig: 0, shield: 0, hopIn: 0, home: 0,
        // without the mask: how fast it is, how far it notices the mask from, how often it then goes for it
        pace: i ? 0.5 + 0.05 * i + rand(-0.02, 0.02) : 0.72, sight: i ? 4 + i : 8, keen: i ? rand(0.55, 0.9) : 0.9,
      };
    });

    host.addEventListener('pointerdown', (e) => {
      swipe = { x: e.clientX, y: e.clientY, moved: false };
    });
    host.addEventListener('pointermove', (e) => {
      if (!swipe) return;
      const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
      if (Math.hypot(dx, dy) < 18) return;
      steer(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 1 : 3) : dy > 0 ? 2 : 0);
      swipe = { x: e.clientX, y: e.clientY, moved: true }; // a finger that turns without lifting turns the monster too
    });
    host.addEventListener('pointerup', (e) => {
      const tap = swipe && !swipe.moved;
      swipe = null;
      if (!tap) return;
      // a tap on the monster is a hop; anywhere else, it runs that way
      const box = host.getBoundingClientRect();
      const [px, py] = spot(mons[0]);
      const dx = (e.clientX - box.left - ox) / cell - px - 0.5, dy = (e.clientY - box.top - oy) / cell - py - 0.5;
      if (Math.hypot(dx, dy) < 0.75) hop(true);
      else steer(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 1 : 3) : dy > 0 ? 2 : 0);
    });
    host.addEventListener('pointercancel', () => (swipe = null));
  }

  function sound(on) {
    Sound.mute(!on);
    hudSound.setAttribute('aria-pressed', String(on));
    hudSound.title = on ? 'Sound is on (M)' : 'Sound is off (M)';
    hudSound.setAttribute('aria-label', on ? 'Turn the game sound off' : 'Turn the game sound on');
  }

  function onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const on = e.target instanceof Element ? e.target : document.body;
    if (on.closest('input, textarea, select, dialog, [contenteditable]')) return;
    const control = on.closest('button, a, summary');
    const key = e.key.toLowerCase();
    if (key in KEYS) {
      e.preventDefault(); // the arrows are the monster's while it runs, not the page's
      if (control) control.blur(); // so that space is a hop from here on, not a press of that button
      if (!e.repeat) steer(KEYS[key]);
    } else if (key === 'm' && !e.repeat) {
      sound(Sound.muted);
    } else if (key === ' ' && !control) {
      e.preventDefault();
      if (!e.repeat) hop(true);
    }
  }

  // the player takes the green monster…
  function took() {
    auto = false;
    idle = 0;
    played = true;
    Sound.play();
  }

  // …and gives it back to the page
  function setAuto() {
    auto = true;
    mons[0].want = -1;
    Sound.rest();
  }

  function steer(d) {
    const r = mons[0];
    if (auto) r.last = -1; // it stops going its own way
    took();
    r.want = d;
    if (mode !== 'play') return;
    if (r.d >= 0 && d === (r.d + 2) % 4) {
      // about turn, between two cells
      r.cx += DX[r.d];
      r.cy += DY[r.d];
      r.d = d;
      r.t = 1 - r.t;
    }
  }

  // Up and over, for the one in the mask: no one can catch it in the air, and those close by see stars.
  function hop(mine) {
    if (mine) {
      took();
      if (holder !== 0) return; // no mask, no hop
    }
    const r = mons[holder];
    if (mode !== 'play' || r.air > 0 || r.hopIn > 0 || r.stun > 0) return;
    r.air = AIR;
    r.hopIn = mine ? HOP_EVERY : HOP_BOT;
    say(r, pick(['boing!', 'hop!', 'whee!']), 0.9);
    Sound.fx('hop');
    const [px, py] = spot(r);
    let said = false;
    for (const c of mons) {
      if (c === r) continue;
      const [x, y] = spot(c);
      if (Math.hypot(x - px, y - py) > 1.7) continue;
      c.stun = rand(1.7, 2.3);
      c.el.classList.add('dizzy');
      if (!said) say(c, pick(['oof!', 'ow!', 'hey!']), 0.9);
      said = true;
    }
    if (said) Sound.fx('stars');
  }

  function layout() {
    const w = host.clientWidth, h = host.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    if (w === W && h === H && ratio === dpr && open) return;
    W = w;
    H = h;
    dpr = ratio;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    // room above for the buttons of the stage and the score, a little at the sides
    const top = 46, side = 10, foot = 6;
    const aim = clamp(Math.sqrt((W * H) / 90), 34, 76);
    const c = clamp(Math.round((W - side * 2) / aim), 5, 18);
    const r = clamp(Math.floor((H - top - foot) / aim), 3, 11);
    cell = Math.max(8, Math.floor(Math.min((W - side * 2) / c, (H - top - foot) / r)));
    ox = Math.round((W - c * cell) / 2);
    oy = top + Math.round((H - top - foot - r * cell) / 2);
    const s = Math.round(cell * 0.74);
    if (s !== size) {
      size = s;
      for (const m of mons) {
        m.el.style.width = s + 'px';
        m.el.style.height = s * RATIO + 'px';
      }
    }
    if (c !== cols || r !== rows || !open) {
      cols = c;
      rows = r;
      newMaze();
    }
  }

  function say(m, text, seconds = 1.25) {
    m.sayEl.textContent = text;
    m.sayEl.classList.add('on');
    m.sayT = seconds;
  }

  // where a monster is, in cells
  const spot = (m) => (m.d < 0 ? [m.cx, m.cy] : [m.cx + DX[m.d] * m.t, m.cy + DY[m.d] * m.t]);
  const at = (m) => m.cx + m.cy * cols;
  const can = (m, d) => d >= 0 && !!(open[at(m)] & (1 << d));

  function walk(m, distance, choose, arrive) {
    while (distance > 0) {
      if (m.d < 0) {
        m.d = choose(m);
        m.t = 0;
        if (m.d < 0) return;
      }
      if (m.t + distance < 1) {
        m.t += distance;
        return;
      }
      distance -= 1 - m.t;
      m.cx += DX[m.d];
      m.cy += DY[m.d];
      m.last = m.d;
      m.d = -1;
      m.t = 0;
      if (arrive && arrive(m)) return;
    }
  }

  // ── a step of the game

  function step(now) {
    raf = requestAnimationFrame(step);
    let dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    layout();
    if (W < 60 || H < 60) return;
    if (calm.matches && auto) dt *= 0.45; // a stroll, until someone takes the keys
    clock += dt;

    const me = mons[0];
    if (!auto && (idle += dt) > IDLE) setAuto();

    if (mode === 'play') {
      const r = mons[holder];
      const others = mons.filter((m) => m !== r);
      for (const m of mons) {
        m.hopIn -= dt;
        m.shield -= dt;
        if (m.stun > 0 && (m.stun -= dt) <= 0) m.el.classList.remove('dizzy');
      }
      if (r.air > 0) {
        r.air -= dt;
        const t = clamp(1 - r.air / AIR, 0, 1);
        r.lift = Math.sin(Math.PI * t) * cell * 0.85;
        r.spin = 360 * t * r.face;
        if (r.air <= 0) Object.assign(r, { lift: 0, spin: 0, shield: Math.max(r.shield, 0.25) });
      }
      const awake = others.filter((c) => c.stun <= 0);
      const danger = distances(awake.flatMap((c) => (c.d < 0 ? [at(c)] : [at(c), at(c) + DX[c.d] + DY[c.d] * cols])));
      const toMask = distances([at(r)]);
      const quick = Math.min(1.25, 1 + level * 0.04);

      // the player's keys: the way wanted if it is open, else straight on
      const byHand = () => (can(me, me.want) ? me.want : can(me, me.last) ? me.last : -1);
      // in the mask and by itself: towards the exit, but not into anyone's arms
      const flee = () => {
        let best = -1, bestScore = -Infinity;
        for (let d = 0; d < 4; d++) {
          if (!can(r, d)) continue;
          const n = at(r) + DX[d] + DY[d] * cols;
          const near = danger[n] < 0 ? 9 : danger[n];
          const fear = near <= 1 ? 50 : near === 2 ? 6 : near === 3 ? 2 : 0;
          const score = -fear - toExit[n] - (d === (r.last + 2) % 4 ? 0.6 : 0) + rand(0, 0.5);
          if (score > bestScore) (bestScore = score), (best = d);
        }
        return best;
      };
      // without it and by itself
      const hunt = (c) => {
        const ways = [0, 1, 2, 3].filter((d) => can(c, d));
        if (toMask[at(c)] <= c.sight && r.shield <= 0 && Math.random() < c.keen) {
          // it has seen the mask: the shortest way there
          return ways.reduce((a, b) => (toMask[at(c) + DX[b] + DY[b] * cols] < toMask[at(c) + DX[a] + DY[a] * cols] ? b : a));
        }
        // a wanderer turns back only at a dead end, and would rather not walk into a friend
        const onward = ways.filter((d) => d !== (c.last + 2) % 4);
        const alone = onward.filter((d) => !others.some((o) => o !== c && at(o) === at(c) + DX[d] + DY[d] * cols));
        return pick(alone.length ? alone : onward.length ? onward : ways);
      };
      // the mask at the door: the round is over, well or badly for the green one
      const arrive = () => {
        if (r === me && crumbs[at(r)] && at(r) !== exitCell) Sound.fx('crumb');
        crumbs[at(r)] = 0;
        if (at(r) !== exitCell) return false;
        mode = 'won';
        modeT = 1.5;
        r.jig = 1.5;
        if (r === me) {
          if (!auto) escapes++; // the score is the player's, not the monster's own
          level++;
          Sound.fx('won');
          Sound.faster(level);
          say(r, pick(['made it!', 'yay!', 'ta-da!', 'bye bye!']), 1.4);
          say(pick(others), pick(['aww!', 'no fair!', 'come back!']), 1.4);
        } else {
          if (!auto) lost++;
          Sound.fx('caught');
          say(r, pick(['bye bye!', 'so long!', 'ta-ta!']), 1.4);
          say(me, pick(['my mask!', 'come back!', 'no fair!']), 1.4);
        }
        return true;
      };

      for (const m of mons) {
        if (m.stun > 0 || mode !== 'play') continue;
        const mine = m === me && !auto;
        // in the mask the green one is the quickest of all; without it, a player is nearly as quick, to win it back
        if (m === r) walk(m, (m === me ? 1 : 0.8) * PACE * dt, mine ? byHand : flee, arrive);
        else walk(m, (m !== me ? m.pace * quick : auto ? m.pace : 0.95) * PACE * dt, mine ? byHand : () => hunt(m));
      }

      // ── caught? Then the mask is the catcher's
      if (mode === 'play') {
        const [px, py] = spot(r);
        let by = null;
        for (const c of awake) {
          const [x, y] = spot(c);
          if (c.stun <= 0 && Math.hypot(x - px, y - py) < 0.58) by = c;
        }
        if (by && (r !== me || auto) && r.hopIn <= 0 && r.air <= 0) hop(false);
        else if (by && r.air <= 0 && r.shield <= 0) take(by);
      }

      // ── a word now and then
      talk -= dt;
      if (talk <= 0) {
        talk = rand(1.2, 2.6);
        const free = awake.filter((c) => c.sayT <= 0 && (c !== me || auto));
        if (Math.random() < 0.25 && r.air <= 0 && r.sayT <= 0) say(r, pick(TEASE));
        else if (free.length) say(pick(free), pick(WANT));
      }
    } else if ((modeT -= dt) <= 0) newMaze();

    paint(dt);
    draw(dt);
  }

  // ── the maze, the crumbs and the exit

  function paint(dt) {
    if ((paintIn -= dt) <= 0) {
      paintIn = 0.5; // the theme may change while they run
      const style = getComputedStyle(host);
      ink = style.color || INK;
      accent = style.getPropertyValue('--accent').trim() || accent;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.translate(ox, oy);

    // crumbs where the mask has not been yet
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.55;
    ctx.beginPath();
    for (let c = 0; c < crumbs.length; c++) {
      if (!crumbs[c] || c === exitCell) continue;
      const x = ((c % cols) + 0.5) * cell, y = (Math.floor(c / cols) + 0.5) * cell;
      ctx.moveTo(x + cell * 0.06, y);
      ctx.arc(x, y, Math.max(1.5, cell * 0.06), 0, Math.PI * 2);
    }
    ctx.fill();

    // the exit: a lit doorway in the right wall
    const ex = cols * cell, ey = (Math.floor(exitCell / cols) + 0.5) * cell;
    const glow = 0.5 + 0.5 * Math.sin(clock * 4);
    ctx.globalAlpha = 0.16 + 0.14 * glow;
    ctx.fillStyle = '#22c55e';
    ctx.beginPath();
    ctx.arc(ex - cell * 0.5, ey, cell * (0.52 + 0.1 * glow), 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    const dw = cell * 0.5, dh = cell * 0.74;
    ctx.beginPath();
    ctx.moveTo(ex - dw - cell * 0.08, ey + dh / 2);
    ctx.lineTo(ex - dw - cell * 0.08, ey - dh / 2 + dw / 2);
    ctx.arc(ex - dw / 2 - cell * 0.08, ey - dh / 2 + dw / 2, dw / 2, Math.PI, 0);
    ctx.lineTo(ex - cell * 0.08, ey + dh / 2);
    ctx.closePath();
    ctx.fillStyle = '#ffd84a';
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, cell * 0.04);
    ctx.strokeStyle = INK;
    ctx.stroke();
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.arc(ex - cell * 0.2, ey + dh * 0.08, Math.max(1.2, cell * 0.035), 0, Math.PI * 2);
    ctx.fill();

    // the walls
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = ink;
    ctx.lineWidth = Math.max(2.5, cell * 0.08);
    ctx.lineCap = 'round';
    ctx.beginPath();
    const line = (x0, y0, x1, y1) => {
      ctx.moveTo(x0 * cell, y0 * cell);
      ctx.lineTo(x1 * cell, y1 * cell);
    };
    for (let c = 0; c < open.length; c++) {
      const x = c % cols, y = Math.floor(c / cols);
      if (!(open[c] & 1)) line(x, y, x + 1, y);
      if (!(open[c] & 8)) line(x, y, x, y + 1);
      if (y === rows - 1) line(x, y + 1, x + 1, y + 1);
      if (x === cols - 1 && c !== exitCell) line(x + 1, y, x + 1, y + 1);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    // the sign over the door
    if (cell >= 30) {
      const fs = Math.round(clamp(cell * 0.2, 9, 13));
      const sy = ey - dh / 2 - fs * 0.35;
      ctx.font = `700 ${fs}px ui-monospace, Menlo, Consolas, monospace`;
      const sw = ctx.measureText('EXIT').width + fs * 0.9;
      const sx = Math.min(ex - cell * 0.08 - dw / 2, ex + 6 - sw / 2);
      ctx.fillStyle = '#16a34a';
      ctx.beginPath();
      ctx.roundRect(sx - sw / 2, sy - fs * 0.75, sw, fs * 1.5, fs * 0.75);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('EXIT', sx, sy + 0.5);
    }
  }

  // ── the monsters and the score

  function draw(dt) {
    const s = size;
    const still = calm.matches;
    for (const m of mons) {
      const [px, py] = spot(m);
      const x = ox + (px + 0.5) * cell, y = oy + (py + 0.5) * cell + s * RATIO * 0.5; // its feet
      const dance = m.jig > 0;
      if (dance) m.jig -= dt;
      const go = m.stun > 0 || m.air > 0 ? 0 : dance ? 1 : m.d >= 0 && mode === 'play' ? 1 : 0;
      m.phase += dt * (5 + 7 * go);
      const up = still ? 0.45 : Math.abs(Math.sin(m.phase));
      const bounce = (still ? 0 : up * s * 0.16 * go) + m.lift;
      const sx = 1 - (up - 0.45) * 0.1 * go;
      const sy = 1 + (up - 0.45) * 0.17 * go;
      if (dance) m.face = Math.sin(m.phase * 0.5) > 0 ? 1 : -1; // a little jig, this way and that
      else if (m.d === 1 || m.d === 3) m.face = m.d === 1 ? 1 : -1;
      const tilt = (m.d >= 0 && go ? DX[m.d] * 7 : 0) + m.spin + (m.stun > 0 ? Math.sin(clock * 16) * 9 : 0);
      m.el.style.transform = `translate3d(${(x - s / 2).toFixed(1)}px,${(y - s * RATIO).toFixed(1)}px,0)`;
      m.el.style.zIndex = String(Math.round(y) + (m.air > 0 ? 5000 : 0));
      m.el.style.opacity = m === mons[holder] && m.shield > 0 && mode === 'play' && Math.sin(clock * 22) > 0 ? '0.45' : '';
      m.body.style.transform = `translateY(${(-bounce).toFixed(1)}px) rotate(${tilt.toFixed(1)}deg) scale(${(m.face * sx).toFixed(3)},${sy.toFixed(3)})`;
      const shade = 1 - Math.min(0.6, bounce / (s * 2.2));
      m.shadow.style.transform = `scale(${shade.toFixed(2)})`;
      m.shadow.style.opacity = shade.toFixed(2);
      m.sayEl.style.marginBottom = bounce.toFixed(1) + 'px';
      if (m.sayT > 0 && (m.sayT -= dt) <= 0) m.sayEl.classList.remove('on');
    }

    const mine = holder === 0;
    const ready = mons[0].hopIn <= 0;
    const key = [auto, played, escapes, lost, mine, ready, touch.matches].join();
    if (key === hudKey) return;
    hudKey = key;
    const score = `escaped ${escapes} · lost ${lost}`;
    const how = touch.matches ? 'swipe to run, tap the mask to hop' : 'arrow keys to run, space to hop';
    hudText.textContent = auto ? (played ? `${score} · ${how}` : `Play while you wait: ${how}`) : mine ? score : `${score} · catch the mask back!`;
    hudHop.hidden = auto || !mine;
    hudHop.classList.toggle('off', !ready);
    hudAuto.setAttribute('aria-pressed', String(auto));
    hudAuto.setAttribute('aria-label', auto ? 'Auto is on: the green monster plays by itself. Press to play it yourself' : 'Auto is off. Press to let the green monster play by itself');
  }

  return {
    start(el) {
      if (!host) build(el);
      if (raf) return;
      document.addEventListener('keydown', onKey);
      setAuto(); // each wait begins with the monster on its own; the score is kept
      swipe = null;
      hudKey = '';
      last = performance.now();
      raf = requestAnimationFrame(step);
    },
    stop() {
      cancelAnimationFrame(raf);
      raf = 0;
      document.removeEventListener('keydown', onKey);
      Sound.rest();
    },
  };
})();
