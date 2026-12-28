import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentRunState, PendingApproval } from '@agam/runtime';
import type {
  LocalProviderConfig,
  PrivacyMode,
  RunBudget,
  RuntimeEvent,
} from '@agam/shared';

export interface SessionRecord {
  id: string;
  title: string;
  privacyMode: PrivacyMode;
  state: AgentRunState;
  externalBytesSent: number;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSummary {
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

export type RunStatus = 'running' | 'awaiting_approval' | 'completed' | 'failed';

export interface RunRecord {
  id: string;
  sessionId: string;
  status: RunStatus;
  localProfile?: string;
  cloudProfile?: string;
  localProviderOverride?: Partial<LocalProviderConfig>;
  budget: RunBudget;
  pendingApproval?: PendingApproval;
  createdAt: string;
  updatedAt: string;
}

export interface StoredTraceEvent {
  id: number;
  runId: string;
  sessionId: string;
  event: RuntimeEvent;
  createdAt: string;
}

/**
 * Lightweight SQLite persistence layer built on Node 24's native `node:sqlite`.
 * Stores sessions, durable HITL/MRTR pause checkpoints, and replayable execution traces.
 */
export class AgamDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        privacy_mode TEXT NOT NULL,
        state_json TEXT NOT NULL,
        external_bytes_sent INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        local_profile TEXT,
        cloud_profile TEXT,
        override_json TEXT,
        budget_json TEXT NOT NULL,
        pending_approval_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_run_events_session ON run_events(session_id, id);
      CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, created_at);
    `);
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, title, privacy_mode, state_json, external_bytes_sent, created_at, updated_at
         FROM sessions WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          title: string;
          privacy_mode: PrivacyMode;
          state_json: string;
          external_bytes_sent: number;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return undefined;
    return {
      id: row.id,
      title: row.title,
      privacyMode: row.privacy_mode,
      state: JSON.parse(row.state_json) as AgentRunState,
      externalBytesSent: row.external_bytes_sent,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsertSession(session: {
    id: string;
    title: string;
    privacyMode: PrivacyMode;
    state: AgentRunState;
    externalBytesSent: number;
  }): SessionRecord {
    const now = new Date().toISOString();
    const existing = this.getSession(session.id);
    const createdAt = existing?.createdAt ?? now;

    this.db
      .prepare(
        `INSERT INTO sessions (id, title, privacy_mode, state_json, external_bytes_sent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           privacy_mode = excluded.privacy_mode,
           state_json = excluded.state_json,
           external_bytes_sent = excluded.external_bytes_sent,
           updated_at = excluded.updated_at`,
      )
      .run(
        session.id,
        session.title,
        session.privacyMode,
        JSON.stringify(session.state),
        session.externalBytesSent,
        createdAt,
        now,
      );

    return {
      ...session,
      createdAt,
      updatedAt: now,
    };
  }

  listSessions(limit = 50): SessionSummary[] {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.title, s.privacy_mode, s.state_json, s.external_bytes_sent, s.created_at, s.updated_at,
                (SELECT r.id FROM runs r WHERE r.session_id = s.id AND r.status = 'awaiting_approval'
                 ORDER BY r.created_at DESC LIMIT 1) AS pending_run_id
         FROM sessions s
         ORDER BY s.updated_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      title: string;
      privacy_mode: PrivacyMode;
      state_json: string;
      external_bytes_sent: number;
      created_at: string;
      updated_at: string;
      pending_run_id: string | null;
    }>;

    return rows.map((row) => {
      const state = JSON.parse(row.state_json) as AgentRunState;
      const visibleMessages = state.messages.filter(
        (m) => m.role === 'user' || (m.role === 'assistant' && m.content.trim().length > 0),
      );
      return {
        id: row.id,
        title: row.title,
        privacyMode: row.privacy_mode,
        messageCount: visibleMessages.length,
        externalBytesSent: row.external_bytes_sent,
        hasPendingApproval: Boolean(row.pending_run_id && state.pendingApproval),
        pendingRunId: row.pending_run_id ?? undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  createRun(run: {
    id: string;
    sessionId: string;
    status: RunStatus;
    localProfile?: string;
    cloudProfile?: string;
    localProviderOverride?: Partial<LocalProviderConfig>;
    budget: RunBudget;
  }): RunRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (id, session_id, status, local_profile, cloud_profile, override_json, budget_json, pending_approval_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        run.id,
        run.sessionId,
        run.status,
        run.localProfile ?? null,
        run.cloudProfile ?? null,
        run.localProviderOverride ? JSON.stringify(run.localProviderOverride) : null,
        JSON.stringify(run.budget),
        now,
        now,
      );

    return {
      ...run,
      createdAt: now,
      updatedAt: now,
    };
  }

  getRun(id: string): RunRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, session_id, status, local_profile, cloud_profile, override_json, budget_json, pending_approval_json, created_at, updated_at
         FROM runs WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          session_id: string;
          status: RunStatus;
          local_profile: string | null;
          cloud_profile: string | null;
          override_json: string | null;
          budget_json: string;
          pending_approval_json: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return undefined;
    return {
      id: row.id,
      sessionId: row.session_id,
      status: row.status,
      localProfile: row.local_profile ?? undefined,
      cloudProfile: row.cloud_profile ?? undefined,
      localProviderOverride: row.override_json
        ? (JSON.parse(row.override_json) as Partial<LocalProviderConfig>)
        : undefined,
      budget: JSON.parse(row.budget_json) as RunBudget,
      pendingApproval: row.pending_approval_json
        ? (JSON.parse(row.pending_approval_json) as PendingApproval)
        : undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getLatestPendingRunForSession(sessionId: string): RunRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id FROM runs WHERE session_id = ? AND status = 'awaiting_approval'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as { id: string } | undefined;
    return row ? this.getRun(row.id) : undefined;
  }

  updateRunStatus(id: string, status: RunStatus, pendingApproval?: PendingApproval): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE runs SET status = ?, pending_approval_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        status,
        pendingApproval ? JSON.stringify(pendingApproval) : null,
        now,
        id,
      );
  }

  appendEvent(runId: string, sessionId: string, event: RuntimeEvent): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO run_events (run_id, session_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, sessionId, event.type, JSON.stringify(event), now);
  }

  listSessionEvents(sessionId: string): StoredTraceEvent[] {
    const rows = this.db
      .prepare(
        `SELECT id, run_id, session_id, payload_json, created_at
         FROM run_events
         WHERE session_id = ?
         ORDER BY id ASC`,
      )
      .all(sessionId) as Array<{
      id: number;
      run_id: string;
      session_id: string;
      payload_json: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      sessionId: row.session_id,
      event: JSON.parse(row.payload_json) as RuntimeEvent,
      createdAt: row.created_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
