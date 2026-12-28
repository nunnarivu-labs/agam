import type { PrivacyMode } from '@agam/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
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

interface TopBarProps {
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
  showSessions: boolean;
  isStreaming: boolean;
  onToggleSessions: () => void;
  onPrivacyModeChange: (mode: PrivacyMode) => void;
  onLocalProfileChange: (id: string) => void;
  onCloudProfileChange: (id: string) => void;
  onCustomBaseUrlChange: (url: string) => void;
  onCustomModelChange: (model: string) => void;
  onMaxStepsChange: (steps: number) => void;
  onMaxCostUsdChange: (cost: number) => void;
  onNewSession: () => void;
}

export function TopBar(props: TopBarProps) {
  const [showOverride, setShowOverride] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(readStoredTheme);
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true,
  );

  const privacyId = useId();
  const localProfileId = useId();
  const cloudProfileId = useId();
  const themeId = useId();
  const urlOverrideId = useId();
  const discoveredModelId = useId();
  const modelOverrideId = useId();
  const maxStepsId = useId();
  const maxCostId = useId();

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
    refetchInterval: 15_000,
  });

  const localModelsQuery = useQuery({
    queryKey: ['local-models', props.localProfile, props.customBaseUrl.trim()],
    queryFn: () => fetchLocalModels(props.localProfile, props.customBaseUrl),
    enabled: showOverride && Boolean(props.localProfile),
    staleTime: 10_000,
  });

  const activeLocal = props.config.localProfiles[props.localProfile];
  const cloudList = Object.values(props.config.cloudProfiles);

  const badgeText =
    props.privacyMode === 'local'
      ? `Local Mode • ${props.externalBytesSent} bytes sent externally`
      : props.privacyMode === 'hybrid'
        ? `Hybrid Mode • ${props.externalBytesSent} B external`
        : `Cloud Mode • ${props.externalBytesSent} B external`;

  const badgeVars =
    props.privacyMode === 'local'
      ? 'border-[var(--badge-emerald-border)] bg-[var(--badge-emerald-bg)] text-[var(--badge-emerald-text)]'
      : props.privacyMode === 'hybrid'
        ? 'border-[var(--badge-amber-border)] bg-[var(--badge-amber-bg)] text-[var(--badge-amber-text)]'
        : 'border-[var(--badge-sky-border)] bg-[var(--badge-sky-bg)] text-[var(--badge-sky-text)]';

  return (
    <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-header)] px-4 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            aria-expanded={props.showSessions}
            onClick={props.onToggleSessions}
            className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1 text-xs text-[var(--text-primary)] hover:opacity-85"
          >
            Sessions
          </button>

          <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
            Agam
          </h1>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeVars}`}
          >
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
            {badgeText}
          </span>

          {(mcpServersQuery.data ?? []).map((srv) => {
            const pillClass = srv.blockedByLocalMode
              ? 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-muted)] line-through'
              : srv.connected
                ? 'border-[var(--badge-violet-border)] bg-[var(--badge-violet-bg)] text-[var(--badge-violet-text)]'
                : 'border-[var(--badge-rose-border)] bg-[var(--badge-rose-bg)] text-[var(--badge-rose-text)]';
            const statusText = srv.blockedByLocalMode
              ? `${srv.id} (blocked)`
              : srv.connected
                ? `${srv.id} (${srv.toolCount})`
                : `${srv.id} (err)`;
            return (
              <span
                key={srv.id}
                title={srv.error ?? `${srv.transport} • ${srv.locality} • ${srv.toolCount} tools`}
                className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[11px] ${pillClass}`}
              >
                MCP: {statusText}
              </span>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="flex items-center gap-1.5">
            <label htmlFor={privacyId} className="text-[var(--text-secondary)]">
              Privacy
            </label>
            <select
              id={privacyId}
              value={props.privacyMode}
              disabled={props.isStreaming}
              onChange={(e) => props.onPrivacyModeChange(e.target.value as PrivacyMode)}
              className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 text-[var(--text-primary)] disabled:opacity-50"
            >
              <option value="local">Local Only</option>
              <option value="hybrid" disabled={props.sessionLockedToLocal}>
                Hybrid (Local + Cloud)
              </option>
              <option value="cloud" disabled={props.sessionLockedToLocal}>
                Cloud (BYOK)
              </option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor={localProfileId} className="text-[var(--text-secondary)]">
              Local
            </label>
            <select
              id={localProfileId}
              value={props.localProfile}
              disabled={props.isStreaming}
              onChange={(e) => props.onLocalProfileChange(e.target.value)}
              className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 text-[var(--text-primary)] disabled:opacity-50"
            >
              {Object.values(props.config.localProfiles).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} — {p.model}
                </option>
              ))}
            </select>
          </div>

          {props.privacyMode !== 'local' && cloudList.length > 0 && (
            <div className="flex items-center gap-1.5">
              <label htmlFor={cloudProfileId} className="text-[var(--text-secondary)]">
                Cloud
              </label>
              <select
                id={cloudProfileId}
                value={props.cloudProfile}
                disabled={props.isStreaming}
                onChange={(e) => props.onCloudProfileChange(e.target.value)}
                className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 text-[var(--text-primary)] disabled:opacity-50"
              >
                {cloudList.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} {p.enabled && p.hasApiKey ? '' : '(unconfigured)'}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex items-center gap-1.5">
            <label htmlFor={themeId} className="text-[var(--text-secondary)]">
              Theme
            </label>
            <select
              id={themeId}
              value={theme}
              onChange={(e) => handleThemeChange(e.target.value as ThemePreference)}
              className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 text-[var(--text-primary)]"
            >
              <option value="system">System ({systemDark ? 'Dark' : 'Light'})</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </div>

          <button
            type="button"
            aria-expanded={showOverride}
            onClick={() => setShowOverride((prev) => !prev)}
            className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[var(--text-primary)] hover:opacity-85"
          >
            {showOverride ? 'Hide Settings' : 'Settings'}
          </button>

          <button
            type="button"
            disabled={props.isStreaming}
            onClick={props.onNewSession}
            className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[var(--text-primary)] hover:opacity-85 disabled:opacity-50"
          >
            New Session
          </button>
        </div>
      </div>

      {showOverride && (
        <div className="mt-2.5 flex flex-wrap items-center gap-3 border-t border-[var(--border-subtle)] pt-2.5 text-xs">
          <div className="flex items-center gap-1.5">
            <label htmlFor={urlOverrideId} className="text-[var(--text-secondary)]">
              Local URL
            </label>
            <input
              id={urlOverrideId}
              type="url"
              value={props.customBaseUrl}
              onChange={(e) => props.onCustomBaseUrlChange(e.target.value)}
              placeholder={activeLocal?.baseUrl ?? 'http://localhost:1235/v1'}
              className="min-h-7 w-56 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor={discoveredModelId} className="text-[var(--text-secondary)]">
              Local Models
            </label>
            <select
              id={discoveredModelId}
              value={props.customModel}
              onChange={(e) => props.onCustomModelChange(e.target.value)}
              disabled={localModelsQuery.isFetching || (localModelsQuery.data?.models.length ?? 0) === 0}
              className="min-h-7 max-w-56 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[var(--text-primary)] disabled:opacity-50"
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
              className="min-h-7 rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2 py-1 text-[var(--text-primary)] hover:opacity-85 disabled:opacity-50"
            >
              {localModelsQuery.isFetching ? '…' : 'Refresh'}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor={modelOverrideId} className="text-[var(--text-secondary)]">
              Model ID
            </label>
            <input
              id={modelOverrideId}
              type="text"
              value={props.customModel}
              onChange={(e) => props.onCustomModelChange(e.target.value)}
              placeholder={activeLocal?.model ?? 'qwen/qwen4-35b-a3b'}
              className="min-h-7 w-48 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor={maxStepsId} className="text-[var(--text-secondary)]">
              Max Steps
            </label>
            <input
              id={maxStepsId}
              type="number"
              min={1}
              max={50}
              value={props.maxSteps}
              onChange={(e) => props.onMaxStepsChange(Math.max(1, Number(e.target.value) || 1))}
              className="min-h-7 w-16 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[var(--text-primary)]"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor={maxCostId} className="text-[var(--text-secondary)]">
              Max Cost ($)
            </label>
            <input
              id={maxCostId}
              type="number"
              min={0}
              step={0.1}
              value={props.maxCostUsd}
              onChange={(e) => props.onMaxCostUsdChange(Math.max(0, Number(e.target.value) || 0))}
              className="min-h-7 w-20 rounded border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[var(--text-primary)]"
            />
          </div>

          {localModelsQuery.data?.error && (
            <span className="text-[var(--badge-rose-text)]">
              {localModelsQuery.data.error}
            </span>
          )}
        </div>
      )}
    </header>
  );
}
