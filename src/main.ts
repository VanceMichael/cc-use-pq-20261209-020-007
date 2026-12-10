import { reconcile } from './desk/inventory.js';
import { regionOf } from './plate/region.js';
import { checkSlip, makeSlip, slipCap } from './receipt/register-slip.js';
import { ProofFault, reject } from './errors.js';
import { plateCap, finger } from './plate/binary.js';
import { encodePlate, scanPlate, type PlateDraft } from './plate/format.js';
import { Depot } from './desk/depot.js';
import { compare } from './desk/compare.js';
import { produce } from './desk/impression.js';
import { archiveCap, checkRelease, release } from './receipt/archive.js';
import { readFile, writeComplete } from './cli/files.js';
import { configCap, draft, expected, json, slip, window, work, chunkDraft, splitPlan } from './cli/input.js';
import { chunkCap, encodeChunk, scanChunk, splitPlate as splitChunks } from './plate/chunk.js';
import { assembleChunks, encodeAssemblyPlate } from './desk/assemble.js';
import { reviewScroll } from './desk/scroll-review.js';
import { checkScrollPack, packScroll, scrollPackCap } from './receipt/scroll-pack.js';
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

const help = `离线版画样张交接台
  encode <印版 JSON> <输出印版>
  inspect <印版>
  region <窗口 JSON> <印版>
  inventory <预期 JSON> <印版> [更多印版...]
  calibrate <测量 JSON> <印版> <校准交接件>
  verify-alignment <校准交接件>
  sample <作业 JSON> <印版> [更多印版...]
  compare <旧作业 JSON> <新作业 JSON> <印版> [更多印版...]
  release <作业 JSON> <输出交接件> <印版> [更多印版...]
  verify <交接件>
  encode-chunk <分块 JSON> <输出分块 INKC>
  inspect-chunk <分块 INKC>
  split-scroll <整版 JSON> <分割计划 JSON> <输出目录>
  assemble [--out <拼合整版 INKB>] <分块 INKC> [更多分块...]
  scroll-review <原整版 INKB> <分块 INKC> [更多分块...]
  scroll-pack <输出交接包 SCRL> <原整版 INKB> <分块 INKC> [更多分块...]
  verify-scroll <分块交接包 SCRL>`;

function args(input: string[], min: number, max = min): void {
  if (input.length < min || input.length > max) {
    reject('format', '参数数量错误，请查看 --help');
  }
}

function parseFlags(input: string[]): { positionals: string[]; out: string | undefined } {
  const positionals: string[] = [];
  let out: string | undefined;
  for (let i = 0; i < input.length; i += 1) {
    const token = input[i]!;
    if (token === '--out') {
      out = input[i + 1];
      if (out === undefined) reject('format', '--out 后需要输出路径');
      i += 1;
    } else if (token.startsWith('--out=')) {
      out = token.slice('--out='.length);
    } else if (token.startsWith('--')) {
      reject('format', `未知参数 ${token}`);
    } else {
      positionals.push(token);
    }
  }
  if (out !== undefined && out.length === 0) reject('format', '--out 路径不能为空');
  return { positionals, out };
}

function simpleOutputName(name: string): string {
  const safe = basename(name);
  if (!name || safe !== name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    reject('format', '分块文件名必须是输出目录下的简单文件名');
  }
  return safe;
}

async function j(path: string): Promise<unknown> {
  return json(await readFile(path, configCap));
}

/** 分割母版既可以是印版 JSON 草稿，也可以是当前整版 INKB 二进制。 */
async function loadPlateDraft(path: string): Promise<PlateDraft> {
  const bytes = await readFile(path, configCap);
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'INKB') {
    const scan = scanPlate(bytes);
    if (scan.lines.some(line => line.status !== 'ok')) {
      reject('incomplete', '原整版含有坏行，不能作为分割母版');
    }
    return {
      studio: scan.header.studio, id: scan.header.id, revision: scan.header.revision,
      ink: scan.header.ink, width: scan.header.width, height: scan.header.height,
      rows: scan.lines.map(line => (line.status === 'ok' ? Array.from(line.values) : [])),
    };
  }
  return draft(json(bytes));
}

async function load(paths: string[]): Promise<Depot> {
  const depot = new Depot();
  for (const path of paths) depot.add(await readFile(path, plateCap));
  return depot;
}

async function run([command, ...input]: string[]): Promise<unknown> {
  switch (command) {
    case 'encode': {
      args(input, 2);
      const bytes = encodePlate(draft(await j(input[0])));
      await writeComplete(input[1], bytes);
      const { header, fingerprint } = scanPlate(bytes);
      return { header, fingerprint, bytes: bytes.length };
    }
    case 'inspect': {
      args(input, 1);
      const mark = scanPlate(await readFile(input[0], plateCap));
      return { ...mark, lines: mark.lines.map(line => {
        if (line.status === 'bad') return line;
        const { values, ...location } = line;
        return { ...location, samples: Array.from(values) };
      }) };
    }
    case 'region':
      args(input, 2);
      return regionOf(await readFile(input[1], plateCap), window(await j(input[0])));
    case 'inventory': {
      args(input, 2, 65);
      const queue = [];
      for (const [i, file] of input.slice(1).entries()) {
        queue.push({ name: 'ARRIVAL-' + (i + 1), bytes: await readFile(file, plateCap) });
      }
      return reconcile(expected(await j(input[0])), queue);
    }
    case 'calibrate': {
      args(input, 3);
      const bytes = makeSlip(slip(await j(input[0])), await readFile(input[1], plateCap));
      const info = checkSlip(bytes);
      await writeComplete(input[2], bytes);
      return info;
    }
    case 'verify-alignment':
      args(input, 1);
      return checkSlip(await readFile(input[0], slipCap));
    case 'sample': {
      args(input, 2, 9);
      return produce(await load(input.slice(1)), work(await j(input[0])));
    }
    case 'compare': {
      args(input, 3, 18);
      return compare(await load(input.slice(2)), work(await j(input[0])), work(await j(input[1])));
    }
    case 'release': {
      args(input, 3, 10);
      const bytes = release(await load(input.slice(2)), work(await j(input[0])));
      const result = checkRelease(bytes);
      await writeComplete(input[1], bytes);
      return result;
    }
    case 'verify':
      args(input, 1);
      return checkRelease(await readFile(input[0], archiveCap));
    case 'encode-chunk':
    case 'chunk-encode':
    case 'encode-chunks': {
      args(input, 2);
      const bytes = encodeChunk(chunkDraft(await j(input[0])));
      await writeComplete(input[1], bytes);
      const mark = scanChunk(bytes);
      return { tag: 'INKC', header: mark.header, fingerprint: mark.fingerprint, bytes: bytes.length };
    }
    case 'inspect-chunk':
    case 'chunk-inspect': {
      args(input, 1);
      const mark = scanChunk(await readFile(input[0], chunkCap));
      return {
        ...mark,
        lines: mark.lines.map(line => {
          if (line.status === 'bad') return line;
          const { values, ...location } = line;
          return { ...location, samples: Array.from(values) };
        }),
      };
    }
    case 'split-scroll': {
      args(input, 3);
      const plate = await loadPlateDraft(input[0]!);
      const plan = splitPlan(await j(input[1]));
      const chunks = splitChunks(plate, plan.chunks);
      await mkdir(input[2], { recursive: true });
      const written = [];
      for (const [i, chunk] of chunks.entries()) {
        const spec = plan.chunks[i]!;
        const fileName = simpleOutputName(spec.file ?? `chunk-${String(chunk.index).padStart(2, '0')}.inkc`);
        const bytes = encodeChunk(chunk);
        const output = join(input[2], fileName);
        await writeComplete(output, bytes);
        written.push({ file: fileName, index: chunk.index, studio: chunk.studio,
          fingerprint: finger(bytes), bytes: bytes.length });
      }
      return { outDir: input[2], count: written.length, chunks: written };
    }
    case 'assemble':
    case 'assemble-chunks':
    case 'join-chunks':
    case 'merge-chunks':
    case 'merge': {
      const { positionals, out } = parseFlags(input);
      args(positionals, 1, 64);
      const arrivals = [];
      for (const [i, path] of positionals.entries()) {
        arrivals.push({ name: basename(path) || 'CHUNK-' + (i + 1), bytes: await readFile(path, chunkCap) });
      }
      const report = assembleChunks(arrivals);
      if (out !== undefined) {
        if (!report.canClaim) {
          const first = report.pending[0];
          reject('incomplete', `分块拼合尚不能领取（${report.status}）：${first?.text ?? '存在未证范围'}`);
        }
        const bytes = encodeAssemblyPlate(report);
        await writeComplete(out, bytes);
        return { ...report, written: out, plateFingerprint: finger(bytes), plateBytes: bytes.length };
      }
      return report;
    }
    case 'scroll-review':
    case 'review-scroll':
    case 'chunk-review': {
      args(input, 2, 65);
      const full = await readFile(input[0], plateCap);
      const arrivals = [];
      for (const [i, path] of input.slice(1).entries()) {
        arrivals.push({ name: basename(path) || 'CHUNK-' + (i + 1), bytes: await readFile(path, chunkCap) });
      }
      return reviewScroll(arrivals, full);
    }
    case 'scroll-pack':
    case 'pack-scroll':
    case 'pack-chunks': {
      args(input, 3, 66);
      const out = input[0]!;
      const full = await readFile(input[1]!, plateCap);
      const chunks = [];
      for (const path of input.slice(2)) chunks.push(await readFile(path, chunkCap));
      const bytes = packScroll(full, chunks);
      await writeComplete(out, bytes);
      return checkScrollPack(bytes);
    }
    case 'verify-scroll':
    case 'verify-scroll-pack':
    case 'verify-chunks':
      args(input, 1);
      return checkScrollPack(await readFile(input[0], scrollPackCap));
    default:
      reject('format', '未知命令，请查看 --help');
  }
}

const input = process.argv.slice(2);
if (!input.length || input[0] === '--help') {
  console.log(help);
} else {
  try {
    console.log(JSON.stringify(await run(input), null, 2));
  } catch (err) {
    const known = err instanceof ProofFault;
    console.error(JSON.stringify({
      code: known ? err.code : 'io', message: err instanceof Error ? err.message : String(err),
      ...(known && err.offset !== undefined ? { offset: err.offset } : {}),
    }));
    process.exitCode = 1;
  }
}
