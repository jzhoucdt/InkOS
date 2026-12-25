export interface SelectionToolbarViewport {
  width: number;
  height: number;
}

export interface SelectionToolbarSize {
  width: number;
  height: number;
}

export interface SelectionToolbarPlacement {
  left: number;
  bottom: number;
  top: number;
  maxWidth: number;
  maxHeight: number;
}

const EDGE_MARGIN = 6;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function placeSelectionToolbar(
  anchor: { x: number; aboveBottom: number; belowBottom: number },
  size: SelectionToolbarSize,
  viewport: SelectionToolbarViewport,
  minTop = 38,
): SelectionToolbarPlacement {
  const safeWidth = Math.max(0, viewport.width);
  const safeHeight = Math.max(0, viewport.height);
  const horizontalEdge = Math.min(EDGE_MARGIN, safeWidth / 2);
  const verticalEdge = Math.min(EDGE_MARGIN, safeHeight / 2);
  const maxWidth = Math.max(0, safeWidth - horizontalEdge * 2);
  const width = Math.min(Math.max(0, size.width), maxWidth);
  const maxHeight = Math.max(0, safeHeight - verticalEdge * 2);
  const height = Math.min(Math.max(0, size.height), maxHeight);
  const left = clamp(anchor.x, horizontalEdge + width / 2, safeWidth - horizontalEdge - width / 2);
  const aboveTop = anchor.aboveBottom - height;
  const belowTop = anchor.belowBottom - height;
  const aboveFits = aboveTop >= Math.max(verticalEdge, minTop);
  const belowFits = belowTop >= verticalEdge && anchor.belowBottom <= safeHeight - verticalEdge;
  const bottom = aboveFits || !belowFits ? anchor.aboveBottom : anchor.belowBottom;
  const top = clamp(bottom - height, verticalEdge, Math.max(verticalEdge, safeHeight - verticalEdge - height));

  return { left, bottom: top + height, top, maxWidth, maxHeight };
}

export function placeSelectionPanel(
  toolbar: SelectionToolbarPlacement,
  width: number,
  viewport: SelectionToolbarViewport,
): { offset: number; width: number; above: boolean; maxHeight: number } {
  const safeWidth = Math.max(0, viewport.width);
  const horizontalEdge = Math.min(EDGE_MARGIN, safeWidth / 2);
  const verticalEdge = Math.min(EDGE_MARGIN, Math.max(0, viewport.height) / 2);
  const panelWidth = Math.min(Math.max(0, width), Math.max(0, safeWidth - horizontalEdge * 2));
  const center = clamp(toolbar.left, horizontalEdge + panelWidth / 2, safeWidth - horizontalEdge - panelWidth / 2);
  const aboveSpace = Math.max(0, toolbar.top - verticalEdge - 6);
  const belowSpace = Math.max(0, viewport.height - toolbar.bottom - verticalEdge - 6);
  const above = belowSpace < Math.min(198, aboveSpace);

  return {
    offset: center - toolbar.left,
    width: panelWidth,
    above,
    maxHeight: Math.max(0, above ? aboveSpace : belowSpace),
  };
}
