import { useRef } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { useNativeDialogFocus } from './useNativeDialogFocus';

export interface LiquidModalProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  scrim?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  className?: string;
}

export function LiquidModal({ open, onClose, children, scrim = true, ariaLabel, ariaLabelledBy, className }: LiquidModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useNativeDialogFocus(dialogRef, { open, onFallbackEscape: onClose });

  if (!open) return null;

  const dialogStyle: CSSProperties = {
    width: 'min(calc(100% - 48px), 520px)',
    maxHeight: 'min(90vh, 760px)',
    margin: 'auto',
    overflow: 'auto',
    padding: 24,
    borderRadius: 'var(--r-modal, 22px)',
    animation: 'lg-modal-panel-in 220ms cubic-bezier(.22,1,.36,1) both',
  };

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className={['lg-modal', 'lg-native-modal', className].filter(Boolean).join(' ')}
      data-scrim={scrim ? 'true' : 'false'}
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      style={dialogStyle}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (!scrim || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left
          || event.clientX > rect.right
          || event.clientY < rect.top
          || event.clientY > rect.bottom
        ) {
          onClose();
        }
      }}
    >
      <style>{`
        @keyframes lg-modal-scrim-in { from { opacity: 0; } to { opacity: 1; } }
        @keyframes lg-modal-panel-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
        dialog.lg-native-modal::backdrop { background: var(--lg-scrim); animation: lg-modal-scrim-in 180ms ease both; }
        dialog.lg-native-modal[data-scrim="false"]::backdrop { background: transparent; }
      `}</style>
      <span className="lg-refract-backdrop" data-refract-bucket="card" aria-hidden="true" />
      {children}
    </dialog>
  );
}
