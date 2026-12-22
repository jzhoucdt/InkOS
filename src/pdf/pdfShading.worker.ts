import { ParseSpeeds, PDFDict, PDFDocument, PDFName, PDFNumber, PDFStream, type PDFObject, type PDFPageLeaf } from 'pdf-lib';

const name = PDFName.of;

function dictionary(value: PDFObject | undefined): PDFDict {
  if (value instanceof PDFStream) return value.dict;
  if (value instanceof PDFDict) return value;
  throw new Error('Invalid PDF resource');
}

function isType1(shading: PDFDict) {
  return shading.lookup(name('ShadingType'), PDFNumber).asNumber() === 1;
}

function hasType1(page: PDFPageLeaf): boolean {
  const visited = new Set<PDFDict>();
  const deadline = performance.now() + 40;
  let remaining = 512;

  function checkBudget() {
    if (--remaining < 0 || performance.now() > deadline) throw new Error('Shading probe budget exceeded');
  }

  function some(group: PDFDict | undefined, test: (item: PDFDict) => boolean): boolean {
    if (!group) return false;
    for (const key of group.keys()) {
      checkBudget();
      if (test(dictionary(group.lookup(key)))) return true;
    }
    return false;
  }

  function scan(resources: PDFDict | undefined, depth: number): boolean {
    if (!resources || visited.has(resources)) return false;
    if (depth > 12) throw new Error('Shading resource nesting exceeded');
    visited.add(resources);
    const nested = (item: PDFDict) => scan(item.lookupMaybe(PDFName.Resources, PDFDict), depth + 1);

    if (some(resources.lookupMaybe(name('Shading'), PDFDict), isType1)) return true;
    if (some(resources.lookupMaybe(name('Pattern'), PDFDict), (pattern) => {
      const type = pattern.lookup(name('PatternType'), PDFNumber).asNumber();
      if (type === 2) return isType1(dictionary(pattern.lookup(name('Shading'))));
      return type === 1 && nested(pattern);
    })) return true;
    if (some(resources.lookupMaybe(PDFName.XObject, PDFDict), (object) =>
      object.lookup(name('Subtype')) === name('Form') && nested(object))) return true;
    return some(resources.lookupMaybe(PDFName.ExtGState, PDFDict), (state) => {
      const mask = state.lookup(name('SMask'));
      if (!mask || mask === name('None')) return false;
      return nested(dictionary(dictionary(mask).lookup(name('G'))));
    });
  }

  if (scan(page.Resources(), 0)) return true;
  const annotations = page.Annots();
  if (!annotations) return false;
  const appearance = (item: PDFDict) => scan(item.lookupMaybe(PDFName.Resources, PDFDict), 0);
  for (let index = 0; index < annotations.size(); index++) {
    checkBudget();
    const annotation = annotations.lookup(index, PDFDict);
    const normal = annotation.lookupMaybe(name('AP'), PDFDict)?.lookup(name('N'));
    if (normal instanceof PDFStream && appearance(normal.dict)) return true;
    if (normal instanceof PDFDict && some(normal, appearance)) return true;
  }
  return false;
}

let loading: Promise<PDFDocument>;

self.onmessage = async ({ data }: MessageEvent<{ blob?: Blob; key: string; pageIndex: number }>) => {
  let pdf: PDFDocument;
  try {
    if (data.blob) {
      loading = data.blob.arrayBuffer().then((bytes) => PDFDocument.load(bytes, {
        parseSpeed: ParseSpeeds.Fastest, updateMetadata: false, throwOnInvalidObject: true,
      }));
    }
    pdf = await loading;
  } catch {
    self.postMessage({ result: 'unknown' });
    return;
  }
  try {
    const result = hasType1(pdf.getPage(data.pageIndex).node) ? 'type1' : 'none';
    self.postMessage({ key: data.key, result });
  } catch {
    self.postMessage({ key: data.key, result: 'unknown' });
  }
};
