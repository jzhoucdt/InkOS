import { ArrowUpRight, PenTool } from 'lucide-react';
import type { ReactNode } from 'react';
import type { CanvasEmbed } from './blockModel';

interface Props {
  embed: CanvasEmbed;
  preview?: ReactNode;
  onJumpToCanvas?: (embed: CanvasEmbed) => void;
}

export function CanvasEmbedBlock({ embed, preview, onJumpToCanvas }: Props) {
  const { x, y, width, height } = embed.bounds;
  return <figure className="block-embed">
    <figcaption>
      <PenTool size={15} aria-hidden />
      <strong>{embed.title}</strong>
      <span className="block-badge">{Math.round(x)}, {Math.round(y)} · {Math.round(width)} × {Math.round(height)}</span>
      {onJumpToCanvas && <button type="button" onClick={() => onJumpToCanvas(embed)}>
        跳转到画布<ArrowUpRight size={14} aria-hidden />
      </button>}
    </figcaption>
    {preview ?? (embed.snapshot && <img alt={embed.title + ' 手写预览'} src={embed.snapshot} />)}
  </figure>;
}
