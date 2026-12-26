import { X } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useNativeWebPaneOverlayFreeze } from '../web/nativePaneOverlayFreeze';

/** Native modal `<dialog>` with a glass sheet or a two-material surface. */
export function Dialog({ title, onClose, className = '', children, headless = false, subtitle, twoMaterial = false }: {
  title: string; onClose: () => void; className?: string; children: ReactNode;
  /** Hide the visual header (the title stays available to assistive tech). */
  headless?: boolean;
  subtitle?: ReactNode;
  twoMaterial?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useNativeWebPaneOverlayFreeze(true);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.setAttribute('open', '');
    return () => {
      if (typeof element.close === 'function') element.close();
      else element.removeAttribute('open');
    };
  }, []);

  return (
    <dialog ref={dialog} className={`ink-dialog ink-material-l3 ${twoMaterial ? 'ink-dialog-two-material' : 'lg-modal'} ${className}`} aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose();
      }}>
      {!twoMaterial && <span className="lg-refract-backdrop" data-refract-bucket="card" aria-hidden="true" />}
      {headless ? <h2 id={titleId} className="sr-only">{title}</h2> :
        <div className="ink-dialog-head flex items-center justify-between border-b border-[var(--ink-border)] px-6 py-3.5">
          <div className="min-w-0">
            <h2 id={titleId} className="font-display m-0 text-[14.5px] font-semibold text-[var(--ink-text-primary)]">{title}</h2>
            {subtitle && <div className="mt-0.5 text-[11.5px] text-[var(--ink-text-muted)]">{subtitle}</div>}
          </div>
          <button className="ink-dialog-close-btn" type="button" aria-label="关闭" title="关闭" onClick={onClose}>
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>}
      <div className="ink-dialog-body">{children}</div>
    </dialog>
  );
}
