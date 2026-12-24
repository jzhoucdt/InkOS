import { Download, FileImage, FileText, FileType2, Package, X, type LucideIcon } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { getArtboardBounds } from '../canvas/paperRenderer';
import { downloadExport, exportDocuments, type ExportOptions, type FocusedExportContext, type WorkspaceExportContext } from '../export/exportEngine';
import { listPdfPages } from '../pdf/pdfPageOrder';
import type { InkDocument, InkSelection } from '../types/ink';
import { useInkStore } from '../store/useInkStore';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { LiquidSegmented } from '../ui/glass/LiquidSegmented';
import { LiquidSelect } from '../ui/glass/LiquidSelect';
import { LiquidSwitch } from '../ui/glass/LiquidSwitch';
import { Dialog } from './Dialog';
import './exportModal.css';

type Mode = ExportOptions['mode'];
const modes: { id: Mode; title: string; desc: string; ext: string; icon: LucideIcon }[] = [
  { id: 'annotated-pdf', title: '矢量 PDF', desc: '原文 + 矢量墨迹，可选附加草稿纸', ext: '.pdf', icon: FileText },
  { id: 'canvas', title: '高清画布', desc: 'PNG / SVG / PDF 位图或矢量快照', ext: '.png', icon: FileImage },
  { id: 'markdown', title: 'Markdown + LaTeX', desc: '笔记、公式与图片附件打包', ext: '.md', icon: FileType2 },
  { id: 'inkos', title: '.inkos 备份', desc: '无损归档，可完整导回 素幅', ext: '.inkos', icon: Package },
];

/** Parses a page range like "1, 3-5" against `total` pages; returns an error message for invalid input. */
export function parsePageRange(value: string, total: number): { pages: number[]; error?: string } {
  const pages = new Set<number>();
  for (const part of value.split(/[,，\s]+/).filter(Boolean)) {
    const match = /^(\d+)(?:\s*[-–~]\s*(\d+))?$/.exec(part);
    if (!match) return { pages: [], error: `无法识别「${part}」` };
    const start = Number(match[1]), end = Number(match[2] ?? match[1]);
    if (start < 1 || end < start) return { pages: [], error: `无效范围「${part}」` };
    if (total > 0 && end > total) return { pages: [], error: `超出总页数 ${total}` };
    for (let page = start; page <= end; page++) pages.add(page);
  }
  return { pages: [...pages].sort((a, b) => a - b) };
}

interface ExportModalProps {
  documents: InkDocument[];
  allWorkspaces?: boolean;
  selectedPages?: number[];
  selection?: InkSelection;
  forceZip?: boolean;
  folderName?: string;
  focused?: FocusedExportContext;
  workspace?: WorkspaceExportContext;
  onClose(): void;
}

const progressStages = ['准备导出', '生成文件', '开始下载'] as const;

function yieldToBrowser() {
  return new Promise<void>((resolve) => window.setTimeout(resolve, 0));
}

export function ExportModal({ documents, allWorkspaces, selectedPages, selection, forceZip, folderName, focused, workspace, onClose }: ExportModalProps) {
  const isSharedWorkspace = useInkStore((state) => state.isSharedWorkspace);
  const allowForkExport = useInkStore((state) => state.allowForkExport);
  const exportAllowed = !isSharedWorkspace || allowForkExport;
  const focusedCanvas = focused?.kind === 'canvas' || focused?.kind === 'companion';
  const boards = focused ? (focusedCanvas ? [focused.ownerDoc] : []) : documents.filter(({ kind }) => kind === 'board');
  const hasPages = focused ? !focusedCanvas : boards.length !== documents.length;
  const hasSelection = documents.length === 1 && !!selection && Object.values(selection).some((items) => items.length);
  const source = focused ? (hasPages ? focused.ownerDoc : undefined) : documents.length === 1 ? documents[0] : undefined;
  const focusedArtboard = focused?.resource?.artboard ?? (focused && focused.targetId === `board:${focused.ownerDoc.id}`
    ? focused.ownerDoc.artboard : undefined);
  const artboardUnavailable = focused ? !getArtboardBounds(focusedArtboard) : boards.some((board) => !getArtboardBounds(board.artboard));
  const [scope, setScope] = useState<'current' | 'workspace'>('current');
  const workspaceScope = !focused && !selectedPages?.length || Boolean(workspace && scope === 'workspace');
  const [workspaceFormat, setWorkspaceFormat] = useState<'inkos' | 'annotated-pdf'>('inkos');
  const totalPages = source?.kind === 'pdf' ? listPdfPages(source.pageCount, source.virtualPages, source.hiddenPages).length
    : source?.kind === 'docx' ? source.pageCount : 0;
  const [options, setOptions] = useState<ExportOptions>({
    mode: hasPages ? 'annotated-pdf' : 'canvas', format: 'png', canvasScope: hasSelection ? 'selection' : 'content', pageScope: selectedPages?.length ? 'selected' : 'all',
    padding: 24, scale: 2, paper: true, scratchpad: true, range: '', selection, selectedPages,
  });
  const [stage, setStage] = useState<0 | 1 | 2 | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const exporting = useRef(false);
  const busy = stage !== null;
  const [error, setError] = useState('');
  const rangeDescriptionId = useId();
  const showCanvas = boards.length > 0 && (options.mode === 'canvas' || options.mode === 'annotated-pdf');
  const showPages = hasPages && options.mode !== 'inkos';
  const patch = <K extends keyof ExportOptions>(key: K, value: ExportOptions[K]) => {
    if (!exporting.current) setOptions((previous) => ({ ...previous, [key]: value }));
  };
  const range = showPages && options.pageScope === 'range' ? parsePageRange(options.range, totalPages) : null;
  const invalid = !workspaceScope && Boolean(range && (range.error || !range.pages.length));
  const currentTitle = focused?.resource?.label ?? documents[0]?.title ?? '素幅';
  const title = allWorkspaces ? '备份与导出' : folderName ? `导出文件夹「${folderName}」` : workspaceScope && workspace ? `导出工作区「${workspace.title}」`
    : focused ? `导出「${currentTitle}」` : documents.length === 1 ? `导出「${documents[0].title}」` : `批量导出 ${documents.length} 个文档`;
  const subtitle = allWorkspaces && documents.length === 0 ? '暂无可导出的工作区'
    : workspaceScope && workspace ? `工作区包含 ${workspace.documents.length} 份资料和 ${workspace.canvases.length} 张画布`
    : workspaceScope ? `共 ${documents.length} 个工作区`
    : documents.length > 1 || forceZip ? '将打包为一个 ZIP 文件' : hasPages ? '保留原文、墨迹、页边扩展与草稿纸' : '无限画布快照';
  const zip = forceZip || documents.length > 1;
  const ext = workspaceScope ? (zip || workspaceFormat !== 'inkos' ? '.zip' : '.inkos') : zip || options.mode === 'markdown' ? '.zip'
    : options.mode === 'canvas' ? `.${options.format}`
      : options.mode === 'inkos' ? '.inkos' : '.pdf';
  const summary = workspaceScope ? (workspaceFormat === 'inkos' ? '完整工作区备份' : '按分组导出全部资料和画布')
    : options.mode === 'inkos' ? '包含源文件、全部图层与阅读状态'
    : showPages ? ({ all: totalPages ? `全部 ${totalPages} 页` : '全部页面', current: '当前页', annotated: '仅有批注的页面',
      selected: `选中的 ${selectedPages?.length ?? 0} 页`, range: range?.error ?? `${range?.pages.length ?? 0} 页` }[options.pageScope]
      + (options.scratchpad ? ' · 附加草稿纸' : ''))
      : { content: '内容边界', selection: '当前选区', artboard: '画板边界' }[options.canvasScope];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!exportAllowed || exporting.current || invalid || documents.length === 0) return;
    exporting.current = true;
    setError('');
    setStage(0);
    try {
      await yieldToBrowser();
      setStage(1);
      const file = workspaceScope ? await exportDocuments(focused ? [focused.rootDoc] : documents,
        { ...options, onPdfDownload: setDownloadingPdf, mode: workspaceFormat }, { forceZip, folderName, workspaceZip: workspaceFormat !== 'inkos' })
        : await exportDocuments(documents, {
        ...options, onPdfDownload: setDownloadingPdf,
        ...(focused ? { targetId: focused.targetId, livePage: focused.livePage } : {}),
      }, { forceZip, folderName, focused });
      setStage(2);
      await yieldToBrowser();
      downloadExport(file);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '导出失败');
    } finally {
      exporting.current = false;
      setStage(null);
    }
  }

  return exportAllowed ? (
    <Dialog title={title} className="ink-export-dialog" headless onClose={() => { if (!exporting.current) onClose(); }}>
      <form className="export-form" onSubmit={(event) => void submit(event)}>
        <fieldset disabled={busy} className="export-fieldset">
          <header className="export-header">
            <div className="export-header-copy">
              <h2 className="font-display">{title}</h2>
              <p>{subtitle}</p>
            </div>
            <button type="button" className="ink-dialog-close-btn" onClick={onClose} aria-label="关闭">
              <X size={15} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </header>
          <div className="export-body">
            {workspace && <section>
              <h3 className="apple-group-caption">导出范围</h3>
              <div className="apple-inset-card export-scope-card">
                <LiquidSegmented<'current' | 'workspace'> compact stretch ariaLabel="导出范围" value={scope}
                  className="export-segmented" onChange={setScope} options={[
                    { value: 'current', label: `当前标签页 · ${focused?.resource?.label ?? documents[0]?.title ?? '当前文档'}` },
                    { value: 'workspace', label: '整个工作区' },
                  ]} />
              </div>
            </section>}
            {allWorkspaces ? <p className="apple-row-desc">每个工作区将保存为一个 .inkos 文件并打包为 ZIP。导入前请先解压。</p> : workspaceScope ? <section>
              <h3 className="apple-group-caption">完整工作区导出</h3>
              <div className="export-mode-grid">
                <button type="button" className="export-mode-card" aria-pressed={workspaceFormat === 'inkos'} onClick={() => setWorkspaceFormat('inkos')}>
                  <span className="export-mode-top"><Package size={17} /><span className="export-mode-ext">.inkos</span></span>
                  <span className="apple-row-title">工作区备份</span>
                  <span className="apple-row-desc">保留源文件、画布、批注与空间链接，可完整导回</span>
                </button>
                <button type="button" className="export-mode-card" aria-pressed={workspaceFormat === 'annotated-pdf'}
                  onClick={() => setWorkspaceFormat('annotated-pdf')}>
                  <span className="export-mode-top"><FileText size={17} /><span className="export-mode-ext">.zip</span></span>
                  <span className="apple-row-title">批量导出 PDF</span>
                  <span className="apple-row-desc">资料与画布分别导出，按组打包</span>
                </button>
              </div>
            </section> : <section>
              <h3 className="apple-group-caption">导出格式</h3>
              <div className="export-mode-grid">
                {modes.filter(({ id }) => !focused || (focusedCanvas
                  ? id !== 'inkos' && id !== 'annotated-pdf' : id !== 'inkos' && id !== 'canvas')).map(({ id, title: name, desc, ext: suffix, icon: Icon }) => {
                  const active = options.mode === id;
                  const disabled = id === 'canvas' && hasPages;
                  return (
                    <button key={id} type="button" className="export-mode-card" disabled={disabled}
                      aria-pressed={active} onClick={() => patch('mode', id)}
                      title={disabled ? workspaceScope ? '整个工作区将导出为包含 PDF 的 ZIP' : '高清画布仅适用于画布资源' : undefined}>
                      <span className="export-mode-top">
                        <Icon size={17} strokeWidth={1.5} aria-hidden="true" />
                        <span className="export-mode-ext font-mono-tabular">
                          {id === 'canvas' && active ? `.${options.format}` : suffix}
                        </span>
                      </span>
                      <span className="apple-row-title">{name}</span>
                      <span className="apple-row-desc">{desc}</span>
                    </button>
                  );
                })}
              </div>
            </section>}
            {!workspaceScope && showPages && (
              <section>
                <h3 className="apple-group-caption">页面范围</h3>
                <div className="apple-inset-card">
                  <div className="apple-row export-row-stacked">
                    <LiquidSegmented<ExportOptions['pageScope']> compact stretch className="export-segmented"
                      ariaLabel="页面范围" value={options.pageScope} onChange={(value) => patch('pageScope', value)}
                      options={[
                        { value: 'all', label: totalPages ? `全部 ${totalPages}` : '全部' },
                        { value: 'current', label: '当前页' },
                        { value: 'range', label: '自定义' },
                        { value: 'annotated', label: '有批注' },
                        ...(selectedPages?.length ? [{ value: 'selected' as const, label: `选中 ${selectedPages.length}` }] : []),
                      ]} />
                    {range && (
                      <div className="export-range">
                        <input autoFocus className="ink-glass-input font-mono-tabular" value={options.range}
                          placeholder="例如 1, 3-5, 12" aria-label="页码范围" aria-invalid={Boolean(range.error)}
                          aria-describedby={rangeDescriptionId} onChange={(event) => patch('range', event.currentTarget.value)} />
                        <p id={rangeDescriptionId} role={range.error ? 'alert' : undefined}
                          className={range.error ? 'apple-row-desc export-validation-error' : 'apple-row-desc'}>
                          {range.error ?? (range.pages.length
                            ? `${range.pages.length} 页：${range.pages.join(', ')}`
                            : '用逗号分隔页码，用 - 表示连续范围')}
                        </p>
                      </div>
                    )}
                  </div>
                  <div className="apple-row">
                    <div>
                      <p className="apple-row-title">附加笔记与画布</p>
                      <p className="apple-row-desc">附加随页笔记和原有的全局画布内容</p>
                    </div>
                    <LiquidSwitch ariaLabel="附加笔记与画布" disabled={busy} checked={options.scratchpad}
                      onChange={(value) => patch('scratchpad', value)} />
                  </div>
                </div>
              </section>
            )}
            {!workspaceScope && showCanvas && (
              <section>
                <h3 className="apple-group-caption">画布范围</h3>
                <div className="apple-inset-card">
                  <div className="apple-row">
                    <LiquidSegmented<ExportOptions['canvasScope']> compact stretch className="export-segmented"
                      ariaLabel="画布范围" value={options.canvasScope} onChange={(value) => patch('canvasScope', value)}
                      options={[
                        { value: 'content', label: '全部内容' },
                        { value: 'selection', label: '当前选区', disabled: !hasSelection },
                        { value: 'artboard', label: '画板', disabled: artboardUnavailable },
                      ]} />
                  </div>
                  {options.mode === 'canvas' && (
                    <div className="apple-row">
                      <span className="apple-row-title">文件格式</span>
                      <LiquidSegmented<ExportOptions['format']> compact ariaLabel="文件格式"
                        value={options.format} onChange={(value) => patch('format', value)}
                        options={[{ value: 'png', label: 'PNG' }, { value: 'svg', label: 'SVG' }, { value: 'pdf', label: 'PDF' }]} />
                    </div>
                  )}
                  <div className="apple-row">
                    <span className="apple-row-title">分辨率</span>
                    <LiquidSelect size="md" align="end" ariaLabel="分辨率" value={String(options.scale)}
                      onChange={(value) => patch('scale', Number(value) as ExportOptions['scale'])} options={[
                        { value: '1', label: '1×' }, { value: '2', label: '2×（推荐）' },
                        { value: '3', label: '3×' }, { value: '300', label: '300 DPI 打印' },
                      ]} />
                  </div>
                  {options.canvasScope !== 'artboard' && (
                    <label className="apple-row">
                      <span className="apple-row-title">留白</span>
                      <span className="export-padding-field">
                        <input className="ink-glass-input font-mono-tabular" type="number" min="0" max="4096"
                          value={options.padding} onChange={(event) => patch('padding', event.currentTarget.valueAsNumber || 0)} />
                        <span className="apple-row-desc" aria-hidden="true">px</span>
                      </span>
                    </label>
                  )}
                </div>
              </section>
            )}
            {!workspaceScope && options.mode !== 'inkos' && options.mode !== 'markdown' && (
              <div className="apple-inset-card">
                <div className="apple-row">
                  <span className="apple-row-title">包含纸张背景与网格</span>
                  <LiquidSwitch ariaLabel="包含纸张背景与网格" disabled={busy} checked={options.paper}
                    onChange={(value) => patch('paper', value)} />
                </div>
              </div>
            )}
            {error && <p role="alert" className="export-error export-validation-error">{error}</p>}
          </div>
          {stage !== null && (
            <div className="export-progress-ribbon">
              <span className="sr-only" role="status">{downloadingPdf ? '正在从云端下载 PDF…' : progressStages[stage]}</span>
              <ol className="export-ribbon-stages" aria-label="导出进度">
                {progressStages.map((label, index) => (
                  <li key={label} aria-current={index === stage ? 'step' : undefined}>
                    <div className="export-ribbon-track" aria-hidden="true">
                      <div className="export-ribbon-fill" data-stage={index < stage ? 'complete' : index === stage ? 'current' : 'pending'} />
                    </div>
                    {downloadingPdf && index === stage ? '正在从云端下载 PDF…' : label}
                  </li>
                ))}
              </ol>
            </div>
          )}
          <footer className="export-footer">
            <span className="export-summary">{summary}<span className="font-mono-tabular"> · {ext}</span></span>
            <div className="export-actions">
              <LiquidPillButton variant="subtle" disabled={busy} onClick={onClose}>取消</LiquidPillButton>
              <LiquidPillButton variant="prominent" className="export-submit" type="submit"
                disabled={busy || invalid || documents.length === 0}>
                <Download size={14} strokeWidth={1.5} aria-hidden="true" />
                {busy ? '正在导出…' : allWorkspaces ? '批量导出全部工作区' : zip || (workspaceScope && workspaceFormat !== 'inkos') ? '下载 ZIP' : '导出'}
              </LiquidPillButton>
            </div>
          </footer>
        </fieldset>
      </form>
    </Dialog>
  ) : <Dialog title="导出不可用" className="ink-export-dialog" onClose={onClose}>
    <div className="export-body"><p role="status">房主已关闭另存与导出。</p></div>
  </Dialog>;
}
