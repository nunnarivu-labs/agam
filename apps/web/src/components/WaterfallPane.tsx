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
}

function summarizeEvent(event: RuntimeEvent): { badge: string; badgeClass: string; detail: string } {
  switch (event.type) {
    case 'step_start':
      return {
        badge: `STEP ${event.step}`,
        badgeClass:
          event.route === 'local'
            ? 'bg-emerald-950 text-emerald-300 border-emerald-500/30'
            : 'bg-sky-950 text-sky-300 border-sky-500/30',
        detail: `${event.route} • ${event.model}`,
      };
    case 'tool_call':
      return {
        badge: 'TOOL CALL',
        badgeClass: 'bg-violet-950 text-violet-300 border-violet-500/30',
        detail: `${event.server}__${event.name}`,
      };
    case 'tool_result':
      return {
        badge: event.ok ? 'TOOL OK' : 'TOOL ERR',
        badgeClass: event.ok
          ? 'bg-emerald-950 text-emerald-300 border-emerald-500/30'
          : 'bg-rose-950 text-rose-300 border-rose-500/30',
        detail: `${event.callId} • ${event.durationMs}ms`,
      };
    case 'approval_required':
      return {
        badge: 'HITL PAUSE',
        badgeClass: 'bg-amber-950 text-amber-300 border-amber-500/30',
        detail: `${event.server}__${event.name}`,
      };
    case 'compaction':
      return {
        badge: 'COMPACT',
        badgeClass: 'bg-cyan-950 text-cyan-300 border-cyan-500/30',
        detail: `${event.tokensBefore} → ${event.tokensAfter} tokens`,
      };
    case 'run_end':
      return {
        badge: 'RUN END',
        badgeClass: 'bg-zinc-800 text-zinc-200 border-zinc-600/50',
        detail: `${event.reason} • ${event.totalTokens} tok • ${event.externalBytesSent} B ext`,
      };
    case 'token_delta':
      return {
        badge: 'TOKEN',
        badgeClass: 'bg-zinc-900 text-zinc-400 border-zinc-700',
        detail: event.text,
      };
  }
}

export function WaterfallPane({
  entries,
  totalTokens,
  externalBytesSent,
  isStreaming,
}: WaterfallPaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 44,
    overscan: 8,
  });

  const selected = entries.find((e) => e.id === selectedId) ?? entries.at(-1) ?? null;

  return (
    <aside
      aria-label="Live Execution Waterfall"
      className="flex min-h-0 w-full flex-col bg-zinc-950 md:w-[46%]"
    >
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-4 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
          Live Execution Waterfall
        </h2>
        <div className="flex items-center gap-3 font-mono text-[11px] text-zinc-400">
          <span>{entries.length} spans</span>
          <span>{totalTokens} tok</span>
          <span className={externalBytesSent === 0 ? 'text-emerald-400' : 'text-amber-400'}>
            {externalBytesSent} B ext
          </span>
          {isStreaming && (
            <span className="text-emerald-400">● live</span>
          )}
        </div>
      </div>

      <div ref={scrollRef} className="agam-scroll flex-1 overflow-y-auto px-3 py-2">
        {entries.length === 0 ? (
          <div className="mt-6 text-center text-xs text-zinc-500">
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
                    className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${
                      isSelected
                        ? 'border-emerald-500/60 bg-zinc-900 text-zinc-100'
                        : 'border-zinc-800/80 bg-zinc-900/40 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-900'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${summary.badgeClass}`}
                      >
                        {summary.badge}
                      </span>
                      <span className="truncate font-mono text-[11px]">{summary.detail}</span>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                      {entry.timestamp}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="h-52 border-t border-zinc-800 bg-zinc-900/50 p-3">
        <div className="mb-1.5 flex items-center justify-between text-xs">
          <span className="font-semibold text-zinc-400">Raw JSON Payload Inspector</span>
          {selected && (
            <span className="font-mono text-[11px] text-zinc-500">
              {selected.event.type}
            </span>
          )}
        </div>
        <pre className="agam-scroll h-[calc(100%-1.5rem)] overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] leading-relaxed text-zinc-300">
          {selected
            ? JSON.stringify(selected.event, null, 2)
            : '// Click any span above to inspect its RuntimeEvent JSON payload'}
        </pre>
      </div>
    </aside>
  );
}
