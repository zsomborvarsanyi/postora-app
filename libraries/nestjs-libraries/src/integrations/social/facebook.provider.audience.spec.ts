// social.abstract.ts statically imports `sharp`, a native module; this spec never touches image processing.
import 'reflect-metadata'; // the FB settings DTO's class-transformer decorators need it at import time
jest.mock('sharp', () => ({ __esModule: true, default: {} }));
jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: () => Promise.resolve() }));

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FacebookDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto';
import { FacebookProvider } from './facebook.provider';
import { getValidationSchemas } from '@gitroom/nestjs-libraries/chat/validation.schemas.helper';

describe('Facebook audience targeting', () => {
  const publish = async (settings: any, media: any[] = []) => {
    const provider: any = new FacebookProvider();
    provider.fetch = jest.fn(async () => ({
      json: async () => ({ id: '1_2', permalink_url: 'u', video_id: 'v', upload_url: 'up' }),
    }));
    provider.fbVideoStatus = jest.fn(async () => true);
    await provider.postNonStory('PAGE', 'tok', [{ id: 'p', message: 'hi', settings, media }]);
    return provider.fetch.mock.calls.at(-1);
  };
  const reel = [{ path: 'https://x/video.mp4' }];
  const errors = async (settings: any) =>
    (await validate(plainToInstance(FacebookDto, settings))).map((p) => p.property);

  it('prefers the audience by default, on the feed', async () => {
    const [url, options] = await publish({ audience_countries: ['us', 'GB'], audience_locales: [1001] });
    expect(url).toContain('/PAGE/feed');
    const body = JSON.parse(options.body);
    expect(body.feed_targeting).toEqual({ geo_locations: { countries: ['US', 'GB'] }, locales: [1001] });
    expect(body.targeting).toBeUndefined();
  });

  it('restricts the audience on the publishing call of a reel', async () => {
    const [url, options] = await publish({ audience_mode: 'restrict', audience_countries: ['US'] }, reel);
    expect(url).toContain('upload_phase=finish');
    expect(JSON.parse(options.body)).toEqual({ targeting: { geo_locations: { countries: ['US'] } } });
  });

  it('leaves posts without an audience untouched', async () => {
    const [, feed] = await publish({ audience_mode: 'restrict', audience_countries: [] });
    expect(JSON.parse(feed.body)).toEqual({ message: 'hi', published: true });
    expect((await publish({}, reel))[1]).toEqual({ method: 'POST' });
  });

  it('validates the settings the API receives', async () => {
    expect(await errors({})).toEqual([]);
    expect(await errors({ audience_mode: 'prefer', audience_countries: ['US'], audience_locales: [1001, 6] })).toEqual([]);
    expect(await errors({ audience_countries: ['USA'] })).toEqual(['audience_countries']);
    expect(await errors({ audience_countries: Array(26).fill('US') })).toEqual(['audience_countries']);
    expect(await errors({ audience_locales: [999999] })).toEqual(['audience_locales']);
    expect(await errors({ audience_mode: 'x' })).toEqual(['audience_mode']);
  });

  it('refuses an audience on stories', async () => {
    const media: any = [[{ path: 'a.jpg' }]];
    const provider = new FacebookProvider();
    expect(await provider.checkValidity(media, { post_type: 'story' })).toBe(true);
    expect(await provider.checkValidity(media, { post_type: 'story', audience_countries: ['US'] })).toContain('not available');
  });

  it('refuses a scheduled draft story with an audience before uploading anything', async () => {
    const provider: any = new FacebookProvider();
    provider.fetch = jest.fn();
    await expect(
      provider.postPending('PAGE', 'tok', [
        { id: 'p', message: '', media: [{ path: 'a.jpg' }], settings: { post_type: 'story', audience_locales: [1001] } },
      ])
    ).rejects.toBeDefined();
    expect(provider.fetch).not.toHaveBeenCalled();
  });

  it('is described in the schema API and MCP clients read', () => {
    const { properties }: any = getValidationSchemas().FacebookDto;
    expect(properties.audience_mode.enum).toEqual(['prefer', 'restrict']);
    expect(properties.audience_countries.type).toBe('array');
    expect(properties.audience_locales.description).toContain('1001 = English (All)');
  });
});
