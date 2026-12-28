import type { SessionListItem } from '../api/client.js';

interface SessionsSidebarProps {
  sessions: SessionListItem[];
  activeSessionId: string;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onNewSession: () => void;
}

export function SessionsSidebar({
  sessions,
  activeSessionId,
  onSelectSession,
  onDeleteSession,
  onNewSession,
}: SessionsSidebarProps) {
  return (
    <nav
      aria-label="Session History"
      className="flex min-h-0 w-60 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-panel)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Sessions
        </h2>
        <button
          type="button"
          onClick={onNewSession}
          className="min-h-6 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:opacity-85"
        >
          + New
        </button>
      </div>

      <div className="agam-scroll flex-1 overflow-y-auto p-2">
        {sessions.length === 0 ? (
          <p className="px-2 py-4 text-xs text-[var(--text-muted)]">
            No saved sessions yet. Send a message to save one in SQLite.
          </p>
        ) : (
          <ul className="space-y-1">
            {sessions.map((s) => {
              const isActive = s.id === activeSessionId;
              return (
                <li key={s.id} className="group flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onSelectSession(s.id)}
                    className={`min-w-0 flex-1 rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${
                      isActive
                        ? 'border-[var(--focus-ring)] bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                        : 'border-transparent text-[var(--text-primary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]'
                    }`}
                  >
                    <div className="truncate font-medium">{s.title}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                      <span>{s.privacyMode}</span>
                      <span>•</span>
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
                    className="min-h-7 min-w-7 rounded px-1.5 text-xs text-[var(--text-muted)] opacity-60 hover:bg-[var(--badge-rose-bg)] hover:text-[var(--badge-rose-text)] hover:opacity-100"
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
