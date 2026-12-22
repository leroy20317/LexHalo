export function sourceBounds(
  bounds: { x: number; y: number; width: number; height: number },
  view: { width: number; height: number },
  source: { width: number; height: number },
): { x: number; y: number; width: number; height: number };

export function computeActionBarPosition(
  bounds: { x: number; y: number; width: number; height: number },
  view: { width: number; height: number },
  barSize: { width: number; height: number },
  margin?: number,
  gap?: number,
): { left: number; top: number; maxWidth: number };
