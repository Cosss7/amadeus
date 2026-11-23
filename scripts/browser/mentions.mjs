export const mentionButton = 'button[aria-label="选择提及对象"]';
export const removeMention = 'button[aria-label="移除提及"]';

export async function selectMention({ evaluate }, wait, kind, id, opened = false) {
  if (!opened) {
    await wait(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(mentionButton)}))`), 'mention picker');
    await evaluate(`document.querySelector(${JSON.stringify(mentionButton)}).click()`);
  }
  const choice = `button[data-mention-kind="${kind}"][data-mention-id="${id}"]`;
  await wait(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(choice)}))`), `mention target ${kind}`);
  await evaluate(`document.querySelector(${JSON.stringify(choice)}).click()`);
  await wait(() => evaluate(`Boolean(document.querySelector('.selected-mention'))`), 'selected mention chip');
}
