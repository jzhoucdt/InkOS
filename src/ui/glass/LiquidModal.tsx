import { useEffect } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { LiquidSurface } from './LiquidSurface';

export interface LiquidModalProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  scrim?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function LiquidModal({ open, onClose, children, scrim = true, ariaLabel, className }: LiquidModalProps) {
  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [open, onClose]);
  if (!open) return null;
  const scrimStyle: CSSProperties = {
    position: 'fixed', inset: 0, zIndex: 1000, display: 'grid', placeItems: 'center',
    padding: 24, background: scrim ? 'var(--lg-scrim)' : 'transparent',
    opacity: 1, animation: 'lg-modal-scrim-in 180ms ease both',
  };
  const panelStyle: CSSProperties = {
    width: 'min(100%, 520px)', maxHeight: 'min(90vh, 760px)', overflow: 'auto',
    padding: 24, borderRadius: 'var(--r-modal, 22px)', animation: 'lg-modal-panel-in 220ms cubic-bezier(.22,1,.36,1) both',
  };
  return (
    <div style={scrimStyle} onMouseDown={(event) => { if (scrim && event.target === event.currentTarget) onClose(); }}>
      <style>{`@keyframes lg-modal-scrim-in { from { opacity: 0; } to { opacity: 1; } } @keyframes lg-modal-panel-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: translateY(0) scale(1); } }`}</style>
      <LiquidSurface
        tier="modal"
        bucket="lg-refract-card"
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={className}
        style={panelStyle}
      >
        {children}
      </LiquidSurface>
    </div>
  );
}
