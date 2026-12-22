export function hasUserSelection(
  host: { querySelector?: (selector: string) => unknown } | null,
): boolean;
export function rejectEmptySelectionDoubleClick(event: {
  currentTarget?: unknown;
  stopPropagation?: () => void;
}): void;
export function acceptConfirmBounds(
  host: { querySelector?: (selector: string) => unknown } | null,
  bounds: { width: number; height: number } | null | undefined,
): boolean;
export function libraryEmptyBoundsFallback(view: { width: number; height: number }): {
  x: number;
  y: number;
  width: number;
  height: number;
};
