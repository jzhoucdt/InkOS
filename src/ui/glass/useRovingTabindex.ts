import { useCallback, useRef, type KeyboardEvent } from 'react';

export type RovingOrientation = 'horizontal' | 'vertical' | 'both';

export interface UseRovingTabindexOptions {
  /** Total number of items in the composite widget. */
  count: number;
  /** Index of the currently active/selected item (-1 if none). */
  activeIndex: number;
  /** Optional predicate returning true when an item at `index` is disabled. */
  isDisabled?: (index: number) => boolean;
  /** Arrow-key navigation axis: 'horizontal', 'vertical', or 'both'. Defaults to 'horizontal'. */
  orientation?: RovingOrientation;
  /** Whether navigation wraps around from last to first and vice versa. Defaults to true. */
  loop?: boolean;
  /** Called when keyboard navigation moves to an enabled item index. */
  onActivate?: (index: number) => void;
}

export interface UseRovingTabindexResult {
  /** Returns `0` for the active roving tab stop and `-1` for all other items. */
  getTabIndex: (index: number) => 0 | -1;
  /** Ref callback to register each roving item DOM element. */
  setItemRef: (index: number) => (element: HTMLElement | null) => void;
  /** Keyboard handler supporting Arrow keys (per orientation), Home, and End. */
  onKeyDown: (event: KeyboardEvent<HTMLElement>, index: number) => void;
}

/**
 * Implements the WAI-ARIA roving tabindex pattern for composite widgets
 * (radio groups, tablists, toolbars) with a single Tab stop and arrow/Home/End navigation.
 */
export function useRovingTabindex({
  count,
  activeIndex,
  isDisabled,
  orientation = 'horizontal',
  loop = true,
  onActivate,
}: UseRovingTabindexOptions): UseRovingTabindexResult {
  const itemsRef = useRef<Array<HTMLElement | null>>([]);
  if (itemsRef.current.length > count) {
    itemsRef.current.length = count;
  }

  const disabledAt = useCallback(
    (index: number) => index < 0 || index >= count || Boolean(isDisabled?.(index)),
    [count, isDisabled],
  );

  // Determine the single index that participates in the Tab sequence.
  let tabStopIndex = -1;
  if (activeIndex >= 0 && activeIndex < count && !disabledAt(activeIndex)) {
    tabStopIndex = activeIndex;
  } else {
    for (let i = 0; i < count; i += 1) {
      if (!disabledAt(i)) {
        tabStopIndex = i;
        break;
      }
    }
  }

  const getTabIndex = useCallback(
    (index: number): 0 | -1 => (index === tabStopIndex ? 0 : -1),
    [tabStopIndex],
  );

  const setItemRef = useCallback(
    (index: number) => (element: HTMLElement | null) => {
      itemsRef.current[index] = element;
    },
    [],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, index: number) => {
      if (count <= 0 || event.altKey || event.ctrlKey || event.metaKey) return;

      const isPrev =
        (orientation !== 'vertical' && event.key === 'ArrowLeft')
        || (orientation !== 'horizontal' && event.key === 'ArrowUp');
      const isNext =
        (orientation !== 'vertical' && event.key === 'ArrowRight')
        || (orientation !== 'horizontal' && event.key === 'ArrowDown');
      const isHome = event.key === 'Home';
      const isEnd = event.key === 'End';

      if (!isPrev && !isNext && !isHome && !isEnd) return;

      let targetIndex = -1;

      if (isHome) {
        for (let i = 0; i < count; i += 1) {
          if (!disabledAt(i)) {
            targetIndex = i;
            break;
          }
        }
      } else if (isEnd) {
        for (let i = count - 1; i >= 0; i -= 1) {
          if (!disabledAt(i)) {
            targetIndex = i;
            break;
          }
        }
      } else {
        const direction = isNext ? 1 : -1;
        for (let offset = 1; offset <= count; offset += 1) {
          const candidate = index + direction * offset;
          const resolved = loop ? ((candidate % count) + count) % count : candidate;
          if (!loop && (resolved < 0 || resolved >= count)) break;
          if (!disabledAt(resolved)) {
            targetIndex = resolved;
            break;
          }
        }
      }

      if (targetIndex < 0) return;

      event.preventDefault();
      itemsRef.current[targetIndex]?.focus();
      onActivate?.(targetIndex);
    },
    [count, disabledAt, loop, onActivate, orientation],
  );

  return { getTabIndex, setItemRef, onKeyDown };
}
