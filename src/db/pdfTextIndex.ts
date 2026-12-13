import type { PDFPageProxy } from 'pdfjs-dist';
import type { BBox } from '../types/ink';
import { replaceTargetFts, type FtsEntry } from './ftsIndex';
import { inkDb } from './inkDb';

async function pageTextEntries(page: PDFPageProxy, docId: string, updatedAt: number): Promise<FtsEntry[]> {
  const { items } = await page.getTextContent();
  const viewport = page.getViewport({ scale: 1 });
  const targetId = `pdf-page:${docId}:${page.pageNumber}` as const;
  const MAX_PAGE_TEXT = 16_000;
  let text = '', box: BBox | undefined, lineBreakPending = false;
  for (const item of items) {
    if (!('str' in item)) continue;
    if (item.str.trim()) {
      const [a, b, c, d, x, y] = item.transform;
      const baseline = Math.hypot(a, b) || 1, rise = Math.hypot(c, d) || 1;
      const dx = item.width * a / baseline, dy = item.width * b / baseline;
      const ux = item.height * c / rise, uy = item.height * d / rise;
      const points = [[x, y], [x + dx, y + dy], [x + ux, y + uy], [x + dx + ux, y + dy + uy]]
        .map(([px, py]) => viewport.convertToViewportPoint(px, py));
      const minX = Math.min(...points.map(([px]) => px)), minY = Math.min(...points.map(([, py]) => py));
      const maxX = Math.max(...points.map(([px]) => px)), maxY = Math.max(...points.map(([, py]) => py));
      box = box ? { minX: Math.min(minX, box.minX), minY: Math.min(minY, box.minY),
        maxX: Math.max(maxX, box.maxX), maxY: Math.max(maxY, box.maxY) } : { minX, minY, maxX, maxY };
    }
    if (text.length < MAX_PAGE_TEXT) {
      const separator = text && lineBreakPending ? '\n' : '';
      text = `${text}${separator}${item.str}`.slice(0, MAX_PAGE_TEXT);
    }
    lineBreakPending = Boolean(item.hasEOL);
  }
  return text.trim() && box ? [{ id: `pdf:${targetId}`, docId, targetId, source: 'pdf-text', text: text.trim(), bbox: box, updatedAt }] : [];
}

const pending = new Map<string, Promise<void>>();

export function indexPdfDocument(docId: string, hash: string, updatedAt: number): Promise<void> {
  const key = `pdf-fts:${docId}`;
  const active = pending.get(key);
  if (active) return active;
  const work = (async () => {
    if ((await inkDb.kv.get(key))?.value === hash) return;
    const source = await inkDb.blobs.get(hash);
    if (!source) return;
    const { loadPdf } = await import('../pdf/pdfLoader');
    const task = loadPdf(new Uint8Array(await source.blob.arrayBuffer()));
    try {
      const pdf = await task.promise;
      await inkDb.ftsEntries.where('docId').equals(docId).filter(({ source }) => source === 'pdf-text').delete();
      for (let number = 1; number <= pdf.numPages; number += 1) {
        const page = await pdf.getPage(number);
        const entries = await pageTextEntries(page, docId, updatedAt);
        await inkDb.transaction('rw', [inkDb.ftsEntries, inkDb.documents], async () => {
          if ((await inkDb.documents.get(docId))?.sourceSha256 === hash) {
            await replaceTargetFts(`pdf-page:${docId}:${number}`, 'pdf-text', entries);
          }
        });
        page.cleanup();
      }
      await inkDb.transaction('rw', [inkDb.kv, inkDb.documents], async () => {
        if ((await inkDb.documents.get(docId))?.sourceSha256 === hash) await inkDb.kv.put({ key, value: hash });
      });
    } finally {
      await task.destroy();
    }
  })().finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

/** Remove legacy PDF text entries and their per-document index markers. */
export async function purgeLegacyPdfTextFts(): Promise<void> {
  const marker = 'fts-pdf-v2-cleaned';
  if ((await inkDb.kv.get(marker))?.value === true) return;

  let lastId: string | undefined;
  while (true) {
    const keys = await (lastId
      ? inkDb.ftsEntries.where('id').above(lastId).limit(250).primaryKeys()
      : inkDb.ftsEntries.orderBy('id').limit(250).primaryKeys());
    if (!keys.length) break;
    const rows = await inkDb.ftsEntries.bulkGet(keys);
    const remove = rows.flatMap((row, index) => row?.source === 'pdf-text' ? [keys[index]] : []);
    if (remove.length) await inkDb.ftsEntries.bulkDelete(remove);
    lastId = String(keys[keys.length - 1]);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  while (true) {
    const keys = await inkDb.kv.where('key').startsWith('pdf-fts:').limit(250).primaryKeys();
    if (!keys.length) break;
    await inkDb.kv.bulkDelete(keys);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  await inkDb.kv.put({ key: marker, value: true });
}

/** Clear all FTS rows and PDF index markers from the local cache. */
export async function clearPdfTextFtsCache(): Promise<void> {
  await inkDb.transaction('rw', [inkDb.ftsEntries, inkDb.kv], async () => {
    await inkDb.ftsEntries.clear();
    await inkDb.kv.where('key').startsWith('pdf-fts:').delete();
    await inkDb.kv.delete('fts-pdf-v2-cleaned');
  });
}
