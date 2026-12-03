import type { MentionTargetKind } from '../../packages/contract/src/index.ts';
import type { BrowserContext } from './harness.ts';

export const mentionButton = 'button[aria-label="选择提及对象"]';
export const removeMention = 'button[aria-label="移除提及"]';

export async function selectMention(
  { evaluate }: Pick<BrowserContext, 'evaluate'>,
  wait: BrowserContext['wait'],
  kind: MentionTargetKind,
  id: string,
  opened = false,
): Promise<void> {
  if (!opened) {
    await wait(
      () => evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(mentionButton)}))`),
      'mention picker',
    );
    await evaluate(`document.querySelector(${JSON.stringify(mentionButton)}).click()`);
  }
  const choice = `button[data-mention-kind="${kind}"][data-mention-id="${id}"]`;
  await wait(
    () => evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(choice)}))`),
    `mention target ${kind}`,
  );
  await evaluate(`document.querySelector(${JSON.stringify(choice)}).click()`);
  await wait(() => evaluate<boolean>(`Boolean(document.querySelector('.selected-mention'))`), 'selected mention chip');
}
