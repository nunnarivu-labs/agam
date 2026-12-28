import type { PrivacyMode } from '@agam/shared';
import { useId, useState } from 'react';
import type { PublicAgamConfig } from '../api/client.js';

interface TopBarProps {
  config: PublicAgamConfig;
  privacyMode: PrivacyMode;
  sessionLockedToZeroLeak: boolean;
  externalBytesSent: number;
  localProfile: string;
  cloudProfile: string;
  customBaseUrl: string;
  customModel: string;
  isStreaming: boolean;
  onPrivacyModeChange: (mode: PrivacyMode) => void;
  onLocalProfileChange: (id: string) => void;
  onCloudProfileChange: (id: string) => void;
  onCustomBaseUrlChange: (url: string) => void;
  onCustomModelChange: (model: string) => void;
  onNewSession: () => void;
}

export function TopBar(props: TopBarProps) {
  const [showOverride, setShowOverride] = useState(false);
  const privacyId = useId();
  const localProfileId = useId();
  const cloudProfileId = useId();
  const urlOverrideId = useId();
  const modelOverrideId = useId();

  const activeLocal = props.config.localProfiles[props.localProfile];
  const cloudList = Object.values(props.config.cloudProfiles);

  const badgeText =
    props.privacyMode === 'zero_leak'
      ? `Zero-Leak Active • ${props.externalBytesSent} bytes sent externally`
      : props.privacyMode === 'hybrid'
        ? `Hybrid Mode • ${props.externalBytesSent} B external`
        : `Cloud Mode • ${props.externalBytesSent} B external`;

  const badgeStyles =
    props.privacyMode === 'zero_leak'
      ? 'border-emerald-500/40 bg-emerald-950/60 text-emerald-300'
      : props.privacyMode === 'hybrid'
        ? 'border-amber-500/40 bg-amber-950/60 text-amber-300'
        : 'border-sky-500/40 bg-sky-950/60 text-sky-300';

  return (
    <header className="border-b border-zinc-800 bg-zinc-900/90 px-4 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-base font-semibold tracking-tight text-zinc-100">
            Agam
          </h1>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeStyles}`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                props.privacyMode === 'zero_leak'
                  ? 'bg-emerald-400'
                  : props.privacyMode === 'hybrid'
                    ? 'bg-amber-400'
                    : 'bg-sky-400'
              }`}
            />
            {badgeText}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <div className="flex items-center gap-1.5">
            <label htmlFor={privacyId} className="text-zinc-400">
              Privacy
            </label>
            <select
              id={privacyId}
              value={props.privacyMode}
              disabled={props.isStreaming}
              onChange={(e) => props.onPrivacyModeChange(e.target.value as PrivacyMode)}
              className="min-h-7 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100 disabled:opacity-50"
            >
              <option value="zero_leak">Zero-Leak (Local Only)</option>
              <option value="hybrid" disabled={props.sessionLockedToZeroLeak}>
                Hybrid (Local + Cloud)
              </option>
              <option value="cloud" disabled={props.sessionLockedToZeroLeak}>
                Cloud (BYOK)
              </option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor={localProfileId} className="text-zinc-400">
              Local
            </label>
            <select
              id={localProfileId}
              value={props.localProfile}
              disabled={props.isStreaming}
              onChange={(e) => props.onLocalProfileChange(e.target.value)}
              className="min-h-7 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100 disabled:opacity-50"
            >
              {Object.values(props.config.localProfiles).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} — {p.model}
                </option>
              ))}
            </select>
          </div>

          {props.privacyMode !== 'zero_leak' && cloudList.length > 0 && (
            <div className="flex items-center gap-1.5">
              <label htmlFor={cloudProfileId} className="text-zinc-400">
                Cloud
              </label>
              <select
                id={cloudProfileId}
                value={props.cloudProfile}
                disabled={props.isStreaming}
                onChange={(e) => props.onCloudProfileChange(e.target.value)}
                className="min-h-7 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100 disabled:opacity-50"
              >
                {cloudList.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} {p.enabled && p.hasApiKey ? '' : '(unconfigured)'}
                  </option>
                ))}
              </select>
            </div>
          )}

          <button
            type="button"
            aria-expanded={showOverride}
            onClick={() => setShowOverride((prev) => !prev)}
            className="min-h-7 rounded border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700"
          >
            {showOverride ? 'Hide Endpoint' : 'Endpoint'}
          </button>

          <button
            type="button"
            disabled={props.isStreaming}
            onClick={props.onNewSession}
            className="min-h-7 rounded border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
          >
            New Session
          </button>
        </div>
      </div>

      {showOverride && (
        <div className="mt-2.5 flex flex-wrap items-center gap-3 border-t border-zinc-800 pt-2.5 text-xs">
          <div className="flex items-center gap-1.5">
            <label htmlFor={urlOverrideId} className="text-zinc-400">
              Local URL Override
            </label>
            <input
              id={urlOverrideId}
              type="url"
              value={props.customBaseUrl}
              onChange={(e) => props.onCustomBaseUrlChange(e.target.value)}
              placeholder={activeLocal?.baseUrl ?? 'http://localhost:1235/v1'}
              className="min-h-7 w-64 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100 placeholder:text-zinc-500"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <label htmlFor={modelOverrideId} className="text-zinc-400">
              Model Override
            </label>
            <input
              id={modelOverrideId}
              type="text"
              value={props.customModel}
              onChange={(e) => props.onCustomModelChange(e.target.value)}
              placeholder={activeLocal?.model ?? 'qwen/qwen4-35b-a3b'}
              className="min-h-7 w-56 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100 placeholder:text-zinc-500"
            />
          </div>
          <span className="text-zinc-500">
            Leave blank to use selected profile defaults. Zero-Leak blocks non-loopback URLs.
          </span>
        </div>
      )}
    </header>
  );
}
