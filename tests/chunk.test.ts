import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  damageWestRow2, happyPair, revisedEast, scrollFull, shiftedEast,
} from '../examples/scroll.js';
import { ProofFault } from '../src/errors.js';
import { finger, sha } from '../src/plate/binary.js';
import { encodePlate, scanPlate } from '../src/plate/format.js';
import {
  chunkCap, chunkDirCap, encodeChunk, scanChunk, splitPlate,
  verifyChunkCalibration, type ChunkDraft,
} from '../src/plate/chunk.js';
import { assembleChunks, assemblyPlateDraft, encodeAssemblyPlate } from '../src/desk/assemble.js';
import { compareScroll, fullPlateGrid, reviewScroll } from '../src/desk/scroll-review.js';
import { checkScrollPack, packScroll } from '../src/receipt/scroll-pack.js';
import { Depot } from '../src/desk/depot.js';
import { produce } from '../src/desk/impression.js';
import { compare } from '../src/desk/compare.js';
import type { Work } from '../src/desk/layout.js';

const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
function invoke(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 8000 });
}

const pair = happyPair();

test('INKC 分块往返保留纸面头、逐行摘要与压缩色段', () => {
  const bytes = pair.bytesA;
  const scan = scanChunk(bytes);
  assert.equal(scan.header.studio, 'WEST');
  assert.equal(scan.header.id, 'LONG-SCROLL');
  assert.equal(scan.header.revision, 1);
  assert.equal(scan.header.ink, 'black');
  assert.equal(scan.header.width, 12);
  assert.equal(scan.header.height, 6);
  assert.equal(scan.header.sheetWidth, 20);
  assert.equal(scan.header.sheetHeight, 6);
  assert.deepEqual([scan.header.x, scan.header.y, scan.header.index, scan.header.count], [0, 0, 0, 2]);
  assert.equal(scan.header.label, '西制版台');
  assert.equal(scan.fingerprint, finger(bytes));
  assert.equal(scan.lines.length, 6);
  scan.lines.forEach((line, i) => {
    assert.equal(line.line, i);
    assert.equal(line.status, 'ok');
    assert.equal(line.digest, finger(bytes.subarray(line.offset, line.offset + line.count)));
    if (line.status === 'ok') assert.deepEqual(Array.from(line.values), pair.draftA.rows[i]);
  });
  assert.equal(scan.lines[0]!.offset, scan.lines[1]!.offset - scan.lines[0]!.count);
  assert.equal(scan.lines[5]!.offset + scan.lines[5]!.count, bytes.length);
  assert.equal(scan.calibration?.verified, true);
  assert.equal(scan.calibration?.rotate, 0);
  assert.deepEqual(scan.calibration?.offset, { x: 0, y: 0 });
});

test('分块坏行只隔离自身，邻行位置与摘要不变，坏行空白不产生色量', () => {
  const damaged = damageWestRow2(pair.bytesA);
  const before = scanChunk(pair.bytesA);
  const found = scanChunk(damaged);
  assert.equal(found.lines[2]!.status, 'bad');
  if (found.lines[2]!.status === 'bad') assert.equal(found.lines[2]!.reason, 'digest');
  for (const i of [0, 1, 3, 4, 5]) {
    assert.equal(found.lines[i]!.status, 'ok');
    assert.equal(found.lines[i]!.offset, before.lines[i]!.offset);
    assert.equal(found.lines[i]!.digest, before.lines[i]!.digest);
  }
  assert.throws(() => scannedToPlateSafe(damaged), /坏行/);
});

function scannedToPlateSafe(bytes: Buffer) {
  const scan = scanChunk(bytes);
  if (scan.lines.some(line => line.status !== 'ok')) {
    throw new ProofFault('incomplete', '分块含有坏行，不能转换为看似完整的整版');
  }
  return scan;
}

test('INKC 外层约束分离目录摘要、截断、魔数与版本', () => {
  assert.throws(() => scanChunk(Buffer.alloc(chunkCap + 1)), /超过大小/);
  const badMagic = Buffer.from(pair.bytesA);
  badMagic[0] ^= 1;
  assert.throws(() => scanChunk(badMagic), /识别码应为 INKC/);
  const badVersion = Buffer.from(pair.bytesA);
  badVersion[4] = 9;
  assert.throws(() => scanChunk(badVersion), /未知分块版本/);
  const directoryByte = 39;
  const tamperedDir = Buffer.from(pair.bytesA);
  tamperedDir[directoryByte] ^= 1;
  assert.throws(() => scanChunk(tamperedDir), /分块目录校验/);
  assert.throws(() => scanChunk(pair.bytesA.subarray(0, 30)), /区域长度|剩余字节/);
  const extra = Buffer.concat([pair.bytesA, Buffer.from([0])]);
  assert.throws(() => scanChunk(extra), /来件长度不符/);
  const hugeDir = Buffer.alloc(8);
  hugeDir.write('INKC', 0, 'ascii');
  hugeDir[4] = 1;
  hugeDir.writeUInt16BE(chunkDirCap + 1, 5);
  assert.throws(() => scanChunk(Buffer.concat([hugeDir, Buffer.alloc(32)])), /目录大小超过上限/);
});

test('分块校准必须能由标记重新拟合，伪造套准被拒绝', () => {
  const cal = pair.draftA.calibration!;
  const verdict = verifyChunkCalibration({ width: 12, height: 6 }, cal);
  assert.equal(verdict.verified, true);
  const lying = { ...cal, offset: { x: 5, y: 0 } };
  const bad = verifyChunkCalibration({ width: 12, height: 6 }, lying);
  assert.equal(bad.verified, false);
  assert.match(bad.reason ?? '', /不一致|偏差/);
  const draft: ChunkDraft = { ...pair.draftA, calibration: lying };
  assert.throws(() => encodeChunk(draft), /校准无法复现/);
  assert.throws(() => encodeChunk({ ...pair.draftA, index: 2, count: 2 }), /序号/);
  assert.throws(() => encodeChunk({ ...pair.draftA, x: 15 }), /超出长幅范围/);
});

test('整版可分割为两块，分块可转回标准 INKB 并与整版互读', () => {
  const specs = [
    { index: 0, count: 2, x: 0, y: 0, width: 12, height: 6, studio: 'WEST' },
    { index: 1, count: 2, x: 8, y: 0, width: 12, height: 6, studio: 'EAST' },
  ];
  const drafts = splitPlate(scrollFull, specs);
  assert.equal(drafts.length, 2);
  assert.deepEqual(drafts[0]!.rows[0]!.slice(0, 12), scrollFull.rows[0]!.slice(0, 12));
  assert.deepEqual(drafts[1]!.rows[0]!, scrollFull.rows[0]!.slice(8, 20));
  const chunkPlate = encodePlate({
    ...scrollFull, studio: drafts[1]!.studio, id: drafts[1]!.id,
    width: 12, height: 6, rows: drafts[1]!.rows,
  });
  const back = scanPlate(chunkPlate);
  assert.equal(back.header.studio, 'EAST');
  assert.equal(back.header.width, 12);
  assert.equal(back.lines.every(line => line.status === 'ok'), true);
});

test('未附校准的分块以声明位置为准，对齐重合同样可以去重', () => {
  const drafts = splitPlate(scrollFull, [
    { index: 0, count: 2, x: 0, y: 0, width: 12, height: 6, studio: 'WEST' },
    { index: 1, count: 2, x: 8, y: 0, width: 12, height: 6, studio: 'EAST' },
  ]);
  const report = assembleChunks(drafts.map(draft => ({ bytes: encodeChunk(draft) })));
  assert.equal(report.status, 'ready', JSON.stringify(report.pending));
  assert.equal(report.overlaps[0]!.calibrationConsistent, true);
  assert.equal(report.overlaps[0]!.dedupe, 'merged');
  assert.deepEqual(report.overlaps[0]!.calibrationShift, { dx: 0, dy: 0, limit: 0 });
  assert.equal(report.chunks.every(chunk => chunk.calibrated === false), true);
});

test('先收到一块时清楚给出可见范围与不能领取的范围', () => {
  const report = assembleChunks([{ name: 'ONLY-WEST', bytes: pair.bytesA }]);
  assert.equal(report.status, 'partial');
  assert.equal(report.complete, false);
  assert.equal(report.canClaim, false);
  assert.deepEqual(report.missingIndices, [1]);
  assert.equal(report.arrived, 1);
  assert.equal(report.expected, 2);
  assert.deepEqual(report.visible.extent, { x: 0, y: 0, width: 12, height: 6 });
  assert.deepEqual(report.unclaimed.boxes, [{ x: 12, y: 0, width: 8, height: 6 }]);
  assert.equal(report.unclaimed.cells, 48);
  assert.equal(report.totals.proven, 72);
  assert.equal(report.canvas.rows[0]![11], scrollFull.rows[0]![11]);
  assert.equal(report.canvas.rows[0]![12], null);
  assert.equal(report.canvas.rows[5]![19], null);
  assert.ok(report.pending.some(item => item.kind === 'missing-chunk' && item.indices?.includes(1)));
  assert.throws(() => assemblyPlateDraft(report), /不能导出整版/);
});

test('两块序号齐但纸面留有空隙时判待核，不把空隙当成已领取', () => {
  const drafts = splitPlate(scrollFull, [
    { index: 0, count: 2, x: 0, y: 0, width: 8, height: 6, studio: 'WEST' },
    { index: 1, count: 2, x: 16, y: 0, width: 4, height: 6, studio: 'EAST' },
  ]);
  const report = assembleChunks(drafts.map(draft => ({ bytes: encodeChunk(draft) })));
  assert.equal(report.missingIndices.length, 0);
  assert.equal(report.status, 'review');
  assert.equal(report.canClaim, false);
  assert.equal(report.unclaimed.cells, 48);
  assert.ok(report.pending.some(p => p.kind === 'position' && /未证/.test(p.text)));
  assert.throws(() => assemblyPlateDraft(report), /不能导出整版/);
});

test('两块齐备且来源位置校准都有据时去重，台账显示重复块与独占段的提供处', () => {
  const report = assembleChunks([
    { name: 'WEST', bytes: pair.bytesA },
    { name: 'EAST', bytes: pair.bytesB },
  ]);
  assert.equal(report.status, 'ready');
  assert.equal(report.canClaim, true);
  assert.equal(report.pending.length, 0);
  assert.equal(report.overlaps.length, 1);
  const ov = report.overlaps[0]!;
  assert.deepEqual(ov.box, { x: 8, y: 0, width: 4, height: 6 });
  assert.equal(ov.dedupe, 'merged');
  assert.equal(ov.equalCells, 24);
  assert.equal(ov.identicalValueMatches, 24);
  assert.equal(ov.unknownCells, 0);
  assert.equal(ov.sourceGate, true);
  assert.equal(ov.positionGate, true);
  assert.equal(ov.calibrationConsistent, true);
  assert.deepEqual(ov.calibrationShift, { dx: 0, dy: 0, limit: 0 });
  const dup = report.segments.filter(s => s.kind === 'duplicate');
  assert.equal(dup.length, 1);
  assert.equal(dup[0]!.deduped, true);
  assert.deepEqual(dup[0]!.providers.map(p => p.studio).sort(), ['EAST', 'WEST']);
  const exclusive = report.segments.filter(s => s.kind === 'exclusive');
  assert.equal(exclusive.length, 2);
  assert.deepEqual(exclusive.map(s => s.providers[0]!.studio).sort(), ['EAST', 'WEST']);
  for (const segment of exclusive) assert.equal(segment.stats.area, 48);
  assert.deepEqual(report.providers.map(p => [p.studio, p.chunks, p.exclusiveCells, p.duplicateCells]),
    [['EAST', 1, 48, 24], ['WEST', 1, 48, 24]]);
  assert.equal(report.totals.proven, 120);
  assert.equal(report.totals.unknown, 0);
  assert.deepEqual(report.canvas.rows.map(row => row.map(t => t ?? -1)), scrollFull.rows);
  const plateBytes = encodeAssemblyPlate(report);
  const plate = scanPlate(plateBytes);
  assert.deepEqual(plate.lines.map(line => line.status), Array(6).fill('ok'));
  assert.deepEqual(assemblyPlateDraft(report).rows, scrollFull.rows);
});

test('相同数值不等于同一位置：校准漂移时全部吻合仍进入待核', () => {
  const drift = shiftedEast();
  const report = assembleChunks([
    { name: 'WEST', bytes: pair.bytesA },
    { name: 'EAST-DRIFT', bytes: drift.bytesB },
  ]);
  assert.equal(report.status, 'review');
  const ov = report.overlaps[0]!;
  assert.equal(ov.equalCells, 12);
  assert.equal(ov.unequalCells, 0);
  assert.equal(ov.calibrationConsistent, false);
  assert.deepEqual(ov.calibrationShift, { dx: 2, dy: 0, limit: 0 });
  assert.equal(ov.dedupe, 'held');
  assert.match(ov.reasons.join('；'), /校准不同/);
  assert.ok(report.pending.some(p => p.kind === 'calibration'));
  const held = report.segments.find(s => s.kind === 'held')!;
  assert.equal(held.deduped, false);
  const review = reviewScroll([
    { name: 'WEST', bytes: pair.bytesA },
    { name: 'EAST-DRIFT', bytes: drift.bytesB },
  ], pair.fullBytes);
  assert.equal(review.handoverable, false);
  assert.equal(review.comparison.sameRaster, false);
});

test('坏块里的空白不能借重合对侧看似已证', () => {
  const damaged = damageWestRow2(pair.bytesA);
  const report = assembleChunks([
    { name: 'WEST-BAD', bytes: damaged },
    { name: 'EAST', bytes: pair.bytesB },
  ]);
  assert.equal(report.status, 'review');
  const ov = report.overlaps[0]!;
  assert.equal(ov.dedupe, 'held');
  assert.equal(ov.positionGate, false);
  assert.ok(ov.unknownCells > 0);
  assert.match(ov.reasons.join('；'), /坏行|位置无据/);
  const damagedPending = report.pending.find(p => p.kind === 'damaged')!;
  assert.deepEqual(damagedPending.rows, [2]);
  assert.match(damagedPending.text, /空白/);
  assert.ok(report.segments.some(s => s.kind === 'held' && s.providers.length === 2));
  // WEST 坏行的独占段（前 8 列）保持 null；EAST 在重合区的零只代表 EAST 自己。
  assert.equal(report.canvas.rows[2]!.slice(0, 8).every(t => t === null), true);
  assert.equal(report.canvas.rows[2]![8], 0);
  assert.equal(report.chunks[0]!.contributions, 60);
  const review = reviewScroll([
    { name: 'WEST-BAD', bytes: damaged },
    { name: 'EAST', bytes: pair.bytesB },
  ], pair.fullBytes);
  assert.equal(review.handoverable, false);
  assert.ok(review.comparison.cells.unknownAssembled === 8);
  assert.equal(review.comparison.sameRaster, false);
});

test('来源版次或序号冲突时不按同一次资料去重，重传相同文件则合并', () => {
  const revised = revisedEast();
  const clash = assembleChunks([
    { name: 'WEST', bytes: pair.bytesA },
    { name: 'EAST-R2', bytes: revised.bytesB },
  ]);
  assert.equal(clash.status, 'review');
  assert.equal(clash.overlaps[0]!.sourceGate, false);
  assert.equal(clash.overlaps[0]!.dedupe, 'held');
  assert.match(clash.overlaps[0]!.reasons.join('；'), /来源无据/);

  const { label: _label, ...aWithoutLabel } = pair.draftA;
  const sameIndexOther = encodeChunk({ ...aWithoutLabel, studio: 'WEST2' });
  const indexClash = assembleChunks([
    { name: 'A1', bytes: pair.bytesA },
    { name: 'A2', bytes: sameIndexOther },
    { name: 'EAST', bytes: pair.bytesB },
  ]);
  assert.ok(indexClash.pending.some(p => p.kind === 'index'));
  assert.equal(indexClash.status, 'review');

  const retransmit = assembleChunks([
    { name: 'WEST-1', bytes: pair.bytesA },
    { name: 'WEST-2', bytes: pair.bytesA },
    { name: 'EAST', bytes: pair.bytesB },
  ]);
  assert.equal(retransmit.arrived, 2);
  assert.deepEqual(retransmit.chunks[0]!.arrivalNames, ['WEST-1', 'WEST-2']);
  assert.equal(retransmit.status, 'ready');

  const withGarbage = assembleChunks([
    { name: 'GOOD', bytes: pair.bytesA },
    { name: 'GARBAGE', bytes: Buffer.from([0x49, 0x4e, 0x4b, 0x43, 1, 0]) },
  ]);
  assert.equal(withGarbage.unreadable.length, 1);
  assert.equal(withGarbage.unreadable[0]!.name, 'GARBAGE');
  assert.throws(() => assembleChunks([{ name: 'ONLY-BAD', bytes: Buffer.alloc(4) }]), /没有可读取的分块/);
});

test('整版对照拒绝尺寸或印色不一致，并统计真实着墨变化', () => {
  const report = assembleChunks([
    { name: 'WEST', bytes: pair.bytesA },
    { name: 'EAST', bytes: pair.bytesB },
  ]);
  const gold = encodePlate({
    ...scrollFull, ink: 'gold' as const,
  });
  assert.throws(() => compareScroll(report, fullPlateGrid(gold)), /印色.*不同/);
  const smaller = encodePlate({ ...scrollFull, width: 10, rows: scrollFull.rows.map(r => r.slice(0, 10)) });
  assert.throws(() => compareScroll(report, fullPlateGrid(smaller)), /尺寸/);
  const drift = shiftedEast();
  const driftReport = assembleChunks([
    { name: 'WEST', bytes: pair.bytesA },
    { name: 'EAST', bytes: drift.bytesB },
  ]);
  const cmp = compareScroll(driftReport, fullPlateGrid(pair.fullBytes));
  assert.equal(cmp.sameRaster, false);
  assert.ok(cmp.cells.differing > 0);
  assert.ok(cmp.differing.length <= 64);
  assert.equal(cmp.fullDigest, finger(pair.fullBytes));
});

test('分块交接包冻结原件，核验端独立复算且篡改被拒', () => {
  const packet = packScroll(pair.fullBytes, [pair.bytesA, pair.bytesB]);
  const handover = checkScrollPack(packet);
  assert.equal(handover.review.verdict, 'ready');
  assert.equal(handover.review.handoverable, true);
  assert.deepEqual(handover.chunkSizes, [pair.bytesA.length, pair.bytesB.length]);
  assert.equal(handover.fullSize, pair.fullBytes.length);
  assert.equal(handover.receipt, finger(packet));
  const tampered = Buffer.from(packet);
  tampered[tampered.length - 1] ^= 0x07;
  assert.throws(() => checkScrollPack(tampered), /内容和摘要/);
});

test('拼合整版仍可进入既有样张/对照流程，与原整版结果互相对照', () => {
  const report = assembleChunks([
    { name: 'WEST', bytes: pair.bytesA },
    { name: 'EAST', bytes: pair.bytesB },
  ]);
  const merged = encodeAssemblyPlate(report);
  const depot = new Depot();
  depot.add(pair.fullBytes);
  depot.add(merged);
  const baseWork: Work = {
    name: '长幅原整版', station: 'BENCH-7', width: 20, height: 6,
    trim: { x: 0, y: 0, width: 20, height: 6 }, pointBudget: 64,
    inkBudget: { black: 500 },
    layers: [{
      name: 'FULL', plate: { studio: 'MASTER', id: 'LONG-SCROLL', revision: 1 },
      digest: finger(pair.fullBytes), ink: 'black', x: 0, y: 0, rotate: 0,
    }],
  };
  const mergedWork: Work = {
    ...baseWork, name: '长幅分块拼合',
    layers: [{
      name: 'MERGED', plate: { studio: 'WEST', id: 'LONG-SCROLL', revision: 1 },
      digest: finger(merged), ink: 'black', x: 0, y: 0, rotate: 0,
    }],
  };
  const before = produce(depot, baseWork);
  const after = produce(depot, mergedWork);
  assert.equal(before.supported, true);
  assert.equal(after.supported, true);
  assert.equal(before.bitmapDigest, after.bitmapDigest);
  const diff = compare(depot, baseWork, mergedWork);
  assert.equal(diff.sameRaster, true);
  assert.deepEqual(diff.inkChanges, []);
});

test('正式 CLI 完成分块编码、检查、分割、拼合、复核与交接包复算', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'pq-chunk-cli-'));
  context.after(() => rm(dir, { force: true, recursive: true }));
  const westJson = join(dir, 'west.json');
  const eastJson = join(dir, 'east.json');
  const masterJson = join(dir, 'master.json');
  const planJson = join(dir, 'plan.json');
  const westInkc = join(dir, 'west.inkc');
  const eastInkc = join(dir, 'east.inkc');
  const mergedInkb = join(dir, 'merged.inkb');
  const packet = join(dir, 'scroll.scrp');
  const outDir = join(dir, 'split');
  await writeFile(westJson, JSON.stringify(pair.draftA));
  await writeFile(eastJson, JSON.stringify(pair.draftB));
  await writeFile(masterJson, JSON.stringify(scrollFull));
  await writeFile(planJson, JSON.stringify({
    chunks: [
      { index: 0, count: 2, x: 0, y: 0, width: 12, height: 6, studio: 'WEST', file: 'w.inkc' },
      { index: 1, count: 2, x: 8, y: 0, width: 12, height: 6, studio: 'EAST', file: 'e.inkc' },
    ],
  }));

  const encoded = invoke('encode-chunk', westJson, westInkc);
  assert.equal(encoded.status, 0, encoded.stderr);
  const encodedEast = invoke('encode-chunk', eastJson, eastInkc);
  assert.equal(encodedEast.status, 0, encodedEast.stderr);
  const inspect = invoke('inspect-chunk', westInkc);
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(JSON.parse(inspect.stdout).header.studio, 'WEST');
  assert.equal(JSON.parse(inspect.stdout).calibration.verified, true);

  const split = invoke('split-scroll', masterJson, planJson, outDir);
  assert.equal(split.status, 0, split.stderr);
  const splitJson = JSON.parse(split.stdout);
  assert.equal(splitJson.count, 2);
  assert.ok(await readFile(join(outDir, 'w.inkc')));
  assert.ok(await readFile(join(outDir, 'e.inkc')));

  const partial = invoke('assemble', westInkc);
  assert.equal(partial.status, 0, partial.stderr);
  assert.equal(JSON.parse(partial.stdout).status, 'partial');
  const partialOut = invoke('assemble', '--out', mergedInkb, westInkc);
  assert.equal(partialOut.status, 1);
  assert.equal(JSON.parse(partialOut.stderr).code, 'incomplete');
  await assert.rejects(readFile(mergedInkb), /ENOENT/);

  const ready = invoke('assemble', westInkc, eastInkc);
  assert.equal(ready.status, 0, ready.stderr);
  const readyJson = JSON.parse(ready.stdout);
  assert.equal(readyJson.status, 'ready');
  assert.equal(readyJson.overlaps[0].dedupe, 'merged');

  const withOut = invoke('assemble', '--out', mergedInkb, westInkc, eastInkc);
  assert.equal(withOut.status, 0, withOut.stderr);
  assert.equal(JSON.parse(withOut.stdout).plateFingerprint, finger(await readFile(mergedInkb)));
  const mergedCheck = invoke('inspect', mergedInkb);
  assert.equal(mergedCheck.status, 0, mergedCheck.stderr);

  const fullInkb = join(dir, 'full.inkb');
  await writeFile(fullInkb, pair.fullBytes);
  const review2 = invoke('scroll-review', fullInkb, westInkc, eastInkc);
  assert.equal(review2.status, 0, review2.stderr);
  assert.equal(JSON.parse(review2.stdout).comparison.sameRaster, true);

  // split-scroll 也接受当前整版 INKB 二进制作为母版（双向互读）。
  const splitBin = invoke('split-scroll', fullInkb, planJson, join(dir, 'split-bin'));
  assert.equal(splitBin.status, 0, splitBin.stderr);
  assert.equal(JSON.parse(splitBin.stdout).count, 2);
  assert.ok(await readFile(join(dir, 'split-bin', 'w.inkc')));

  const packed = invoke('scroll-pack', packet, fullInkb, westInkc, eastInkc);
  assert.equal(packed.status, 0, packed.stderr);
  assert.equal(JSON.parse(packed.stdout).review.verdict, 'ready');
  const verified = invoke('verify-scroll', packet);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout).receipt, JSON.parse(packed.stdout).receipt);

  // 别名命令同样可用。
  const alias = invoke('chunk-encode', eastJson, join(dir, 'east-alias.inkc'));
  assert.equal(alias.status, 0, alias.stderr);
  const aliasAssemble = invoke('assemble-chunks', westInkc, eastInkc);
  assert.equal(aliasAssemble.status, 0, aliasAssemble.stderr);
  assert.equal(JSON.parse(aliasAssemble.stdout).status, 'ready');
});
