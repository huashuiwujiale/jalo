export const limits = { left: { min: 196, max: 380 }, right: { min: 280, max: 660 } };
export type Side = keyof typeof limits;
export type Panels = { left?: number; right?: number; hideLeft?: boolean; hideRight?: boolean };

export function clampWidth(side: Side, width: number, max = limits[side].max) {
  return Math.max(limits[side].min, Math.min(Math.round(width), max));
}

export function parsePanels(raw: string | null): Panels {
  if (!raw) return {};
  try {
    const data = JSON.parse(raw);
    return {
      left: Number.isFinite(data?.left) ? clampWidth('left', data.left) : undefined,
      right: Number.isFinite(data?.right) ? clampWidth('right', data.right) : undefined,
      hideLeft: data?.hideLeft === true, hideRight: data?.hideRight === true,
    };
  } catch { return {}; }
}

// Compute temporary bounds without losing the user's widths when the window shrinks.
export function panelLayout(panels: Panels, viewport: number, project: boolean) {
  const available = viewport - 500;
  const rightVisible = project && !panels.hideRight;
  const small = viewport <= 1200;
  const left = panels.hideLeft ? 0 : clampWidth('left', panels.left ?? (small ? 210 : 236),
    Math.min(limits.left.max, available - (rightVisible ? limits.right.min : 0)));
  const maxRight = Math.min(limits.right.max, available - left);
  const right = rightVisible ? clampWidth('right', panels.right ?? (small ? 290 : 330), maxRight) : 0;
  return { left, right, maxLeft: Math.min(limits.left.max, available - right), maxRight };
}
