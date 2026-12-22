import { createHmac, timingSafeEqual } from 'crypto';

// Pure, network/DB-free webhook helpers, kept in their own module for the
// same reason as comment-automation.match.ts: unit-testing them should never
// have to load CommentAutomationService's full dependency graph.

// Meta's Webhooks product signs every delivery with an HMAC over the raw
// (unparsed) request body, keyed with the app secret. Must run before the
// body is trusted/parsed for anything else.
export function verifyMetaWebhookSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  appSecret: string | undefined | Array<string | undefined>
): boolean {
  if (!rawBody || !signatureHeader?.startsWith('sha256=')) {
    return false;
  }

  // Several Meta apps (e.g. Facebook Login and Instagram Login) can deliver to
  // the same endpoint, each signing with its own secret: accept any configured one.
  const secrets = ([] as Array<string | undefined>)
    .concat(appSecret)
    .filter((secret): secret is string => !!secret);
  const provided = Buffer.from(signatureHeader.slice('sha256='.length));

  // No short-circuit, so timing does not reveal which secret matched.
  return secrets
    .map((secret) => {
      const expected = Buffer.from(
        createHmac('sha256', secret).update(rawBody).digest('hex')
      );
      return expected.length === provided.length && timingSafeEqual(expected, provided);
    })
    .some(Boolean);
}

export type ExtractedCommentEvent = {
  pageOrIgId: string;
  providerCommentId: string;
  providerPostId?: string;
  commentText: string;
  commenterName?: string;
  commenterId?: string;
  commenterUsername?: string;
};

// Only extracts what's needed to find the integration and the comment text -
// no reply decision is made here, that's matchComment()'s job once the
// Temporal activity loads the integration and its rules.
export function extractCommentEvents(payload: any): ExtractedCommentEvent[] {
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];

  return entries.flatMap((entry: any) => {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];

    return changes
      .filter((change: any) => ['feed', 'comments'].includes(change?.field))
      .map((change: any) => ({
        pageOrIgId: entry.id,
        // Facebook's 'feed' comment events key the id as comment_id;
        // Instagram's 'comments' field has been observed keying it as
        // plain id instead - accept either rather than guessing wrong once
        // in production. Both are no-ops for non-comment feed events (new
        // post, like, ...), which carry neither and get filtered out below.
        providerCommentId: change.value?.comment_id || change.value?.id,
        // Which post the comment belongs to, used for post-specific rules.
        // Facebook's 'feed' field carries post_id directly; Instagram's
        // 'comments' field has been observed nesting it under media (either
        // media.id or media_id) - accept all three rather than guessing
        // wrong once in production. Left undefined if none are present, so
        // only channel-wide rules apply to that comment.
        providerPostId:
          change.value?.post_id ||
          change.value?.media?.id ||
          change.value?.media_id ||
          undefined,
        commentText: change.value?.message || change.value?.text || '',
        // Facebook's comment payload carries the commenter's real name
        // (from.name). Instagram's typically only exposes the handle
        // (from.username), not a real name, for privacy reasons - used as a
        // fallback rather than guaranteed. Left undefined if neither is
        // present, so {name} in a reply template can be dropped cleanly.
        commenterName: change.value?.from?.name || change.value?.from?.username || undefined,
        // The platform's own id of the commenter (page-scoped on Facebook,
        // Instagram-scoped on Instagram) and the handle on its own, kept apart
        // from commenterName so a lead can be told from a display name.
        commenterId: change.value?.from?.id ? String(change.value.from.id) : undefined,
        commenterUsername: change.value?.from?.username || undefined,
      }))
      // Meta also delivers the channel's OWN comments (including the public
      // replies this feature posts) through the same field: those are not a
      // commenter, and a reply that contains a trigger word must not re-trigger.
      .filter(
        (event: any) =>
          !!event.providerCommentId && event.commenterId !== String(event.pageOrIgId)
      );
  });
}

export type ExtractedDirectMessageEvent = {
  pageOrIgId: string;
  senderId: string;
  messageId: string;
  messageText: string;
};

// Inbound Messenger/Instagram DM events arrive in a different array
// (entry[].messaging[]) than comment events (entry[].changes[]), and need
// their own is_echo filter: Meta also delivers OUR OWN outgoing messages
// (including the replies this feature sends) back through this same
// webhook, tagged message.is_echo - without filtering those out, every
// automated reply would re-trigger itself.
export function extractDirectMessageEvents(
  payload: any
): ExtractedDirectMessageEvent[] {
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];

  return entries.flatMap((entry: any) => {
    const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];

    return messaging
      .filter(
        (event: any) =>
          !!event?.message &&
          !event.message.is_echo &&
          !event.message.is_deleted
      )
      .map((event: any) => ({
        pageOrIgId: entry.id,
        senderId: event.sender?.id,
        messageId: event.message?.mid,
        messageText: event.message?.text || '',
      }))
      .filter((event: any) => !!event.senderId && !!event.messageId);
  });
}
