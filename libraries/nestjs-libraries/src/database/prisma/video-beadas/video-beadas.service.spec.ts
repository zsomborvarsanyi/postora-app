// Same reasoning as comment-automation.lon-link.spec.ts: these modules pull in ESM-only or native packages this
// repo's jest transform doesn't handle, and this spec replaces every one of them with a fake anyway.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class IntegrationManager {},
}));
jest.mock('@gitroom/nestjs-libraries/database/prisma/integrations/integration.service', () => ({
  IntegrationService: class IntegrationService {},
}));
jest.mock('@gitroom/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class PostsService {},
}));
jest.mock('@gitroom/nestjs-libraries/database/prisma/comment-automation/comment-automation.service', () => ({
  CommentAutomationService: class CommentAutomationService {},
}));
jest.mock('@gitroom/nestjs-libraries/database/prisma/media/media.service', () => ({
  MediaService: class MediaService {},
}));
jest.mock('@gitroom/nestjs-libraries/upload/mp4.probe', () => ({ probeMp4: jest.fn() }));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => {
  const held = new Set<string>();
  return {
    ioRedis: {
      set: jest.fn(async (key: string) => (held.has(key) ? null : (held.add(key), 'OK'))),
      del: jest.fn(async (key: string) => held.delete(key)),
    },
  };
});

import { kovetkezoSav, linkJelolo, VideoBeadasService, videoKorlatSertes } from './video-beadas.service';
import { probeMp4 } from '@gitroom/nestjs-libraries/upload/mp4.probe';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

const KOTEGEK = {
  lon: {
    idosav: '17:00',
    lonLink: true,
    fiokKulcsszo: { alimo: 'alimo' },
    csatornak: [
      { platform: 'facebook', internalId: 'fb-lon', beallitasok: { post_type: 'post' } },
      { platform: 'instagram', internalId: 'ig-lon', beallitasok: { post_type: 'post' } },
      { platform: 'tiktok', internalId: 'tt-lon' },
      { platform: 'youtube', internalId: 'yt-lon', beallitasok: { title: '{{cim}}', type: 'public' } },
    ],
  },
  vzs_hu: {
    fiokKulcsszo: { uzleti: 'érdekel' },
    csatornak: [{ platform: 'instagram', internalId: 'ig-vzs' }],
  },
  sara: { aktiv: false, csatornak: [{ platform: 'instagram', internalId: 'ig-sara' }] },
  kezi: { piszkozat: true, fiokKulcsszo: { uzleti: 'érdekel' }, csatornak: [{ platform: 'instagram', internalId: 'ig-vzs' }] },
};

// two Instagram integrations share a display name on purpose: only platform + internalId may tell them apart
const INTEGRATIONS = [
  { id: 'i-fb', providerIdentifier: 'facebook', internalId: 'fb-lon', name: 'LON page', profile: '' },
  { id: 'i-ig', providerIdentifier: 'instagram', internalId: 'ig-lon', name: 'Same Name', profile: 'lon_ig' },
  { id: 'i-ig-vzs', providerIdentifier: 'instagram', internalId: 'ig-vzs', name: 'Same Name', profile: 'vzs_ig' },
  { id: 'i-tt', providerIdentifier: 'tiktok', internalId: 'tt-lon', name: 'lon_tt', profile: 'lon_tt' },
  { id: 'i-yt', providerIdentifier: 'youtube', internalId: 'yt-lon', name: 'LON yt', profile: '@lon' },
];

const body = (overrides: Record<string, any> = {}) =>
  ({
    marka: 'lon',
    video: 'media-1',
    szoveg: 'what is said',
    felirat: 'First line\nComment INFO and I send it',
    termek: '110487',
    landingSlug: 'kreatin',
    kulcs: 'key-0001',
    ...overrides,
  } as any);

const makeService = (options: {
  integrations?: any[];
  limits?: Record<string, any>;
  tooLong?: string[];
  failCreate?: string[];
  rules?: any[];
} = {}) => {
  const posts: any[] = [];
  const integrations = options.integrations || INTEGRATIONS;
  const createPost = jest.fn(async (_org: string, dto: any) => {
    const post = dto.posts[0];
    if (options.failCreate?.includes(post.integration.id)) {
      throw new Error('boom');
    }
    posts.push({
      id: `post-${posts.length + 1}`,
      publishDate: new Date(dto.date),
      settings: JSON.stringify(post.settings),
      integration: integrations.find((i) => i.id === post.integration.id),
    });
    return [{ postId: `post-${posts.length}`, integration: post.integration.id }];
  });
  const generateLink = jest.fn().mockResolvedValue({ shortUrl: 'https://example.com/l/x', message: 'whole DM' });

  const service = new VideoBeadasService(
    {
      getPostsBySettingsFragment: jest.fn(async (_org: string, fragment: string) =>
        posts.filter((p) => p.settings.includes(fragment))
      ),
      getPublishDatesForIntegrations: jest.fn().mockResolvedValue([]),
      mapTypeToPost: jest.fn(async (dto: any) => dto),
      validatePosts: jest.fn(async (_org: string, [post]: any[]) => [
        {
          valid: true,
          settingsError: '',
          errors: true,
          tooLong: !!options.tooLong?.includes(post.integration.id),
          maximumCharacters: 2200,
        },
      ]),
      createPost,
    } as any,
    { getIntegrationsList: jest.fn().mockResolvedValue(integrations) } as any,
    {
      getCommentAutomationIdentifiers: () => ['facebook', 'instagram'],
      getSocialIntegration: (identifier: string) =>
        options.limits?.[identifier] ? { videoLimits: async () => options.limits![identifier] } : {},
    } as any,
    { getRules: jest.fn().mockResolvedValue(options.rules || []) } as any,
    {
      getOptions: jest.fn().mockResolvedValue({
        landingPages: [{ slug: 'kreatin', label: 'Kreatin' }],
        products: [{ sku: '110487', name: 'Product', brand: 'Brand' }],
        sponsors: [{ id: 9, name: 'Másik' }],
      }),
      generateLink,
    } as any,
    {
      getMediaByPath: jest.fn().mockResolvedValue(null),
      getMediaById: jest.fn().mockResolvedValue({
        id: 'media-1',
        organizationId: 'org-1',
        path: 'https://postora.example.com/uploads/v.mp4',
        deletedAt: null,
      }),
    } as any
  );

  return { service, posts, createPost, generateLink };
};

const row = (answer: any, platform: string) => answer.csatornak.find((c: any) => c.platform === platform);

describe('VideoBeadasService', () => {
  beforeEach(() => {
    process.env.VIDEO_BEADAS_KOTEGEK = JSON.stringify(KOTEGEK);
    process.env.VIDEO_BEADAS_LON_SZPONZOR_ID = '7';
    delete process.env.VIDEO_BEADAS_LON_KULCSSZO;
    delete process.env.VIDEO_BEADAS_SABLONOK;
    (probeMp4 as jest.Mock).mockResolvedValue({ durationSeconds: 30, width: 1080, height: 1920 });
  });

  describe('bundle resolution', () => {
    it('posts to exactly the brand\'s channels, matched by platform + internalId and never by name', async () => {
      const { service, posts } = makeService();
      const answer = await service.bead('org-1', body());

      expect(posts.map((p) => p.integration.id).sort()).toEqual(['i-fb', 'i-ig', 'i-tt', 'i-yt']);
      expect(row(answer, 'instagram').fiok).toBe('lon_ig');
      expect(answer.csatornak.every((c: any) => c.allapot === 'utemezve')).toBe(true);
    });

    it('refuses an unknown or switched-off brand with a message that names the choices', async () => {
      const { service } = makeService();
      await expect(service.bead('org-1', body({ marka: 'nincs' }))).rejects.toThrow(/Választható: lon, vzs_hu, sara/);
      await expect(service.bead('org-1', body({ marka: 'sara', termek: 'uzleti' }))).rejects.toThrow(/ki van kapcsolva/);
    });

    it('leaves out a channel that is not connected and still posts the rest', async () => {
      const { service, posts } = makeService({ integrations: INTEGRATIONS.filter((i) => i.id !== 'i-tt') });
      const answer = await service.bead('org-1', body());

      expect(row(answer, 'tiktok')).toMatchObject({ allapot: 'kihagyva', ok: expect.stringContaining('nincs csatlakoztatva') });
      expect(posts).toHaveLength(3);
    });

    it('rejects a termek the brand does not know, saying what is allowed', async () => {
      const { service, createPost } = makeService();
      await expect(
        service.bead('org-1', body({ marka: 'vzs_hu', termek: '110487', landingSlug: undefined }))
      ).rejects.toThrow(/"uzleti"/);
      expect(createPost).not.toHaveBeenCalled();
    });
  });

  it('refuses a video URL that is not an upload of this organization', async () => {
    const { service, createPost } = makeService();
    await expect(service.bead('org-1', body({ video: 'https://elsewhere.example.com/v.mp4' }))).rejects.toThrow(
      /nem a Postorába feltöltött média/
    );
    expect(createPost).not.toHaveBeenCalled();
  });

  describe('platform checks', () => {
    it('leaves out only the channel the video is too long for, with the numbers in the reason', async () => {
      (probeMp4 as jest.Mock).mockResolvedValue({ durationSeconds: 212, width: 1080, height: 1920 });
      const { service, posts } = makeService({ limits: { tiktok: { maxDurationSeconds: 180 } } });
      const answer = await service.bead('org-1', body());

      expect(row(answer, 'tiktok')).toMatchObject({
        allapot: 'kihagyva',
        ok: 'a videó 212 mp, a csatorna maximuma 180 mp',
      });
      expect(posts).toHaveLength(3);
    });

    it('leaves out a channel whose caption limit is exceeded instead of truncating', async () => {
      const { service, posts } = makeService({ tooLong: ['i-ig'] });
      const answer = await service.bead('org-1', body());

      expect(row(answer, 'instagram')).toMatchObject({ allapot: 'kihagyva', ok: expect.stringContaining('maximuma 2200') });
      expect(posts.every((p) => JSON.parse(p.settings).beadas.kihagyva.length === 1)).toBe(true);
    });

    it('videoKorlatSertes covers too long, too short and landscape', () => {
      const video = { durationSeconds: 100, width: 1920, height: 1080 };
      expect(videoKorlatSertes(video, { maxDurationSeconds: 90 })).toContain('maximuma 90');
      expect(videoKorlatSertes(video, { minDurationSeconds: 120 })).toContain('minimuma 120');
      expect(videoKorlatSertes(video, { vertical: true })).toContain('álló');
      expect(videoKorlatSertes(video, {})).toBeNull();
    });
  });

  describe('idempotency', () => {
    it('answers a repeated key with the first answer and creates nothing new', async () => {
      const { service, createPost } = makeService();
      const first = await service.bead('org-1', body());
      const second = await service.bead('org-1', body({ felirat: 'changed', idopont: undefined }));

      expect(second).toEqual(first);
      expect(createPost).toHaveBeenCalledTimes(4);
    });

    it('after a partial failure the retry reports the missing channel and does not duplicate the others', async () => {
      const { service, createPost } = makeService({ failCreate: ['i-tt'] });
      const first = await service.bead('org-1', body());
      expect(row(first, 'tiktok')).toMatchObject({ allapot: 'kihagyva', ok: expect.stringContaining('boom') });

      const second = await service.bead('org-1', body());
      expect(row(second, 'tiktok').allapot).toBe('kihagyva');
      expect(second.csatornak.filter((c: any) => c.allapot === 'utemezve')).toHaveLength(3);
      expect(createPost).toHaveBeenCalledTimes(4);
    });

    it('refuses a second call while the first one with the same key is still running', async () => {
      const { service } = makeService();
      await ioRedis.set('video-beadas:org-1:key-busy', '1');
      await expect(service.bead('org-1', body({ kulcs: 'key-busy' }))).rejects.toThrow(/éppen fut/);
      await ioRedis.del('video-beadas:org-1:key-busy');
    });
  });

  describe('template to rule', () => {
    it('LON product: a szponzorId in the call overrides the server default, an unknown one is refused', async () => {
      const { service, posts } = makeService();
      await service.bead('org-1', body({ szponzorId: 9 }));
      expect(JSON.parse(posts.find((p) => p.integration.id === 'i-ig').settings).commentRule.lonLink.distributorId).toBe(9);
      await expect(service.bead('org-1', body({ szponzorId: 5, kulcs: 'masik-kulcs-1' }))).rejects.toThrow(/Választható: 9 \(Másik\)/);
    });

    it('LON product: post-scoped {{lon_link}} rule with a complete spec, the one keyword and a minted fallback', async () => {
      const { service, posts, generateLink } = makeService();
      const answer = await service.bead('org-1', body());
      const rule = JSON.parse(posts.find((p) => p.integration.id === 'i-ig').settings).commentRule;

      expect(rule).toMatchObject({
        triggerSource: 'COMMENT',
        matchType: 'CONTAINS',
        triggers: ['INFO'],
        privateReply: ['{{lon_link}}'],
        lonLink: { type: 'message', landingSlug: 'kreatin', productSku: '110487', distributorId: 7, fallback: 'whole DM' },
      });
      expect(generateLink).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'instagram', medium: 'komment', content: answer.csoport }),
        8000
      );
      expect(row(answer, 'instagram')).toMatchObject({
        szabaly: { sablon: 'lon-termek', kulcsszo: 'INFO', hatokor: 'poszt' },
        linkSpec: { type: 'message', productSku: '110487' },
      });
      expect(row(answer, 'instagram').linkSpec.fallback).toBeUndefined();
      // no comment webhook on these platforms, so no rule either
      expect(row(answer, 'youtube').szabaly).toBeNull();
      expect(JSON.parse(posts.find((p) => p.integration.id === 'i-yt').settings).commentRule).toBeUndefined();
    });

    it('LON landing only: type landing, and the keyword comes from the one server setting', async () => {
      process.env.VIDEO_BEADAS_LON_KULCSSZO = 'KÉREM';
      const { service, posts } = makeService();
      await service.bead('org-1', body({ termek: undefined, felirat: 'Írd: kérem' }));
      const rule = JSON.parse(posts.find((p) => p.integration.id === 'i-fb').settings).commentRule;

      expect(rule.triggers).toEqual(['KÉREM']);
      expect(rule.lonLink).toMatchObject({ type: 'landing', landingSlug: 'kreatin' });
      expect(rule.privateReply[0]).toContain('{{lon_link}}');
    });

    it('account-level termek without a link in the DM creates no rule and says the video is not attributable', async () => {
      const live = { id: 'r', active: true, providerPostId: null, triggerSource: 'COMMENT', matchType: 'CONTAINS', triggers: '["erdekel"]', publicReply: '["Írj Facebookon"]', privateReply: '[]' };
      const withRule = makeService({ rules: [live] });
      const ok = await withRule.service.bead('org-1', body({ marka: 'vzs_hu', termek: 'uzleti', landingSlug: undefined, felirat: 'Írd: érdekel' }));
      expect(row(ok, 'instagram').szabaly).toEqual({ sablon: 'fiok', kulcsszo: 'érdekel', hatokor: 'fiok', el: true });
      expect(ok.figyelmeztetesek).toEqual([expect.stringContaining('nincs link')]);
      expect(JSON.parse(withRule.posts[0].settings).commentRule).toBeUndefined();

      const without = makeService({ rules: [{ ...live, active: false }] });
      const warned = await without.service.bead('org-1', body({ marka: 'vzs_hu', termek: 'uzleti', landingSlug: undefined, felirat: 'no keyword' }));
      expect(row(warned, 'instagram').szabaly.el).toBe(false);
      expect(warned.figyelmeztetesek).toHaveLength(2);
    });

    it('account-level termek with a link: the post gets a copy of the live rule with the video id on the link', async () => {
      const live = {
        id: 'r', active: true, providerPostId: null, triggerSource: 'COMMENT', matchType: 'CONTAINS',
        triggers: '["erdekel","érdekle"]', publicReply: '["Ment a DM"]',
        privateReply: '["Itt a link 👉 https://example.com/business-dm Írj, ha kérdés van","B https://example.com/x?a=1."]',
      };
      const { service, posts, generateLink } = makeService({ rules: [live] });
      const call = body({ marka: 'vzs_hu', termek: 'uzleti', landingSlug: undefined, felirat: 'Írd: érdekel' });
      const answer = await service.bead('org-1', call);
      const rule = JSON.parse(posts[0].settings).commentRule;
      const utm = `utm_source=instagram&utm_medium=komment&utm_content=${answer.csoport}`;

      expect(row(answer, 'instagram').szabaly).toEqual({ sablon: 'fiok-masolat', kulcsszo: 'érdekel', hatokor: 'poszt', el: true });
      expect(answer.figyelmeztetesek).toEqual([]);
      expect(rule).toEqual({
        triggerSource: 'COMMENT',
        matchType: 'CONTAINS',
        triggers: ['erdekel', 'érdekle'],
        publicReply: ['Ment a DM'],
        privateReply: [
          `Itt a link 👉 https://example.com/business-dm?${utm} Írj, ha kérdés van`,
          `B https://example.com/x?a=1&${utm}.`,
        ],
      });
      // no lonLink: the commenter must not be reported to LON, and nothing is asked from LON
      expect(generateLink).not.toHaveBeenCalled();
      expect(await service.bead('org-1', call)).toEqual(answer);

      const long = makeService({ rules: [{ ...live, privateReply: JSON.stringify(['https://example.com/a ' + 'x'.repeat(960)]) }] });
      const tooLong = await long.service.bead('org-1', call);
      expect(JSON.parse(long.posts[0].settings).commentRule).toBeUndefined();
      expect(tooLong.figyelmeztetesek).toEqual([expect.stringContaining('túl hosszú')]);
    });

    it('linkJelolo keeps the anchor, the trailing punctuation and a link that is already tagged', () => {
      expect(linkJelolo('a https://e.com/p#top, b', 'facebook', 'G1')).toBe(
        'a https://e.com/p?utm_source=facebook&utm_medium=komment&utm_content=G1#top, b'
      );
      expect(linkJelolo('https://e.com/?utm_content=sajat', 'facebook', 'G1')).toBe('https://e.com/?utm_content=sajat');
      expect(linkJelolo('nincs link', 'facebook', 'G1')).toBe('nincs link');
    });

    it('a draft-only brand stores drafts, reports them as such, and stays idempotent', async () => {
      const { service, posts, createPost } = makeService();
      const call = body({ marka: 'kezi', termek: 'uzleti', landingSlug: undefined });
      const answer = await service.bead('org-1', call);

      expect(createPost.mock.calls.map(([, dto]: any[]) => dto.type)).toEqual(['draft']);
      expect(row(answer, 'instagram').allapot).toBe('piszkozat');
      expect(JSON.parse(posts[0].settings).beadas.piszkozat).toBe(true);
      expect(await service.bead('org-1', call)).toEqual(answer);
      expect(posts).toHaveLength(1);

      const scheduled = makeService();
      await scheduled.service.bead('org-1', body());
      expect(scheduled.createPost.mock.calls.every(([, dto]: any[]) => dto.type === 'schedule')).toBe(true);
    });

    it('stores the transcript, the catalogue ids and one shared csoport on every post, and fills the title', async () => {
      const { service, posts } = makeService();
      const answer = await service.bead('org-1', body({ helyiVideoId: 'local-9', driveFileId: 'drive-9' }));
      const all = posts.map((p) => JSON.parse(p.settings));

      expect(new Set(all.map((s) => s.beadas.csoport))).toEqual(new Set([answer.csoport]));
      expect(all[0].beadas).toMatchObject({ szoveg: 'what is said', helyiVideoId: 'local-9', driveFileId: 'drive-9' });
      const media = { id: 'media-1', path: 'https://postora.example.com/uploads/v.mp4' };
      expect(answer.media).toEqual(media);
      expect(all.every((s) => JSON.stringify(s.beadas.media) === JSON.stringify(media))).toBe(true);
      expect(all.find((s) => s.title).title).toBe('First line');
    });

    it('stores the fact sheet (adatlap) on every post and refuses an oversized one before anything is created', async () => {
      const { service, posts } = makeService();
      await service.bead('org-1', body({ adatlap: { hossz_mp: 39.2, vagasok: 3 } }));
      expect(posts.map((p) => JSON.parse(p.settings).beadas.adatlap)).toEqual(posts.map(() => ({ hossz_mp: 39.2, vagasok: 3 })));

      const big = makeService();
      await expect(big.service.bead('org-1', body({ adatlap: { x: 'a'.repeat(20001) } }))).rejects.toThrow(/adatlap/);
      expect(big.posts).toHaveLength(0);
    });
  });

  it('kovetkezoSav skips today when the slot passed and any day that already has a post near the slot', () => {
    const most = new Date('2026-12-22T18:00:00Z');
    expect(kovetkezoSav('17:00', [], most)).toBe('2026-12-23T17:00:00.000Z');
    expect(
      kovetkezoSav('17:00', [new Date('2026-12-23T17:05:00Z'), new Date('2026-12-24T11:30:00Z')], most)
    ).toBe('2026-12-24T17:00:00.000Z');
  });
});
