import { BookOpen, Camera, ImagePlus, Monitor, Plus } from 'lucide-react';
import { useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react';
import { BlockDocWorkspace } from '../blocknote/BlockDocWorkspace';
import { createMediaRefBlock, insertBlockAfter, type CanvasEmbed, type MediaRef } from '../blocknote/blockModel';
import { canvasAnchor } from '../blocknote/canvasPreview';
import { mediaAnchor } from '../blocknote/mediaCapture';
import { renderMarkdown } from '../canvas/markdown';
import { ImageWorkspace } from '../image/ImageWorkspace';
import { addBoard, addResourceToWorkspace, openTab, showLibrary, updateWorkspaceConfig } from '../store/library';
import { dispatchResourceJump } from '../store/resourceAnchors';
import { useInkStore } from '../store/useInkStore';
import {
  collectWorkspaceTargetIds, dockTabForResource, getDockResources, isTopLevelWorkspace, resolveCanvasTargetId,
  resolveStudyWorkspace, workspaceTargetFilter,
} from '../store/workspaceModel';
import type { InkDocument, SpatialAnchor, WorkspaceResource } from '../types/ink';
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

function WorkspaceNotes({ doc, documents }: { doc: InkDocument; documents: InkDocument[] }) {
  const notesByTarget = useInkStore((state) => state.notesByTarget);
  const visible = workspaceTargetFilter(resolveStudyWorkspace(doc, documents));
  const notes = collectWorkspaceTargetIds(doc.id, documents, { notesByTarget })
    .filter((targetId) => visible({ targetId }))
    .flatMap((targetId) => notesByTarget[targetId] ?? [])
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return <div className="mobile-notes">
    {notes.length ? notes.map((note) => <article key={note.id} className="ink-markdown"
      dangerouslySetInnerHTML={{ __html: renderMarkdown(note.content) }} />)
      : <div className="mobile-empty"><BookOpen size={30} strokeWidth={1.5} /><p>暂无文字笔记</p></div>}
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
  const focused = resources.find(({ id }) => id === focusedId);
  const [selection, setSelection] = useState<string>();
  const resource = resources.find(({ id }) => id === (selection ?? (focused?.kind === 'canvas' ? '' : focusedId)));
  const [navigation, setNavigation] = useState<{ workspaceId: string; target: SpatialAnchor }>();
  const [saving, setSaving] = useState(false);
  const [attach, setAttach] = useState(false);
  const [error, setError] = useState('');
  const camera = useRef<HTMLInputElement>(null);
  const photos = useRef<HTMLInputElement>(null);

  function browse(id: string) {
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
      {library.map((item) => <button key={item.id} className="mobile-library-item" onClick={() => openTab(item.id)}>{item.title}</button>)}
    </div>;
    if (!resource) return <WorkspaceNotes doc={doc} documents={documents} />;
    if (resource.kind === 'blockdoc') return resource.blockDoc
      ? <BlockDocWorkspace title={resource.label} data={resource.blockDoc} readOnly onJumpToMedia={follow} onJumpToCanvas={follow} />
      : <p role="status">暂无内容</p>;
    if (resource.kind === 'image' || resource.kind === 'video') {
      const Viewer = resource.kind === 'image' ? ImageWorkspace : VideoWorkspace;
      return <Viewer workspaceId={doc.id} paneId={paneId} resource={resource} readOnly />;
    }
    // Reuse the single-pane reader and its lazy source loader without altering the desktop dock layout.
    const tab = dockTabForResource(resource, config, navigation?.target.docId);
    if (tab.kind === 'companion-notes' && navigation?.target.targetId.startsWith('pdf-scratch-page:')) {
      tab.followMode = 'pinned';
      tab.pinnedPage = Number(navigation.target.targetId.split(':').at(-1));
    }
    return <StudyWorkspaceView readOnly doc={doc} documents={documents} onAuthExpired={onAuthExpired}
      incomingNavigation={navigation} popout={{ winId: paneId, tab, renderHeader: () => null }} />;
  }

  return <main className="mobile-reader" aria-label="移动阅读">
    <LiquidSurface as="header" tier="control" className="mobile-reader-bar">
      <select aria-label="切换工作区" value={doc?.id ?? ''} disabled={saving}
        onChange={(event) => { browse(''); event.target.value ? openTab(event.target.value) : showLibrary(); }}>
        <option value="">书架</option>
        {library.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
      <LiquidPillButton iconOnly size="lg" aria-label="切换到桌面版" onClick={onDesktop}><Monitor size={20} /></LiquidPillButton>
    </LiquidSurface>
    <section key={resource?.id} className="mobile-reader-content" aria-label={resource?.label ?? '笔记'}>{viewer()}</section>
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
