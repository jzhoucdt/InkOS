import katex from 'katex';
import { FileText, Film, Image } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { CanvasEmbedBlock } from './CanvasEmbedBlock';
import { formatTimestamp, type BlockNode, type CanvasEmbed, type MediaRef } from './blockModel';

export const MathPreview = memo(function MathPreview({ text }: { text: string }) {
  const html = katex.renderToString(text, { displayMode: true, throwOnError: false, trust: false });
  return <div className="block-equation" dangerouslySetInnerHTML={{ __html: html }} />;
});

export const CodePreview = memo(function CodePreview({ text, language }: { text: string; language?: string }) {
  const tokens = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\/\/[^\n]*|#[^\n]*)|(\b(?:as|async|await|break|case|class|const|def|else|export|false|fn|for|from|function|if|import|in|let|match|new|null|pub|return|struct|true|use|var|while|yield)\b)|(\b\d+(?:\.\d+)?\b)/g;
  const content: ReactNode[] = [];
  let last = 0;
  if (language !== 'text') {
    for (const match of text.matchAll(tokens)) {
      const kind = match[1] ? 'string' : match[2] ? 'comment' : match[3] ? 'keyword' : 'number';
      content.push(text.slice(last, match.index), <span key={match.index} className={'token-' + kind}>{match[0]}</span>);
      last = match.index + match[0].length;
    }
  }
  return <pre className="block-code"><code>{content}{text.slice(last)}</code></pre>;
});

interface PreviewProps {
  block: BlockNode;
  ordinal?: number;
  onJumpToMedia?: (ref: MediaRef) => void;
  onJumpToCanvas?: (embed: CanvasEmbed) => void;
  renderCanvasPreview?: (embed: CanvasEmbed) => ReactNode;
}

export function BlockPreview({ block, ordinal, onJumpToMedia, onJumpToCanvas, renderCanvasPreview }: PreviewProps) {
  const { text, mediaRef, canvasEmbed } = block;
  switch (block.type) {
    case 'math': return <MathPreview text={text} />;
    case 'code': return <CodePreview text={text} language={block.language} />;
    case 'toggle': return <details open={!block.collapsed}><summary>{text}</summary>{block.details}</details>;
    case 'table': return <div className="block-table"><table><tbody>
      {block.rows?.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{cell}</td>)}</tr>)}
    </tbody></table></div>;
    case 'canvasEmbed': return canvasEmbed && <CanvasEmbedBlock embed={canvasEmbed}
      preview={renderCanvasPreview?.(canvasEmbed)} onJumpToCanvas={onJumpToCanvas} />;
    case 'mediaRef': {
      if (!mediaRef) return null;
      const { title, kind, snapshot } = mediaRef;
      const Icon = { pdf: FileText, video: Film, image: Image }[kind];
      return <button type="button" className="block-media" disabled={!onJumpToMedia} onClick={() => onJumpToMedia?.(mediaRef)}>
        {snapshot && <img src={snapshot} alt="" />}
        <span><Icon size={16} aria-hidden />{title}
          {kind === 'video' && <span className="block-badge">{formatTimestamp(mediaRef.timestampSec ?? 0)}</span>}
          {kind === 'pdf' && <span className="block-badge">第 {mediaRef.pageNumber ?? 1} 页</span>}
        </span>
      </button>;
    }
    case 'todo': return <span>{block.checked ? '☑ ' : '☐ '}{text}</span>;
    case 'orderedList': return <span>{ordinal ?? 1}. {text}</span>;
    case 'bulletList': return <span>• {text}</span>;
    case 'heading1': return <h1>{text}</h1>;
    case 'heading2': return <h2>{text}</h2>;
    case 'heading3': return <h3>{text}</h3>;
    case 'callout': return <blockquote>{text}</blockquote>;
    default: return <p>{text}</p>;
  }
}
