import { runBrowserRegression } from './browser/harness.mjs';
import { postResponseRegression } from './browser/post-response.mjs';
import { collaborationRegression } from './browser/collaboration.mjs';
import { pendingQuestionRegression } from './browser/pending-question.mjs';

runBrowserRegression(async (browser) => {
  await postResponseRegression(browser);
  await collaborationRegression(browser);
  await pendingQuestionRegression(browser);
}).catch((error) => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
