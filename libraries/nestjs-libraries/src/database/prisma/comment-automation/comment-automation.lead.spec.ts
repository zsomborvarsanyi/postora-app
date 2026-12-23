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

// Covers what the V3 workflow adds: the commenter is stored on the processed comment, and a matched comment on
// a LON channel is reported to LON as a lead - once, and without LON's uptime ever deciding whether replies go out.
describe('CommentAutomationService - commenter storage and LON lead', () => {
  const commenter = { id: 'user-1', name: 'Teszt Elek', username: 'teszt.elek' };

  const makeService = (
    options: {
      rule?: Record<string, any>;
      sendCommentLead?: jest.Mock;
      privateReply?: jest.Mock;
      alreadyProcessed?: boolean;
    } = {}
  ) => {
    const rule = {
      id: 'rule-1',
      active: true,
      matchType: 'CONTAINS',
      triggers: JSON.stringify(['info']),
      providerPostId: null as string | null,
      publicReply: null as string | null,
      privateReply: JSON.stringify(['Here you go']),
      lonLink: JSON.stringify({ type: 'message', landingSlug: 'kreatin', productSku: '123456' }),
      ...options.rule,
    };
    const privateReply = options.privateReply || jest.fn().mockResolvedValue(undefined);
    const sendCommentLead = options.sendCommentLead || jest.fn().mockResolvedValue(undefined);
    const createProcessedComment = jest
      .fn()
      .mockResolvedValue(options.alreadyProcessed ? null : { id: 'processed-1' });
    const updateProcessedComment = jest.fn();
    const workflowStart = jest.fn();

    const service = new CommentAutomationService(
      {
        createProcessedComment,
        updateProcessedComment,
        getActiveRulesForIntegration: jest.fn().mockResolvedValue([rule]),
        findPostByProviderPostId: jest
          .fn()
          .mockResolvedValue({ id: 'post-1', releaseURL: 'https://example.com/p/1', settings: '{"beadas":{"csoport":"G1"}}' }),
      } as any,
      {
        getSocialIntegration: () => ({ privateReply }),
        getCommentAutomationIdentifiers: () => ['facebook'],
      } as any,
      {
        findActiveIntegrationByInternalId: jest
          .fn()
          .mockResolvedValue({ id: 'integration-1', profile: 'own.handle' }),
      } as any,
      { client: { getRawClient: () => ({ workflow: { start: workflowStart } }) } } as any,
      { sendCommentLead } as any
    );

    return { service, privateReply, sendCommentLead, createProcessedComment, updateProcessedComment, workflowStart };
  };

  const integration = { id: 'integration-1', providerIdentifier: 'instagram-standalone' } as any;

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.LON_LEAD_INTEGRATION_IDS;
  });

  it('stores the commenter, the comment text (capped at 500) and the post on the processed comment', async () => {
    const { service, createProcessedComment, updateProcessedComment } = makeService();

    await service.processIncomingComment(integration, 'c1', 'info ' + 'x'.repeat(600), 'media-1', commenter);

    expect(createProcessedComment).toHaveBeenCalledWith({
      integrationId: 'integration-1',
      providerCommentId: 'c1',
      commenterId: 'user-1',
      commenterName: 'Teszt Elek',
      commenterUsername: 'teszt.elek',
      commentText: ('info ' + 'x'.repeat(600)).slice(0, 500),
      providerPostId: 'media-1',
    });
    expect(updateProcessedComment).toHaveBeenCalledWith(
      'processed-1',
      expect.objectContaining({ ruleId: 'rule-1', postId: 'post-1' })
    );
  });

  it('reports the matched commenter to LON after the DM went out', async () => {
    const { service, sendCommentLead, privateReply } = makeService();

    await service.processIncomingComment(integration, 'c1', 'info', 'media-1', commenter);

    expect(privateReply).toHaveBeenCalled();
    expect(sendCommentLead).toHaveBeenCalledWith(
      {
        platform: 'instagram',
        commentId: 'c1',
        commenterId: 'user-1',
        commenterName: 'Teszt Elek',
        commenterUsername: 'teszt.elek',
        commentText: 'info',
        keyword: 'info',
        ruleId: 'rule-1',
        landingSlug: 'kreatin',
        productSku: '123456',
        postId: 'post-1',
        providerPostId: 'media-1',
        postUrl: 'https://example.com/p/1',
        csoport: 'G1',
        dmStatus: 'sent',
        happenedAt: expect.any(String),
      },
      3000
    );
  });

  it('still reports the lead when the DM failed, marked as failed', async () => {
    const { service, sendCommentLead } = makeService({
      privateReply: jest.fn().mockRejectedValue(new Error('outside the messaging window')),
    });

    await service.processIncomingComment(integration, 'c1', 'info', 'media-1', commenter);

    expect(sendCommentLead).toHaveBeenCalledWith(expect.objectContaining({ dmStatus: 'failed' }), 3000);
  });

  it('a failing LON call does not fail comment processing', async () => {
    const { service, updateProcessedComment } = makeService({
      sendCommentLead: jest.fn().mockRejectedValue(new Error('LON is down')),
    });

    await expect(
      service.processIncomingComment(integration, 'c1', 'info', 'media-1', commenter)
    ).resolves.toEqual({ matched: true, ruleId: 'rule-1', error: null });
    expect(updateProcessedComment).toHaveBeenCalled();
  });

  it('a redelivered comment is not reported again', async () => {
    const { service, sendCommentLead, privateReply } = makeService({ alreadyProcessed: true });

    await expect(
      service.processIncomingComment(integration, 'c1', 'info', 'media-1', commenter)
    ).resolves.toEqual({ alreadyProcessed: true });
    expect(privateReply).not.toHaveBeenCalled();
    expect(sendCommentLead).not.toHaveBeenCalled();
  });

  it('only LON channels are reported: a rule with a lonLink spec, or a listed integration', async () => {
    const plain = makeService({ rule: { lonLink: null } });
    await plain.service.processIncomingComment(integration, 'c1', 'info', 'media-1', commenter);
    expect(plain.sendCommentLead).not.toHaveBeenCalled();

    process.env.LON_LEAD_INTEGRATION_IDS = 'other, integration-1';
    const listed = makeService({ rule: { lonLink: null } });
    await listed.service.processIncomingComment(integration, 'c1', 'info', 'media-1', commenter);
    expect(listed.sendCommentLead).toHaveBeenCalledWith(
      expect.objectContaining({ commentId: 'c1', landingSlug: undefined, productSku: undefined }),
      3000
    );
  });

  it('an older workflow run without a commenter keeps the bare dedup row and reports nothing', async () => {
    const { service, sendCommentLead, createProcessedComment } = makeService();

    await service.processIncomingComment(integration, 'c1', 'info', 'media-1');

    expect(createProcessedComment).toHaveBeenCalledWith({
      integrationId: 'integration-1',
      providerCommentId: 'c1',
    });
    expect(sendCommentLead).not.toHaveBeenCalled();
  });

  describe('handleWebhookPayload', () => {
    const payload = (from: Record<string, any>) => ({
      entry: [
        {
          id: 'page-1',
          changes: [
            {
              field: 'feed',
              value: { item: 'comment', comment_id: 'c1', post_id: 'page-1_post1', message: 'info', from },
            },
          ],
        },
      ],
    });

    it('starts the V3 workflow with the commenter', async () => {
      const { service, workflowStart } = makeService();

      await service.handleWebhookPayload(payload({ id: 'user-1', name: 'Teszt Elek' }));

      expect(workflowStart).toHaveBeenCalledWith('commentAutomationWorkflowV3', {
        workflowId: 'comment-automation-integration-1-c1',
        taskQueue: 'main',
        args: [
          {
            integrationId: 'integration-1',
            providerCommentId: 'c1',
            commentText: 'info',
            providerPostId: 'page-1_post1',
            commenter: { id: 'user-1', name: 'Teszt Elek', username: undefined },
          },
        ],
      });
    });

    it("ignores the channel's own comments, by id and by handle", async () => {
      const { service, workflowStart } = makeService();

      await service.handleWebhookPayload(payload({ id: 'page-1', name: 'Own Page' }));
      await service.handleWebhookPayload(payload({ id: 'scoped-id', username: 'own.handle' }));

      expect(workflowStart).not.toHaveBeenCalled();
    });
  });
});
