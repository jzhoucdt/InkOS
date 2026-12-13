import type { CanvasTargetId } from '../types/ink';
import { randomUuid } from '../utils/randomUuid';

export type BlockType = 'paragraph' | 'heading1' | 'heading2' | 'heading3' | 'bulletList' | 'orderedList'
  | 'todo' | 'code' | 'math' | 'table' | 'toggle' | 'callout' | 'mediaRef' | 'canvasEmbed';

export interface BlockBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasEmbed {
  resourceId: string;
  targetId?: CanvasTargetId;
  title: string;
  bounds: BlockBounds;
  snapshot?: string;
}

export interface MediaRef {
  resourceId: string;
  title: string;
  kind: 'pdf' | 'video' | 'image';
  pageNumber?: number;
  pageId?: number;
  timestampSec?: number;
  bounds?: BlockBounds;
  snapshot?: string;
}

export interface BlockNode {
  id: string;
  type: BlockType;
  text: string;
  checked?: boolean;
  collapsed?: boolean;
  details?: string;
  language?: string;
  rows?: string[][];
  mediaRef?: MediaRef;
  canvasEmbed?: CanvasEmbed;
}

/** A quote stores placement only. Its source block is the single copy of the content. */
export interface BlockQuoteCardData {
  id: string;
  blockId: string;
  canvasResourceId: string;
  targetId?: CanvasTargetId;
  bounds: BlockBounds;
}

export interface BlockDocData {
  blocks: BlockNode[];
  quoteCards: BlockQuoteCardData[];
}

export function createBlock(type: BlockType = 'paragraph', text = ''): BlockNode {
  const block: BlockNode = { id: randomUuid(), type, text };
  if (type === 'todo') block.checked = false;
  if (type === 'toggle') block.collapsed = false;
  if (type === 'code') block.language = 'typescript';
  if (type === 'table') block.rows = [['', ''], ['', '']];
  return block;
}

export function createEmptyBlockDoc(): BlockDocData {
  return { blocks: [createBlock()], quoteCards: [] };
}

export function insertBlockAfter(data: BlockDocData, afterId: string | null, block: BlockNode): BlockDocData {
  const index = data.blocks.findIndex(({ id }) => id === afterId);
  const blocks = data.blocks.slice();
  blocks.splice(index < 0 ? blocks.length : index + 1, 0, block);
  return { ...data, blocks };
}

export function updateBlock(data: BlockDocData, id: string, patch: Partial<Omit<BlockNode, 'id'>>): BlockDocData {
  return { ...data, blocks: data.blocks.map((block) => block.id === id ? { ...block, ...patch, id } : block) };
}

export function deleteBlock(data: BlockDocData, id: string): BlockDocData {
  const blocks = data.blocks.filter((block) => block.id !== id);
  return {
    blocks: blocks.length ? blocks : [createBlock()],
    quoteCards: data.quoteCards.filter(({ blockId }) => blockId !== id),
  };
}

export function moveBlock(data: BlockDocData, id: string, toIndex: number): BlockDocData {
  const from = data.blocks.findIndex((block) => block.id === id);
  if (from < 0 || from === toIndex) return data;
  const blocks = data.blocks.slice();
  const [moved] = blocks.splice(from, 1);
  blocks.splice(Math.max(0, toIndex), 0, moved);
  return { ...data, blocks };
}

export function toggleTodo(data: BlockDocData, id: string): BlockDocData {
  const block = data.blocks.find((item) => item.id === id);
  return block?.type === 'todo' ? updateBlock(data, id, { checked: !block.checked }) : data;
}

export function toggleCollapse(data: BlockDocData, id: string): BlockDocData {
  const block = data.blocks.find((item) => item.id === id);
  return block?.type === 'toggle' ? updateBlock(data, id, { collapsed: !block.collapsed }) : data;
}

export function addTableRow(data: BlockDocData, id: string): BlockDocData {
  const rows = data.blocks.find((block) => block.id === id)?.rows;
  return rows?.length ? updateBlock(data, id, { rows: [...rows, rows[0].map(() => '')] }) : data;
}

export function addTableCol(data: BlockDocData, id: string): BlockDocData {
  const rows = data.blocks.find((block) => block.id === id)?.rows;
  return rows ? updateBlock(data, id, { rows: rows.map((row) => [...row, '']) }) : data;
}

export function formatTimestamp(seconds: number): string {
  const time = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return '▶ ' + String(Math.floor(time / 60)).padStart(2, '0') + ':' + String(time % 60).padStart(2, '0');
}

export function createMediaRefBlock(mediaRef: MediaRef): BlockNode {
  return { ...createBlock('mediaRef'), mediaRef };
}

export function createCanvasEmbedBlock(canvasEmbed: CanvasEmbed): BlockNode {
  return { ...createBlock('canvasEmbed'), canvasEmbed };
}

export function createQuoteCard(blockId: string, canvasResourceId: string, bounds: BlockBounds): BlockQuoteCardData {
  return { id: randomUuid(), blockId, canvasResourceId, bounds };
}

export function upsertQuoteCard(data: BlockDocData, card: BlockQuoteCardData): BlockDocData {
  if (!data.blocks.some(({ id }) => id === card.blockId)) return data;
  const quoteCards = data.quoteCards.some(({ id }) => id === card.id)
    ? data.quoteCards.map((entry) => entry.id === card.id ? card : entry)
    : [...data.quoteCards, card];
  return { ...data, quoteCards };
}

export function removeQuoteCard(data: BlockDocData, cardId: string): BlockDocData {
  return { ...data, quoteCards: data.quoteCards.filter(({ id }) => id !== cardId) };
}
