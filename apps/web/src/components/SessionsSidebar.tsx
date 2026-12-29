import type { SessionListItem } from '../api/client.js';

interface SessionsSidebarProps {
  sessions: SessionListItem[];
  activeSessionId: string;
  isStreaming: boolean;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onNewSession: () => void;
}

export function SessionsSidebar({
  sessions,
  activeSessionId,
  isStreaming,
  onSelectSession,
  onDeleteSession,
  onNewSession,
}: SessionsSidebarProps) {
  return (
    <nav
      aria-label="Sessions"
      className="flex max-h-56 min-h-0 w-full shrink-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] md:max-h-none md:w-64 md:border-r md:border-b-0"
    >
      <div className="p-2.5">
        <button
          type="button"
          disabled={isStreaming}
          onClick={onNewSession}
          className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-page)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5">
            <path
              d="M8 3.25v9.5M3.25 8h9.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <span>New chat</span>
        </button>
      </div>

      <div className="agam-scroll flex-1 overflow-y-auto px-2 pb-2">
        {sessions.length === 0 ? (
          <p className="px-2.5 py-6 text-center text-xs text-[var(--text-muted)]">
            No saved sessions yet.
          </p>
        ) : (
          <ul className="space-y-0.5">
            {sessions.map((s) => {
              const isActive = s.id === activeSessionId;
              return (
                <li key={s.id} className="group relative flex items-center">
                  <button
                    type="button"
                    disabled={isStreaming}
                    onClick={() => onSelectSession(s.id)}
                    className={`min-w-0 flex-1 cursor-pointer rounded-lg px-2.5 py-2 pr-8 text-left text-xs transition-colors disabled:cursor-not-allowed ${
                      isActive
                        ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <div className={`truncate ${isActive ? 'font-medium' : ''}`}>{s.title}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                      <span>{s.privacyMode}</span>
                      <span aria-hidden="true">·</span>
                      <span>{s.messageCount} msg</span>
                      {s.hasPendingApproval && (
                        <span className="rounded bg-[var(--badge-amber-bg)] px-1 text-[var(--badge-amber-text)]">
                          HITL
                        </span>
                      )}
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete session ${s.title}`}
                    onClick={() => onDeleteSession(s.id)}
                    className="absolute right-1.5 inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-xs text-[var(--text-muted)] opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-[var(--badge-rose-bg)] hover:text-[var(--badge-rose-text)] focus-visible:opacity-100"
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </nav>
  );
}
