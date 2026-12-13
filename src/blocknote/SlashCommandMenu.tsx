import {
  Braces, ChevronRight, Film, Heading1, Heading2, Heading3, List, ListOrdered, Pilcrow, Quote, Sigma,
  SquareCheck, SquarePen, Table, type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import type { BlockType } from './blockModel';

const commands: Record<BlockType, [string, string, LucideIcon]> = {
  heading1: ['一级标题', 'Heading 1 h1', Heading1],
  heading2: ['二级标题', 'Heading 2 h2', Heading2],
  heading3: ['三级标题', 'Heading 3 h3', Heading3],
  paragraph: ['正文', 'Paragraph text 段落', Pilcrow],
  bulletList: ['无序列表', 'Bullet list', List],
  orderedList: ['有序列表', 'Ordered list', ListOrdered],
  todo: ['待办列表', 'Todo list checkbox', SquareCheck],
  code: ['代码块', 'Code block', Braces],
  math: ['数学公式', 'KaTeX math block latex', Sigma],
  table: ['表格', 'Table', Table],
  toggle: ['折叠块', 'Toggle collapse block', ChevronRight],
  callout: ['引用块', 'Callout quote block', Quote],
  mediaRef: ['媒体引用', 'Media reference PDF video image 视频 图片', Film],
  canvasEmbed: ['嵌入画布', 'Canvas embed', SquarePen],
};

export function blockLabel(type: BlockType) {
  return commands[type][0];
}

interface Props {
  anchor: HTMLElement;
  onSelect: (type: BlockType) => void;
  onClose: () => void;
}

export function SlashCommandMenu({ anchor, onSelect, onClose }: Props) {
  const surface = useRef<HTMLElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const needle = query.trim().toLowerCase();
  const options = (Object.keys(commands) as BlockType[]).filter((key) =>
    [key, commands[key][0], commands[key][1]].some((value) => value.toLowerCase().includes(needle)));

  useLayoutEffect(() => {
    const menu = surface.current!;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8));
      const below = rect.bottom + menu.offsetHeight + 12 < window.innerHeight;
      const top = below ? rect.bottom + 4 : Math.max(8, rect.top - menu.offsetHeight - 4);
      Object.assign(menu.style, { left: left + 'px', top: top + 'px' });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchor, options.length]);

  useEffect(() => {
    const outside = (event: Event) => {
      if (!surface.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [onClose]);

  useLayoutEffect(() => {
    surface.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [index, query]);

  return createPortal(<LiquidSurface ref={surface} tier="modal" className="block-commands"
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing) return;
      const { key } = event;
      if (key === 'Tab') return onClose();
      if (!['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(key)) return;
      event.preventDefault();
      if (key === 'Escape') return onClose();
      if (!options.length) return;
      if (key === 'Enter') return onSelect(options[index]);
      setIndex((index + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    }}>
    <input autoFocus role="combobox" aria-expanded aria-controls={listId} aria-label="搜索块类型"
      aria-activedescendant={options.length ? listId + index : undefined} value={query}
      placeholder="搜索块类型…" onChange={(event) => { setIndex(0); setQuery(event.target.value); }} />
    <div role="listbox" id={listId} aria-label="块类型">
      {options.map((type, i) => {
        const [label, , Icon] = commands[type];
        return <button key={type} id={listId + i} role="option" type="button" aria-selected={index === i}
          tabIndex={-1} onMouseMove={() => setIndex(i)} onClick={() => onSelect(type)}>
          <Icon size={16} aria-hidden />{label}
        </button>;
      })}
      {!options.length && <p>未找到匹配的块类型</p>}
    </div>
  </LiquidSurface>, document.body);
}
