import type {
  LocalProviderConfig,
  McpServerRuntimeStatus,
  MrtrElicitationPayload,
  PrivacyMode,
  RunBudget,
  RuntimeEvent,
} from '@agam/shared';

export interface PublicLocalProfile {
  id: string;
  label: string;
  preset: LocalProviderConfig['preset'];
  baseUrl: string;
  apiMode: LocalProviderConfig['apiMode'];
  model: string;
}

export interface PublicCloudProfile {
  id: string;
  label: string;
  enabled: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyEnvVar: string;
  hasApiKey: boolean;
}

export interface PublicAgamConfig {
  defaultPrivacyMode: PrivacyMode;
  defaultLocalProfile: string;
  defaultCloudProfile?: string;
  localProfiles: Record<string, PublicLocalProfile>;
  cloudProfiles: Record<string, PublicCloudProfile>;
  defaultBudget: RunBudget;
}

export interface LocalModelsResponse {
  baseUrl: string;
  models: string[];
  error?: string;
}

export interface SessionListItem {
  id: string;
  title: string;
  privacyMode: PrivacyMode;
  messageCount: number;
  externalBytesSent: number;
  hasPendingApproval: boolean;
  pendingRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PendingApprovalInfo {
  runId: string;
  step: number;
  callId: string;
  server: string;
  name: string;
  args: unknown;
  mrtr?: MrtrElicitationPayload;
}

export interface SessionTraceResponse {
  session: {
    id: string;
    title: string;
    privacyMode: PrivacyMode;
    externalBytesSent: number;
    totalTokens: number;
    createdAt: string;
    updatedAt: string;
  };
  messages: Array<{ id: string; role: 'user' | 'assistant'; content: string }>;
  events: Array<{
    id: number;
    runId: string;
    sessionId: string;
    event: RuntimeEvent;
    createdAt: string;
  }>;
  pendingRun: {
    runId: string;
    approval: {
      step: number;
      callId: string;
      server: string;
      name: string;
      args: unknown;
      mrtr?: MrtrElicitationPayload;
    };
  } | null;
}

export interface WorkspaceFileInfo {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
}

export async function fetchConfig(): Promise<PublicAgamConfig> {
  const res = await fetch('/api/config');
  if (!res.ok) {
    throw new Error(`Failed to load Agam config (${res.status})`);
  }
  return (await res.json()) as PublicAgamConfig;
}

export async function fetchLocalModels(
  profile?: string,
  baseUrl?: string,
): Promise<LocalModelsResponse> {
  const qs = new URLSearchParams();
  if (profile) qs.set('profile', profile);
  if (baseUrl?.trim()) qs.set('baseUrl', baseUrl.trim());
  const res = await fetch(`/api/models/local?${qs.toString()}`);
  const body = (await res.json().catch(() => null)) as
    | (LocalModelsResponse & { error?: string })
    | null;
  if (!res.ok) {
    return {
      baseUrl: baseUrl ?? '',
      models: [],
      error: body?.error ?? `Model discovery failed (${res.status})`,
    };
  }
  return body ?? { baseUrl: baseUrl ?? '', models: [] };
}

export async function fetchMcpServers(
  privacyMode: PrivacyMode,
): Promise<McpServerRuntimeStatus[]> {
  const res = await fetch(`/api/mcp/servers?privacyMode=${encodeURIComponent(privacyMode)}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { servers?: McpServerRuntimeStatus[] };
  return data.servers ?? [];
}

export async function fetchSessions(): Promise<SessionListItem[]> {
  const res = await fetch('/api/sessions');
  if (!res.ok) return [];
  const data = (await res.json()) as { sessions?: SessionListItem[] };
  return data.sessions ?? [];
}

export async function fetchSessionTrace(sessionId: string): Promise<SessionTraceResponse> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/traces`);
  if (!res.ok) {
    throw new Error(`Session not found (${res.status})`);
  }
  return (await res.json()) as SessionTraceResponse;
}

export async function deleteSession(sessionId: string): Promise<void> {
  await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export async function fetchWorkspaceFiles(sessionId: string): Promise<WorkspaceFileInfo[]> {
  const res = await fetch(`/api/workspace/files?sessionId=${encodeURIComponent(sessionId)}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { files?: WorkspaceFileInfo[] };
  return data.files ?? [];
}

export async function uploadWorkspaceFile(
  file: File,
  sessionId: string,
): Promise<{ name: string; sizeBytes: number }> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`/api/workspace/upload?sessionId=${encodeURIComponent(sessionId)}`, {
    method: 'POST',
    body: form,
  });
  const body = (await res.json().catch(() => null)) as
    | { file?: { name: string; sizeBytes: number }; error?: string }
    | null;
  if (!res.ok || !body?.file) {
    throw new Error(body?.error ?? `Upload failed (${res.status})`);
  }
  return body.file;
}

export async function deleteWorkspaceFile(name: string, sessionId: string): Promise<void> {
  const res = await fetch(
    `/api/workspace/files/${encodeURIComponent(name)}?sessionId=${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Failed to remove file (${res.status})`);
  }
}

interface SseCallbacks {
  onRunMeta?: (meta: { runId: string; sessionId: string }) => void;
  onEvent: (event: RuntimeEvent) => void;
  onError: (message: string) => void;
}

async function consumeSseResponse(res: Response, callbacks: SseCallbacks): Promise<void> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    callbacks.onError(body?.error ?? `Server error (${res.status})`);
    return;
  }

  if (!res.body) {
    callbacks.onError('Server returned an empty response stream.');
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (block: string) => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const rawData = dataLines.join('\n');
    if (!rawData) return;

    if (eventName === 'run_meta') {
      callbacks.onRunMeta?.(JSON.parse(rawData) as { runId: string; sessionId: string });
    } else if (eventName === 'error') {
      const parsed = JSON.parse(rawData) as { message?: string };
      callbacks.onError(parsed.message ?? 'Unknown runtime error');
    } else if (eventName === 'runtime') {
      callbacks.onEvent(JSON.parse(rawData) as RuntimeEvent);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        if (block.trim()) dispatchBlock(block);
      }
    }
    if (buffer.trim()) {
      dispatchBlock(buffer);
    }
  } finally {
    reader.releaseLock();
  }
}

export interface StreamRunParams extends SseCallbacks {
  sessionId: string;
  prompt: string;
  privacyMode: PrivacyMode;
  localProfile?: string;
  cloudProfile?: string;
  budget?: Partial<RunBudget>;
  localProviderOverride?: {
    baseUrl?: string;
    model?: string;
  };
  signal?: AbortSignal;
}

export async function streamRun(params: StreamRunParams): Promise<void> {
  const res = await fetch('/api/runs/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      sessionId: params.sessionId,
      prompt: params.prompt,
      privacyMode: params.privacyMode,
      localProfile: params.localProfile,
      cloudProfile: params.cloudProfile,
      budget: params.budget,
      localProviderOverride: params.localProviderOverride,
    }),
  });

  await consumeSseResponse(res, params);
}

export interface ApproveRunParams extends SseCallbacks {
  runId: string;
  callId: string;
  approved: boolean;
  reason?: string;
  inputResponses?: Record<string, unknown>;
  signal?: AbortSignal;
}

export async function approveToolRun(params: ApproveRunParams): Promise<void> {
  const res = await fetch(`/api/runs/${encodeURIComponent(params.runId)}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      callId: params.callId,
      approved: params.approved,
      reason: params.reason,
      inputResponses: params.inputResponses,
    }),
  });

  await consumeSseResponse(res, params);
}
