import { ArrowRight, BookOpen, ChevronLeft, ChevronRight, Eye, LoaderCircle, LockKeyhole, Maximize, Minus, Pencil, Plus, Users, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { CanvasInteractionProvider, useCanvasInteraction } from '../canvas/canvasInteraction';
import { WorkspaceOcrSubscription } from '../engine/workspaceOcr';
import { listPdfPages } from '../pdf/pdfPageOrder';
import { useCollabStore } from '../store/collabStore';
import { findGroup } from '../store/dockLayout';
import { updateReadingState } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import { authorizedWorkspaceView, resourceForDockTab, resolveStudyWorkspace, workspaceHasPdf } from '../store/workspaceModel';
import { prepareGuestCollabRoom, type PreparedGuestRoom } from '../sync/collabBridge';
import { CollabHttpError, fetchShareInfo, unlockShare, type ShareInfo, type SharePermission } from '../sync/collabClient';
import { fetchShareBundle } from '../sync/shareBundle';
import type { InkDocument } from '../types/ink';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { CollabFollowStatus, CollabPresence } from './CollabPresence';
import { FloatingPenBox } from './FloatingPenBox';
import { InkMark } from './LibraryView';
import { StudyWorkspaceView } from './StudyWorkspaceView';
import { RoomTransferStatusPill } from './TransferStatusPill';
import './sharedWorkspaceView.css';

const nicknameStorageKey = 'inkos-share-nickname';
const noop = () => undefined;

interface SharedWorkspaceViewProps {
  token: string;
  serverUrl?: string;
}

interface JoinProblem {
  kind: 'missing' | 'password' | 'limit' | 'network';
  message: string;
  retryAt?: number;
}

function joinProblem(error: unknown): JoinProblem {
  if (error instanceof CollabHttpError) {
    if (error.status === 404) return { kind: 'missing', message: '这个链接可能已过期，或房主已停止分享。请向房主索取新链接。' };
    if (error.status === 401) return { kind: 'password', message: '房间密码不正确，请检查后重试。' };
    if (error.status === 429) return { kind: 'limit', message: '尝试次数较多，请稍后再进入房间。',
      retryAt: Date.now() + Math.min(86_400, Math.max(1, error.retryAfter ?? 60)) * 1000 };
  }
  return { kind: 'network', message: '暂时无法连接协作房间，请稍后重试。' };
}

function readNickname(): string {
  try { return window.localStorage.getItem(nicknameStorageKey) ?? ''; } catch { return ''; }
}

function rememberNickname(nickname: string): void {
  try { window.localStorage.setItem(nicknameStorageKey, nickname); } catch { /* Storage is optional. */ }
}

function useCooldown(retryAt?: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!retryAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= retryAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  return retryAt ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;
}

function SharePermissionBadge({ permission }: { permission: SharePermission }) {
  return <span className="shared-permission" data-permission={permission}>
    {permission === 'edit'
      ? <><Pencil size={13} strokeWidth={1.5} aria-hidden="true" />多人实时协作</>
      : <><Eye size={13} strokeWidth={1.5} aria-hidden="true" />仅查看</>}
  </span>;
}

function ShareCard({ title, children, busy = false }: { title: string; children?: ReactNode; busy?: boolean }) {
  return <main className="shared-landing">
    <LiquidSurface as="section" tier="modal" bucket="lg-refract-card" className="shared-card" aria-label={title} aria-busy={busy}>
      <div className="shared-card-brand"><InkMark size={24} /> InkOS <span className="shared-brand-context">协作空间</span></div>
      <h1>{title}</h1>
      {children}
    </LiquidSurface>
  </main>;
}

function ClosedRoom({ reason, onRetry }: { reason: string | null; onRetry(): void }) {
  let title = '分享链接已失效';
  let message = '这个房间已关闭。请向房主索取可用的分享链接。';
  if (reason === 'revoked') {
    title = '房主已停止分享';
    message = '协作房间已关闭。需要继续查看时，请联系房主。';
  } else if (reason === 'rotated') {
    title = '分享链接已更新';
    message = '房主重置了分享链接，请使用房主提供的新链接。';
  } else if (reason === 'unauthorized') {
    title = '房间验证已失效';
    message = '请重新验证并进入协作房间。';
  }
  return <ShareCard title={title}>
    <p className="shared-message" role="status">{message}</p>
    {reason === 'unauthorized' && <LiquidPillButton variant="prominent" size="lg" className="shared-primary" onClick={onRetry}>重新进入</LiquidPillButton>}
  </ShareCard>;
}

function GuestWorkspace({ doc, documents, loading, allowedResourceIds }: {
  doc: InkDocument; documents: InkDocument[]; loading: boolean; allowedResourceIds?: ReadonlySet<string> | null;
}) {
  const permission = useCollabStore((state) => state.permission);
  const pauseFollow = useCollabStore((state) => state.pauseFollow);
  const connectionStatus = useCollabStore((state) => state.connectionStatus);
  const mathNotice = useCollabStore((state) => state.mathServiceNotice);
  const operationNotice = useCollabStore((state) => state.operationNotice);
  const cooldown = useCooldown(mathNotice?.retryAt);
  const { activeTarget, fitCanvas, status, writing, zoomCanvas } = useCanvasInteraction();
  const page = useInkStore((state) => state.pdfCurrentPage);
  const activePdfDocId = useInkStore((state) => state.activePdfDocId);
  const handedness = useInkStore((state) => state.workspaceSettings.handedness);
  const documentFit = useRef<(() => void) | null>(null);
  const [canvasZoom, setCanvasZoom] = useState(1);
  const registerFit = useCallback((fit: (() => void) | null) => { documentFit.current = fit; }, []);
  const config = authorizedWorkspaceView(resolveStudyWorkspace(doc, documents), allowedResourceIds);
  const group = findGroup(config.dockRoot, config.activeGroupId);
  const tab = group?.tabs.find(({ id }) => id === group.activeTabId);
  const resource = tab && resourceForDockTab(tab, config);
  const isDocument = resource?.kind === 'pdf' || resource?.kind === 'docx';
  const resourceDoc = isDocument ? documents.find(({ id }) => id === (resource.docId ?? resource.id)) : undefined;
  const pdf = resource?.kind === 'pdf' ? resourceDoc : undefined;
  const pageCount = pdf ? listPdfPages(pdf.pageCount, pdf.virtualPages, pdf.hiddenPages).length : 0;
  const displayedPage = pdf && activePdfDocId === pdf.id ? page : pdf?.readingState.page ?? 1;
  const zoom = isDocument ? resourceDoc?.readingState.zoom ?? 1 : canvasZoom;
  const readOnly = loading || permission === 'view';
  const notice = operationNotice || status || (cooldown > 0 ? mathNotice?.message : undefined)
    || (loading ? '正在载入共享墨迹…' : connectionStatus !== 'connected' ? '正在连接协作房间…' : undefined);

  function changePage(next: number): void {
    if (!pdf || !pageCount) return;
    pauseFollow();
    useInkStore.getState().requestPdfJump(Math.min(pageCount, Math.max(1, next)), undefined, pdf.id);
  }

  function setZoom(next: number): void {
    pauseFollow();
    const scale = Math.min(5, Math.max(0.1, next));
    if (isDocument && resourceDoc) {
      updateReadingState(resourceDoc.id, { zoom: scale });
      return;
    }
    zoomCanvas(activeTarget, scale / zoom);
  }

  return <div className="ink-app shared-app" data-handedness={handedness}>
    <header className="shared-toolbar lg-control" aria-label="协作工作区工具栏">
      <span className="lg-refract-backdrop" data-refract-bucket="pill-lg" aria-hidden="true" />
      <div className="shared-toolbar-title">
        <BookOpen size={17} strokeWidth={1.5} aria-hidden="true" />
        <h1 title={doc.title}>{doc.title}</h1>
        <SharePermissionBadge permission={permission} />
      </div>
      <div className="shared-toolbar-tools">
        <RoomTransferStatusPill workspaceId={doc.id} />
        <CollabPresence workspaceId={doc.id} />
        {pageCount > 0 && <div className="shared-controls" role="group" aria-label="PDF 页码">
          <button type="button" aria-label="上一页" disabled={displayedPage <= 1} onClick={() => changePage(displayedPage - 1)}><ChevronLeft size={15} strokeWidth={1.5} aria-hidden="true" /></button>
          <span aria-label={`第 ${displayedPage} 页，共 ${pageCount} 页`}>{displayedPage} / {pageCount}</span>
          <button type="button" aria-label="下一页" disabled={displayedPage >= pageCount} onClick={() => changePage(displayedPage + 1)}><ChevronRight size={15} strokeWidth={1.5} aria-hidden="true" /></button>
        </div>}
        <div className="shared-controls" role="group" aria-label="缩放">
          <button type="button" aria-label="缩小" onClick={() => setZoom(zoom / 1.2)}><Minus size={15} strokeWidth={1.5} aria-hidden="true" /></button>
          <button type="button" aria-label="恢复原始大小" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
          <button type="button" aria-label="放大" onClick={() => setZoom(zoom * 1.2)}><Plus size={15} strokeWidth={1.5} aria-hidden="true" /></button>
          <button type="button" aria-label="适合窗口" onClick={() => { pauseFollow(); if (isDocument) documentFit.current?.(); else fitCanvas(activeTarget); }}>
            <Maximize size={14} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>
      {notice && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="shared-workspace-notice" role="status">
        <span>{notice}</span>
        {operationNotice && <button type="button" className="ink-dialog-close-btn" aria-label="关闭提示" onClick={() => useCollabStore.setState({ operationNotice: null })}>
          <X size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>}
      </LiquidSurface>}
    </header>
    <main className="ink-workspace">
      <CollabFollowStatus workspaceId={doc.id} />
      <WorkspaceOcrSubscription targetId={activeTarget} writing={writing} ready={!readOnly && connectionStatus === 'connected'} />
      <StudyWorkspaceView doc={doc} documents={documents} allowedResourceIds={allowedResourceIds}
        readOnly={readOnly} registerFit={registerFit} onCanvasZoom={setCanvasZoom} />
      {!readOnly && <FloatingPenBox historyTarget={activeTarget} clipAvailable={workspaceHasPdf(config, documents)} />}
    </main>
  </div>;
}

function GuestShare({ token, serverUrl }: Required<SharedWorkspaceViewProps>) {
  const [info, setInfo] = useState<ShareInfo>();
  const [nickname, setNickname] = useState(readNickname);
  const [password, setPassword] = useState('');
  const [issue, setIssue] = useState<JoinProblem>();
  const [reload, setReload] = useState(0);
  const [joining, setJoining] = useState(false);
  const [joinedId, setJoinedId] = useState<string>();
  const [allowedResourceIds, setAllowedResourceIds] = useState<ReadonlySet<string> | null>(null);
  const [roomClosed, setRoomClosed] = useState<{ reason: string | null }>();
  const joinRequest = useRef<AbortController | null>(null);
  const leave = useRef<(() => void) | null>(null);
  const cooldown = useCooldown(issue?.retryAt);
  const closed = useCollabStore((state) => state.mode === 'guest' && state.shareToken === token && state.connectionStatus === 'closed');
  const closedReason = useCollabStore((state) => state.closedReason);
  const documents = useInkStore((state) => state.documents);

  useEffect(() => {
    const controller = new AbortController();
    void fetchShareInfo(serverUrl, token, controller.signal, { prepareBundle: true }).then((result) => {
      if (!controller.signal.aborted) setInfo(result);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setIssue(joinProblem(error));
    });
    return () => controller.abort();
  }, [serverUrl, token, reload]);

  useEffect(() => () => {
    joinRequest.current?.abort();
    leave.current?.();
    leave.current = null;
  }, []);

  useEffect(() => {
    if (!closed || !joinedId) return;
    setRoomClosed({ reason: closedReason });
    leave.current?.();
    leave.current = null;
  }, [closed, closedReason, joinedId]);

  function retry(): void {
    setIssue(undefined);
    setInfo(undefined);
    setJoinedId(undefined);
    setRoomClosed(undefined);
    setReload((value) => value + 1);
  }

  async function join(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const name = nickname.trim();
    if (!info || !name || (info.requiresPassword && !password) || joining || joinRequest.current || cooldown > 0) return;
    const controller = new AbortController();
    const { signal } = controller;
    joinRequest.current = controller;
    setIssue(undefined);
    setJoining(true);
    let room: PreparedGuestRoom | undefined;
    try {
      const sessionToken = info.requiresPassword ? (await unlockShare(serverUrl, token, password, signal)).sessionToken : undefined;
      const { cursor, source } = await fetchShareBundle(serverUrl, token, sessionToken, signal, {
        async onSnapshot(bootstrap) {
          setAllowedResourceIds(bootstrap.allowedResourceIds == null ? null : new Set(bootstrap.allowedResourceIds));
          if (room) {
            await room.replaceBootstrap(bootstrap);
            return;
          }
          room = await prepareGuestCollabRoom({ serverUrl, token, sessionToken, nickname: name, bootstrap, signal,
            onSnapshotReady: () => setJoinedId(bootstrap.workspace.id),
          });
          if (signal.aborted) { room.leave(); return; }
          leave.current = room.leave;
        },
        onIncremental(ops) {
          if (!room) throw new Error('共享工作区尚未就绪');
          return room.applyIncremental(ops);
        },
      });
      if (signal.aborted) return;
      room?.connect(cursor, source);
      rememberNickname(name);
      setPassword('');
    } catch (error) {
      if (!signal.aborted) {
        room?.leave();
        leave.current = null;
        setJoinedId(undefined);
        setIssue(joinProblem(error));
      }
    } finally {
      if (joinRequest.current === controller) joinRequest.current = null;
      if (!signal.aborted) setJoining(false);
    }
  }

  if (roomClosed || (closed && joinedId)) return <ClosedRoom reason={roomClosed ? roomClosed.reason : closedReason} onRetry={retry} />;
  const doc = joinedId ? documents.find(({ id }) => id === joinedId) : undefined;
  if (doc) return <CanvasInteractionProvider onOpenPdf={noop}>
    <GuestWorkspace doc={doc} documents={documents} loading={joining} allowedResourceIds={allowedResourceIds} />
  </CanvasInteractionProvider>;
  if (issue?.kind === 'missing') return <ShareCard title="分享链接已失效"><p className="shared-message" role="status">{issue.message}</p></ShareCard>;
  if (!info) return issue ? <ShareCard title={issue.kind === 'limit' ? '请稍后再试' : '房间暂未连接'}>
    <p className="shared-message" role="status">{issue.message}</p>
    <LiquidPillButton variant="prominent" size="lg" className="shared-primary" onClick={retry} disabled={cooldown > 0}>
      {cooldown > 0 ? `${cooldown} 秒后重试` : '重试'}
    </LiquidPillButton>
  </ShareCard> : <ShareCard title="正在打开协作房间" busy><LoaderCircle className="shared-spinner" size={20} strokeWidth={1.5} aria-hidden="true" /></ShareCard>;

  return <ShareCard title={info.title} busy={joining}>
    <div className="shared-card-meta">
      <SharePermissionBadge permission={info.permission} />
      <span className="shared-online"><Users size={14} strokeWidth={1.5} aria-hidden="true" />{info.activeCount} 人在线</span>
      {info.requiresPassword && <span className="shared-online"><LockKeyhole size={13} strokeWidth={1.5} aria-hidden="true" />密码保护</span>}
    </div>
    <form className="shared-join-form" onSubmit={(event) => void join(event)}>
      <label>昵称
        <input name="nickname" className="ink-glass-input" autoComplete="nickname" value={nickname} maxLength={32} required disabled={joining}
          placeholder="协作者看到的名字" onChange={(event) => setNickname(event.currentTarget.value)} />
      </label>
      {info.requiresPassword && <label>房间密码
        <input name="password" className="ink-glass-input" type="password" autoComplete="off" value={password} required disabled={joining}
          aria-invalid={issue?.kind === 'password'} aria-describedby={issue ? 'shared-join-issue' : undefined}
          onChange={(event) => { setPassword(event.currentTarget.value); if (issue?.kind === 'password') setIssue(undefined); }} />
      </label>}
      {issue && <p className="shared-join-issue" id="shared-join-issue" role="alert">{issue.message}</p>}
      <LiquidPillButton type="submit" variant="prominent" size="lg" className="shared-primary"
        disabled={joining || cooldown > 0 || !nickname.trim() || (info.requiresPassword && !password)}>
        {joining ? <><LoaderCircle className="shared-spinner" size={15} strokeWidth={1.5} aria-hidden="true" />正在进入…</>
          : cooldown > 0 ? `${cooldown} 秒后可进入` : <>进入协作房间<ArrowRight size={16} strokeWidth={1.5} aria-hidden="true" /></>}
      </LiquidPillButton>
    </form>
  </ShareCard>;
}

export function SharedWorkspaceView({ token, serverUrl = window.location.origin }: SharedWorkspaceViewProps) {
  return <>
    <meta name="referrer" content="no-referrer" />
    <meta name="robots" content="noindex, nofollow" />
    <GuestShare key={`${serverUrl}/${token}`} serverUrl={serverUrl} token={token} />
  </>;
}
