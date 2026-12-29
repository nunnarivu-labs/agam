import type { RuntimeEvent } from '@agam/shared';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useRef, useState } from 'react';

export interface TraceEntry {
  id: string;
  timestamp: string;
  event: RuntimeEvent;
}

interface WaterfallPaneProps {
  entries: TraceEntry[];
  totalTokens: number;
  externalBytesSent: number;
  isStreaming: boolean;
  onClose: () => void;
}

function summarizeEvent(event: RuntimeEvent): {
  badge: string;
  badgeClass: string;
  detail: string;
  durationBarPct?: number;
} {
  switch (event.type) {
    case 'step_start':
      return {
        badge: `STEP ${event.step}`,
        badgeClass:
          event.route === 'local'
            ? 'bg-[var(--badge-emerald-bg)] text-[var(--badge-emerald-text)] border-[var(--badge-emerald-border)]'
            : 'bg-[var(--badge-sky-bg)] text-[var(--badge-sky-text)] border-[var(--badge-sky-border)]',
        detail: `${event.route} · ${event.model}`,
      };
    case 'tool_call':
      return {
        badge: 'TOOL CALL',
        badgeClass:
          'bg-[var(--badge-violet-bg)] text-[var(--badge-violet-text)] border-[var(--badge-violet-border)]',
        detail: `${event.server}__${event.name}`,
      };
    case 'tool_result':
      return {
        badge: event.ok ? 'TOOL OK' : 'TOOL ERR',
        badgeClass: event.ok
          ? 'bg-[var(--badge-emerald-bg)] text-[var(--badge-emerald-text)] border-[var(--badge-emerald-border)]'
          : 'bg-[var(--badge-rose-bg)] text-[var(--badge-rose-text)] border-[var(--badge-rose-border)]',
        detail: `${event.callId} · ${event.durationMs}ms`,
        durationBarPct: Math.min(100, Math.max(4, Math.round((event.durationMs / 1000) * 100))),
      };
    case 'approval_required':
      return {
        badge: event.mrtr ? 'MRTR PAUSE' : 'HITL PAUSE',
        badgeClass:
          'bg-[var(--badge-amber-bg)] text-[var(--badge-amber-text)] border-[var(--badge-amber-border)]',
        detail: `${event.server}__${event.name}`,
      };
    case 'compaction': {
      const savedPct =
        event.tokensBefore > 0
          ? Math.round(((event.tokensBefore - event.tokensAfter) / event.tokensBefore) * 100)
          : 0;
      return {
        badge: 'COMPACT',
        badgeClass:
          'bg-[var(--badge-cyan-bg)] text-[var(--badge-cyan-text)] border-[var(--badge-cyan-border)]',
        detail: `${event.tokensBefore} → ${event.tokensAfter} tok (-${savedPct}%)`,
      };
    }
    case 'run_end':
      return {
        badge: 'RUN END',
        badgeClass:
          'bg-[var(--bg-subtle)] text-[var(--text-primary)] border-[var(--border-strong)]',
        detail: `${event.reason} · ${event.totalTokens} tok · ${event.externalBytesSent} B ext`,
      };
    case 'token_delta':
      return {
        badge: 'TOKEN',
        badgeClass:
          'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
        detail: event.text,
      };
  }
}

export function WaterfallPane({
  entries,
  totalTokens,
  externalBytesSent,
  isStreaming,
  onClose,
}: WaterfallPaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 48,
    overscan: 8,
  });

  const selected = entries.find((e) => e.id === selectedId) ?? entries.at(-1) ?? null;

  return (
    <aside
      aria-label="Execution Waterfall and JSON Payload Inspector"
      className="flex min-h-0 min-w-0 w-full shrink-0 flex-col overflow-hidden border-t border-[var(--border-subtle)] bg-[var(--bg-panel)] md:w-[400px] md:border-t-0 md:border-l lg:w-[440px]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold text-[var(--text-primary)]">Waterfall</h2>
          {isStreaming && (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--badge-emerald-text)]">
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
              live
            </span>
          )}
        </div>

        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
            <span>{entries.length} spans</span>
            <span>{totalTokens} tok</span>
            <span
              className={
                externalBytesSent === 0
                  ? 'text-[var(--badge-emerald-text)]'
                  : 'text-[var(--badge-amber-text)]'
              }
            >
              {externalBytesSent} B
            </span>
          </div>

          <button
            type="button"
            aria-label="Close inspector"
            title="Close inspector"
            onClick={onClose}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-3.5 w-3.5">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      </div>

      <div ref={scrollRef} className="agam-scroll flex-1 overflow-y-auto px-3 py-2">
        {entries.length === 0 ? (
          <div className="mt-8 text-center text-xs text-[var(--text-muted)]">
            Execution spans will stream here in real time.
          </div>
        ) : (
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              position: 'relative',
              width: '100%',
            }}
          >
            {virtualizer.getVirtualItems().map((vRow) => {
              const entry = entries[vRow.index]!;
              const summary = summarizeEvent(entry.event);
              const isSelected = selected?.id === entry.id;

              return (
                <div
                  key={entry.id}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vRow.start}px)`,
                  }}
                  className="py-1"
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(entry.id)}
                    className={`flex w-full cursor-pointer flex-col gap-1 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
                      isSelected
                        ? 'border-[var(--focus-ring)] bg-[var(--bg-subtle)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-page)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${summary.badgeClass}`}
                        >
                          {summary.badge}
                        </span>
                        <span className="truncate font-mono text-[11px]">{summary.detail}</span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {entry.timestamp}
                      </span>
                    </div>
                    {summary.durationBarPct !== undefined && (
                      <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                        <div
                          className="h-full rounded-full bg-emerald-500/70"
                          style={{ width: `${summary.durationBarPct}%` }}
                        />
                      </div>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="h-56 shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
        <div className="mb-1.5 flex items-center justify-between text-xs">
          <span className="font-medium text-[var(--text-secondary)]">JSON Payload</span>
          {selected && (
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {selected.event.type}
            </span>
          )}
        </div>
        <pre className="agam-scroll h-[calc(100%-1.5rem)] overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
          {selected
            ? JSON.stringify(selected.event, null, 2)
            : '// Click any span above to inspect its RuntimeEvent JSON payload'}
        </pre>
      </div>
    </aside>
  );
}
