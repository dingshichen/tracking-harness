import type { FloatingPlacement, FloatingRectLike } from "./FloatingMenu.js";

const MENU_VERTICAL_PADDING_PX = 12;
const OPTION_ROW_HEIGHT_PX = 30;
const GROUP_LABEL_HEIGHT_PX = 24;
const GROUP_DIVIDER_HEIGHT_PX = 9;
const MIN_ADAPTIVE_COLUMN_WIDTH_PX = 196;
const MAX_ADAPTIVE_COLUMNS = 5;

export interface AdaptiveSelectGroupInput<T> {
  label?: string;
  options: readonly T[];
}

export interface AdaptiveSelectOptionItem<T> {
  option: T;
  flatIndex: number;
  groupIndex: number;
}

export interface AdaptiveSelectGroupSegment<T> {
  key: string;
  label?: string;
  isContinuation?: boolean;
  items: AdaptiveSelectOptionItem<T>[];
}

export type AdaptiveSelectColumn<T> = AdaptiveSelectGroupSegment<T>[];

export interface AdaptiveSelectLayout<T> {
  columnCount: number;
  maxColumns: number;
  columns: AdaptiveSelectColumn<T>[];
}

interface IndexedGroup<T> {
  groupIndex: number;
  label?: string;
  items: AdaptiveSelectOptionItem<T>[];
}

/**
 * 估算单列所有分组段渲染后的纵向高度（px）。
 * @author ding.shichen
 */
export function estimateAdaptiveColumnHeight<T>(
  segments: readonly AdaptiveSelectGroupSegment<T>[]
): number {
  let height = MENU_VERTICAL_PADDING_PX;
  segments.forEach((seg, idx) => {
    if (idx > 0) height += GROUP_DIVIDER_HEIGHT_PX;
    if (seg.label) height += GROUP_LABEL_HEIGHT_PX;
    height += seg.items.length * OPTION_ROW_HEIGHT_PX;
  });
  return height;
}

/**
 * 根据触发器位置与视口尺寸，计算自适应浮层菜单可用的纵向与横向空间。
 * @author ding.shichen
 */
export function computeSelectAvailableSpace(
  anchorRect: FloatingRectLike | null,
  viewport: { width: number; height: number },
  options: {
    placement?: FloatingPlacement;
    margin?: number;
    gap?: number;
    reservedVerticalPx?: number;
  } = {}
): { availableHeight: number; availableWidth: number } {
  const {
    placement = "bottom-start",
    margin = 8,
    gap = 6,
    reservedVerticalPx = 0
  } = options;

  const vpW = viewport.width > 0 ? viewport.width : 1024;
  const vpH = viewport.height > 0 ? viewport.height : 768;
  const availableWidth = Math.max(200, vpW - margin * 2);

  const hasMeasuredAnchor = Boolean(
    anchorRect &&
      (anchorRect.width > 0 ||
        anchorRect.height > 0 ||
        anchorRect.top !== 0 ||
        anchorRect.bottom !== 0)
  );

  if (!anchorRect || !hasMeasuredAnchor) {
    return {
      availableHeight: Math.max(160, vpH - margin * 2 - gap - reservedVerticalPx),
      availableWidth
    };
  }

  const spaceAbove = Math.max(0, anchorRect.top - gap - margin);
  const spaceBelow = Math.max(0, vpH - anchorRect.bottom - gap - margin);
  const preferTop = placement.startsWith("top");
  const primarySpace = preferTop ? spaceAbove : spaceBelow;
  const rawAvailable = Math.max(primarySpace, spaceAbove, spaceBelow);

  return {
    availableHeight: Math.max(160, Math.floor(rawAvailable - reservedVerticalPx)),
    availableWidth
  };
}

function buildIndexedGroups<T>(
  groups: readonly AdaptiveSelectGroupInput<T>[]
): IndexedGroup<T>[] {
  const result: IndexedGroup<T>[] = [];
  let flatIndex = 0;
  groups.forEach((group, groupIndex) => {
    if (group.options.length === 0) return;
    const items: AdaptiveSelectOptionItem<T>[] = group.options.map((option) => ({
      option,
      flatIndex: flatIndex++,
      groupIndex
    }));
    result.push({
      groupIndex,
      label: group.label,
      items
    });
  });
  return result;
}

function tryPackWholeGroups<T>(
  groups: readonly IndexedGroup<T>[],
  columnCount: number,
  heightLimit: number
): AdaptiveSelectColumn<T>[] | null {
  const columns: AdaptiveSelectColumn<T>[] = [];
  let current: AdaptiveSelectColumn<T> = [];
  let currentHeight = MENU_VERTICAL_PADDING_PX;

  for (const group of groups) {
    const divider = current.length > 0 ? GROUP_DIVIDER_HEIGHT_PX : 0;
    const groupHeight =
      (group.label ? GROUP_LABEL_HEIGHT_PX : 0) + group.items.length * OPTION_ROW_HEIGHT_PX;

    if (current.length > 0 && currentHeight + divider + groupHeight > heightLimit) {
      columns.push(current);
      current = [];
      currentHeight = MENU_VERTICAL_PADDING_PX;
    }

    if (currentHeight + groupHeight > heightLimit) {
      return null;
    }

    const nextDivider = current.length > 0 ? GROUP_DIVIDER_HEIGHT_PX : 0;
    current.push({
      key: `${group.groupIndex}-0`,
      label: group.label,
      items: group.items
    });
    currentHeight += nextDivider + groupHeight;

    if (columns.length + 1 > columnCount) {
      return null;
    }
  }

  if (current.length > 0) {
    columns.push(current);
  }
  return columns.length <= columnCount ? columns : null;
}

function packWholeGroupsOptimal<T>(
  groups: readonly IndexedGroup<T>[],
  columnCount: number,
  availableHeight: number
): AdaptiveSelectColumn<T>[] | null {
  if (groups.length < columnCount) return null;
  const ceilingPack = tryPackWholeGroups(groups, columnCount, availableHeight);
  if (!ceilingPack) return null;

  let lo = MENU_VERTICAL_PADDING_PX;
  let hi = availableHeight;
  for (const group of groups) {
    const h =
      MENU_VERTICAL_PADDING_PX +
      (group.label ? GROUP_LABEL_HEIGHT_PX : 0) +
      group.items.length * OPTION_ROW_HEIGHT_PX;
    if (h > lo) lo = h;
  }

  let best = ceilingPack;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = tryPackWholeGroups(groups, columnCount, mid);
    if (candidate) {
      best = candidate;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return best;
}

function partitionItemsBalanced<T>(
  groups: readonly IndexedGroup<T>[],
  columnCount: number
): AdaptiveSelectColumn<T>[] {
  const flatEntries: Array<{
    groupIndex: number;
    label?: string;
    isFirstInGroup: boolean;
    item: AdaptiveSelectOptionItem<T>;
  }> = [];

  for (const group of groups) {
    group.items.forEach((item, idx) => {
      flatEntries.push({
        groupIndex: group.groupIndex,
        label: group.label,
        isFirstInGroup: idx === 0,
        item
      });
    });
  }

  const effectiveCols = Math.max(1, Math.min(columnCount, flatEntries.length));
  if (effectiveCols <= 1) {
    return [
      groups.map((group) => ({
        key: `${group.groupIndex}-0`,
        label: group.label,
        items: group.items
      }))
    ];
  }

  const singleSegments: AdaptiveSelectGroupSegment<T>[] = groups.map((group) => ({
    key: `${group.groupIndex}-0`,
    label: group.label,
    items: group.items
  }));
  const totalContentHeight =
    estimateAdaptiveColumnHeight(singleSegments) - MENU_VERTICAL_PADDING_PX;
  const targetColContentHeight = totalContentHeight / effectiveCols;

  const columns: AdaptiveSelectColumn<T>[] = [];
  let currentSegments: AdaptiveSelectGroupSegment<T>[] = [];
  let currentContentHeight = 0;
  let continuationSeq = 0;

  const pushCurrentColumn = () => {
    if (currentSegments.length > 0) {
      columns.push(currentSegments);
      currentSegments = [];
      currentContentHeight = 0;
    }
  };

  for (let i = 0; i < flatEntries.length; i++) {
    const entry = flatEntries[i]!;
    const remainingItems = flatEntries.length - i;
    const remainingColsAfterCurrent = effectiveCols - columns.length - 1;

    const lastSegment = currentSegments[currentSegments.length - 1];
    const sameGroupAsLast = Boolean(
      lastSegment && lastSegment.items[0]?.groupIndex === entry.groupIndex
    );

    const addedHeight = sameGroupAsLast
      ? OPTION_ROW_HEIGHT_PX
      : (currentSegments.length > 0 ? GROUP_DIVIDER_HEIGHT_PX : 0) +
        (entry.label ? GROUP_LABEL_HEIGHT_PX : 0) +
        OPTION_ROW_HEIGHT_PX;

    const mustAdvanceToFillRemainingCols =
      remainingColsAfterCurrent > 0 &&
      currentSegments.length > 0 &&
      remainingItems <= remainingColsAfterCurrent;

    const exceedsTarget =
      remainingColsAfterCurrent > 0 &&
      currentSegments.length > 0 &&
      currentContentHeight + addedHeight > targetColContentHeight &&
      (currentContentHeight >= targetColContentHeight ||
        currentContentHeight + addedHeight - targetColContentHeight >
          targetColContentHeight - currentContentHeight);

    if (mustAdvanceToFillRemainingCols || exceedsTarget) {
      pushCurrentColumn();
    }

    const activeLastSegment = currentSegments[currentSegments.length - 1];
    if (activeLastSegment && activeLastSegment.items[0]?.groupIndex === entry.groupIndex) {
      activeLastSegment.items.push(entry.item);
      currentContentHeight += OPTION_ROW_HEIGHT_PX;
    } else {
      const divider = currentSegments.length > 0 ? GROUP_DIVIDER_HEIGHT_PX : 0;
      const isContinuation = !entry.isFirstInGroup && Boolean(entry.label);
      continuationSeq += 1;
      currentSegments.push({
        key: `${entry.groupIndex}-${continuationSeq}`,
        label: entry.label,
        isContinuation,
        items: [entry.item]
      });
      currentContentHeight +=
        divider + (entry.label ? GROUP_LABEL_HEIGHT_PX : 0) + OPTION_ROW_HEIGHT_PX;
    }
  }

  pushCurrentColumn();
  return columns;
}

/**
 * 将分组选项按可用视口高度与宽度自适应排布为单列或多列，确保无需滚动条即可展示全部选项。
 * @author ding.shichen
 */
export function computeAdaptiveSelectLayout<T>(
  groups: readonly AdaptiveSelectGroupInput<T>[],
  availableHeight: number,
  availableWidth: number,
  extraColumns = 0
): AdaptiveSelectLayout<T> {
  const indexedGroups = buildIndexedGroups(groups);
  const totalItems = indexedGroups.reduce((sum, g) => sum + g.items.length, 0);
  if (totalItems === 0) {
    return { columnCount: 1, maxColumns: 1, columns: [] };
  }

  const singleColumn: AdaptiveSelectColumn<T> = indexedGroups.map((group) => ({
    key: `${group.groupIndex}-0`,
    label: group.label,
    items: group.items
  }));

  const maxColsByWidth = Math.max(
    1,
    Math.floor(Math.max(availableWidth - 16, MIN_ADAPTIVE_COLUMN_WIDTH_PX) / MIN_ADAPTIVE_COLUMN_WIDTH_PX)
  );
  const maxColumns = Math.max(1, Math.min(MAX_ADAPTIVE_COLUMNS, totalItems, maxColsByWidth));

  const buildForColumnCount = (cols: number): AdaptiveSelectColumn<T>[] => {
    if (cols <= 1) return [singleColumn];
    return (
      packWholeGroupsOptimal(indexedGroups, cols, availableHeight) ??
      partitionItemsBalanced(indexedGroups, cols)
    );
  };

  let baseCols = 1;
  if (estimateAdaptiveColumnHeight(singleColumn) > availableHeight && maxColumns > 1) {
    baseCols = maxColumns;
    for (let cols = 2; cols <= maxColumns; cols++) {
      const candidate = buildForColumnCount(cols);
      const tallest = Math.max(...candidate.map((col) => estimateAdaptiveColumnHeight(col)));
      if (tallest <= availableHeight) {
        baseCols = cols;
        break;
      }
    }
  }

  const finalCols = Math.max(1, Math.min(maxColumns, baseCols + Math.max(0, extraColumns)));
  const columns = buildForColumnCount(finalCols);

  return {
    columnCount: Math.max(1, columns.length),
    maxColumns,
    columns
  };
}

/**
 * 在多列自适应菜单中按左右方向键跳转到相邻列同一行位置。
 * @author ding.shichen
 */
export function findAdjacentColumnOptionIndex<T>(
  columns: readonly AdaptiveSelectColumn<T>[],
  currentFlatIndex: number,
  direction: -1 | 1,
  isDisabled: (option: T) => boolean
): number {
  if (columns.length <= 1) return currentFlatIndex;

  const colItems = columns.map((col) => col.flatMap((seg) => seg.items));
  let curCol = -1;
  let curRow = -1;

  for (let c = 0; c < colItems.length; c++) {
    const idx = colItems[c]!.findIndex((entry) => entry.flatIndex === currentFlatIndex);
    if (idx >= 0) {
      curCol = c;
      curRow = idx;
      break;
    }
  }

  if (curCol < 0) {
    const firstEnabled = colItems.flat().find((entry) => !isDisabled(entry.option));
    return firstEnabled ? firstEnabled.flatIndex : currentFlatIndex;
  }

  for (let offset = 1; offset < colItems.length; offset++) {
    const targetColIdx = (curCol + direction * offset + colItems.length) % colItems.length;
    const targetItems = colItems[targetColIdx]!;
    if (targetItems.length === 0) continue;

    const clampedRow = Math.min(curRow, targetItems.length - 1);
    if (!isDisabled(targetItems[clampedRow]!.option)) {
      return targetItems[clampedRow]!.flatIndex;
    }
    for (let delta = 1; delta < targetItems.length; delta++) {
      const down = clampedRow + delta;
      if (down < targetItems.length && !isDisabled(targetItems[down]!.option)) {
        return targetItems[down]!.flatIndex;
      }
      const up = clampedRow - delta;
      if (up >= 0 && !isDisabled(targetItems[up]!.option)) {
        return targetItems[up]!.flatIndex;
      }
    }
  }

  return currentFlatIndex;
}
