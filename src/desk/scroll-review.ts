import { integer, reject } from '../errors.js';
import { finger } from '../plate/binary.js';
import { scanPlate, encodePlate, type Ink, type PlateDraft, type PlateScan } from '../plate/format.js';
import {
  assembleChunks,
  type AssemblyReport,
  type AssembleArrival,
  type AssembleOptions,
} from './assemble.js';

export interface FullPlateGrid {
  readonly width: number;
  readonly height: number;
  readonly ink: Ink;
  readonly digest: string;
  /** null 表示整版中该行损坏、没有有效色量。 */
  readonly rows: readonly (readonly (number | null)[])[];
}

export function draftToGrid(draft: PlateDraft): FullPlateGrid {
  return {
    width: draft.width,
    height: draft.height,
    ink: draft.ink,
    digest: finger(encodePlate(draft)),
    rows: draft.rows.map(row => Array.from(row)),
  };
}

export function scanToGrid(scan: PlateScan): FullPlateGrid {
  return {
    width: scan.header.width,
    height: scan.header.height,
    ink: scan.header.ink,
    digest: scan.fingerprint,
    rows: scan.lines.map(line => (
      line.status === 'ok' ? Array.from(line.values) : Array<number | null>(scan.header.width).fill(null)
    )),
  };
}

export function fullPlateGrid(bytes: Buffer): FullPlateGrid {
  return scanToGrid(scanPlate(bytes));
}

export interface CellDifference {
  readonly x: number;
  readonly y: number;
  readonly full: number | null;
  readonly assembled: number | null;
}

export interface ScrollComparison {
  readonly ink: Ink;
  readonly width: number;
  readonly height: number;
  readonly fullDigest: string;
  readonly assembledDigest: string;
  /** 所有单元格都被双方证实且色量完全一致。 */
  readonly sameRaster: boolean;
  readonly cells: {
    readonly total: number;
    readonly equal: number;
    readonly differing: number;
    readonly unknownAssembled: number;
    readonly unknownFull: number;
  };
  /** 前 64 处差异的明细，总数见 differingCount。 */
  readonly differing: readonly CellDifference[];
  readonly differingCount: number;
  readonly inkAmount: { readonly full: number; readonly assembled: number; readonly delta: number };
  readonly active: { readonly full: number; readonly assembled: number };
  readonly knownClear: { readonly full: number; readonly assembled: number };
}

const detailLimit = 64;

/**
 * 把拼合报告的画布与当前整版逐格对照。数值相同只是对照结果；
 * 拼合侧的 null（未证）与整版侧的坏行 null 都不会被算作一致空白。
 */
export function compareScroll(report: AssemblyReport, full: FullPlateGrid): ScrollComparison {
  const sheet = report.scroll.sheet;
  if (full.width !== sheet.width || full.height !== sheet.height) {
    reject('range', `原整版尺寸 ${full.width}×${full.height} 与拼合长幅 ${sheet.width}×${sheet.height} 不同，不能对照`);
  }
  if (full.ink !== report.scroll.ink) {
    reject('range', `原整版印色 ${full.ink} 与分块印色 ${report.scroll.ink} 不同，不能对照`);
  }
  const assembled = report.canvas.rows;
  let equal = 0;
  let differing = 0;
  let unknownAssembled = 0;
  let unknownFull = 0;
  let fullAmount = 0;
  let assembledAmount = 0;
  let fullActive = 0;
  let assembledActive = 0;
  let fullClear = 0;
  let assembledClear = 0;
  const details: CellDifference[] = [];
  for (let y = 0; y < full.height; y += 1) {
    for (let x = 0; x < full.width; x += 1) {
      const f = full.rows[y]![x] ?? null;
      const a = assembled[y]![x] ?? null;
      if (f === null) unknownFull += 1;
      else {
        fullAmount += f;
        if (f === 0) fullClear += 1;
        else fullActive += 1;
      }
      if (a === null) unknownAssembled += 1;
      else {
        assembledAmount += a;
        if (a === 0) assembledClear += 1;
        else assembledActive += 1;
      }
      if (f !== null && a !== null && f === a) {
        equal += 1;
      } else if (f !== null && a !== null && f !== a) {
        differing += 1;
        if (details.length < detailLimit) details.push({ x, y, full: f, assembled: a });
      } else if (f !== a) {
        // One side is unverified: record as a difference for review detail.
        if (details.length < detailLimit) details.push({ x, y, full: f, assembled: a });
      }
    }
  }
  const total = full.width * full.height;
  return {
    ink: full.ink,
    width: full.width,
    height: full.height,
    fullDigest: full.digest,
    assembledDigest: report.canvasDigest,
    sameRaster: differing === 0 && unknownAssembled === 0 && unknownFull === 0,
    cells: { total, equal, differing, unknownAssembled, unknownFull },
    differing: details,
    differingCount: total - equal,
    inkAmount: { full: fullAmount, assembled: assembledAmount, delta: assembledAmount - fullAmount },
    active: { full: fullActive, assembled: assembledActive },
    knownClear: { full: fullClear, assembled: assembledClear },
  };
}

export interface ScrollReview {
  readonly assembly: AssemblyReport;
  readonly comparison: ScrollComparison;
  readonly verdict: 'ready' | 'review';
  readonly handoverable: boolean;
}

export function reviewScrollGrid(
  arrivals: readonly AssembleArrival[],
  full: FullPlateGrid,
  options: AssembleOptions = {},
): ScrollReview {
  const assembly = assembleChunks(arrivals, options);
  const comparison = compareScroll(assembly, full);
  const handoverable = assembly.status === 'ready' && comparison.sameRaster;
  return { assembly, comparison, verdict: handoverable ? 'ready' : 'review', handoverable };
}

export function reviewScroll(
  arrivals: readonly AssembleArrival[],
  fullBytes: Buffer,
  options: AssembleOptions = {},
): ScrollReview {
  integer(arrivals.length, 1, 64, '分块到件数');
  return reviewScrollGrid(arrivals, fullPlateGrid(fullBytes), options);
}

/** 名称别名：分块拼合并与原整版对照的交接复核。 */
export const reviewChunks = reviewScroll;
