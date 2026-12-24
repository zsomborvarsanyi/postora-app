import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { TemporalService } from 'nestjs-temporal-core';
import { CommentAutomationRepository } from '@gitroom/nestjs-libraries/database/prisma/comment-automation/comment-automation.repository';
import { CommentAutomationRuleDto } from '@gitroom/nestjs-libraries/dtos/comment-automation/comment-automation.dto';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { LonLinkService } from '@gitroom/nestjs-libraries/database/prisma/comment-automation/lon-link.service';
import { CommentAutomationRule, Integration } from '@prisma/client';
import {
  matchComment,
  MatchableRule,
  pickReplyVariant,
  applyNamePlaceholder,
} from '@gitroom/nestjs-libraries/database/prisma/comment-automation/comment-automation.match';
import {
  verifyMetaWebhookSignature,
  extractCommentEvents,
  extractDirectMessageEvents,
} from '@gitroom/nestjs-libraries/database/prisma/comment-automation/comment-automation.webhook';

export { matchComment, MatchableRule };

const LON_LINK_PLACEHOLDER = '{{lon_link}}';

@Injectable()
export class CommentAutomationService {
  constructor(
    private _commentAutomationRepository: CommentAutomationRepository,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService,
    private _lonLinkService: LonLinkService
  ) {}

  // shortcut: in-process and unbounded per (rule, post) until the cap, fine for one container; LON returns the same
  // code for the same parameters anyway, so a miss only costs a request
  private _lonLinkCache = new Map<string, string>();

  getRules(orgId: string, integrationId: string) {
    return this._commentAutomationRepository.getRules(orgId, integrationId);
  }

  getIntegrationPosts(orgId: string, integrationId: string) {
    return this._commentAutomationRepository.getIntegrationPosts(
      orgId,
      integrationId
    );
  }

  async upsertRule(orgId: string, integrationId: string, body: CommentAutomationRuleDto) {
    const usesLonLink = [...(body.publicReply || []), ...(body.privateReply || [])].some(
      (text) => text?.includes(LON_LINK_PLACEHOLDER)
    );

    if (usesLonLink) {
      // an update that omits lonLink keeps the stored spec, so that one counts
      const spec =
        body.lonLink === undefined && body.id
          ? this.parseLonLink(
              (await this._commentAutomationRepository.getRule(orgId, body.id))?.lonLink
            )
          : body.lonLink;

      // an incomplete spec would be refused by LON on every send and quietly live on the fallback forever
      const needsLanding = spec?.type !== 'purchase';
      const needsProduct = spec?.type !== 'landing';
      if (
        !spec?.type ||
        !spec?.fallback ||
        (needsLanding && !spec.landingSlug) ||
        (needsProduct && (!spec.productSku || !spec.distributorId))
      ) {
        throw new HttpException(
          `A reply with ${LON_LINK_PLACEHOLDER} needs lonLink with a type, its landingSlug and/or productSku + distributorId, and a fallback`,
          HttpStatus.BAD_REQUEST
        );
      }
    }

    const rule = await this._commentAutomationRepository.upsertRule(orgId, integrationId, body);
    await this.startCommentPolling();
    return rule;
  }

  private parseLonLink(stored: string | null | undefined) {
    try {
      return JSON.parse(stored || 'null');
    } catch {
      return null;
    }
  }

  // What {{lon_link}} becomes for this rule on this post. Never throws: a failed DM is not retried, so any problem
  // on the LON side degrades to the rule's stored fallback.
  private async resolveLonLink(
    rule: CommentAutomationRule,
    integration: Integration,
    providerPostId?: string
  ): Promise<string> {
    const spec = this.parseLonLink(rule.lonLink);
    if (!spec) {
      console.error(`[comment-automation:lon-link] rule ${rule.id} has the placeholder but no lonLink spec`);
      return '';
    }
    const { fallback, postId, ...params } = spec;

    try {
      const post = providerPostId
        ? await this._commentAutomationRepository.findPostByProviderPostId(
            integration.id,
            providerPostId
          )
        : null;
      // the stored postId is only trusted on a post-scoped rule (a rule copied to another channel is channel-wide)
      const content =
        post?.id ||
        (rule.providerPostId && postId) ||
        `ext-${providerPostId || 'unknown'}`;

      const cacheKey = `${rule.id}|${content}|${rule.lonLink}`;
      const cached = this._lonLinkCache.get(cacheKey);
      if (cached) {
        return cached;
      }

      const link = await this._lonLinkService.generateLink(
        {
          ...params,
          // "instagram-standalone" and "instagram" are the same platform for attribution
          source: integration.providerIdentifier.split('-')[0],
          // LON whitelists utm_medium; "komment" is its existing value for comment-triggered links
          medium: 'komment',
          content,
        },
        3000
      );
      const value = link.message || link.shortUrl;
      if (!value) {
        throw new Error('empty LON response');
      }

      if (this._lonLinkCache.size >= 1000) {
        this._lonLinkCache.clear();
      }
      this._lonLinkCache.set(cacheKey, value);
      return value;
    } catch (err: any) {
      console.error(
        `[comment-automation:lon-link] rule ${rule.id} providerPostId=${providerPostId} fell back to the stored link: ${err?.message || err}`
      );
      return fallback || '';
    }
  }

  private async applyLonLink(
    texts: (string | null)[],
    rule: CommentAutomationRule,
    integration: Integration,
    providerPostId?: string
  ) {
    if (!texts.some((text) => text?.includes(LON_LINK_PLACEHOLDER))) {
      return texts;
    }
    // a fallback or LON text that itself contains the placeholder must not put it back
    const link = (await this.resolveLonLink(rule, integration, providerPostId))
      .split(LON_LINK_PLACEHOLDER)
      .join('');
    return texts.map((text) => text?.split(LON_LINK_PLACEHOLDER).join(link) || null);
  }

  findRuleByProviderPost(integrationId: string, providerPostId: string) {
    return this._commentAutomationRepository.findRuleByProviderPost(
      integrationId,
      providerPostId
    );
  }

  deleteRule(orgId: string, ruleId: string) {
    return this._commentAutomationRepository.deleteRule(orgId, ruleId);
  }

  reorder(orgId: string, integrationId: string, orderedIds: string[]) {
    return this._commentAutomationRepository.reorder(orgId, integrationId, orderedIds);
  }

  // Appends a copy of every rule on `sourceIntegrationId` to each target
  // integration's own list. Every target is re-checked against `orgId`
  // here, not just trusted from the request body - without this, a caller
  // could pass another organization's integration id as a target and have
  // our rule text start auto-replying on a channel we don't own.
  //
  // A copy is always channel-wide, so it lands switched off where that would
  // answer more than anyone asked for: when the source rule was scoped to one
  // post, and on a polled channel, where every reply comes out of the shared
  // daily cap (see pollComments). A direct message rule is not copied to a
  // polled channel, no message ever arrives there.
  async copyRulesToIntegrations(
    orgId: string,
    sourceIntegrationId: string,
    targetIntegrationIds: string[]
  ) {
    const sourceRules = await this._commentAutomationRepository.getRules(
      orgId,
      sourceIntegrationId
    );

    if (!sourceRules.length) {
      return { copied: 0 };
    }

    const polled = this._integrationManager.getCommentPollingIdentifiers();
    let copied = 0;
    for (const targetIntegrationId of targetIntegrationIds) {
      if (targetIntegrationId === sourceIntegrationId) continue;

      const target = await this._integrationService.getIntegrationById(
        orgId,
        targetIntegrationId
      );
      if (!target) continue;

      const isPolled = polled.includes(target.providerIdentifier);
      await this._commentAutomationRepository.copyRulesToIntegration(
        orgId,
        targetIntegrationId,
        sourceRules
          .filter((rule) => !isPolled || rule.triggerSource === 'COMMENT')
          .map((rule) => ({
            ...rule,
            active: rule.active && !rule.providerPostId && !isPolled,
          }))
      );
      copied++;
    }

    await this.startCommentPolling();
    return { copied };
  }

  // The poll loop for providers with no comment webhook, one for the whole installation. The fixed workflow id makes a
  // second start a no-op, so this is called wherever a rule can come to life (and once at backend start).
  async startCommentPolling() {
    try {
      await this._temporalService.client
        .getRawClient()
        ?.workflow.start('commentPollWorkflow', {
          workflowId: 'comment-poll-workflow',
          taskQueue: 'main',
        });
    } catch (err) {
      // WorkflowExecutionAlreadyStartedError is the normal case
    }
  }

  // shortcut: the access tokens the poll refreshes live in this process only, move to the Integration row if the
  // orchestrator ever runs as more than one process
  private _pollTokens = new Map<string, { token: string; expiresAt: number }>();

  // An integration whose access token is good for the next few minutes. Deliberately not RefreshIntegrationService:
  // that one disconnects the channel when a refresh fails, and a poll that runs all day must never be the reason a
  // channel with scheduled posts drops off. A failed refresh throws and the caller skips the round.
  private async withFreshToken(integration: Integration): Promise<Integration> {
    const soon = Date.now() + 5 * 60 * 1000;
    if (new Date(integration.tokenExpiration || 0).getTime() > soon) {
      return integration;
    }

    const cached = this._pollTokens.get(integration.id);
    if (cached && cached.expiresAt > soon) {
      return { ...integration, token: cached.token };
    }

    const refreshed = await this._integrationManager
      .getSocialIntegration(integration.providerIdentifier)
      .refreshToken(integration.refreshToken);
    this._pollTokens.set(integration.id, {
      token: refreshed.accessToken,
      expiresAt: Date.now() + refreshed.expiresIn * 1000,
    });
    return { ...integration, token: refreshed.accessToken };
  }

  // One round of the comment poll: every channel of a polled provider that has an active comment rule is asked for its
  // newest comments, and each comment not seen before goes through the same processIncomingComment the webhook feeds.
  // The channel's own comments are left out, a comment handled once is never handled again, and a rule only answers
  // comments written after the rule was created (see processIncomingComment).
  //
  // A reply costs the platform's API quota (50 of YouTube's 10 000 daily units, shared with everything else the app
  // does there), so matches are capped per 24 hours across all polled channels (COMMENT_POLL_DAILY_REPLIES, default
  // 40). Comments over the cap stay unhandled and are picked up once there is room again.
  //
  // Never throws: the workflow behind it has to keep looping. Returns how long the workflow should wait
  // (COMMENT_POLL_MINUTES, default 5).
  async pollComments() {
    const nextPollMinutes = Math.max(1, Number(process.env.COMMENT_POLL_MINUTES) || 5);

    try {
      const identifiers = this._integrationManager.getCommentPollingIdentifiers();
      const channels = identifiers.length
        ? await this._commentAutomationRepository.getIntegrationsWithActiveCommentRules(identifiers)
        : [];
      if (!channels.length) {
        return { nextPollMinutes };
      }

      let budget =
        (Number(process.env.COMMENT_POLL_DAILY_REPLIES) || 40) -
        (await this._commentAutomationRepository.countMatchedCommentsSince(
          identifiers,
          new Date(Date.now() - 24 * 60 * 60 * 1000)
        ));

      for (const channel of channels) {
        try {
          const integration = await this.withFreshToken(channel);
          const comments = (
            await this._integrationManager
              .getSocialIntegration(integration.providerIdentifier)
              .fetchRecentComments!(integration)
          ).filter((comment) => !comment.own);

          const seen = new Set(
            await this._commentAutomationRepository.findProcessedCommentIds(
              integration.id,
              comments.map((comment) => comment.id)
            )
          );
          // oldest first, so a tight budget goes to whoever has waited longest
          const fresh = comments
            .filter((comment) => !seen.has(comment.id))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

          let matched = 0;
          for (const comment of fresh) {
            if (budget <= 0) {
              break;
            }
            const result = await this.processIncomingComment(
              integration,
              comment.id,
              comment.text,
              comment.postId,
              comment.commenter,
              new Date(comment.createdAt)
            );
            if (result.matched) {
              matched++;
              budget--;
            }
          }

          if (fresh.length) {
            console.log(
              `[comment-automation:poll] ${integration.providerIdentifier} ${integration.id}: ${fresh.length} new comment(s), ${matched} matched a rule, ${budget} replies left for today`
            );
          }
        } catch (err: any) {
          console.error(
            `[comment-automation:poll] ${channel.providerIdentifier} ${channel.id} skipped this round: ${
              err?.message || err
            } ${String(err?.details?.[0]?.json || '').slice(0, 300)}`
          );
        }
      }
    } catch (err: any) {
      console.error(`[comment-automation:poll] round failed: ${err?.message || err}`);
    }

    return { nextPollMinutes };
  }

  // Called once per incoming comment, from the comment-automation Temporal
  // activity. Dedup-safe: a repeated call for the same (integrationId,
  // providerCommentId) pair is a guaranteed no-op, even across retries.
  async processIncomingComment(
    integration: Integration,
    providerCommentId: string,
    commentText: string,
    providerPostId?: string,
    commenter?: { id?: string; name?: string; username?: string },
    // only the poll knows it (a webhook comment is always new): keeps a rule from answering comments older than itself
    commentedAt?: Date
  ) {
    const created = await this._commentAutomationRepository.createProcessedComment({
      integrationId: integration.id,
      providerCommentId,
      // only the V3 workflow carries the commenter; older in-flight runs keep storing the bare dedup row
      ...(commenter
        ? {
            commenterId: commenter.id,
            commenterName: commenter.name,
            commenterUsername: commenter.username,
            commentText: commentText.slice(0, 500),
            providerPostId,
          }
        : {}),
    });

    if (!created) {
      return { alreadyProcessed: true };
    }

    const rules = (
      await this._commentAutomationRepository.getActiveRulesForIntegration(
        integration.id,
        'COMMENT',
        providerPostId
      )
    ).filter((candidate) => !commentedAt || candidate.createdAt < commentedAt);
    const rule = matchComment(rules, commentText) as CommentAutomationRule | null;

    if (!rule) {
      await this._commentAutomationRepository.updateProcessedComment(created.id, {});
      return { matched: false };
    }

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    let error: string | null = null;
    let publicReplySentAt: Date | undefined;
    let privateReplySentAt: Date | undefined;

    // A real commenter name isn't threaded through the Temporal workflow
    // yet (no rule needs it today - adding it later means a V3 workflow,
    // per this project's rule against changing an already-shipped one's
    // activity parameters). applyNamePlaceholder(..., undefined) still runs
    // so a stray {name} in a template degrades to "no name" instead of
    // leaking the literal placeholder text into a sent reply.
    const [publicReplyText, privateReplyText] = await this.applyLonLink(
      [
        applyNamePlaceholder(pickReplyVariant(rule.publicReply) || '', undefined) || null,
        applyNamePlaceholder(pickReplyVariant(rule.privateReply) || '', undefined) || null,
      ],
      rule,
      integration,
      providerPostId
    );

    if (publicReplyText && provider.replyToComment) {
      try {
        await provider.replyToComment(integration, providerCommentId, publicReplyText);
        publicReplySentAt = new Date();
      } catch (err: any) {
        error = `public reply failed: ${err?.message || err}`;
      }
    }

    if (privateReplyText && provider.privateReply) {
      try {
        await provider.privateReply(integration, providerCommentId, privateReplyText);
        privateReplySentAt = new Date();
      } catch (err: any) {
        error = [error, `private reply failed: ${err?.message || err}`]
          .filter(Boolean)
          .join('; ');
      }
    }

    const post = commenter
      ? await this.findCommentedPost(integration, providerPostId)
      : null;

    await this._commentAutomationRepository.updateProcessedComment(created.id, {
      ruleId: rule.id,
      publicReplySentAt,
      privateReplySentAt,
      error,
      postId: post?.id,
    });

    if (commenter?.id) {
      await this.sendLonLead(rule, integration, {
        commentId: providerCommentId,
        commenterId: commenter.id,
        commenterName: commenter.name,
        commenterUsername: commenter.username,
        commentText: commentText.slice(0, 500),
        providerPostId,
        post,
        dmStatus: privateReplySentAt ? 'sent' : privateReplyText ? 'failed' : 'none',
      });
    }

    return { matched: true, ruleId: rule.id, error };
  }

  // Same lookup {{lon_link}} uses. Never throws: by now the replies are out, a lookup problem only costs the post id.
  private async findCommentedPost(integration: Integration, providerPostId?: string) {
    try {
      return providerPostId
        ? await this._commentAutomationRepository.findPostByProviderPostId(
            integration.id,
            providerPostId
          )
        : null;
    } catch {
      return null;
    }
  }

  // Reports a matched commenter to LON's CRM as an interested lead. A channel counts as LON's when the rule
  // carries a lonLink spec or the integration is listed in LON_LEAD_INTEGRATION_IDS (comma separated).
  // Never throws: the replies are already sent, LON being down only costs this one lead (logged, not retried).
  private async sendLonLead(
    rule: CommentAutomationRule,
    integration: Integration,
    comment: {
      commentId: string;
      commenterId: string;
      commenterName?: string;
      commenterUsername?: string;
      commentText: string;
      providerPostId?: string;
      post: { id: string; releaseURL?: string | null; settings?: string | null } | null;
      dmStatus: 'sent' | 'failed' | 'none';
    }
  ) {
    const spec = this.parseLonLink(rule.lonLink);
    const listed = (process.env.LON_LEAD_INTEGRATION_IDS || '')
      .split(',')
      .map((id) => id.trim())
      .includes(integration.id);
    if (!spec && !listed) {
      return;
    }

    try {
      let triggers: string[] = [];
      try {
        triggers = JSON.parse(rule.triggers);
      } catch {}
      const { post, ...rest } = comment;
      let csoport: string | undefined;
      try {
        csoport = JSON.parse(post?.settings || '{}')?.beadas?.csoport || undefined;
      } catch {}

      await this._lonLinkService.sendCommentLead(
        {
          ...rest,
          // "instagram-standalone" and "instagram" are the same platform for LON
          platform: integration.providerIdentifier.split('-')[0],
          keyword: triggers.join(', ').slice(0, 200),
          ruleId: rule.id,
          landingSlug: spec?.landingSlug,
          productSku: spec?.productSku,
          // same trust rule as {{lon_link}}: the stored postId only counts on a post-scoped rule
          postId: post?.id || (rule.providerPostId && spec?.postId) || undefined,
          postUrl: post?.releaseURL || undefined,
          csoport,
          happenedAt: new Date().toISOString(),
        },
        3000
      );
    } catch (err: any) {
      console.error(
        `[comment-automation:lon-lead] rule ${rule.id} comment ${comment.commentId} was not reported to LON: ${err?.message || err}`
      );
    }
  }

  // Called once per inbound Instagram/Messenger direct message, mirroring
  // processIncomingComment but on the DIRECT_MESSAGE rule set: no public
  // reply concept, and the reply goes out as a normal message (not a
  // comment-linked private reply, so none of Meta's once-per-comment/7-day
  // limits apply here).
  async processIncomingDirectMessage(
    integration: Integration,
    senderId: string,
    messageId: string,
    messageText: string
  ) {
    const created = await this._commentAutomationRepository.createProcessedComment({
      integrationId: integration.id,
      providerCommentId: messageId,
    });

    if (!created) {
      return { alreadyProcessed: true };
    }

    const rules = await this._commentAutomationRepository.getActiveRulesForIntegration(
      integration.id,
      'DIRECT_MESSAGE'
    );
    const rule = matchComment(rules, messageText) as CommentAutomationRule | null;

    if (!rule) {
      await this._commentAutomationRepository.updateProcessedComment(created.id, {});
      return { matched: false };
    }

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    let error: string | null = null;
    let privateReplySentAt: Date | undefined;
    // Messenger/Instagram DM webhook events never carry a sender name (see
    // extractDirectMessageEvents) - always undefined here, same safety net
    // as the comment path above.
    // no post behind a direct message, so the link is only told apart by platform here
    const [replyText] = await this.applyLonLink(
      [applyNamePlaceholder(pickReplyVariant(rule.privateReply) || '', undefined) || null],
      rule,
      integration
    );

    if (replyText && provider.sendDirectMessage) {
      try {
        await provider.sendDirectMessage(integration, senderId, replyText);
        privateReplySentAt = new Date();
      } catch (err: any) {
        error = `direct message reply failed: ${err?.message || err}`;
      }
    }

    await this._commentAutomationRepository.updateProcessedComment(created.id, {
      ruleId: rule.id,
      privateReplySentAt,
      error,
    });

    return { matched: true, ruleId: rule.id, error };
  }

  verifySignature(rawBody: Buffer | undefined, signatureHeader: string | undefined) {
    return verifyMetaWebhookSignature(
      rawBody,
      signatureHeader,
      [process.env.FACEBOOK_APP_SECRET, process.env.INSTAGRAM_APP_SECRET]
    );
  }

  async handleWebhookPayload(payload: any) {
    const commentEvents = extractCommentEvents(payload);

    for (const event of commentEvents) {
      const integration = await this._integrationService.findActiveIntegrationByInternalId(
        event.pageOrIgId,
        this._integrationManager.getCommentAutomationIdentifiers()
      );

      if (!integration) continue;

      // second net for the channel's own comments, where the commenter id is not the id the webhook entry is keyed by
      if (event.commenterUsername && event.commenterUsername === integration.profile) continue;

      await this.triggerProcessing(
        integration.id,
        event.providerCommentId,
        event.commentText,
        event.providerPostId,
        {
          id: event.commenterId,
          name: event.commenterName,
          username: event.commenterUsername,
        }
      );
    }

    const directMessageEvents = extractDirectMessageEvents(payload);

    for (const event of directMessageEvents) {
      const integration = await this._integrationService.findActiveIntegrationByInternalId(
        event.pageOrIgId,
        this._integrationManager.getCommentAutomationIdentifiers()
      );

      if (!integration) continue;

      await this.triggerDirectMessageProcessing(
        integration.id,
        event.senderId,
        event.messageId,
        event.messageText
      );
    }
  }

  // One-shot Temporal workflow per comment. The workflow id is derived from
  // the comment id, so a duplicate webhook delivery racing to start the same
  // workflow is rejected by Temporal itself - a second, free dedup layer on
  // top of the ProcessedComment unique constraint.
  //
  // Starts commentAutomationWorkflowV3: V2 added providerPostId, V3 adds the
  // commenter. Per this project's workflow rule, an already-shipped workflow's
  // activity parameters can never change - a new version each time, with the
  // older ones left untouched for runs still in flight.
  async triggerProcessing(
    integrationId: string,
    providerCommentId: string,
    commentText: string,
    providerPostId?: string,
    commenter?: { id?: string; name?: string; username?: string }
  ) {
    try {
      await this._temporalService.client
        .getRawClient()
        ?.workflow.start('commentAutomationWorkflowV3', {
          workflowId: `comment-automation-${integrationId}-${providerCommentId}`,
          taskQueue: 'main',
          args: [{ integrationId, providerCommentId, commentText, providerPostId, commenter }],
        });
    } catch (err) {
      // WorkflowExecutionAlreadyStartedError on a webhook retry is expected, not a failure
    }
  }

  // One-shot Temporal workflow per inbound direct message, same dedup
  // reasoning as triggerProcessing but keyed by message id instead of
  // comment id, and routed to the separate directMessageAutomationWorkflow
  // (kept apart from commentAutomationWorkflow per the project's workflow
  // versioning rule - two genuinely different event types, not a
  // parameter tweak of the existing one).
  async triggerDirectMessageProcessing(
    integrationId: string,
    senderId: string,
    messageId: string,
    messageText: string
  ) {
    try {
      await this._temporalService.client
        .getRawClient()
        ?.workflow.start('directMessageAutomationWorkflow', {
          workflowId: `direct-message-automation-${integrationId}-${messageId}`,
          taskQueue: 'main',
          args: [{ integrationId, senderId, messageId, messageText }],
        });
    } catch (err) {
      // WorkflowExecutionAlreadyStartedError on a webhook retry is expected, not a failure
    }
  }
}
