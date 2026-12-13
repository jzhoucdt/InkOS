import { useEffect, useRef } from 'react';
import { isPenContact } from '../canvas/stylusButtons';
import { resolveSimulatePressure } from '../engine/pressure';
import type { StrokePoint } from '../types/ink';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import './stylusHud.css';

const pointerEvents = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const;
const sampleWindowMs = 500;
const buttonFlags = ['TIP', 'BARREL1', 'MIDDLE/B2', 'BACK', 'FORWARD/B2', 'ERASER/B2'];

export function StylusHud() {
  const pointerTypeText = useRef<HTMLElement>(null);
  const pressureText = useRef<HTMLSpanElement>(null);
  const pressureBar = useRef<HTMLSpanElement>(null);
  const tiltText = useRef<HTMLElement>(null);
  const buttonText = useRef<HTMLElement>(null);
  const buttonsText = useRef<HTMLElement>(null);
  const rateText = useRef<HTMLElement>(null);
  const pressureModeText = useRef<HTMLElement>(null);
  const eventText = useRef<HTMLElement>(null);

  useEffect(() => {
    const pointerTypeNode = pointerTypeText.current;
    const pressureNode = pressureText.current;
    const barNode = pressureBar.current;
    const tiltNode = tiltText.current;
    const buttonNode = buttonText.current;
    const buttonsNode = buttonsText.current;
    const rateNode = rateText.current;
    const modeNode = pressureModeText.current;
    const eventNode = eventText.current;
    if (!pointerTypeNode || !pressureNode || !barNode || !tiltNode || !buttonNode || !buttonsNode ||
      !rateNode || !modeNode || !eventNode) return;

    let pointerId: number | undefined;
    let lastPointerType: string | undefined;
    let contactActive = false;
    let sampleTimes: number[] = [];
    let pressureSamples: Pick<StrokePoint, 'pressure'>[] = [];
    let simulatePressure = false;

    const updateRate = () => {
      const cutoff = performance.now() - sampleWindowMs;
      sampleTimes = sampleTimes.filter((time) => time >= cutoff);
      const text = `${sampleTimes.length * 1000 / sampleWindowMs} Hz`;
      if (rateNode.textContent !== text) rateNode.textContent = text;
    };

    const capture = (event: PointerEvent) => {
      const { pointerType, pressure, tiltX, tiltY, button, buttons, type } = event;
      const device = pointerType === 'pen' || pointerType === 'mouse' || pointerType === 'touch' ? pointerType : undefined;
      if (event.pointerId !== pointerId || pointerType !== lastPointerType) {
        pointerId = event.pointerId;
        lastPointerType = pointerType;
        contactActive = false;
        sampleTimes = [];
        pressureSamples = [];
        simulatePressure = resolveSimulatePressure(pressureSamples, device);
      }

      const contact = device === 'pen' ? isPenContact(event, contactActive) :
        type === 'pointerdown' || (type === 'pointermove' && (buttons & 1) !== 0);
      if (contact && !contactActive) {
        pressureSamples = [];
        simulatePressure = resolveSimulatePressure(pressureSamples, device);
      }

      const coalesced = type === 'pointermove' ? event.getCoalescedEvents?.() : undefined;
      const samples = coalesced?.length ? coalesced : [event];
      const now = performance.now();
      for (const sample of samples) {
        const timestamp = sample.timeStamp > 0 ? Math.min(sample.timeStamp, now) : now;
        sampleTimes.push(timestamp);
      }
      if (contact && (pressureSamples.length < 6 || simulatePressure)) {
        for (const sample of samples) {
          pressureSamples.push({ pressure: sample.pressure });
        }
        simulatePressure = resolveSimulatePressure(pressureSamples, device);
        // Keep enough samples for fallback detection. A hardware reading holds that mode through lift.
        pressureSamples.length = Math.min(6, pressureSamples.length);
      }
      contactActive = contact;

      const flags = buttonFlags.filter((_, index) => (buttons & (1 << index)) !== 0);
      pointerTypeNode.textContent = pointerType || '—';
      pressureNode.textContent = pressure.toFixed(3);
      barNode.style.transform = `scaleX(${pressure})`;
      tiltNode.textContent = `${tiltX}° / ${tiltY}°`;
      buttonNode.textContent = String(button);
      buttonsNode.textContent = `${buttons} (0b${buttons.toString(2).padStart(6, '0')})${flags.length ? ` · ${flags.join(' | ')}` : ''}`;
      modeNode.textContent = simulatePressure ? '速度模拟' : '硬件真实压感';
      eventNode.textContent = type;
      updateRate();
    };

    for (const type of pointerEvents) window.addEventListener(type, capture, { capture: true, passive: true });
    const timer = window.setInterval(updateRate, 100);
    return () => {
      for (const type of pointerEvents) window.removeEventListener(type, capture, true);
      window.clearInterval(timer);
    };
  }, []);

  const row = 'contents';
  return <LiquidSurface as="aside" tier="surface" bucket="lg-refract-card" id="ink-stylus-hud" aria-label="触控笔诊断 HUD"
    className="ink-stylus-hud pointer-events-none absolute top-3 right-3 z-[39] w-[min(268px,calc(100%-24px))] rounded-[12px] border border-[var(--ink-border)] px-3.5 py-3 text-[11px] text-[var(--ink-text-primary)]"
    style={{ boxShadow: 'var(--ink-shadow-md)' }}>
    <div className="mb-2 flex items-center justify-between">
      <h2 className="m-0 text-[12px] font-semibold tracking-tight">触控笔诊断</h2>
      <span className="flex items-center gap-1 text-[10px] font-medium text-[var(--accent)]">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />实时</span>
    </div>
    <dl className="font-mono-tabular m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
      <div className={row}><dt className="text-[var(--ink-text-muted)]">pointerType</dt><dd className="m-0" ref={pointerTypeText}>—</dd></div>
      <div className={row}><dt className="text-[var(--ink-text-muted)]">pressure</dt><dd className="m-0 flex items-center gap-2">
        <span ref={pressureText} className="w-[38px]">—</span>
        <span className="h-[5px] flex-1 overflow-hidden rounded-full bg-[var(--accent-soft)]" aria-hidden="true">
          <span ref={pressureBar} className="block h-full origin-left scale-x-0 rounded-full bg-[var(--accent)]" /></span>
      </dd></div>
      <div className={row}><dt className="text-[var(--ink-text-muted)]">tiltX / tiltY</dt><dd className="m-0" ref={tiltText}>—</dd></div>
      <div className={row}><dt className="text-[var(--ink-text-muted)]">button</dt><dd className="m-0" ref={buttonText}>—</dd></div>
      <div className={row}><dt className="text-[var(--ink-text-muted)]">buttons</dt><dd className="m-0 break-all" ref={buttonsText}>—</dd></div>
      <div className={row}><dt className="text-[var(--ink-text-muted)]">采样率</dt><dd className="m-0 text-[var(--accent)]" ref={rateText}>0 Hz</dd></div>
      <div className={row}><dt className="text-[var(--ink-text-muted)]">压感模式</dt><dd className="m-0" ref={pressureModeText}>—</dd></div>
      <div className={row}><dt className="text-[var(--ink-text-muted)]">最近事件</dt><dd className="m-0" ref={eventText}>—</dd></div>
    </dl>
  </LiquidSurface>;
}
