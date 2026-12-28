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
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files.length > 0) {
          onUploadFiles(e.dataTransfer.files);
        }
      }}
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-page)] ${
        isDragging ? 'ring-2 ring-inset ring-[var(--focus-ring)]' : ''
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Workbench Chat
        </h2>
        <div className="flex items-center gap-2 text-xs">
          <label
            htmlFor={fileInputId}
            className="cursor-pointer rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:opacity-85"
          >
            {isUploading ? 'Uploading…' : '+ Upload PDF / MD'}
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
          <span className="text-[var(--text-muted)]">
            {messages.length === 0 ? 'Ready' : `${messages.length} messages`}
          </span>
        </div>
      </div>

      {workspaceFiles.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] px-4 py-1.5 text-[11px]">
          <span className="font-medium text-[var(--text-muted)]">Workspace:</span>
          {workspaceFiles.map((f) => (
            <span
              key={f.name}
              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] pl-1.5 pr-1 py-0.5 font-mono text-[var(--text-secondary)]"
            >
              <span>{f.name}</span>
              <button
                type="button"
                disabled={isStreaming}
                aria-label={`Remove ${f.name}`}
                onClick={() => onDeleteFile(f.name)}
                className="rounded px-1 text-[var(--text-muted)] hover:bg-[var(--badge-rose-bg)] hover:text-[var(--badge-rose-text)] disabled:opacity-40"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="agam-scroll flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-secondary)]">
            <p className="font-medium text-[var(--text-primary)]">Welcome to Agam</p>
            <p className="mt-1.5 leading-relaxed">
              Drop a local PDF or Markdown file anywhere in this pane (or click{' '}
              <strong>+ Upload PDF / MD</strong>) and ask Agam to inspect, search, or summarize it
              privately via MCP v2 tools.
            </p>
            <p className="mt-2 text-xs text-[var(--text-muted)]">
              Mutating tools like <code className="font-mono">write_markdown_summary</code> pause
              here and wait for your explicit approval before modifying disk.
            </p>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isLatest = idx === messages.length - 1;
            if (msg.role === 'assistant' && !msg.content.trim() && !(isStreaming && isLatest)) {
              return null;
            }
            return (
              <article
                key={msg.id}
                className={`min-w-0 rounded-lg border px-4 py-3 text-sm ${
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
            className="min-w-0 max-w-full overflow-hidden rounded-lg border border-[var(--badge-amber-border)] bg-[var(--badge-amber-bg)] p-4 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-sm font-semibold text-[var(--badge-amber-text)]">
                {pendingApproval.mrtr ? 'MCP Input / Confirmation Required' : 'Approval Required (Mutating Tool)'}
              </strong>
              <span className="truncate font-mono text-[11px] text-[var(--badge-amber-text)]">
                {pendingApproval.server}__{pendingApproval.name}
              </span>
            </div>
            <p className="mt-1 text-[var(--text-secondary)]">
              Execution is paused and saved in SQLite. Review the exact JSON arguments before
              continuing:
            </p>
            <pre className="agam-scroll mt-2 max-h-56 w-full max-w-full overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 font-mono text-[11px] text-[var(--text-primary)]">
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
                className="min-h-8 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                Approve &amp; Execute
              </button>
              <button
                type="button"
                disabled={isStreaming}
                onClick={() => onApprove(false)}
                className="min-h-8 rounded-md border border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] px-3.5 py-1.5 text-xs font-semibold text-[var(--badge-rose-text)] hover:opacity-85 disabled:opacity-50"
              >
                Reject
              </button>
            </div>
          </section>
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
            disabled={isStreaming || Boolean(pendingApproval)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSubmit();
              }
            }}
            placeholder={
              pendingApproval
                ? 'Approve or reject the pending tool call above to continue…'
                : 'Ask Agam about your local documents… (Drop PDF/MD files anywhere)'
            }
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
              disabled={!draft.trim() || Boolean(pendingApproval)}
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
