import { Check, ChevronRight, FilePenLine, PanelsTopLeft } from 'lucide-react';
import { useState } from 'react';
import type { StudyWorkspaceConfig } from '../types/ink';
import { LiquidSurface } from '../ui/glass';
import { Dialog } from './Dialog';

export type PdfImportMode = NonNullable<StudyWorkspaceConfig['mode']>;
const modeKey = 'inkos.shelf.pdfImportMode';

export function rememberedPdfMode(): PdfImportMode | undefined {
  try {
    const value = localStorage.getItem(modeKey);
    if (value === 'workspace' || value === 'quick-pdf') return value;
  } catch { /* Private browsing may block storage. */ }
}

export function savePdfMode(mode?: PdfImportMode): boolean {
  try {
    if (mode) localStorage.setItem(modeKey, mode);
    else localStorage.removeItem(modeKey);
    return true;
  } catch { return false; }
}

const modes = [
  { id: 'quick-pdf', label: '仅编辑 PDF', icon: FilePenLine },
  { id: 'workspace', label: '新建工作区', icon: PanelsTopLeft },
] as const;

export function PdfImportDialog({ files, onChoose, onClose }: {
  files: File[]; onChoose(mode: PdfImportMode, remember: boolean): void; onClose(): void;
}) {
  const [remember, setRemember] = useState(false);
  return <Dialog title="打开 PDF" className="ink-compact-dialog" onClose={onClose}
    subtitle={<div className="truncate text-[12px] text-[var(--ink-text-secondary)]">{files.length === 1 ? files[0].name : `${files.length} 份 PDF`}</div>}>
    <div className="grid gap-2 px-5 pt-4 pb-3">
      {modes.map(({ id, label, icon: Icon }) => <LiquidSurface key={id} tier="control" bucket="lg-refract-pill-lg"
        className="overflow-hidden rounded-2xl">
        <button type="button" className="flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-[13px] font-medium text-[var(--ink-text-primary)] hover:bg-[var(--accent-soft)]"
          onClick={() => onChoose(id, remember)}>
          <Icon size={18} strokeWidth={1.6} className="text-[var(--accent)]" />
          {label}<ChevronRight size={15} className="ml-auto text-[var(--ink-text-secondary)]" />
        </button>
      </LiquidSurface>)}
      <button type="button" role="checkbox" aria-checked={remember} onClick={() => setRemember(!remember)}
        className="flex w-fit items-center gap-2 rounded-lg px-2 py-2 text-[12px] text-[var(--ink-text-secondary)]">
        <span aria-hidden="true" className={`grid size-4 place-items-center rounded-[5px] border ${remember
          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--ink-surface)]'
          : 'border-[var(--ink-text-muted)] bg-[var(--lg-well)]'}`}>
          {remember && <Check size={12} strokeWidth={3} />}
        </span>记住我的选择
      </button>
    </div>
  </Dialog>;
}
