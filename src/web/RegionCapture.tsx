import { useRef, useState, type PointerEvent } from 'react';
import type { WebPaneBounds } from '../runtime/adapter';

function relativePoint(event: PointerEvent<HTMLDivElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}

function crop(image: HTMLImageElement, region: WebPaneBounds): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.naturalWidth * region.width);
  canvas.height = Math.round(image.naturalHeight * region.height);
  const context = canvas.getContext('2d');
  if (!context || !canvas.width || !canvas.height) throw new Error('Invalid region');
  context.drawImage(image, -Math.round(image.naturalWidth * region.x), -Math.round(image.naturalHeight * region.y));
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (blob) resolve(blob);
    else reject(new Error('PNG encoding failed'));
  }, 'image/png'));
}

interface RegionCaptureProps {
  screenshot: string;
  onSave(blob: Blob): Promise<void>;
  onCancel(): void;
}

export function RegionCapture({ screenshot, onSave, onCancel }: RegionCaptureProps) {
  const image = useRef<HTMLImageElement>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const [box, setBox] = useState<WebPaneBounds>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  function selection(event: PointerEvent<HTMLDivElement>) {
    const origin = start.current;
    if (!origin || origin.id !== event.pointerId) return;
    const { x, y } = relativePoint(event);
    return { x: Math.min(x, origin.x), y: Math.min(y, origin.y),
      width: Math.abs(x - origin.x), height: Math.abs(y - origin.y) };
  }

  async function save(region: WebPaneBounds) {
    if (!image.current || saving) return;
    setSaving(true);
    try {
      await onSave(await crop(image.current, region));
      onCancel();
    } catch {
      setFailed(true);
      setSaving(false);
    }
  }

  return <div className="web-pane-capture" onKeyDown={(event) => {
    if (event.key === 'Escape' && !saving) onCancel();
  }}>
    <div className="web-pane-region" onPointerDown={(event) => {
      if (event.button !== 0 || saving || start.current) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      start.current = { ...relativePoint(event), id: event.pointerId };
      setBox(undefined);
    }} onPointerMove={(event) => {
      const region = selection(event);
      if (region) setBox(region);
    }} onPointerCancel={() => { start.current = null; setBox(undefined); }}
    onPointerUp={(event) => {
      const region = selection(event);
      if (!region) return;
      start.current = null;
      if (region.width && region.height) void save(region);
    }}>
      <img ref={image} src={screenshot} alt="网页截图" draggable={false} />
      {box && <span style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`,
        width: `${box.width * 100}%`, height: `${box.height * 100}%` }} />}
    </div>
    <div className="web-pane-tools ink-material-l2">
      <span role="status">{failed ? '保存失败，请重试' : '拖选区域以插入画布'}</span>
      <button type="button" disabled={saving} onClick={() => void save({ x: 0, y: 0, width: 1, height: 1 })}>整页可见区域</button>
      <button type="button" disabled={saving} autoFocus onClick={onCancel}>取消</button>
    </div>
  </div>;
}
