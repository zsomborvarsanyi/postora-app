// social.abstract.ts statically imports `sharp`, a native module; this spec never touches image processing.
import 'reflect-metadata';
jest.mock('sharp', () => ({ __esModule: true, default: {} }));
jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: () => Promise.resolve() }));

import { TiktokProvider } from './tiktok.provider';

describe('TikTok video source and stalled status', () => {
  const video = { id: 'p', message: 'hi', settings: { privacy_level: 'SELF_ONLY' }, media: [{ path: 'https://x/uploads/v.mp4' }] } as any;
  const init = async () => {
    const provider: any = new TiktokProvider();
    provider.mediaSize = jest.fn(async () => 123);
    provider.uploadTikTokVideoBytes = jest.fn(async () => undefined);
    provider.fetch = jest.fn(async () => ({
      json: async () => ({ data: { publish_id: 'pub', upload_url: 'https://up' } }),
    }));
    const [res] = await provider.postPending('id', 'tok', [video], {});
    return { provider, res, body: JSON.parse(provider.fetch.mock.calls[0][1].body) };
  };

  afterEach(() => delete process.env.TIKTOK_VIDEO_SOURCE);

  it('pushes the file by default', async () => {
    const { provider, res, body } = await init();
    expect(body.source_info).toEqual({ source: 'FILE_UPLOAD', video_size: 123, chunk_size: 123, total_chunk_count: 1 });
    expect(provider.uploadTikTokVideoBytes).toHaveBeenCalled();
    expect(res.pendingData).toEqual({ publishId: 'pub', videoSize: 123 });
  });

  it('lets TikTok pull the video when switched', async () => {
    process.env.TIKTOK_VIDEO_SOURCE = 'PULL_FROM_URL';
    const { provider, res, body } = await init();
    expect(body.source_info).toEqual({ source: 'PULL_FROM_URL', video_url: 'https://x/uploads/v.mp4' });
    expect(provider.mediaSize).not.toHaveBeenCalled();
    expect(provider.uploadTikTokVideoBytes).not.toHaveBeenCalled();
    expect(res.pendingData).toEqual({ publishId: 'pub' });
  });

  it('keeps polling, then fails with the status, bytes and publish id', () => {
    const provider = new TiktokProvider();
    const first = provider.pendingOrStalled({ status: 'PROCESSING_UPLOAD' }, { publishId: 'pub', videoSize: 10 }, 1000);
    expect(first).toEqual({ status: 'pending', pendingData: { publishId: 'pub', videoSize: 10, firstCheckAt: 1000 } });

    const later = 1000 + TiktokProvider.TIKTOK_STALL_MS;
    expect(() =>
      provider.pendingOrStalled({ status: 'PROCESSING_UPLOAD', uploaded_bytes: 10 }, first.pendingData as any, later)
    ).toThrow('TikTok stuck in PROCESSING_UPLOAD after 27 min, uploaded 10 of 10 bytes, publishId=pub.');
  });
});
