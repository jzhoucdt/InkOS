import { ArrowDown, ArrowUp, ChevronRight, Ellipsis, Link2, PanelsTopLeft, Plus, Trash2 } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  addTableCol, addTableRow, createBlock, createCanvasEmbedBlock, deleteBlock, insertBlockAfter, moveBlock,
  toggleCollapse, toggleTodo, updateBlock, type BlockDocData, type BlockNode, type BlockQuoteCardData,
  type BlockType, type CanvasEmbed, type MediaRef,
} from './blockModel';
import { BlockPreview, CodePreview, MathPreview } from './BlockPreview';
import { blockLabel, SlashCommandMenu } from './SlashCommandMenu';
import './blockDoc.css';

export interface BlockDocWorkspaceProps {
  data: BlockDocData;
  title: string;
  readOnly?: boolean;
  onChange?: (data: BlockDocData) => void;
  onSendToCanvas?: (block: BlockNode) => void;
  onJumpToCard?: (card: BlockQuoteCardData) => void;
  onJumpToCanvas?: (embed: CanvasEmbed) => void;
  onJumpToMedia?: (ref: MediaRef) => void;
  mediaSources?: { id: string; label: string; kind: MediaRef['kind'] }[];
  captureMedia?: (resourceId: string, position?: number) => Promise<MediaRef>;
  captureCanvas?: () => CanvasEmbed | undefined;
  renderCanvasPreview?: (embed: CanvasEmbed) => ReactNode;
  focusBlockId?: string;
  viewportKey?: string;
  focusToken?: number;
}

interface MenuState {
  id: string;
  anchor: HTMLElement;
}

const languages = { typescript: 'TypeScript', javascript: 'JavaScript', python: 'Python', rust: 'Rust', text: '纯文本' };

function MediaPicker({ mediaSources = [], captureMedia, onCapture }:
  Pick<BlockDocWorkspaceProps, 'mediaSources' | 'captureMedia'> & { onCapture: (ref: MediaRef) => void }) {
  const [resourceId, setResourceId] = useState('');
  const [position, setPosition] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const source = mediaSources.find(({ id }) => id === resourceId) ?? mediaSources[0];
  const isPdf = source?.kind === 'pdf';
  if (!source || !captureMedia) return <p className="block-hint">请先在工作区添加 PDF、视频或图片</p>;
  return <form className="block-picker" onSubmit={async (event) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    try {
      onCapture(await captureMedia(source.id, position === '' ? undefined : Number(position)));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法截取媒体，请重试');
    } finally {
      setPending(false);
    }
  }}>
    <select aria-label="媒体来源" disabled={pending} value={source.id} onChange={(event) => {
      setResourceId(event.target.value);
      setPosition('');
    }}>
      {mediaSources.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select>
    {source.kind !== 'image' && !source.id.startsWith('clip:') && <input type="number" aria-label={isPdf ? '页码' : '时间（秒）'}
      placeholder={isPdf ? '当前页' : '当前时间（秒）'} disabled={pending} min={isPdf ? 1 : 0}
      step={isPdf ? 1 : 'any'} value={position} onChange={(event) => setPosition(event.target.value)} />}
    <button type="submit" disabled={pending}>{pending ? '截取中…' : '插入引用'}</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}

function focusBlock(root: HTMLElement | null, id: string, jump = false) {
  const row = Array.from(root?.querySelectorAll<HTMLElement>('[data-block-id]') ?? [])
    .find((element) => element.dataset.blockId === id);
  if (!row) return;
  (row.querySelector<HTMLElement>('.block-body :is(textarea, input:not([type="checkbox"]), select)') ?? row)
    .focus({ preventScroll: true });
  row.scrollIntoView?.({ block: jump ? 'center' : 'nearest' });
  if (jump) {
    row.classList.remove('animate-jump-highlight');
    void row.offsetWidth;
    row.classList.add('animate-jump-highlight');
  }
}

export function BlockDocWorkspace(props: BlockDocWorkspaceProps) {
  const { data, title, onChange, onJumpToCard, onSendToCanvas, captureCanvas, focusBlockId, focusToken } = props;
  const readOnly = props.readOnly || !onChange;
  const root = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element || !props.viewportKey) return;
    const key = `inkos:block-scroll:${props.viewportKey}`;
    try {
      const top = Number(localStorage.getItem(key));
      element.scrollTop = Number.isFinite(top) && top > 0 ? top : 0;
    } catch {
      element.scrollTop = 0;
    }
    const save = () => {
      try {
        localStorage.setItem(key, String(element.scrollTop));
      } catch { return; }
    };
    window.addEventListener('pagehide', save);
    return () => {
      window.removeEventListener('pagehide', save);
      save();
    };
  }, [props.viewportKey]);
  const [menu, setMenu] = useState<MenuState>();
  const [actions, setActions] = useState<string>();
  const pendingFocus = useRef<string | undefined>(undefined);
  const latest = useRef(props);
  const cardsByBlock = useMemo(() => {
    const grouped = new Map<string, BlockQuoteCardData[]>();
    for (const card of data.quoteCards) {
      const cards = grouped.get(card.blockId);
      if (cards) cards.push(card);
      else grouped.set(card.blockId, [card]);
    }
    return grouped;
  }, [data.quoteCards]);

  useLayoutEffect(() => {
    latest.current = props;
    if (pendingFocus.current) {
      focusBlock(root.current, pendingFocus.current);
      pendingFocus.current = undefined;
    }
  });

  useLayoutEffect(() => {
    if (focusBlockId) focusBlock(root.current, focusBlockId, true);
  }, [focusBlockId, focusToken]);

  function activate(block: BlockNode, next: BlockDocData) {
    pendingFocus.current = block.id;
    onChange?.(next);
  }

  function insert(type: BlockType) {
    setMenu(undefined);
    const current = data.blocks.find((block) => block.id === menu?.id);
    if (!current) return;
    const embed = type === 'canvasEmbed' ? captureCanvas?.() : undefined;
    const block = embed ? createCanvasEmbedBlock(embed) : createBlock(type);
    if (current.type === 'paragraph' && !current.text) {
      block.id = current.id;
      activate(block, updateBlock(data, current.id, block));
    } else {
      activate(block, insertBlockAfter(data, current.id, block));
    }
  }

  function remove(block: BlockNode, index: number) {
    setActions(undefined);
    const next = deleteBlock(data, block.id);
    activate(next.blocks[Math.max(0, index - 1)], next);
  }

  function editKey(event: KeyboardEvent<HTMLTextAreaElement>, block: BlockNode, index: number) {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    const field = event.currentTarget;
    const { selectionStart, selectionEnd } = field;
    const multiline = block.type === 'code' || block.type === 'math';
    if (event.key === '/' && selectionStart === 0 && !multiline) {
      event.preventDefault();
      setMenu({ id: block.id, anchor: field });
    } else if (event.key === 'Backspace' && !block.text && !block.details && (data.blocks.length > 1 || block.type !== 'paragraph')) {
      event.preventDefault();
      remove(block, index);
    } else if (event.key === 'Enter' && !event.shiftKey && (!multiline || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      const list = ['bulletList', 'orderedList', 'todo'].includes(block.type);
      if (list && !block.text) {
        onChange?.(updateBlock(data, block.id, { type: 'paragraph', checked: undefined }));
        return;
      }
      const next = createBlock(list ? block.type : 'paragraph', multiline ? '' : block.text.slice(selectionEnd));
      const split = multiline ? data : updateBlock(data, block.id, { text: block.text.slice(0, selectionStart) });
      activate(next, insertBlockAfter(split, block.id, next));
    }
  }

  function editor(block: BlockNode, index: number, ordinal: number) {
    const { id, type, text, rows } = block;
    const patch = (changes: Partial<BlockNode>) => onChange?.(updateBlock(data, id, changes));
    if (readOnly || block.mediaRef || block.canvasEmbed) {
      return <BlockPreview block={block} ordinal={ordinal} onJumpToMedia={props.onJumpToMedia}
        onJumpToCanvas={props.onJumpToCanvas} renderCanvasPreview={props.renderCanvasPreview} />;
    }
    if (type === 'mediaRef') {
      return <MediaPicker mediaSources={props.mediaSources} captureMedia={props.captureMedia} onCapture={(mediaRef) => {
        // A frame may finish decoding after other edits or after this row has been removed.
        const current = latest.current;
        if (!root.current || current.readOnly || !current.data.blocks.some((item) => item.id === id && item.type === 'mediaRef')) return;
        current.onChange?.(updateBlock(current.data, id, { mediaRef }));
      }} />;
    }
    if (type === 'canvasEmbed') {
      return <button type="button" onClick={() => {
        const canvasEmbed = captureCanvas?.();
        if (canvasEmbed) patch({ canvasEmbed });
      }}>请打开画布后点此嵌入当前视野</button>;
    }
    if (type === 'table' && rows) {
      return <>
        <div className="block-table"><table><tbody>
          {rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>
            <input value={cell} aria-label={`第 ${r + 1} 行第 ${c + 1} 列`} onChange={(event) => {
              const next = rows.slice();
              next[r] = row.slice();
              next[r][c] = event.target.value;
              patch({ rows: next });
            }} />
          </td>)}</tr>)}
        </tbody></table></div>
        <div className="block-table-buttons">
          <button type="button" onClick={() => onChange?.(addTableRow(data, id))}>+ 行</button>
          <button type="button" onClick={() => onChange?.(addTableCol(data, id))}>+ 列</button>
        </div>
      </>;
    }
    const code = type === 'code';
    return <>
      {code && <select aria-label="代码语言" value={block.language} onChange={(event) => patch({ language: event.target.value })}>
        {Object.entries(languages).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select>}
      <div className="block-line">
        {type === 'todo' && <input type="checkbox" aria-label="标记完成" checked={!!block.checked}
          onChange={() => onChange?.(toggleTodo(data, id))} />}
        {type === 'bulletList' && <span>•</span>}
        {type === 'orderedList' && <span>{ordinal}.</span>}
        {type === 'toggle' && <button type="button" aria-label="展开或折叠" aria-expanded={!block.collapsed}
          onClick={() => onChange?.(toggleCollapse(data, id))}><ChevronRight size={16} /></button>}
        <div className="block-field" data-text={code ? undefined : text}>
          {code && <CodePreview text={text} language={block.language} />}
          <textarea aria-label={blockLabel(type)} rows={1} spellCheck={code || type === 'math' ? false : undefined}
            value={text} placeholder={type === 'paragraph' ? '输入 / 选择块类型' : blockLabel(type)}
            onKeyDown={(event) => editKey(event, block, index)}
            onChange={(event) => {
              const value = event.target.value;
              if (!text && value === '/' && !code && type !== 'math') {
                setMenu({ id, anchor: event.target });
              } else patch({ text: value });
            }} />
        </div>
      </div>
      {type === 'math' && text && <MathPreview text={text} />}
      {type === 'toggle' && !block.collapsed && <div className="block-field block-details" data-text={block.details ?? ''}>
        <textarea aria-label="折叠内容" placeholder="折叠内容" rows={1} value={block.details ?? ''}
          onChange={(event) => patch({ details: event.target.value })} />
      </div>}
    </>;
  }

  let ordinal = 0;
  return <section ref={root} className="block-workspace" aria-label={title} data-readonly={!!readOnly}
    onKeyDown={(event) => { if (event.key === 'Escape') setActions(undefined); }}>
    <div className="block-stream">
      <header className="block-title">{title}</header>
      {data.blocks.map((block, index) => {
        ordinal = block.type === 'orderedList' ? ordinal + 1 : 0;
        const cards = cardsByBlock.get(block.id) ?? [];
        return <div key={block.id} data-block-id={block.id} tabIndex={-1} className="block-row">
          {!readOnly && <button type="button" className="block-add" aria-label="插入块" title="插入块 (/)"
            onClick={(event) => setMenu({ id: block.id, anchor: event.currentTarget })}><Plus size={17} /></button>}
          <div className="block-body" data-type={block.type} data-checked={!!block.checked}>
            {editor(block, index, ordinal)}
            {onJumpToCard && cards.map((card, i) => <button type="button" key={card.id}
              className="block-origin" onClick={() => onJumpToCard(card)}>
              <Link2 size={14} aria-hidden />画布卡片{cards.length > 1 && ' ' + (i + 1)}
            </button>)}
          </div>
          {!readOnly && <div className="block-tools" onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setActions(undefined);
          }}>
            {onSendToCanvas && <button type="button" aria-label="发送到画布为实时卡片" title="发送到画布为实时卡片"
              onClick={() => onSendToCanvas(block)}><PanelsTopLeft size={16} /></button>}
            <button type="button" aria-label="块操作" title="块操作" aria-expanded={actions === block.id}
              onClick={() => setActions(actions === block.id ? undefined : block.id)}><Ellipsis size={16} /></button>
            {actions === block.id && <div className="block-actions ink-material-l2">
              <button type="button" aria-label="上移" title="上移" disabled={!index}
                onClick={() => onChange?.(moveBlock(data, block.id, index - 1))}><ArrowUp size={15} /></button>
              <button type="button" aria-label="下移" title="下移" disabled={index === data.blocks.length - 1}
                onClick={() => onChange?.(moveBlock(data, block.id, index + 1))}><ArrowDown size={15} /></button>
              <button type="button" aria-label="删除块" title="删除块" onClick={() => remove(block, index)}>
                <Trash2 size={15} />
              </button>
            </div>}
          </div>}
        </div>;
      })}
      {!readOnly && <button type="button" className="block-tail" onClick={() => {
        const block = createBlock();
        activate(block, insertBlockAfter(data, null, block));
      }}><Plus size={16} aria-hidden />添加段落</button>}
    </div>
    {menu && !readOnly && <SlashCommandMenu anchor={menu.anchor}
      onSelect={insert} onClose={() => { setMenu(undefined); focusBlock(root.current, menu.id); }} />}
  </section>;
}
