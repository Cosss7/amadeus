import { Context } from 'effect';
import type { MentionableTargets } from './mentions.ts';

export class RunMentionTargetsStore {
  private readonly byRunId = new Map<string, MentionableTargets>();

  set(runId: string, targets: MentionableTargets): void {
    this.byRunId.set(runId, targets);
  }

  get(runId: string): MentionableTargets | undefined {
    return this.byRunId.get(runId);
  }

  delete(runId: string): void {
    this.byRunId.delete(runId);
  }
}

export const RunMentionTargets = Context.Reference<RunMentionTargetsStore>('@amadeus/domain/RunMentionTargets', {
  defaultValue: () => new RunMentionTargetsStore(),
});
