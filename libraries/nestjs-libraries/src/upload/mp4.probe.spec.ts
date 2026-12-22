import { parseMoov } from './mp4.probe';

const box = (type: string, payload: Buffer) => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, payload]);
};

const mvhd = (timescale: number, duration: number) => {
  const payload = Buffer.alloc(100);
  payload.writeUInt32BE(timescale, 12);
  payload.writeUInt32BE(duration, 16);
  return box('mvhd', payload);
};

const trak = (width: number, height: number, rotated = false) => {
  const payload = Buffer.alloc(84);
  payload.writeInt32BE(rotated ? 0 : 0x10000, 40);
  payload.writeInt32BE(rotated ? 0x10000 : 0, 44);
  payload.writeUInt32BE(width * 65536, 76);
  payload.writeUInt32BE(height * 65536, 80);
  return box('trak', box('tkhd', payload));
};

describe('parseMoov', () => {
  it('reads the length and the video track size, ignoring the audio track', () => {
    expect(parseMoov(Buffer.concat([mvhd(1000, 30500), trak(0, 0), trak(1080, 1920)]))).toEqual({
      durationSeconds: 30.5,
      width: 1080,
      height: 1920,
    });
  });

  it('swaps the size of a recording stored landscape with a 90 degree display matrix', () => {
    expect(parseMoov(Buffer.concat([mvhd(600, 600), trak(1920, 1080, true)]))).toMatchObject({
      width: 1080,
      height: 1920,
    });
  });
});
