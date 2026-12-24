// Same reasoning as comment-automation.lon-link.spec.ts: these modules pull in ESM-only or native packages
// this repo's jest transform doesn't handle, and this spec never touches them.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class IntegrationManager {},
}));
jest.mock('@gitroom/nestjs-libraries/database/prisma/integrations/integration.service', () => ({
  IntegrationService: class IntegrationService {},
}));
jest.mock('nestjs-temporal-core', () => ({
  TemporalService: class TemporalService {},
}));

import { CommentAutomationService } from './comment-automation.service';

describe('CommentAutomationService.pollComments', () => {
  const HOUR = 60 * 60 * 1000;
  const channel = (overrides: any = {}) => ({
    id: 'yt-1',
    providerIdentifier: 'youtube',
    internalId: 'UC-own',
    token: 'stored-token',
    refreshToken: 'refresh',
    tokenExpiration: new Date(Date.now() + HOUR),
    ...overrides,
  });
  const rule = (overrides: any = {}) => ({
    id: 'rule-1',
    active: true,
    matchType: 'CONTAINS',
    triggers: JSON.stringify(['info']),
    publicReply: JSON.stringify(['Here it is']),
    privateReply: null,
    lonLink: null,
    providerPostId: null,
    createdAt: new Date('2026-12-23T09:00:00Z'),
    ...overrides,
  });
  const comment = (id: string, overrides: any = {}) => ({
    id,
    text: 'info please',
    postId: 'video-1',
    createdAt: '2026-12-23T10:00:00Z',
    own: false,
    commenter: { id: `viewer-${id}`, name: 'Viewer' },
    ...overrides,
  });

  const build = (options: {
    channels?: any[];
    comments?: any[];
    rules?: any[];
    processed?: string[];
    matchedToday?: number;
    polled?: string[];
    refreshToken?: jest.Mock;
  }) => {
    const fetchRecentComments = jest.fn().mockResolvedValue(options.comments || []);
    const replyToComment = jest.fn().mockResolvedValue(undefined);
    const refreshToken =
      options.refreshToken || jest.fn().mockResolvedValue({ accessToken: 'fresh-token', expiresIn: 3600 });
    const repository = {
      getIntegrationsWithActiveCommentRules: jest.fn().mockResolvedValue(options.channels ?? [channel()]),
      findProcessedCommentIds: jest.fn().mockResolvedValue(options.processed || []),
      countMatchedCommentsSince: jest.fn().mockResolvedValue(options.matchedToday || 0),
      createProcessedComment: jest.fn(async (data: any) => ({ id: `processed-${data.providerCommentId}` })),
      updateProcessedComment: jest.fn(),
      getActiveRulesForIntegration: jest.fn().mockResolvedValue(options.rules ?? [rule()]),
      findPostByProviderPostId: jest.fn().mockResolvedValue(null),
    };
    const service = new CommentAutomationService(
      repository as any,
      {
        getCommentPollingIdentifiers: () => options.polled ?? ['youtube'],
        getSocialIntegration: () => ({ fetchRecentComments, replyToComment, refreshToken }),
      } as any,
      {} as any,
      {} as any,
      { sendCommentLead: jest.fn() } as any
    );
    return { service, repository, fetchRecentComments, replyToComment, refreshToken };
  };

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.COMMENT_POLL_MINUTES;
    delete process.env.COMMENT_POLL_DAILY_REPLIES;
  });

  it('asks the platform nothing when no polled channel has an active comment rule', async () => {
    const { service, repository, fetchRecentComments } = build({ channels: [] });

    expect(await service.pollComments()).toEqual({ nextPollMinutes: 5 });
    expect(repository.getIntegrationsWithActiveCommentRules).toHaveBeenCalledWith(['youtube']);
    expect(fetchRecentComments).not.toHaveBeenCalled();
  });

  it('does not even look for channels when no provider is polled', async () => {
    const { service, repository } = build({ polled: [] });

    await service.pollComments();
    expect(repository.getIntegrationsWithActiveCommentRules).not.toHaveBeenCalled();
  });

  it('answers a new matching comment once, with the commenter and the video stored', async () => {
    const { service, repository, replyToComment } = build({ comments: [comment('c1')] });

    await service.pollComments();

    expect(replyToComment).toHaveBeenCalledTimes(1);
    expect(replyToComment).toHaveBeenCalledWith(expect.objectContaining({ id: 'yt-1' }), 'c1', 'Here it is');
    expect(repository.createProcessedComment).toHaveBeenCalledWith(
      expect.objectContaining({ providerCommentId: 'c1', providerPostId: 'video-1', commenterId: 'viewer-c1' })
    );
  });

  it('never touches a comment that was handled in an earlier round', async () => {
    const { service, repository, replyToComment } = build({
      comments: [comment('c1'), comment('c2')],
      processed: ['c1'],
    });

    await service.pollComments();

    expect(repository.findProcessedCommentIds).toHaveBeenCalledWith('yt-1', ['c1', 'c2']);
    expect(replyToComment).toHaveBeenCalledTimes(1);
    expect(replyToComment.mock.calls[0][1]).toBe('c2');
  });

  it("never answers the channel's own comment, and does not record it either", async () => {
    const { service, repository, replyToComment } = build({ comments: [comment('mine', { own: true })] });

    await service.pollComments();

    expect(replyToComment).not.toHaveBeenCalled();
    expect(repository.createProcessedComment).not.toHaveBeenCalled();
  });

  it('does not answer a comment that is older than the rule, and never comes back to it', async () => {
    const { service, repository, replyToComment } = build({
      comments: [comment('old', { createdAt: '2026-12-23T08:59:59Z' })],
    });

    await service.pollComments();

    expect(replyToComment).not.toHaveBeenCalled();
    // recorded as looked-at, so the next round skips it through findProcessedCommentIds
    expect(repository.createProcessedComment).toHaveBeenCalledWith(
      expect.objectContaining({ providerCommentId: 'old' })
    );
  });

  it('stops at the daily reply cap and leaves the rest for a later round, oldest served first', async () => {
    process.env.COMMENT_POLL_DAILY_REPLIES = '3';
    const { service, repository, replyToComment } = build({
      matchedToday: 1,
      comments: [
        comment('newest', { createdAt: '2026-12-23T10:03:00Z' }),
        comment('middle', { createdAt: '2026-12-23T10:02:00Z' }),
        comment('oldest', { createdAt: '2026-12-23T10:01:00Z' }),
      ],
    });

    await service.pollComments();

    expect(replyToComment.mock.calls.map((call) => call[1])).toEqual(['oldest', 'middle']);
    expect(repository.createProcessedComment).toHaveBeenCalledTimes(2);
  });

  it('a comment that matches no rule does not use up the cap', async () => {
    process.env.COMMENT_POLL_DAILY_REPLIES = '1';
    const { service, replyToComment } = build({
      comments: [
        comment('chatter', { text: 'nice video', createdAt: '2026-12-23T10:01:00Z' }),
        comment('asks', { createdAt: '2026-12-23T10:02:00Z' }),
      ],
    });

    await service.pollComments();

    expect(replyToComment.mock.calls.map((call) => call[1])).toEqual(['asks']);
  });

  it('refreshes an expired access token itself and reuses it in the next round', async () => {
    const { service, fetchRecentComments, refreshToken } = build({
      channels: [channel({ tokenExpiration: new Date(Date.now() - HOUR) })],
    });

    await service.pollComments();
    await service.pollComments();

    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(refreshToken).toHaveBeenCalledWith('refresh');
    expect(fetchRecentComments.mock.calls.map((call) => call[0].token)).toEqual(['fresh-token', 'fresh-token']);
  });

  it('skips the round for a channel whose refresh or request fails, without throwing and without stopping the others', async () => {
    const refreshToken = jest.fn().mockRejectedValue(new Error('google is down'));
    const { service, fetchRecentComments } = build({
      refreshToken,
      channels: [channel({ id: 'expired', tokenExpiration: new Date(Date.now() - HOUR) }), channel({ id: 'fine' })],
    });

    await expect(service.pollComments()).resolves.toEqual({ nextPollMinutes: 5 });
    expect(fetchRecentComments).toHaveBeenCalledTimes(1);
    expect(fetchRecentComments.mock.calls[0][0].id).toBe('fine');
  });

  it('takes the wait between rounds from COMMENT_POLL_MINUTES, never below a minute', async () => {
    const { service } = build({ channels: [] });

    process.env.COMMENT_POLL_MINUTES = '2';
    expect(await service.pollComments()).toEqual({ nextPollMinutes: 2 });
    process.env.COMMENT_POLL_MINUTES = '0.1';
    expect(await service.pollComments()).toEqual({ nextPollMinutes: 1 });
  });
});

describe('CommentAutomationService.copyRulesToIntegrations', () => {
  it('copies a rule switched off when it was scoped to one post or the target is a polled channel', async () => {
    const copyRulesToIntegration = jest.fn();
    const service = new CommentAutomationService(
      {
        getRules: jest.fn().mockResolvedValue([
          { id: 'wide', active: true, triggerSource: 'COMMENT', providerPostId: null },
          { id: 'one-post', active: true, triggerSource: 'COMMENT', providerPostId: 'post-1' },
          { id: 'dm', active: true, triggerSource: 'DIRECT_MESSAGE', providerPostId: null },
        ]),
        copyRulesToIntegration,
      } as any,
      { getCommentPollingIdentifiers: () => ['youtube'] } as any,
      {
        getIntegrationById: async (_org: string, id: string) => ({ id, providerIdentifier: id }),
      } as any,
      {} as any,
      {} as any
    );

    expect(await service.copyRulesToIntegrations('org', 'source', ['instagram', 'youtube'])).toEqual({ copied: 2 });

    const active = (call: number) => copyRulesToIntegration.mock.calls[call][2].map((rule: any) => rule.active);
    expect(active(0)).toEqual([true, false, true]);
    expect(active(1)).toEqual([false, false]);
  });
});
