// Rendering is isolated to Studio-owned canvases. Pointer samples are
// transient drawing data and never enter settings or the CDP transport.
function studioFxPolicy(opt, reduced) {
  const eco = opt.powerMode === 'eco';
  const enabled = opt.powerMode !== 'still' && !reduced;
  return {
    eco, fps: eco ? 15 : 30, scale: eco ? 0.625 : 1, idleMs: eco ? 15000 : 45000,
    count: enabled && opt.particles ? eco ? Math.min(32, Math.ceil(opt.density / 2)) : opt.density : 0,
    interactive: enabled && (opt.pointerTrail || opt.clickEffect !== 'off')
  };
}

function mountStudioEffects({ host, shell, canvas, cursor, listen, signal, reduced, playback }) {
  const turn = Math.PI * 2;
  const random = (lo, hi) => lo + Math.random() * (hi - lo);
  let opt, policy, quiet, idle = false, lastActivity = performance.now(), idleTimer;
  let background, overlay, particles = [], bursts = [], trail = [], lastPoint;
  let raf, timer, previous, elapsed = 0, layout, pointerMode;
  const light = () => shell.dataset.mode === 'light';
  const focused = () => !document.hidden && document.hasFocus();
  const active = () => !quiet && !signal.aborted && opt.powerMode !== 'still' && !document.hidden &&
    (!(opt.pauseOnBlur || policy.eco) || document.hasFocus());
  const canPlay = () => active() && !(policy.eco && idle);
  const moving = () => active() && !idle && (background || bursts.length || trail.length);
  const fit = layer => {
    layer.width = Math.max(1, Math.round(innerWidth * policy.scale));
    layer.height = Math.max(1, Math.round(innerHeight * policy.scale));
    const ctx = layer.getContext('2d');
    ctx?.setTransform(layer.width / Math.max(1, innerWidth), 0, 0,
      layer.height / Math.max(1, innerHeight), 0, 0);
    layer.hidden = !ctx;
    return ctx;
  };
  function release(layer) {
    layer.hidden = true;
    if (layer.width || layer.height) layer.width = layer.height = 0;
  }
  function clearPointer() {
    trail.length = bursts.length = 0;
    lastPoint = overlay = null;
    release(cursor);
  }
  function resize() {
    const key = [innerWidth, innerHeight, policy.scale, policy.count, opt.effect].join('/');
    if (layout === key) return;
    layout = key;
    clearPointer();
    background = policy.count ? fit(canvas) : null;
    if (!background) release(canvas);
    particles = Array.from({ length: policy.count }, () => ({
      x: random(0, innerWidth), y: random(0, innerHeight), depth: random(0.32, 1),
      phase: random(0, turn), spin: random(0.5, 1.6), drift: random(-1, 1)
    }));
  }

  function dot(ctx, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, turn);
    ctx.fill();
  }
  function star(ctx, x, y, r) {
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.quadraticCurveTo(x, y, x + r * 0.76, y);
    ctx.quadraticCurveTo(x, y, x, y + r);
    ctx.quadraticCurveTo(x, y, x - r * 0.76, y);
    ctx.quadraticCurveTo(x, y, x, y - r);
    ctx.fill();
  }
  function petal(ctx, d, x, y, phase, r) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(d.phase + 0.8 * Math.sin(phase) + elapsed * d.drift);
    ctx.scale(r * (0.2 + 0.8 * Math.abs(Math.cos(phase * 1.1))), r);
    ctx.fillStyle = light() ? '#cd487d' : d.drift < 0 ? '#ffd1e1' : '#ff96c3';
    ctx.beginPath();
    ctx.moveTo(0, 1.2);
    ctx.bezierCurveTo(-1.18, 0.28, -0.95, -1.1, -0.21, -1.04);
    ctx.lineTo(0, -0.73);
    ctx.lineTo(0.21, -1.04);
    ctx.bezierCurveTo(0.95, -1.1, 1.18, 0.28, 0, 1.2);
    ctx.fill();
    ctx.globalAlpha *= 0.56;
    ctx.fillStyle = '#fff5f6';
    ctx.beginPath();
    ctx.moveTo(-0.04, 0.88);
    ctx.quadraticCurveTo(-0.85, 0, -0.34, -0.79);
    ctx.quadraticCurveTo(-0.5, 0.05, -0.04, 0.88);
    ctx.fill();
    ctx.restore();
  }
  function snow(ctx, x, y, phase, r, detailed) {
    if (!detailed) return dot(ctx, x, y, r * 0.4);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(phase * 0.5);
    ctx.strokeStyle = ctx.fillStyle;
    ctx.lineWidth = Math.max(0.7, r * 0.17);
    ctx.beginPath();
    for (let j = 0; j < 6; j++) {
      ctx.moveTo(0, 0);
      ctx.lineTo(0, r);
      ctx.moveTo(-r * 0.24, r * 0.82);
      ctx.lineTo(0, r * 0.55);
      ctx.lineTo(r * 0.24, r * 0.82);
      ctx.rotate(turn / 6);
    }
    ctx.stroke();
    ctx.restore();
  }
  function streak(ctx, i, d, size, alpha) {
    // Stagger short, diagonal flights across the background star field.
    const period = 4.5 + d.spin * 1.7;
    const tick = elapsed + i * 1.8 + 0.36;
    const t = (tick % period) / (1.1 + d.depth);
    if (t >= 1) return;
    const seed = (d.depth + Math.floor(tick / period) * 0.618) % 1;
    const x = innerWidth * (0.42 + seed * 0.9) - t * innerHeight * 0.9;
    const y = innerHeight * (0.04 + d.phase / turn * 0.26 + t * 0.65);
    const tail = (85 + 85 * d.depth) * size;
    const color = light() ? '#4451ae' : '#b6dcff';
    const gradient = ctx.createLinearGradient(x, y, x + tail, y - tail * 0.72);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, color + '00');
    ctx.strokeStyle = gradient;
    ctx.lineWidth = 1.65 * size;
    ctx.globalAlpha = Math.sin(Math.PI * t) * alpha;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + tail, y - tail * 0.72);
    ctx.stroke();
    ctx.fillStyle = light() ? '#374796' : '#ffffff';
    star(ctx, x, y, 4.2 * size);
  }
  function paintBackground(dt) {
    const ctx = background;
    const size = opt.fxSize / 100, alpha = opt.fxOpacity / 100;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.fillStyle = light() ? '#246c83' : '#dbfff6';
    if (opt.effect === 'snow') ctx.fillStyle = light() ? '#507d9e' : '#effaff';
    for (const d of particles) {
      const phase = d.phase + elapsed * d.spin;
      const z = d.depth;
      const falling = opt.effect === 'sakura' || opt.effect === 'snow';
      const speed = falling ? 19 + z * 48 : opt.effect === 'meteor' ? 0 : -5 - z * 12;
      d.y += dt * speed;
      d.x += dt * (falling ? 12 + d.drift * 7 + Math.sin(elapsed * 0.6) * 9 : 0);
      if (d.y > innerHeight + 18) d.y = -18;
      if (d.y < -18) d.y = innerHeight + 18;
      if (d.x > innerWidth + 28) d.x = -28;
      if (d.x < -28) d.x = innerWidth + 28;
      const x = d.x + Math.sin(phase * 0.66) * (falling ? 19 : 6);
      const pulse = 0.5 + 0.5 * Math.sin(phase * 1.42);
      ctx.globalAlpha = alpha * (0.32 + z * 0.55);
      if (opt.effect === 'sakura') petal(ctx, d, x, d.y, phase, size * (2.5 + z * 5.8));
      else if (opt.effect === 'snow') snow(ctx, x, d.y, phase, size * (2 + z * 3.8), z > 0.79);
      else if (opt.effect === 'stardust') {
        ctx.fillStyle = light() ? '#89631c' : d.drift < 0 ? '#fff0b4' : '#c2eeff';
        ctx.globalAlpha *= 0.38 + pulse * 0.62;
        star(ctx, x, d.y, size * (1.4 + z * (1.5 + 3.8 * pulse)));
      } else {
        ctx.globalAlpha *= 0.2 + 0.64 * pulse;
        dot(ctx, x, d.y, size * (0.44 + 1.7 * z) * (opt.effect === 'meteor' ? 0.65 : 1));
      }
    }
    if (opt.effect === 'meteor') {
      for (let i = 0; i < Math.ceil(particles.length / 28); i++) streak(ctx, i, particles[i], size, alpha);
    }
  }
  function paintPointer(now) {
    if (!overlay) return;
    const ctx = overlay, size = opt.fxSize / 100, alpha = opt.fxOpacity / 100;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    const color = light() ? '#08796b' : '#a6fbed';
    const colors = light() ? ['#00776e', '#a9406c', '#ab5f16', '#5958ba'] :
      ['#84f4de', '#ffa9ce', '#ffe398', '#c2b4ff'];
    trail = trail.filter(p => now - p.at < p.duration);
    for (const point of trail) {
      const age = Math.max(0, now - point.at) / point.duration;
      ctx.globalAlpha = alpha * 0.8 * (1 - age);
      ctx.fillStyle = color;
      star(ctx, point.x + point.drift * age, point.y + 12 * age, (4.5 - age * 3.4) * size);
    }
    if (!trail.length) lastPoint = null;
    bursts = bursts.filter(b => now - b.at < b.duration);
    for (const b of bursts) {
      const t = Math.max(0, now - b.at) / b.duration;
      if (opt.clickEffect === 'ripple') {
        ctx.strokeStyle = color;
        for (const delay of [0, 0.2]) {
          if (t < delay) continue;
          const f = (t - delay) / (1 - delay);
          ctx.globalAlpha = alpha * (1 - f) * 0.88;
          ctx.lineWidth = (1.85 - f) * size;
          ctx.beginPath();
          ctx.arc(b.x, b.y, (4 + 31 * (1 - (1 - f) ** 2)) * size, 0, turn);
          ctx.stroke();
        }
      } else {
        const distance = size * 50 * (1 - (1 - t) ** 3);
        const drop = 26 * t * t * size;
        ctx.globalAlpha = alpha * (1 - t * t);
        for (const p of b.sparks) {
          const x = b.x + p.vx * distance, y = b.y + p.vy * distance + drop;
          ctx.strokeStyle = colors[p.color];
          ctx.lineWidth = (2 - t) * size;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x - p.vx * (7 - 6 * t) * size, y - (p.vy + t * t) * (7 - 6 * t) * size);
          ctx.stroke();
        }
      }
    }
    if (!trail.length && !bursts.length) clearPointer();
  }

  // Sleep between paints. No animation frame is scheduled for an empty
  // pointer layer, a background tab, reduced motion, or an idle scene.
  function cancelFrame() {
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    previous = raf = timer = undefined;
  }
  function schedule() {
    if (!moving() || timer !== undefined || raf !== undefined) return;
    const wait = previous === undefined ? 0 : previous + 1000 / policy.fps - performance.now() - 10;
    if (wait > 1) {
      timer = setTimeout(() => {
        timer = undefined;
        if (moving()) raf = requestAnimationFrame(paint);
      }, wait);
    } else raf = requestAnimationFrame(paint);
  }
  function paint(now) {
    raf = undefined;
    if (!moving()) return;
    const delta = previous === undefined ? 0 : now - previous;
    if (previous !== undefined && delta < 1000 / policy.fps - 0.5) return schedule();
    previous = now;
    const dt = Math.min(0.1, delta / 1000) * opt.fxSpeed / 100;
    elapsed += dt;
    if (background) paintBackground(dt);
    paintPointer(now);
    if (!moving()) previous = undefined;
    else schedule();
  }
  function idleCheck() {
    idleTimer = undefined;
    if (!active() || (!background && !policy.eco)) return;
    const remaining = policy.idleMs - (performance.now() - lastActivity);
    if (remaining > 0) idleTimer = setTimeout(idleCheck, remaining);
    else {
      idle = true;
      cancelFrame();
      clearPointer();
      if (policy.eco) playback();
    }
  }
  function activity() {
    if (!policy || (!background && !policy.eco) || !active()) return;
    lastActivity = performance.now();
    if (!idle) return;
    idle = false;
    idleCheck();
    schedule();
    if (policy.eco) playback();
  }
  function sync(wake) {
    if (wake) {
      idle = false;
      lastActivity = performance.now();
    }
    if (!focused() || !active() || !policy.interactive) clearPointer();
    clearTimeout(idleTimer);
    if (!idle) idleCheck();
    if (moving()) schedule(); else cancelFrame();
  }
  function update(settings, paused) {
    opt = settings;
    policy = studioFxPolicy(opt, reduced.matches);
    const key = [opt.clickEffect, opt.pointerTrail, policy.interactive].join('/');
    if (key !== pointerMode) {
      pointerMode = key;
      clearPointer();
    }
    const resume = quiet && !paused;
    quiet = paused;
    const lastLayout = layout;
    resize();
    sync(resume || layout !== lastLayout);
    return policy.count > 0;
  }

  function eligible(e) {
    if (!policy.interactive || !active() || !e.isTrusted || !focused() ||
        e.ctrlKey || e.altKey || e.metaKey || e.pointerType === 'touch' || e.target === host) return false;
    return !e.target?.closest?.('input,textarea,select,button,a,[role=button],[role=dialog],dialog,' +
      '[role=menu],[contenteditable]:not([contenteditable=false]),.monaco-editor,.xterm,[data-app-shell-titlebar]');
  }
  function pointer(e) {
    activity();
    if (!opt.pointerTrail || e.buttons || !eligible(e)) return;
    const at = performance.now(), x = e.clientX, y = e.clientY;
    if (lastPoint && (at - lastPoint.at < (policy.eco ? 65 : 24) ||
        Math.hypot(x - lastPoint.x, y - lastPoint.y) < 5)) return;
    overlay ??= fit(cursor);
    if (!overlay) return;
    lastPoint = { x, y, at, drift: random(-8, 8), duration: 42000 / opt.fxSpeed };
    trail.push(lastPoint);
    if (trail.length > (policy.eco ? 8 : 20)) trail.shift();
    schedule();
  }
  function click(e) {
    activity();
    if (opt.clickEffect === 'off' || e.button !== 0 || !e.detail || !eligible(e)) return;
    overlay ??= fit(cursor);
    if (!overlay) return;
    const n = opt.clickEffect === 'ripple' ? 0 : policy.eco ? 10 : 18;
    const sparks = Array.from({ length: n }, (_, i) => {
      const angle = turn * (i + Math.random() * 0.6) / n;
      const v = random(0.52, 1.15);
      return { vx: v * Math.cos(angle), vy: v * Math.sin(angle), color: i % 4 };
    });
    bursts.push({ x: e.clientX, y: e.clientY, at: performance.now(), sparks,
      duration: (n ? 72000 : 57000) / opt.fxSpeed });
    if (bursts.length > (policy.eco ? 2 : 5)) bursts.shift();
    schedule();
  }

  const passive = { passive: true };
  function visibility() {
    sync(focused());
    playback();
  }
  listen(window, 'pointermove', pointer, passive);
  listen(window, 'click', click, passive);
  listen(window, 'keydown', activity, passive);
  listen(window, 'wheel', activity, passive);
  listen(shell, 'pointerdown', activity, passive);
  listen(window, 'focus', visibility);
  listen(window, 'blur', visibility);
  listen(document, 'visibilitychange', visibility);
  listen(window, 'resize', () => { resize(); sync(true); playback(); });
  signal.addEventListener('abort', () => {
    clearTimeout(idleTimer);
    cancelFrame();
    clearPointer();
    particles = [];
    background = null;
    release(canvas);
  }, { once: true });
  return { update, canPlay };
}
