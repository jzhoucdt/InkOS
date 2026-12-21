import { Eye, Presentation, X } from 'lucide-react';
import { useEffect, type CSSProperties } from 'react';
import { getCollabRoomClient, useCollabStore } from '../store/collabStore';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import type { CollabParticipant } from '../services/collabService';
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

export function CollabPresence({ workspaceId }: { workspaceId?: string }) {
  const roomWorkspaceId = useCollabStore((state) => state.workspaceId);
  const roomParticipants = useCollabStore((state) => state.participants);
  const selfClientId = useCollabStore((state) => state.selfClientId);
  const followingId = useCollabStore((state) => state.followingClientId);
  const setFollowingId = useCollabStore((state) => state.setFollowingClientId);
  const participants = roomParticipants.filter((participant) =>
    participant && typeof participant === 'object' && typeof participant.clientId === 'string');
  if ((workspaceId && roomWorkspaceId !== workspaceId) || !participants.length) return null;

  const visibleCount = participants.length > 4 ? 3 : 4;
  const overflow = participants.slice(visibleCount);

  function avatar(participant: CollabParticipant, expanded = false) {
    const { clientId, nickname = '' } = participant;
    const self = clientId === selfClientId;
    const tooltip = followingId === clientId ? `正在跟随 ${nickname} · 点击退出` : `点击跟随 ${nickname}`;
    const label = `${nickname} · ${collaboratorRole(participant)}${self ? '（你）' : ''}`;
    const contents = <>
      <CollaboratorInitial participant={participant} />
      {expanded && <span className="collab-presence-name">{label}</span>}
    </>;
    const className = expanded ? 'collab-presence-row' : 'collab-presence-avatar';
    return self
      ? <span key={clientId} className={className} title={label} data-collab-tooltip={label} role="img" aria-label={label}>{contents}</span>
      : <button key={clientId} type="button" className={className} title={tooltip} data-menu-item
        data-testid={`follow-peer-${clientId}`} data-collab-tooltip={tooltip} aria-label={`跟随 ${label}`} aria-pressed={followingId === clientId}
        onClick={() => setFollowingId(followingId === clientId ? null : clientId)}>{contents}</button>;
  }

  return <div className={workspaceId ? 'collab-presence collab-presence-owner' : 'collab-presence'}>
    <div className="collab-presence-strip" role="group" aria-label="在线协作者">
      {participants.slice(0, visibleCount).map((participant) => avatar(participant))}
      {overflow.length > 0 && <Popover label={`另外 ${overflow.length} 位在线协作者`} align="end" closeOnSelect
        triggerClassName="collab-presence-overflow" trigger={`+${overflow.length}`}>
        <div className="collab-presence-list">{overflow.map((participant) => avatar(participant, true))}</div>
      </Popover>}
      <span className="collab-live-dot collab-presence-live-dot" aria-hidden="true" />
    </div>
    <button type="button" className="collab-spotlight-button" title="召唤大家跟我看" aria-label="召唤大家跟我看"
      data-testid="spotlight-button" onClick={() => {
        if (followingId) setFollowingId(null);
        getCollabRoomClient()?.sendSpotlight();
      }}>
      <Presentation size={16} strokeWidth={1.6} aria-hidden="true" />
    </button>
  </div>;
}

// Render once outside the toolbar's separate desktop and overflow avatar strips.
export function CollabFollowStatus({ workspaceId }: { workspaceId: string }) {
  const active = useCollabStore((state) => state.workspaceId === workspaceId);
  const followed = useCollabStore((state) => state.participants.find((peer) => peer?.clientId === state.followingClientId));
  const paused = useCollabStore((state) => state.followPaused);
  const spotlight = useCollabStore((state) => state.spotlight);
  const followerCount = useCollabStore((state) => state.followers.length);
  const setFollowingId = useCollabStore((state) => state.setFollowingClientId);
  const resumeFollow = useCollabStore((state) => state.resumeFollow);
  useEffect(() => {
    if (!spotlight || !active) return;
    const timer = setTimeout(() => {
      if (useCollabStore.getState().spotlight === spotlight) useCollabStore.setState({ spotlight: null });
    }, 8000);
    return () => clearTimeout(timer);
  }, [active, spotlight]);

  if (!active || (!followed && !spotlight && !followerCount)) return null;
  const label = followed && `${paused ? '已暂停跟随' : '正在跟随'} ${followed.nickname}`;
  return <div className="collab-follow-status" aria-live="polite">
    {followed && <LiquidSurface className="collab-follow-pill" tier="control" bucket="lg-refract-pill-sm"
      data-testid="follow-pill" data-paused={paused} style={collabStyle(followed.color)}>
      <span className="collab-follow-dot" aria-hidden="true" />
      <span className="collab-follow-label" title={label}>{label}</span>
      {paused && <button type="button" data-testid="follow-resume" onClick={resumeFollow}
        title={`回到 ${followed.nickname} 视角`}>回到 <span className="collab-follow-label">{followed.nickname}</span> 视角</button>}
      <button type="button" data-testid="follow-exit" onClick={() => setFollowingId(null)} aria-label="退出跟随" title="退出跟随">
        <X size={13} strokeWidth={1.5} aria-hidden="true" /><span>退出</span>
      </button>
    </LiquidSurface>}
    {spotlight && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="collab-follow-pill"
      data-testid="spotlight-toast" style={collabStyle(spotlight.color)}>
      <span className="collab-follow-dot" aria-hidden="true" />
      <span className="collab-follow-label">{spotlight.userName} 正在演示</span>
      <button type="button" data-testid="spotlight-follow" onClick={() => setFollowingId(spotlight.clientId)}>跟随</button>
    </LiquidSurface>}
    {followerCount > 0 && <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className="collab-follow-pill collab-follower-count"
      data-testid="follower-count"><Eye size={14} aria-hidden="true" />有 {followerCount} 人正在跟随你</LiquidSurface>}
  </div>;
}
