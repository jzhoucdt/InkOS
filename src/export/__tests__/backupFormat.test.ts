import { describe, expect, it } from 'vitest';
import { emptySelection } from '../../canvas/geometry';
import { MAX_PDF_MARGIN_PX } from '../../pdf/margin';
import { defaultReadingState } from '../../store/libraryState';
import type { CanvasPageFrame, DocRefCard, InkDocument, InkSelection } from '../../types/ink';
import { makeInkOSPackage, readInkOSPackage } from '../backupFormat';
import { computeContentBounds, generateSvg } from '../vectorExport';

const sourceBytes = new TextEncoder().encode('Source document');

async function makeBackup(kind: 'pdf' | 'docx', readingState: InkDocument['readingState'], content: InkSelection = emptySelection,
  syncState: InkDocument['syncState'] = 'unsynced', coverBlobSha256?: string | null) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', sourceBytes));
  const sourceSha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const document: InkDocument = {
    id: 'source', title: 'Source', kind, sourceSha256, readingState,
    folderId: null, tags: [], starred: false, pinned: false, trashedAt: null, coverDataUrl: null, coverBlobSha256,
    pageCount: 1, syncState, createdAt: 1, updatedAt: 1, lastOpenedAt: 0,
  };
  return makeInkOSPackage({ document, content, layers: [], sourceBytes });
}

it.each(['a'.repeat(64), null, undefined])('round-trips optional cover metadata %s without requiring cover bytes', async (hash) => {
  const backup = await makeBackup('pdf', defaultReadingState, emptySelection, 'synced', hash);
  expect((await readInkOSPackage(backup)).document.coverBlobSha256).toBe(hash);
});

describe('backup reading state', () => {
  it.each(['local-only', 'cloud-only', 'pinned-offline'] as const)('round-trips a %s document', async (syncState) => {
    const restored = await readInkOSPackage(await makeBackup('pdf', defaultReadingState, emptySelection, syncState));
    expect(restored.document.syncState).toBe(syncState);
  });
  it.each([['pdf', 145], ['docx', 0], ['pdf', MAX_PDF_MARGIN_PX]] as const)(
    'round-trips a %s margin of %s pixels', async (kind, marginPx) => {
      const readingState = { ...defaultReadingState, marginPx };
      const restored = await readInkOSPackage(await makeBackup(kind, readingState));
      expect(restored.document.readingState).toEqual(readingState);
    },
  );

  it('retains the absent margin in a legacy backup', async () => {
    const restored = await readInkOSPackage(await makeBackup('pdf', defaultReadingState));
    expect(restored.document.readingState).not.toHaveProperty('marginPx');
  });

  it.each([-1, MAX_PDF_MARGIN_PX + 1, NaN])('rejects an invalid margin of %s', async (marginPx) => {
    const backup = await makeBackup('pdf', { ...defaultReadingState, marginPx });
    await expect(readInkOSPackage(backup)).rejects.toThrow('无效的 .inkos 1.0 备份');
  });
});

it('preserves a document reference on a workspace canvas through backup and SVG export', async () => {
  const card: DocRefCard = {
    id: 'reference', targetId: 'workspace-canvas:source:appendix', docId: 'referenced-doc', titleSnapshot: 'Research & Notes',
    x: 12, y: 24, width: 240, height: 144, previewMode: 'fit', previewHeight: 80, preset: 'M',
    rotation: Math.PI / 4, createdAt: 1, updatedAt: 2,
  };
  const backup = await makeBackup('pdf', defaultReadingState, { ...emptySelection, docRefs: [card] });
  const { content } = await readInkOSPackage(backup);
  expect(content.docRefs).toEqual([card]);
  const bounds = computeContentBounds(content);
  expect(bounds).not.toBeNull();
  const svg = generateSvg(content, bounds!, undefined, 1, undefined, () => 'data:image/png;base64,iVBORw0KGgo=');
  expect(svg).toContain('Research &amp; Notes');
  expect(svg).toContain('rotate(45)');
  expect(svg).toContain('height="80" preserveAspectRatio="xMidYMid meet"');
});

it('reserves three digits for exported clip badges and expands for longer page numbers', () => {
  function badgeWidth(page: number) {
    const content: InkSelection = { ...emptySelection, clips: [{
      id: 'clip', targetId: 'workspace-canvas:source:appendix', sourceDocId: 'source', sourcePage: page,
      sourceRect: { minX: 0, minY: 0, maxX: 160, maxY: 60 }, imageDataUrl: 'data:image/png;base64,AAAA',
      x: 0, y: 0, width: 160, height: 60, createdAt: 1,
    }] };
    const svg = generateSvg(content, computeContentBounds(content)!);
    expect(svg).toContain(`>P.${page}</text>`);
    return Number(svg.match(/<rect x="5" y="5" width="(\d+)"/)?.[1]);
  }
  expect(badgeWidth(99)).toEqual(badgeWidth(144));
  expect(badgeWidth(1000)).toBeGreaterThan(badgeWidth(144));
});

it('preserves a page frame reference and exports its geometry when its source is unavailable', async () => {
  const frame: CanvasPageFrame & { imageDataUrl: string } = {
    id: 'frame', targetId: 'workspace-canvas:source:appendix', docId: 'linked&source', page: 3,
    x: 12, y: 24, w: 240, h: 144, rotation: Math.PI / 4, z: 2, createdAt: 1, imageDataUrl: 'unneeded-copy',
  };
  const backup = await makeBackup('pdf', defaultReadingState, { ...emptySelection, pageFrames: [frame] });
  const { content } = await readInkOSPackage(backup);
  expect(content.pageFrames).toEqual([expect.objectContaining({ id: 'frame', docId: 'linked&source', page: 3, z: 2 })]);
  expect(content.pageFrames[0]).not.toHaveProperty('imageDataUrl');
  const bounds = computeContentBounds(content);
  expect(bounds).not.toBeNull();
  const placeholder = generateSvg(content, bounds!);
  expect(placeholder).toContain('PDF · P.3 · linked&amp;source');
  expect(placeholder).toContain('rotate(45)');
  const svg = generateSvg(content, bounds!, undefined, 1, undefined, undefined, () => 'data:image/png;base64,iVBORw0KGgo=');
  expect(svg).toContain('width="240" height="144" preserveAspectRatio="xMidYMid meet"');
});
