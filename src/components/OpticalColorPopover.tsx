import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Pipette, X } from 'lucide-react';
import { normalizeWheelDelta } from '../canvas/wheelRouter';
import { LiquidSurface } from '../ui/glass/LiquidSurface';
import { usePopoverFocus } from '../ui/glass/usePopoverFocus';
import { useRovingTabindex } from '../ui/glass/useRovingTabindex';
import { CanvasEyedropper } from './CanvasEyedropper';
import {
  PRISM_ANGLE_MAX, PRISM_ANGLE_MIN, PRISM_STOPS, buildInkLensGradient, contrastTextColor, normalizeHex,
  CURATED_INK_GROUPS, hexToHsl, hslToHex, prismAngleForColor, prismColorAtAngle, resolveQuickInks, type Hsl,
} from './colorWheelPalette';
import { PANEL_GAP, topSafeEdge, useDarkPenSurface } from './penBoxShared';
import { useRadialWheelInput } from './usePenBoxController';
import './opticalColorPopover.css';

export interface OpticalColorPopoverProps {
  color: string;
  recentColors: readonly string[];
  isEditingSelection?: boolean;
  anchorRect?: DOMRect | null;
  preferredSide?: 'right' | 'left' | 'top' | 'center';
  onSelectColor(hex: string): void;
  onPreviewColor?(hex: string | null): void;
  onClose(): void;
}

const span = PRISM_ANGLE_MAX - PRISM_ANGLE_MIN;
const tabs = ['棱镜', '精选', 'HSL'] as const;
const labels = { prism: '棱镜色相滑轨', h: '色相', s: '饱和度', l: '亮度' };
type Channel = keyof typeof labels;

function inkState(selected: string, base = selected, angle = prismAngleForColor(base), hsl = hexToHsl(selected)) {
  return { selected, base, angle, hsl };
}

function adjust(ink: ReturnType<typeof inkState>, channel: Channel, value: number) {
  if (channel === 'prism') {
    const hex = prismColorAtAngle(value);
    return inkState(hex, hex, value);
  }
  const hsl = { ...ink.hsl, [channel]: value };
  const hex = hslToHex(hsl.h, hsl.s, hsl.l);
  return inkState(hex, hex, prismAngleForColor(hex), hsl);
}

function track(channel: Channel, { h, s, l }: Hsl) {
  if (channel === 'prism') return spectrum;
  if (channel === 'h') return 'linear-gradient(to right in srgb, red, yellow, lime, cyan, blue, magenta, red)';
  if (channel === 's') return `linear-gradient(to right in srgb, ${hslToHex(h, 0, l)}, ${hslToHex(h, 100, l)})`;
  return `linear-gradient(to right in srgb, black, ${hslToHex(h, s, 50)}, white)`;
}
const percent = (angle: number) => `${(angle - PRISM_ANGLE_MIN) / span * 100}%`;
const spectrum = `linear-gradient(to right in srgb, ${PRISM_STOPS.map(({ angle, hex }) => `${hex} ${percent(angle)}`).join(', ')})`;

function usePlacement(anchor: OpticalColorPopoverProps['anchorRect'], side: OpticalColorPopoverProps['preferredSide']) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = panel.current!;
    const place = () => {
      const safe = topSafeEdge();
      element.style.maxHeight = `${window.innerHeight - safe - PANEL_GAP}px`;
      const { offsetWidth: width, offsetHeight: height } = element;
      let left = (window.innerWidth - width) / 2;
      let top = (window.innerHeight - height) / 2;
      if (anchor) {
        left = anchor.left + (anchor.width - width) / 2;
        top = anchor.top + (anchor.height - height) / 2;
        if (side === 'top') {
          top = anchor.top - height - PANEL_GAP;
          if (top < safe && anchor.bottom + height + 2 * PANEL_GAP <= window.innerHeight) top = anchor.bottom + PANEL_GAP;
        } else if (side !== 'center') {
          const right = window.innerWidth - anchor.right;
          const needed = width + 2 * PANEL_GAP;
          const useLeft = side === 'left' ? anchor.left >= needed || anchor.left > right : right < needed && anchor.left > right;
          left = useLeft ? anchor.left - width - PANEL_GAP : anchor.right + PANEL_GAP;
        }
      }
      element.style.left = `${Math.max(PANEL_GAP, Math.min(left, window.innerWidth - width - PANEL_GAP))}px`;
      element.style.top = `${Math.max(safe, Math.min(top, window.innerHeight - height - PANEL_GAP))}px`;
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(element);
    window.addEventListener('resize', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchor, side]);
  useRadialWheelInput(panel, (input) => {
    if (panel.current) panel.current.scrollTop += normalizeWheelDelta(input.deltaY, input.deltaMode);
  });
  return panel;
}

export function OpticalColorPopover({ color, recentColors, isEditingSelection, anchorRect, preferredSide,
  onSelectColor, onPreviewColor, onClose }: OpticalColorPopoverProps) {
  const panel = usePlacement(anchorRect, preferredSide);
  const darkTone = useDarkPenSurface();
  const [picking, setPicking] = useState(false);
  const current = normalizeHex(color) ?? '#000000';
  const [mode, setMode] = useState<typeof tabs[number]>('棱镜');
  const [ink, setInk] = useState(() => inkState(current));
  const [text, setText] = useState<string | null>(null);
  const drag = useRef<{ id: number; start: typeof ink } | null>(null);
  const callbacks = useRef({ onPreviewColor, onClose });
  callbacks.current = { onPreviewColor, onClose };

  useLayoutEffect(() => {
    if (drag.current) return;
    setText(null);
    setInk((previous) => previous.selected === current ? previous : inkState(current));
  }, [current]);

  function cancelDrag() {
    if (!drag.current) return;
    setInk(drag.current.start);
    drag.current = null;
    callbacks.current.onPreviewColor?.(null);
  }

  usePopoverFocus(panel, {
    escapeDisabled: picking,
    onEscape: () => {
      cancelDrag();
      setText(null);
      callbacks.current.onClose();
    },
  });

  const tabRoving = useRovingTabindex({
    count: tabs.length,
    activeIndex: tabs.indexOf(mode),
    orientation: 'horizontal',
    onActivate: (index) => {
      cancelDrag();
      setMode(tabs[index]);
    },
  });

  useEffect(() => {
    window.addEventListener('blur', cancelDrag);
    return () => {
      window.removeEventListener('blur', cancelDrag);
      if (drag.current) callbacks.current.onPreviewColor?.(null);
      drag.current = null;
    };
  }, []);

  function commit(next: typeof ink) {
    cancelDrag();
    setText(null);
    setInk(next);
    onSelectColor(next.selected);
  }

  function slider(channel: Channel) {
    const prism = channel === 'prism';
    const min = prism ? PRISM_ANGLE_MIN : 0;
    const max = prism ? PRISM_ANGLE_MAX : channel === 'h' ? 360 : 100;
    const value = prism ? ink.angle : ink.hsl[channel];
    const position = `${(value - min) / (max - min) * 100}%`;
    const display = prism ? prismColorAtAngle(value) : `${Math.round(value)}${channel === 'h' ? '°' : '%'}`;
    const scrub = (event: PointerEvent<HTMLDivElement>, finish = false) => {
      if (drag.current?.id !== event.pointerId) return;
      const { left, width } = event.currentTarget.getBoundingClientRect();
      if (!width) return cancelDrag();
      const fraction = Math.min(1, Math.max(0, (event.clientX - left) / width));
      const next = adjust(drag.current.start, channel, min + fraction * (max - min));
      if (finish) {
        drag.current = null;
        onPreviewColor?.(null);
        commit(next);
      } else {
        setInk(next);
        onPreviewColor?.(next.selected);
      }
    };
    return <div key={channel} className={prism ? 'ocp-prism' : 'ocp-channel'}>
      {!prism && <span>{labels[channel]}</span>}
      <div className="ocp-slider" tabIndex={0} role="slider" aria-label={labels[channel]} aria-valuetext={display}
        aria-valuemin={min} aria-valuemax={max} aria-valuenow={Number(value.toFixed(2))}
        style={{ ['--ocp-spectrum' as string]: track(channel, ink.hsl), ['--ocp-position' as string]: position }}
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture?.(event.pointerId);
          drag.current = { id: event.pointerId, start: ink };
          scrub(event);
        }}
        onPointerMove={(event) => scrub(event)} onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer}
        onPointerUp={(event) => scrub(event, true)}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 5 : 1;
          const angles: Record<string, number> = {
            Home: min, End: max, ArrowLeft: value - step, ArrowRight: value + step, ArrowUp: value + step, ArrowDown: value - step,
          };
          if (drag.current || !Object.hasOwn(angles, event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          commit(adjust(ink, channel, Math.max(min, Math.min(max, angles[event.key]))));
        }}>
        <span className="ocp-loupe" aria-hidden="true" />
      </div>
      {!prism && <span>{display}</span>}
    </div>;
  }

  function cancelPointer(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id === event.pointerId) cancelDrag();
  }

  function lens(hex: string, quick: boolean) {
    return <button type="button" key={hex} aria-label={quick ? `快捷墨水 ${hex}` : hex} title={hex} data-hex={hex}
      aria-pressed={hex === ink.selected} style={{ background: hex, color: contrastTextColor(hex) }}
      onClick={() => commit(quick ? inkState(hex) : inkState(hex, ink.base, ink.angle))} />;
  }

  return <>
    <LiquidSurface ref={panel} tabIndex={-1} tier="surface" bucket="lg-refract-card" darkTone={darkTone} className="optical-color-popover"
      data-ink-pen-ui="color-popover" data-wheel-zone="color-wheel" role="dialog" aria-label="调色板" inert={picking}>
      <div className="ocp-header">
        <span className="ocp-sample" style={{ background: ink.selected }} />
        <div className="ocp-readout">
          <input value={text ?? ink.selected} maxLength={9} spellCheck={false} aria-label="十六进制颜色"
            aria-invalid={text !== null && !normalizeHex(text)} onChange={(event) => setText(event.target.value)}
            onBlur={() => {
              const value = normalizeHex(text);
              setText(null);
              if (value && value !== ink.selected) commit(inkState(value));
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur();
            }} />
          <span>{isEditingSelection ? '正在编辑选区' : '墨水颜色'}</span>
        </div>
        <button type="button" aria-label="画布吸管取色" title="画布吸管取色" onClick={() => { cancelDrag(); setPicking(true); }}><Pipette size={17} /></button>
        <button type="button" aria-label="关闭颜色面板" onClick={onClose}><X size={16} /></button>
      </div>
      <div className="ocp-tabs" role="tablist" aria-label="取色模式" aria-orientation="horizontal">
        {tabs.map((tab, index) => <button type="button" key={tab} ref={tabRoving.setItemRef(index)} role="tab"
          tabIndex={tabRoving.getTabIndex(index)} aria-selected={mode === tab}
          onKeyDown={(event) => tabRoving.onKeyDown(event, index)}
          onClick={() => { cancelDrag(); setMode(tab); }}>{tab}</button>)}
      </div>
      <div role="tabpanel" aria-label={mode} className="ocp-panel">
        {mode === '棱镜' && <>
          {slider('prism')}
          <div className="ocp-lenses" role="group" aria-label="墨水色阶">
            {buildInkLensGradient(ink.base).map((hex) => lens(hex, false))}
          </div>
        </>}
        {mode === '精选' && CURATED_INK_GROUPS.map((group) => <section key={group.key}>{group.name}
          <div className="ocp-curated" role="group" aria-label={group.name}>
            {group.inks.map(({ code, name, hex }) => <button key={code} type="button" title={name} aria-label={`${name} ${hex}`}
              aria-pressed={ink.selected === hex} style={{ background: hex, color: contrastTextColor(hex) }} onClick={() => commit(inkState(hex))} />)}
          </div>
        </section>)}
        {mode === 'HSL' && <>{slider('h')}{slider('s')}{slider('l')}</>}
      </div>
      <div className="ocp-quick" role="group" aria-label="快捷墨水">
        <span>快捷墨水</span>{resolveQuickInks(recentColors).map((hex) => lens(hex, true))}
      </div>
    </LiquidSurface>
    <CanvasEyedropper active={picking} onPick={(value) => { setPicking(false); commit(inkState(value)); }} onCancel={() => setPicking(false)} />
  </>;
}
