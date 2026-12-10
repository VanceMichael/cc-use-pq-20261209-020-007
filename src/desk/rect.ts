import { integer } from '../errors.js';

/** Axis-aligned rectangle in paper / assembled-sheet coordinates. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function rect(value: unknown, label: string, max = 512): Rect {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}需要矩形对象`);
  }
  const r = value as Record<string, unknown>;
  return {
    x: integer(r.x, 0, max - 1, `${label}横坐标`),
    y: integer(r.y, 0, max - 1, `${label}纵坐标`),
    width: integer(r.width, 1, max, `${label}宽`),
    height: integer(r.height, 1, max, `${label}高`),
  };
}

export function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function rectArea(r: Rect): number {
  return r.width * r.height;
}

/** Intersection of two rectangles, or null when they do not overlap. */
export function intersectRect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Pieces of `a` that are not covered by `b`. The result is a deterministic
 * set of up to four axis-aligned strips (left, right, top, bottom).
 */
export function subtractRect(a: Rect, b: Rect): Rect[] {
  const overlap = intersectRect(a, b);
  if (!overlap) return [{ ...a }];
  const pieces: Rect[] = [];
  // Left strip.
  if (overlap.x > a.x) {
    pieces.push({ x: a.x, y: a.y, width: overlap.x - a.x, height: a.height });
  }
  // Right strip.
  const rightStart = overlap.x + overlap.width;
  const aRight = a.x + a.width;
  if (rightStart < aRight) {
    pieces.push({ x: rightStart, y: a.y, width: aRight - rightStart, height: a.height });
  }
  // Top strip (between the left/right strips above, so use the overlap width).
  if (overlap.y > a.y) {
    pieces.push({ x: overlap.x, y: a.y, width: overlap.width, height: overlap.y - a.y });
  }
  // Bottom strip.
  const bottomStart = overlap.y + overlap.height;
  const aBottom = a.y + a.height;
  if (bottomStart < aBottom) {
    pieces.push({ x: overlap.x, y: bottomStart, width: overlap.width, height: aBottom - bottomStart });
  }
  return pieces.filter(piece => piece.width > 0 && piece.height > 0);
}

/** Remove every part of `a` covered by any of `cuts`. */
export function subtractMany(a: Rect, cuts: readonly Rect[]): Rect[] {
  let pieces: Rect[] = [{ ...a }];
  for (const cut of cuts) {
    const next: Rect[] = [];
    for (const piece of pieces) next.push(...subtractRect(piece, cut));
    pieces = next;
  }
  return pieces;
}

/** Bounding box of a non-empty list of rectangles. */
export function unionRect(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.width);
    y1 = Math.max(y1, r.y + r.height);
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
