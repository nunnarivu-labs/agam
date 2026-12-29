import type { PrivacyMode } from '@agam/shared';

interface TopBarProps {
  privacyMode: PrivacyMode;
  activeModelLabel: string;
  externalBytesSent: number;
  showSessions: boolean;
  showInspector: boolean;
  traceCount: number;
  isStreaming: boolean;
  onToggleSessions: () => void;
  onToggleInspector: () => void;
  onOpenSettings: () => void;
  onNewSession: () => void;
}

export function TopBar({
  privacyMode,
  activeModelLabel,
  externalBytesSent,
  showSessions,
  showInspector,
  traceCount,
  isStreaming,
  onToggleSessions,
  onToggleInspector,
  onOpenSettings,
  onNewSession,
}: TopBarProps) {
  const modeLabel =
    privacyMode === 'local' ? 'Local' : privacyMode === 'hybrid' ? 'Hybrid' : 'Cloud';

  const dotClass =
    privacyMode === 'local'
      ? 'bg-[var(--badge-emerald-text)]'
      : privacyMode === 'hybrid'
        ? 'bg-[var(--badge-amber-text)]'
        : 'bg-[var(--badge-sky-text)]';

  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-header)] px-3">
      {/* Left: Sidebar toggle, brand, quiet model/privacy status */}
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          aria-expanded={showSessions}
          aria-label={showSessions ? 'Hide sessions' : 'Show sessions'}
          title={showSessions ? 'Hide sessions' : 'Show sessions'}
          onClick={onToggleSessions}
          className={`inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors ${
            showSessions
              ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
          }`}
        >
          <svg aria-hidden="true" viewBox="0 0 18 18" fill="none" className="h-4 w-4">
            <rect
              x="2.25"
              y="3"
              width="13.5"
              height="12"
              rx="2"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <path d="M6.75 3v12" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        </button>

        {!showSessions && (
          <button
            type="button"
            disabled={isStreaming}
            aria-label="New chat"
            title="New chat"
            onClick={onNewSession}
            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <svg aria-hidden="true" viewBox="0 0 18 18" fill="none" className="h-4 w-4">
              <path
                d="M9 4v10M4 9h10"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        )}

        <h1 className="ml-1 text-sm font-semibold tracking-tight text-[var(--text-primary)]">
          Agam
        </h1>

        <button
          type="button"
          onClick={onOpenSettings}
          title={`${modeLabel} mode • ${externalBytesSent} B sent externally • Click to configure`}
          className="ml-1 inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-page)] px-2.5 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
          <span className="shrink-0 font-medium text-[var(--text-primary)]">{modeLabel}</span>
          {activeModelLabel && (
            <>
              <span aria-hidden="true" className="hidden text-[var(--text-muted)] sm:inline">
                ·
              </span>
              <span className="hidden max-w-44 truncate font-mono text-[11px] sm:inline">
                {activeModelLabel}
              </span>
            </>
          )}
        </button>
      </div>

      {/* Right: Optional inspector toggle + settings modal trigger */}
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          aria-expanded={showInspector}
          aria-label={showInspector ? 'Hide inspector' : 'Show inspector'}
          title="Waterfall & JSON Payload Inspector"
          onClick={onToggleInspector}
          className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
            showInspector
              ? 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-primary)]'
              : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
          }`}
        >
          <svg aria-hidden="true" viewBox="0 0 18 18" fill="none" className="h-4 w-4">
            <rect
              x="2.25"
              y="3"
              width="13.5"
              height="12"
              rx="2"
              stroke="currentColor"
              strokeWidth="1.4"
            />
            <path d="M11.25 3v12" stroke="currentColor" strokeWidth="1.4" />
          </svg>
          <span className="hidden sm:inline">Inspector</span>
          {isStreaming ? (
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full bg-[var(--badge-emerald-text)]"
            />
          ) : traceCount > 0 ? (
            <span className="font-mono text-[10px] text-[var(--text-muted)]">{traceCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          aria-label="Settings"
          title="Settings"
          onClick={onOpenSettings}
          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <svg aria-hidden="true" viewBox="0 0 18 18" fill="none" className="h-4 w-4">
            <path
              d="M7.35 2.4h3.3l.45 1.85a5.2 5.2 0 0 1 1.32.76l1.82-.56 1.65 2.86-1.37 1.3c.06.26.08.53.08.8s-.02.54-.08.8l1.37 1.3-1.65 2.86-1.82-.56c-.4.31-.85.57-1.32.76l-.45 1.85h-3.3l-.45-1.85a5.2 5.2 0 0 1-1.32-.76l-1.82.56-1.65-2.86 1.37-1.3a4.6 4.6 0 0 1 0-1.6l-1.37-1.3 1.65-2.86 1.82.56c.4-.31.85-.57 1.32-.76l.45-1.85Z"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
            <circle cx="9" cy="9.4" r="2.1" stroke="currentColor" strokeWidth="1.35" />
          </svg>
        </button>
      </div>
    </header>
  );
}
