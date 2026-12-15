import { Check, ChevronDown, Clipboard, Eye, Link2, LockKeyhole, Pencil, RotateCw, Share2, ShieldCheck, Users } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { isTauriLocalOrigin, remoteHttpServerUrl } from '../config/tauriOrigin';
import { runtimeAdapter } from '../runtime/adapter';
import { useCollabStore } from '../store/collabStore';
import { captureWorkspaceSnapshot } from '../store/timeMachine';
import {
  deleteAclEntry, getAclNode, normalizeAclNode, updateAclInherit, updatePermanentLink, upsertAclEntry,
  type AclNodeState, type AclResourceKind, type AclRole, type LinkPermission,
} from '../sync/aclClient';
import {
  CollabHttpError, createWorkspaceShare, getWorkspaceShare, revokeWorkspaceShare,
  rotateWorkspaceShare, updateWorkspaceShare, type ShareSummary,
} from '../sync/collabClient';
import { cacheShareToken, readShareToken, subscribeShareTokenChanges } from '../sync/collabShareLink';
import { SyncHttpError } from '../sync/syncClient';
import { mountSpringLens } from '../ui/glass/glassEngine';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSwitch } from '../ui/glass/LiquidSwitch';
import { CollaboratorInitial, collaboratorRole } from './CollabPresence';
import { Dialog } from './Dialog';
import './shareWorkspaceModal.css';

const safetyLabel = '开启协作分享前自动保底';
const defaultExpiryHours = 168;
const maxExpiryHours = 8760;
const hoursPerDay = 24;
const secondsPerHour = 3600;
const expiryOptions = [
  { hours: 24, label: '24 小时' },
  { hours: defaultExpiryHours, label: '7 天' },
  { hours: 720, label: '30 天' },
  { hours: null, label: '永久' },
  { hours: 'custom', label: '自定义' },
] as const;

type ShareConfig = Parameters<typeof createWorkspaceShare>[0];
type ExpiryOption = typeof expiryOptions[number]['hours'];
type CustomExpiry = { duration: string; unit: 'hours' | 'days' };
type ExpirySetting = Exclude<ExpiryOption, 'custom'> | CustomExpiry;
type Confirmation = 'rotate' | 'revoke';
export type SyncBeforeShare = (workspaceId: string) => Promise<{ timedOut: boolean } | void>;

interface ShareWorkspaceModalProps {
  workspaceId: string;
  resourceKind?: AclResourceKind;
  resourceId?: string;
  aclNode?: AclNodeState | null;
  title: string;
  config: ShareConfig | null;
  onClose(): void;
  onCloudAuth?(): void;
  onSync?: SyncBeforeShare;
}

function customExpiry(hours: number): CustomExpiry {
  const bounded = Math.min(maxExpiryHours, Math.max(1, hours));
  return bounded % hoursPerDay === 0
    ? { duration: String(bounded / hoursPerDay), unit: 'days' }
    : { duration: String(bounded), unit: 'hours' };
}

function savedExpirySetting(share: ShareSummary | null): ExpirySetting {
  if (!share) return defaultExpiryHours;
  if (share.expiresAt === null) return null;
  const sinceCreation = (share.expiresAt - share.createdAt) / secondsPerHour;
  const sinceUpdate = (share.expiresAt - share.updatedAt) / secondsPerHour;
  const preset = expiryOptions.find(({ hours }) => typeof hours === 'number'
    && (typeof share.expiresInHours === 'number' ? hours === share.expiresInHours : hours === sinceCreation || hours === sinceUpdate));
  if (preset && typeof preset.hours === 'number') return preset.hours;
  const legacyHours = sinceUpdate < 1 || (Number.isInteger(sinceCreation) && !Number.isInteger(sinceUpdate))
    ? sinceCreation : sinceUpdate;
  return customExpiry(share.expiresInHours ?? legacyHours);
}

function shareError(problem: unknown): string {
  if ((problem instanceof CollabHttpError || problem instanceof SyncHttpError)
    && (problem.status === 401 || problem.status === 403)) return '请重新登录云同步账号，再管理分享。';
  if (problem instanceof CollabHttpError) {
    if (problem.status === 404) return '分享或工作区已失效，请关闭此窗口后重试。';
    if (problem.status === 429) return problem.retryAfter
      ? `操作过于频繁，请在 ${problem.retryAfter} 秒后重试。` : '操作过于频繁，请稍后重试。';
    return '分享服务暂不可用，请稍后重试。';
  }
  return problem instanceof Error ? problem.message : '分享操作未完成，请重试。';
}

export function ShareWorkspaceModal(props: ShareWorkspaceModalProps) {
  const { resourceKind, resourceId, workspaceId, aclNode, config } = props;
  const desktop = runtimeAdapter.platform === 'tauri' || isTauriLocalOrigin(window.location.href);
  const serverUrl = desktop ? remoteHttpServerUrl(config?.serverUrl) : config?.serverUrl;
  if (!config || serverUrl === undefined || (!resourceKind && !resourceId && !aclNode)) {
    return <WorkspaceLinkModal {...props} />;
  }
  const kind = resourceKind ?? aclNode?.resKind ?? 'workspace';
  const id = resourceId ?? aclNode?.resId ?? workspaceId;
  return <AclModal key={`${serverUrl}:${kind}:${id}`} {...props} config={config} resourceKind={kind} resourceId={id}
    linkOrigin={desktop ? new URL(serverUrl).origin : window.location.origin} />;
}

const roleLabels = { owner: '所有者', admin: '管理员', editor: '编辑者', commenter: '评论者', viewer: '查看者' };
const roleOptions = (Object.keys(roleLabels) as AclRole[]).map((value) => ({ value, label: roleLabels[value] }));

function memberName(principalId: string, displayName?: string) {
  const prefix = 'dailyos:';
  if (displayName?.trim()) return displayName.trim();
  return principalId.startsWith(prefix) ? `用户 ${principalId.slice(prefix.length, prefix.length + 8)}` : principalId;
}

function AclModal(props: ShareWorkspaceModalProps & {
  config: ShareConfig;
  resourceKind: AclResourceKind;
  resourceId: string;
  linkOrigin: string;
}) {
  const { resourceKind: kind, resourceId: id, config, workspaceId, title, onClose, linkOrigin } = props;
  const aclNode = useMemo(() => props.aclNode && normalizeAclNode(props.aclNode), [props.aclNode]);
  const { serverUrl, authToken } = config;
  const [node, setNode] = useState(aclNode);
  const [legacy, setLegacy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [principal, setPrincipal] = useState('');
  const [role, setRole] = useState<AclRole>('viewer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const workspace = kind === 'workspace';

  useEffect(() => {
    setNode(aclNode);
    setError('');
    if (aclNode) return;
    const controller = new AbortController();
    void getAclNode({ serverUrl, authToken }, kind, id, controller.signal).then((result) => {
      if (!controller.signal.aborted) setNode(result);
    }).catch((problem: unknown) => {
      if (controller.signal.aborted) return;
      const unavailable = problem instanceof CollabHttpError && [404, 405, 501].includes(problem.status);
      if (workspace && (unavailable || problem instanceof SyntaxError)) setLegacy(true);
      else setError(shareError(problem));
    });
    return () => controller.abort();
  }, [aclNode, attempt, authToken, id, kind, serverUrl, workspace]);

  const link = workspace ? `${linkOrigin}/w/${encodeURIComponent(workspaceId)}`
    : `${linkOrigin}/n/${encodeURIComponent(node?.nodeId ?? id)}`;
  const { linkInput, copyState, copyLink } = useCopyLink(link);
  if (legacy) return <WorkspaceLinkModal {...props} />;

  const entries = node?.entries ?? [];
  const permission = node?.link?.permission ?? node?.linkPermission ?? 'off';
  const status = permission === 'edit' ? '链接可编辑' : permission === 'view' ? '链接可查看'
    : entries.some((entry) => entry.role !== 'owner') ? '指定成员可见' : '仅自己可见';
  const child = node?.parentId === undefined ? !workspace : node.parentId !== null;
  const separate = child && (node?.isOverridden === true || node?.inherit === false);

  async function save(request: () => Promise<AclNodeState | void>, change: AclNodeState) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await request();
      setNode({ ...node, ...change, ...result });
      return true;
    } catch (problem) {
      setError(shareError(problem));
    } finally {
      setBusy(false);
    }
  }

  function inherit(inherit: boolean) {
    void save(() => updateAclInherit(config, kind, id, { inherit }), { inherit, isOverridden: !inherit });
  }

  async function addMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const principalId = principal.trim();
    if (!principalId) return;
    const entry = { principalId, role };
    const others = entries.filter((member) => member.principalId !== principalId);
    if (await save(() => upsertAclEntry(config, kind, id, entry), { entries: [...others, entry] })) setPrincipal('');
  }

  return <Dialog title={workspace ? '分享工作区' : '分享资源'} subtitle={title} className="share-workspace-dialog"
    onClose={() => { if (!busy) onClose(); }}>
    <div className="share-workspace-content share-acl">
      {node ? <>
        <div className="share-acl-summary share-workspace-link-row">
          <LiquidPillButton size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {status}<ChevronDown size={13} aria-hidden="true" />
          </LiquidPillButton>
          <input className="ink-glass-input" aria-label="永久链接" ref={linkInput} value={link} readOnly
            onFocus={(event) => event.currentTarget.select()} />
          <LiquidPillButton size="sm" variant="prominent" onClick={() => void copyLink()} aria-live="polite">
            {copyState === 'copied' ? <><Check size={14} aria-hidden="true" />已复制</>
              : <><Clipboard size={14} aria-hidden="true" />复制链接</>}
          </LiquidPillButton>
        </div>
        {copyState === 'select' && <p className="apple-row-desc" role="status">已选中链接，请使用系统复制快捷键。</p>}
        {separate && <p className="apple-row-desc share-acl-override">已单独设置 · <button type="button"
          disabled={busy} onClick={() => inherit(true)}>恢复继承上级</button></p>}
        {expanded && <fieldset className="share-acl-options" disabled={busy}>
          <ShareSegments<LinkPermission> label="链接权限" className="share-acl-permissions" value={permission}
            options={[{ value: 'off', label: '关闭' }, { value: 'view', label: '仅查看' }, { value: 'edit', label: '可编辑' }]}
            onChange={(value) => {
              if (value !== permission) void save(() => updatePermanentLink(config, kind, id, { permission: value }),
                { link: { permission: value }, linkPermission: value });
            }} />
          <LiquidPillButton size="sm" variant="ghost" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
            高级<ChevronDown size={13} aria-hidden="true" />
          </LiquidPillButton>
          {advanced && <ShareSection title="协作者">
            {child && <div className="apple-row">
              <LiquidSwitch label="继承上级权限" checked={node.inherit !== false} disabled={busy} onChange={inherit} />
            </div>}
            <ul className="share-workspace-people">
              {entries.map(({ principalId, displayName, role }) => {
                const name = memberName(principalId, displayName);
                return <li key={principalId} className="apple-row">
                  <span className="apple-row-title">{name}</span>
                  <small className="share-workspace-status">{roleLabels[role]}</small>
                  {role !== 'owner' && <LiquidPillButton size="sm" variant="danger" aria-label={`移除 ${name}`}
                    onClick={() => void save(() => deleteAclEntry(config, kind, id, principalId),
                      { entries: entries.filter((member) => member.principalId !== principalId) })}>移除</LiquidPillButton>}
                </li>;
              })}
            </ul>
            <form className="apple-row share-acl-add" onSubmit={addMember}>
              <input className="ink-glass-input" aria-label="成员 ID" placeholder="成员 ID" value={principal}
                onChange={(event) => setPrincipal(event.currentTarget.value)} />
              <LiquidSelect<AclRole> aria-label="成员角色" size="sm" align="end" value={role}
                options={roleOptions} onChange={setRole} disabled={busy} />
              <LiquidPillButton type="submit" size="sm" disabled={!principal.trim()}>添加</LiquidPillButton>
            </form>
            {workspace && <div className="apple-row">
              <LiquidPillButton size="sm" onClick={() => setLegacy(true)}>管理临时分享链接</LiquidPillButton>
            </div>}
          </ShareSection>}
        </fieldset>}
      </> : !error && <p role="status">正在读取分享设置…</p>}
      {error && <p className="share-workspace-error" role="alert">{error}
        {!node && <LiquidPillButton size="sm" onClick={() => setAttempt(attempt + 1)}>重试</LiquidPillButton>}
      </p>}
    </div>
  </Dialog>;
}

function useCopyLink(link: string) {
  const [copyNotice, setCopyNotice] = useState<{ link: string; state: 'copied' | 'select' }>();
  const linkInput = useRef<HTMLInputElement>(null);
  const copyState = copyNotice?.link === link ? copyNotice.state : undefined;

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      if (linkInput.current?.value === link) setCopyNotice({ link, state: 'copied' });
    } catch {
      const input = linkInput.current;
      if (!input || input.value !== link) return;
      input.focus();
      input.select();
      setCopyNotice({ link, state: 'select' });
    }
  }

  return { linkInput, copyState, copyLink };
}

function WorkspaceLinkModal({ workspaceId, title, config, onClose, onCloudAuth, onSync }: ShareWorkspaceModalProps) {
  const share = useCollabStore((state) => state.activeShareByWorkspace[workspaceId]);
  const setActiveShare = useCollabStore((state) => state.setActiveShare);
  const [loadFailure, setLoadFailure] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [backupSaved, setBackupSaved] = useState(false);
  const [syncTimedOut, setSyncTimedOut] = useState(false);
  const desktop = runtimeAdapter.platform === 'tauri' || isTauriLocalOrigin(window.location.href);
  const serverUrl = desktop ? remoteHttpServerUrl(config?.serverUrl) : config?.serverUrl;
  const authToken = config?.authToken;
  const token = useSyncExternalStore(subscribeShareTokenChanges, () => share ? readShareToken(share.id) : null);

  useEffect(() => {
    if (share !== undefined || serverUrl === undefined) return;
    const controller = new AbortController();
    void getWorkspaceShare({ serverUrl, authToken }, workspaceId, controller.signal).then(({ share: active }) => {
      if (!controller.signal.aborted && useCollabStore.getState().activeShareByWorkspace[workspaceId] === undefined) {
        setActiveShare(workspaceId, active);
      }
    }).catch((problem: unknown) => {
      if (!controller.signal.aborted) setLoadFailure(shareError(problem));
    });
    return () => controller.abort();
  }, [authToken, loadAttempt, serverUrl, setActiveShare, share, workspaceId]);

  function issueLink({ share: updated, token }: { share: ShareSummary; token: string }) {
    cacheShareToken(updated.id, token);
    setActiveShare(workspaceId, updated);
  }

  return <Dialog title="分享工作区" subtitle={title} className="share-workspace-dialog"
    onClose={() => { if (!busy) onClose(); }}>
    {!config || serverUrl === undefined ? <div className="share-workspace-empty">
      <p>启用云同步并连接服务器后，即可分享工作区。</p>
      {onCloudAuth && <LiquidPillButton variant="subtle" onClick={onCloudAuth}>设置云同步</LiquidPillButton>}
    </div> : share === undefined ? <div className="share-workspace-empty" role={loadFailure ? 'alert' : 'status'}>
      <p>{loadFailure || '正在读取分享设置…'}</p>
      {loadFailure && <LiquidPillButton variant="subtle" onClick={() => {
        setLoadFailure('');
        setLoadAttempt((attempt) => attempt + 1);
      }}>重试</LiquidPillButton>}
    </div> : <ShareSettings key={share?.id ?? 'new'} share={share} token={token} config={config} workspaceId={workspaceId}
      linkOrigin={desktop ? new URL(serverUrl).origin : window.location.origin}
      busy={busy} setBusy={setBusy} backupSaved={backupSaved} onSync={onSync} syncTimedOut={syncTimedOut} onSyncNotice={setSyncTimedOut}
      onBackup={() => setBackupSaved(true)} onLink={issueLink} onShare={(updated) => setActiveShare(workspaceId, updated)}
      onRevoke={(shareId) => {
        cacheShareToken(shareId, null);
        setBackupSaved(false);
        setSyncTimedOut(false);
        setActiveShare(workspaceId, null);
      }} />}
  </Dialog>;
}

function ShareSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return <section className="share-workspace-section">
    <h3 className="apple-group-caption">{title}</h3>
    <div className="apple-inset-card">{children}</div>
  </section>;
}

function ShareSegments<T>({ label, className, options, value, onChange }: {
  label: string;
  className: string;
  options: readonly { value: T; label: ReactNode; ariaLabel?: string; expandable?: boolean }[];
  value: T;
  onChange(value: T): void;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef({ options, onChange });
  selectRef.current = { options, onChange };

  useEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const lens = mountSpringLens(group, {
      lensSelector: ':scope > .lg-segmented-lens',
      activeSelector: '[aria-pressed="true"]',
      onDragSelect: (item) => {
        const { options, onChange } = selectRef.current;
        const option = options[Number(item.dataset.optionIndex)];
        if (option) onChange(option.value);
      },
    });
    return () => lens?.destroy();
  }, []);

  return <div ref={groupRef} className={`lg-segmented is-compact is-stretch share-workspace-segments ${className}`} role="group" aria-label={label}>
    <span className="lg-sel-lens lg-segmented-lens" aria-hidden="true" />
    {options.map((option, index) => <button key={String(option.value)} type="button" data-option-index={index}
      aria-label={option.ariaLabel} aria-pressed={value === option.value} aria-expanded={option.expandable ? value === option.value : undefined}
      onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}

function ShareSettings({ share, token, config, linkOrigin, workspaceId, busy, setBusy, backupSaved, onBackup, onSync, syncTimedOut, onSyncNotice, onLink, onShare, onRevoke }: {
  share: ShareSummary | null;
  token: string | null;
  config: ShareConfig;
  linkOrigin: string;
  workspaceId: string;
  busy: boolean;
  setBusy(busy: boolean): void;
  backupSaved: boolean;
  onBackup(): void;
  onSync?: SyncBeforeShare;
  syncTimedOut: boolean;
  onSyncNotice(timedOut: boolean): void;
  onLink(result: { share: ShareSummary; token: string }): void;
  onShare(share: ShareSummary): void;
  onRevoke(shareId: string): void;
}) {
  const [permissionChoice, setPermission] = useState<ShareSummary['permission']>();
  const [ocrChoice, setAllowMathOcr] = useState<boolean>();
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [expiryChoice, setExpiry] = useState<ExpirySetting>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [error, setError] = useState('');
  const running = useRef(false);
  const customExpiryId = useId();
  const passwordId = useId();
  const mathOcrId = useId();
  const permission = permissionChoice ?? share?.permission ?? 'view';
  const allowMathOcr = ocrChoice ?? share?.allowMathOcr ?? false;
  const savedExpiry = savedExpirySetting(share);
  const selectedExpiry = expiryChoice === undefined ? savedExpiry : expiryChoice;
  const custom = selectedExpiry !== null && typeof selectedExpiry === 'object' ? selectedExpiry : null;
  const customHours = custom ? Number(custom.duration) * (custom.unit === 'days' ? hoursPerDay : 1) : 0;
  const invalidExpiry = custom !== null && (!Number.isFinite(customHours) || customHours < 1 || customHours > maxExpiryHours);
  const proposedHours = selectedExpiry === null || typeof selectedExpiry === 'number' ? selectedExpiry : customHours;
  const expiresInHours = share && expiryChoice === undefined ? undefined : proposedHours;
  const preview = share?.expiresAt != null && expiryChoice === undefined
    ? share.expiresAt * 1000 : Date.now() + customHours * secondsPerHour * 1000;
  const link = token ? `${linkOrigin}/s/${token}` : '';
  const { linkInput, copyState, copyLink } = useCopyLink(link);
  const expiry = share?.expiresAt == null ? '永久' : new Date(share.expiresAt * 1000).toLocaleString('zh-CN');
  const changed = !share || permission !== share.permission || allowMathOcr !== share.allowMathOcr
    || password !== '' || clearPassword || expiryChoice !== undefined;

  async function perform(work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try { await work(); }
    catch (problem) {
      onSyncNotice(false);
      setError(shareError(problem));
    }
    finally {
      running.current = false;
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!changed || confirmation || invalidExpiry) return;
    void perform(async () => {
      onSyncNotice(false);
      const needsSafety = permission === 'edit' && share?.permission !== 'edit';
      if (!share || needsSafety) {
        if (!onSync) throw new Error('请先启用云同步，再开启分享。');
        const result = await onSync(workspaceId);
        if (result?.timedOut) onSyncNotice(true);
      }
      if (needsSafety) {
        await captureWorkspaceSnapshot(workspaceId, 'safety', safetyLabel);
        onBackup();
      }
      if (!share) {
        onLink(await createWorkspaceShare(config, {
          workspaceId, permission, allowMathOcr, expiresInHours,
          ...(password ? { password } : {}),
        }));
        return;
      }
      const result = await updateWorkspaceShare(config, share.id, {
        ...(permission !== share.permission ? { permission } : {}),
        ...(allowMathOcr !== share.allowMathOcr ? { allowMathOcr } : {}),
        ...(password ? { password } : clearPassword ? { clearPassword: true } : {}),
        ...(expiresInHours === null ? { clearExpiry: true } : expiresInHours === undefined ? {} : { expiresInHours }),
      });
      setPermission(undefined);
      setAllowMathOcr(undefined);
      setPassword('');
      setClearPassword(false);
      setExpiry(undefined);
      onShare(result.share);
    });
  }

  function confirmAction() {
    if (!share || !confirmation) return;
    void perform(async () => {
      if (confirmation === 'rotate') {
        onLink(await rotateWorkspaceShare(config, share.id));
      } else {
        await revokeWorkspaceShare(config, share.id);
        onRevoke(share.id);
      }
      setConfirmation(undefined);
    });
  }

  return <div className="share-workspace-content">
    <form onSubmit={save} className="share-workspace-form" autoComplete="off" noValidate>
      <fieldset disabled={busy}>
        <ShareSection title="链接权限">
          <div className="apple-row">
            <ShareSegments<ShareSummary['permission']> label="链接权限" className="share-workspace-permissions" value={permission} onChange={setPermission}
              options={[
                { value: 'view', ariaLabel: '仅查看', label: <><span className="sr-only">👀 </span><Eye size={14} strokeWidth={1.5} aria-hidden="true" />仅查看</> },
                { value: 'edit', ariaLabel: '多人实时协作编辑', label: <><span className="sr-only">✏️ </span><Pencil size={14} strokeWidth={1.5} aria-hidden="true" />多人实时协作编辑</> },
              ]} />
          </div>
          <div className="apple-row">
            <label className="apple-row-title share-workspace-switch-label" htmlFor={mathOcrId}>允许协作者使用公式识别与求值（限频 20次/分）</label>
            <LiquidSwitch id={mathOcrId} checked={allowMathOcr} disabled={busy} onChange={setAllowMathOcr} />
          </div>
        </ShareSection>
        <ShareSection title={<>
          <label htmlFor={passwordId}>房间密码</label>
          <small className="share-workspace-status"><LockKeyhole size={12} strokeWidth={1.5} aria-hidden="true" />{share?.hasPassword ? '已锁定' : '选填'}</small>
        </>}>
          <div className="apple-row share-workspace-input-row">
            <input id={passwordId} className="ink-glass-input" name="room-password" type="password" value={password}
              disabled={clearPassword} autoComplete="new-password"
              placeholder={share?.hasPassword ? '输入新密码以更换' : '设置访问密码'}
              onChange={(event) => setPassword(event.currentTarget.value)} />
            {share?.hasPassword && <LiquidPillButton variant="subtle" size="sm" onClick={() => {
              setPassword('');
              setClearPassword(!clearPassword);
            }}>{clearPassword ? '保留当前密码' : '清除密码'}</LiquidPillButton>}
          </div>
          {clearPassword && <div className="apple-row"><p className="apple-row-desc">保存后，持有分享链接的人可以直接进入。</p></div>}
        </ShareSection>
        <ShareSection title="有效期">
          {share && <div className="apple-row share-workspace-current-expiry">
            <span className="apple-row-title">当前有效期 {expiry}</span>
            {expiryChoice !== undefined && <LiquidPillButton variant="subtle" size="sm"
              onClick={() => setExpiry(undefined)}>保留当前期限</LiquidPillButton>}
          </div>}
          <div className="apple-row">
            <ShareSegments<ExpiryOption> label="有效期预设" className="share-workspace-expiry"
              value={selectedExpiry === null || typeof selectedExpiry === 'number' ? selectedExpiry : 'custom'}
              options={expiryOptions.map(({ hours, label }) => ({ value: hours, label, expandable: hours === 'custom' }))}
              onChange={(hours) => {
                if (hours !== 'custom') setExpiry(hours);
                else setExpiry(custom ?? customExpiry(typeof selectedExpiry === 'number' ? selectedExpiry : defaultExpiryHours));
              }} />
          </div>
          {custom && <div className="apple-row share-workspace-custom-expiry">
            <div className="share-workspace-custom-expiry-row">
              <input className="ink-glass-input" aria-label="自定义有效期" aria-invalid={invalidExpiry} aria-describedby={customExpiryId}
                name="custom-expiry" type="number" step="any" min={custom.unit === 'days' ? 1 / hoursPerDay : 1}
                max={custom.unit === 'days' ? maxExpiryHours / hoursPerDay : maxExpiryHours}
                value={custom.duration} onChange={(event) => setExpiry({ ...custom, duration: event.currentTarget.value })} />
              <ShareSegments<CustomExpiry['unit']> label="有效期单位" className="share-workspace-expiry-units" value={custom.unit}
                options={[{ value: 'hours', label: '小时' }, { value: 'days', label: '天' }]}
                onChange={(unit) => { if (custom.unit !== unit) setExpiry({ ...custom, unit }); }} />
            </div>
            <p id={customExpiryId} className={invalidExpiry ? 'apple-row-desc share-workspace-expiry-invalid' : 'apple-row-desc'} aria-live="polite">
              {invalidExpiry ? '请输入 1 小时至 365 天的有效期。' : `预计到期：${new Date(preview).toLocaleString('zh-CN')}`}
            </p>
          </div>}
        </ShareSection>
        <div className="share-workspace-form-actions">
          <LiquidPillButton type="submit" variant="prominent" disabled={busy || !changed || !!confirmation || invalidExpiry}>
            <Share2 size={15} strokeWidth={1.5} aria-hidden="true" />{busy && !confirmation ? '正在保存…' : share ? '保存设置' : '创建分享'}
          </LiquidPillButton>
        </div>
      </fieldset>
    </form>
    {syncTimedOut && <p className="apple-row-desc" role="status">后台仍在同步，已优先生成分享链接</p>}
    {backupSaved && <p className="share-workspace-backup" role="status"><ShieldCheck size={16} strokeWidth={1.5} aria-hidden="true" />已自动在时光机保存「{safetyLabel}」快照</p>}
    {error && <p className="share-workspace-error" role="alert">{error}</p>}
    {share && <>
      <ShareSection title={<><Link2 size={14} strokeWidth={1.5} aria-hidden="true" />公开链接</>}>
        {link ? <div className="apple-row share-workspace-input-row share-workspace-link-row">
          <input ref={linkInput} className="ink-glass-input" aria-label="公开链接" type="text" value={link} spellCheck={false} readOnly
            onFocus={(event) => event.currentTarget.select()} />
          <LiquidPillButton variant="subtle" onClick={() => void copyLink()} disabled={busy}>
            {copyState === 'copied' ? <><Check size={15} strokeWidth={1.5} aria-hidden="true" />已复制</> : <><Clipboard size={15} strokeWidth={1.5} aria-hidden="true" />复制链接</>}
          </LiquidPillButton>
        </div> : <div className="apple-row"><p className="apple-row-desc">服务器仅保存链接的加密哈希。此浏览器会话中没有原链接，可以重置链接生成新的访问地址。</p></div>}
        {copyState === 'select' && <div className="apple-row"><p className="apple-row-desc" role="status">已选中链接，请使用系统复制快捷键。</p></div>}
        <span className="sr-only" role="status">{copyState === 'copied' && '已复制链接'}</span>
      </ShareSection>
      <ShareSection title={<><Users size={14} strokeWidth={1.5} aria-hidden="true" />在线协作者 <span className="share-workspace-status">{share.activeCount}</span></>}>
        {share.participants.length ? <ul className="share-workspace-people">{share.participants.map((participant) => <li className="apple-row" key={participant.clientId}>
          <CollaboratorInitial participant={participant} /><span className="apple-row-title">{participant.nickname}</span>
          <small className="share-workspace-status">{collaboratorRole(participant)}</small>
        </li>)}</ul> : <div className="apple-row"><p className="apple-row-desc">目前没有协作者在线。</p></div>}
      </ShareSection>
      <ShareSection title="危险操作">
        <div className="apple-row share-workspace-link-actions">
          <LiquidPillButton variant="subtle" disabled={busy} onClick={() => setConfirmation('rotate')}>
            <RotateCw size={14} strokeWidth={1.5} aria-hidden="true" />重置链接</LiquidPillButton>
          <LiquidPillButton variant="danger" disabled={busy} onClick={() => setConfirmation('revoke')}>停止分享</LiquidPillButton>
        </div>
        {confirmation && <div className="apple-row share-workspace-confirm" role="group" aria-label="确认分享操作">
          <p className="apple-row-desc">{confirmation === 'rotate' ? '重置后，原链接将失效，在线协作者会退出房间。' : '停止后，链接将失效，在线协作者会退出房间。'}</p>
          <LiquidPillButton variant="subtle" size="sm" disabled={busy} onClick={() => setConfirmation(undefined)}>取消</LiquidPillButton>
          <LiquidPillButton variant="danger" size="sm" disabled={busy} onClick={confirmAction}>
            {busy ? '正在处理…' : confirmation === 'rotate' ? '确认重置' : '确认停止'}
          </LiquidPillButton>
        </div>}
      </ShareSection>
    </>}
  </div>;
}
