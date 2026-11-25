import { runBrowserRegression } from './browser/harness.mjs';
import { postResponseRegression } from './browser/post-response.mjs';
import { collaborationRegression } from './browser/collaboration.mjs';
import { pendingQuestionRegression } from './browser/pending-question.mjs';
import { threadSyncRegression } from './browser/thread-sync.mjs';

runBrowserRegression(async (browser) => {
  await threadSyncRegression(browser);
  await postResponseRegression(browser);
  await collaborationRegression(browser);
  await pendingQuestionRegression(browser);
}).catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
