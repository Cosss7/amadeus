import type { AgentView, CardView, RunView } from './api.ts';

export const isActive = (run: RunView): boolean => ['queued', 'dispatched', 'running'].includes(run.state);

export function runLabel(state: string): string {
  return (
    {
      queued: '等待执行',
      dispatched: '正在启动',
      running: '执行中',
      completed: '已结束',
      failed: '执行失败',
      cancelled: '已取消',
    }[state] ?? state
  );
}

export function reportLabel(state: string): string {
  return { done: '已交付', blocked: '遇到阻塞', failed: '未完成' }[state] ?? state;
}

export function blockedDependencies(card: CardView, cards: CardView[]): Array<{ id: string; title: string }> {
  return (card.deps ?? []).flatMap((id) => {
    const dependency = cards.find((item) => item.id === id);
    return dependency?.status === 'done' ? [] : [{ id, title: dependency?.title ?? '关联任务' }];
  });
}

export function ownerName(card: CardView, agents: AgentView[]): string {
  const active = card.runs.find(isActive);
  const agent = active
    ? agents.find((item) => item.id === active.agentId)
    : card.kind === 'demand'
      ? agents.find((item) => item.role === 'router')
      : agents.find((item) => item.id === card.assigneeId);
  return agent?.name ?? (card.kind === 'demand' ? '项目协调者' : '未分配');
}

export function feedbackNote(card: CardView): string {
  return card.latestReview?.state === 'rejected' ? (card.latestReview.payload.note ?? '') : '';
}

export function elapsed(startedAt: string | null): string {
  if (!startedAt) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 60000));
  return minutes < 1
    ? '不到 1 分钟'
    : minutes < 60
      ? `${minutes} 分钟`
      : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}
