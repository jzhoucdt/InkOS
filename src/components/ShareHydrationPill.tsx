import { Check, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useCollabStore } from '../store/collabStore';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import './shareHydrationPill.css';

export function ShareHydrationPill() {
  const hydration = useCollabStore((state) => state.hydration);
  const [visible, setVisible] = useState(false);
  const [fading, setFading] = useState(false);

  useEffect(() => {
    if (hydration.phase === 'idle' || hydration.phase === 'loading') {
      setVisible(false);
      setFading(false);
      return;
    }
    setVisible(true);
    setFading(false);
    if (hydration.phase !== 'synced') return;
    const fade = window.setTimeout(() => setFading(true), 1600);
    const remove = window.setTimeout(() => setVisible(false), 1840);
    return () => { window.clearTimeout(fade); window.clearTimeout(remove); };
  }, [hydration.phase]);

  if (!visible || hydration.phase === 'idle' || hydration.phase === 'loading') return null;
  const synced = hydration.phase === 'synced';
  const percent = Math.max(0, Math.min(100, Math.round(hydration.percent)));
  return <LiquidSurface tier="control" bucket="lg-refract-pill-sm" className={`share-hydration-pill${synced ? ' is-synced' : ''}${fading ? ' is-fading' : ''}`}
    role="status" aria-live="polite" aria-label={synced ? '已同步' : `正在同步画布 · ${percent}%`}>
    <span className="share-hydration-icon" aria-hidden="true">
      {synced ? <Check size={14} strokeWidth={2} /> : <LoaderCircle size={14} strokeWidth={1.7} />}
    </span>
    <span className="share-hydration-label">{synced ? '已同步' : `正在同步画布 · ${percent}%`}</span>
    {!synced && <span className="share-hydration-track" aria-hidden="true">
      <span style={{ width: `${percent}%` }} />
    </span>}
  </LiquidSurface>;
}
