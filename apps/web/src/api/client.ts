import type {
  LocalProviderConfig,
  McpServerRuntimeStatus,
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

export async function fetchConfig(): Promise<PublicAgamConfig> {
  const res = await fetch('/api/config');
  if (!res.ok) {
    throw new Error(`Failed to load Agam config (${res.status})`);
  }
  return (await res.json()) as PublicAgamConfig;
}

export interface LocalModelsResponse {
  baseUrl: string;
  models: string[];
  error?: string;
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

export async function deleteSession(sessionId: string): Promise<void> {
  await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export interface StreamRunParams {
  sessionId: string;
  prompt: string;
  privacyMode: PrivacyMode;
  localProfile?: string;
  cloudProfile?: string;
  localProviderOverride?: {
    baseUrl?: string;
    model?: string;
  };
  signal?: AbortSignal;
  onEvent: (event: RuntimeEvent) => void;
  onError: (message: string) => void;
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
      localProviderOverride: params.localProviderOverride,
    }),
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    params.onError(body?.error ?? `Server error (${res.status})`);
    return;
  }

  if (!res.body) {
    params.onError('Server returned an empty response stream.');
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

    if (eventName === 'error') {
      const parsed = JSON.parse(rawData) as { message?: string };
      params.onError(parsed.message ?? 'Unknown runtime error');
    } else if (eventName === 'runtime') {
      params.onEvent(JSON.parse(rawData) as RuntimeEvent);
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
