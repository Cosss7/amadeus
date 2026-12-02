import { useId, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import type { AgentView, MentionInput, RouterAgentView, ThreadAgentView } from './api.ts';

export type ComposerMention = MentionInput & { readonly name: string };

export interface PostContent {
  body: string;
  mention: ComposerMention | null;
}

export function PostComposerField({
  id,
  label,
  rows,
  content,
  canMention,
  routerAgent,
  agents,
  threadAgents = [],
  onEdit,
}: {
  id: string;
  label: string;
  rows: number;
  content: PostContent;
  canMention: boolean;
  routerAgent: RouterAgentView;
  agents: readonly AgentView[];
  threadAgents?: readonly ThreadAgentView[];
  onEdit: (content: PostContent) => void;
}) {
  const [picker, setPicker] = useState<{ triggerOffset: number | null } | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const optionsId = useId();
  const canChoose = canMention;
  const open = canChoose && picker !== null;

  const changeBody = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const body = event.target.value;
    const offset = event.target.selectionStart - 1;
    const input = event.nativeEvent;
    const trigger =
      canChoose &&
      input instanceof InputEvent &&
      !input.isComposing &&
      input.inputType === 'insertText' &&
      input.data === '@' &&
      body[offset] === '@';
    setPicker(trigger ? { triggerOffset: offset } : null);
    onEdit({ ...content, body });
  };

  const choose = (mention: ComposerMention) => {
    const offset = picker?.triggerOffset;
    const { body } = content;
    const consume = offset != null && body[offset] === '@';
    if (consume || content.mention?.kind !== mention.kind || content.mention.id !== mention.id) {
      onEdit({ body: consume ? body.slice(0, offset) + body.slice(offset + 1) : body, mention });
    }
    setPicker(null);
    requestAnimationFrame(() => {
      if (!textarea.current) return;
      textarea.current.focus();
      if (consume) textarea.current.setSelectionRange(offset, offset);
    });
  };

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setPicker(null);
      textarea.current?.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = Array.from(popup.current?.querySelectorAll('button') ?? []);
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.findIndex((button) => button === event.target);
    const next = event.key === 'ArrowDown' ? (index + 1) % buttons.length : index < 1 ? buttons.length - 1 : index - 1;
    buttons[next]?.focus();
  };

  return (
    <div
      className="post-composer-field"
      onKeyDown={handleKeys}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPicker(null);
      }}
    >
      <div className="post-label-row">
        <label htmlFor={id}>{label}</label>
        {canChoose && (
          <div className="mention-picker">
            <button
              className="mention-trigger"
              type="button"
              aria-label="选择提及对象"
              aria-expanded={open}
              aria-controls={open ? optionsId : undefined}
              onClick={() => setPicker(open ? null : { triggerOffset: null })}
            >
              @
            </button>
            {open && (
              <div id={optionsId} ref={popup} className="mention-options">
                <button
                  type="button"
                  data-mention-kind="router_agent"
                  data-mention-id={routerAgent.id}
                  onClick={() => choose({ kind: 'router_agent', id: routerAgent.id, name: routerAgent.name })}
                >
                  @{routerAgent.name}
                </button>
                {threadAgents.length > 0 && (
                  <div role="group" aria-label="本 Thread 的 Agent">
                    <span className="mention-group-name">本 Thread 的 Agent</span>
                    {threadAgents.map((threadAgent) => (
                      <button
                        key={threadAgent.id}
                        type="button"
                        data-mention-kind="thread_agent"
                        data-mention-id={threadAgent.id}
                        onClick={() => choose({ kind: 'thread_agent', id: threadAgent.id, name: threadAgent.name })}
                      >
                        @{threadAgent.name}
                      </button>
                    ))}
                  </div>
                )}
                {agents.length > 0 && (
                  <div role="group" aria-label="邀请注册 Agent">
                    <span className="mention-group-name">邀请注册 Agent</span>
                    {agents.map((agent) => (
                      <button
                        key={agent.id}
                        type="button"
                        data-mention-kind="registered_agent"
                        data-mention-id={agent.id}
                        onClick={() => choose({ kind: 'registered_agent', id: agent.id, name: agent.name })}
                      >
                        @{agent.name} <span className="status">{agent.driverId}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      {canMention && content.mention && (
        <div className="selected-mention">
          <span>
            {content.mention.kind === 'registered_agent'
              ? '邀请 '
              : content.mention.kind === 'thread_agent'
                ? '接续 '
                : ''}
            @{content.mention.name}
          </span>
          <button
            type="button"
            aria-label="移除提及"
            onClick={() => {
              onEdit({ ...content, mention: null });
              setPicker(null);
              textarea.current?.focus();
            }}
          >
            ×
          </button>
        </div>
      )}
      <textarea ref={textarea} id={id} name="body" value={content.body} required rows={rows} onChange={changeBody} />
    </div>
  );
}
