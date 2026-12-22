import { Body, Controller, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization } from '@prisma/client';
import * as Sentry from '@sentry/nestjs';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { VideoBeadasService } from '@gitroom/nestjs-libraries/database/prisma/video-beadas/video-beadas.service';
import { VideoBeadasDto } from '@gitroom/nestjs-libraries/dtos/video-beadas/video.beadas.dto';

// One call that schedules a finished video on every channel of a brand, with the comment rule attached - so an agent
// never picks channels, slots or rules itself. Same quota policy as POST /public/v1/posts.
@ApiTags('Public API')
@Controller('/public/v1/video-beadas')
export class PublicVideoBeadasController {
  constructor(private _videoBeadasService: VideoBeadasService) {}

  @Post('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.POSTS_PER_MONTH])
  async bead(@GetOrgFromRequest() org: Organization, @Body() body: VideoBeadasDto) {
    Sentry.metrics.count('public_api-request', 1);
    return this._videoBeadasService.bead(org.id, body);
  }
}
