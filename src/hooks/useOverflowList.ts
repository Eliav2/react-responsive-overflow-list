// Headless hook driving the responsive-overflow-list measurement state machine.
// Mirrors the original `OverflowList` primitive's logic exactly so that any consumer —
// the JSX `OverflowList` wrapper or a custom layout (e.g. FilterChipBar) — gets
// identical visible/hidden item behaviour.
//
// Technical details:
// Uses a three-phases approach:
// 1. "measuring" renders all items to calculate positions,
// 2. "measuring overflow" render all items fit in the container, try to add the overflow indicator item to the container. check if it opens a new row, if so, remove the last item from the last row.
// 3. "normal" phase shows only what fits within constraints. (this is the stable state that we want to keep)

import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { getContentSignature, getRowPositionsData, isSameContentSignature } from "../utils";
import { useChildrenResizeObserver } from "./useChildrenResizeObserver";
import { useIsoLayoutEffect } from "./useIsoLayoutEffect";
import { useResizeObserver } from "./useResizeObserver";

export type OverflowListPhase = "normal" | "measuring" | "measuring-overflow-indicator";

export interface UseOverflowListOptions {
  /** Total number of items the consumer wants to render. */
  itemCount: number;
  /** Max rows the items are allowed to occupy. Default 1. */
  maxRows?: number;
  /** Hard cap on visible items. Default 100. */
  maxVisibleItems?: number;
  /**
   * After the container dimensions change, flush the state immediately (default is true).
   * If true, using flushSync to update the state immediately - this can affect performance but avoid flickering.
   * If false, using requestAnimationFrame to update the state - this avoid forced reflow and improve performance.
   */
  flushImmediately?: boolean;
  /**
   * Also re-measure when an item's own size changes without a render (default false).
   *
   * Item sizes normally change as part of a render, and the per-commit content check already covers that. The
   * gap is a size change React is not involved in at all: a web font swapping in, an image inside an item
   * finishing its load, a CSS transition on an item's width, a user dragging a resize handle. Nothing renders,
   * so nothing checks, and the visible count stays whatever it was.
   *
   * That gap is often hidden. When items grow enough to wrap, the container itself gets taller, its own
   * ResizeObserver reports that, and a pass runs. It only stays broken when the container's box cannot change:
   * a fixed-height bar, or any change that shrinks items, since shrinking never wraps.
   *
   * Off by default because it means a ResizeObserver over every child. Measured in Chrome at 100 items, the
   * cost is not detectable, since a pass waits for the sizes to hold still (identical frame times to off), but
   * it is still work a list that never needs it should not do.
   */
  observeItemSizes?: boolean;
}

export interface UseOverflowListReturn<
  TContainer extends HTMLElement = HTMLElement,
  TOverflow extends HTMLElement = HTMLElement,
> {
  /** Attach to the flex-wrap container that holds the items. */
  containerRef: React.RefObject<TContainer | null>;
  /** Attach to the overflow indicator element so its width is measured. */
  overflowIndicatorRef: React.RefObject<TOverflow | null>;
  /** Final visible count = visibleCount - subtractCount (matches original primitive's `finalVisibleCount`). */
  visibleCount: number;
  /** Number of items hidden by the overflow indicator (items.length - visibleCount). */
  hiddenCount: number;
  /** Current measurement phase — consumers must use this to decide item visibility. */
  phase: OverflowListPhase;
  /**
   * True when the overflow indicator should be rendered. False during the initial
   * "measuring" phase so all items can be measured without the indicator interfering.
   */
  showOverflow: boolean;
}

export function useOverflowList<
  TContainer extends HTMLElement = HTMLElement,
  TOverflow extends HTMLElement = HTMLElement,
>({
  itemCount,
  maxRows = 1,
  maxVisibleItems = 100,
  flushImmediately = true,
  observeItemSizes = false,
}: UseOverflowListOptions): UseOverflowListReturn<TContainer, TOverflow> {
  const [visibleCount, setVisibleCount] = useState(itemCount);
  const [subtractCount, setSubtractCount] = useState(0);
  const [phase, setPhase] = useState<OverflowListPhase>("normal");

  const containerRef = useRef<TContainer | null>(null);
  const overflowIndicatorRef = useRef<TOverflow | null>(null);

  const finalVisibleCount = visibleCount - subtractCount;
  const overflowCount = itemCount - finalVisibleCount;
  const showOverflow = overflowCount > 0 && phase !== "measuring";

  // Unified method that handles both growing and shrinking
  // this function is called in measuring phase, and it is used to measure how many items can fit in the container
  const countVisibleItems = () => {
    const rowData = getRowPositionsData(containerRef, overflowIndicatorRef);
    if (!rowData) return;

    const { itemsSizesMap, rowPositions } = rowData;

    // edge case: if only 1 item is given, check if its width is bigger than the container width, if so set the maxRows to 0 (there is not enough space for the item, so we showing overflow indicator)
    if (itemCount === 1) {
      const itemRef = itemsSizesMap[rowPositions[0]].elements.values().next().value;
      const containerWidth = containerRef.current?.getBoundingClientRect().width ?? 0;
      const itemWidth = itemRef?.getBoundingClientRect().width ?? 0;

      if (itemWidth > containerWidth) {
        setVisibleCount(0);
      } else setVisibleCount(1);
      return;
    }

    // Only take up to maxRows
    const visibleRowPositions = rowPositions.slice(0, maxRows);

    // only items in rows that conform to the maxRows constraint can be visible
    let fittingCount = visibleRowPositions.reduce((acc, position) => {
      return acc + itemsSizesMap[position].elements.size;
    }, 0);

    // Ensure we respect maxVisibleItems
    fittingCount = Math.min(fittingCount, maxVisibleItems);

    // Only update state if the number of visible items has changed
    setVisibleCount(fittingCount);
  };

  const updateOverflowIndicator = () => {
    // Nothing left to subtract—either we already hid every visible item or there were none to begin with.
    // Avoid looping indefinitely by exiting early.
    if (finalVisibleCount <= 0) {
      return false;
    }

    if (!containerRef.current || !overflowIndicatorRef.current) return false;
    const rowData = getRowPositionsData(containerRef, overflowIndicatorRef);
    if (!rowData) return false;

    const { rowPositions, itemsSizesMap } = rowData;

    const overflowRect = overflowIndicatorRef.current.getBoundingClientRect();
    const overflowMiddleY = overflowRect.top + overflowRect.height / 2;
    const lastRowTop = rowPositions[rowPositions.length - 1];
    const lastRow = itemsSizesMap[lastRowTop];

    // The visible items themselves may occupy more than maxRows once the container
    // settles at its final (narrower) width — countVisibleItems measured them while
    // all items were rendered (a wider container if it is a content-sized flex item).
    const itemRowCount = rowPositions.length;

    // Subtract if either the visible items overflow maxRows, or the overflow
    // indicator opens a new row past the last item row: below it, or above it
    // when rows stack upwards (`flex-wrap: wrap-reverse`).
    // An indicator without a box (`display: contents` or `display: none`) is on no row. Its rect reads as all
    // zeros, which is past the last row at most scroll positions and would subtract until no item is left.
    const hasBox = overflowIndicatorRef.current.getClientRects().length > 0;
    const isBelowLastRow = overflowMiddleY > lastRow.bottom;
    // Looked for only when rows stack upwards: in any other list an indicator above the items is on their line,
    // aligned apart from them (`align-self`). Both edges are compared, because an indicator with no height at
    // the top of the last row ends where that row starts.
    const isAboveLastRow =
      getComputedStyle(containerRef.current).flexWrap === "wrap-reverse" &&
      Math.round(overflowRect.top) < lastRow.top &&
      Math.round(overflowRect.bottom) <= lastRow.top;
    const indicatorOpensNewRow = hasBox && (isBelowLastRow || isAboveLastRow);
    if (itemRowCount > maxRows || indicatorOpensNewRow) {
      setSubtractCount((c) => c + 1);
      return true;
    }
    return false;
  };

  // Reset state when items change
  useIsoLayoutEffect(() => {
    setPhase("measuring");
    setVisibleCount(itemCount);
    setSubtractCount(0);
  }, [itemCount, maxRows]);

  useIsoLayoutEffect(() => {
    // in measurement, evaluate results
    if (phase === "measuring") {
      countVisibleItems();
      setPhase("measuring-overflow-indicator");
    }
  }, [phase]);

  useIsoLayoutEffect(() => {
    // After placing the overflow indicator, evaluate if it ends up opening a new row
    if (phase === "measuring-overflow-indicator") {
      const updateWasNeeded = updateOverflowIndicator();
      if (!updateWasNeeded) {
        setPhase("normal");
      }
    }
  }, [phase, subtractCount]);

  // if the container dimensions change, re-measure
  const containerDims = useResizeObserver(containerRef, flushImmediately);
  useIsoLayoutEffect(() => {
    if (phase === "normal") {
      setPhase("measuring");
      setSubtractCount(0);
    }
  }, [containerDims]);

  // The container's ResizeObserver only reports the container's *own* box. Items that change size while
  // the container's box stays put (a counter badge growing from `9` to `10` in a fixed-height tab bar)
  // therefore never trigger a new pass, and the visible count stays stale — see
  // https://github.com/Eliav2/react-responsive-overflow-list/issues/21.
  //
  // So while settled, keep a signature of the sizes we settled at and compare it after every render. Any
  // difference means the items are no longer the size the current visible count was chosen for, in either
  // direction: grown past the row, or shrunk so that more of them would now fit.
  //
  // Deliberately has no dependency array — the whole point is to run on every commit, since the size
  // change that matters is invisible to any dependency we could list. Recording and comparing both read
  // the same settled DOM, so a pass that changes nothing externally records a matching signature and does
  // not re-enter measuring.
  const settledSignatureRef = useRef<number[] | null>(null);
  const checkContentSignature = () => {
    if (phase !== "normal") {
      // Mid-pass: whatever we recorded belongs to the previous settled layout.
      settledSignatureRef.current = null;
      return;
    }

    const signature = getContentSignature(containerRef);
    if (!signature) return;

    const settled = settledSignatureRef.current;
    if (!settled) {
      settledSignatureRef.current = signature;
      return;
    }

    // Compared exactly, with no tolerance. An unchanged layout reads back bit-identical (measured: zero
    // drift over 300 frames), while a real change can be tiny — a counter going from `5` to `6` in a font
    // with proportional digits, `system-ui` included, moves the width by as little as 0.008px. Any
    // tolerance would discard those to guard against jitter that does not occur.
    if (!isSameContentSignature(signature, settled)) {
      settledSignatureRef.current = null;
      setPhase("measuring");
      setSubtractCount(0);
    }
  };

  useIsoLayoutEffect(checkContentSignature);

  // `observeItemSizes` opts into running that same check when an item's box changes with no render at all.
  // The check decides everything, which is what keeps this from looping: settling hides the overflowed items,
  // hiding them notifies the observer, but hidden children are excluded from the signature, so the signature
  // it computes matches the one just recorded and the check does nothing.
  //
  // Flushed the same way a container resize is, and for the same reason. The observer runs its callback inside
  // an animation frame, before that frame paints, so committing synchronously there lands the corrected count
  // in the frame that is about to be drawn. Left as a scheduled update, the frame can paint the pre-correction
  // layout first, which is visible as the overflowing item appearing for a beat before it folds into the
  // indicator. Note this is only about the frame the wait ends on: while sizes are still moving there is
  // deliberately no pass at all, so the stale layout during a drag is expected and is what keeps it cheap.
  useChildrenResizeObserver(containerRef, observeItemSizes, () => {
    if (flushImmediately) flushSync(checkContentSignature);
    else checkContentSignature();
  });

  return {
    containerRef,
    overflowIndicatorRef,
    visibleCount: finalVisibleCount,
    hiddenCount: overflowCount,
    phase,
    showOverflow,
  };
}
