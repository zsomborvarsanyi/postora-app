// Length and frame size of an mp4, read from its header boxes with HTTP range requests so a 1 GB upload is never
// buffered. The image ships no ffprobe, and music-metadata (already a dependency) reports no frame size for mp4.
export type VideoInfo = {
  durationSeconds: number;
  width: number;
  height: number;
};

type Box = { type: string; start: number; end: number; next: number };

// the box whose header starts at `at`; start/end delimit its payload
const readBox = (buf: Buffer, at: number, limit: number): Box | null => {
  if (at + 8 > buf.length) {
    return null;
  }
  let size = buf.readUInt32BE(at);
  let header = 8;
  if (size === 1 && at + 16 <= buf.length) {
    size = Number(buf.readBigUInt64BE(at + 8));
    header = 16;
  }
  if (size === 0) {
    size = limit - at;
  }
  if (size < header) {
    return null;
  }
  return {
    type: buf.toString('latin1', at + 4, at + 8),
    start: at + header,
    end: at + size,
    next: at + size,
  };
};

const children = (buf: Buffer, start: number, end: number) => {
  const list: Box[] = [];
  for (let box = readBox(buf, start, end); box && box.end <= end; box = readBox(buf, box.next, end)) {
    list.push(box);
  }
  return list;
};

// `moov` is the payload of the file's moov box
export const parseMoov = (moov: Buffer): VideoInfo => {
  const info: VideoInfo = { durationSeconds: 0, width: 0, height: 0 };

  for (const box of children(moov, 0, moov.length)) {
    if (box.type === 'mvhd') {
      const v1 = moov[box.start] === 1;
      const timescale = moov.readUInt32BE(box.start + (v1 ? 20 : 12));
      const duration = v1
        ? Number(moov.readBigUInt64BE(box.start + 24))
        : moov.readUInt32BE(box.start + 16);
      info.durationSeconds = timescale ? duration / timescale : 0;
    }

    if (box.type === 'trak') {
      const tkhd = children(moov, box.start, box.end).find((b) => b.type === 'tkhd');
      if (!tkhd) {
        continue;
      }
      const matrix = tkhd.start + (moov[tkhd.start] === 1 ? 52 : 40);
      const width = moov.readUInt32BE(matrix + 36) / 65536;
      const height = moov.readUInt32BE(matrix + 40) / 65536;
      // audio tracks carry 0x0
      if (width && height && !info.width) {
        // a phone recording is stored landscape with a 90/270 degree display matrix (a = 0, b != 0)
        const rotated = moov.readInt32BE(matrix) === 0 && moov.readInt32BE(matrix + 4) !== 0;
        info.width = rotated ? height : width;
        info.height = rotated ? width : height;
      }
    }
  }

  return info;
};

const readRange = async (url: string, start: number, length: number) => {
  const response = await fetch(url, {
    headers: { Range: `bytes=${start}-${start + length - 1}` },
    signal: AbortSignal.timeout(20000),
  });
  if (response.status !== 206) {
    throw new Error(`range request answered ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
};

export const probeMp4 = async (url: string): Promise<VideoInfo> => {
  // top-level boxes are few (ftyp, free, mdat, moov); the cap only stops a corrupt file from looping
  for (let at = 0, i = 0; i < 64; i++) {
    const box = readBox(await readRange(url, at, 16), 0, Number.MAX_SAFE_INTEGER);
    if (!box) {
      break;
    }
    if (box.type === 'moov') {
      const length = box.end - box.start;
      if (length > 64 * 1024 * 1024) {
        break;
      }
      return parseMoov(await readRange(url, at + box.start, length));
    }
    at += box.next;
  }
  throw new Error('no moov box found');
};
