import { useEffect, useId, useRef, useState } from 'react';
import type { PendingApprovalInfo, WorkspaceFileInfo } from '../api/client.js';

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  route?: 'local' | 'cloud';
}

interface ChatPaneProps {
  messages: UiMessage[];
  workspaceFiles: WorkspaceFileInfo[];
  pendingApproval: PendingApprovalInfo | null;
  isStreaming: boolean;
  isUploading: boolean;
  errorMessage: string | null;
  onSend: (prompt: string) => void;
  onAbort: () => void;
  onUploadFiles: (files: FileList | File[]) => void;
  onDeleteFile: (name: string) => void;
  onApprove: (approved: boolean) => void;
}

export function ChatPane({
  messages,
  workspaceFiles,
  pendingApproval,
  isStreaming,
  isUploading,
  errorMessage,
  onSend,
  onAbort,
  onUploadFiles,
  onDeleteFile,
  onApprove,
}: ChatPaneProps) {
  const [draft, setDraft] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const promptId = useId();
  const fileInputId = useId();
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, pendingApproval, isStreaming]);

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || isStreaming || pendingApproval) return;
    setDraft('');
    onSend(trimmed);
  };

  return (
    <main
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files.length > 0) {
          onUploadFiles(e.dataTransfer.files);
        }
      }}
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-page)] ${
        isDragging ? 'ring-2 ring-inset ring-[var(--focus-ring)]' : ''
      }`}
    >
      <div className="agam-scroll flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
          {messages.length === 0 ? (
            <div className="flex min-h-[45vh] flex-col items-center justify-center px-4 text-center">
              <h2 className="text-lg font-medium tracking-tight text-[var(--text-primary)]">
                What can I help with?
              </h2>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">
                Ask about your local workspace or drop PDF / Markdown files anywhere to attach
                them. Mutating tools pause here for your approval.
              </p>
            </div>
          ) : (
            messages.map((msg, idx) => {
              const isLatest = idx === messages.length - 1;
              if (msg.role === 'assistant' && !msg.content.trim() && !(isStreaming && isLatest)) {
                return null;
              }

              if (msg.role === 'user') {
                return (
                  <article
                    key={msg.id}
                    className="ml-auto max-w-[85%] min-w-0 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5 text-sm text-[var(--text-primary)]"
                  >
                    <div className="break-words whitespace-pre-wrap leading-relaxed">
                      {msg.content}
                    </div>
                  </article>
                );
              }

              return (
                <article key={msg.id} className="min-w-0 space-y-1.5 text-sm text-[var(--text-primary)]">
                  <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                    <span className="font-medium text-[var(--text-secondary)]">Agam</span>
                    {msg.model && (
                      <span className="font-mono text-[11px]">
                        {msg.route} · {msg.model}
                      </span>
                    )}
                  </div>
                  <div className="break-words whitespace-pre-wrap leading-relaxed">
                    {msg.content || (isStreaming ? 'Thinking…' : '')}
                  </div>
                </article>
              );
            })
          )}

          {pendingApproval && (
            <section
              aria-label="Tool Approval Required"
              className="min-w-0 max-w-full overflow-hidden rounded-xl border border-[var(--badge-amber-border)] bg-[var(--badge-amber-bg)] p-4 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong className="text-sm font-semibold text-[var(--badge-amber-text)]">
                  {pendingApproval.mrtr
                    ? 'MCP Input / Confirmation Required'
                    : 'Approval Required (Mutating Tool)'}
                </strong>
                <span className="truncate font-mono text-[11px] text-[var(--badge-amber-text)]">
                  {pendingApproval.server}__{pendingApproval.name}
                </span>
              </div>
              <p className="mt-1 text-[var(--text-secondary)]">
                Execution is paused. Review the arguments before continuing:
              </p>
              <pre className="agam-scroll mt-2 max-h-56 w-full max-w-full overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-primary)]">
                {JSON.stringify(
                  pendingApproval.mrtr
                    ? { args: pendingApproval.args, mrtr: pendingApproval.mrtr.inputRequests }
                    : pendingApproval.args,
                  null,
                  2,
                )}
              </pre>
              <div className="mt-3 flex items-center gap-2">
                <button
                  type="button"
                  disabled={isStreaming}
                  onClick={() => onApprove(true)}
                  className="min-h-8 cursor-pointer rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
                >
                  Approve &amp; Execute
                </button>
                <button
                  type="button"
                  disabled={isStreaming}
                  onClick={() => onApprove(false)}
                  className="min-h-8 cursor-pointer rounded-lg border border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] px-3.5 py-1.5 text-xs font-semibold text-[var(--badge-rose-text)] transition-opacity hover:opacity-85 disabled:opacity-50"
                >
                  Reject
                </button>
              </div>
            </section>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] px-4 py-3 text-xs text-[var(--badge-rose-text)]"
            >
              <strong className="font-semibold">Runtime Error:</strong> {errorMessage}
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>

      <form onSubmit={handleSubmit} className="shrink-0 px-4 pt-2 pb-4">
        <div className="mx-auto w-full max-w-3xl">
          {workspaceFiles.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px]">
              {workspaceFiles.map((f) => (
                <span
                  key={f.name}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] py-0.5 pr-1 pl-2 font-mono text-[var(--text-secondary)]"
                >
                  <span className="max-w-48 truncate">{f.name}</span>
                  <button
                    type="button"
                    disabled={isStreaming}
                    aria-label={`Remove ${f.name}`}
                    onClick={() => onDeleteFile(f.name)}
                    className="cursor-pointer rounded px-1 text-[var(--text-muted)] hover:bg-[var(--badge-rose-bg)] hover:text-[var(--badge-rose-text)] disabled:opacity-40"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <label htmlFor={promptId} className="sr-only">
            Message Agam
          </label>
          <div className="rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-input)] transition-colors focus-within:border-[var(--focus-ring)] focus-within:ring-1 focus-within:ring-[var(--focus-ring)]">
            <textarea
              id={promptId}
              rows={2}
              value={draft}
              disabled={isStreaming || Boolean(pendingApproval)}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (e.nativeEvent.isComposing || e.keyCode === 229) {
                    return;
                  }
                  handleSubmit();
                }
              }}
              placeholder={
                pendingApproval
                  ? 'Approve or reject the pending tool call above to continue…'
                  : 'Message Agam…'
              }
              className="agam-scroll agam-composer-textarea block w-full resize-none bg-transparent px-3.5 pt-3 pb-1.5 text-sm leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] disabled:opacity-60"
            />
            <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-2">
              <div className="flex items-center gap-2">
                <label
                  htmlFor={fileInputId}
                  className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5">
                    <path
                      d="M11.5 6.5 6.8 11.2a2.25 2.25 0 0 1-3.18-3.18l5.3-5.3a1.5 1.5 0 0 1 2.12 2.12l-5.3 5.3a.75.75 0 1 1-1.06-1.06l4.6-4.6"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>{isUploading ? 'Uploading…' : 'Attach'}</span>
                </label>
                <input
                  id={fileInputId}
                  type="file"
                  multiple
                  accept=".pdf,.md,.txt,.json,.csv"
                  className="sr-only"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      onUploadFiles(e.target.files);
                      e.target.value = '';
                    }
                  }}
                />
                <span className="hidden select-none text-[11px] text-[var(--text-muted)] sm:inline">
                  Enter to send · Shift+Enter for new line
                </span>
              </div>

              {isStreaming ? (
                <button
                  type="button"
                  onClick={onAbort}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] px-3 text-xs font-medium text-[var(--badge-rose-text)] transition-opacity hover:opacity-85"
                >
                  <span aria-hidden="true" className="h-2 w-2 rounded-[2px] bg-current" />
                  Stop
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!draft.trim() || Boolean(pendingApproval)}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:border disabled:border-[var(--border-subtle)] disabled:bg-[var(--bg-subtle)] disabled:text-[var(--text-muted)]"
                >
                  <span>Send</span>
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5">
                    <path
                      d="M8 12.5V3.5M8 3.5L4 7.5M8 3.5L12 7.5"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </div>
      </form>
    </main>
  );
}
