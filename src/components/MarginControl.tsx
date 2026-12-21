import { MoveHorizontal } from 'lucide-react';
import { useI18n } from '../i18n';
import { effectiveMarginPx, MAX_PDF_MARGIN_PX } from '../pdf/margin';
import { updateReadingState } from '../store/library';
import { useInkStore } from '../store/useInkStore';
import type { InkDocument } from '../types/ink';
import { LiquidSlider } from '../ui/glass/LiquidSlider';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { Popover } from './Popover';

export function MarginControl({ document }: { document?: Pick<InkDocument, 'id' | 'readingState'> }) {
  const { t } = useI18n();
  const margin = useInkStore((state) => effectiveMarginPx(document?.readingState, state.pdfMarginPx));
  const setMargin = (marginPx: number) => {
    if (document) updateReadingState(document.id, { marginPx });
    else useInkStore.getState().setPdfMarginPx(marginPx);
  };
  const label = document ? t('margin.label') : t('margin.defaultLabel');
  const marginPresets = [
    { size: 0, label: t('margin.off') },
    { size: 120, label: t('margin.medium') },
    { size: 220, label: t('margin.wide') },
  ];

  return <Popover label={label} align="end" className="[&>.ink-popover-panel]:contents!"
    triggerClassName="lg-control flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap hover:bg-[var(--lg-control-hover)]! aria-expanded:text-[var(--accent)]!"
    trigger={<>
      <MoveHorizontal size={14} strokeWidth={1.5} aria-hidden="true" className="shrink-0" />
      <span className={document ? undefined : 'max-sm:hidden'}>{label}</span>
      {margin > 0 && <span className={`font-mono-tabular min-w-[5ch] text-right text-[10px] text-[var(--accent)] ${document ? '' : 'max-sm:hidden'}`}>{margin}px</span>}
    </>}>
    <LiquidSurface tier="control" bucket="lg-refract-pill-lg" className="ink-popover-panel ink-popover-end"
      style={{ border: '0.5px solid var(--lg-outer-border)', borderRadius: 16 }}>
      <div className="w-[224px] max-w-full">
        <p className="mt-0 mb-2.5 text-[11px] leading-snug text-[var(--ink-text-secondary)]">
          {document ? t('margin.docDesc') : t('margin.defaultDesc')}
        </p>
        <div className="grid grid-cols-3 gap-0.5 rounded-full border border-[var(--ink-hairline)] bg-[var(--lg-well-bg)] p-0.5" role="group" aria-label={t('margin.presetsAria')}>
          {marginPresets.map(({ size, label }) => <button key={size} type="button" aria-pressed={margin === size} onClick={() => setMargin(size)}
            className="font-mono-tabular rounded-full px-1 py-1.5 text-[11px] font-medium whitespace-nowrap text-[var(--ink-text-secondary)] transition-colors hover:bg-[var(--lg-well-hover)] hover:text-[var(--ink-text-primary)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)]">
            {label} {size}</button>)}
        </div>
        <div className="mt-3 flex justify-between text-[11px]">
          <span className="text-[var(--ink-text-secondary)]">{t('margin.custom')}</span>
          <span className="font-mono-tabular text-[var(--ink-text-primary)]">{margin}px</span>
        </div>
        <div className="px-2">
          <LiquidSlider min={0} max={MAX_PDF_MARGIN_PX} value={margin} ariaLabel={t('margin.widthAria')} onChange={setMargin} />
        </div>
      </div>
    </LiquidSurface>
  </Popover>;
}
