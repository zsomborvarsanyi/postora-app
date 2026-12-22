import { proxyActivities } from '@temporalio/workflow';
import { CommentAutomationActivity } from '@gitroom/orchestrator/activities/comment-automation.activity';

const { processIncomingCommentV3 } = proxyActivities<CommentAutomationActivity>({
  startToCloseTimeout: '2 minute',
  taskQueue: 'main',
  retry: {
    maximumAttempts: 3,
    backoffCoefficient: 1,
    initialInterval: '10 seconds',
  },
});

// v3 of commentAutomationWorkflow - adds the commenter (id, name, username)
// so the processed comment records who wrote it. v1 and v2 stay untouched for
// runs still in flight, per the project's workflow versioning rule.
export async function commentAutomationWorkflowV3(args: {
  integrationId: string;
  providerCommentId: string;
  commentText: string;
  providerPostId?: string;
  commenter?: { id?: string; name?: string; username?: string };
}) {
  return processIncomingCommentV3(args);
}
