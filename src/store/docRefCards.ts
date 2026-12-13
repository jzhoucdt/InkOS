import type { DocRefCard, DocRefSizePreset } from '../types/ink';

export const DOC_REF_MIME = 'application/x-inkos-doc-ref';
export const DOC_REF_TITLE_HEIGHT = 28;
export const DOC_REF_SIZES = {
  S: { width: 160, height: 96 },
  M: { width: 240, height: 144 },
  L: { width: 320, height: 192 },
} satisfies Record<DocRefSizePreset, { width: number; height: number }>;

export function docRefPreviewHeight({ height, previewHeight }: Pick<DocRefCard, 'height' | 'previewHeight'>): number {
  const available = Math.max(8, height - DOC_REF_TITLE_HEIGHT);
  return previewHeight === undefined || !Number.isFinite(previewHeight)
    ? available : Math.min(available, Math.max(8, previewHeight));
}

export function normalizeDocRefCard(card: DocRefCard): DocRefCard {
  const width = Math.max(DOC_REF_SIZES.S.width, Number.isFinite(card.width) ? card.width : DOC_REF_SIZES.S.width);
  const height = Math.max(DOC_REF_SIZES.S.height, Number.isFinite(card.height) ? card.height : DOC_REF_SIZES.S.height);
  const presetSize = card.preset && DOC_REF_SIZES[card.preset];
  const matchesPreset = presetSize && Math.abs(presetSize.width - width) < 1e-6 && Math.abs(presetSize.height - height) < 1e-6;
  return {
    ...card, width, height,
    ...(matchesPreset ? presetSize : {}),
    previewMode: card.previewMode ?? 'crop',
    ...(card.previewHeight !== undefined ? { previewHeight: docRefPreviewHeight({ ...card, height }) } : {}),
    preset: matchesPreset ? card.preset : undefined,
  };
}
