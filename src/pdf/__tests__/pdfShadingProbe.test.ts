import { PDFDocument, PDFName, type PDFDict } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mayHaveShading, probeShading, releaseShadingProbe } from '../pdfShadingProbe';

const shaded = { Shading: { Fill: { ShadingType: 1 } } };
const sources: Blob[] = [];

async function save(pdf: PDFDocument, useObjectStreams = true) {
  const bytes = await pdf.save({ useObjectStreams });
  const blob = new Blob([Uint8Array.from(bytes)]);
  sources.push(blob);
  return blob;
}

afterEach(() => {
  for (const source of sources.splice(0)) releaseShadingProbe(source);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('skips ordinary classic PDFs but keeps compressed objects, encryption and escaped names', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  expect(mayHaveShading(await pdf.save({ useObjectStreams: false }))).toBe(false);
  expect(mayHaveShading(await pdf.save())).toBe(true);
  for (const name of ['ShadingType', 'Sh#61dingType', '#53hadingType', '#4fbjStm', 'Obj#53tm', 'Encrypt']) {
    expect(mayHaveShading(new TextEncoder().encode(`<< /${name} 1 >>`))).toBe(true);
  }
});

describe('page resource probe', () => {
  beforeEach(async () => {
    const scope = { onmessage: vi.fn(), postMessage: vi.fn() };
    vi.stubGlobal('self', scope);
    vi.resetModules();
    await import('../pdfShading.worker');
    vi.stubGlobal('Worker', class {
      onmessage!: (event: { data: unknown }) => void;
      terminate = vi.fn();
      postMessage(data: unknown) {
        scope.postMessage.mockImplementation((reply) => this.onmessage({ data: reply }));
        scope.onmessage({ data });
      }
    });
  });

  it('inherits resources, resolves indirect shading in object streams and respects page overrides', async () => {
    const pdf = await PDFDocument.create();
    const { context } = pdf;
    const page = pdf.addPage().node;
    const shade = context.register(context.obj({ ShadingType: context.register(context.obj(1)) }));
    page.delete(PDFName.Resources);
    page.Parent()!.set(PDFName.Resources, context.register(context.obj({ Shading: { Fill: shade } })));
    pdf.addPage().node.set(PDFName.Resources, context.obj({}));
    const blob = await save(pdf);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(new TextDecoder().decode(bytes)).not.toContain('/ShadingType');
    expect(mayHaveShading(bytes)).toBe(true);
    const read = vi.spyOn(blob, 'arrayBuffer');
    const first = probeShading(blob, 'doc', 0);
    expect(probeShading(blob, 'doc', 0)).toBe(first);
    await expect(Promise.all([first, probeShading(blob, 'doc', 1)])).resolves.toEqual(['type1', 'none']);
    expect(probeShading(blob, 'doc', 0)).toBe(first);
    expect(probeShading(blob, 'revision', 0)).not.toBe(first);
    await expect(probeShading(blob, 'revision', 0)).resolves.toBe('type1');
    expect(read).toHaveBeenCalledTimes(1);
    releaseShadingProbe(blob);
    await expect(probeShading(blob, 'doc', 0)).resolves.toBe('type1');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('follows shading and tiling patterns, Forms, soft masks and both normal appearance forms', async () => {
    const pdf = await PDFDocument.create();
    const { context } = pdf;
    const form = context.register(context.stream('', { Subtype: 'Form', Resources: shaded }));
    const tile = context.register(context.stream('', { PatternType: 1, Resources: shaded }));
    for (const resources of [
      shaded,
      { Pattern: { Fill: { PatternType: 2, Shading: { ShadingType: 1 } } } },
      { Pattern: { Tile: tile } },
      { XObject: { Item: form } },
      { ExtGState: { State: { SMask: { G: form } } } },
    ]) pdf.addPage().node.set(PDFName.Resources, context.obj(resources));
    for (const normal of [form, { On: form }]) {
      pdf.addPage().node.set(PDFName.Annots, context.obj([{ AP: { N: normal } }]));
    }
    const blob = await save(pdf, false);
    for (const index of pdf.getPageIndices()) {
      await expect(probeShading(blob, 'doc', index)).resolves.toBe('type1');
    }
  });

  it('ignores ordinary gradients, non-Form XObjects, /None masks, rollover appearances and cycles', async () => {
    const pdf = await PDFDocument.create();
    const { context } = pdf;
    const resources = context.obj({
      Shading: { Gradient: { ShadingType: 2 } },
      ExtGState: { Plain: { SMask: 'None' } },
      XObject: { Image: { Subtype: 'Image', Resources: shaded } },
    });
    const form = context.register(context.stream('', { Subtype: 'Form', Resources: resources }));
    const tile = context.register(context.stream('', { PatternType: 1, Resources: { XObject: { Item: form } } }));
    resources.set(PDFName.of('Pattern'), context.obj({ Tile: tile }));
    const page = pdf.addPage().node;
    page.set(PDFName.Resources, resources);
    const rollover = context.register(context.stream('', { Resources: shaded }));
    page.set(PDFName.Annots, context.obj([{ AP: { R: rollover } }]));
    await expect(probeShading(await save(pdf), 'doc', 0)).resolves.toBe('none');
  });

  it('bounds deep and wide graphs without poisoning another page or Blob with the same fingerprint', async () => {
    const pdf = await PDFDocument.create();
    const { context } = pdf;
    let resources: PDFDict = context.obj(shaded);
    for (let depth = 0; depth < 16; depth++) {
      resources = context.obj({ XObject: { Child: { Subtype: 'Form', Resources: resources } } });
    }
    pdf.addPage().node.set(PDFName.Resources, resources);
    const items = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [index, { Subtype: 'Image' }]));
    pdf.addPage().node.set(PDFName.Resources, context.obj({ XObject: items }));
    pdf.addPage();
    const blob = await save(pdf);
    await expect(probeShading(blob, 'doc', 0)).resolves.toBe('unknown');
    await expect(probeShading(blob, 'doc', 1)).resolves.toBe('unknown');
    await expect(probeShading(blob, 'doc', 2)).resolves.toBe('none');
    const other = await PDFDocument.create();
    other.addPage().node.set(PDFName.Resources, other.context.obj(shaded));
    await expect(probeShading(await save(other), 'doc', 0)).resolves.toBe('type1');
  });

  it('returns unknown for invalid bytes, encrypted documents and out-of-range pages', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage().node.set(PDFName.Resources, pdf.context.obj(shaded));
    await expect(probeShading(await save(pdf), 'doc', 1)).resolves.toBe('unknown');
    pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({ Filter: 'Standard' }));
    await expect(probeShading(await save(pdf, false), 'doc', 0)).resolves.toBe('unknown');
    await expect(probeShading(new Blob(['broken']), 'doc', 0)).resolves.toBe('unknown');
  });
});

it('settles all pending pages on release or worker timeout and does not retry a failed document', async () => {
  vi.useFakeTimers();
  const terminate = vi.fn();
  const postMessage = vi.fn();
  vi.stubGlobal('Worker', class { terminate = terminate; postMessage = postMessage; });
  const blob = new Blob(['pdf']);
  const pending = [probeShading(blob, 'doc', 0), probeShading(blob, 'doc', 1)];
  releaseShadingProbe(blob);
  await expect(Promise.all(pending)).resolves.toEqual(['unknown', 'unknown']);
  const timedOut = probeShading(blob, 'doc', 0);
  vi.advanceTimersByTime(5000);
  await expect(timedOut).resolves.toBe('unknown');
  await expect(probeShading(blob, 'doc', 1)).resolves.toBe('unknown');
  expect(postMessage).toHaveBeenCalledTimes(3);
  expect(terminate).toHaveBeenCalledTimes(2);
});
