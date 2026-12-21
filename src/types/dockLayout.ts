export type AttachmentKind = 'video' | 'image' | 'web';

export type DockDirection = 'horizontal' | 'vertical';
export type DockDropZone = 'center' | 'top' | 'bottom' | 'left' | 'right';
export type DockLayoutPreset = 'single' | 'split-2' | 't-3' | 'cols-3' | 'grid-2x2';

export interface DockTab {
  id: string;
  kind: 'pdf' | 'docx' | 'companion-notes' | 'canvas' | 'blockdoc' | AttachmentKind;
  resourceId?: string;
  docId?: string;
  canvasId?: string;
  title?: string;
  followMode?: 'follow' | 'pinned';
  /** Stable page ID, including inserted PDF pages. */
  pinnedPage?: number;
  pinnedPageNumber?: number;
  scope?: 'page' | 'doc';
}

export interface DockSplitNode {
  type: 'split';
  id: string;
  direction: DockDirection;
  children: DockNode[];
  sizes: number[];
}

export interface DockTabGroupNode {
  type: 'group';
  id: string;
  tabs: DockTab[];
  activeTabId: string | null;
}

export type DockNode = DockSplitNode | DockTabGroupNode;

export interface DockTabLocation {
  group: DockTabGroupNode;
  tab: DockTab;
  index: number;
}
