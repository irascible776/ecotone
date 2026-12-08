import { useEffect, useRef } from 'react';

const spriteNames = [
  'grass', 'grass_alt', 'grass_shade', 'river', 'bridge', 'path',
  'field', 'field_growing', 'field_ripe', 'tree', 'pine', 'berries',
  'hall', 'shelter',
  'farmer_0', 'farmer_1', 'farmer_2',
  'lumberjack_0', 'lumberjack_1', 'lumberjack_2',
  'builder_0', 'builder_1', 'builder_2',
  'gatherer_0', 'gatherer_1', 'gatherer_2',
] as const;

type Actor = {
  kind: 'lumberjack' | 'farmer' | 'builder' | 'gatherer';
  x: number;
  y: number;
  dx: number;
  dy: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
};

export function LandingBackdrop() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cancelled = false;
    let frameId = 0;
    const images = new Map<string, HTMLImageElement>();
    const tile = 24;
    const actors: Actor[] = [
      { kind: 'lumberjack', x: 18, y: 7, dx: 0.024, dy: 0.008, minX: 14, maxX: 28, minY: 5, maxY: 14 },
      { kind: 'farmer', x: 6, y: 11, dx: 0.018, dy: 0.012, minX: 3, maxX: 12, minY: 8, maxY: 16 },
      { kind: 'builder', x: 13, y: 13, dx: -0.014, dy: 0.015, minX: 10, maxX: 20, minY: 9, maxY: 17 },
      { kind: 'gatherer', x: 25, y: 12, dx: -0.020, dy: -0.010, minX: 19, maxX: 32, minY: 7, maxY: 17 },
      { kind: 'farmer', x: 9, y: 5, dx: 0.015, dy: -0.011, minX: 4, maxX: 14, minY: 2, maxY: 8 },
      { kind: 'lumberjack', x: 31, y: 6, dx: -0.016, dy: 0.012, minX: 27, maxX: 42, minY: 3, maxY: 13 },
    ];

    const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

    for (const name of spriteNames) {
      const image = new Image();
      image.src = '/sprites/' + name + '.png';
      images.set(name, image);
    }

    const drawSprite = (name: string, x: number, y: number, w: number, h: number) => {
      const img = images.get(name);
      if (img && img.complete && img.naturalWidth > 0) ctx.drawImage(img, x, y, w, h);
    };

    const draw = (now: number) => {
      if (cancelled) return;
      const cols = Math.max(24, Math.ceil(window.innerWidth / tile) + 1);
      const rows = Math.max(18, Math.ceil(window.innerHeight / tile) + 1);
      const width = cols * tile;
      const height = rows * tile;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }

      const isDark = darkQuery.matches;
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = isDark ? '#2b3826' : '#98a66d';
      ctx.fillRect(0, 0, width, height);

      const riverCol = Math.min(cols - 5, Math.max(24, Math.floor(cols * 0.68)));
      const bridgeRow = Math.floor(rows * 0.52);
      const riverWave = Math.floor(now / 700) % 2;

      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const variant = (x * 13 + y * 17) % 13;
          const riverX = riverCol + Math.round(Math.sin((y + riverWave * 0.25) / 2.5));
          let ground = variant > 8 ? 'grass_alt' : variant < 2 ? 'grass_shade' : 'grass';
          if (x === riverX || x === riverX + 1) ground = y === bridgeRow ? 'bridge' : 'river';
          else if (y === bridgeRow && x >= 4 && x <= riverCol + 6) ground = 'path';
          else if (x === Math.floor(cols * 0.34) && y >= 3 && y <= rows - 4) ground = 'path';
          drawSprite(ground, x * tile, y * tile, tile, tile);
        }
      }

      const fields: [number, number, string][] = [
        [5, 7, 'field_ripe'], [7, 7, 'field_growing'], [5, 10, 'field'], [7, 10, 'field_ripe'],
        [5, 13, 'field_growing'], [7, 13, 'field_ripe'],
      ];
      for (const [fx, fy, kind] of fields) {
        if (fx < cols && fy < rows) drawSprite(kind, fx * tile, fy * tile, tile, tile);
      }

      const trees: [number, number, string][] = [
        [2, 3, 'tree'], [4, 2, 'pine'], [21, 3, 'tree'], [23, 5, 'pine'],
        [3, 18, 'pine'], [22, 17, 'tree'], [34, 4, 'tree'], [36, 15, 'pine'],
        [42, 9, 'tree'], [12, 21, 'pine'], [26, 22, 'tree'], [48, 19, 'pine'],
      ];
      for (const [tx, ty, kind] of trees) {
        if (tx < cols && ty < rows) drawSprite(kind, tx * tile - 4, ty * tile - 14, 32, 40);
      }

      for (const [bx, by] of [[11, 5], [19, 12], [34, 7], [12, 15], [25, 18], [41, 16]]) {
        if (bx < cols && by < rows) drawSprite('berries', bx * tile, by * tile, tile, tile);
      }

      const hallCol = Math.floor(cols * 0.30);
      drawSprite('hall', hallCol * tile, (bridgeRow - 2) * tile, 56, 48);
      drawSprite('shelter', (hallCol + 6) * tile, (bridgeRow - 2) * tile, 38, 32);
      drawSprite('shelter', (hallCol + 6) * tile, (bridgeRow + 3) * tile, 38, 32);

      const reduced = motionQuery.matches;
      const frame = reduced ? 0 : Math.floor(now / 160) % 3;
      for (const actor of actors) {
        if (!reduced) {
          actor.x += actor.dx;
          actor.y += actor.dy;
          if (actor.x < actor.minX || actor.x > actor.maxX) actor.dx *= -1;
          if (actor.y < actor.minY || actor.y > actor.maxY) actor.dy *= -1;
        }
        drawSprite(actor.kind + '_' + frame, Math.round(actor.x * tile), Math.round(actor.y * tile) - 10, 22, 32);
      }

      if (isDark) {
        ctx.fillStyle = 'rgba(22, 32, 20, 0.34)';
        ctx.fillRect(0, 0, width, height);
        const glow = ctx.createRadialGradient((hallCol + 1.2) * tile, (bridgeRow - 1) * tile, 8, (hallCol + 1.2) * tile, (bridgeRow - 1) * tile, 96);
        glow.addColorStop(0, 'rgba(243, 198, 118, 0.28)');
        glow.addColorStop(1, 'rgba(243, 198, 118, 0)');
        ctx.fillStyle = glow;
        ctx.fillRect((hallCol - 4) * tile, (bridgeRow - 6) * tile, 11 * tile, 11 * tile);
      }

      if (!reduced) frameId = requestAnimationFrame(draw);
    };

    const onChange = () => draw(performance.now());
    darkQuery.addEventListener('change', onChange);
    motionQuery.addEventListener('change', onChange);
    window.addEventListener('resize', onChange);
    frameId = requestAnimationFrame(draw);

    return () => {
      cancelled = true;
      cancelAnimationFrame(frameId);
      darkQuery.removeEventListener('change', onChange);
      motionQuery.removeEventListener('change', onChange);
      window.removeEventListener('resize', onChange);
    };
  }, []);

  return <>
    <canvas ref={canvasRef} className="landing_canvas" aria-hidden="true" />
    <div className="landing_veil" aria-hidden="true" />
    <div className="landing_watermarks" aria-hidden="true">
      <div className="watermark_hud">
        Alder Basin · Day 14 · 08:00 · 6/7 beds · 19 food
      </div>
      <div className="watermark_bubble">
        <img src="/sprites/farmer_0.png" alt="" />
        <div>
          <p>“Compost on field (13, 20) yielded +2 food.”</p>
        </div>
      </div>
      <div className="watermark_inspector">
        <div>
          <strong>Rowan · lumberjack</strong>
          <p>Carrying 3 wood home · Pride 24/100</p>
        </div>
        <img src="/sprites/lumberjack_0.png" alt="" />
      </div>
    </div>
  </>;
}
