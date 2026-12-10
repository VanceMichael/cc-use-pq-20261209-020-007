import { integer, reject } from '../errors.js';
import { finger } from '../plate/binary.js';
import { maxChunks, scanChunk } from '../plate/chunk.js';
import type { Ink, PlateDraft } from '../plate/format.js';
import { encodePlate } from '../plate/format.js';
import type { Point } from '../desk/registration.js';
import { inBox, placed, transformed, type Layer, type Rotation } from '../desk/layout.js';
import { intersectRect, subtractMany, type Rect } from './rect.js';

export type AssemblyStatus = 'ready' | 'partial' | 'review';
export type PendingKind =
  | 'missing-chunk'
  | 'unreadable'
  | 'calibration'
  | 'source'
  | 'position'
  | 'damaged'
  | 'conflict'
  | 'index';

export interface BadRowNote {
  readonly line: number;
  readonly reason: string;
  readonly detail: string;
}

export interface PendingItem {
  readonly kind: PendingKind;
  readonly text: string;
  readonly chunks?: readonly string[];
  readonly box?: Rect;
  readonly rows?: readonly number[];
  readonly indices?: readonly number[];
  readonly name?: string;
}

export interface ProviderRef {
  readonly key: string;
  readonly studio: string;
  readonly label?: string;
  readonly fingerprint: string;
  readonly index: number;
}

export interface ChunkView {
  readonly key: string;
  readonly arrivalNames: readonly string[];
  readonly name: string;
  readonly studio: string;
  readonly label?: string;
  readonly id: string;
  readonly revision: number;
  readonly ink: Ink;
  readonly index: number;
  readonly count: number;
  readonly fingerprint: string;
  /** 分割计划声明的纸面位置。 */
  readonly declared: Rect;
  /** 按（已核验的）校准变换落到整纸后的实际占据矩形。 */
  readonly effective: Rect;
  readonly rotate: Rotation;
  readonly offset: Point;
  readonly calibrated: boolean;
  readonly calibrationVerified: boolean;
  readonly calibrationReason?: string;
  readonly tolerance?: number;
  readonly badRows: readonly BadRowNote[];
  readonly okLines: number;
  readonly contributions: number;
  readonly outOfBounds: number;
  readonly outOfBoundsFirst?: Point;
}

export interface SegmentStats {
  readonly area: number;
  readonly proven: number;
  readonly active: number;
  readonly knownClear: number;
  readonly amount: number;
  readonly peak: number;
}

export interface Segment {
  readonly id: string;
  /** exclusive=真实独占段；duplicate=通过去重闸门的重复块；held=重合待核。 */
  readonly kind: 'exclusive' | 'duplicate' | 'held';
  readonly box: Rect;
  readonly providers: readonly ProviderRef[];
  readonly deduped: boolean;
  readonly reasons: readonly string[];
  readonly stats: SegmentStats;
}

export interface OverlapReport {
  readonly id: string;
  readonly box: Rect;
  readonly a: ProviderRef;
  readonly b: ProviderRef;
  /** 同一纸面坐标两侧都有有效行且色量相等的单元格。 */
  readonly equalCells: number;
  /** 同一纸面坐标两侧色量不同的单元格（真实着墨差异）。 */
  readonly unequalCells: number;
  /** 重合框内缺少某侧有效贡献的单元格（坏行/越界造成）。 */
  readonly unknownCells: number;
  /** 仅按数值相同计数的匹配——不能单独证明同一物理位置。 */
  readonly identicalValueMatches: number;
  readonly calibrationConsistent: boolean;
  readonly calibrationShift: { readonly dx: number; readonly dy: number; readonly limit: number } | null;
  readonly sourceGate: boolean;
  readonly positionGate: boolean;
  readonly dedupe: 'merged' | 'held';
  readonly reasons: readonly string[];
}

export interface UnknownRun {
  readonly y: number;
  readonly runs: readonly { readonly x: number; readonly w: number }[];
}

export interface ProviderSummary {
  readonly studio: string;
  readonly label?: string;
  readonly chunks: number;
  readonly contributions: number;
  readonly exclusiveCells: number;
  readonly duplicateCells: number;
  readonly segments: number;
}

export interface Canvas {
  readonly width: number;
  readonly height: number;
  /** null 表示没有任何有效来源证实的单元格（绝不用 0 冒充空白）。 */
  readonly rows: readonly (readonly (number | null)[])[];
}

export interface AssemblyReport {
  readonly scroll: {
    readonly studio: string;
    readonly id: string;
    readonly revision: number;
    readonly ink: Ink;
    readonly sheet: { readonly width: number; readonly height: number };
  };
  readonly status: AssemblyStatus;
  /** 可领取 / 可出具整版：仅当所有块到齐、闸门全过且无待核项。 */
  readonly complete: boolean;
  readonly canClaim: boolean;
  readonly arrivals: number;
  readonly arrived: number;
  readonly expected: number;
  readonly missingIndices: readonly number[];
  readonly unreadable: readonly { readonly name: string; readonly reason: string }[];
  readonly chunks: readonly ChunkView[];
  readonly pending: readonly PendingItem[];
  readonly overlaps: readonly OverlapReport[];
  readonly segments: readonly Segment[];
  readonly providers: readonly ProviderSummary[];
  readonly visible: {
    readonly extent: Rect | null;
    readonly provenCells: number;
    readonly active: number;
    readonly amount: number;
  };
  readonly unclaimed: {
    readonly cells: number;
    readonly rows: readonly UnknownRun[];
    readonly boxes: readonly Rect[];
  };
  readonly totals: {
    readonly sheetCells: number;
    readonly proven: number;
    readonly unknown: number;
    readonly active: number;
    readonly knownClear: number;
    readonly amount: number;
    readonly peak: number;
  };
  readonly canvas: Canvas;
  /** 以 255 为未证哨兵的确定性画布摘要。 */
  readonly canvasDigest: string;
}

export interface AssembleArrival {
  readonly name?: string;
  readonly bytes: Buffer;
}

export interface AssembleOptions {
  /** 接边两侧校准相对位移的额外容差（像素，L1），默认 0。 */
  readonly seamTolerance?: number;
}

interface LoadedChunk {
  readonly name: string;
  readonly arrivalNames: string[];
  readonly scan: ReturnType<typeof scanChunk>;
}

interface CellContribution {
  readonly chunk: number;
  readonly tone: number;
}

function statsOf(grid: Buffer, width: number, box: Rect): SegmentStats {
  let proven = 0;
  let active = 0;
  let knownClear = 0;
  let amount = 0;
  let peak = 0;
  for (let y = box.y; y < box.y + box.height; y += 1) {
    for (let x = box.x; x < box.x + box.width; x += 1) {
      const tone = grid[y * width + x];
      if (tone === 255) continue;
      proven += 1;
      if (tone === 0) {
        knownClear += 1;
      } else {
        active += 1;
        amount += tone;
        if (tone > peak) peak = tone;
      }
    }
  }
  return { area: box.width * box.height, proven, active, knownClear, amount, peak };
}

function runKey(runs: readonly { x: number; w: number }[]): string {
  return runs.map(run => `${run.x}:${run.w}`).join('|');
}

function boxesFromUnknownRows(rows: readonly UnknownRun[]): Rect[] {
  interface Group { key: string; y: number; height: number; runs: readonly { x: number; w: number }[] }
  const groups: Group[] = [];
  for (const row of rows) {
    const key = runKey(row.runs);
    const last = groups.at(-1);
    if (last && last.key === key && last.y + last.height === row.y) {
      last.height += 1;
    } else {
      groups.push({ key, y: row.y, height: 1, runs: row.runs });
    }
  }
  return groups.flatMap(group => group.runs.map(run => ({
    x: run.x, y: group.y, width: run.w, height: group.height,
  })));
}

/**
 * 拼合分块来件。报告始终如实给出可见范围、未领取范围与待核项；
 * 只有来源与位置都有据、接边校准一致且色量相容的重合才按同一次资料去重。
 */
export function assembleChunks(
  arrivals: readonly AssembleArrival[],
  options: AssembleOptions = {},
): AssemblyReport {
  if (!Array.isArray(arrivals) || arrivals.length < 1) {
    reject('incomplete', '至少需要一块分块来件');
  }
  integer(arrivals.length, 1, 128, '分块到件数');
  const seamTolerance = options.seamTolerance === undefined
    ? 0 : integer(options.seamTolerance, 0, 8, '接边校准容差');

  const unreadable: { name: string; reason: string }[] = [];
  const loaded: LoadedChunk[] = [];
  const byFingerprint = new Map<string, LoadedChunk>();
  arrivals.forEach((arrival, i) => {
    const name = arrival.name && arrival.name.length ? arrival.name : `CHUNK-${i + 1}`;
    let scan: ReturnType<typeof scanChunk>;
    try {
      scan = scanChunk(arrival.bytes);
    } catch (error) {
      unreadable.push({ name, reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    const prior = byFingerprint.get(scan.fingerprint);
    if (prior) {
      prior.arrivalNames.push(name);
      return;
    }
    const item: LoadedChunk = { name, arrivalNames: [name], scan };
    byFingerprint.set(scan.fingerprint, item);
    loaded.push(item);
  });

  if (loaded.length === 0) {
    reject('format', `没有可读取的分块：${unreadable[0]?.reason ?? '全部来件无法识别'}`);
  }
  if (loaded.length > maxChunks) {
    reject('limit', `同一次拼合的不同分块不能超过 ${maxChunks} 块`);
  }

  const master = loaded[0]!.scan.header;
  const W = master.sheetWidth;
  const H = master.sheetHeight;

  // ---- 逐块落格：255 表示未知；色量原样保留，不平均、不补零。 ----
  const canvas = Buffer.alloc(W * H, 255);
  const verified = Buffer.alloc(W * H, 255);
  const contributions = new Map<number, CellContribution[]>();
  const conflicts = new Set<number>();
  const views: ChunkView[] = [];
  const layers: Layer[] = [];
  const effectiveBoxes: Rect[] = [];

  loaded.forEach((item, ci) => {
    const h = item.scan.header;
    const cal = item.scan.calibration;
    const calTrusted = cal !== null && cal.verified;
    const rotate: Rotation = cal ? cal.rotate : 0;
    const tx = cal ? cal.offset.x : h.x;
    const ty = cal ? cal.offset.y : h.y;
    const layer: Layer = {
      name: `CHUNK-${h.index}`,
      plate: { studio: h.studio, id: h.id, revision: h.revision },
      digest: item.scan.fingerprint,
      ink: h.ink,
      x: tx,
      y: ty,
      rotate,
    };
    layers.push(layer);
    const effective = placed({ width: h.width, height: h.height }, layer);
    effectiveBoxes.push(effective);
    const declared: Rect = { x: h.x, y: h.y, width: h.width, height: h.height };

    const badRows = item.scan.lines.flatMap(line => (
      line.status === 'bad'
        ? [{ line: line.line, reason: line.reason, detail: line.detail }]
        : []
    ));
    const okLines = item.scan.lines.filter(line => line.status === 'ok').length;

    let contributionCount = 0;
    let outOfBounds = 0;
    let outOfBoundsFirst: Point | undefined;
    for (const line of item.scan.lines) {
      if (line.status !== 'ok') continue;
      for (const [col, tone] of line.values.entries()) {
        const [sx, sy] = transformed(col, line.line, { width: h.width, height: h.height }, layer);
        if (!inBox(sx, sy, { x: 0, y: 0, width: W, height: H })) {
          outOfBounds += 1;
          if (outOfBoundsFirst === undefined) outOfBoundsFirst = { x: sx, y: sy };
          continue;
        }
        const index = sy * W + sx;
        const cell = contributions.get(index) ?? [];
        cell.push({ chunk: ci, tone });
        contributions.set(index, cell);
        if (canvas[index] === 255) canvas[index] = tone;
        else if (canvas[index] !== tone) conflicts.add(index);
        contributionCount += 1;
      }
    }
    views.push({
      key: `${h.studio}/${h.id}/${h.revision}#${h.index}`,
      arrivalNames: [...item.arrivalNames],
      name: item.name,
      studio: h.studio,
      ...(h.label !== undefined ? { label: h.label } : {}),
      id: h.id,
      revision: h.revision,
      ink: h.ink,
      index: h.index,
      count: h.count,
      fingerprint: item.scan.fingerprint,
      declared,
      effective,
      rotate,
      offset: { x: tx, y: ty },
      calibrated: cal !== null,
      calibrationVerified: calTrusted,
      ...(cal && !cal.verified && cal.reason !== undefined ? { calibrationReason: cal.reason } : {}),
      ...(cal ? { tolerance: cal.tolerance } : {}),
      badRows,
      okLines,
      contributions: contributionCount,
      outOfBounds,
      ...(outOfBoundsFirst ? { outOfBoundsFirst } : {}),
    });
  });

  for (let index = 0; index < verified.length; index += 1) {
    verified[index] = conflicts.has(index) ? 255 : canvas[index]!;
  }

  // ---- 序号到齐情况与重复序号冲突。 ----
  const byIndex = new Map<number, number[]>();
  views.forEach((view, ci) => {
    const list = byIndex.get(view.index) ?? [];
    list.push(ci);
    byIndex.set(view.index, list);
  });
  const missingIndices: number[] = [];
  for (let index = 0; index < master.count; index += 1) {
    if (!byIndex.has(index)) missingIndices.push(index);
  }
  const indexConflicts: { index: number; keys: string[] }[] = [];
  for (const [index, cis] of byIndex) {
    if (cis.length > 1) {
      indexConflicts.push({ index, keys: cis.map(ci => views[ci]!.key) });
    }
  }

  const pending: PendingItem[] = [];
  for (const item of unreadable) {
    pending.push({ kind: 'unreadable', name: item.name, text: `到件 ${item.name} 无法读取：${item.reason}` });
  }
  if (missingIndices.length) {
    pending.push({
      kind: 'missing-chunk', indices: [...missingIndices],
      text: `长幅 ${master.id} 应到 ${master.count} 块，尚缺序号 ${missingIndices.join('、')}`,
    });
  }
  for (const conflict of indexConflicts) {
    pending.push({
      kind: 'index', indices: [conflict.index], chunks: conflict.keys,
      text: `序号 ${conflict.index} 收到内容不同的多块：${conflict.keys.join('；')}，需要查清来源`,
    });
  }
  for (const view of views) {
    if (view.badRows.length) {
      pending.push({
        kind: 'damaged', chunks: [view.key], rows: view.badRows.map(row => row.line),
        text: `${view.studio} 块 #${view.index} 有 ${view.badRows.length} 个坏行（行 ${view.badRows.map(r => r.line).join('、')}）；`
          + '坏行内的空白没有有效证据，不能由对侧吻合补成已证',
      });
    }
    if (view.outOfBounds > 0) {
      pending.push({
        kind: 'position', chunks: [view.key],
        text: `${view.studio} 块 #${view.index} 有 ${view.outOfBounds} 个有色像素落到长幅纸面之外`
          + `${view.outOfBoundsFirst ? `（首点 ${view.outOfBoundsFirst.x},${view.outOfBoundsFirst.y}）` : ''}`,
      });
    }
    if (view.calibrated && !view.calibrationVerified) {
      pending.push({
        kind: 'calibration', chunks: [view.key],
        text: `${view.studio} 块 #${view.index} 的接边校准不能独立复现：${view.calibrationReason ?? '标记不符'}`,
      });
    }
  }

  const providerOf = (ci: number): ProviderRef => {
    const view = views[ci]!;
    return {
      key: view.key, studio: view.studio,
      ...(view.label !== undefined ? { label: view.label } : {}),
      fingerprint: view.fingerprint, index: view.index,
    };
  };

  // ---- 重合对：数值相同只作统计，去重必须过来源/位置/校准三道闸。 ----
  const overlaps: OverlapReport[] = [];
  for (let ci = 0; ci < views.length; ci += 1) {
    for (let cj = ci + 1; cj < views.length; cj += 1) {
      const a = views[ci]!;
      const b = views[cj]!;
      const declaredOverlap = intersectRect(a.declared, b.declared);
      const effectiveOverlap = intersectRect(a.effective, b.effective);
      const box = effectiveOverlap ?? declaredOverlap;
      if (!box) continue;

      const shift = {
        dx: (b.effective.x - a.effective.x) - (b.declared.x - a.declared.x),
        dy: (b.effective.y - a.effective.y) - (b.declared.y - a.declared.y),
      };
      const limit = Math.max(a.tolerance ?? 0, b.tolerance ?? 0, seamTolerance);
      const shiftL1 = Math.abs(shift.dx) + Math.abs(shift.dy);
      // 未附校准的块以目录登记的声明位置为位置证据（effective 即 declared）；
      // 附了校准却无法复现的块，其映射不可信。
      const calibrationRecordOk = (view: ChunkView): boolean => !view.calibrated || view.calibrationVerified;
      const calibrationConsistent = shiftL1 <= limit
        && calibrationRecordOk(a) && calibrationRecordOk(b);

      const ha = loaded[ci]!.scan.header;
      const hb = loaded[cj]!.scan.header;
      const sameSession = ha.id === hb.id && ha.revision === hb.revision
        && ha.ink === hb.ink && ha.sheetWidth === hb.sheetWidth
        && ha.sheetHeight === hb.sheetHeight && ha.count === hb.count
        && ha.index !== hb.index;
      const indexBlocked = indexConflicts.some(conflict =>
        conflict.index === a.index || conflict.index === b.index);
      const sourceGate = sameSession && !indexBlocked;

      let equalCells = 0;
      let unequalCells = 0;
      let unknownCells = 0;
      if (effectiveOverlap) {
        for (let y = effectiveOverlap.y; y < effectiveOverlap.y + effectiveOverlap.height; y += 1) {
          for (let x = effectiveOverlap.x; x < effectiveOverlap.x + effectiveOverlap.width; x += 1) {
            const cell = contributions.get(y * W + x);
            const va = cell?.find(entry => entry.chunk === ci);
            const vb = cell?.find(entry => entry.chunk === cj);
            if (va && vb) {
              if (va.tone === vb.tone) equalCells += 1;
              else unequalCells += 1;
            } else {
              unknownCells += 1;
            }
          }
        }
      } else {
        unknownCells = box.width * box.height;
      }
      const positionGate = unknownCells === 0;

      const reasons: string[] = [];
      if (!calibrationConsistent) {
        const details: string[] = [];
        if (a.calibrated && !a.calibrationVerified) details.push(`${a.studio}#${a.index} 校准不可复现`);
        if (b.calibrated && !b.calibrationVerified) details.push(`${b.studio}#${b.index} 校准不可复现`);
        if (shiftL1 > limit) {
          details.push(`接边前后校准相对位移 ${shift.dx},${shift.dy}（L1=${shiftL1}）超过容差 ${limit}`);
        }
        reasons.push(`校准不同：${details.join('；')}；两块即使色量吻合也须待核`);
      }
      if (!sourceGate) {
        reasons.push('来源无据：两块的长幅编号/版次/印色/纸面登记或块序号不能互证为同一次资料');
      }
      if (!positionGate) {
        reasons.push(`位置无据：重合框内 ${unknownCells} 个单元格缺少某侧有效行，坏块空白不得视为已证`);
      }
      if (unequalCells > 0) {
        reasons.push(`着墨冲突：重合区 ${unequalCells} 个单元格色量不同，保留真实变化并待核`);
      }
      const dedupe: OverlapReport['dedupe'] = reasons.length === 0 ? 'merged' : 'held';
      const report: OverlapReport = {
        id: `OV-${String(overlaps.length + 1).padStart(3, '0')}`,
        box,
        a: providerOf(ci),
        b: providerOf(cj),
        equalCells,
        unequalCells,
        unknownCells,
        identicalValueMatches: equalCells,
        calibrationConsistent,
        calibrationShift: { dx: shift.dx, dy: shift.dy, limit },
        sourceGate,
        positionGate,
        dedupe,
        reasons,
      };
      overlaps.push(report);
      if (dedupe === 'held') {
        const kind: PendingKind = !calibrationConsistent ? 'calibration'
          : !sourceGate ? 'source'
          : !positionGate ? 'damaged'
          : 'conflict';
        pending.push({
          kind,
          text: `重合块 ${report.id}（${a.studio}#${a.index} × ${b.studio}#${b.index}）进入待核：${reasons.join('；')}`,
          chunks: [a.key, b.key],
          box,
        });
      }
    }
  }
  overlaps.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x || a.id.localeCompare(b.id));

  // ---- 交接复核台账：重复块与真实独占段分别登记提供方。 ----
  const segments: Segment[] = [];
  for (const overlap of overlaps) {
    segments.push({
      id: '',
      kind: overlap.dedupe === 'merged' ? 'duplicate' : 'held',
      box: overlap.box,
      providers: [overlap.a, overlap.b],
      deduped: overlap.dedupe === 'merged',
      reasons: overlap.reasons,
      stats: statsOf(verified, W, overlap.box),
    });
  }
  views.forEach((view, ci) => {
    const cuts = effectiveBoxes.filter((_, j) => j !== ci);
    const pieces = subtractMany(view.effective, cuts);
    for (const box of pieces) {
      segments.push({
        id: '',
        kind: 'exclusive',
        box,
        providers: [providerOf(ci)],
        deduped: false,
        reasons: [],
        stats: statsOf(verified, W, box),
      });
    }
  });
  const kindRank: Record<Segment['kind'], number> = { duplicate: 0, held: 1, exclusive: 2 };
  segments.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x
    || kindRank[a.kind] - kindRank[b.kind] || a.box.width - b.box.width);
  const numberedSegments = segments.map((segment, i) => ({ ...segment, id: `SEG-${String(i + 1).padStart(3, '0')}` }));

  // ---- 按制版台汇总贡献与独占/重复归属。 ----
  interface MutableProvider {
    studio: string;
    label?: string;
    chunks: number;
    contributions: number;
    exclusiveCells: number;
    duplicateCells: number;
    segments: number;
  }
  const providerMap = new Map<string, MutableProvider>();
  for (const view of views) {
    const existing = providerMap.get(view.studio);
    if (existing) {
      existing.chunks += 1;
      existing.contributions += view.contributions;
      if (view.label && existing.label === undefined) existing.label = view.label;
    } else {
      providerMap.set(view.studio, {
        studio: view.studio,
        ...(view.label !== undefined ? { label: view.label } : {}),
        chunks: 1,
        contributions: view.contributions,
        exclusiveCells: 0,
        duplicateCells: 0,
        segments: 0,
      });
    }
  }
  for (const segment of numberedSegments) {
    for (const provider of segment.providers) {
      const entry = providerMap.get(provider.studio);
      if (!entry) continue;
      entry.segments += 1;
      if (segment.kind === 'exclusive') entry.exclusiveCells += segment.stats.proven;
      else entry.duplicateCells += segment.stats.proven;
    }
  }
  const providers: ProviderSummary[] = [...providerMap.values()]
    .sort((a, b) => a.studio.localeCompare(b.studio, 'en'));

  // ---- 全画布统计、未证行段与可见范围。 ----
  let proven = 0;
  let unknown = 0;
  let active = 0;
  let knownClear = 0;
  let amount = 0;
  let peak = 0;
  let minX = W;
  let minY = H;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const tone = verified[y * W + x]!;
      if (tone === 255) {
        unknown += 1;
        continue;
      }
      proven += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (tone === 0) knownClear += 1;
      else {
        active += 1;
        amount += tone;
        if (tone > peak) peak = tone;
      }
    }
  }
  const visibleExtent: Rect | null = maxX < 0
    ? null
    : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };

  const unknownRows: UnknownRun[] = [];
  for (let y = 0; y < H; y += 1) {
    const runs: { x: number; w: number }[] = [];
    let x = 0;
    while (x < W) {
      if (verified[y * W + x] === 255) {
        let width = 1;
        while (x + width < W && verified[y * W + x + width] === 255) width += 1;
        runs.push({ x, w: width });
        x += width;
      } else {
        x += 1;
      }
    }
    if (runs.length) unknownRows.push({ y, runs });
  }
  const unclaimedBoxes = boxesFromUnknownRows(unknownRows);

  // 块序号虽齐，但纸面仍有未证单元格（分割空隙、坏行、冲突或越界）时，
  // 不能仅凭「块都到了」判为可领取；缺块场景仍优先判为 partial。
  if (missingIndices.length === 0 && unknown > 0) {
    pending.push({
      kind: 'position',
      text: `各块序号已齐，但长幅纸面仍有 ${unknown} 个单元格缺少有效来源`
        + `（范围见 unclaimed.boxes），未证空白不得领取`,
    });
  }

  let status: AssemblyStatus;
  if (missingIndices.length > 0) status = 'partial';
  else if (pending.length > 0) status = 'review';
  else status = 'ready';

  const canvasRows = Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const tone = verified[y * W + x]!;
      return tone === 255 ? null : tone;
    }));

  return {
    scroll: {
      studio: master.studio, id: master.id, revision: master.revision, ink: master.ink,
      sheet: { width: W, height: H },
    },
    status,
    complete: status === 'ready',
    canClaim: status === 'ready',
    arrivals: arrivals.length,
    arrived: loaded.length,
    expected: master.count,
    missingIndices: [...missingIndices],
    unreadable,
    chunks: views,
    pending,
    overlaps,
    segments: numberedSegments,
    providers,
    visible: { extent: visibleExtent, provenCells: proven, active, amount },
    unclaimed: { cells: unknown, rows: unknownRows, boxes: unclaimedBoxes },
    totals: { sheetCells: W * H, proven, unknown, active, knownClear, amount, peak },
    canvas: { width: W, height: H, rows: canvasRows },
    canvasDigest: finger(verified),
  };
}

/** Export a ready assembly as a standard INKB plate draft (mutual reading). */
export function assemblyPlateDraft(report: AssemblyReport): PlateDraft {
  if (report.status !== 'ready') {
    reject('incomplete', `分块拼合为 ${report.status} 状态，尚有可见范围之外或待核内容，不能导出整版`);
  }
  const rows = report.canvas.rows.map(row => row.map(tone => {
    if (tone === null) reject('incomplete', '拼合画布仍有未证单元格，不能写成整版色量');
    return tone;
  }));
  return {
    studio: report.scroll.studio,
    id: report.scroll.id,
    revision: report.scroll.revision,
    ink: report.scroll.ink,
    width: report.canvas.width,
    height: report.canvas.height,
    rows,
  };
}

export function encodeAssemblyPlate(report: AssemblyReport): Buffer {
  return encodePlate(assemblyPlateDraft(report));
}

/** 名称别名：把若干分块来件拼合成带证据台账的长幅报告。 */
export const mergeChunks = assembleChunks;
export const assemble = assembleChunks;
