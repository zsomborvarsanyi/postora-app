import { Global, Injectable, Module, OnModuleInit } from '@nestjs/common';
import { TemporalService } from 'nestjs-temporal-core';

@Injectable()
export class InfiniteWorkflowRegister implements OnModuleInit {
  constructor(private _temporalService: TemporalService) {}

  async onModuleInit(): Promise<void> {
    if (!!process.env.RUN_CRON) {
      try {
        await this._temporalService.client
          ?.getRawClient()
          ?.workflow?.start('missingPostWorkflow', {
            workflowId: 'missing-post-workflow',
            taskQueue: 'main',
          });
      } catch (err) {}
    }

    // Not behind RUN_CRON: comment rules work without it, and the loop idles (one query a round) until a polled
    // channel has an active rule. Same start as CommentAutomationService.startCommentPolling.
    try {
      await this._temporalService.client
        ?.getRawClient()
        ?.workflow?.start('commentPollWorkflow', {
          workflowId: 'comment-poll-workflow',
          taskQueue: 'main',
        });
    } catch (err) {}
  }
}

@Global()
@Module({
  imports: [],
  controllers: [],
  providers: [InfiniteWorkflowRegister],
  get exports() {
    return this.providers;
  },
})
export class InfiniteWorkflowRegisterModule {}
