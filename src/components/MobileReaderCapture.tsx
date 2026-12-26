import {
  BookOpen, Camera, Eraser, FilePlus2, Highlighter, ImagePlus, Library, Lock, LockOpen, Pen, Plus, Type, Undo2,
} from 'lucide-react';
import { useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react';
import { BlockDocWorkspace } from '../blocknote/BlockDocWorkspace';
import { createMediaRefBlock, insertBlockAfter, type CanvasEmbed, type MediaRef } from '../blocknote/blockModel';
import { canvasAnchor } from '../blocknote/canvasPreview';
import { mediaAnchor } from '../blocknote/mediaCapture';
import { renderMarkdown } from '../canvas/markdown';
import { ImageWorkspace } from '../image/ImageWorkspace';
import { addBlockDocument, changeBlockDocument } from '../store/blockDocuments';
import {
  addBoard, addNamedCanvasToWorkspace, addResourceToWorkspace, openTab, showLibrary, updateWorkspaceConfig,
} from '../store/library';
import { dispatchResourceJump } from '../store/resourceAnchors';
import { selectCanUndo, useInkStore } from '../store/useInkStore';
import {
  collectWorkspaceTargetIds, DEFAULT_GLOBAL_CANVAS_TITLE, dockTabForResource, getDockResources, isTopLevelWorkspace,
  resolveCanvasTargetId, resolveDefaultWorkspaceCanvas, resolveStudyWorkspace, workspaceTargetFilter,
} from '../store/workspaceModel';
import type { CanvasTargetId, InkDocument, InkTool, SpatialAnchor, WorkspaceResource } from '../types/ink';
import { LiquidPillButton, LiquidSurface } from '../ui/glass';
import { VideoWorkspace } from '../video/VideoWorkspace';
import { StudyWorkspaceView } from './StudyWorkspaceView';

function subscribeViewport(update: () => void) {
  window.addEventListener('resize', update);
  window.addEventListener('popstate', update);
  return () => {
    window.removeEventListener('resize', update);
    window.removeEventListener('popstate', update);
  };
}

function mobileViewport() {
  const mode = new URLSearchParams(window.location.search).get('mobile');
  return mode === '1' || (mode !== '0' && window.innerWidth <= 640);
}

export function useMobileReader() {
  const mobile = useSyncExternalStore(subscribeViewport, mobileViewport, () => false);
  const [desktop, setDesktop] = useState(false);
  return [mobile && !desktop, () => setDesktop(true)] as const;
}

const paneId = 'mobile-reader';
const resourceTypes = {
  canvas: '画布', companion: '笔记', pdf: 'PDF', docx: 'DOCX', image: '图片', video: '视频', blockdoc: '块文档', web: '网页',
};
const penTools = new Set<InkTool>(['gel', 'fountain', 'ballpoint', 'pencil', 'engineering', 'neon']);

function MobileCanvasToolStrip({ workspaceId, targetId }: { workspaceId: string; targetId?: CanvasTargetId }) {
  const activeTool = useInkStore((state) => state.activeTool);
  const canUndo = useInkStore((state) => selectCanUndo(state, targetId, workspaceId));
  const setTool = (tool: InkTool) => useInkStore.getState().setActiveTool(tool);

  const tools: { id: InkTool; label: string; active: boolean; icon: typeof Pen }[] = [
    { id: 'gel', label: '画笔', active: penTools.has(activeTool), icon: Pen },
    { id: 'highlighter', label: '荧光笔', active: activeTool === 'highlighter', icon: Highlighter },
    { id: 'eraser', label: '橡皮擦', active: activeTool === 'eraser', icon: Eraser },
    { id: 'note', label: '文本便签', active: activeTool === 'note', icon: Type },
  ];

  return <div className="mobile-tool-strip-wrap">
    <LiquidSurface as="div" tier="lens" className="mobile-tool-strip" role="toolbar" aria-label="画布工具">
      {tools.map(({ id, label, active, icon: Icon }) => (
        <button key={id} type="button" className={active ? 'mobile-tool-btn is-active' : 'mobile-tool-btn'}
          aria-label={label} aria-pressed={active} title={label} onClick={() => setTool(id)}>
          <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
        </button>
      ))}
      <span className="mobile-tool-divider" aria-hidden="true" />
      <button type="button" className="mobile-tool-btn" aria-label="撤销" title="撤销" disabled={!canUndo}
        onClick={() => useInkStore.getState().undo(targetId, workspaceId)}>
        <Undo2 size={20} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </LiquidSurface>
  </div>;
}

function WorkspaceNotes({
  doc, documents, busy, onOpenCanvas, onCreateBlockDoc,
}: {
  doc: InkDocument;
  documents: InkDocument[];
  busy: boolean;
  onOpenCanvas(): void;
  onCreateBlockDoc(): void;
}) {
  const notesByTarget = useInkStore((state) => state.notesByTarget);
  const visible = workspaceTargetFilter(resolveStudyWorkspace(doc, documents));
  const notes = collectWorkspaceTargetIds(doc.id, documents, { notesByTarget })
    .filter((targetId) => visible({ targetId }))
    .flatMap((targetId) => notesByTarget[targetId] ?? [])
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return <div className="mobile-notes">
    {notes.length ? notes.map((note) => <article key={note.id} className="ink-markdown"
      dangerouslySetInnerHTML={{ __html: renderMarkdown(note.content) }} />)
      : <div className="mobile-empty">
        <BookOpen size={30} strokeWidth={1.5} />
        <p>暂无文字笔记</p>
        <div className="mobile-empty-actions">
          <LiquidPillButton variant="prominent" size="lg" disabled={busy} onClick={onOpenCanvas}>
            <Pen size={16} strokeWidth={1.75} aria-hidden="true" />打开画布
          </LiquidPillButton>
          <LiquidPillButton variant="subtle" size="lg" disabled={busy} onClick={onCreateBlockDoc}>
            <FilePlus2 size={16} strokeWidth={1.75} aria-hidden="true" />新建块文档
          </LiquidPillButton>
        </div>
      </div>}
  </div>;
}

async function appendPhoto(workspaceId: string, blockDocId: string, image: WorkspaceResource) {
  const block = createMediaRefBlock({ kind: 'image', resourceId: image.id, title: image.label });
  await updateWorkspaceConfig(workspaceId, (config) => {
    const source = config.resources.find(({ id }) => id === blockDocId);
    if (!source?.blockDoc) throw new Error('块文档已移除');
    const blockDoc = insertBlockAfter(source.blockDoc, null, block);
    return { ...config, resources: config.resources.map((item) => item === source ? { ...source, blockDoc } : item) };
  });
}

interface MobileReaderProps {
  onDesktop(): void;
  onAuthExpired?(): void;
}

export function MobileReaderCapture({ onDesktop, onAuthExpired }: MobileReaderProps) {
  const documents = useInkStore((state) => state.documents);
  const activeId = useInkStore((state) => state.activeTabId);
  const library = documents.filter((doc) => isTopLevelWorkspace(doc) && doc.trashedAt === null);
  const doc = library.find(({ id }) => id === activeId);
  const config = useMemo(() => doc && resolveStudyWorkspace(doc, documents), [doc, documents]);
  const resources = config ? getDockResources(config).filter(({ kind }) => kind !== 'web') : [];
  const focusedId = config?.panes.find(({ paneId }) => paneId === config.focusedPaneId)?.resourceId;
  const defaultCanvas = doc ? resolveDefaultWorkspaceCanvas(resources, doc.id) ?? resources.find(({ kind }) => kind === 'canvas') : undefined;
  const defaultResourceId = resources.some(({ id }) => id === focusedId) ? focusedId : defaultCanvas?.id ?? resources[0]?.id;
  const [selection, setSelection] = useState<string>();
  const resource = resources.find(({ id }) => id === (selection ?? defaultResourceId));
  const canvasTarget = resource?.kind === 'canvas' ? resolveCanvasTargetId(resource) ?? undefined : undefined;
  const [readOnly, setReadOnly] = useState(false);
  const [navigation, setNavigation] = useState<{ workspaceId: string; target: SpatialAnchor }>();
  const [saving, setSaving] = useState(false);
  const [attach, setAttach] = useState(false);
  const [error, setError] = useState('');
  const camera = useRef<HTMLInputElement>(null);
  const photos = useRef<HTMLInputElement>(null);

  function browse(id: string | undefined) {
    setSelection(id);
    setError('');
    setNavigation(undefined);
    setAttach(false);
  }

  function follow(ref: MediaRef | CanvasEmbed) {
    const source = resources.find((item) => item.id === ref.resourceId);
    if (!doc || !source) { setError('关联资料不可用'); return; }
    browse(source.id);
    if (!('kind' in ref)) {
      const targetId = source.kind === 'companion' ? ref.targetId : resolveCanvasTargetId(source);
      if (targetId) setNavigation({ workspaceId: doc.id, target: canvasAnchor(targetId, ref.bounds) });
    } else {
      const target = mediaAnchor(doc.id, source, ref);
      if (ref.kind === 'pdf') setNavigation({ workspaceId: doc.id, target });
      else dispatchResourceJump(doc.id, paneId, target);
    }
  }

  async function openCanvas() {
    if (!doc || saving) return;
    if (defaultCanvas) {
      browse(defaultCanvas.id);
      return;
    }
    setSaving(true);
    setError('');
    try {
      const created = await addNamedCanvasToWorkspace(doc.id, DEFAULT_GLOBAL_CANVAS_TITLE);
      browse(created.id);
    } catch {
      setError('无法打开画布');
    } finally {
      setSaving(false);
    }
  }

  async function createBlockDoc() {
    if (!doc || saving) return;
    setSaving(true);
    setError('');
    try {
      const created = await addBlockDocument(doc.id);
      setReadOnly(false);
      browse(created.id);
    } catch {
      setError('无法新建块文档');
    } finally {
      setSaving(false);
    }
  }

  async function capture(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || !doc || saving) return;
    if (!file.type.startsWith('image/') || !file.size) { setError('请选择有效的照片'); return; }
    setSaving(true);
    setError('');
    try {
      const image = await addResourceToWorkspace(doc.id, { kind: 'image', title: file.name || '照片', blob: file });
      if (attach && resource?.blockDoc) {
        try { await appendPhoto(doc.id, resource.id, image); }
        catch { setError('照片已保存到工作区，未能插入块文档'); }
      } else browse(image.id);
    } catch { setError('照片保存失败，请检查设备存储空间后重试'); }
    finally { setSaving(false); }
  }

  function viewer() {
    if (!doc || !config) return <div className="mobile-empty">
      <BookOpen size={32} strokeWidth={1.5} /><h1>书架</h1>
      <LiquidPillButton variant="prominent" size="lg" onClick={() => void addBoard().catch(() => setError('无法创建工作区'))}>
        <Plus size={18} />新建工作区
      </LiquidPillButton>
      {library.map((item) => <button key={item.id} className="mobile-library-item" onClick={() => { browse(undefined); openTab(item.id); }}>{item.title}</button>)}
    </div>;
    if (!resource) return <WorkspaceNotes doc={doc} documents={documents} busy={saving}
      onOpenCanvas={() => void openCanvas()} onCreateBlockDoc={() => void createBlockDoc()} />;
    if (resource.kind === 'blockdoc') return resource.blockDoc
      ? <BlockDocWorkspace title={resource.label} data={resource.blockDoc} readOnly={readOnly}
        onChange={readOnly ? undefined : (data) => void changeBlockDocument(doc.id, resource.id, () => data).catch(() => setError('无法保存块文档'))}
        onJumpToMedia={follow} onJumpToCanvas={follow} />
      : <p role="status">暂无内容</p>;
    if (resource.kind === 'image' || resource.kind === 'video') {
      const Viewer = resource.kind === 'image' ? ImageWorkspace : VideoWorkspace;
      return <Viewer workspaceId={doc.id} paneId={paneId} resource={resource} readOnly={readOnly} />;
    }
    // Reuse the single-pane reader and its lazy source loader without altering the desktop dock layout.
    const tab = dockTabForResource(resource, config, navigation?.target.docId);
    if (tab.kind === 'companion-notes' && navigation?.target.targetId.startsWith('pdf-scratch-page:')) {
      tab.followMode = 'pinned';
      tab.pinnedPage = Number(navigation.target.targetId.split(':').at(-1));
    }
    return <StudyWorkspaceView readOnly={readOnly} doc={doc} documents={documents} onAuthExpired={onAuthExpired}
      incomingNavigation={navigation} popout={{ winId: paneId, tab, renderHeader: () => null }} />;
  }

  const isCanvasActive = Boolean(doc && resource?.kind === 'canvas');

  return <main className="mobile-reader" aria-label="移动阅读">
    <LiquidSurface as="header" tier="control" className="mobile-reader-bar mobile-reader-header">
      {doc ? <>
        <LiquidPillButton variant="ghost" size="lg" className="mobile-bookshelf-btn" disabled={saving}
          onClick={() => { browse(undefined); showLibrary(); }}>
          <Library size={18} strokeWidth={1.75} aria-hidden="true" />
          <span>书架</span>
        </LiquidPillButton>
        <select aria-label="切换工作区" value={doc.id} disabled={saving}
          onChange={(event) => { browse(undefined); openTab(event.target.value); }}>
          {library.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        <div className="mobile-header-actions">
          <LiquidPillButton variant={readOnly ? 'prominent' : 'ghost'} size="lg" className="mobile-mode-btn"
            active={readOnly} aria-pressed={readOnly} aria-label={readOnly ? '关闭只读模式' : '开启只读模式'}
            onClick={() => setReadOnly((value) => !value)}>
            {readOnly ? <Lock size={15} strokeWidth={1.75} aria-hidden="true" /> : <LockOpen size={15} strokeWidth={1.75} aria-hidden="true" />}
            <span>只读</span>
          </LiquidPillButton>
          <LiquidPillButton variant="subtle" size="lg" className="mobile-desktop-btn" aria-label="切换到桌面版" onClick={onDesktop}>
            <span>桌面版</span>
          </LiquidPillButton>
        </div>
      </> : <>
        <span className="mobile-header-title"><Library size={18} strokeWidth={1.75} aria-hidden="true" />书架</span>
        <LiquidPillButton variant="subtle" size="lg" className="mobile-desktop-btn" aria-label="切换到桌面版" onClick={onDesktop}>
          <span>桌面版</span>
        </LiquidPillButton>
      </>}
    </LiquidSurface>
    <section key={resource?.id ?? 'notes'} className="mobile-reader-content"
      data-canvas-active={isCanvasActive ? 'true' : undefined}
      aria-label={resource?.label ?? '笔记'}>
      {viewer()}
      {isCanvasActive && !readOnly && doc && <MobileCanvasToolStrip workspaceId={doc.id} targetId={canvasTarget} />}
    </section>
    {error && <p className="mobile-reader-error" role="alert">{error}</p>}
    {doc && <LiquidSurface as="footer" tier="control" className="mobile-reader-bar">
      {resource?.blockDoc && <label className="mobile-attach">
        <input type="checkbox" checked={attach} disabled={saving} onChange={(event) => setAttach(event.target.checked)} />
        将照片插入当前块文档
      </label>}
      <select aria-label="切换资料" value={resource?.id ?? ''} onChange={(event) => browse(event.target.value)} disabled={saving}>
        <option value="">全部文字笔记</option>
        {resources.map((item) => <option key={item.id} value={item.id}>{resourceTypes[item.kind]} · {item.label}</option>)}
      </select>
      <input hidden ref={photos} type="file" accept="image/*" aria-label="选择照片文件" onChange={capture} />
      <input hidden ref={camera} type="file" accept="image/*" capture="environment" aria-label="拍摄照片" onChange={capture} />
      <LiquidPillButton iconOnly size="lg" disabled={saving} aria-label="从相册选择" onClick={() => photos.current?.click()}>
        <ImagePlus size={20} />
      </LiquidPillButton>
      <LiquidPillButton size="lg" variant="prominent" disabled={saving} onClick={() => camera.current?.click()}>
        <Camera size={20} />{saving ? '保存中' : '拍照'}
      </LiquidPillButton>
    </LiquidSurface>}
  </main>;
}
