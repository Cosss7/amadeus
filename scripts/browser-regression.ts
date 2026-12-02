import { collaborationRegression, routerMentionRegression } from './browser/collaboration.ts';
import { runBrowserRegression } from './browser/harness.ts';
import { pendingQuestionRegression } from './browser/pending-question.ts';
import { postResponseRegression } from './browser/post-response.ts';
import { postRevisionsRegression } from './browser/post-revisions.ts';
import { threadLifecycleRegression } from './browser/thread-lifecycle.ts';
import { threadSyncRegression } from './browser/thread-sync.ts';

runBrowserRegression(async (browser) => {
  await routerMentionRegression(browser);
  await threadLifecycleRegression(browser);
  await postRevisionsRegression(browser);
  await threadSyncRegression(browser);
  await postResponseRegression(browser);
  await collaborationRegression(browser);
  await pendingQuestionRegression(browser);
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
