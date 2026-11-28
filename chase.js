// video-to-3d — the working animation. A green monster in a mask runs about the stage and
// five others, each a different colour, run after it: they want the mask. When they corner
// it, it leaps over their heads and they bump into each other. Chase.start(el) / Chase.stop().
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

  // the one in the mask first, then the five who want it
  const CAST = [
    ['#22c55e', 'mask'],
    ['#8ee9f6', 'shout'],
    ['#b8f21a', 'smile'],
    ['#f7e8ad', 'ooh'],
    ['#ffb21c', 'grin'],
    ['#ffa6c9', 'smile'],
  ];
  const WANT = ['mask!', 'mine!', 'gimme!', 'wait up!', 'share?', 'ooh, mask!', 'my turn!', 'pleeease', 'so cool!', 'get it!'];
  const TEASE = ['nope!', 'hehe', 'catch me!', 'too slow!', 'my mask!', 'la la la'];
  const LEAP = 0.85; // seconds in the air

  const sprite = (fill, face) =>
    `<svg viewBox="-4 -8 72 76"><g fill="none" stroke="${INK}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="M25 9l-3-9M32 7l1-10M39 9l4-8"/>` +
    `<path fill="${fill}" d="M14 66C7 50 9 22 21 12c8-7 20-7 27 1c10 13 9 37 2 53z"/>` +
    `<path d="M32 8c-2 20 1 40 0 58M11 42c13 3 31 3 43-1" stroke-width="1.3" opacity=".7"/>` +
    FACES[face] +
    `<circle class="mon-hand" cx="7" cy="38" r="6.5" fill="${HAND}"/><circle class="mon-hand b" cx="57" cy="38" r="6.5" fill="${HAND}"/>` +
    `</g></svg>`;

  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  let host = null;
  let mons = [];
  let raf = 0, last = 0, clock = 0, talk = 0;
  let W = 0, H = 0, size = 0;
  let box = { x0: 0, x1: 0, y0: 0, y1: 0 }; // where their feet may be

  function build(el) {
    host = el;
    mons = CAST.map(([fill, face], i) => {
      const m = document.createElement('div');
      m.className = 'mon';
      m.innerHTML = `<div class="mon-shadow"></div><div class="mon-body">${sprite(fill, face)}</div><div class="mon-stars">✶✶✶</div><div class="mon-say"></div>`;
      host.append(m);
      return {
        el: m, shadow: m.children[0], body: m.children[1], sayEl: m.children[3],
        x: 0, y: 0, vx: 0, vy: 0, face: 1, phase: rand(0, 6), lift: 0, spin: 0, sayT: 0,
        // the runner
        turn: 0, leap: 0, safe: 0, taunt: 0, tauntIn: rand(4, 7),
        // a chaser: how far ahead it aims, where around the runner, how its pace comes and goes
        stun: 0, lead: rand(0, 0.45), ang: (i / 5) * Math.PI * 2, rad: rand(0.2, 0.9), freq: rand(0.5, 1.1), ph: rand(0, 6),
      };
    });
  }

  function layout() {
    W = host.clientWidth;
    H = host.clientHeight;
    const s = Math.round(clamp(Math.min(W, H * 1.3) * 0.17, 38, 140));
    if (s !== size) {
      size = s;
      for (const m of mons) {
        m.el.style.width = s + 'px';
        m.el.style.height = s * RATIO + 'px';
      }
    }
    box = { x0: s * 0.75, x1: W - s * 0.75, y0: Math.min(s * 1.55, H - 8), y1: H - 6 };
  }

  function reset() {
    layout();
    clock = 0;
    talk = 0.6;
    mons.forEach((m, i) => {
      Object.assign(m, { vx: 0, vy: 0, lift: 0, spin: 0, leap: 0, safe: 1, taunt: 0, stun: 0, sayT: 0 });
      m.el.classList.remove('dizzy');
      m.sayEl.classList.remove('on');
      if (i === 0) {
        m.x = W * 0.62;
        m.y = (box.y0 + box.y1) / 2;
      } else {
        m.x = box.x0 + rand(0, size);
        m.y = box.y0 + ((box.y1 - box.y0) * (i - 1)) / 4;
      }
    });
  }

  function say(m, text, seconds = 1.25) {
    m.sayEl.textContent = text;
    m.sayEl.classList.add('on');
    m.sayT = seconds;
  }

  // The runner jumps to wherever the chasers are not; those it jumps over see stars.
  function leap(r, chasers) {
    let best = null, bestD = -1;
    for (let i = 0; i < 14; i++) {
      const p = { x: rand(box.x0, box.x1), y: rand(box.y0, box.y1) };
      let d = Infinity;
      for (const c of chasers) d = Math.min(d, Math.hypot(p.x - c.x, p.y - c.y));
      if (d > bestD) (bestD = d), (best = p);
    }
    Object.assign(r, { leap: LEAP, fx: r.x, fy: r.y, tx: best.x, ty: best.y, taunt: 0 });
    say(r, pick(['boing!', 'hop!', 'whee!']), 0.9);
    let said = false;
    for (const c of chasers) {
      if (Math.hypot(c.x - r.x, c.y - r.y) > size * 1.5) continue;
      c.stun = rand(0.9, 1.4);
      c.el.classList.add('dizzy');
      if (!said) say(c, pick(['oof!', 'ow!', 'hey!']), 0.9);
      said = true;
    }
  }

  function move(m, dt) {
    m.x = clamp(m.x + m.vx * dt, box.x0, box.x1);
    m.y = clamp(m.y + m.vy * dt, box.y0, box.y1);
  }

  function step(now) {
    raf = requestAnimationFrame(step);
    let dt = Math.min(0.1, (now - last) / 1000); // a busy page skips frames: they still get where they were going
    last = now;
    if (calm.matches) dt *= 0.35; // a stroll instead of a chase
    layout();
    if (W < 60 || H < 40) return;
    clock += dt;

    const s = size;
    const top = s * 3; // the runner's pace, px a second
    const r = mons[0];
    const chasers = mons.slice(1);

    // who is closest to the mask, and where the pack is
    let nd = Infinity, cx = 0, cy = 0;
    for (const c of chasers) {
      cx += c.x / chasers.length;
      cy += c.y / chasers.length;
      if (c.stun <= 0) nd = Math.min(nd, Math.hypot(c.x - r.x, c.y - r.y));
    }

    // ── the one in the mask
    r.safe -= dt;
    if (r.leap > 0) {
      r.leap -= dt;
      const t = clamp(1 - r.leap / LEAP, 0, 1);
      const e = t * t * (3 - 2 * t);
      r.x = r.fx + (r.tx - r.fx) * e;
      r.y = r.fy + (r.ty - r.fy) * e;
      r.vx = (r.tx - r.fx) / LEAP;
      r.vy = (r.ty - r.fy) / LEAP;
      r.lift = Math.sin(Math.PI * t) * s * 1.5;
      r.spin = 360 * e * (r.tx > r.fx ? 1 : -1);
      if (r.leap <= 0) Object.assign(r, { lift: 0, spin: 0, safe: 0.5, turn: 0 });
    } else if (nd < s * 0.62 && r.safe <= 0) {
      leap(r, chasers);
    } else {
      r.tauntIn -= dt;
      if (r.taunt > 0) {
        r.taunt -= dt;
        if (nd < s * 1.5) r.taunt = 0; // close enough: off again
      } else if (r.tauntIn <= 0 && nd > s * 3.2) {
        r.taunt = 1.3;
        r.tauntIn = rand(5, 9);
        say(r, pick(TEASE), 1.2);
      }
      let ax = 0, ay = 0, pace = 0;
      if (r.taunt <= 0) {
        r.turn = (r.turn + rand(-1, 1) * 9 * dt) * (1 - Math.min(1, dt));
        const head = Math.atan2(r.vy, r.vx) + r.turn;
        ax = Math.cos(head);
        ay = Math.sin(head);
        for (const c of chasers) {
          const ex = r.x - c.x, ey = r.y - c.y;
          const d = Math.hypot(ex, ey) || 1;
          if (d < s * 4) {
            const f = Math.pow(1 - d / (s * 4), 2) * 4;
            ax += (ex / d) * f;
            ay += (ey / d) * f;
          }
        }
        const m = s * 1.4;
        const wall = (d) => (d < m ? (1 - d / m) * 3 : 0);
        ax += wall(r.x - box.x0) - wall(box.x1 - r.x);
        ay += wall(r.y - box.y0) - wall(box.y1 - r.y);
        const n = Math.hypot(ax, ay) || 1;
        ax /= n;
        ay /= n;
        pace = top * (nd < s * 2 ? 1.25 : 1);
      }
      const k = Math.min(1, 7 * dt);
      r.vx += (ax * pace - r.vx) * k;
      r.vy += (ay * pace - r.vy) * k;
      move(r, dt);
    }

    // ── the five who want it
    for (const c of chasers) {
      let dx = 0, dy = 0, pace = 0;
      if (c.stun > 0) {
        c.stun -= dt;
        if (c.stun <= 0) c.el.classList.remove('dizzy');
      } else {
        const a = c.ang + clock * 0.5;
        dx = r.x + r.vx * c.lead + Math.cos(a) * s * c.rad - c.x;
        dy = r.y + r.vy * c.lead + Math.sin(a) * s * c.rad - c.y;
        const n = Math.hypot(dx, dy) || 1;
        dx /= n;
        dy /= n;
        for (const o of chasers) {
          if (o === c) continue;
          const ex = c.x - o.x, ey = c.y - o.y;
          const d = Math.hypot(ex, ey) || 1;
          if (d < s * 0.95) {
            const f = (1 - d / (s * 0.95)) * 2.5;
            dx += (ex / d) * f;
            dy += (ey / d) * f;
          }
        }
        // each one's wind comes and goes; when the mask stands still they all sprint
        pace = top * (r.taunt > 0 ? 1 : 0.76 + 0.2 * Math.sin(clock * c.freq + c.ph));
      }
      const k = Math.min(1, 5 * dt);
      c.vx += (dx * pace - c.vx) * k;
      c.vy += (dy * pace - c.vy) * k;
      move(c, dt);
    }

    // ── a word now and then
    talk -= dt;
    if (talk <= 0) {
      talk = rand(0.7, 1.7);
      const awake = chasers.filter((c) => c.stun <= 0 && c.sayT <= 0);
      if (Math.random() < 0.2 && r.leap <= 0 && r.sayT <= 0) say(r, pick(TEASE));
      else if (awake.length) say(pick(awake), pick(WANT));
    }

    // ── draw
    for (const m of mons) {
      const speed = Math.hypot(m.vx, m.vy);
      const dance = m.taunt > 0;
      const go = m.stun > 0 || m.leap > 0 ? 0 : dance ? 1 : Math.min(1, speed / (top * 0.45));
      m.phase += dt * (5 + 7 * go);
      const up = Math.abs(Math.sin(m.phase));
      const hop = up * s * 0.2 * go + m.lift;
      const sx = 1 - (up - 0.45) * 0.1 * go;
      const sy = 1 + (up - 0.45) * 0.17 * go;
      if (dance) m.face = Math.sin(m.phase * 0.5) > 0 ? 1 : -1; // a little jig, this way and that
      else if (Math.abs(m.vx) > s * 0.3) m.face = m.vx > 0 ? 1 : -1;
      const tilt = clamp(m.vx / top, -1, 1) * 9 + m.spin + (m.stun > 0 ? Math.sin(clock * 16) * 9 : 0);
      m.el.style.transform = `translate3d(${(m.x - s / 2).toFixed(1)}px,${(m.y - s * RATIO).toFixed(1)}px,0)`;
      m.el.style.zIndex = String(Math.round(m.y) + (m.leap > 0 ? 5000 : 0));
      m.body.style.transform = `translateY(${(-hop).toFixed(1)}px) rotate(${tilt.toFixed(1)}deg) scale(${(m.face * sx).toFixed(3)},${sy.toFixed(3)})`;
      const shade = 1 - Math.min(0.6, hop / (s * 2.2));
      m.shadow.style.transform = `scale(${shade.toFixed(2)})`;
      m.shadow.style.opacity = shade.toFixed(2);
      m.sayEl.style.marginBottom = hop.toFixed(1) + 'px';
      if (m.sayT > 0 && (m.sayT -= dt) <= 0) m.sayEl.classList.remove('on');
    }
  }

  return {
    start(el) {
      if (!host) build(el);
      if (raf) return;
      reset();
      last = performance.now();
      raf = requestAnimationFrame(step);
    },
    stop() {
      cancelAnimationFrame(raf);
      raf = 0;
    },
  };
})();
