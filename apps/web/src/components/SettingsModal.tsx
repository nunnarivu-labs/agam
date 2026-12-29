import type { PrivacyMode } from '@agam/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { fetchLocalModels, fetchMcpServers, type PublicAgamConfig } from '../api/client.js';

export type ThemePreference = 'system' | 'light' | 'dark';

function readStoredTheme(): ThemePreference {
  try {
    const val = localStorage.getItem('color-scheme');
    if (val === 'light' || val === 'dark') return val;
  } catch {
    // ignore blocked storage
  }
  return 'system';
}

function applyThemePreference(pref: ThemePreference): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.content = pref === 'system' ? 'light dark' : pref;
  }
  try {
    if (pref === 'system') localStorage.removeItem('color-scheme');
    else localStorage.setItem('color-scheme', pref);
  } catch {
    // ignore blocked storage
  }
}

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  config: PublicAgamConfig;
  privacyMode: PrivacyMode;
  sessionLockedToLocal: boolean;
  externalBytesSent: number;
  localProfile: string;
  cloudProfile: string;
  customBaseUrl: string;
  customModel: string;
  maxSteps: number;
  maxCostUsd: number;
  isStreaming: boolean;
  onPrivacyModeChange: (mode: PrivacyMode) => void;
  onLocalProfileChange: (id: string) => void;
  onCloudProfileChange: (id: string) => void;
  onCustomBaseUrlChange: (url: string) => void;
  onCustomModelChange: (model: string) => void;
  onMaxStepsChange: (steps: number) => void;
  onMaxCostUsdChange: (cost: number) => void;
}

export function SettingsModal(props: SettingsModalProps) {
  const { open, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);

  const [theme, setTheme] = useState<ThemePreference>(readStoredTheme);
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true,
  );

  const titleId = useId();
  const privacyId = useId();
  const localProfileId = useId();
  const cloudProfileId = useId();
  const urlOverrideId = useId();
  const discoveredModelId = useId();
  const modelOverrideId = useId();
  const maxStepsId = useId();
  const maxCostId = useId();

  // Sync open prop with native modal dialog top-layer state
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Listen to native close event & light-dismiss fallback when closedby is unsupported
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      onClose();
    };
    dialog.addEventListener('close', handleClose);

    if ('closedBy' in HTMLDialogElement.prototype) {
      return () => {
        dialog.removeEventListener('close', handleClose);
      };
    }

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);

    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [onClose]);

  // Keep color-scheme synced with OS preference and other tabs
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onMqChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onMqChange);

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'color-scheme') {
        const next = readStoredTheme();
        setTheme(next);
        const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
        if (meta) meta.content = next === 'system' ? 'light dark' : next;
      }
    };
    window.addEventListener('storage', onStorage);

    return () => {
      mq.removeEventListener('change', onMqChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const handleThemeChange = (next: ThemePreference) => {
    setTheme(next);
    applyThemePreference(next);
  };

  const mcpServersQuery = useQuery({
    queryKey: ['mcp-servers', props.privacyMode],
    queryFn: () => fetchMcpServers(props.privacyMode),
    enabled: open,
    refetchInterval: open ? 15_000 : false,
  });

  const localModelsQuery = useQuery({
    queryKey: ['local-models', props.localProfile, props.customBaseUrl.trim()],
    queryFn: () => fetchLocalModels(props.localProfile, props.customBaseUrl),
    enabled: open && Boolean(props.localProfile),
    staleTime: 10_000,
  });

  const activeLocal = props.config.localProfiles[props.localProfile];
  const cloudList = Object.values(props.config.cloudProfiles);

  const badgeVars =
    props.privacyMode === 'local'
      ? 'border-[var(--badge-emerald-border)] bg-[var(--badge-emerald-bg)] text-[var(--badge-emerald-text)]'
      : props.privacyMode === 'hybrid'
        ? 'border-[var(--badge-amber-border)] bg-[var(--badge-amber-bg)] text-[var(--badge-amber-text)]'
        : 'border-[var(--badge-sky-border)] bg-[var(--badge-sky-bg)] text-[var(--badge-sky-text)]';

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="agam-dialog w-[min(92vw,34rem)] max-h-[min(86dvh,46rem)] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-0 text-[var(--text-primary)] shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
        <h1 id={titleId} className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
          Settings
        </h1>
        <button
          type="button"
          aria-label="Close settings"
          onClick={() => dialogRef.current?.close()}
          className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-4 w-4">
            <path
              d="M4 4l8 8M12 4l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>

      <div className="agam-scroll flex-1 space-y-6 overflow-y-auto px-5 py-4 text-xs">
        {/* Privacy & Routing */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Privacy &amp; Routing
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeVars}`}
            >
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
              {props.externalBytesSent} B sent externally
            </span>
          </div>

          <div className="space-y-1.5">
            <label htmlFor={privacyId} className="block font-medium text-[var(--text-secondary)]">
              Privacy Mode
            </label>
            <select
              id={privacyId}
              name="privacyMode"
              autoFocus
              value={props.privacyMode}
              disabled={props.isStreaming}
              onChange={(e) => props.onPrivacyModeChange(e.target.value as PrivacyMode)}
              className="agam-select w-full"
            >
              <option value="local">Local Only</option>
              <option value="hybrid" disabled={props.sessionLockedToLocal}>
                Hybrid (Local + Cloud)
              </option>
              <option value="cloud" disabled={props.sessionLockedToLocal}>
                Cloud (BYOK)
              </option>
            </select>
            {props.sessionLockedToLocal && (
              <p className="text-[11px] text-[var(--text-muted)]">
                This session is locked to Local Only. Start a new session to switch to Hybrid or
                Cloud.
              </p>
            )}
          </div>
        </section>

        {/* Models & Provider */}
        <section className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Models &amp; Provider
          </h2>

          <div className="space-y-1.5">
            <label
              htmlFor={localProfileId}
              className="block font-medium text-[var(--text-secondary)]"
            >
              Local Profile
            </label>
            <select
              id={localProfileId}
              name="localProfile"
              value={props.localProfile}
              disabled={props.isStreaming}
              onChange={(e) => props.onLocalProfileChange(e.target.value)}
              className="agam-select w-full"
            >
              {Object.values(props.config.localProfiles).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} — {p.model}
                </option>
              ))}
            </select>
          </div>

          {props.privacyMode !== 'local' && cloudList.length > 0 && (
            <div className="space-y-1.5">
              <label
                htmlFor={cloudProfileId}
                className="block font-medium text-[var(--text-secondary)]"
              >
                Cloud Profile
              </label>
              <select
                id={cloudProfileId}
                name="cloudProfile"
                value={props.cloudProfile}
                disabled={props.isStreaming}
                onChange={(e) => props.onCloudProfileChange(e.target.value)}
                className="agam-select w-full"
              >
                {cloudList.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} {p.enabled && p.hasApiKey ? '' : '(unconfigured)'}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="space-y-1.5">
            <label
              htmlFor={urlOverrideId}
              className="block font-medium text-[var(--text-secondary)]"
            >
              Local Endpoint Override
            </label>
            <input
              id={urlOverrideId}
              type="url"
              value={props.customBaseUrl}
              onChange={(e) => props.onCustomBaseUrlChange(e.target.value)}
              placeholder={activeLocal?.baseUrl ?? 'http://localhost:1235/v1'}
              className="min-h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor={discoveredModelId}
              className="block font-medium text-[var(--text-secondary)]"
            >
              Discovered Local Models
            </label>
            <div className="flex items-center gap-2">
              <select
                id={discoveredModelId}
                name="discoveredModel"
                value={props.customModel}
                onChange={(e) => props.onCustomModelChange(e.target.value)}
                disabled={
                  localModelsQuery.isFetching ||
                  (localModelsQuery.data?.models.length ?? 0) === 0
                }
                className="agam-select min-w-0 flex-1 font-mono"
              >
                <option value="">
                  {localModelsQuery.isFetching
                    ? 'Scanning /v1/models…'
                    : (localModelsQuery.data?.models.length ?? 0) > 0
                      ? `Profile default (${activeLocal?.model ?? ''})`
                      : 'No models found'}
                </option>
                {(localModelsQuery.data?.models ?? []).map((modelId) => (
                  <option key={modelId} value={modelId}>
                    {modelId}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => localModelsQuery.refetch()}
                disabled={localModelsQuery.isFetching}
                className="min-h-8 shrink-0 cursor-pointer rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] transition-opacity hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {localModelsQuery.isFetching ? '…' : 'Refresh'}
              </button>
            </div>
            {localModelsQuery.data?.error && (
              <p className="text-[11px] text-[var(--badge-rose-text)]">
                {localModelsQuery.data.error}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor={modelOverrideId}
              className="block font-medium text-[var(--text-secondary)]"
            >
              Custom Model ID
            </label>
            <input
              id={modelOverrideId}
              type="text"
              value={props.customModel}
              onChange={(e) => props.onCustomModelChange(e.target.value)}
              placeholder={activeLocal?.model ?? 'qwen/qwen4-35b-a3b'}
              className="min-h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
          </div>
        </section>

        {/* Execution Budget */}
        <section className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Execution Budget
          </h2>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label
                htmlFor={maxStepsId}
                className="block font-medium text-[var(--text-secondary)]"
              >
                Max Steps
              </label>
              <input
                id={maxStepsId}
                type="number"
                min={1}
                max={50}
                value={props.maxSteps}
                onChange={(e) => props.onMaxStepsChange(Math.max(1, Number(e.target.value) || 1))}
                className="min-h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>
            <div className="space-y-1.5">
              <label
                htmlFor={maxCostId}
                className="block font-medium text-[var(--text-secondary)]"
              >
                Max Cost ($)
              </label>
              <input
                id={maxCostId}
                type="number"
                min={0}
                step={0.1}
                value={props.maxCostUsd}
                onChange={(e) => props.onMaxCostUsdChange(Math.max(0, Number(e.target.value) || 0))}
                className="min-h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>
          </div>
        </section>

        {/* MCP Servers */}
        <section className="space-y-2.5 border-t border-[var(--border-subtle)] pt-4">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            MCP Servers
          </h2>
          {mcpServersQuery.isLoading ? (
            <p className="text-[var(--text-muted)]">Checking servers…</p>
          ) : (mcpServersQuery.data ?? []).length === 0 ? (
            <p className="text-[var(--text-muted)]">No MCP servers configured.</p>
          ) : (
            <ul className="space-y-1.5">
              {(mcpServersQuery.data ?? []).map((srv) => {
                const pillClass = srv.blockedByLocalMode
                  ? 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                  : srv.connected
                    ? 'border-[var(--badge-violet-border)] bg-[var(--badge-violet-bg)] text-[var(--badge-violet-text)]'
                    : 'border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] text-[var(--badge-rose-text)]';
                const statusLabel = srv.blockedByLocalMode
                  ? 'Blocked (Local)'
                  : srv.connected
                    ? `${srv.toolCount} tools`
                    : 'Error';
                return (
                  <li
                    key={srv.id}
                    title={srv.error ?? `${srv.transport} • ${srv.locality}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-page)] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono font-medium text-[var(--text-primary)]">
                        {srv.id}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {srv.transport} · {srv.locality}
                        {srv.error ? ` · ${srv.error}` : ''}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium ${pillClass}`}
                    >
                      {statusLabel}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Appearance */}
        <section className="space-y-2.5 border-t border-[var(--border-subtle)] pt-4">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Appearance
          </h2>
          <div
            role="group"
            aria-label="Color theme"
            className="grid grid-cols-3 gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-page)] p-1"
          >
            {(
              [
                { value: 'system', label: `System (${systemDark ? 'Dark' : 'Light'})` },
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
              ] as const
            ).map((opt) => {
              const active = theme === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleThemeChange(opt.value)}
                  className={`cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-[var(--bg-panel)] text-[var(--text-primary)] shadow-xs ring-1 ring-[var(--border-strong)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </section>
      </div>

      <div className="flex justify-end border-t border-[var(--border-subtle)] px-5 py-3">
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          className="min-h-8 cursor-pointer rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-4 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-opacity hover:opacity-85"
        >
          Done
        </button>
      </div>
    </dialog>
  );
}
