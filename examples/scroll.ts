import { encodePlate, type PlateDraft } from '../src/plate/format.js';
import {
  encodeChunk, scanChunk, splitPlate,
  type ChunkCalibration, type ChunkDraft,
} from '../src/plate/chunk.js';
import type { Fiducial, Point } from '../src/desk/registration.js';

/**
 * 合成样本：一幅 20×6 的长幅题字，接边四列按 A,B,A,B 周期重复
 * （每隔几笔有一片相同颜色），其中第二行接边全为空白。
 * 全部材料均为虚构的合成数据，设备流程不接触任何真实印版。
 */
export const scrollFull: PlateDraft = {
  studio: 'MASTER',
  id: 'LONG-SCROLL',
  revision: 1,
  ink: 'black',
  width: 20,
  height: 6,
  rows: [
    [0, 1, 3, 0, 0, 2, 5, 2, 4, 1, 4, 1, 0, 3, 0, 6, 2, 0, 4, 2],
    [0, 0, 2, 4, 1, 0, 0, 3, 2, 5, 2, 5, 1, 0, 3, 0, 0, 2, 0, 1],
    [0, 2, 0, 3, 4, 0, 1, 0, 0, 0, 0, 0, 2, 0, 3, 1, 0, 4, 0, 2],
    [1, 0, 4, 0, 0, 3, 0, 2, 6, 2, 6, 2, 0, 1, 0, 0, 3, 0, 2, 0],
    [0, 3, 0, 2, 1, 1, 0, 4, 3, 7, 3, 7, 0, 2, 1, 0, 0, 5, 3, 0],
    [2, 0, 0, 1, 0, 2, 2, 0, 1, 4, 1, 4, 2, 0, 0, 3, 1, 2, 0, 0],
  ],
};

export const sheet = { width: scrollFull.width, height: scrollFull.height };
export const chunkWidth = 12;
export const chunkAOrigin: Point = { x: 0, y: 0 };
export const chunkBOrigin: Point = { x: 8, y: 0 };
export const calibrationPaper: Point = { x: 24, y: 8 };

/** Exact rotate-0 corner calibration whose marks reproduce `origin`. */
export function cornerCalibration(width: number, height: number, origin: Point, workbench = '接边复核台'): ChunkCalibration {
  const marks: Fiducial[] = [
    { id: 'CORNER-00', plate: { x: 0, y: 0 }, print: { x: origin.x, y: origin.y } },
    { id: 'CORNER-10', plate: { x: width - 1, y: 0 }, print: { x: origin.x + width - 1, y: origin.y } },
    { id: 'CORNER-01', plate: { x: 0, y: height - 1 }, print: { x: origin.x, y: origin.y + height - 1 } },
  ];
  return { workbench, paper: calibrationPaper, tolerance: 0, rotate: 0, offset: { ...origin }, marks };
}

export interface ScrollPair {
  readonly fullBytes: Buffer;
  readonly draftA: ChunkDraft;
  readonly draftB: ChunkDraft;
  readonly bytesA: Buffer;
  readonly bytesB: Buffer;
}

/** Happy path: WEST supplies the left block (cols 0-11), EAST the right (cols 8-19). */
export function happyPair(): ScrollPair {
  const specs = [
    {
      index: 0, count: 2, x: 0, y: 0, width: chunkWidth, height: scrollFull.height,
      studio: 'WEST', label: '西制版台',
      calibration: cornerCalibration(chunkWidth, scrollFull.height, chunkAOrigin, '西台校准'),
      file: 'scroll-west.inkc',
    },
    {
      index: 1, count: 2, x: chunkBOrigin.x, y: 0, width: chunkWidth, height: scrollFull.height,
      studio: 'EAST', label: '东制版台',
      calibration: cornerCalibration(chunkWidth, scrollFull.height, chunkBOrigin, '东台校准'),
      file: 'scroll-east.inkc',
    },
  ];
  const [draftA, draftB] = splitPlate(scrollFull, specs) as [ChunkDraft, ChunkDraft];
  const bytesA = encodeChunk(draftA);
  const bytesB = encodeChunk(draftB);
  return { fullBytes: encodePlate(scrollFull), draftA, draftB, bytesA, bytesB };
}

/** EAST block whose seam calibration is shifted +2 px while the plan stays x=8. */
export function shiftedEast(): { readonly draftB: ChunkDraft; readonly bytesB: Buffer } {
  const shifted = cornerCalibration(chunkWidth, scrollFull.height, { x: chunkBOrigin.x + 2, y: 0 }, '东台漂移校准');
  const [draftB] = splitPlate(scrollFull, [{
    index: 1, count: 2, x: chunkBOrigin.x, y: 0, width: chunkWidth, height: scrollFull.height,
    studio: 'EAST', label: '东制版台', calibration: shifted,
  }]);
  return { draftB: draftB!, bytesB: encodeChunk(draftB!) };
}

/** EAST block registered under a different revision (source mismatch). */
export function revisedEast(): { readonly draftB: ChunkDraft; readonly bytesB: Buffer } {
  const [draftB] = splitPlate(scrollFull, [{
    index: 1, count: 2, x: chunkBOrigin.x, y: 0, width: chunkWidth, height: scrollFull.height,
    studio: 'EAST', label: '东制版台', revision: 2,
    calibration: cornerCalibration(chunkWidth, scrollFull.height, chunkBOrigin, '东台校准'),
  }]);
  return { draftB: draftB!, bytesB: encodeChunk(draftB!) };
}

/** Flip one payload byte of WEST row 2 (the blank seam row) to break its hash. */
export function damageWestRow2(bytesA: Buffer): Buffer {
  const damaged = Buffer.from(bytesA);
  const row = scanChunk(damaged).lines[2]!;
  if (row.status !== 'ok') throw new Error('fixture precondition: WEST row 2 must be ok');
  damaged[row.offset + 3] ^= 0x01;
  return damaged;
}
