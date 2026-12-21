import { useCallback, useLayoutEffect, useRef } from 'react';
import type { Dispatch, DragEvent, MutableRefObject, SetStateAction } from 'react';
import { useInkStore } from '../../store/useInkStore';
import { useCollabStore } from '../../store/collabStore';
import { documentIdForTarget } from '../../sync/syncClient';
import type { SpatialLinkContextValue } from '../../components/spatialLinkContext';
import { insertImportedPageFrames, PDF_PAGE_FRAME_MIME, takePageFrameDrag } from '../../pdf/canvasPageFrameImport';
import { listPdfPages } from '../../pdf/pdfPageOrder';
import { createDocRefSpatialLink } from '../../store/spatialLinks';
import { openDocumentReference } from '../../store/spatialLinkNavigation';
import { DOC_REF_MIME } from '../../store/docRefCards';
import type {
  ArtboardConfig,
  BBox,
  CanvasImage,
  CanvasPageFrame,
  CanvasTargetId,
  DocRefCard,
  InkDocument,
  InkSelection,
  LayerId,
  LayerMeta,
  PaperConfig,
  Stroke,
} from '../../types/ink';
import type { CanvasCommands } from '../canvasInteraction';
import type { CanvasStrokeIndex } from '../canvasStrokeIndex';
import { copySelection, createCanvasImage, readClipboard } from '../clipboard';
import { center, getSelectionBounds, objectCorners, transformSelection, translate, world } from '../geometry';
import type { Camera, Point } from '../geometry';
import type { MathAnswer, MathAnswerContext } from '../mathAnswerBubble';
import { notePlacementOnPaper } from '../notePaper';
import { getArtboardBounds } from '../paperRenderer';
import { selectedElementIds } from '../selection';
import {
  clampZoom,
  fullCrop,
  readSelection,
  type CanvasObjects,
  type CanvasViewport,
  type Crop,
  type ResolvedSpatialAnchor,
  type SelectionOptions,
} from './types';

export interface UseCanvasClipboardAndImportParams {
  targetId: CanvasTargetId;
  root: MutableRefObject<HTMLDivElement | null>;
  finite: boolean;
  disabled: boolean;
  editsBlocked: boolean;
  editsBlockedRef: MutableRefObject<boolean>;
  roomMathEnabled: boolean;
  workspaceId: string | undefined;
  paneId: string | undefined;
  linkContext: SpatialLinkContextValue | null;
  paper: PaperConfig | undefined;
  artboard: ArtboardConfig | undefined;
  darkPaper: boolean;
  includePaperBackground: boolean;
  layers: LayerMeta[];
  visibleLayers: ReadonlySet<LayerId>;
  resolveLayer: (stroke: Stroke) => LayerId;
  canvasStrokes: CanvasStrokeIndex;
  objects: CanvasObjects;
  zoom: number;
  viewport: CanvasViewport;
  liveCamera: MutableRefObject<Camera>;
  lastPointer: MutableRefObject<Point | null>;
  local: (e: { clientX: number; clientY: number }) => Point;
  getCenter: () => Point;
  updateCamera: (next: Camera, userInitiated: boolean, minimumZoom?: number) => void;
  zoomAt: (p: Point, value: number, dx?: number, dy?: number) => void;
  hasSelection: boolean;
  box: BBox | null;
  selection: InkSelection;
  selectionIds: string[];
  setSelectionIds: (next: string[] | ((previous: string[]) => string[]), options?: SelectionOptions) => void;
  selectedAnchors: ResolvedSpatialAnchor[];
  crop: { image: CanvasImage; region: Crop } | null;
  setCrop: Dispatch<SetStateAction<{ image: CanvasImage; region: Crop } | null>>;
  setNoteId: Dispatch<SetStateAction<string | null>>;
  mathAnswerRef: MutableRefObject<MathAnswer | null>;
  mathRequest: MutableRefObject<{ timer: number; controller: AbortController; context: MathAnswerContext } | null>;
  dismissMathAnswer: () => void;
  flushWheelTransformRef: MutableRefObject<() => void>;
  register: (targetId: CanvasTargetId, actions: CanvasCommands) => () => void;
  setActiveTarget: (targetId: CanvasTargetId) => void;
  onOpenPdf: (file: File) => void;
  notify: (message: string) => void;
  onUserInteract?: (camera: Camera) => void;
  onClipSource?: (docId: string, page: number) => void;
}

export function useCanvasClipboardAndImport({
  targetId,
  root,
  finite,
  disabled,
  editsBlocked,
  editsBlockedRef,
  roomMathEnabled,
  workspaceId,
  paneId,
  linkContext,
  paper,
  artboard,
  darkPaper,
  includePaperBackground,
  layers,
  visibleLayers,
  resolveLayer,
  canvasStrokes,
  objects,
  zoom,
  viewport,
  liveCamera,
  lastPointer,
  local,
  getCenter,
  updateCamera,
  zoomAt,
  hasSelection,
  box,
  selection,
  selectionIds,
  setSelectionIds,
  selectedAnchors,
  crop,
  setCrop,
  setNoteId,
  mathAnswerRef,
  mathRequest,
  dismissMathAnswer,
  flushWheelTransformRef,
  register,
  setActiveTarget,
  onOpenPdf,
  notify,
  onUserInteract,
  onClipSource,
}: UseCanvasClipboardAndImportParams) {
  const cutting = useRef(false);

  const makeNote = useCallback(
    (at: Point, content = '', math = false): void => {
      if (editsBlockedRef.current || (math && !roomMathEnabled)) return;
      const id = crypto.randomUUID();
      const now = Date.now();
      const added = useInkStore.getState().addNote({
        id,
        targetId,
        x: at.x,
        ...notePlacementOnPaper(at.y, paper),
        width: 280,
        content,
        collapsed: false,
        createdAt: now,
        updatedAt: now,
        fontSize: targetId.startsWith('pdf-page:') ? 12 : 15,
        ...(math && { layerId: 'ai-notes' }),
      });
      if (added === false) return;
      onUserInteract?.(liveCamera.current);
      setNoteId(id);
      setSelectionIds([], { recordHistory: false });
    },
    [editsBlockedRef, liveCamera, onUserInteract, paper, roomMathEnabled, setNoteId, setSelectionIds, targetId],
  );

  function writeSelection(requireSystem: boolean) {
    const { documents } = useInkStore.getState();
    return copySelection(
      selection,
      {
        layers,
        paper,
        darkPaper,
        includePaperBackground,
        docRefCover: (id) => documents.find((doc) => doc.id === id && doc.trashedAt === null)?.coverDataUrl,
      },
      requireSystem,
    );
  }

  function copy(): boolean {
    if (!box) return false;
    void writeSelection(false).then(
      (written) => notify(written ? '已拷贝选区' : '已保留应用内拷贝'),
      () => notify('无法拷贝选区'),
    );
    return true;
  }

  function cut(): boolean {
    if (!hasSelection || editsBlockedRef.current || selectedAnchors.length || cutting.current) return false;
    const cutIds = [...selectionIds];
    const cutSnapshot = JSON.stringify(selection);
    cutting.current = true;
    void writeSelection(true)
      .then(
        (written) => {
          if (!written) {
            notify('无法剪切，已保留选区');
            return;
          }
          const state = useInkStore.getState();
          if (
            editsBlockedRef.current ||
            JSON.stringify(state.selectionByTarget[targetId] ?? []) !== JSON.stringify(cutIds) ||
            JSON.stringify(readSelection(targetId, cutIds)) !== cutSnapshot
          ) {
            return;
          }
          state.deleteSelection(targetId, selectedElementIds(selection));
          setSelectionIds([], { recordHistory: false });
          notify('已剪切');
        },
        () => notify('无法剪切，已保留选区'),
      )
      .finally(() => {
        cutting.current = false;
      });
    return true;
  }

  function insertNative(items: InkSelection, at: Point): void {
    const bounds = getSelectionBounds(items);
    if (!bounds) return;
    const original = center(bounds);
    const moved = transformSelection(items, translate(at.x - original.x + 12, at.y - original.y + 12));
    const ids = useInkStore.getState().duplicateSelection(targetId, moved, true);
    if (ids.length) onUserInteract?.(liveCamera.current);
    setSelectionIds(ids, { recordHistory: false });
  }

  async function paste(data: DataTransfer | null): Promise<void> {
    if (editsBlockedRef.current) return;
    const at = lastPointer.current ? world(lastPointer.current, liveCamera.current) : getCenter();
    try {
      const item = await readClipboard(data);
      if (editsBlockedRef.current) return;
      if (item?.kind === 'inkos') insertNative(item.selection, at);
      if (item?.kind === 'image') {
        const image = await createCanvasImage(item.file, targetId, at);
        if (editsBlockedRef.current) return;
        if (useInkStore.getState().addImage(image) === false) return;
        onUserInteract?.(liveCamera.current);
        setSelectionIds([image.id], { recordHistory: false });
      }
      if (item?.kind === 'text') makeNote(at, item.text);
    } catch {
      notify('无法粘贴此内容');
    }
  }

  function duplicate(): void {
    if (!box || editsBlockedRef.current) return;
    const moved = transformSelection(selection, translate(18 / zoom, 18 / zoom));
    setSelectionIds(useInkStore.getState().duplicateSelection(targetId, moved), { recordHistory: false });
  }

  function remove(): void {
    if (!box || editsBlockedRef.current) return;
    useInkStore.getState().deleteSelection(
      targetId,
      selectedElementIds(selection),
      selectedAnchors.map(({ link }) => link.id),
    );
    setSelectionIds([], { recordHistory: false });
  }

  function transfer(document: InkDocument, mode: 'move' | 'copy'): boolean {
    const ids = selectedElementIds(selection);
    const count = useInkStore.getState().transferSelectionToDocument(targetId, ids, document.id, mode);
    if (!count) {
      notify('无法将选区转移到此文档');
      return false;
    }
    if (mode === 'move') {
      setSelectionIds([], { recordHistory: false });
      root.current?.focus({ preventScroll: true });
    }
    notify(`${mode === 'move' ? '已移动' : '已复制'} ${count} 个对象到 ${document.title}`);
    return true;
  }

  useLayoutEffect(() =>
    register(targetId, {
      center: getCenter,
      camera: () => liveCamera.current,
      readOnly: editsBlocked,
      zoomBy: finite
        ? undefined
        : (factor) => zoomAt({ x: viewport.width / 2, y: viewport.height / 2 }, liveCamera.current.zoom * factor),
      fit: () => {
        const bounds =
          getArtboardBounds(artboard) ??
          getSelectionBounds({
            ...objects,
            strokes: Array.from(canvasStrokes.visibleStrokes()).filter((stroke) =>
              visibleLayers.has(resolveLayer(stroke)),
            ),
          });
        if (!bounds) {
          updateCamera({ x: 0, y: 0, zoom: 1 }, true);
          return;
        }
        const z = clampZoom(
          Math.min(
            2,
            (viewport.width - 100) / Math.max(1, bounds.maxX - bounds.minX),
            (viewport.height - 150) / Math.max(1, bounds.maxY - bounds.minY),
          ),
        );
        const mid = center(bounds);
        updateCamera({ x: viewport.width / 2 - mid.x * z, y: viewport.height / 2 - mid.y * z, zoom: z }, true);
      },
      copy,
      cut,
      paste: (data) => void paste(data),
      duplicate,
      remove,
      clear: () => {
        flushWheelTransformRef.current();
        if (mathAnswerRef.current || mathRequest.current) {
          dismissMathAnswer();
          return true;
        }
        if (!selectionIds.length && !crop) return false;
        setCrop(null);
        setSelectionIds([]);
        return true;
      },
      note: () => makeNote(lastPointer.current ? world(lastPointer.current, liveCamera.current) : getCenter()),
      mathNote: () => makeNote(getCenter(), '=', true),
      selection: () => selection,
    }),
  );

  function handleDrop(e: DragEvent): void {
    if (e.dataTransfer.types?.includes(PDF_PAGE_FRAME_MIME)) {
      e.preventDefault();
      e.stopPropagation();
      if (editsBlockedRef.current || finite) return;
      const source = takePageFrameDrag(e.dataTransfer, linkContext?.workspaceId);
      if (!source) return;
      const at = world(local(e), liveCamera.current);
      const canvas = root.current;
      void source
        .measure()
        .then((size) => {
          if (!canvas || root.current !== canvas || editsBlockedRef.current) return;
          if (!insertImportedPageFrames(targetId, source.docId, [size], { drop: at })) return;
          setActiveTarget(targetId);
          onUserInteract?.(liveCamera.current);
        })
        .catch(() => notify('无法读取此 PDF 页'));
      return;
    }
    if (e.dataTransfer.types?.includes(DOC_REF_MIME)) {
      e.preventDefault();
      e.stopPropagation();
      if (editsBlockedRef.current) return;
      const store = useInkStore.getState();
      const docId = e.dataTransfer.getData(DOC_REF_MIME);
      if (store.createDocRefCard(targetId, docId, world(local(e), liveCamera.current))) {
        setActiveTarget(targetId);
        onUserInteract?.(liveCamera.current);
      }
      return;
    }
    const files = Array.from(e.dataTransfer.files);
    if (!files.length) return;
    e.preventDefault();
    const sources = files.filter(
      (file) => file.type === 'application/pdf' || /\.(pdf|docx|inkos|pptx?)$/i.test(file.name),
    );
    // Let the enclosing dock own document drops, including the target pane and edge split.
    if (workspaceId && sources.length && !editsBlockedRef.current && useCollabStore.getState().mode !== 'guest') return;
    e.stopPropagation();
    if (editsBlockedRef.current) return;
    if (sources.length) {
      if (useCollabStore.getState().mode !== 'guest') sources.forEach((file) => onOpenPdf(file));
      return;
    }
    const allowed = files.filter(
      (file) => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name),
    );
    if (!allowed.length || disabled) return;
    const at = world(local(e), liveCamera.current);
    setActiveTarget(targetId);
    void Promise.allSettled(
      allowed.map((file, i) => createCanvasImage(file, targetId, { x: at.x + 20 * i, y: at.y + 20 * i })),
    ).then((results) => {
      if (editsBlockedRef.current) return;
      const created = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
      if (created.length && useInkStore.getState().addImagesBatch(targetId, created)) {
        onUserInteract?.(liveCamera.current);
        setSelectionIds(
          created.map((image) => image.id),
          { recordHistory: false },
        );
      }
      if (created.length !== allowed.length) notify('部分图片无法打开');
    });
  }

  function handleDragOver(e: DragEvent): void {
    if (!editsBlocked && !finite && linkContext && e.dataTransfer.types.includes(PDF_PAGE_FRAME_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
    if (e.dataTransfer.types.includes('Files') || (!editsBlocked && e.dataTransfer.types.includes(DOC_REF_MIME))) {
      e.preventDefault();
    }
  }

  function applyCrop(): void {
    if (!crop || editsBlockedRef.current) return;
    const previous = crop.image.crop ?? fullCrop;
    const { x, y, width, height } = crop.region;
    const [a, b, , d] = objectCorners(crop.image);
    useInkStore.getState().updateImage(targetId, crop.image.id, {
      x: a.x + (b.x - a.x) * x + (d.x - a.x) * y,
      y: a.y + (b.y - a.y) * x + (d.y - a.y) * y,
      width: crop.image.width * width,
      height: crop.image.height * height,
      crop: {
        x: previous.x + previous.width * x,
        y: previous.y + previous.height * y,
        width: previous.width * width,
        height: previous.height * height,
      },
    });
    setCrop(null);
  }

  function openDocRef(card: DocRefCard): void {
    if (linkContext) {
      const link = createDocRefSpatialLink(linkContext.workspaceId, card);
      linkContext.jumpToLink(link, link.to, targetId);
    } else {
      void openDocumentReference(card.docId, documentIdForTarget(targetId), paneId).then(
        (opened) => {
          if (!opened) notify('关联文档不可用');
        },
        () => notify('无法打开关联文档'),
      );
    }
  }

  function openPageFrame(frame: CanvasPageFrame): void {
    if (onClipSource) {
      onClipSource(frame.docId, frame.page);
      return;
    }
    const source = useInkStore.getState().documents.find((doc) => doc.id === frame.docId && doc.trashedAt === null);
    if (!source) {
      notify('来源 PDF 不可用');
      return;
    }
    if (source.hiddenPages?.includes(frame.page)) {
      notify('来源 PDF 页已删除');
      return;
    }
    const index = listPdfPages(source.pageCount, source.virtualPages, source.hiddenPages).findIndex(
      ({ id }) => id === frame.page,
    );
    void openDocumentReference(frame.docId, linkContext?.workspaceId ?? documentIdForTarget(targetId), paneId).then(
      (opened) => {
        if (opened) useInkStore.getState().requestPdfJump(index >= 0 ? index + 1 : frame.page, undefined, frame.docId);
        else notify('来源 PDF 不可用');
      },
      () => notify('无法打开来源 PDF'),
    );
  }

  return {
    makeNote,
    copy,
    cut,
    paste,
    duplicate,
    remove,
    transfer,
    handleDrop,
    handleDragOver,
    applyCrop,
    openDocRef,
    openPageFrame,
  };
}
