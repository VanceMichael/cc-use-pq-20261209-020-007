import assert from 'node:assert/strict';
import {
  damageWestRow2,
  happyPair,
  revisedEast,
  scrollFull,
  shiftedEast,
} from './scroll.js';
import { assembleChunks, assemblyPlateDraft, encodeAssemblyPlate } from '../src/desk/assemble.js';
import { compareScroll, fullPlateGrid, reviewScroll } from '../src/desk/scroll-review.js';
import { checkScrollPack, packScroll } from '../src/receipt/scroll-pack.js';
import { scanPlate } from '../src/plate/format.js';
import { finger } from '../src/plate/binary.js';
import { encodeChunk, scanChunk } from '../src/plate/chunk.js';

const pair = happyPair();
const fullGrid = fullPlateGrid(pair.fullBytes);

// 1) 先只收到 WEST 一块：能看见 0-11 列，12-19 列还不能领取。
const first = assembleChunks([{ name: 'WEST-ARRIVAL', bytes: pair.bytesA }]);
assert.equal(first.status, 'partial');
assert.equal(first.canClaim, false);
assert.deepEqual(first.missingIndices, [1]);
assert.deepEqual(first.visible.extent, { x: 0, y: 0, width: 12, height: 6 });
assert.deepEqual(first.unclaimed.boxes, [{ x: 12, y: 0, width: 8, height: 6 }]);
assert.equal(first.canvas.rows[0]![11], scrollFull.rows[0]![11]);
assert.equal(first.canvas.rows[0]![12], null);
assert.ok(first.pending.some(item => item.kind === 'missing-chunk'));

// 2) 两块到齐、校准一致、接边同源同位置：去重合并，与原整版逐格一致。
const joined = assembleChunks([
  { name: 'WEST', bytes: pair.bytesA },
  { name: 'EAST', bytes: pair.bytesB },
]);
assert.equal(joined.status, 'ready', JSON.stringify(joined.pending, null, 2));
assert.equal(joined.canClaim, true);
assert.equal(joined.overlaps.length, 1);
const overlap = joined.overlaps[0]!;
assert.deepEqual(overlap.box, { x: 8, y: 0, width: 4, height: 6 });
assert.equal(overlap.dedupe, 'merged');
assert.equal(overlap.equalCells, 24);
assert.equal(overlap.unknownCells, 0);
assert.equal(overlap.sourceGate, true);
assert.equal(overlap.positionGate, true);
assert.equal(overlap.calibrationConsistent, true);
const duplicate = joined.segments.find(segment => segment.kind === 'duplicate')!;
assert.deepEqual(duplicate.providers.map(p => p.studio).sort(), ['EAST', 'WEST']);
assert.ok(joined.segments.some(segment => segment.kind === 'exclusive'
  && segment.providers[0]!.studio === 'WEST'));
assert.ok(joined.segments.some(segment => segment.kind === 'exclusive'
  && segment.providers[0]!.studio === 'EAST'));
assert.deepEqual(joined.providers.map(p => p.studio), ['EAST', 'WEST']);
assert.deepEqual(joined.providers.map(p => p.chunks), [1, 1]);

const comparison = compareScroll(joined, fullGrid);
assert.equal(comparison.sameRaster, true);
assert.equal(comparison.cells.equal, 20 * 6);
assert.equal(comparison.cells.differing, 0);
const review = reviewScroll([
  { name: 'WEST', bytes: pair.bytesA },
  { name: 'EAST', bytes: pair.bytesB },
], pair.fullBytes);
assert.equal(review.handoverable, true);
assert.equal(review.verdict, 'ready');

// 拼合结果可导出为标准 INKB，与当前整版互读。
const assembledBytes = encodeAssemblyPlate(joined);
const reread = scanPlate(assembledBytes);
assert.equal(reread.header.width, 20);
assert.equal(reread.header.height, 6);
assert.deepEqual(reread.lines.map(line => line.status), Array(6).fill('ok'));
assert.deepEqual(assemblyPlateDraft(joined).rows, scrollFull.rows);

// 3) 同一文件重传只算一块。
const retransmit = assembleChunks([
  { name: 'WEST-1', bytes: pair.bytesA },
  { name: 'WEST-2', bytes: pair.bytesA },
  { name: 'EAST', bytes: pair.bytesB },
]);
assert.equal(retransmit.arrived, 2);
assert.deepEqual(retransmit.chunks[0]!.arrivalNames, ['WEST-1', 'WEST-2']);
assert.equal(retransmit.status, 'ready');

// 4) 接边校准漂移：数值全部吻合也必须待核。
const shifted = shiftedEast();
const drift = assembleChunks([
  { name: 'WEST', bytes: pair.bytesA },
  { name: 'EAST-DRIFT', bytes: shifted.bytesB },
]);
assert.equal(drift.status, 'review');
const driftOverlap = drift.overlaps[0]!;
assert.equal(driftOverlap.equalCells, 12, '周期接边在错位两列上仍数值相同');
assert.equal(driftOverlap.unequalCells, 0);
assert.equal(driftOverlap.calibrationConsistent, false);
assert.equal(driftOverlap.dedupe, 'held');
assert.match(driftOverlap.reasons.join('；'), /校准不同/);
assert.ok(drift.pending.some(item => item.kind === 'calibration'));
const driftReview = reviewScroll([
  { name: 'WEST', bytes: pair.bytesA },
  { name: 'EAST-DRIFT', bytes: shifted.bytesB },
], pair.fullBytes);
assert.equal(driftReview.handoverable, false);
assert.equal(driftReview.comparison.sameRaster, false);
assert.throws(() => encodeAssemblyPlate(drift), /不能导出整版/);

// 5) 坏块里的空白不能借对侧吻合被证成已证。
const damagedA = damageWestRow2(pair.bytesA);
const damagedScan = scanChunk(damagedA);
assert.equal(damagedScan.lines[2]!.status, 'bad');
const trap = assembleChunks([
  { name: 'WEST-BAD', bytes: damagedA },
  { name: 'EAST', bytes: pair.bytesB },
]);
assert.equal(trap.status, 'review');
const trapOverlap = trap.overlaps[0]!;
assert.equal(trapOverlap.dedupe, 'held');
assert.ok(trapOverlap.unknownCells > 0);
assert.equal(trapOverlap.positionGate, false);
assert.match(trapOverlap.reasons.join('；'), /坏行|位置无据/);
assert.ok(trap.pending.some(item => item.kind === 'damaged' && item.rows?.includes(2)));
const heldSegment = trap.segments.find(segment => segment.kind === 'held')!;
assert.deepEqual(heldSegment.providers.map(p => p.studio).sort(), ['EAST', 'WEST']);
// 坏行在 WEST 独占的前 8 列仍是未证 null，绝不是补出来的 0。
assert.equal(trap.canvas.rows[2]!.slice(0, 8).some(tone => tone === null), true);
const trapReview = reviewScroll([
  { name: 'WEST-BAD', bytes: damagedA },
  { name: 'EAST', bytes: pair.bytesB },
], pair.fullBytes);
assert.equal(trapReview.handoverable, false);
assert.ok(trapReview.comparison.cells.unknownAssembled > 0);

// 6) 版次/来源不一致：几何吻合也不能按同一次资料去重。
const revised = revisedEast();
const sourceClash = assembleChunks([
  { name: 'WEST', bytes: pair.bytesA },
  { name: 'EAST-R2', bytes: revised.bytesB },
]);
assert.equal(sourceClash.status, 'review');
assert.equal(sourceClash.overlaps[0]!.sourceGate, false);
assert.equal(sourceClash.overlaps[0]!.dedupe, 'held');
assert.match(sourceClash.overlaps[0]!.reasons.join('；'), /来源无据/);

// 7) 交接包冻结原件并可独立复算；改动任一字节即摘要失败。
const packet = packScroll(pair.fullBytes, [pair.bytesA, pair.bytesB]);
const handover = checkScrollPack(packet);
assert.equal(handover.review.handoverable, true);
assert.deepEqual(handover.chunkSizes, [pair.bytesA.length, pair.bytesB.length]);
assert.equal(handover.fullSize, pair.fullBytes.length);
assert.equal(handover.receipt, finger(packet));
const tampered = Buffer.from(packet);
tampered[tampered.length - 1] ^= 0x01;
assert.throws(() => checkScrollPack(tampered), /内容和摘要|摘要/);

// 8) INKC 自描述往返：编码后可逐行诊断。
const reencoded = encodeChunk(pair.draftA);
const chunkScan = scanChunk(reencoded);
assert.equal(chunkScan.header.studio, 'WEST');
assert.equal(chunkScan.header.sheetWidth, 20);
assert.equal(chunkScan.calibration?.verified, true);
assert.equal(chunkScan.lines.every(line => line.status === 'ok'), true);

console.log(JSON.stringify({
  scenario: 'long-scroll-chunks',
  partialVisible: first.visible.extent,
  partialUnclaimed: first.unclaimed.boxes,
  ready: joined.status,
  overlap: { dedupe: overlap.dedupe, equal: overlap.equalCells, box: overlap.box },
  providers: joined.providers.map(p => ({ studio: p.studio, exclusive: p.exclusiveCells, duplicate: p.duplicateCells })),
  fullPlateMatch: comparison.sameRaster,
  driftHeld: driftOverlap.dedupe,
  badBlankHeld: trapOverlap.dedupe,
  sourceClashHeld: sourceClash.overlaps[0]!.dedupe,
  packetReverify: handover.review.verdict,
}, null, 2));
