import { continueAsNew, proxyActivities, sleep } from '@temporalio/workflow';
import { CommentAutomationActivity } from '@gitroom/orchestrator/activities/comment-automation.activity';

const { pollComments } = proxyActivities<CommentAutomationActivity>({
  startToCloseTimeout: '10 minute',
  taskQueue: 'main',
  retry: {
    maximumAttempts: 1,
  },
});

// Providers with no comment webhook (YouTube) are asked for new comments on a timer. One instance for the whole
// installation (fixed workflow id, see CommentAutomationService.startCommentPolling); the activity itself decides
// which channels are worth a request and how long to wait until the next round.
export async function commentPollWorkflow() {
  // a bounded history: start over as a new run after a few hours' worth of rounds
  for (let round = 0; round < 100; round++) {
    let minutes = 5;
    try {
      minutes = (await pollComments()).nextPollMinutes;
    } catch (err) {
      // a lost round (worker restart, timeout) must not end the loop
    }
    await sleep(minutes * 60 * 1000);
  }

  await continueAsNew<typeof commentPollWorkflow>();
}
