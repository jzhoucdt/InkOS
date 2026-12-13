import { useMemo, useState } from 'react';
import { getOpticalTier, getRefractScales, setOpticalTier } from './glassEngine';
import { LiquidPillButton } from './LiquidPillButton';
import { LiquidNavRail } from './LiquidNavRail';
import { LiquidSegmented } from './LiquidSegmented';
import { LiquidSlider } from './LiquidSlider';
import { LiquidSurface } from './LiquidSurface';
import { LiquidSwitch } from './LiquidSwitch';
import { GlassIcon } from './icons';
import type { OpticalTier } from './glassEngine';

type LabTheme = 'paper' | 'blackboard';

const cardStyle: React.CSSProperties = {
  padding: 20, borderRadius: 20, background: 'var(--lg-surface-bg)',
  border: '0.5px solid var(--lg-outer-border)', boxShadow: 'var(--lg-shadow-md)',
};
const sectionTitle: React.CSSProperties = { margin: '0 0 16px', fontSize: 14, fontWeight: 650, letterSpacing: '.01em' };

export function GlassLabPage() {
  const query = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const [theme, setTheme] = useState<LabTheme>(query?.get('theme') === 'dark' || query?.get('theme') === 'blackboard' ? 'blackboard' : 'paper');
  const [tier, setTier] = useState<OpticalTier>(getOpticalTier());
  const [segment, setSegment] = useState('paper');
  const [enabled, setEnabled] = useState(true);
  const [amount, setAmount] = useState(58);
  const [nav, setNav] = useState('library');
  const scales = useMemo(() => getRefractScales(), []);
  const dark = theme === 'blackboard';
  const bg = dark ? '#171C19' : '#F8F7F0';
  const ink = dark ? '#E8E5D9' : '#26333A';
  const surface: React.CSSProperties = {
    minHeight: '100vh', position: 'relative', overflow: 'hidden', isolation: 'isolate',
    padding: '24px clamp(16px, 3vw, 44px) 48px', color: ink, backgroundColor: bg,
    backgroundImage: dark
      ? 'radial-gradient(circle at 1px 1px, rgba(230,235,220,.18) 1px, transparent 1.2px)'
      : 'linear-gradient(rgba(185,203,216,.75) 1px, transparent 1px), linear-gradient(90deg, rgba(185,203,216,.75) 1px, transparent 1px)',
    backgroundSize: dark ? '22px 22px' : '24px 24px',
    fontFamily: 'Inter, system-ui, sans-serif',
  };
  const panel: React.CSSProperties = { ...cardStyle, position: 'relative', zIndex: 1, minWidth: 0 };
  return (
    <main style={surface} data-glass-tone={dark ? 'dark' : undefined}>
      <svg aria-hidden="true" viewBox="0 0 1440 920" preserveAspectRatio="none" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', zIndex: 0, pointerEvents: 'none' }}>
        {dark ? <>
          <path d="M-40 350 C180 180 280 560 490 365 S790 160 1010 390 S1280 520 1500 290" fill="none" stroke="#F1EBDD" strokeWidth="3" opacity=".78" />
          <path d="M20 700 C230 570 310 840 540 670 S850 520 1040 740 S1300 820 1480 650" fill="none" stroke="#8ED8D0" strokeWidth="4" opacity=".8" />
          <path d="M180 120 L280 155 L230 250 Z M1020 130 L1090 225 L970 210 Z" fill="none" stroke="#E7D37B" strokeWidth="3" opacity=".9" />
          <circle cx="760" cy="230" r="56" fill="none" stroke="#E7AFC8" strokeWidth="3" />
        </> : <>
          <path d="M-40 330 C180 170 300 520 510 340 S790 165 1000 365 S1280 505 1500 280" fill="none" stroke="#E75480" strokeWidth="4" />
          <path d="M-30 650 C190 500 310 820 540 640 S840 500 1040 710 S1290 790 1480 610" fill="none" stroke="#198E9B" strokeWidth="4" />
          <path d="M120 170 C300 90 360 270 520 190 S780 100 900 225" fill="none" stroke="#E5A12C" strokeWidth="3" />
          <circle cx="1090" cy="250" r="68" fill="none" stroke="#7259BB" strokeWidth="4" />
        </>}
      </svg>
      <header style={{ position: 'relative', zIndex: 2, display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginBottom: 22 }}>
        <div><div style={{ fontSize: 11, letterSpacing: '.16em', textTransform: 'uppercase', opacity: .68 }}>InkOS · Optical review</div><h1 style={{ margin: '5px 0 0', fontSize: 26, fontWeight: 650 }}>Liquid Glass Lab</h1></div>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <LiquidSegmented<LabTheme> ariaLabel="Background theme" value={theme} onChange={setTheme} options={[{ value: 'paper', label: 'Grid paper' }, { value: 'blackboard', label: 'Blackboard' }]} />
          <LiquidSegmented<OpticalTier> ariaLabel="Optical tier" value={tier} onChange={(value) => { setTier(value); setOpticalTier(value); }} options={[{ value: 'full', label: 'Full' }, { value: 'specular', label: 'Specular' }, { value: 'satin', label: 'Satin' }]} />
        </div>
      </header>

      <section style={{ ...panel, marginBottom: 18, padding: '12px 18px' }} aria-label="Refraction scales">
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', fontFamily: 'var(--font-mono, monospace)', fontSize: 11 }}>
          {Object.entries(scales).map(([id, scale]) => <span key={id} style={{ whiteSpace: 'nowrap' }}>{id.replace('lg-refract-', '')} <strong>{scale.toFixed(2)}</strong></span>)}
        </div>
      </section>

      <div style={{ position: 'relative', zIndex: 1, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 270px), 1fr))', gap: 16 }}>
        <section style={panel}><h2 style={sectionTitle}>Switch · resting and liquid</h2><div style={{ display: 'flex', gap: 26, alignItems: 'center' }}><LiquidSwitch checked={enabled} onChange={setEnabled} label="Resting" ariaLabel="Resting switch" /><LiquidSwitch checked={enabled} onChange={setEnabled} forceDropletOpen label="Open droplet" ariaLabel="Open droplet switch" /></div></section>
        <section style={panel}><h2 style={sectionTitle}>Slider · track and tick refraction</h2><div style={{ display: 'grid', gap: 20 }}><LiquidSlider value={amount} min={0} max={100} step={1} ticks={[0, 25, 50, 75, 100]} onChange={setAmount} ariaLabel="Resting slider" /><LiquidSlider value={amount} min={0} max={100} step={1} ticks={[0, 25, 50, 75, 100]} onChange={setAmount} forceDropletOpen accentColor={dark ? '#8ED8D0' : '#237FA8'} ariaLabel="Open droplet slider" /></div></section>
        <section style={panel}><h2 style={sectionTitle}>Segmented selection lens</h2><LiquidSegmented ariaLabel="Sample selection" value={segment} onChange={setSegment} options={[{ value: 'paper', label: 'Paper' }, { value: 'glass', label: 'Glass' }, { value: 'ink', label: 'Ink' }]} /></section>
        <section style={panel}><h2 style={sectionTitle}>Pill buttons · neutral contact shadow</h2><div style={{ display: 'flex', flexWrap: 'wrap', gap: 9 }}><LiquidPillButton variant="ghost">Ghost</LiquidPillButton><LiquidPillButton variant="subtle">Subtle</LiquidPillButton><LiquidPillButton variant="prominent">Prominent</LiquidPillButton></div></section>
        <section style={panel}><h2 style={sectionTitle}>Navigation lens</h2><LiquidNavRail ariaLabel="Vertical bookshelf" activeId={nav} onSelect={setNav} items={[{ id: 'library', label: 'Library', icon: <GlassIcon name="grid4" size={17} /> }, { id: 'notes', label: 'Notes', icon: <GlassIcon name="note" size={17} />, badge: '4' }, { id: 'recent', label: 'Recent', icon: <GlassIcon name="clock" size={17} /> }]} /><div style={{ height: 12 }} /><LiquidNavRail orientation="horizontal" variant="tab" ariaLabel="Horizontal tabs" activeId={nav} onSelect={setNav} items={[{ id: 'library', label: 'Library' }, { id: 'notes', label: 'Notes' }, { id: 'recent', label: 'Recent' }]} /></section>
        <section style={{ position: 'relative', zIndex: 1, minWidth: 0, gridColumn: 'span 2', display: 'flex', gap: 24, alignItems: 'center', justifyContent: 'space-around', flexWrap: 'wrap', padding: 12 }} aria-label="Direct optical refraction samples">
          <LiquidSurface tier="lens" bucket="lg-refract-compass" darkTone={dark} style={{ width: 264, height: 264, flex: '0 0 264px', display: 'grid', placeItems: 'center', borderRadius: '50%' }}>
            <div style={{ textAlign: 'center' }}><GlassIcon name="dial" size={34} /><div style={{ fontSize: 12, marginTop: 5, fontWeight: 600 }}>264 × 264 Watch Crystal</div></div>
          </LiquidSurface>
          <LiquidSurface tier="surface" bucket="lg-refract-card" darkTone={dark} style={{ minHeight: 164, flex: '1 1 260px', maxWidth: 340, display: 'grid', placeItems: 'center', padding: 24, borderRadius: 22 }}>
            <div style={{ textAlign: 'center' }}><div style={{ fontSize: 14, fontWeight: 650 }}>Card refraction sample</div><div style={{ fontSize: 12, opacity: 0.72, marginTop: 4 }}>Direct over strokes &amp; grid</div></div>
          </LiquidSurface>
        </section>
      </div>
    </main>
  );
}
