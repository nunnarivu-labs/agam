import type { PrivacyMode, RuntimeEvent } from '@agam/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { deleteSession, fetchConfig, streamRun } from './api/client.js';
import { ChatPane, type UiMessage } from './components/ChatPane.js';
import { TopBar } from './components/TopBar.js';
import { WaterfallPane, type TraceEntry } from './components/WaterfallPane.js';

function createId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function nowTime(): string {
  return new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function App() {
  const { data: config, isLoading, error } = useQuery({
    queryKey: ['agam-config'],
    queryFn: fetchConfig,
  });

  const [sessionId, setSessionId] = useState(createId);
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>('zero_leak');
  const [sessionLockedToZeroLeak, setSessionLockedToZeroLeak] = useState(false);
  const [localProfile, setLocalProfile] = useState('');
  const [cloudProfile, setCloudProfile] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState('');
  const [customModel, setCustomModel] = useState('');

  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [traces, setTraces] = useState<TraceEntry[]>([]);
  const [totalTokens, setTotalTokens] = useState(0);
  const [externalBytesSent, setExternalBytesSent] = useState(0);
  const [isStreaming, setIsStreaming] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!config) return;
    setPrivacyMode(config.defaultPrivacyMode);
    setLocalProfile((prev) => prev || config.defaultLocalProfile);
    setCloudProfile((prev) => prev || config.defaultCloudProfile || '');
  }, [config]);

  const handleNewSession = async () => {
    abortRef.current?.abort();
    await deleteSession(sessionId).catch(() => {});
    setSessionId(createId());
    setMessages([]);
    setTraces([]);
    setTotalTokens(0);
    setExternalBytesSent(0);
    setErrorMessage(null);
    setSessionLockedToZeroLeak(false);
    if (config) setPrivacyMode(config.defaultPrivacyMode);
  };

  const handleSend = async (prompt: string) => {
    setErrorMessage(null);
    setIsStreaming(true);

    if (privacyMode === 'zero_leak') {
      setSessionLockedToZeroLeak(true);
    }

    const userMsg: UiMessage = { id: createId(), role: 'user', content: prompt };
    const assistantId = createId();
    const assistantMsg: UiMessage = { id: assistantId, role: 'assistant', content: '' };

    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    const controller = new AbortController();
    abortRef.current = controller;

    const override =
      customBaseUrl.trim() || customModel.trim()
        ? {
            baseUrl: customBaseUrl.trim() || undefined,
            model: customModel.trim() || undefined,
          }
        : undefined;

    try {
      await streamRun({
        sessionId,
        prompt,
        privacyMode,
        localProfile: localProfile || undefined,
        cloudProfile: cloudProfile || undefined,
        localProviderOverride: override,
        signal: controller.signal,
        onEvent: (event: RuntimeEvent) => {
          if (event.type === 'token_delta') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + event.text } : m,
              ),
            );
            return;
          }

          setTraces((prev) => [
            ...prev,
            { id: createId(), timestamp: nowTime(), event },
          ]);

          if (event.type === 'step_start') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, model: event.model, route: event.route } : m,
              ),
            );
          } else if (event.type === 'run_end') {
            setTotalTokens(event.totalTokens);
            setExternalBytesSent(event.externalBytesSent);
          }
        },
        onError: (msg) => {
          setErrorMessage(msg);
        },
      });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center text-sm text-[var(--text-secondary)]">
        Loading Agam configuration…
      </div>
    );
  }

  if (error || !config) {
    return (
      <div className="flex h-screen items-center justify-center p-6 text-sm text-[var(--badge-rose-text)]">
        Could not reach Agam server at <code className="mx-1 font-mono">/api/config</code>.
        Start the server with <code className="mx-1 font-mono">pnpm dev</code>.
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-page)] text-[var(--text-primary)]">
      <TopBar
        config={config}
        privacyMode={privacyMode}
        sessionLockedToZeroLeak={sessionLockedToZeroLeak}
        externalBytesSent={externalBytesSent}
        localProfile={localProfile}
        cloudProfile={cloudProfile}
        customBaseUrl={customBaseUrl}
        customModel={customModel}
        isStreaming={isStreaming}
        onPrivacyModeChange={setPrivacyMode}
        onLocalProfileChange={setLocalProfile}
        onCloudProfileChange={setCloudProfile}
        onCustomBaseUrlChange={setCustomBaseUrl}
        onCustomModelChange={setCustomModel}
        onNewSession={handleNewSession}
      />

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <ChatPane
          messages={messages}
          isStreaming={isStreaming}
          errorMessage={errorMessage}
          onSend={handleSend}
          onAbort={() => abortRef.current?.abort()}
        />
        <WaterfallPane
          entries={traces}
          totalTokens={totalTokens}
          externalBytesSent={externalBytesSent}
          isStreaming={isStreaming}
        />
      </div>
    </div>
  );
}
