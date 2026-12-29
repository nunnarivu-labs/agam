import type { PrivacyMode, RuntimeEvent } from '@agam/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import {
  approveToolRun,
  deleteSession,
  deleteWorkspaceFile,
  fetchConfig,
  fetchSessions,
  fetchSessionTrace,
  fetchWorkspaceFiles,
  streamRun,
  uploadWorkspaceFile,
  type PendingApprovalInfo,
} from './api/client.js';
import { ChatPane, type UiMessage } from './components/ChatPane.js';
import { SessionsSidebar } from './components/SessionsSidebar.js';
import { SettingsModal } from './components/SettingsModal.js';
import { TopBar } from './components/TopBar.js';
import { WaterfallPane, type TraceEntry } from './components/WaterfallPane.js';

function createId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function formatTime(iso?: string): string {
  const date = iso ? new Date(iso) : new Date();
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export interface WorkbenchViewProps {
  routeSessionId?: string;
}

export function WorkbenchView({ routeSessionId }: WorkbenchViewProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const { data: config, isLoading, error } = useQuery({
    queryKey: ['agam-config'],
    queryFn: fetchConfig,
  });

  const sessionsQuery = useQuery({
    queryKey: ['agam-sessions'],
    queryFn: fetchSessions,
  });

  const [sessionId, setSessionId] = useState(() => routeSessionId ?? createId());

  const workspaceFilesQuery = useQuery({
    queryKey: ['workspace-files', sessionId],
    queryFn: () => fetchWorkspaceFiles(sessionId),
  });
  const [showSessions, setShowSessions] = useState(true);
  const [showInspector, setShowInspector] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>('local');
  const [sessionLockedToLocal, setSessionLockedToLocal] = useState(false);
  const [localProfile, setLocalProfile] = useState('');
  const [cloudProfile, setCloudProfile] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [maxSteps, setMaxSteps] = useState(12);
  const [maxCostUsd, setMaxCostUsd] = useState(0.5);

  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [traces, setTraces] = useState<TraceEntry[]>([]);
  const [totalTokens, setTotalTokens] = useState(0);
  const [externalBytesSent, setExternalBytesSent] = useState(0);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalInfo | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const activeRunIdRef = useRef<string>('');

  useEffect(() => {
    if (!config) return;
    setLocalProfile((prev) => prev || config.defaultLocalProfile);
    setCloudProfile((prev) => prev || config.defaultCloudProfile || '');
    setMaxSteps(config.defaultBudget.maxSteps);
    setMaxCostUsd(config.defaultBudget.maxCostUsd);
    if (!routeSessionId) {
      setPrivacyMode(config.defaultPrivacyMode);
    }
  }, [config, routeSessionId]);

  // Hydrate persisted session & waterfall trace when opening `/sessions/$sessionId`
  useEffect(() => {
    if (!routeSessionId) return;
    let cancelled = false;
    setSessionId(routeSessionId);
    setErrorMessage(null);

    fetchSessionTrace(routeSessionId)
      .then((data) => {
        if (cancelled) return;
        setPrivacyMode(data.session.privacyMode);
        setSessionLockedToLocal(data.session.privacyMode === 'local');
        setExternalBytesSent(data.session.externalBytesSent);
        setTotalTokens(data.session.totalTokens);
        setMessages(data.messages);
        setTraces(
          data.events.map((ev) => ({
            id: `db_${ev.id}`,
            timestamp: formatTime(ev.createdAt),
            event: ev.event,
          })),
        );
        if (data.pendingRun) {
          activeRunIdRef.current = data.pendingRun.runId;
          setPendingApproval({
            runId: data.pendingRun.runId,
            step: data.pendingRun.approval.step,
            callId: data.pendingRun.approval.callId,
            server: data.pendingRun.approval.server,
            name: data.pendingRun.approval.name,
            args: data.pendingRun.approval.args,
            mrtr: data.pendingRun.approval.mrtr,
          });
        } else {
          setPendingApproval(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMessage(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [routeSessionId]);

  const handleNewSession = () => {
    abortRef.current?.abort();
    const nextId = createId();
    setSessionId(nextId);
    setMessages([]);
    setTraces([]);
    setTotalTokens(0);
    setExternalBytesSent(0);
    setPendingApproval(null);
    setErrorMessage(null);
    setSessionLockedToLocal(false);
    if (config) setPrivacyMode(config.defaultPrivacyMode);
    void navigate({ to: '/' });
  };

  const handleSelectSession = (id: string) => {
    if (isStreaming) return;
    void navigate({ to: '/sessions/$sessionId', params: { sessionId: id } });
  };

  const handleDeleteSession = async (id: string) => {
    await deleteSession(id).catch(() => {});
    await queryClient.invalidateQueries({ queryKey: ['agam-sessions'] });
    if (id === sessionId) {
      handleNewSession();
    }
  };

  const handleUploadFiles = async (files: FileList | File[]) => {
    setErrorMessage(null);
    setIsUploading(true);
    try {
      for (const file of Array.from(files)) {
        await uploadWorkspaceFile(file, sessionId);
      }
      await queryClient.invalidateQueries({ queryKey: ['workspace-files', sessionId] });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsUploading(false);
    }
  };

  const handleDeleteFile = async (name: string) => {
    setErrorMessage(null);
    try {
      await deleteWorkspaceFile(name, sessionId);
      await queryClient.invalidateQueries({ queryKey: ['workspace-files', sessionId] });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const bindRuntimeEventHandler = (assistantId: string) => (event: RuntimeEvent) => {
    if (event.type === 'token_delta') {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId ? { ...m, content: m.content + event.text } : m,
        ),
      );
      return;
    }

    setTraces((prev) => [...prev, { id: createId(), timestamp: formatTime(), event }]);

    if (event.type === 'step_start') {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId ? { ...m, model: event.model, route: event.route } : m,
        ),
      );
    } else if (event.type === 'approval_required') {
      setPendingApproval({
        runId: activeRunIdRef.current,
        step: event.step,
        callId: event.callId,
        server: event.server,
        name: event.name,
        args: event.args,
        mrtr: event.mrtr,
      });
    } else if (event.type === 'run_end') {
      setTotalTokens(event.totalTokens);
      setExternalBytesSent(event.externalBytesSent);
      setPendingApproval(null);
    }
  };

  const handleSend = async (prompt: string) => {
    setErrorMessage(null);
    setIsStreaming(true);

    if (privacyMode === 'local') {
      setSessionLockedToLocal(true);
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
        budget: { maxSteps, maxCostUsd },
        localProviderOverride: override,
        signal: controller.signal,
        onRunMeta: ({ runId }) => {
          activeRunIdRef.current = runId;
        },
        onEvent: bindRuntimeEventHandler(assistantId),
        onError: (msg) => setErrorMessage(msg),
      });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
      void queryClient.invalidateQueries({ queryKey: ['agam-sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['workspace-files', sessionId] });
    }
  };

  const handleApprove = async (approved: boolean) => {
    if (!pendingApproval) return;
    const current = pendingApproval;
    setPendingApproval(null);
    setErrorMessage(null);
    setIsStreaming(true);

    const assistantId = createId();
    setMessages((prev) => [...prev, { id: assistantId, role: 'assistant', content: '' }]);

    const controller = new AbortController();
    abortRef.current = controller;

    // For MRTR confirmation prompts, pass a standard accepted boolean response when approved
    let inputResponses: Record<string, unknown> | undefined;
    if (current.mrtr) {
      inputResponses = Object.fromEntries(
        Object.keys(current.mrtr.inputRequests).map((key) => [
          key,
          approved ? { action: 'accept', content: { confirm: true } } : { action: 'decline' },
        ]),
      );
    }

    try {
      await approveToolRun({
        runId: current.runId,
        callId: current.callId,
        approved,
        inputResponses,
        signal: controller.signal,
        onRunMeta: ({ runId }) => {
          activeRunIdRef.current = runId;
        },
        onEvent: bindRuntimeEventHandler(assistantId),
        onError: (msg) => setErrorMessage(msg),
      });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
      void queryClient.invalidateQueries({ queryKey: ['agam-sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['workspace-files', sessionId] });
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

  const activeModelLabel =
    privacyMode === 'cloud'
      ? config.cloudProfiles[cloudProfile]?.model ||
        config.cloudProfiles[cloudProfile]?.label ||
        ''
      : customModel.trim() ||
        config.localProfiles[localProfile]?.model ||
        config.localProfiles[localProfile]?.label ||
        '';

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-page)] text-[var(--text-primary)]">
      <TopBar
        privacyMode={privacyMode}
        activeModelLabel={activeModelLabel}
        externalBytesSent={externalBytesSent}
        showSessions={showSessions}
        showInspector={showInspector}
        traceCount={traces.length}
        isStreaming={isStreaming}
        onToggleSessions={() => setShowSessions((v) => !v)}
        onToggleInspector={() => setShowInspector((v) => !v)}
        onOpenSettings={() => setSettingsOpen(true)}
        onNewSession={handleNewSession}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row">
        {showSessions && (
          <SessionsSidebar
            sessions={sessionsQuery.data ?? []}
            activeSessionId={sessionId}
            isStreaming={isStreaming}
            onSelectSession={handleSelectSession}
            onDeleteSession={handleDeleteSession}
            onNewSession={handleNewSession}
          />
        )}
        <ChatPane
          messages={messages}
          workspaceFiles={workspaceFilesQuery.data ?? []}
          pendingApproval={pendingApproval}
          isStreaming={isStreaming}
          isUploading={isUploading}
          errorMessage={errorMessage}
          onSend={handleSend}
          onAbort={() => abortRef.current?.abort()}
          onUploadFiles={handleUploadFiles}
          onDeleteFile={handleDeleteFile}
          onApprove={handleApprove}
        />
        {showInspector && (
          <WaterfallPane
            entries={traces}
            totalTokens={totalTokens}
            externalBytesSent={externalBytesSent}
            isStreaming={isStreaming}
            onClose={() => setShowInspector(false)}
          />
        )}
      </div>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={config}
        privacyMode={privacyMode}
        sessionLockedToLocal={sessionLockedToLocal}
        externalBytesSent={externalBytesSent}
        localProfile={localProfile}
        cloudProfile={cloudProfile}
        customBaseUrl={customBaseUrl}
        customModel={customModel}
        maxSteps={maxSteps}
        maxCostUsd={maxCostUsd}
        isStreaming={isStreaming}
        onPrivacyModeChange={setPrivacyMode}
        onLocalProfileChange={setLocalProfile}
        onCloudProfileChange={setCloudProfile}
        onCustomBaseUrlChange={setCustomBaseUrl}
        onCustomModelChange={setCustomModel}
        onMaxStepsChange={setMaxSteps}
        onMaxCostUsdChange={setMaxCostUsd}
      />
    </div>
  );
}
