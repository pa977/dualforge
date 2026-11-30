import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteStore } from '../backend/src/database/store';
import initSqlJs from 'sql.js';
import { EventBus } from '../backend/src/events/event-bus';
import { TaskService } from '../backend/src/services/task-service';

async function temporaryDatabase() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dualforge-test-'));
  return { directory, file: path.join(directory, 'workspace.sqlite') };
}

describe('SQLite persistence and migrations', () => {
  it('enforces foreign keys and rolls back failed transactions', async () => {
    const location = await temporaryDatabase();
    const store = await SqliteStore.open(location.file);
    try {
      await expect(store.run("INSERT INTO tasks(id,project_id,title,description,status,created_at,updated_at) VALUES ('bad','missing','Bad','','pending','now','now')")).rejects.toThrow();
      await expect(store.transaction((database) => {
        database.run("INSERT INTO projects(id,name,directory,created_at) VALUES ('rollback','Rollback','/rollback','now')");
        throw new Error('rollback test');
      })).rejects.toThrow('rollback test');
      expect(store.all("SELECT id FROM projects WHERE id='rollback'")).toHaveLength(0);
    } finally { await store.close(); await rm(location.directory, { recursive: true, force: true }); }
  });

  it('rejects a corrupt file without overwriting it', async () => {
    const location = await temporaryDatabase();
    const { writeFile, readFile } = await import('node:fs/promises');
    await writeFile(location.file, 'corrupt fixture');
    await expect(SqliteStore.open(location.file)).rejects.toThrow();
    expect(await readFile(location.file, 'utf8')).toBe('corrupt fixture');
    await rm(location.directory, { recursive: true, force: true });
  });
  it('upgrades a legacy v1 store without losing data', async () => {
    const location = await temporaryDatabase();
    const SQL = await initSqlJs();
    const legacy = new SQL.Database();
    legacy.run(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, '2025-01-01T00:00:00.000Z');
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, directory TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_opened_at TEXT, is_active INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, integration_type TEXT NOT NULL, detection_state TEXT NOT NULL, connection_status TEXT NOT NULL, support_level TEXT NOT NULL, executable_path TEXT, capabilities TEXT NOT NULL, available INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE agent_sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, assigned_agent_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE events (id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL, timestamp TEXT NOT NULL);
      CREATE TABLE supervisor_settings (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL);
      CREATE TABLE workspace_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO projects VALUES ('legacy', 'Legacy', 'C:/legacy', '2025-01-01', NULL, 1);`);
    await (await import('node:fs/promises')).writeFile(location.file, Buffer.from(legacy.export()));
    legacy.close();
    const upgraded = await SqliteStore.open(location.file);
    expect(upgraded.all<{ name: string }>('SELECT name FROM projects WHERE id=?', ['legacy'])[0]?.name).toBe('Legacy');
    expect(upgraded.all<{ name: string }>('PRAGMA table_info(agents)').some((row) => row.name === 'command')).toBe(true);
    expect(upgraded.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version').map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await upgraded.close();
    await rm(location.directory, { recursive: true, force: true });
  });

  it('creates schema and persists project and events across reopen', async () => {
    const location = await temporaryDatabase();
    const first = await SqliteStore.open(location.file);
    const now = new Date().toISOString();
    first.run('INSERT INTO projects (id,name,directory,created_at,is_active) VALUES (?,?,?,?,0)', ['p1', 'Example', location.directory, now]);
    first.run('INSERT INTO events (id,type,payload,timestamp) VALUES (?,?,?,?)', ['e1', 'AGENT_DISCOVERED', '{"agentId":"mock-agent","name":"Mock Agent"}', now]);
    await first.close();
    const second = await SqliteStore.open(location.file);
    expect(second.all<{ name: string }>('SELECT name FROM projects WHERE id=?', ['p1'])[0]?.name).toBe('Example');
    expect(second.all<{ type: string }>('SELECT type FROM events WHERE id=?', ['e1'])[0]?.type).toBe('AGENT_DISCOVERED');
    expect(second.all('SELECT name FROM sqlite_master WHERE type="table" AND name="agent_sessions"')).toHaveLength(1);
    expect(second.all('SELECT name FROM sqlite_master WHERE type="table" AND name="opencode_sessions"')).toHaveLength(1);
    expect(second.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version').map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const migrationVersions = second.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
    expect(migrationVersions.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await second.close();
    await rm(location.directory, { recursive: true, force: true });
  });

  it('rejects a second writer and recovers a stale lock', async () => {
    const location = await temporaryDatabase();
    const first = await SqliteStore.open(location.file);
    await expect(SqliteStore.open(location.file)).rejects.toThrow('already owned');
    await first.close();
    const lockPath = `${location.file}.writer-lock`;
    const { writeFile } = await import('node:fs/promises');
    await writeFile(lockPath, JSON.stringify({ pid: 2147483647, acquiredAt: 'stale' }));
    const recovered = await SqliteStore.open(location.file);
    expect(recovered.all('SELECT version FROM schema_migrations')).toHaveLength(10);
    await recovered.close();
    await rm(location.directory, { recursive: true, force: true });
  });

  it('stores OpenCode session metadata and completes only the linked project task', async () => {
    const location = await temporaryDatabase();
    const store = await SqliteStore.open(location.file);
    const now = new Date().toISOString();
    await store.run('INSERT INTO projects (id,name,directory,created_at,is_active) VALUES (?,?,?,?,0)', ['p1', 'Example', location.directory, now]);
    await store.run('INSERT INTO agents (id,name,integration_type,detection_state,connection_status,support_level,capabilities,available,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', ['opencode', 'OpenCode', 'cli', 'detected', 'connected', 'supported', '[]', 1, now]);
    const eventTypes: string[] = [];
    const bus = new EventBus(async (event) => { eventTypes.push(event.type); await store.run('INSERT INTO events (id,type,payload,timestamp) VALUES (?,?,?,?)', [event.id, event.type, JSON.stringify(event.payload), event.timestamp]); }, () => undefined);
    const tasks = new TaskService(store, bus);
    const task = await tasks.create('p1', 'OpenCode task');
    await store.run('INSERT INTO opencode_sessions (id,open_code_session_id,agent_id,project_id,task_id,directory,status,started_at,last_output) VALUES (?,?,?,?,?,?,?,?,?)', ['local-session', 'ses_remote', 'opencode', 'p1', task.id, location.directory, 'running', now, 'streamed output']);
    await tasks.complete(task.id, 'p1', 'local-session', 'opencode');
    await store.run('UPDATE opencode_sessions SET status=?,ended_at=? WHERE id=?', ['completed', new Date().toISOString(), 'local-session']);
    expect(store.all<{ status: string; task_id: string; last_output: string }>('SELECT status,task_id,last_output FROM opencode_sessions WHERE id=?', ['local-session'])[0]).toMatchObject({ status: 'completed', task_id: task.id, last_output: 'streamed output' });
    expect(store.all<{ status: string }>('SELECT status FROM tasks WHERE id=?', [task.id])[0]?.status).toBe('completed');
    expect(eventTypes).toContain('TASK_COMPLETED');
    await store.close();
    await rm(location.directory, { recursive: true, force: true });
  });

  it('creates task records and emits lifecycle events', async () => {
    const location = await temporaryDatabase();
    const store = await SqliteStore.open(location.file);
    const now = new Date().toISOString();
    store.run('INSERT INTO projects (id,name,directory,created_at,is_active) VALUES (?,?,?,?,0)', ['p1', 'Example', location.directory, now]);
    const emitted: string[] = [];
    const bus = new EventBus(async (event) => { emitted.push(event.type); }, () => undefined);
    const tasks = new TaskService(store, bus);
    const task = await tasks.create('p1', 'Implement tests');
    await tasks.updateStatus(task.id, 'in_progress');
    expect(store.all<{ status: string }>('SELECT status FROM tasks WHERE id=?', [task.id])[0]?.status).toBe('in_progress');
    expect(emitted).toEqual(['TASK_CREATED', 'TASK_UPDATED']);
    await store.close();
    await rm(location.directory, { recursive: true, force: true });
  });
});
