import { useEffect, useId, useRef, useState } from 'react';

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  route?: 'local' | 'cloud';
}

interface ChatPaneProps {
  messages: UiMessage[];
  isStreaming: boolean;
  errorMessage: string | null;
  onSend: (prompt: string) => void;
  onAbort: () => void;
}

export function ChatPane({
  messages,
  isStreaming,
  errorMessage,
  onSend,
  onAbort,
}: ChatPaneProps) {
  const [draft, setDraft] = useState('');
  const promptId = useId();
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming]);

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || isStreaming) return;
    setDraft('');
    onSend(trimmed);
  };

  return (
    <main className="flex min-h-0 flex-1 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-page)]">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Workbench Chat
        </h2>
        <span className="text-xs text-[var(--text-muted)]">
          {messages.length === 0 ? 'Ready' : `${messages.length} messages`}
        </span>
      </div>

      <div className="agam-scroll flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-secondary)]">
            <p className="font-medium text-[var(--text-primary)]">Welcome to Agam</p>
            <p className="mt-1.5 leading-relaxed">
              Send a message below to run your local model via{' '}
              <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono text-xs text-[var(--badge-emerald-text)]">
                AgentRunner
              </code>{' '}
              and watch every step, tool call, and egress byte count stream live in the
              Execution Waterfall on the right.
            </p>
            <p className="mt-2 text-xs text-[var(--text-muted)]">
              Try asking: &ldquo;What is the current local time?&rdquo; to trigger the built-in
              local tool.
            </p>
          </div>
        ) : (
          messages.map((msg) => (
            <article
              key={msg.id}
              className={`rounded-lg border px-4 py-3 text-sm ${
                msg.role === 'user'
                  ? 'ml-8 border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                  : 'mr-4 border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-primary)]'
              }`}
            >
              <div className="mb-1 flex items-center justify-between text-xs text-[var(--text-muted)]">
                <span className="font-medium text-[var(--text-secondary)]">
                  {msg.role === 'user' ? 'You' : 'Agam'}
                </span>
                {msg.model && (
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    {msg.route} • {msg.model}
                  </span>
                )}
              </div>
              <div className="whitespace-pre-wrap leading-relaxed">
                {msg.content || (isStreaming ? 'Thinking…' : '')}
              </div>
            </article>
          ))
        )}

        {errorMessage && (
          <div
            role="alert"
            className="rounded-lg border border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] px-4 py-3 text-xs text-[var(--badge-rose-text)]"
          >
            <strong className="font-semibold">Runtime Error:</strong> {errorMessage}
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={handleSubmit}
        className="border-t border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3"
      >
        <label htmlFor={promptId} className="sr-only">
          Message Agam
        </label>
        <div className="flex items-end gap-2">
          <textarea
            id={promptId}
            rows={2}
            value={draft}
            disabled={isStreaming}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSubmit();
              }
            }}
            placeholder="Ask Agam anything… (Enter to send, Shift+Enter for new line)"
            className="agam-scroll flex-1 resize-none rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] disabled:opacity-60"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={onAbort}
              className="min-h-9 rounded-md border border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] px-4 py-2 text-xs font-medium text-[var(--badge-rose-text)] hover:opacity-85"
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!draft.trim()}
              className="min-h-9 rounded-md bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
            >
              Send
            </button>
          )}
        </div>
      </form>
    </main>
  );
}
