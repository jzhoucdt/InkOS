// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const convertToHtmlMock = vi.fn();

vi.mock('mammoth', () => ({
  default: {
    convertToHtml: (...args: unknown[]) => convertToHtmlMock(...args),
    images: {
      imgElement: (fn: unknown) => fn,
    },
  },
}));

describe('docxConverter without Intl.Segmenter', () => {
  const originalSegmenter = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
  const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');

  afterEach(() => {
    if (originalSegmenter) Object.defineProperty(Intl, 'Segmenter', originalSegmenter);
    else Reflect.deleteProperty(Intl, 'Segmenter');

    if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');

    vi.resetModules();
    convertToHtmlMock.mockReset();
  });

  it('imports cleanly and paginates using the whitespace/character-run fallback when Intl.Segmenter is undefined', async () => {
    Object.defineProperty(Intl, 'Segmenter', { value: undefined, writable: true, configurable: true });
    vi.resetModules();

    // Simulate a fixed-height page budget based on text length so splitBlock exercises flowBreakpoints.
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return (this.textContent?.length ?? 0) * 15;
      },
    });

    const longSentence = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    const longUnbroken = 'a'.repeat(160);
    convertToHtmlMock.mockResolvedValue({
      value: `<p>${longSentence}</p><p>${longUnbroken}</p>`,
      messages: [],
    });

    const { convertDocx } = await import('../docxConverter');
    const converted = await convertDocx(new Uint8Array([1, 2, 3]));

    expect(converted.pages.length).toBeGreaterThan(1);
    const combinedText = converted.pages
      .map((html) => {
        const div = document.createElement('div');
        div.innerHTML = html;
        return div.textContent ?? '';
      })
      .join('');
    expect(combinedText).toContain('word0');
    expect(combinedText).toContain('word29');
    expect(combinedText).toContain('a'.repeat(64));
  });
});
