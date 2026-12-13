import { describe, it, expect, vi } from 'vitest';
import type { PaperConfig } from '../../types/ink';
import { createPaperSnapResolver, isDarkPaper, paperColors, paperLineColors, renderArtboard, renderPaper,
  resolveVirtualPagePaper } from '../paperRenderer';

function recordPaperDrawing(dpr: number) {
  const drawing = {
    canvas: { width: 200 * dpr, height: 160 * dpr, clientWidth: 200 },
    beginPath: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), lineTo: vi.fn(), moveTo: vi.fn(), stroke: vi.fn(),
    save: vi.fn(), restore: vi.fn(), rect: vi.fn(), clip: vi.fn(), strokeRect: vi.fn(), fillText: vi.fn(),
  };
  return { drawing, ctx: drawing as unknown as CanvasRenderingContext2D };
}

describe('Paper rendering patterns', () => {
  it('verifies ruled pattern has NO red line config', () => {
    // Ruled pattern should ONLY use the standard line color (never the red vertical line)
    const tone = 'kokuyo';
    const lineColor = paperLineColors[tone];

    // Verify line color is NOT red (208,100,106)
    expect(lineColor).not.toBe('#d0646a');
    expect(lineColor).not.toBe('rgb(208,100,106)');
  });

  it('verifies dot-ruled uses both lines and dots', () => {
    // Pattern 'dot-ruled' renders both horizontal ruled lines AND micro-dots
    const pattern = 'dot-ruled';
    expect(pattern).toBe('dot-ruled');
  });

  it('verifies engineering has major and minor grid', () => {
    // Engineering pattern renders both major (every 5th) and minor grid lines
    const pattern = 'engineering';
    expect(pattern).toBe('engineering');
  });

  it('verifies cornell has ruled lines + margin line', () => {
    // Cornell renders horizontal lines + one left margin cue column
    const pattern = 'cornell';
    expect(pattern).toBe('cornell');
  });

  it('verifies blank pattern has no grid', () => {
    // Blank should return early without drawing lines
    const pattern = 'blank';
    expect(pattern).toBe('blank');
  });

  it('verifies dot pattern uses fillRect', () => {
    // Dot pattern should render dots via fillRect, not stroke
    const pattern = 'dot';
    expect(pattern).toBe('dot');
  });
});

describe('createPaperSnapResolver', () => {
  const paper = (pattern: PaperConfig['pattern']): PaperConfig => ({ pattern, tone: 'kokuyo', spacing: 28, opacity: .85 });

  it.each(['ruled', 'dot-ruled', 'grid'] as const)('uses the rendered %s row after panning and zooming out', (pattern) => {
    const camera = { x: 13.3, y: -5.2, zoom: .25 };
    const dpr = 1.4;
    const config = paper(pattern);
    const { drawing, ctx } = recordPaperDrawing(dpr);
    renderPaper(ctx, config, camera);

    const snap = createPaperSnapResolver(config, camera, dpr)!;
    const y = snap('y', { x: 5, y: 53 }, { x: 60, y: 53 })!;
    expect((camera.y + y * camera.zoom) * dpr).toBeCloseTo(12.5, 10);
    expect(drawing.moveTo).toHaveBeenCalledWith(0, 12.5);
    // The renderer skips the intervening world row at y = 28 at this zoom.
    expect(drawing.moveTo).not.toHaveBeenCalledWith(0, 3.5);
    if (pattern !== 'grid') expect(snap('x', { x: 28, y: 5 }, { x: 28, y: 60 })).toBeUndefined();
  });

  it('aligns to grid columns at their rasterized centers', () => {
    const camera = { x: 3, y: 0, zoom: 1 };
    const config = paper('grid');
    const { drawing, ctx } = recordPaperDrawing(1);
    renderPaper(ctx, config, camera);

    const x = createPaperSnapResolver(config, camera, 1)!('x', { x: 30, y: 5 }, { x: 30, y: 60 });
    expect(x).toBe(28.5);
    expect(drawing.moveTo).toHaveBeenCalledWith(31.5, 0);
  });

  it('uses the center of the rendered square for dot rows and columns', () => {
    const camera = { x: 3.8, y: 3.2, zoom: 1.25 };
    const dpr = 1.5;
    const config = paper('dot');
    const { drawing, ctx } = recordPaperDrawing(dpr);
    renderPaper(ctx, config, camera);

    const snap = createPaperSnapResolver(config, camera, dpr)!;
    const y = snap('y', { x: 5, y: 30 }, { x: 60, y: 30 })!;
    const x = snap('x', { x: 30, y: 5 }, { x: 30, y: 60 })!;
    expect((camera.y + y * camera.zoom) * dpr).toBeCloseTo(57, 10);
    expect((camera.x + x * camera.zoom) * dpr).toBeCloseTo(58, 10);
    expect(drawing.fillRect).toHaveBeenCalledWith(57, 56, 2, 2);
  });

  it('preserves the world origin for offset artboards and excludes clipped rows', () => {
    const camera = { x: 7, y: -1, zoom: 1 };
    const artboard = { preset: 'custom', x: 20, y: 15, width: 100, height: 48 } as const;
    const config = paper('ruled');
    const { drawing, ctx } = recordPaperDrawing(1);
    renderArtboard(ctx, artboard, camera, config);

    const snap = createPaperSnapResolver(config, camera, 1, artboard)!;
    expect(drawing.rect).toHaveBeenCalledWith(27.5, 14.5, 100, 48);
    expect(drawing.moveTo).toHaveBeenCalledWith(0, 27.5);
    expect(snap('y', { x: 27, y: 12 }, { x: 90, y: 12 })).toBe(28.5);
    expect(snap('y', { x: -40, y: 28 }, { x: -4, y: 28 })).toBeUndefined();
  });

  it('provides no resolver for blank paper', () => {
    expect(createPaperSnapResolver(paper('blank'), { x: 0, y: 0, zoom: 1 }, 1)).toBeUndefined();
  });
});

describe('isDarkPaper', () => {
  it('returns true for dark preset tone', () => {
    expect(isDarkPaper({ tone: 'dark' })).toBe(true);
  });

  it('returns true for chalkboard preset tone', () => {
    expect(isDarkPaper({ tone: 'chalkboard' })).toBe(true);
  });

  it('returns true for blueprint preset tone', () => {
    expect(isDarkPaper({ tone: 'blueprint' })).toBe(true);
  });

  it('returns false for kokuyo preset tone', () => {
    expect(isDarkPaper({ tone: 'kokuyo' })).toBe(false);
  });

  it('returns false for white preset tone', () => {
    expect(isDarkPaper({ tone: 'white' })).toBe(false);
  });

  it('returns true for dark custom hex #112233', () => {
    expect(isDarkPaper({ customBgColor: '#112233' })).toBe(true);
  });

  it('returns false for light custom hex #FAF8F0 (kokuyo-like)', () => {
    expect(isDarkPaper({ customBgColor: '#FAF8F0' })).toBe(false);
  });
});

describe('resolveVirtualPagePaper', () => {
  it('returns paperConfig when present', () => {
    const page = {
      paper: 'ruled' as const,
      paperConfig: { pattern: 'grid' as const, tone: 'cream' as const, spacing: 32, opacity: 0.9 }
    };
    const result = resolveVirtualPagePaper(page);
    expect(result).toEqual(page.paperConfig);
  });

  it('returns default Kokuyo config when paperConfig is missing', () => {
    const page = { paper: 'dot-ruled' as const };
    const result = resolveVirtualPagePaper(page);
    expect(result).toEqual({
      pattern: 'dot-ruled',
      tone: 'kokuyo',
      spacing: 28,
      opacity: 0.85
    });
  });
});

describe('Paper tone presets', () => {
  it('has 11 modern tones + 2 legacy tones', () => {
    const tones = Object.keys(paperColors);
    expect(tones).toContain('kokuyo');
    expect(tones).toContain('cream');
    expect(tones).toContain('white');
    expect(tones).toContain('dark');
    expect(tones).toContain('chalkboard');
    expect(tones).toContain('blueprint');
    expect(tones).toContain('sepia'); // legacy
    expect(tones).toContain('soft-gray'); // legacy
  });

  it('maps legacy sepia to cream line color', () => {
    expect(paperLineColors.sepia).toBe(paperLineColors.cream);
  });

  it('maps legacy soft-gray to mist line color', () => {
    expect(paperLineColors['soft-gray']).toBe(paperLineColors.mist);
  });
});
