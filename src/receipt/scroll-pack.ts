import { integer } from '../errors.js';
import { BufferSink, finger, plateCap, unwrap, wrap } from '../plate/binary.js';
import { chunkCap, maxChunks } from '../plate/chunk.js';
import { reviewScroll, type ScrollReview } from '../desk/scroll-review.js';

/**
 * 长幅分块交接包：冻结原整版与各块二进制原件，核验端重新执行拼合、
 * 闸门判定和整版对照，不依赖出具时的任何结论。
 */
const tag = 'SCRL';
export const scrollPackCap = 24 * plateCap;

export interface ScrollHandover {
  readonly receipt: string;
  readonly review: ScrollReview;
  readonly chunkSizes: readonly number[];
  readonly fullSize: number;
}

export function packScroll(full: Buffer, chunks: readonly Buffer[]): Buffer {
  integer(chunks.length, 1, maxChunks, '分块数量');
  integer(full.length, 1, plateCap, '原整版大小');
  const body = new BufferSink(scrollPackCap - 37);
  body.byte(chunks.length);
  for (const chunk of chunks) {
    integer(chunk.length, 1, chunkCap, '分块大小');
    body.word(chunk.length).bytes(chunk);
  }
  body.word(full.length).bytes(full);
  return wrap(tag, body.finish(), scrollPackCap);
}

export function checkScrollPack(input: Buffer): ScrollHandover {
  const reader = unwrap(tag, input, scrollPackCap);
  const count = integer(reader.byte(), 1, maxChunks, '分块数量');
  const chunkSizes: number[] = [];
  const chunks: Buffer[] = [];
  for (let i = 0; i < count; i += 1) {
    const size = integer(reader.word(), 1, chunkCap, '分块大小');
    chunkSizes.push(size);
    chunks.push(reader.bytes(size));
  }
  const fullSize = integer(reader.word(), 1, plateCap, '原整版大小');
  const full = reader.bytes(fullSize);
  reader.end();
  const review = reviewScroll(
    chunks.map((bytes, i) => ({ name: `PACK-CHUNK-${i + 1}`, bytes })),
    full,
  );
  return { receipt: finger(input), review, chunkSizes, fullSize };
}
