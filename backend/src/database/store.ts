import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const initialSchema = `
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, directory TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_opened_at TEXT, is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)));
CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, integration_type TEXT NOT NULL, detection_state TEXT NOT NULL, connection_status TEXT NOT NULL, support_level TEXT NOT NULL, executable_path TEXT, capabilities TEXT NOT NULL, available INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, project_id TEXT REFERENCES projects(id) ON DELETE SET NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL, assigned_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL, timestamp TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS supervisor_settings (id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspace_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_sessions_agent_status ON agent_sessions(agent_id, status);
INSERT OR IGNORE INTO supervisor_settings (id, provider, endpoint, model) VALUES (1, 'ollama', 'http://127.0.0.1:11434', 'gemma3:1b');
`;

interface Migration { version: number; apply(database: Database): void; }
const migrations: Migration[] = [
  { version: 1, apply: (database) => database.run(initialSchema) },
  {
    version: 2,
    apply: (database) => {
      const columns = database.exec('PRAGMA table_info(agents)').flatMap((result) => result.values.map((column) => String(column[1])));
      if (!columns.includes('command')) database.run('ALTER TABLE agents ADD COLUMN command TEXT');
      const multipleActive = database.exec('SELECT id FROM projects WHERE is_active = 1 ORDER BY last_opened_at DESC, created_at DESC');
      const activeIds = multipleActive.flatMap((result) => result.values.map((row) => row[0] as string));
      for (const id of activeIds.slice(1)) database.run('UPDATE projects SET is_active = 0 WHERE id = ?', [id]);
      database.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_single_active ON projects(is_active) WHERE is_active = 1');
    },
  },
  {
    version: 3,
    apply: (database) => {
      database.run(`CREATE TABLE IF NOT EXISTS agent_installations (agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE, executable_path TEXT, version TEXT, detected_at TEXT NOT NULL, supported INTEGER NOT NULL DEFAULT 0);`);
      database.run(`CREATE TABLE IF NOT EXISTS agent_processes (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, pid INTEGER, endpoint TEXT, status TEXT NOT NULL, started_at TEXT, stopped_at TEXT, last_error TEXT);`);
      database.run(`CREATE TABLE IF NOT EXISTS opencode_sessions (id TEXT PRIMARY KEY, open_code_session_id TEXT NOT NULL UNIQUE, agent_id TEXT NOT NULL REFERENCES agents(id), project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, directory TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, last_output TEXT NOT NULL DEFAULT '');`);
      database.run('CREATE INDEX IF NOT EXISTS idx_opencode_sessions_project_status ON opencode_sessions(project_id, status)');
      database.run('CREATE INDEX IF NOT EXISTS idx_opencode_sessions_task ON opencode_sessions(task_id)');
    },
  },
  {
    version: 4,
    apply: (database) => {
      const taskColumns = database.exec('PRAGMA table_info(tasks)').flatMap((result) => result.values.map((column) => String(column[1])));
      const additions: Array<[string, string]> = [
        ['session_id', 'TEXT'], ['dependencies', "TEXT NOT NULL DEFAULT '[]'"], ['priority', 'INTEGER NOT NULL DEFAULT 0'],
        ['execution_mode', "TEXT NOT NULL DEFAULT 'sequential'"], ['started_at', 'TEXT'], ['completed_at', 'TEXT'],
        ['error', 'TEXT'], ['result_summary', 'TEXT'], ['workspace_ref', 'TEXT'], ['idempotency_key', 'TEXT'],
      ];
      for (const [name, definition] of additions) if (!taskColumns.includes(name)) database.run(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`);
      database.run(`
        CREATE TABLE IF NOT EXISTS agent_capabilities (agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, capability TEXT NOT NULL, supported INTEGER NOT NULL DEFAULT 1, details TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(agent_id, capability));
        CREATE TABLE IF NOT EXISTS task_dependencies (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY(task_id, depends_on_task_id), CHECK(task_id <> depends_on_task_id));
        CREATE TABLE IF NOT EXISTS task_assignments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, session_id TEXT, status TEXT NOT NULL, assigned_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS collaboration_messages (id TEXT PRIMARY KEY, source_agent_id TEXT, destination_agent_id TEXT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, timestamp TEXT NOT NULL, type TEXT NOT NULL, summary TEXT NOT NULL, artifact_references TEXT NOT NULL DEFAULT '[]', correlation_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS workspace_associations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, workspace_ref TEXT NOT NULL, strategy TEXT NOT NULL, created_at TEXT NOT NULL, released_at TEXT);
        CREATE TABLE IF NOT EXISTS change_records (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, agent_id TEXT, path TEXT NOT NULL, change_type TEXT NOT NULL, source TEXT NOT NULL, detected_at TEXT NOT NULL, summary TEXT);
        CREATE TABLE IF NOT EXISTS conflict_records (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, path TEXT, kind TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT);
        CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(status, priority DESC, created_at ASC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idempotency_key ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_task_dependencies_dep ON task_dependencies(depends_on_task_id);
        CREATE INDEX IF NOT EXISTS idx_assignments_task_status ON task_assignments(task_id, status);
        CREATE INDEX IF NOT EXISTS idx_collaboration_project_time ON collaboration_messages(project_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_changes_project_time ON change_records(project_id, detected_at DESC);
        CREATE INDEX IF NOT EXISTS idx_conflicts_project_status ON conflict_records(project_id, resolved_at, created_at DESC);
      `);
    },
  },
  {
    version: 5,
    apply: (database) => database.run(`
      CREATE TABLE IF NOT EXISTS codex_sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, directory TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, last_error TEXT);
      CREATE INDEX IF NOT EXISTS idx_codex_sessions_project_status ON codex_sessions(project_id,status);
      CREATE INDEX IF NOT EXISTS idx_agent_processes_agent_status ON agent_processes(agent_id,status);
    `),
  },
  {
    version: 6,
    apply: (database) => database.run(`
      CREATE TABLE IF NOT EXISTS worktree_metadata (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE, agent_id TEXT NOT NULL REFERENCES agents(id), repository TEXT NOT NULL, directory TEXT NOT NULL UNIQUE, branch TEXT NOT NULL UNIQUE, status TEXT NOT NULL, created_at TEXT NOT NULL, last_inspected_at TEXT);
      CREATE INDEX IF NOT EXISTS idx_worktrees_project ON worktree_metadata(project_id,status);
    `),
  },
  {
    version: 7,
    apply: (database) => {
      const columns = database.exec('PRAGMA table_info(agent_processes)').flatMap((result) => result.values.map((column) => String(column[1])));
      if (!columns.includes('identity')) database.run('ALTER TABLE agent_processes ADD COLUMN identity TEXT');
    },
  },
  {
    version: 8,
    apply: (database) => database.run(`
      CREATE TABLE IF NOT EXISTS supervisor_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, objective TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, plan TEXT NOT NULL DEFAULT '[]', plan_source TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT);
      CREATE TABLE IF NOT EXISTS supervisor_run_tasks (run_id TEXT NOT NULL REFERENCES supervisor_runs(id) ON DELETE CASCADE, plan_index INTEGER NOT NULL, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, review_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, PRIMARY KEY(run_id,plan_index));
      CREATE TABLE IF NOT EXISTS supervisor_decisions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES supervisor_runs(id) ON DELETE CASCADE, action TEXT NOT NULL, accepted INTEGER NOT NULL, summary TEXT NOT NULL, timestamp TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_supervisor_runs_project ON supervisor_runs(project_id,created_at DESC);
    `),
  },
  {
    version: 9,
    apply: (database) => {
      const columns = database.exec('PRAGMA table_info(supervisor_runs)').flatMap((result) => result.values.map((column) => String(column[1])));
      for (const [name, definition] of [
        ['report', 'TEXT'], ['counters', "TEXT NOT NULL DEFAULT '{}'"], ['checkpoint', "TEXT NOT NULL DEFAULT '{}'"],
        ['emergency_stop', 'INTEGER NOT NULL DEFAULT 0'],
      ] as Array<[string, string]>) if (!columns.includes(name)) database.run(`ALTER TABLE supervisor_runs ADD COLUMN ${name} ${definition}`);
      database.run(`
        CREATE TABLE IF NOT EXISTS supervisor_test_results (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES supervisor_runs(id) ON DELETE CASCADE, task_id TEXT, project_id TEXT NOT NULL, command TEXT NOT NULL, passed INTEGER NOT NULL, skipped INTEGER NOT NULL DEFAULT 0, exit_code INTEGER, output TEXT NOT NULL DEFAULT '', duration_ms INTEGER NOT NULL DEFAULT 0, timestamp TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS supervisor_reviews (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES supervisor_runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL, reviewer_agent_id TEXT NOT NULL, verdict TEXT NOT NULL, findings TEXT NOT NULL DEFAULT '[]', timestamp TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_supervisor_tests_run ON supervisor_test_results(run_id,timestamp);
        CREATE INDEX IF NOT EXISTS idx_supervisor_reviews_run ON supervisor_reviews(run_id,timestamp);
      `);
    },
  },
  {
    version: 10,
    apply: (database) => {
      const addColumns = (table: string, definitions: Array<[string, string]>) => {
        const columns = database.exec(`PRAGMA table_info(${table})`).flatMap((result) => result.values.map((column) => String(column[1])));
        for (const [name, definition] of definitions) if (!columns.includes(name)) database.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      };
      addColumns('supervisor_runs', [
        ['collaboration_policy', "TEXT NOT NULL DEFAULT 'ALL_AVAILABLE'"],
        ['max_concurrency', 'INTEGER NOT NULL DEFAULT 2'],
        ['selected_agent_id', 'TEXT'], ['eligible_agents', "TEXT NOT NULL DEFAULT '[]'"],
        ['excluded_agents', "TEXT NOT NULL DEFAULT '[]'"],
      ]);
      addColumns('tasks', [['coordination_group', 'TEXT'], ['group_concurrency', 'INTEGER']]);
      database.run('CREATE INDEX IF NOT EXISTS idx_tasks_coordination_group ON tasks(coordination_group,status)');
    },
  },
];

type SqlValue = string | number | null | Uint8Array;

export class SqliteStore {
  private db!: Database;
  private SQL!: SqlJsStatic;
  private pendingSave: Promise<void> = Promise.resolve();
  private lockPath = '';
  private lockOwned = false;
  private constructor(private readonly filePath: string) {}

  static async open(filePath: string): Promise<SqliteStore> {
    const store = new SqliteStore(filePath);
    store.SQL = await initSqlJs();
    await mkdir(path.dirname(filePath), { recursive: true });
    store.lockPath = `${filePath}.writer-lock`;
    await store.acquireWriterLock();
    try {
      store.db = new store.SQL.Database(new Uint8Array(await readFile(filePath)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        await store.releaseWriterLock();
        throw new Error('Database file is unreadable or corrupt', { cause: error });
      }
      store.db = new store.SQL.Database();
    }
    store.db.run('PRAGMA foreign_keys = ON');
    store.db.run('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    const applied = store.db.exec('SELECT MAX(version) FROM schema_migrations')[0]?.values[0]?.[0];
    let currentVersion = typeof applied === 'number' ? applied : 0;
    for (const migration of migrations) {
      if (migration.version <= currentVersion) continue;
      store.db.run('BEGIN');
      try {
        migration.apply(store.db);
        store.db.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [migration.version, new Date().toISOString()]);
        store.db.run('COMMIT');
        currentVersion = migration.version;
      } catch (error) {
        store.db.run('ROLLBACK');
        store.db.close();
        await store.releaseWriterLock();
        throw error;
      }
    }
    try {
      await store.save();
      return store;
    } catch (error) {
      store.db.close();
      await store.releaseWriterLock();
      throw error;
    }
  }

  private async acquireWriterLock(): Promise<void> {
    const owner = JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(this.lockPath, 'wx', 0o600);
        await handle.writeFile(owner, 'utf8');
        await handle.sync();
        await handle.close();
        this.lockOwned = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let existingPid: number | null = null;
        try {
          const metadata = JSON.parse(await readFile(this.lockPath, 'utf8')) as { pid?: unknown };
          if (Number.isSafeInteger(metadata.pid) && Number(metadata.pid) > 0) existingPid = Number(metadata.pid);
        } catch { /* An unreadable lock is treated as owned and is never removed. */ }
        if (existingPid === null || isProcessAlive(existingPid)) {
          throw new Error(`Database is already owned by another DualForge writer (lock: ${this.lockPath})`);
        }
        await unlink(this.lockPath).catch((unlinkError) => {
          if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
        });
      }
    }
    throw new Error(`Could not acquire database writer lock: ${this.lockPath}`);
  }

  private async releaseWriterLock(): Promise<void> {
    if (!this.lockOwned) return;
    this.lockOwned = false;
    try {
      const metadata = JSON.parse(await readFile(this.lockPath, 'utf8')) as { pid?: number };
      if (metadata.pid === process.pid) await unlink(this.lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  all<T>(sql: string, params: unknown[] = []): T[] {
    const statement = this.db.prepare(sql);
    try {
      statement.bind(params as SqlValue[]);
      const rows: T[] = [];
      while (statement.step()) rows.push(statement.getAsObject() as T);
      return rows;
    } finally { statement.free(); }
  }

  async run(sql: string, params: unknown[] = []): Promise<number> {
    this.db.run(sql, params as SqlValue[]);
    const changes = this.db.getRowsModified();
    this.scheduleSave();
    await this.flush();
    return changes;
  }

  async transaction<T>(operation: (database: Database) => T): Promise<T> {
    this.db.run('BEGIN IMMEDIATE');
    try {
      const result = operation(this.db);
      this.db.run('COMMIT');
      this.scheduleSave();
      await this.flush();
      return result;
    } catch (error) {
      try { this.db.run('ROLLBACK'); } catch { /* The transaction already committed. */ }
      throw error;
    }
  }

  async flush(): Promise<void> { await this.pendingSave; }

  private scheduleSave(): void {
    this.pendingSave = this.pendingSave.then(() => this.save(), () => this.save());
  }

  async save(): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, Buffer.from(this.db.export()));
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    try {
      await this.flush();
      await this.save();
    } finally {
      this.db.close();
      await this.releaseWriterLock();
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
