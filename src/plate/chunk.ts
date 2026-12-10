import { ProofFault, integer, key, paperText, reject } from '../errors.js';
import { BufferSink, Cursor, finger, hashBytes, plateCap, rasterCap, sha } from './binary.js';
import { maxTone, decodeRow, encodeRow } from './runs.js';
import { inks, readInk, type Ink, type InspectedLine, type PlateHeader, type PlateDraft } from './format.js';
import { register, type Fiducial, type Point } from '../desk/registration.js';
import { rotation, type Rotation } from '../desk/layout.js';

/**
 * INKC — 长幅题字的分块来件。
 *
 * 外层与 INKB 同样使用「识别码 + 版本 + 目录长度 + 目录摘要 + 目录 + 行载荷」，
 * 目录为每行保存长度与 SHA-256，因此坏行可以单独诊断而不移动其他行的位置。
 * 目录头部额外登记分块在整幅长纸中的纸面位置、序号/总数以及接边校准记录。
 * 行编码与当前整版 INKB 完全一致，分块可转回标准整版供既有命令互读。
 */
export const chunkTag = 'INKC';
export const chunkVersion = 1;
export const chunkCap = plateCap;
export const maxChunks = 16;
const maxMarks = 12;
const rowEntryBytes = 2 + hashBytes;

const textCap = (maximum: number): number => 1 + maximum;
const headerDirectoryMax = textCap(24) + textCap(24) + 2 + 1 + 6 * 2 + 2 + 1 + textCap(40);
const calibrationBodyMax = textCap(120) + 2 + 2 + 1 + 2 + 2 + 2 + 1
  + maxMarks * (textCap(24) + 4 * 2);
export const chunkDirCap = headerDirectoryMax + 1 + calibrationBodyMax
  + rasterCap * rowEntryBytes;

export interface ChunkHeader {
  /** 寄发该块的制版台编号（两处工作台各自的来源）。 */
  readonly studio: string;
  /** 长幅题字的登记编号，同一次拼合的各块必须一致。 */
  readonly id: string;
  readonly revision: number;
  readonly ink: Ink;
  /** 分块自身栅格尺寸（局部坐标）。 */
  readonly width: number;
  readonly height: number;
  /** 拼合后长幅整纸的尺寸。 */
  readonly sheetWidth: number;
  readonly sheetHeight: number;
  /** 分割计划声明的该块纸面左上角（整纸坐标）。 */
  readonly x: number;
  readonly y: number;
  /** 从 0 开始的块序号与本长幅的块总数。 */
  readonly index: number;
  readonly count: number;
  /** 可选的制版台可读名称（允许中文），仅用于交接复核展示。 */
  readonly label?: string;
}

export interface ChunkCalibration {
  readonly workbench: string;
  readonly paper: Point;
  readonly tolerance: number;
  /** 该块试印校准选定的四正交方向。 */
  readonly rotate: Rotation;
  /** 选定的平移：块局部坐标经旋转后再加 offset 得到整纸坐标。 */
  readonly offset: Point;
  readonly marks: readonly Fiducial[];
}

export interface ChunkDraft extends ChunkHeader {
  readonly calibration?: ChunkCalibration;
  readonly rows: readonly (readonly number[])[];
}

export type ChunkLine = InspectedLine;

export interface ChunkCalibrationScan extends ChunkCalibration {
  readonly verified: boolean;
  readonly maxError?: number;
  readonly reason?: string;
}

export interface ChunkScan {
  readonly header: ChunkHeader;
  readonly fingerprint: string;
  readonly lines: readonly ChunkLine[];
  readonly calibration: ChunkCalibrationScan | null;
}

export interface ChunkSplitSpec {
  readonly index: number;
  readonly count: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** 覆盖整版的制版室编号；缺省沿用整版 studio（两处台可分别指定）。 */
  readonly studio?: string;
  readonly id?: string;
  readonly revision?: number;
  readonly label?: string;
  readonly calibration?: ChunkCalibration;
  /** CLI 分割时建议的输出文件名。 */
  readonly file?: string;
}

function validateHeader(h: ChunkHeader): void {
  key(h.studio, '制版台');
  key(h.id, '长幅编号');
  integer(h.revision, 1, 65535, '版号');
  readInk(h.ink);
  integer(h.width, 1, 512, '分块宽');
  integer(h.height, 1, 512, '分块高');
  integer(h.sheetWidth, 1, 512, '长幅宽');
  integer(h.sheetHeight, 1, 512, '长幅高');
  integer(h.x, 0, h.sheetWidth - 1, '分块横坐标');
  integer(h.y, 0, h.sheetHeight - 1, '分块纵坐标');
  if (h.x + h.width > h.sheetWidth || h.y + h.height > h.sheetHeight) {
    reject('range', '分块声明的纸面位置超出长幅范围');
  }
  integer(h.index, 0, maxChunks - 1, '分块序号');
  integer(h.count, 1, maxChunks, '分块总数');
  if (h.index >= h.count) reject('range', '分块序号必须小于块总数');
  if (h.label !== undefined) paperText(h.label, '制版台名称', 40);
}

function validateCalibrationShape(cal: ChunkCalibration): void {
  paperText(cal.workbench, '校准场地', 120);
  integer(cal.paper.x, 1, 512, '校准纸宽');
  integer(cal.paper.y, 1, 512, '校准纸高');
  integer(cal.tolerance, 0, 8, '标记允许偏差');
  rotation(cal.rotate);
  integer(cal.offset.x, -512, 512, '套准横坐标');
  integer(cal.offset.y, -512, 512, '套准纵坐标');
  if (!Array.isArray(cal.marks) || cal.marks.length < 2 || cal.marks.length > maxMarks) {
    reject('format', '校准标记数量须在 2 至 12 之间');
  }
}

/** Re-run the existing four-rotation fit; a chunk calibration must reproduce. */
export function verifyChunkCalibration(
  header: Pick<ChunkHeader, 'width' | 'height'>,
  cal: ChunkCalibration,
): ChunkCalibrationScan {
  try {
    const plate: PlateHeader = {
      studio: 'CHUNK', id: 'CHUNK', revision: 1, ink: 'black',
      width: header.width, height: header.height,
    };
    const fit = register(plate, cal.marks, cal.paper, cal.tolerance);
    if (!fit.selected) {
      return { ...cal, verified: false,
        reason: fit.status === 'ambiguous' ? '试印存在多个等价套准位置' : '校准标记超出允许偏差' };
    }
    if (fit.selected.rotate !== cal.rotate
        || fit.selected.offset.x !== cal.offset.x
        || fit.selected.offset.y !== cal.offset.y) {
      return { ...cal, verified: false, reason: '所附套准方向或偏移与标记重测结果不一致' };
    }
    return { ...cal, verified: true, maxError: fit.selected.maxError };
  } catch (error) {
    if (error instanceof ProofFault) return { ...cal, verified: false, reason: error.message };
    throw error;
  }
}

function validateDraft(draft: ChunkDraft): void {
  validateHeader(draft);
  if (!Array.isArray(draft.rows) || draft.rows.length !== draft.height) {
    reject('length', '分块行数必须与声明高度一致');
  }
  for (const row of draft.rows) {
    if (!Array.isArray(row) || row.length !== draft.width) {
      reject('range', '分块每一行必须恰好产生声明的宽度');
    }
    for (const tone of row) integer(tone, 0, maxTone, '色量');
  }
  if (draft.calibration) {
    validateCalibrationShape(draft.calibration);
    const verdict = verifyChunkCalibration(draft, draft.calibration);
    if (!verdict.verified) reject('proof', `分块校准无法复现：${verdict.reason}`);
  }
}

function writeHeader(writer: BufferSink, h: ChunkHeader): void {
  writer.text(h.studio, 24).text(h.id, 24).short(h.revision)
    .byte(inks.indexOf(h.ink))
    .short(h.width).short(h.height)
    .short(h.sheetWidth).short(h.sheetHeight)
    .short(h.x).short(h.y)
    .byte(h.index).byte(h.count);
  if (h.label) writer.byte(1).text(h.label, 40);
  else writer.byte(0);
}

function writeCalibration(writer: BufferSink, cal: ChunkCalibration): void {
  writer.text(cal.workbench, 120)
    .short(cal.paper.x).short(cal.paper.y).byte(cal.tolerance)
    .short(cal.rotate)
    .short(cal.offset.x + 512).short(cal.offset.y + 512)
    .byte(cal.marks.length);
  for (const mark of cal.marks) {
    writer.text(mark.id, 24)
      .short(mark.plate.x).short(mark.plate.y)
      .short(mark.print.x).short(mark.print.y);
  }
}

export function encodeChunk(draft: ChunkDraft): Buffer {
  validateDraft(draft);
  const directory = new BufferSink(chunkDirCap);
  writeHeader(directory, draft);
  if (draft.calibration) {
    directory.byte(1);
    writeCalibration(directory, draft.calibration);
  } else {
    directory.byte(0);
  }
  const rows: Buffer[] = [];
  let dataBytes = 0;
  for (const values of draft.rows) {
    const row = encodeRow(values);
    directory.short(row.length).bytes(sha(row));
    rows.push(row);
    dataBytes += row.length;
    if (dataBytes > chunkCap) reject('limit', '分块像素无法装入本格式允许的大小');
  }
  const index = directory.finish();
  const output = new BufferSink(chunkCap)
    .bytes(Buffer.from(chunkTag)).byte(chunkVersion)
    .short(index.length).bytes(sha(index)).bytes(index);
  for (const row of rows) output.bytes(row);
  return output.finish();
}

function readHeader(reader: Cursor): ChunkHeader {
  const studio = reader.text(24);
  const id = reader.text(24);
  const revision = reader.short();
  const inkIndex = reader.byte();
  if (inkIndex < 0 || inkIndex >= inks.length) reject('format', '未知印色');
  const ink = inks[inkIndex];
  const width = reader.short();
  const height = reader.short();
  const sheetWidth = reader.short();
  const sheetHeight = reader.short();
  const x = reader.short();
  const y = reader.short();
  const index = reader.byte();
  const count = reader.byte();
  const labelFlag = reader.byte();
  if (labelFlag !== 0 && labelFlag !== 1) reject('format', '分块名称标记未知', reader.offset - 1);
  const label = labelFlag === 1 ? reader.text(40) : undefined;
  const header: ChunkHeader = {
    studio, id, revision, ink, width, height, sheetWidth, sheetHeight, x, y, index, count,
    ...(label !== undefined ? { label } : {}),
  };
  validateHeader(header);
  return header;
}

function readCalibration(reader: Cursor, header: ChunkHeader): ChunkCalibration {
  const workbench = paperText(reader.text(120), '校准场地');
  const paper = { x: reader.short(), y: reader.short() };
  const tolerance = reader.byte();
  const rotate = rotation(reader.short());
  const offset = { x: reader.short() - 512, y: reader.short() - 512 };
  const markCount = reader.byte();
  const marks: Fiducial[] = [];
  for (let i = 0; i < markCount; i += 1) {
    marks.push({
      id: key(reader.text(24), '校准标记'),
      plate: { x: reader.short(), y: reader.short() },
      print: { x: reader.short(), y: reader.short() },
    });
  }
  const cal: ChunkCalibration = { workbench, paper, tolerance, rotate, offset, marks };
  validateCalibrationShape(cal);
  // Mark coordinates are bounds-checked again by register(); check against the
  // chunk raster here so a truncated/odd record is diagnosed at the directory.
  for (const mark of marks) {
    integer(mark.plate.x, 0, header.width - 1, '分块标记横坐标');
    integer(mark.plate.y, 0, header.height - 1, '分块标记纵坐标');
    integer(mark.print.x, 0, paper.x - 1, '纸面标记横坐标');
    integer(mark.print.y, 0, paper.y - 1, '纸面标记纵坐标');
  }
  return cal;
}

export function scanChunk(bytes: Buffer): ChunkScan {
  if (bytes.length > chunkCap) reject('limit', '分块来件超过大小限制');
  const stream = new Cursor(bytes);
  stream.tag(chunkTag);
  if (stream.byte() !== chunkVersion) reject('format', '未知分块版本', 4);
  const size = stream.short();
  if (size > chunkDirCap) reject('limit', '分块目录大小超过上限');
  const expected = stream.bytes(hashBytes);
  const start = stream.offset;
  const directory = stream.bytes(size);
  if (!sha(directory).equals(expected)) {
    reject('digest', '分块目录校验失败，无法识别行边界', start);
  }
  const body = new Cursor(directory, start);
  const header = readHeader(body);
  const calFlag = body.byte();
  if (calFlag !== 0 && calFlag !== 1) reject('format', '分块校准标记未知', body.offset - 1);
  let calibration: ChunkCalibrationScan | null = null;
  if (calFlag === 1) {
    const raw = readCalibration(body, header);
    calibration = verifyChunkCalibration(header, raw);
  }
  const lineSizes: number[] = [];
  const hashes: Buffer[] = [];
  for (let row = 0; row < header.height; row += 1) {
    lineSizes.push(integer(body.short(), 5, 2 + header.width * 3, '行长度'));
    hashes.push(body.bytes(hashBytes));
  }
  body.end();
  if (lineSizes.reduce((sum, length) => sum + length, 0) !== stream.remaining) {
    reject('length', '分块目录与来件长度不符', stream.offset);
  }
  const lines = lineSizes.map((count, line): ChunkLine => {
    const offset = stream.offset;
    const expectedHash = hashes[line];
    const identity = { line, offset, count, digest: expectedHash.toString('hex') };
    const input = stream.bytes(count);
    if (!sha(input).equals(expectedHash)) {
      return { ...identity, status: 'bad', reason: 'digest', detail: '该行实际字节未通过目录核验' };
    }
    try {
      return { ...identity, status: 'ok', values: decodeRow(input, header.width, offset) };
    } catch (error) {
      if (!(error instanceof ProofFault)) throw error;
      return { ...identity, status: 'bad', reason: error.code, detail: error.message };
    }
  });
  return { header, fingerprint: finger(bytes), lines, calibration };
}

/** A chunk draft is the chunk's own raster as a standard full plate draft. */
export function chunkToPlateDraft(chunk: ChunkDraft): PlateDraft {
  return {
    studio: chunk.studio, id: chunk.id, revision: chunk.revision, ink: chunk.ink,
    width: chunk.width, height: chunk.height,
    rows: chunk.rows.map(row => Array.from(row)),
  };
}

/** Convert a scanned chunk to INKB draft; bad rows can never be papered over. */
export function scannedChunkToPlateDraft(scan: ChunkScan): PlateDraft {
  if (scan.lines.some(line => line.status !== 'ok')) {
    reject('incomplete', '分块含有坏行，不能转换为看似完整的整版');
  }
  const rows = scan.lines.map(line => (line.status === 'ok' ? Array.from(line.values) : []));
  const h = scan.header;
  return {
    studio: h.studio, id: h.id, revision: h.revision, ink: h.ink,
    width: h.width, height: h.height, rows,
  };
}

/**
 * Crop one or more chunks out of a current full plate. The crop rectangle is
 * expressed in full-plate coordinates and becomes the chunk's declared sheet
 * placement. Each spec may rename the sending station (two workbenches).
 */
export function splitPlate(plate: PlateDraft, specs: readonly ChunkSplitSpec[]): ChunkDraft[] {
  integer(specs.length, 1, maxChunks, '分块数量');
  const indices = new Set<number>();
  return specs.map(spec => {
    integer(spec.x, 0, plate.width - 1, '裁切横坐标');
    integer(spec.y, 0, plate.height - 1, '裁切纵坐标');
    integer(spec.width, 1, plate.width - spec.x, '分块宽');
    integer(spec.height, 1, plate.height - spec.y, '分块高');
    integer(spec.index, 0, maxChunks - 1, '分块序号');
    integer(spec.count, 1, maxChunks, '分块总数');
    if (spec.index >= spec.count) reject('range', '分块序号必须小于块总数');
    if (indices.has(spec.index)) reject('duplicate', '分割计划中的分块序号重复');
    indices.add(spec.index);
    const rows = plate.rows
      .slice(spec.y, spec.y + spec.height)
      .map(row => row.slice(spec.x, spec.x + spec.width));
    const draft: ChunkDraft = {
      studio: spec.studio ?? plate.studio,
      id: spec.id ?? plate.id,
      revision: spec.revision ?? plate.revision,
      ink: plate.ink,
      width: spec.width,
      height: spec.height,
      sheetWidth: plate.width,
      sheetHeight: plate.height,
      x: spec.x,
      y: spec.y,
      index: spec.index,
      count: spec.count,
      ...(spec.label !== undefined ? { label: spec.label } : {}),
      ...(spec.calibration !== undefined ? { calibration: spec.calibration } : {}),
      rows,
    };
    validateDraft(draft);
    return draft;
  });
}

export function chunkRefKey(header: ChunkHeader): string {
  return [key(header.studio, '制版台'), key(header.id, '长幅编号'),
    integer(header.revision, 1, 65535, '版号'), header.index].join('/');
}
