import { Link2 } from 'lucide-react';
import { useState } from 'react';
import { parseInkOsLink } from '../runtime/deepLink';
import { LiquidPillButton, LiquidSurface } from '../ui/glass';
import { Dialog } from './Dialog';

export function JoinCollabModal({ onClose, onJoin }: {
  onClose(): void;
  onJoin(target: NonNullable<ReturnType<typeof parseInkOsLink>>): void | Promise<void>;
}) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const target = parseInkOsLink(input);
  return <Dialog title="加入协作 / 打开链接" onClose={onClose} className="ink-compact-dialog">
    <form className="grid gap-4 p-5" onSubmit={(event) => {
      event.preventDefault();
      if (!target || busy) return;
      setBusy(true);
      void Promise.resolve(onJoin(target)).then(onClose).catch((problem: unknown) => {
        setError(problem instanceof Error ? problem.message : String(problem));
      }).finally(() => setBusy(false));
    }}>
      <label className="grid gap-2 text-[13px] text-[var(--ink-text-primary)]">协作或工作区链接
        <input autoFocus className="ink-glass-input" value={input} placeholder="粘贴 /s/…、/w/… 或 inkos://… 链接"
          onChange={(event) => { setInput(event.target.value); setError(''); }} aria-invalid={Boolean(input.trim() && !target)} />
      </label>
      {target && <LiquidSurface tier="control" className="flex items-center gap-2 rounded-xl p-3 text-[12px]">
        <Link2 size={15} /><span className="min-w-0 break-all">{target.kind === 'share' ? '协作房间' : '工作区'} · {target.kind === 'share' ? target.token : target.workspaceId}</span>
      </LiquidSurface>}
      {input.trim() && !target && <p role="alert" className="m-0 text-[12px] text-[var(--ink-text-secondary)]">无法识别链接，请粘贴完整的协作或工作区链接。</p>}
      {error && <p role="alert" className="m-0 text-[12px] text-[var(--ink-text-primary)]">{error}</p>}
      <div className="flex justify-end gap-2">
        <LiquidPillButton variant="subtle" onClick={onClose}>取消</LiquidPillButton>
        <LiquidPillButton type="submit" variant="prominent" disabled={!target || busy}>{busy ? '正在打开…' : '打开'}</LiquidPillButton>
      </div>
    </form>
  </Dialog>;
}
