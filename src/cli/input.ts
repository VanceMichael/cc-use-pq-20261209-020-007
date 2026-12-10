import { hex, integer, key, paperText, reject } from '../errors.js';
import { type Box, layerCap, rotation, validateWork, type Layer, type Work } from '../desk/layout.js';
import { rasterCap } from '../plate/binary.js';
import { readInk, type Ink, type PlateDraft } from '../plate/format.js';
import type { ChunkCalibration, ChunkDraft, ChunkSplitSpec } from '../plate/chunk.js';

const decoder = new TextDecoder('utf8', { fatal: true });
export const configCap = 1_200_000;

export function json(bytes: Buffer): unknown {
  try {
    return JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    reject('format', '需要 UTF-8 JSON 文件');
  }
}

function object(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value)) {
    reject('format', '需要对象');
  }
  const record = value as Record<string, unknown>;
  if (fields) {
    for (const field of fields) {
      if (!Object.hasOwn(record, field)) reject('format', `缺少 ${field}`);
    }
    if (Object.keys(record).some(k => !fields.includes(k))) {
      reject('format', '包含未登记输入字段');
    }
  }
  return record;
}

function list(value: unknown, min: number, max: number, name: string): unknown[] {
  if (!Array.isArray(value)) {
    reject('format', `${name}需要数组`);
  }
  integer(value.length, min, max, name);
  return value;
}

/** Object parser with explicit required/optional fields and no extras. */
function strictFields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  const record = object(value);
  const allowed = new Set([...required, ...optional]);
  for (const field of required) {
    if (!Object.hasOwn(record, field)) reject('format', `缺少 ${field}`);
  }
  for (const field of Object.keys(record)) {
    if (!allowed.has(field)) reject('format', `包含未登记输入字段：${field}`);
  }
  return record;
}

function signedPoint(value: unknown, label: string): import('../desk/registration.js').Point {
  const obj = object(value, ['x', 'y']);
  return {
    x: integer(obj.x, -rasterCap, rasterCap, `${label}横坐标`),
    y: integer(obj.y, -rasterCap, rasterCap, `${label}纵坐标`),
  };
}

function dimensions(value: Record<string, unknown>): { width: number; height: number } {
  return { width: integer(value.width, 1, rasterCap, '宽'), height: integer(value.height, 1, rasterCap, '高') };
}

export function draft(value: unknown): PlateDraft {
  const obj = object(value, ['studio', 'id', 'revision', 'ink', 'width', 'height', 'rows']);
  const { width, height } = dimensions(obj);
  return {
    width, height, studio: key(obj.studio, '制版室'), id: key(obj.id, '印版号'),
    revision: integer(obj.revision, 1, 65535, '版号'), ink: readInk(obj.ink),
    rows: list(obj.rows, height, height, '行数')
      .map(row => list(row, width, width, '行宽').map(tone => integer(tone, 0, 15, '色量'))),
  };
}

function trim(value: unknown): Box {
  const obj = object(value, ['x', 'y', 'width', 'height']);
  return { ...dimensions(obj), x: integer(obj.x, 0, rasterCap, '横坐标'),
    y: integer(obj.y, 0, rasterCap, '纵坐标') };
}

function layer(value: unknown): Layer {
  const obj = object(value, ['name', 'plate', 'digest', 'ink', 'x', 'y', 'rotate']);
  const ref = object(obj.plate, ['studio', 'id', 'revision']);
  return {
    name: key(obj.name, '版层名'), ink: readInk(obj.ink), digest: hex(obj.digest, '原件摘要'),
    x: integer(obj.x, -rasterCap, rasterCap, '横坐标'), y: integer(obj.y, -rasterCap, rasterCap, '纵坐标'),
    rotate: rotation(obj.rotate),
    plate: { studio: key(ref.studio, '制版室'), id: key(ref.id, '印版号'),
      revision: integer(ref.revision, 1, 65535, '版号') },
  };
}

export function work(value: unknown): Work {
  const obj = object(value, ['name', 'station', 'width', 'height', 'trim', 'pointBudget', 'inkBudget', 'layers']);
  const budget: Partial<Record<Ink, number>> = {};
  for (const [color, value] of Object.entries(object(obj.inkBudget))) {
    budget[readInk(color)] = integer(value, 0, 0xffffffff, '颜色总额度');
  }
  const job = {
    name: paperText(obj.name, '作业名'), station: key(obj.station, '工位'),
    ...dimensions(obj), trim: trim(obj.trim), inkBudget: budget,
    pointBudget: integer(obj.pointBudget, 1, 120, '单点额度'),
    layers: list(obj.layers, 1, layerCap, '版层数').map(layer),
  };
  validateWork(job);
  return job;
}

export function window(value: unknown): import('../plate/region.js').Window {
  const obj = object(value, ['x', 'y', 'w', 'h']);
  return {
    x: integer(obj.x, 0, rasterCap - 1, '窗口起始横轴'),
    y: integer(obj.y, 0, rasterCap - 1, '窗口起始纵轴'),
    w: integer(obj.w, 1, rasterCap, '窗口宽'),
    h: integer(obj.h, 1, rasterCap, '窗口高'),
  };
}

function point(value: unknown) {
  const obj = object(value, ['x', 'y']);
  return { x: integer(obj.x, 0, rasterCap, '横坐标'), y: integer(obj.y, 0, rasterCap, '纵坐标') };
}

export function slip(value: unknown): import('../receipt/register-slip.js').SlipRequest {
  const obj = object(value, ['workbench', 'paper', 'tolerance', 'marks']);
  return {
    workbench: paperText(obj.workbench, '校准场地'), paper: point(obj.paper),
    tolerance: integer(obj.tolerance, 0, 8, '校准允许偏差'),
    marks: list(obj.marks, 2, 12, '校准标记').map(item => {
      const mark = object(item, ['id', 'plate', 'print']);
      return { id: key(mark.id, '标记号'), plate: point(mark.plate), print: point(mark.print) };
    }),
  };
}

export function expected(value: unknown): import('../desk/inventory.js').ExpectedPlate[] {
  return list(value, 1, 64, '预期印版').map(item => {
    const row = object(item, ['ref', 'digest', 'width', 'height', 'ink']);
    const r = object(row.ref, ['studio', 'id', 'revision']);
    return { ...dimensions(row), digest: hex(row.digest, '原件摘要'), ink: readInk(row.ink),
      ref: { studio: key(r.studio, '制版室'), id: key(r.id, '印版号'), revision: integer(r.revision, 1, 65535, '版号') } };
  });
}

export function chunkCalibration(value: unknown): ChunkCalibration {
  const obj = strictFields(value, ['workbench', 'paper', 'tolerance', 'rotate', 'offset', 'marks']);
  return {
    workbench: paperText(obj.workbench, '校准场地', 120),
    paper: point(obj.paper),
    tolerance: integer(obj.tolerance, 0, 8, '校准允许偏差'),
    rotate: rotation(obj.rotate),
    offset: signedPoint(obj.offset, '套准位置'),
    marks: list(obj.marks, 2, 12, '校准标记').map(item => {
      const mark = object(item, ['id', 'plate', 'print']);
      return {
        id: key(mark.id, '标记号'),
        plate: point(mark.plate),
        print: point(mark.print),
      };
    }),
  };
}

export function chunkDraft(value: unknown): ChunkDraft {
  const obj = strictFields(value,
    ['studio', 'id', 'revision', 'ink', 'width', 'height', 'sheetWidth', 'sheetHeight',
      'x', 'y', 'index', 'count', 'rows'],
    ['label', 'calibration']);
  const { width, height } = dimensions(obj);
  return {
    studio: key(obj.studio, '制版台'),
    id: key(obj.id, '长幅编号'),
    revision: integer(obj.revision, 1, 65535, '版号'),
    ink: readInk(obj.ink),
    width,
    height,
    sheetWidth: integer(obj.sheetWidth, 1, rasterCap, '长幅宽'),
    sheetHeight: integer(obj.sheetHeight, 1, rasterCap, '长幅高'),
    x: integer(obj.x, 0, rasterCap - 1, '分块横坐标'),
    y: integer(obj.y, 0, rasterCap - 1, '分块纵坐标'),
    index: integer(obj.index, 0, 15, '分块序号'),
    count: integer(obj.count, 1, 16, '分块总数'),
    ...(obj.label !== undefined ? { label: paperText(obj.label, '制版台名称', 40) } : {}),
    ...(obj.calibration !== undefined ? { calibration: chunkCalibration(obj.calibration) } : {}),
    rows: list(obj.rows, height, height, '行数')
      .map(row => list(row, width, width, '行宽').map(tone => integer(tone, 0, 15, '色量'))),
  };
}

export function splitPlan(value: unknown): { readonly chunks: readonly ChunkSplitSpec[] } {
  const obj = strictFields(value, ['chunks']);
  const chunks = list(obj.chunks, 1, 16, '分割计划').map(item => {
    const c = strictFields(item,
      ['index', 'count', 'x', 'y', 'width', 'height'],
      ['studio', 'id', 'revision', 'label', 'calibration', 'file']);
    const spec: ChunkSplitSpec = {
      index: integer(c.index, 0, 15, '分块序号'),
      count: integer(c.count, 1, 16, '分块总数'),
      x: integer(c.x, 0, rasterCap - 1, '裁切横坐标'),
      y: integer(c.y, 0, rasterCap - 1, '裁切纵坐标'),
      width: integer(c.width, 1, rasterCap, '分块宽'),
      height: integer(c.height, 1, rasterCap, '分块高'),
      ...(c.studio !== undefined ? { studio: key(c.studio, '制版室') } : {}),
      ...(c.id !== undefined ? { id: key(c.id, '长幅编号') } : {}),
      ...(c.revision !== undefined ? { revision: integer(c.revision, 1, 65535, '版号') } : {}),
      ...(c.label !== undefined ? { label: paperText(c.label, '制版台名称', 40) } : {}),
      ...(c.calibration !== undefined ? { calibration: chunkCalibration(c.calibration) } : {}),
      ...(c.file !== undefined ? { file: paperText(c.file, '分块文件名', 80) } : {}),
    };
    return spec;
  });
  return { chunks };
}
