import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import { VideoBeadasService } from '@gitroom/nestjs-libraries/database/prisma/video-beadas/video-beadas.service';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';

@Injectable()
export class VideoBeadasTool implements AgentToolInterface {
  constructor(private _videoBeadasService: VideoBeadasService) {}
  name = 'videoBeadas';

  run() {
    return createTool({
      id: 'videoBeadas',
      mcp: {
        annotations: {
          title: 'Submit A Finished Video To A Brand',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      description: `
Schedules one finished video on every channel of a brand in a single call (same as POST /public/v1/video-beadas). Use this instead of integrationSchedulePostTool + commentAutomationRuleUpsert for the daily videos.
You only say what the video is: the server picks the channels, checks each platform's limits (a channel the video or caption does not fit is left out with a reason, the rest still go), picks the next free daily slot, and attaches the comment rule and its tracked link. Do not create posts or comment rules for the video yourself afterwards.
The answer lists every channel as "utemezve" (with posztId) or "kihagyva" (with "ok", the reason), plus "figyelmeztetesek". On failure the result contains output.errors: Hungarian sentences that say what to fix. Calling again with the same "kulcs" returns the first answer and creates nothing.
`,
      inputSchema: z.object({
        marka: z.string().describe('Brand: lon, vzs_hu, vzs_en or sara'),
        video: z
          .string()
          .describe('Media id or path of an mp4 already uploaded to Postora (uploadFromUrlTool / POST /public/v1/upload)'),
        szoveg: z.string().describe('What is said in the video (transcript); stored, not published'),
        felirat: z.string().describe('The caption to publish; required, the server never invents one'),
        termek: z
          .string()
          .optional()
          .describe('LON product SKU (then landingSlug is required too), or the brand\'s account-level key: "alimo" for lon, "uzleti" for the business brands'),
        landingSlug: z
          .string()
          .optional()
          .describe('LON landing page slug (from lonLinkOptions); alone, without termek, for a landing-only video'),
        szponzorId: z
          .number()
          .int()
          .optional()
          .describe('LON sponsor id for a product video link (from lonLinkOptions); omit for the server default'),
        idopont: z
          .string()
          .optional()
          .describe('ISO date to publish at; omit to get the brand\'s next free daily slot'),
        kulcs: z
          .string()
          .regex(/^[A-Za-z0-9-]{8,100}$/)
          .describe('Idempotency key, 8-100 letters, digits or hyphens (e.g. a UUID); reuse it when retrying'),
        helyiVideoId: z.string().optional().describe('Id of the video in the local catalogue'),
        driveFileId: z.string().optional().describe('Google Drive file id of the video'),
      }),
      outputSchema: z.object({
        output: z.object({
          marka: z.string(),
          csoport: z.string(),
          media: z.object({ id: z.string(), path: z.string() }),
          idopont: z.string(),
          csatornak: z.array(z.record(z.string(), z.any())),
          figyelmeztetesek: z.array(z.string()),
        })
          .or(z.object({ errors: z.string() })),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;

        try {
          return { output: await this._videoBeadasService.bead(organizationId, inputData) };
        } catch (err: any) {
          // same shape integrationSchedulePostTool uses, so the agent reads what to fix instead of a bare failure
          return { output: { errors: [].concat(err?.response?.message || err?.message || err).join('; ') } };
        }
      },
    });
  }
}
