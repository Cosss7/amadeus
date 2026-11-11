import { useState } from 'react';
import type { ApprovalView } from './api.ts';

export function FeedbackForm(props: {
  id: string;
  busy: boolean;
  onSubmit: (note: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [note, setNote] = useState('');
  return (
    <form
      className="feedback-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (note.trim()) void props.onSubmit(note.trim());
      }}
    >
      <label htmlFor={props.id}>修改意见</label>
      <textarea
        id={props.id}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        required
        rows={3}
        autoFocus
        disabled={props.busy}
      />
      <div className="feedback-actions">
        <button type="submit" className="primary" disabled={props.busy || !note.trim()}>
          确认打回
        </button>
        <button type="button" className="ghost" disabled={props.busy} onClick={props.onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}

export function ApprovalBanner(props: {
  approval: ApprovalView;
  busy: boolean;
  onDecide: (decision: 'approved' | 'rejected', note?: string) => Promise<boolean>;
  onOpenTask?: () => void;
}) {
  const { approval, busy, onDecide } = props;
  const [rejecting, setRejecting] = useState(false);
  const cards = approval.payload.cards ?? [];
  return (
    <article className="approval">
      <div className="approval-head">
        <strong>计划待批</strong>
        {props.onOpenTask && (
          <button type="button" className="dependency-link" onClick={props.onOpenTask}>
            {approval.payload.task?.title}
          </button>
        )}
      </div>
      {approval.payload.summary && <p className="approval-summary">{approval.payload.summary}</p>}
      <ol className="approval-cards">
        {cards.map((card) => (
          <li key={card.key}>
            <span className="card-title">{card.title}</span>
            {card.description && <p className="plan-description">{card.description}</p>}
            <ul className="acceptance">
              {card.acceptance.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            {(card.deps?.length ?? 0) > 0 && (
              <p className="plan-deps">
                等待 {(card.deps ?? []).map((key) => cards.find((item) => item.key === key)?.title ?? key).join('、')}{' '}
                验收
              </p>
            )}
          </li>
        ))}
      </ol>
      {rejecting ? (
        <FeedbackForm
          id={`plan-note-${approval.id}`}
          busy={busy}
          onCancel={() => setRejecting(false)}
          onSubmit={async (note) => {
            const saved = await onDecide('rejected', note);
            if (saved) setRejecting(false);
            return saved;
          }}
        />
      ) : (
        <div className="approval-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void onDecide('approved')}>
            批准计划
          </button>
          <button type="button" className="ghost" disabled={busy} onClick={() => setRejecting(true)}>
            打回
          </button>
        </div>
      )}
    </article>
  );
}
