import 'reflect-metadata';
import { YoutubeProvider } from './youtube.provider';

describe('YoutubeProvider comment automation', () => {
  const integration: any = { token: 'tok', internalId: 'UC-own' };
  const thread = (id: string, authorChannelId: string, text: string) => ({
    id,
    snippet: {
      videoId: 'vid_1-x',
      topLevelComment: {
        snippet: {
          textOriginal: text,
          publishedAt: '2026-12-23T10:00:00Z',
          authorDisplayName: '@someone',
          authorChannelId: { value: authorChannelId },
        },
      },
    },
  });
  let provider: YoutubeProvider;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    provider = new YoutubeProvider();
    fetchSpy = jest.spyOn(provider as any, 'fetch').mockResolvedValue({
      json: async () => ({
        items: [thread('c1', 'UC-viewer', 'info please'), thread('c2', 'UC-own', 'pinned by us')],
      }),
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('asks for the scopes it always did, comment automation adds none', () => {
    expect(provider.scopes).toEqual([
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/youtube.upload',
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/youtube.force-ssl',
      'https://www.googleapis.com/auth/yt-analytics.readonly',
    ]);
  });

  it('lists the newest threads of the whole channel in one request and marks its own comments', async () => {
    const comments = await provider.fetchRecentComments(integration);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toContain('/youtube/v3/commentThreads?');
    expect(url).toContain('allThreadsRelatedToChannelId=UC-own');
    expect(url).toContain('maxResults=100');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(comments).toEqual([
      {
        id: 'c1',
        text: 'info please',
        postId: 'vid_1-x',
        createdAt: '2026-12-23T10:00:00Z',
        own: false,
        commenter: { id: 'UC-viewer', name: '@someone', username: '@someone' },
      },
      expect.objectContaining({ id: 'c2', own: true }),
    ]);
  });

  it('replies under the comment with comments.insert', async () => {
    await provider.replyToComment(integration, 'c1', 'here it is');

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://www.googleapis.com/youtube/v3/comments?part=snippet');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      snippet: { parentId: 'c1', textOriginal: 'here it is' },
    });
  });
});
