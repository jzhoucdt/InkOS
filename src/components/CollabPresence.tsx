import { Eye, Presentation, X } from 'lucide-react';
import { useEffect, useState, type CSSProperties } from 'react';
import { captureCurrentViewport, getCollabRoomClient, useCollabStore } from '../store/collabStore';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import type { CollabParticipant } from '../sync/collabClient';
import { Popover } from './Popover';
import './collabPresence.css';

export function collaboratorRole(participant: CollabParticipant): string {
  return participant.role === 'owner' ? '房主' : '协作者';
}

export function collabStyle(color?: string) {
  return { '--collab-color': color && /^#[\da-f]{6}$/i.test(color) ? color : 'var(--accent)' } as CSSProperties;
}

export function CollaboratorInitial({ participant }: { participant: CollabParticipant }) {
  const nickname = typeof participant?.nickname === 'string' ? participant.nickname.trim() : '';
  return <span className="collab-initial" style={collabStyle(participant?.color)} aria-hidden="true">
    {Array.from(nickname)[0]?.toLocaleUpperCase() || '·'}
  </span>;
}

export function CollaboratorAvatar({ participant, size = 28, ring }: {
  participant: CollabParticipant;
  size?: number;
  ring?: 'presenting' | 'following' | 'owner';
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [participant.avatarUrl]);
  const valid = typeof participant.avatarUrl === 'string' && /^https?:\/\//i.test(participant.avatarUrl);
  return <span className="collaborator-avatar" data-ring={ring} style={{ ...collabStyle(participant.color), width: size, height: size }}>
    {valid && !failed ? <img src={participant.avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : <CollaboratorInitial participant={participant} />}
  </span>;
}

export function CollabPresence({ workspaceId }: { workspaceId?: string }) {
  const roomWorkspaceId = useCollabStore((state) => state.workspaceId);
  const roomParticipants = useCollabStore((state) => state.participants);
  const selfClientId = useCollabStore((state) => state.selfClientId);
  const followingId = useCollabStore((state) => state.followingClientId);
  const presentationMode = useCollabStore((state) => state.presentationMode);
  const presenterClientId = useCollabStore((state) => state.presenterClientId);
  const startPresentation = useCollabStore((state) => state.startPresentation);
  const stopPresentation = useCollabStore((state) => state.stopPresentation);
  const setFollowingId = useCollabStore((state) => state.setFollowingClientId);
  const participants = roomParticipants.filter((participant) =>
    participant && typeof participant === 'object' && typeof participant.clientId === 'string');
  if ((workspaceId && roomWorkspaceId !== workspaceId) || !participants.length) return null;

  const visibleCount = participants.length > 4 ? 3 : 4;
  const overflow = participants.slice(visibleCount);
  const isPresenting = Boolean(presentationMode && presenterClientId && presenterClientId === selfClientId);

  function avatar(participant: CollabParticipant, expanded = false) {
    const { clientId, nickname = '' } = participant;
    const self = clientId === selfClientId;
    const presenting = Boolean(presentationMode && presenterClientId === clientId);
    const following = followingId === clientId;
    const ring = presenting ? 'presenting' : following ? 'following' : participant.role === 'owner' ? 'owner' : undefined;
    const statusSuffix = presenting ? ' · 正在演示' : '';
    const tooltip = following ? `正在跟随 ${nickname} · 点击退出` : `点击跟随 ${nickname}${statusSuffix}`;
    const label = `${nickname} · ${collaboratorRole(participant)}${self ? '（你）' : ''}${statusSuffix}`;
    const contents = <>
      <CollaboratorAvatar participant={participant} ring={ring} />
      {expanded && <span className="collab-presence-name">{label}</span>}
    </>;
    const className = expanded ? 'collab-presence-row' : 'collab-presence-avatar';
    return self
      ? <span key={clientId} className={className} title={label} data-collab-tooltip={label} data-presenting={presenting || undefined} role="img" aria-label={label}>{contents}</span>
      : <button key={clientId} type="button" className={className} title={tooltip} data-menu-item
        data-testid={`follow-peer-${clientId}`} data-collab-tooltip={tooltip} data-presenting={presenting || undefined}
        aria-label={`跟随 ${label}`} aria-pressed={following}
        onClick={() => setFollowingId(following ? null : clientId)}>{contents}</button>;
  }

  const presentationLabel = isPresenting ? '结束演示模式' : '召唤大家跟我看';
  return <div className={workspaceId ? 'collab-presence collab-presence-owner' : 'collab-presence'}>
    <div className="collab-presence-strip" role="group" aria-label="在线协作者">
      {participants.slice(0, visibleCount).map((participant) => avatar(participant))}
      {overflow.length > 0 && <Popover label={`另外 ${overflow.length} 位在线协作者`} align="end" closeOnSelect
        triggerClassName="collab-presence-overflow" trigger={`+${overflow.length}`}>
        <div className="collab-presence-list">{overflow.map((participant) => avatar(participant, true))}</div>
      </Popover>}
      <span className="collab-live-dot collab-presence-live-dot" aria-hidden="true" />
    </div>
    <button type="button" className="collab-spotlight-button" title={presentationLabel} aria-label={presentationLabel}
      aria-pressed={isPresenting} data-presenting={isPresenting || undefined}
      data-testid="spotlight-button" onClick={() => {
        if (followingId) setFollowingId(null);
        if (isPresenting) stopPresentation();
        else { startPresentation(); captureCurrentViewport(); getCollabRoomClient()?.sendSpotlight(); }
      }}>
      <Presentation size={16} strokeWidth={1.6} aria-hidden="true" />
    </button>
  </div>;
}

function FollowerStatusPopover({ followingPeers, freePeers }: {
  followingPeers: CollabParticipant[];
  freePeers: CollabParticipant[];
}) {
  const count = followingPeers.length;
  return <Popover label={`正在跟随：${count} 人`} align="end" triggerClassName="collab-follower-trigger"
    trigger={<span className="collab-follower-trigger-inner" data-testid="follower-count">
      <Eye size={14} aria-hidden="true" />正在跟随：{count} 人
    </span>}>
    <div className="collab-follower-popover" data-testid="follower-status-popover">
      <div className="collab-follower-section">
        <div className="collab-follower-heading">正在跟随 ({count})</div>
        {count > 0 ? followingPeers.map((peer) => <div key={peer.clientId} className="collab-follower-item">
          <CollaboratorAvatar participant={peer} size={22} ring="following" />
          <span className="collab-presence-name">{peer.nickname}</span>
          <span className="collab-follower-badge" data-state="following">跟随中</span>
        </div>) : <div className="collab-follower-empty">暂无成员跟随</div>}
      </div>
      {freePeers.length > 0 && <div className="collab-follower-section">
        <div className="collab-follower-heading">自由浏览 ({freePeers.length})</div>
        {freePeers.map((peer) => <div key={peer.clientId} className="collab-follower-item">
          <CollaboratorAvatar participant={peer} size={22} />
          <span className="collab-presence-name">{peer.nickname}</span>
          <span className="collab-follower-badge" data-state="free">自由浏览</span>
        </div>)}
      </div>}
    </div>
  </Popover>;
}

// Render once outside the toolbar's separate desktop and overflow avatar strips.
export function CollabFollowStatus({ workspaceId }: { workspaceId: string }) {
  const active = useCollabStore((state) => state.workspaceId === workspaceId);
  const participants = useCollabStore((state) => state.participants);
  const selfClientId = useCollabStore((state) => state.selfClientId);
  const followed = useCollabStore((state) => state.participants.find((peer) => peer?.clientId === state.followingClientId));
  const paused = useCollabStore((state) => state.followPaused);
  const spotlight = useCollabStore((state) => state.spotlight);
  const followers = useCollabStore((state) => state.followers);
  const followStatesByClient = useCollabStore((state) => state.followStatesByClient);
  const presentationMode = useCollabStore((state) => state.presentationMode);
  const presenterClientId = useCollabStore((state) => state.presenterClientId);
  const presentationDetached = useCollabStore((state) => state.presentationDetached);
  const setFollowingId = useCollabStore((state) => state.setFollowingClientId);
  const resumeFollow = useCollabStore((state) => state.resumeFollow);
  const stopPresentation = useCollabStore((state) => state.stopPresentation);
  const detachPresentation = useCollabStore((state) => state.detachPresentation);
  const rejoinPresentation = useCollabStore((state) => state.rejoinPresentation);
  useEffect(() => {
    if (!spotlight || !active) return;
    const timer = setTimeout(() => {
      if (useCollabStore.getState().spotlight === spotlight) useCollabStore.setState({ spotlight: null });
    }, 8000);
    return () => clearTimeout(timer);
  }, [active, spotlight]);

  const isSelfPresenting = Boolean(presentationMode && presenterClientId && presenterClientId === selfClientId);
  const presenter = presentationMode && presenterClientId
    ? participants.find((peer) => peer?.clientId === presenterClientId) : undefined;
  const isGuestInPresentation = Boolean(presentationMode && presenter && presenter.clientId !== selfClientId);
  const followerSet = new Set(followers);
  const otherPeers = participants.filter((peer) => peer && typeof peer.clientId === 'string' && peer.clientId !== selfClientId);
  const followingPeers = otherPeers.filter((peer) =>
    followerSet.has(peer.clientId) || (selfClientId && followStatesByClient[peer.clientId] === selfClientId));
  const followingIds = new Set(followingPeers.map((peer) => peer.clientId));
  const freePeers = otherPeers.filter((peer) => !followingIds.has(peer.clientId));
  const followerCount = Math.max(followers.length, followingPeers.length);

  if (!active || (!followed && !spotlight && !followerCount && !isSelfPresenting && !isGuestInPresentation)) return null;

  const presenterTitle = presenter?.role === 'owner' ? '房主' : (presenter?.nickname ?? '演示者');
  const showNormalFollow = Boolean(followed && !isGuestInPresentation);
  const label = followed && `${paused ? '已暂停跟随' : '正在跟随'} ${followed.nickname}`;

  return <div className="collab-follow-status" aria-live="polite">
    {isGuestInPresentation && presenter && <LiquidSurface className="collab-follow-pill collab-presentation-pill" tier="control" bucket="lg-refract-pill-sm"
      data-testid="presentation-pill" data-detached={presentationDetached} style={collabStyle(presenter.color)}>
      <CollaboratorAvatar participant={presenter} size={20} ring="presenting" />
      <span className="collab-follow-label">
        {presentationDetached ? `${presenterTitle}正在演示 · 自由浏览中` : `${presenterTitle}正在演示 · 视角已同步`}
      </span>
      {presentationDetached
        ? <button type="button" data-testid="presentation-rejoin" onClick={rejoinPresentation}>回到演示</button>
        : <button type="button" data-testid="presentation-detach" onClick={detachPresentation}>暂时自由浏览</button>}
    </LiquidSurface>}
    {showNormalFollow && followed && <LiquidSurface className="collab-follow-pill" tier="control" bucket="lg-refract-pill-sm"
      data-testid="follow-pill" data-paused={paused} style={collabStyle(followed.color)}>
      <CollaboratorAvatar participant={followed} size={20} ring="following" />
      <span className="collab-follow-label" title={label}>{label}</span>
      {paused && <button type="button" data-testid="follow-resume" onClick={resumeFollow}
        title={`回到 ${followed.nickname} 视角`}>回到 <span className="collab-follow-label">{followed.nickname}</span> 视角</button>}
      <button type="button" data-testid="follow-exit" onClick={() => setFollowingId(null)} aria-label="退出跟随" title="退出跟随">
        <X size={13} strokeWidth={1.5} aria-hidden="true" /><span>退出</span>
      </button>
    </LiquidSurface>}
    {spotlight && !isGuestInPresentation && !isSelfPresenting && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="collab-follow-pill"
      data-testid="spotlight-toast" style={collabStyle(spotlight.color)}>
      <span className="collab-follow-dot" aria-hidden="true" />
      <span className="collab-follow-label">{spotlight.userName} 正在演示</span>
      <button type="button" data-testid="spotlight-follow" onClick={() => setFollowingId(spotlight.clientId)}>跟随</button>
    </LiquidSurface>}
    {isSelfPresenting && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="collab-follow-pill collab-presenting-host"
      data-testid="presenting-host-pill">
      <span className="collab-live-dot" aria-hidden="true" />
      <span className="collab-follow-label">演示模式中</span>
      <FollowerStatusPopover followingPeers={followingPeers} freePeers={freePeers} />
      <button type="button" data-testid="presentation-stop" onClick={stopPresentation}>结束演示</button>
    </LiquidSurface>}
    {!isSelfPresenting && followerCount > 0 && <LiquidSurface tier="control" bucket="lg-refract-pill-sm"
      className="collab-follow-pill collab-follower-count">
      <FollowerStatusPopover followingPeers={followingPeers} freePeers={freePeers} />
    </LiquidSurface>}
  </div>;
}
