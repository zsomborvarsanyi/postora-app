import {
  AnalyticsData,
  AuthTokenDetails,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import dayjs from 'dayjs';
import {
  BadBody,
  Disconnect,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { TikTokDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tiktok.dto';
import { timer } from '@gitroom/helpers/utils/timer';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { createReadStream } from 'fs';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Integration } from '@prisma/client';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';

// A chunk PUT answered with an HTTP response (so TikTok's edge was reached),
// just not one handleErrors recognizes - a CloudFront error page, a bare
// "null" body, etc. This is NOT the same ambiguity as fetch() itself throwing
// (a dropped connection, where TikTok may or may not have gotten the bytes):
// here we know the attempt didn't cleanly succeed. postPending rethrows this
// distinctly so the *workflow's* existing whole-post retry loop (fresh init,
// fresh upload_url, up to 5 attempts) handles it, instead of either
// resubmitting the same byte range (confirmed to get a 416 back - TikTok had
// already recorded it) or waiting on checkPostStatus for a publish that may
// never have actually received its bytes (confirmed to hang ~30 minutes
// before giving up).
class UploadResponseError extends Error {}

@Rules(
  [
    'TikTok can have one video or one picture or multiple pictures, it cannot be without an attachment.',
    'content_posting_method=DIRECT_POST publishes the post to the account. content_posting_method=UPLOAD does NOT publish: it only sends the media to the user inbox of the TikTok app, where the user must manually complete and publish it within 24 hours or it is discarded. Use DIRECT_POST unless the user explicitly asks to review or edit the post inside the TikTok app first.',
    'With content_posting_method=UPLOAD, TikTok ignores every setting except the title / post content. Never tell the user that video_made_with_ai, privacy_level, duet, stitch, comment, autoAddMusic, brand_content_toggle or brand_organic_toggle will be applied in UPLOAD mode - they are silently discarded. If the user asks for any of those settings, tell them it requires DIRECT_POST.',
    'video_made_with_ai, duet and stitch apply to video posts only. TikTok has no equivalent field for photo posts, so those settings are discarded when the attachment is a picture.',
  ].join(' ')
)
export class TiktokProvider extends SocialAbstract implements SocialProvider {
  identifier = 'tiktok';
  name = 'Tiktok';
  isBetweenSteps = false;
  convertToJPEG = true;
  scopes = [
    'video.list',
    'user.info.basic',
    'video.publish',
    'video.upload',
    'user.info.profile',
    'user.info.stats',
  ];
  override maxConcurrentJob = 10000;
  dto = TikTokDto;
  editor = 'normal' as const;
  maxLength() {
    return 2000;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if ((firstItems?.length ?? 0) === 0) {
      return 'No video / images selected';
    }
    if (
      (firstItems?.length ?? 0) > 1 &&
      firstItems?.some((p) => (p?.path?.indexOf?.('mp4') ?? -1) > -1)
    ) {
      return 'Only pictures are supported when selecting multiple items';
    } else if (
      firstItems?.length !== 1 &&
      (firstItems?.[0]?.path?.indexOf?.('mp4') ?? -1) > -1
    ) {
      return 'You need one media';
    }
    return true;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'disconnect';
        value: string;
      }
    | undefined {
    // Authentication/Authorization errors - require re-authentication
    if (body.indexOf('access_token_invalid') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          'Access token invalid, please re-authenticate your TikTok account',
      };
    }

    if (body.indexOf('scope_not_authorized') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Missing required permissions, please re-authenticate with all scopes',
      };
    }

    if (body.indexOf('scope_permission_missed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Additional permissions required, please re-authenticate',
      };
    }

    // Rate limiting errors
    if (body.indexOf('rate_limit_exceeded') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok API rate limit exceeded, please try again later',
      };
    }

    if (body.indexOf('file_format_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'File format is invalid, please check video specifications',
      };
    }

    if (body.indexOf('app_version_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'In order to use the TikTok upload feature, you have to update your app to the latest version',
      };
    }

    if (body.indexOf('duration_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Video duration is invalid, please check video specifications',
      };
    }

    if (body.indexOf('frame_rate_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Video frame rate is invalid, please check video specifications',
      };
    }

    if (body.indexOf('video_pull_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Failed to pull video from URL, please check the URL',
      };
    }

    if (body.indexOf('photo_pull_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Failed to pull photo from URL, please check the URL',
      };
    }

    if (body.indexOf('spam_risk_user_banned_from_posting') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Account banned from posting, please check TikTok account status',
      };
    }

    if (body.indexOf('spam_risk_text') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok detected potential spam in the post text',
      };
    }

    if (body.indexOf('spam_risk_too_many_posts') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok says your daily post limit reached, please try again tomorrow',
      };
    }

    if (body.indexOf('spam_risk_too_many_pending_share') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok limits pending posts to 5 within any 24-hour period. Please check your TikTok inbox in the TikTok mobile app and try again after 24 hours.',
      };
    }

    if (body.indexOf('spam_risk_user_banned_from_posting') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Account banned from posting, please check TikTok account status',
      };
    }

    if (body.indexOf('spam_risk') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok detected potential spam',
      };
    }

    // TikTok limits how many users of this app can post per day: refreshing
    // the token cannot help, the channel must be re-connected (and can be
    // migrated to another app via MIGRATE_PROVIDERS).
    if (body.indexOf('reached_active_user_cap') > -1) {
      return {
        type: 'disconnect' as const,
        value:
          'TikTok daily user limit reached, please re-connect your account',
      };
    }

    if (
      body.indexOf('unaudited_client_can_only_post_to_private_accounts') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value: 'App not approved for public posting, contact support',
      };
    }

    if (body.indexOf('url_ownership_unverified') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'You have to upload the picture/video to Postora when sending a URL',
      };
    }

    if (body.indexOf('privacy_level_option_mismatch') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Privacy level mismatch, please check privacy settings',
      };
    }

    // Content/Format validation errors
    if (body.indexOf('invalid_file_upload') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid file format or specifications not met',
      };
    }

    if (body.indexOf('invalid_params') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid request parameters, please check content format',
      };
    }

    // Server errors
    if (body.indexOf('internal') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'There is a problem with TikTok servers, please try again later',
      };
    }

    // Generic TikTok API errors
    if (body.indexOf('picture_size_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Video must be at least 720p, Picture must no exceed 1080p',
      };
    }

    if (body.indexOf('TikTok API error') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok API error, please try again',
      };
    }

    // Fall back to parent class error handling
    return undefined;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const value = {
      client_key: process.env.TIKTOK_CLIENT_ID!,
      client_secret: process.env.TIKTOK_CLIENT_SECRET!,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    };

    const { access_token, refresh_token, ...all } = await (
      await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        method: 'POST',
        body: new URLSearchParams(value).toString(),
      })
    ).json();

    const {
      data: {
        user: { avatar_url, display_name, open_id, username },
      },
    } = await (
      await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name,union_id,username',
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${access_token}`,
          },
        }
      )
    ).json();

    return {
      refreshToken: refresh_token,
      expiresIn: dayjs().add(23, 'hours').unix() - dayjs().unix(),
      accessToken: access_token,
      id: open_id.replace(/-/g, ''),
      name: display_name,
      picture: avatar_url || '',
      username: username,
    };
  }

  async generateAuthUrl() {
    const state = Math.random().toString(36).substring(2);

    return {
      url:
        'https://www.tiktok.com/v2/auth/authorize/' +
        `?client_key=${process.env.TIKTOK_CLIENT_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${
            process?.env?.FRONTEND_URL?.indexOf('https') === -1
              ? 'https://redirectmeto.com/'
              : ''
          }${process?.env?.FRONTEND_URL}/integrations/social/tiktok`
        )}` +
        `&state=${state}` +
        `&response_type=code` +
        `&scope=${encodeURIComponent(this.scopes.join(','))}`,
      codeVerifier: state,
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const value = {
      client_key: process.env.TIKTOK_CLIENT_ID!,
      client_secret: process.env.TIKTOK_CLIENT_SECRET!,
      code: params.code,
      grant_type: 'authorization_code',
      code_verifier: params.codeVerifier,
      redirect_uri: `${
        process?.env?.FRONTEND_URL?.indexOf('https') === -1
          ? 'https://redirectmeto.com/'
          : ''
      }${process?.env?.FRONTEND_URL}/integrations/social/tiktok`,
    };

    const { access_token, refresh_token, scope } = await (
      await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        method: 'POST',
        body: new URLSearchParams(value).toString(),
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const {
      data: {
        user: { avatar_url, display_name, open_id, username },
      },
    } = await (
      await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name,union_id,username',
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${access_token}`,
          },
        }
      )
    ).json();

    return {
      id: open_id.replace(/-/g, ''),
      name: display_name,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: dayjs().add(23, 'hours').unix() - dayjs().unix(),
      picture: avatar_url,
      username: username,
    };
  }

  /**
   * Creator info for the composer, straight from TikTok.
   *
   * TikTok's Content Sharing UX Guidelines require the posting screen to be
   * built from live creator data, not from our own assumptions: the creator's
   * nickname has to be visible so the user knows which account they are about
   * to post to, the privacy dropdown may only offer the options TikTok returns,
   * an interaction the creator disabled in their app settings must be greyed
   * out rather than silently ignored, and a video longer than the creator's
   * allowance must be refused before upload.
   *
   * The guidelines also require this to be fetched when the posting page is
   * rendered, so the composer calls it through the standard custom-function
   * route on every mount rather than caching it.
   *
   * Returns `canPost: false` with a reason instead of throwing, because the
   * composer has to disable posting and explain why, and an exception here
   * would surface as an unhelpful generic error.
   */
  async creatorInfo(accessToken: string) {
    const response = await fetch(
      'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    const json = await response.json().catch(() => ({} as any));
    const errorCode = json?.error?.code;

    // An expired access token must refresh and retry (the generic custom
    // function route does that on RefreshToken), not leave the composer with
    // an empty, disabled privacy dropdown.
    if (errorCode === 'access_token_invalid') {
      throw new RefreshToken(
        this.identifier,
        JSON.stringify(json),
        '{}',
        json?.error?.message
      );
    }

    if (!response.ok || (errorCode && errorCode !== 'ok')) {
      return {
        canPost: false,
        reason:
          json?.error?.message ||
          'TikTok did not return creator information for this account.',
        privacyLevelOptions: [] as string[],
        commentDisabled: false,
        duetDisabled: false,
        stitchDisabled: false,
        maxDurationSeconds: 0,
        nickname: '',
        avatarUrl: '',
        username: '',
      };
    }

    const data = json?.data ?? {};

    return {
      canPost: true,
      reason: '',
      // TikTok only lets a creator pick from the levels it returns here. An
      // option we offer that is missing from this list is rejected at publish
      // time with privacy_level_option_mismatch, so the dropdown is built from
      // this array and nothing else.
      privacyLevelOptions: (data.privacy_level_options ?? []) as string[],
      commentDisabled: !!data.comment_disabled,
      duetDisabled: !!data.duet_disabled,
      stitchDisabled: !!data.stitch_disabled,
      maxDurationSeconds: Number(data.max_video_post_duration_sec ?? 0),
      nickname: data.creator_nickname ?? '',
      avatarUrl: data.creator_avatar_url ?? '',
      username: data.creator_username ?? '',
    };
  }

  // the per-account maximum TikTok otherwise only reports at publish time (duration_check_failed)
  async videoLimits(integration: Integration) {
    const { maxDurationSeconds } = await this.creatorInfo(integration.token);
    return maxDurationSeconds ? { maxDurationSeconds } : {};
  }

  /**
   * Kept for callers that only need the duration. Delegates so the request
   * shape lives in one place.
   */
  async maxVideoLength(accessToken: string) {
    const { maxDurationSeconds } = await this.creatorInfo(accessToken);
    return { maxDurationSeconds };
  }

  // Single status check for a publish_id, no loops and no timers: `post` returns
  // a `pending` PostResponse right after the upload, and the post workflow polls
  // this method with durable timers, so a stuck/retried check can never re-run
  // the publish and duplicate the post.
  override async checkPostStatus(
    accessToken: string,
    pendingData: {
      publishId: string;
      videoSize?: number;
      firstCheckAt?: number;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    let post: any;
    let rawBody = '';
    try {
      const response = await this.fetch(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            publish_id: pendingData.publishId,
          }),
        },
        '',
        0,
        true
      );
      rawBody = await response.text();
      post = JSON.parse(rawBody);
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }

      // Transient API error while checking the status: the post may already
      // be live, so keep polling instead of failing it - if the API stays
      // broken the caller exhausts its checks and warns the user properly.
      return { status: 'pending', pendingData };
    }

    const { status } = post?.data || {};

    if (status === 'SEND_TO_USER_INBOX') {
      return {
        status: 'completed',
        releaseURL: 'https://www.tiktok.com/messages?lang=en',
        postId: 'missing',
      };
    }

    if (status === 'PUBLISH_COMPLETE') {
      // publicaly_available_post_id is a snowflake id wider than
      // Number.MAX_SAFE_INTEGER - letting JSON.parse touch it silently rounds
      // the trailing digits (e.g. ...086305 becomes ...086000), storing a
      // releaseId that then never matches any real video again. Re-extract it
      // from the raw response text instead of post.data, which keeps full
      // precision.
      const publicPostId = rawBody.match(
        /"publicaly_available_post_id"\s*:\s*\[\s*(\d+)/
      )?.[1];

      return {
        status: 'completed',
        releaseURL: !publicPostId
          ? `https://www.tiktok.com/@${integration.profile}`
          : `https://www.tiktok.com/@${integration.profile}/video/${publicPostId}`,
        postId: !publicPostId ? pendingData.publishId : publicPostId,
      };
    }

    if (status === 'FAILED') {
      const handleError = this.handleErrors(JSON.stringify(post));
      throw new BadBody(
        'titok-error-upload',
        JSON.stringify(post),
        Buffer.from(JSON.stringify(post)),
        handleError?.value || ''
      );
    }

    return this.pendingOrStalled(post?.data || {}, pendingData);
  }

  // The post workflow polls for ~30 minutes, then marks the post with a bare
  // "Could not confirm the post status". Fail a bit earlier with TikTok's own
  // last status, the byte counts and the publish_id, so the cause is visible
  // in Postora (e.g. a swallowed chunk failure shows as uploaded < size).
  static readonly TIKTOK_STALL_MS = 27 * 60 * 1000;
  pendingOrStalled(
    data: {
      status?: string;
      uploaded_bytes?: number;
      downloaded_bytes?: number;
      fail_reason?: string;
    },
    pendingData: {
      publishId: string;
      videoSize?: number;
      firstCheckAt?: number;
    },
    now = Date.now()
  ): PendingCheckResponse {
    const firstCheckAt = pendingData.firstCheckAt || now;
    if (now - firstCheckAt < TiktokProvider.TIKTOK_STALL_MS) {
      return {
        status: 'pending',
        pendingData: { ...pendingData, firstCheckAt },
      };
    }

    const bytes =
      data.uploaded_bytes !== undefined
        ? `, uploaded ${data.uploaded_bytes}${
            pendingData.videoSize ? ` of ${pendingData.videoSize}` : ''
          } bytes`
        : data.downloaded_bytes !== undefined
        ? `, downloaded ${data.downloaded_bytes} bytes`
        : '';
    const message = `TikTok stuck in ${
      data.status || 'unknown status'
    } after ${Math.round(
      (now - firstCheckAt) / 60000
    )} min${bytes}, publishId=${
      pendingData.publishId
    }. Check the TikTok account before posting again.`;

    throw new BadBody(
      'tiktok-stalled',
      JSON.stringify({ message, ...data }),
      Buffer.from(message),
      message
    );
  }

  // UPLOAD does not publish - it only drops the media into the user's TikTok
  // inbox - so only an explicit UPLOAD selects it. A missing value (drafts, or
  // any caller that skipped the setting) publishes instead of silently landing
  // in the inbox.
  private contentPostingMethod(
    firstPost: PostDetails<TikTokDto>
  ): TikTokDto['content_posting_method'] {
    return firstPost?.settings?.content_posting_method === 'UPLOAD'
      ? 'UPLOAD'
      : 'DIRECT_POST';
  }

  private postingMethod(
    method: TikTokDto['content_posting_method'],
    isPhoto: boolean
  ): string {
    switch (method) {
      case 'UPLOAD':
        return isPhoto ? '/content/init/' : '/inbox/video/init/';
      case 'DIRECT_POST':
      default:
        return isPhoto ? '/content/init/' : '/video/init/';
    }
  }

  /*
   * A privacy szintnek nincs es nem is lehet alapertelmezett erteke: a Content
   * Sharing UX Guidelines szerint az alkotonak aktivan kell valasztania.
   *
   * A szerkeszto ezt betartja (ures a legordulo), es a DTO is kotelezove teszi
   * a mezot -- itt viszont korabban egy `|| 'PUBLIC_TO_EVERYONE'` allt. Az a
   * fallback pontosan azt a szabalyt sertette meg, ami miatt az elozo audit
   * elbukott, csak eggyel lejjebb: ha a mezo barmilyen uton (regi mentett
   * poszt, publikus API, egy kesobbi DTO-valtozas) uresen erkezik, a poszt
   * csendben NYILVANOSAN ment volna ki, az alkoto valasztasa nelkul.
   *
   * Inkabb ne menjen ki a poszt, mint rossz lathatosaggal: a hibauzenet
   * megjelenik a felhasznalonal, es ujra tudja kuldeni.
   */
  private requirePrivacyLevel(firstPost: PostDetails<TikTokDto>) {
    const privacyLevel = firstPost.settings.privacy_level;

    if (!privacyLevel) {
      throw new BadBody(
        'tiktok-privacy-level',
        '{}',
        {} as any,
        'Choose who can see this video before posting to TikTok'
      );
    }

    return privacyLevel;
  }

  private buildTikokPostInfoBody(firstPost: PostDetails<TikTokDto>) {
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
    const method = this.contentPostingMethod(firstPost);

    if (method === 'DIRECT_POST') {
      return {
        post_info: {
          ...(isPhoto && firstPost.settings.title
            ? { title: firstPost.settings.title.slice(0, 90) }
            : {}),
          ...(!isPhoto && firstPost.message
            ? { title: firstPost.message }
            : {}),
          ...(isPhoto ? { description: firstPost.message } : {}),
          privacy_level: this.requirePrivacyLevel(firstPost),
          ...(isPhoto
            ? {}
            : { disable_duet: !this.assetBoolean(firstPost.settings.duet) }),
          disable_comment: !this.assetBoolean(firstPost.settings.comment),
          ...(isPhoto
            ? {}
            : {
                disable_stitch: !this.assetBoolean(firstPost.settings.stitch),
              }),
          ...(isPhoto
            ? {}
            : {
                is_aigc: this.assetBoolean(
                  firstPost.settings.video_made_with_ai
                ),
              }),
          brand_content_toggle: this.assetBoolean(
            firstPost.settings.brand_content_toggle
          ),
          brand_organic_toggle: this.assetBoolean(
            firstPost.settings.brand_organic_toggle
          ),
          ...(isPhoto
            ? {
                auto_add_music: firstPost.settings.autoAddMusic === 'yes',
              }
            : {}),
        },
      };
    }

    return {
      post_info: {
        ...(isPhoto && firstPost.settings.title
          ? { title: firstPost.settings.title }
          : {}),
        ...(!isPhoto && firstPost.message ? { title: firstPost.message } : {}),
        ...(isPhoto ? { description: firstPost.message } : {}),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // OLD PULL_FROM_URL IMPLEMENTATION (kept for when the TikTok PULL bug is fixed)
  // ---------------------------------------------------------------------------
  // private buildTikokSourceInfoBody(firstPost: PostDetails<TikTokDto>) {
  //   const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
  //
  //   if (isPhoto) {
  //     return {
  //       post_mode:
  //         firstPost?.settings?.content_posting_method === 'DIRECT_POST'
  //           ? 'DIRECT_POST'
  //           : 'MEDIA_UPLOAD',
  //       media_type: 'PHOTO',
  //       source_info: {
  //         source: 'PULL_FROM_URL',
  //         photo_cover_index: 0,
  //         photo_images: firstPost.media?.map((p) => p.path),
  //       },
  //     };
  //   }
  //
  //   return {
  //     source_info: {
  //       source: 'PULL_FROM_URL',
  //       video_url: firstPost?.media?.[0]?.path!,
  //       ...(firstPost?.media?.[0]?.thumbnailTimestamp!
  //         ? {
  //             video_cover_timestamp_ms:
  //               firstPost?.media?.[0]?.thumbnailTimestamp!,
  //           }
  //         : {}),
  //     },
  //   };
  // }
  //
  // async post(
  //   id: string,
  //   accessToken: string,
  //   postDetails: PostDetails<TikTokDto>[],
  //   integration: Integration
  // ): Promise<PostResponse[]> {
  //   const [firstPost] = postDetails;
  //   const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
  //
  //   console.log({
  //     ...this.buildTikokPostInfoBody(firstPost),
  //     ...this.buildTikokSourceInfoBody(firstPost),
  //   });
  //   const {
  //     data: { publish_id },
  //   } = await (
  //     await this.fetch(
  //       `https://open.tiktokapis.com/v2/post/publish${this.postingMethod(
  //         firstPost.settings.content_posting_method,
  //         !hasExtension(firstPost?.media?.[0]?.path, 'mp4')
  //       )}`,
  //       {
  //         method: 'POST',
  //         headers: {
  //           'Content-Type': 'application/json; charset=UTF-8',
  //           Authorization: `Bearer ${accessToken}`,
  //         },
  //         body: JSON.stringify({
  //           ...this.buildTikokPostInfoBody(firstPost),
  //           ...this.buildTikokSourceInfoBody(firstPost),
  //         }),
  //       }
  //     )
  //   ).json();
  //
  //   const { url, id: videoId } = await this.uploadedVideoSuccess(
  //     integration.profile!,
  //     publish_id,
  //     accessToken
  //   );
  //
  //   return [
  //     {
  //       id: firstPost.id,
  //       releaseURL: url,
  //       postId: String(videoId),
  //       status: 'success',
  //     },
  //   ];
  // }

  // ---------------------------------------------------------------------------
  // NEW FILE_UPLOAD IMPLEMENTATION (no PULL_FROM_URL for videos)
  // ---------------------------------------------------------------------------
  // TikTok video chunk constraints (confirmed against TikTok's own Content
  // Posting API / media transfer guide, 2026-10-21): regular chunks must be
  // between 5MB and 64MB; total_chunk_count = floor(video_size / chunk_size);
  // the LAST chunk absorbs the remainder and may exceed chunk_size, up to
  // 128MB - this is explicit in TikTok's own worked example (50,000,123B
  // video, 10,000,000B chunk_size -> total_chunk_count=5, last chunk
  // 10,000,123B). Math.ceil here is wrong: it was tried briefly and TikTok's
  // init call rejected it outright with "The total chunk count is invalid"
  // (confirmed live on 2026-10-21 against a 189,502,650B video: floor gives
  // the required 18, ceil's 19 was refused).
  private static readonly TIKTOK_MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
  private static readonly TIKTOK_CHUNK_SIZE = 10 * 1024 * 1024;

  private tiktokChunkPlan(videoSize: number) {
    if (videoSize <= TiktokProvider.TIKTOK_MAX_SINGLE_CHUNK) {
      return { chunkSize: videoSize, totalChunkCount: 1 };
    }

    const chunkSize = TiktokProvider.TIKTOK_CHUNK_SIZE;
    return {
      chunkSize,
      totalChunkCount: Math.floor(videoSize / chunkSize),
    };
  }

  // Returns a streaming body for the [start, end] byte range of the media so we
  // never hold the whole file in memory: a ranged GET for remote URLs, a ranged
  // read stream for local files.
  private async tiktokChunkStream(path: string, start: number, end: number) {
    if (path.indexOf('http') === 0) {
      // identity encoding so the store keeps content-length and can answer
      // with the requested range, matching every other media read
      const response = await fetch(path, {
        headers: {
          Range: `bytes=${start}-${end}`,
          'accept-encoding': 'identity',
        },
        dispatcher: getSsrfSafeDispatcher(),
      } as any);

      // A store that ignores Range (200 with the full file) or answers with an
      // error page would corrupt the upload at this offset.
      if (response.status !== 206) {
        throw new BadBody(
          'tiktok-error-upload',
          '{}',
          '{}',
          'The media storage did not return the requested byte range, please try again'
        );
      }

      return response.body;
    }

    return createReadStream(path, { start, end });
  }

  // The exact CloudFront edge error page TikTok's upload_url intermittently
  // answers with. Confirmed live on 2026-10-21 (180MB/18-chunk upload) that
  // this page is a FALSE NEGATIVE, not a failed write: every one of 5
  // independent attempts hit this page on some chunk, and a same-chunk retry
  // (tried as a fix, then reverted - see git history) got back 416 Range Not
  // Satisfiable every single time, which TikTok only returns for a range it
  // has already recorded. So the PUT's bytes land before the response breaks;
  // treating this page as a failure (or retrying the same range) is wrong
  // either way - the only response consistent with the evidence is success.
  private static readonly TIKTOK_EDGE_FUNCTION_CRASH_MARKER =
    'CloudFront function associated with the CloudFront distribution is invalid or could not run';

  // Uploads a single byte range. Deliberately does NOT retry a chunk PUT
  // in-place for anything other than the edge-crash page above: TikTok's
  // upload_url turns out to sometimes accept a chunk's bytes but still answer
  // with a non-2xx/206 status (seen separately as a bare "null" body) -
  // resending the same Content-Range afterwards got a 416 (Range Not
  // Satisfiable) back, confirming TikTok had already recorded that range.
  // Re-sending bytes TikTok may already have is how you corrupt the upload
  // session, not recover it.
  //
  // A response TikTok's handleErrors recognizes (access_token_invalid,
  // file_format_check_failed, etc.) is a real, final rejection - fail the
  // post immediately via BadBody, same as before. Anything else gets a
  // distinctly-typed UploadResponseError - see its definition for why this
  // is neither resubmitted nor treated as a silent-accept.
  private async uploadTikTokVideoChunk(
    uploadUrl: string,
    path: string,
    start: number,
    end: number,
    videoSize: number,
    contentType: string
  ): Promise<void> {
    const contentLength = end - start + 1;
    const body = await this.tiktokChunkStream(path, start, end);

    const upload = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(contentLength),
        'Content-Range': `bytes ${start}-${end}/${videoSize}`,
      },
      body,
      // Required by undici when streaming a request body.
      duplex: 'half',
    } as any);

    if (
      upload.status === 200 ||
      upload.status === 201 ||
      upload.status === 206
    ) {
      return;
    }

    const text = await upload.text().catch(() => '{}');

    if (text.includes(TiktokProvider.TIKTOK_EDGE_FUNCTION_CRASH_MARKER)) {
      // treated as success (see above); if the bytes were in fact lost the
      // status check reports uploaded_bytes below the video size
      console.warn(
        `TikTok chunk ${start}-${end}/${videoSize} answered with the CloudFront crash page (status ${upload.status}), treated as received`
      );
      return;
    }

    const handleError = this.handleErrors(text);

    if (handleError) {
      throw new BadBody(
        'tiktok-error-upload',
        `status ${upload.status}: ${text}`,
        Buffer.from(text),
        handleError.value
      );
    }

    throw new UploadResponseError(
      `Unrecognized TikTok upload response (status ${upload.status}): ${text}`
    );
  }

  // Streams the video bytes to the upload_url returned by the init call.
  // We use the global fetch (not this.fetch) because chunked uploads answer
  // with 206 (Partial Content), which this.fetch would treat as an error.
  private async uploadTikTokVideoBytes(
    uploadUrl: string,
    path: string,
    videoSize: number,
    contentType: string
  ) {
    const { chunkSize, totalChunkCount } = this.tiktokChunkPlan(videoSize);

    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end =
        i === totalChunkCount - 1 ? videoSize - 1 : start + chunkSize - 1;

      await this.uploadTikTokVideoChunk(
        uploadUrl,
        path,
        start,
        end,
        videoSize,
        contentType
      );
    }
  }

  // TIKTOK_VIDEO_SOURCE=PULL_FROM_URL makes TikTok download the video from its
  // public URL instead of us pushing the bytes. Since 2026-12-17 FILE_UPLOAD
  // stalls in PROCESSING_UPLOAD for every file (from any IP), while
  // PULL_FROM_URL completes; upstream left PULL for a TikTok bug, so keep both.
  // Needs the media URL's domain verified in the TikTok developer app.
  private pullVideoFromUrl(path?: string) {
    return (
      process.env.TIKTOK_VIDEO_SOURCE === 'PULL_FROM_URL' &&
      !!path &&
      path.indexOf('http') === 0
    );
  }

  private buildTikokSourceInfoBody(
    firstPost: PostDetails<TikTokDto>,
    videoSize?: number
  ) {
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');

    // TikTok photo posts only support PULL_FROM_URL, there is no FILE_UPLOAD
    // path for photos, so this branch keeps pulling from the URL.
    if (isPhoto) {
      return {
        post_mode:
          this.contentPostingMethod(firstPost) === 'DIRECT_POST'
            ? 'DIRECT_POST'
            : 'MEDIA_UPLOAD',
        media_type: 'PHOTO',
        source_info: {
          source: 'PULL_FROM_URL',
          photo_cover_index: 0,
          photo_images: firstPost.media?.map((p) => p.path),
        },
      };
    }

    if (this.pullVideoFromUrl(firstPost?.media?.[0]?.path)) {
      return {
        source_info: {
          source: 'PULL_FROM_URL',
          video_url: firstPost.media![0].path,
        },
      };
    }

    const { chunkSize, totalChunkCount } = this.tiktokChunkPlan(videoSize || 0);

    return {
      source_info: {
        source: 'FILE_UPLOAD',
        video_size: videoSize,
        chunk_size: chunkSize,
        total_chunk_count: totalChunkCount,
      },
    };
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<TikTokDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
    const videoPath = firstPost?.media?.[0]?.path!;

    // For videos we only need the total size up front (HEAD / statSync) so we
    // can init the upload; the bytes themselves are streamed later, never fully
    // loaded into memory.
    const pull = !isPhoto && this.pullVideoFromUrl(videoPath);
    const videoSize =
      isPhoto || pull
        ? undefined
        : await this.mediaSize(videoPath, 'tiktok-error-upload');

    const {
      data: { publish_id, upload_url },
    } = await (
      await this.fetch(
        `https://open.tiktokapis.com/v2/post/publish${this.postingMethod(
          this.contentPostingMethod(firstPost),
          isPhoto
        )}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            ...this.buildTikokPostInfoBody(firstPost),
            ...this.buildTikokSourceInfoBody(firstPost, videoSize),
          }),
        }
      )
    ).json();

    // Videos: stream the bytes to the upload_url returned by the init call.
    if (!isPhoto && upload_url && videoSize) {
      try {
        await this.uploadTikTokVideoBytes(
          upload_url,
          videoPath,
          videoSize,
          'video/mp4'
        );
      } catch (err) {
        // An explicit rejection from TikTok: the post won't publish, fail it
        if (err instanceof BadBody) {
          throw err;
        }

        // A chunk PUT got a response but not one we could make sense of -
        // rethrow so the workflow's own retry loop starts a fresh attempt
        // (new init, new upload_url) instead of this activity either
        // resubmitting the same bytes or polling a publish_id that may never
        // resolve.
        if (err instanceof UploadResponseError) {
          throw err;
        }

        // A genuine network error (fetch itself threw, e.g. a dropped
        // connection) is ambiguous - TikTok may have received all the bytes
        // and still publish. Return pending and let checkPostStatus deliver
        // TikTok's own verdict instead of letting the caller retry the
        // publish.
      }
    }

    // The publish is now irreversible on TikTok's side: return `pending` so the
    // workflow polls checkPostStatus instead of blocking (and possibly timing
    // out and re-posting) inside this activity.
    return [
      {
        id: firstPost.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: {
          publishId: publish_id,
          ...(videoSize ? { videoSize } : {}),
        },
      },
    ];
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run (scheduled posts sleep inside them until publish time) and don't know
  // how to resolve a `pending` response - they keep polling inside the
  // activity exactly like before.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<TikTokDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    const started = Date.now();

    for (const _ of Array(27).keys()) {
      // ~9 minutes at 20s interval
      const check = await this.checkPostStatus(
        accessToken,
        response.pendingData,
        integration
      );

      if (check.status === 'completed') {
        return [
          {
            id: response.id,
            releaseURL: check.releaseURL,
            postId: String(check.postId),
            status: 'success',
          },
        ];
      }

      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: failing here (non-retryable) is safe, timing the activity
      // out is not - a retried activity would publish the post again.
      if (Date.now() - started > 8 * 60 * 1000) {
        break;
      }

      await timer(20000);
    }

    throw new BadBody(
      'titok-error-upload',
      JSON.stringify({}),
      Buffer.from(JSON.stringify({})),
      'TikTok refused to publish your post'
    );
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Get user stats (follower_count, following_count, likes_count, video_count)
      const userStatsResponse = await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=follower_count,following_count,likes_count,video_count',
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );

      const userStatsData = await userStatsResponse.json();
      const userStats = userStatsData?.data?.user;

      const result: AnalyticsData[] = [];

      if (userStats) {
        if (userStats.follower_count !== undefined) {
          result.push({
            label: 'Followers',
            percentageChange: 0,
            data: [{ total: String(userStats.follower_count), date: today }],
          });
        }

        if (userStats.following_count !== undefined) {
          result.push({
            label: 'Following',
            percentageChange: 0,
            data: [{ total: String(userStats.following_count), date: today }],
          });
        }

        if (userStats.likes_count !== undefined) {
          result.push({
            label: 'Total Likes',
            percentageChange: 0,
            data: [{ total: String(userStats.likes_count), date: today }],
          });
        }

        if (userStats.video_count !== undefined) {
          result.push({
            label: 'Videos',
            percentageChange: 0,
            data: [{ total: String(userStats.video_count), date: today }],
          });
        }
      }

      // Get recent videos and aggregate their stats
      const videoListResponse = await fetch(
        'https://open.tiktokapis.com/v2/video/list/?fields=id',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ max_count: 20 }),
        }
      );

      const videoListData = await videoListResponse.json();
      const videos = videoListData?.data?.videos;

      if (videos && videos.length > 0) {
        const videoIds = videos.map((v: { id: string }) => v.id);

        // Query video details to get engagement metrics
        const videoQueryResponse = await fetch(
          'https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              filters: { video_ids: videoIds },
            }),
          }
        );

        const videoQueryData = await videoQueryResponse.json();
        const videoDetails = videoQueryData?.data?.videos;

        if (videoDetails && videoDetails.length > 0) {
          let totalViews = 0;
          let totalLikes = 0;
          let totalComments = 0;
          let totalShares = 0;

          for (const video of videoDetails) {
            totalViews += video.view_count || 0;
            totalLikes += video.like_count || 0;
            totalComments += video.comment_count || 0;
            totalShares += video.share_count || 0;
          }

          result.push({
            label: 'Views',
            percentageChange: 0,
            data: [{ total: String(totalViews), date: today }],
          });

          result.push({
            label: 'Recent Likes',
            percentageChange: 0,
            data: [{ total: String(totalLikes), date: today }],
          });

          result.push({
            label: 'Recent Comments',
            percentageChange: 0,
            data: [{ total: String(totalComments), date: today }],
          });

          result.push({
            label: 'Recent Shares',
            percentageChange: 0,
            data: [{ total: String(totalShares), date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error('Error fetching TikTok analytics:', err);
      return [];
    }
  }

  async missing(
    id: string,
    accessToken: string
  ): Promise<{ id: string; url: string }[]> {
    try {
      const videoListResponse = await this.fetch(
        'https://open.tiktokapis.com/v2/video/list/?fields=id,cover_image_url,title',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ max_count: 20 }),
        }
      );

      const videoListData = await videoListResponse.json();
      const videos = videoListData?.data?.videos;

      if (!videos || videos.length === 0) {
        return [];
      }

      return videos.map((v: { id: string; cover_image_url: string }) => ({
        id: String(v.id),
        url: v.cover_image_url,
      }));
    } catch (err) {
      console.error('Error fetching TikTok missing content:', err);
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    // Posts saved before the public video id became available keep the raw
    // publish_id as releaseId (v_pub_url~... for a URL-pulled upload,
    // v_pub_file~... for a file upload - which is how Postora always
    // publishes, so this is the common case, not the rare one). Real TikTok
    // video ids returned by /v2/video/query/ are plain numeric strings and
    // never contain '~', so that's the reliable signal to resolve first,
    // instead of matching only the url-upload prefix.
    if (postId.indexOf('~') > -1) {
      const statusResponse = await fetch(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            publish_id: postId,
          }),
        }
      );

      // publicaly_available_post_id is a snowflake id wider than
      // Number.MAX_SAFE_INTEGER - .json() would silently round the trailing
      // digits, so pull it from the raw text instead (see checkPostStatus).
      const rawBody = await statusResponse.text();
      const resolvedId = rawBody.match(
        /"publicaly_available_post_id"\s*:\s*\[\s*(\d+)/
      )?.[1];

      if (!resolvedId) {
        return [];
      }

      postId = resolvedId;
    }

    try {
      // Query video details using the video ID
      const response = await fetch(
        'https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            filters: {
              video_ids: [postId],
            },
          }),
        }
      );

      const data = await response.json();
      const video = data?.data?.videos?.[0];

      if (!video) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (video.view_count !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(video.view_count), date: today }],
        });
      }

      if (video.like_count !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(video.like_count), date: today }],
        });
      }

      if (video.comment_count !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(video.comment_count), date: today }],
        });
      }

      if (video.share_count !== undefined) {
        result.push({
          label: 'Shares',
          percentageChange: 0,
          data: [{ total: String(video.share_count), date: today }],
        });
      }

      return result;
    } catch (err) {
      console.error('Error fetching TikTok post analytics:', err);
      return [];
    }
  }
}
