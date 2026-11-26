import { runBrowserRegression } from './browser/harness.mjs';
import { postResponseRegression } from './browser/post-response.mjs';
import { collaborationRegression, routerMentionRegression } from './browser/collaboration.mjs';
import { pendingQuestionRegression } from './browser/pending-question.mjs';
import { threadSyncRegression } from './browser/thread-sync.mjs';
import { threadLifecycleRegression } from './browser/thread-lifecycle.mjs';

runBrowserRegression(async (browser) => {
  await routerMentionRegression(browser);
  await threadLifecycleRegression(browser);
  await threadSyncRegression(browser);
  await postResponseRegression(browser);
  await collaborationRegression(browser);
  await pendingQuestionRegression(browser);
}).catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
