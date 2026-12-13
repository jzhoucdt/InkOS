import type { MarkdownNote, PaperConfig } from '../types/ink';

export function notePaperSpacing(paper?: PaperConfig): number {
  return paper && paper.pattern !== 'blank' && paper.spacing > 0 ? paper.spacing : 0;
}

export function notePlacementOnPaper(y: number, paper?: PaperConfig): Pick<MarkdownNote, 'y' | 'height'> {
  const spacing = notePaperSpacing(paper);
  return { y: spacing ? Math.floor(y / spacing) * spacing : y, height: spacing || 36 };
}

export function paperLineStep(fontSize: number, spacing: number): number {
  return spacing > 0 ? Math.max(1, Math.ceil((fontSize * 1.15) / spacing)) * spacing : 0;
}

export function paperBlockPadding(height: number, spacing: number, kind: 'tall' | 'heading' | 'h1') {
  if (kind !== 'tall') {
    const targetHeight = Math.max(1, Math.ceil(height / spacing)) * spacing;
    return { top: targetHeight - height, bottom: 0, targetHeight };
  }
  const targetHeight = Math.max(1, Math.ceil((height + 2) / spacing)) * spacing;
  const top = Math.floor((targetHeight - height) / 2);
  return { top, bottom: targetHeight - height - top, targetHeight };
}

export function paperTextMargin(height: number, spacing: number): number {
  const targetHeight = Math.max(1, Math.round(height / spacing)) * spacing;
  const difference = targetHeight - height;
  return Math.abs(difference) > 0.5 ? difference : 0;
}
