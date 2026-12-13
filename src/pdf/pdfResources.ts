const assets = import.meta.glob<string>(
  '../../node_modules/pdfjs-dist/{cmaps,standard_fonts,wasm}/*.{bcmap,pfb,ttf,wasm}',
  { eager: true, query: '?url&no-inline', import: 'default' },
);

const resourceFolder = {
  cMapUrl: 'cmaps',
  standardFontDataUrl: 'standard_fonts',
  wasmUrl: 'wasm',
};

export class LocalPdfResources {
  async fetch({ kind, filename }: { kind: keyof typeof resourceFolder; filename: string }): Promise<Uint8Array> {
    const url = assets[`../../node_modules/pdfjs-dist/${resourceFolder[kind]}/${filename}`];
    if (!url) throw new Error(`Missing PDF resource: ${filename}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load PDF resource: ${filename}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}
