/**
 * Slowly drifting node-and-line network on a full-screen canvas.
 * Under prefers-reduced-motion it draws one still frame.
 */
interface Node {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
}

export function startNetwork(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim() || '47,224,216';
  const LINK_DIST = 150;
  let nodes: Node[] = [];
  let w = 0;
  let h = 0;
  let raf = 0;
  let last = 0;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    const target = Math.round(Math.min(110, Math.max(28, (w * h) / 16000)));
    while (nodes.length < target) nodes.push(spawn());
    nodes.length = target;
    for (const n of nodes) {
      n.x = Math.min(n.x, w);
      n.y = Math.min(n.y, h);
    }
  }

  function spawn(): Node {
    const speed = 4 + Math.random() * 8; // px per second: slow drift
    const a = Math.random() * Math.PI * 2;
    return {
      x: Math.random() * (w || window.innerWidth),
      y: Math.random() * (h || window.innerHeight),
      vx: Math.cos(a) * speed,
      vy: Math.sin(a) * speed,
      r: 0.8 + Math.random() * 1.4,
    };
  }

  function draw() {
    ctx!.clearRect(0, 0, w, h);
    ctx!.lineWidth = 0.6;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < LINK_DIST * LINK_DIST) {
          const alpha = (1 - Math.sqrt(d2) / LINK_DIST) * 0.28;
          ctx!.strokeStyle = `rgba(${accent},${alpha.toFixed(3)})`;
          ctx!.beginPath();
          ctx!.moveTo(a.x, a.y);
          ctx!.lineTo(b.x, b.y);
          ctx!.stroke();
        }
      }
    }
    for (const n of nodes) {
      ctx!.fillStyle = `rgba(${accent},0.7)`;
      ctx!.beginPath();
      ctx!.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx!.fill();
    }
  }

  function step(t: number) {
    const dt = last ? Math.min((t - last) / 1000, 0.1) : 0;
    last = t;
    for (const n of nodes) {
      n.x += n.vx * dt;
      n.y += n.vy * dt;
      if (n.x < -20) n.x = w + 20;
      else if (n.x > w + 20) n.x = -20;
      if (n.y < -20) n.y = h + 20;
      else if (n.y > h + 20) n.y = -20;
    }
    draw();
    raf = requestAnimationFrame(step);
  }

  function apply() {
    cancelAnimationFrame(raf);
    last = 0;
    if (motionQuery.matches) draw();
    else raf = requestAnimationFrame(step);
  }

  resize();
  apply();
  window.addEventListener('resize', () => {
    resize();
    if (motionQuery.matches) draw();
  });
  motionQuery.addEventListener('change', apply);
}
