import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CommentMatchType, RuleTriggerSource } from '@prisma/client';

// What a literal {{lon_link}} in a reply is replaced with when the rule fires: a LON link minted for the post the
// comment arrived on (source = platform, content = Postora post id), so clicks can be told apart per video and per
// platform. type "message" expands to LON's whole DM text, the other two to the short URL.
export class LonLinkSpecDto {
  @IsIn(['landing', 'purchase', 'message'])
  @IsDefined()
  type: 'landing' | 'purchase' | 'message';

  @IsString()
  @IsOptional()
  landingSlug?: string;

  @IsString()
  @IsOptional()
  productSku?: string;

  @IsInt()
  @IsOptional()
  distributorId?: number;

  // Sent in place of {{lon_link}} when LON errors or is slow - a failed DM is never retried.
  @IsString()
  @IsDefined()
  @MaxLength(1000)
  fallback: string;

  // Postora post id, filled in by the publish hook for a post-scoped rule; not meant for callers.
  @IsString()
  @IsOptional()
  postId?: string;
}

export class CommentAutomationRuleDto {
  @IsString()
  @IsOptional()
  id?: string;

  @IsInt()
  @IsOptional()
  order?: number;

  @IsBoolean()
  @IsDefined()
  active: boolean;

  // COMMENT: matches a comment under a post, can send a public reply and/or
  // a comment-linked private reply. DIRECT_MESSAGE: matches an inbound
  // Messenger/Instagram DM, publicReply is unused, privateReply is sent as
  // a normal message reply (no comment-id, no once-per-comment limit).
  @IsEnum(RuleTriggerSource)
  @IsDefined()
  triggerSource: RuleTriggerSource;

  // Scopes the rule to one specific post's comments instead of the whole
  // channel. Omit for the default, channel-wide behavior.
  @IsString()
  @IsOptional()
  providerPostId?: string;

  // For CONTAINS: the comment/message contains any of these phrases.
  // For EXACT: the whole comment/message has to be just one of these
  // phrases (e.g. "the DM is literally just 'szia' and nothing else").
  // For REGEX: exactly one pattern is expected, only the first entry is used.
  @IsEnum(CommentMatchType)
  @IsDefined()
  matchType: CommentMatchType;

  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(50)
  @IsDefined()
  triggers: string[];

  // One or more variants - one is picked at random each time the rule
  // fires, so repeated matches don't all get the identical wording.
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  @IsOptional()
  @MaxLength(2200, { each: true })
  publicReply?: string[];

  // Meta private replies/DMs are shorter-lived, kept well under the
  // Messenger text limit.
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  @IsOptional()
  @MaxLength(1000, { each: true })
  privateReply?: string[];

  // Required when a reply contains {{lon_link}}. On update: omit to keep the stored one, null to clear it.
  @IsOptional()
  @Type(() => LonLinkSpecDto)
  @ValidateNested()
  lonLink?: LonLinkSpecDto | null;
}

// Trimmed version of CommentAutomationRuleDto for scheduling-time editing,
// embedded as settings.commentRule on the Facebook/Instagram post DTOs
// (see FacebookDto/InstagramDto). id, order, active and providerPostId are
// deliberately left out - there's no real post id yet at schedule time, and
// the activate-on-publish hook in PostsService.updatePost fills those in
// once the post actually goes out.
export class CommentRuleOnPublishDto {
  @IsEnum(RuleTriggerSource)
  @IsDefined()
  triggerSource: RuleTriggerSource;

  @IsEnum(CommentMatchType)
  @IsDefined()
  matchType: CommentMatchType;

  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(50)
  @IsDefined()
  triggers: string[];

  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  @IsOptional()
  @MaxLength(2200, { each: true })
  publicReply?: string[];

  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  @IsOptional()
  @MaxLength(1000, { each: true })
  privateReply?: string[];

  // Required when a reply contains {{lon_link}}. On update: omit to keep the stored one, null to clear it.
  @IsOptional()
  @Type(() => LonLinkSpecDto)
  @ValidateNested()
  lonLink?: LonLinkSpecDto | null;
}

export class ReorderCommentAutomationRulesDto {
  @IsArray()
  @IsString({ each: true })
  @IsDefined()
  orderedIds: string[];
}

export class CopyCommentAutomationRulesDto {
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(50)
  @IsDefined()
  targetIntegrationIds: string[];
}

// Mirrors LON's backend/postora-generate-link.php input shape exactly -
// see GenerateLonLinkParams in lon-link.service.ts.
export class GenerateLonLinkDto {
  @IsIn(['landing', 'purchase', 'message'])
  @IsDefined()
  type: 'landing' | 'purchase' | 'message';

  @IsString()
  @IsOptional()
  landingSlug?: string;

  @IsString()
  @IsOptional()
  productSku?: string;

  @IsInt()
  @IsOptional()
  distributorId?: number;

  @IsString()
  @IsOptional()
  source?: string;

  @IsString()
  @IsOptional()
  medium?: string;

  @IsString()
  @IsOptional()
  content?: string;

  @IsString()
  @IsOptional()
  campaign?: string;

  @IsString()
  @IsOptional()
  label?: string;
}
