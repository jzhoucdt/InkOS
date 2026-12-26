import { ExternalLink } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { runtimeAdapter, type RuntimeInfo } from '../runtime/adapter';
import { APP_VERSION } from '../runtime/appUpdater';
import type { DesktopUpdaterController } from '../runtime/useDesktopUpdater';
import { BetaBadge } from './BetaBadge';
import { DesktopUpdaterSection } from './DesktopUpdaterSection';
import { Dialog } from './Dialog';
import { InkMark } from './LibraryView';

export const libraries = [
  ['perfect-freehand', 'Steve Ruiz', 'MIT'],
  ['rbush', 'Vladimir Agafonkin', 'MIT'],
  ['pdfjs-dist / PDF.js', 'Mozilla Foundation and contributors', 'Apache-2.0'],
  ['KaTeX', 'Khan Academy and contributors', 'MIT'],
  ['marked', 'Christopher Jeffrey and contributors', 'MIT'],
  ['lucide-react', 'Lucide contributors and Cole Bemis (Feather)', 'ISC / MIT'],
  ['zustand', 'Poimandres and contributors', 'MIT'],
  ['Dexie', 'David Fahlander', 'Apache-2.0'],
  ['JSZip', 'Stuart Knightley and contributors', 'MIT OR GPL-3.0-or-later'],
  ['pdf-lib', 'Andrew Dillon and contributors', 'MIT'],
  ['Mammoth', 'Michael Williamson and contributors', 'BSD-2-Clause'],
  ['React', 'Meta Platforms, Inc. and affiliates', 'MIT'],
  ['Tailwind CSS', 'Tailwind Labs, Inc.', 'MIT'],
  ['Vite', 'Evan You and Vite contributors', 'MIT'],
  ['Vitest', 'Vitest Team and contributors', 'MIT'],
  ['Tauri 2.0', 'Tauri Programme within The Commons Conservancy and contributors', 'MIT OR Apache-2.0'],
  ['Plus Jakarta Sans', 'Tokotype', 'OFL-1.1'],
  ['JetBrains Mono', 'JetBrains', 'OFL-1.1'],
  ['Inter', 'Rasmus Andersson', 'OFL-1.1'],
  ['Noto Sans SC', 'Google / Adobe', 'OFL-1.1'],
  ['Caveat', 'Impallari Type', 'OFL-1.1'],
  ['PostgreSQL', 'PostgreSQL Global Development Group', 'PostgreSQL License'],
  ['SQLite', 'D. Richard Hipp and SQLite contributors', 'Public Domain'],
  ['FastAPI', 'Sebastián Ramírez', 'MIT'],
  ['Uvicorn', 'Encode OSS', 'BSD-3-Clause'],
  ['Pix2Text', 'Breezedeus', 'MIT'],
  ['RapidOCR', 'RapidAI', 'Apache-2.0'],
  ['ONNX Runtime', 'Microsoft Corporation', 'MIT'],
  ['SymPy', 'SymPy Development Team', 'BSD-3-Clause'],
  ['mpmath', 'Fredrik Johansson and contributors', 'BSD-3-Clause'],
  ['Model Context Protocol SDK', 'Anthropic / MCP contributors', 'MIT'],
] as const;

export function AboutModal({ onClose, updater }: { onClose(): void; updater?: DesktopUpdaterController }) {
  const { t, isZh } = useI18n();
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  useEffect(() => {
    let mounted = true;
    void runtimeAdapter.getRuntimeInfo().then((info) => { if (mounted) setRuntime(info); }).catch(() => undefined);
    return () => { mounted = false; };
  }, []);

  const platform = runtimeAdapter.platform === 'web' ? 'Web' : `Tauri${runtime ? ` · ${runtime.platform}` : ''}`;
  const specs = [
    [t('settings.about.runtime'), platform],
    [t('settings.about.pdfEngine'), runtimeAdapter.pdfEngine === 'pdfium' ? 'PDFium' : 'PDF.js'],
    [t('settings.about.storageEngine'), runtimeAdapter.storageEngine === 'sqlite' ? 'SQLite' : 'IndexedDB'],
  ];
  return <Dialog title={t('library.aboutTitle')} onClose={onClose} className="ink-about-dialog" subtitle={t('settings.about.edition')}>
    <div className="grid gap-4 py-5 [--set-card:var(--lg-card-bg)]">
      <section className="apple-inset-card grid gap-4 p-4">
        <div className="flex items-center gap-3">
          <InkMark size={42} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3 className="font-display m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-xl font-semibold tracking-tight">
                <span className="inline-flex items-center gap-2 whitespace-nowrap">{t('app.shortName')} <BetaBadge /></span>
                {isZh && <span>· Folven Canvas</span>}
              </h3>
              <span className="font-mono-tabular rounded-full bg-[var(--lg-well-bg)] px-2 py-0.5 text-[11px] text-[var(--ink-text-secondary)]">v{runtime?.version ?? APP_VERSION}</span>
            </div>
            <p className="apple-row-desc">{t('about.tagline')}</p>
          </div>
        </div>
        <dl className="m-0 grid grid-cols-3 gap-2">
          {specs.map(([label, value]) => <div key={label} className="min-w-0 rounded-[var(--r-well)] border-[0.5px] border-[var(--set-divider)] bg-[var(--lg-well-bg)] px-2.5 py-2 sm:px-3">
            <dt className="text-[11px] font-medium text-[var(--ink-text-secondary)]">{label}</dt>
            <dd className="font-mono-tabular m-0 mt-0.5 text-[12px] wrap-anywhere">{value}</dd>
          </div>)}
        </dl>
      </section>
      <p className="m-0 text-[12px] text-[var(--ink-text-secondary)]">{t('about.operator')}</p>
      <DesktopUpdaterSection updater={updater} />
      <div className="apple-inset-card px-4 py-3.5">
        <p className="m-0 text-[12px] leading-relaxed text-[var(--ink-text-secondary)]">
          {t('about.licenseModalBody')}
        </p>
        <a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-[12px] font-medium text-[var(--fv-ink-primary)] no-underline hover:underline">
          {t('about.readLicense')}<ExternalLink size={13} strokeWidth={1.5} aria-hidden="true" />
        </a>
      </div>
      <section>
        <h3 className="apple-group-caption">{t('about.upstream')}</h3>
        <div className="apple-inset-card overflow-hidden">
          <table className="w-full table-fixed border-collapse text-left text-[12px] wrap-anywhere">
            <thead>
              <tr className="border-b-[0.5px] border-[var(--set-divider)] bg-[var(--lg-well-bg)]">
                <th scope="col" className="w-[30%] px-3 py-2 font-semibold">{t('about.colComponent')}</th>
                <th scope="col" className="px-3 py-2 font-semibold">{t('about.colAuthor')}</th>
                <th scope="col" className="w-[26%] px-3 py-2 font-semibold">{t('about.colLicense')}</th>
              </tr>
            </thead>
            <tbody>
              {libraries.map(([name, author, license]) => <tr key={name} className="border-b-[0.5px] border-[var(--set-divider)] align-top last:border-b-0">
                <th scope="row" className="px-3 py-2 font-medium">{name}</th>
                <td className="px-3 py-2 text-[var(--ink-text-secondary)]">{author}</td>
                <td className="font-mono-tabular px-3 py-2 text-[11px] text-[var(--ink-text-secondary)]">{license}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </Dialog>;
}
