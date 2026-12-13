import { useEffect, useRef } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { mountSpringLens } from './glassEngine';

export interface LiquidNavItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}
export interface LiquidNavRailProps {
  items: LiquidNavItem[];
  activeId: string;
  onSelect: (id: string) => void;
  orientation?: 'vertical' | 'horizontal';
  variant?: 'nav' | 'tab' | 'prominent';
  ariaLabel?: string;
  className?: string;
}

export function LiquidNavRail({ items, activeId, onSelect, orientation = 'vertical', variant = 'nav', ariaLabel = 'Navigation', className }: LiquidNavRailProps) {
  const rootRef = useRef<HTMLElement>(null);
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const railStyle: CSSProperties = {
    position: 'relative', isolation: 'isolate', display: 'flex',
    flexDirection: orientation === 'vertical' ? 'column' : 'row', gap: 4,
    padding: 4, borderRadius: 18, background: 'var(--lg-track-bg)',
  };
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const lens = mountSpringLens(root, { lensSelector: ':scope > .lg-sel-lens', activeSelector: '[data-active="true"]', itemSelector: 'button:not(:disabled)', axis: orientation === 'vertical' ? 'y' : 'x' });
    return () => lens?.destroy();
  }, [orientation]);
  return (
    <nav
      ref={rootRef}
      className={['lg-nav-rail', `is-${orientation}`, `is-${variant}`, className].filter(Boolean).join(' ')}
      aria-label={ariaLabel}
      role="tablist"
      aria-orientation={orientation}
      style={railStyle}
    >
      <span className={`lg-sel-lens lg-sel-lens-${variant}`} aria-hidden="true" />
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          disabled={item.disabled}
          aria-selected={activeId === item.id}
          aria-current={activeId === item.id ? 'page' : undefined}
          data-active={activeId === item.id ? 'true' : 'false'}
          style={{ position: 'relative', zIndex: 2, display: 'inline-flex', alignItems: 'center', gap: 9, border: 0, background: 'transparent', color: 'var(--ink-text-primary)', padding: '9px 12px', textAlign: 'start', cursor: item.disabled ? 'default' : 'pointer' }}
          onClick={() => selectRef.current(item.id)}
        >
          {item.icon && <span className="lg-nav-icon">{item.icon}</span>}
          <span className="lg-nav-label">{item.label}</span>
          {item.badge != null && <span className="lg-nav-badge">{item.badge}</span>}
        </button>
      ))}
    </nav>
  );
}
