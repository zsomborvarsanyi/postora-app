// Same reasoning as posts.service.comment-automation.spec.ts: these modules pull in ESM-only or native packages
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

// Covers the send-time {{lon_link}} resolution: which post id and platform the link is minted for, and that a
// LON problem always degrades to the rule's stored fallback instead of a broken or missing DM.
describe('CommentAutomationService - {{lon_link}} resolution', () => {
  const spec = {
    type: 'landing',
    landingSlug: 'kreatin',
    fallback: 'https://example.com/l/fallback',
  };

  const makeService = (
    ruleOverrides: Record<string, any> = {},
    options: { post?: { id: string } | null; generateLink?: jest.Mock } = {}
  ) => {
    const rule = {
      id: 'rule-1',
      active: true,
      matchType: 'CONTAINS',
      triggers: JSON.stringify(['info']),
      providerPostId: null as string | null,
      publicReply: null as string | null,
      privateReply: JSON.stringify(['Here you go: {{lon_link}}']),
      lonLink: JSON.stringify(spec),
      ...ruleOverrides,
    };
    const privateReply = jest.fn().mockResolvedValue(undefined);
    const sendDirectMessage = jest.fn().mockResolvedValue(undefined);
    const generateLink =
      options.generateLink ||
      jest.fn().mockResolvedValue({ shortUrl: 'https://example.com/l/minted' });
    const findPostByProviderPostId = jest
      .fn()
      .mockResolvedValue(options.post === undefined ? { id: 'post-1' } : options.post);
    const getRule = jest.fn().mockResolvedValue(rule);
    const upsertRule = jest.fn().mockResolvedValue({ id: 'rule-1' });

    const service = new CommentAutomationService(
      {
        createProcessedComment: jest
          .fn()
          .mockImplementation(async () => ({ id: `processed-${Math.random()}` })),
        updateProcessedComment: jest.fn(),
        getActiveRulesForIntegration: jest.fn().mockResolvedValue([rule]),
        findPostByProviderPostId,
        getRule,
        upsertRule,
      } as any,
      {
        getSocialIntegration: () => ({ privateReply, sendDirectMessage }),
      } as any,
      {} as any,
      {} as any,
      { generateLink } as any
    );

    return { service, privateReply, sendDirectMessage, generateLink, findPostByProviderPostId, upsertRule };
  };

  const integration = (providerIdentifier = 'instagram') =>
    ({ id: 'integration-1', providerIdentifier } as any);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('mints the link for the Postora post and the platform, and puts it into the DM', async () => {
    const { service, privateReply, generateLink, findPostByProviderPostId } = makeService();

    await service.processIncomingComment(integration('instagram-standalone'), 'c1', 'info', 'media-1');

    expect(findPostByProviderPostId).toHaveBeenCalledWith('integration-1', 'media-1');
    expect(generateLink).toHaveBeenCalledWith(
      {
        type: 'landing',
        landingSlug: 'kreatin',
        source: 'instagram',
        medium: 'komment',
        content: 'post-1',
      },
      3000
    );
    expect(privateReply).toHaveBeenCalledWith(
      expect.anything(),
      'c1',
      'Here you go: https://example.com/l/minted'
    );
  });

  it('asks LON once per rule and post', async () => {
    const { service, generateLink } = makeService();

    await service.processIncomingComment(integration(), 'c1', 'info', 'media-1');
    await service.processIncomingComment(integration(), 'c2', 'info', 'media-1');

    expect(generateLink).toHaveBeenCalledTimes(1);
  });

  it('uses the ext- prefixed webhook id when no Postora post matches', async () => {
    const { service, generateLink } = makeService({}, { post: null });

    await service.processIncomingComment(integration('facebook'), 'c1', 'info', '111_222');

    expect(generateLink).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'facebook', content: 'ext-111_222' }),
      3000
    );
  });

  it('uses the post id stored by the publish hook on a post-scoped rule when the webhook id matches no post', async () => {
    const { service, generateLink } = makeService(
      { providerPostId: '111_222', lonLink: JSON.stringify({ ...spec, postId: 'post-9' }) },
      { post: null }
    );

    await service.processIncomingComment(integration('facebook'), 'c1', 'info', '111_222');

    expect(generateLink).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'post-9' }),
      3000
    );
  });

  it('sends the stored fallback when LON fails, and does not cache the failure', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const generateLink = jest
      .fn()
      .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'))
      .mockResolvedValue({ shortUrl: 'https://example.com/l/minted' });
    const { service, privateReply } = makeService({}, { generateLink });

    await service.processIncomingComment(integration(), 'c1', 'info', 'media-1');
    await service.processIncomingComment(integration(), 'c2', 'info', 'media-1');

    expect(privateReply).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      'c1',
      'Here you go: https://example.com/l/fallback'
    );
    expect(privateReply).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      'c2',
      'Here you go: https://example.com/l/minted'
    );
  });

  it('expands to the whole LON message for type "message"', async () => {
    const generateLink = jest
      .fn()
      .mockResolvedValue({ shortUrl: 'https://example.com/l/buy', message: 'Full text with both links' });
    const { service, privateReply } = makeService(
      { privateReply: JSON.stringify(['{{lon_link}}']) },
      { generateLink }
    );

    await service.processIncomingComment(integration(), 'c1', 'info', 'media-1');

    expect(privateReply).toHaveBeenCalledWith(expect.anything(), 'c1', 'Full text with both links');
  });

  it('leaves a rule with a burned-in link alone and never calls LON', async () => {
    const { service, privateReply, generateLink, findPostByProviderPostId } = makeService({
      privateReply: JSON.stringify(['Here: https://example.com/l/old']),
      lonLink: null,
    });

    await service.processIncomingComment(integration(), 'c1', 'info', 'media-1');

    expect(generateLink).not.toHaveBeenCalled();
    expect(findPostByProviderPostId).not.toHaveBeenCalled();
    expect(privateReply).toHaveBeenCalledWith(expect.anything(), 'c1', 'Here: https://example.com/l/old');
  });

  it('resolves the placeholder in a direct-message rule too, without a post', async () => {
    const { service, sendDirectMessage, generateLink } = makeService();

    await service.processIncomingDirectMessage(integration(), 'sender-1', 'm1', 'info');

    expect(generateLink).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'ext-unknown' }),
      3000
    );
    expect(sendDirectMessage).toHaveBeenCalledWith(
      expect.anything(),
      'sender-1',
      'Here you go: https://example.com/l/minted'
    );
  });

  describe('upsertRule', () => {
    const body = (overrides: Record<string, any> = {}) =>
      ({
        active: true,
        triggerSource: 'COMMENT',
        matchType: 'CONTAINS',
        triggers: ['info'],
        privateReply: ['Here you go: {{lon_link}}'],
        ...overrides,
      } as any);

    it('rejects a placeholder without a spec or without a fallback', async () => {
      const { service, upsertRule } = makeService();

      await expect(service.upsertRule('org-1', 'integration-1', body())).rejects.toThrow();
      await expect(
        service.upsertRule('org-1', 'integration-1', body({ lonLink: { type: 'landing' } }))
      ).rejects.toThrow();
      await expect(
        service.upsertRule(
          'org-1',
          'integration-1',
          body({ lonLink: { ...spec, type: 'message' } })
        )
      ).rejects.toThrow();
      expect(upsertRule).not.toHaveBeenCalled();
    });

    it('accepts a placeholder with a spec, and an update that keeps the stored spec', async () => {
      const { service, upsertRule } = makeService();

      await service.upsertRule('org-1', 'integration-1', body({ lonLink: spec }));
      await service.upsertRule('org-1', 'integration-1', body({ id: 'rule-1' }));

      expect(upsertRule).toHaveBeenCalledTimes(2);
    });

    it('does not look at rules without the placeholder', async () => {
      const { service, upsertRule } = makeService();

      await service.upsertRule('org-1', 'integration-1', body({ privateReply: ['plain'] }));

      expect(upsertRule).toHaveBeenCalledTimes(1);
    });
  });
});
