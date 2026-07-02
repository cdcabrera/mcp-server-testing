import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Import the built service so we exercise the same code path users hit at runtime.
const { ScratchpadService } = await import(path.resolve(__dirname, '../dist/services/scratchpadService.js'));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-migration-e2e-'));
const dbPath = path.join(tmpDir, 'legacy.db');

function cleanup() {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

function seedLegacySchema(p: string) {
  // Build the pre-refactor schema: project_decisions with git_diff column,
  // matching FTS5 virtual table, and legacy triggers that reference new.git_diff.
  const db = new DatabaseSync(p);
  db.exec(`
    CREATE TABLE project_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT,
      title TEXT,
      description TEXT,
      source_tool TEXT,
      file_paths TEXT,
      git_diff TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      project_root TEXT
    );

    CREATE VIRTUAL TABLE project_decisions_fts USING fts5(
      id UNINDEXED, title, description, git_diff
    );

    CREATE TRIGGER project_decisions_ai AFTER INSERT ON project_decisions BEGIN
      INSERT INTO project_decisions_fts(id, title, description, git_diff)
      VALUES (new.id, new.title, new.description, new.git_diff);
    END;
    CREATE TRIGGER project_decisions_ad AFTER DELETE ON project_decisions BEGIN
      DELETE FROM project_decisions_fts WHERE id = old.id;
    END;
    CREATE TRIGGER project_decisions_au AFTER UPDATE ON project_decisions BEGIN
      DELETE FROM project_decisions_fts WHERE id = old.id;
      INSERT INTO project_decisions_fts(id, title, description, git_diff)
      VALUES (new.id, new.title, new.description, new.git_diff);
    END;
  `);

  // Three legacy decisions: one with a records://<hash> URI (the only shape the
  // migration can recover), one with raw diff text, and one with no diff at all.
  const ins = db.prepare(
    "INSERT INTO project_decisions (category, title, description, source_tool, file_paths, git_diff, project_root) VALUES (?,?,?,?,?,?,?)"
  );
  ins.run('architectural', 'Adopt records URI', 'rationale one', 'manual', 'src/a.ts', 'records://deadbeefcafef00d', '/proj');
  ins.run('refactor',     'Rename module',     'rationale two', 'manual', 'src/b.ts', 'diff --git a/b b/b\n@@ raw legacy diff @@', '/proj');
  ins.run('feature',      'Add widget',        'rationale three','manual', 'src/c.ts', null, '/proj');

  db.close();
}

async function run() {
  console.log('Starting Migration E2E test...');
  console.log('Temp DB:', dbPath);

  seedLegacySchema(dbPath);

  // --- BEFORE: confirm the seeded DB really has the legacy shape ---
  {
    const db = new DatabaseSync(dbPath);
    const cols = (db.prepare('PRAGMA table_info(project_decisions)').all() as any[]).map(c => c.name);
    assert.ok(cols.includes('git_diff'), 'pre-migration: git_diff column should exist');
    assert.ok(!cols.includes('snapshot_id'), 'pre-migration: snapshot_id should NOT yet exist');

    const ftsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name='project_decisions_fts'").get() as any).sql as string;
    assert.ok(/git_diff/.test(ftsSql), 'pre-migration: FTS5 schema should include git_diff column');

    const triggerSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='project_decisions_ai'").get() as any).sql as string;
    assert.ok(/new\.git_diff/.test(triggerSql), 'pre-migration: legacy AI trigger should reference new.git_diff');

    const cnt = (db.prepare('SELECT COUNT(*) c FROM project_decisions').get() as any).c;
    assert.strictEqual(cnt, 3, 'pre-migration: 3 seeded rows');
    db.close();
    console.log('Legacy schema verified (git_diff present, FTS and triggers reference it).');
  }

  // --- RUN MIGRATION: opening as master triggers initialize() ---
  const svc = new (ScratchpadService as any)(dbPath, 1024 * 1024 * 1024, true, 'migration-test');
  svc.close();
  console.log('ScratchpadService opened+closed; migration should have run.');

  // --- AFTER: assertions on the migrated schema and data ---
  const db = new DatabaseSync(dbPath);

  const cols = (db.prepare('PRAGMA table_info(project_decisions)').all() as any[]).map(c => c.name);
  assert.ok(!cols.includes('git_diff'), 'post-migration: git_diff column must be gone');
  assert.ok(cols.includes('snapshot_id'), 'post-migration: snapshot_id column must exist');
  assert.ok(cols.includes('project_id'), 'post-migration: project_id column must exist');
  console.log('Column migration verified:', cols.join(', '));

  // FTS rebuilt without git_diff
  const ftsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name='project_decisions_fts'").get() as any).sql as string;
  assert.ok(!/git_diff/.test(ftsSql), 'post-migration: FTS5 must NOT reference git_diff');
  assert.ok(/title/.test(ftsSql) && /description/.test(ftsSql), 'post-migration: FTS5 must still index title/description');
  console.log('FTS5 rebuild verified.');

  // Triggers rebuilt and no longer reference git_diff
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'project_decisions_%'").all() as any[];
  const triggerNames = triggers.map(t => t.name).sort();
  assert.deepStrictEqual(triggerNames, ['project_decisions_ad', 'project_decisions_ai', 'project_decisions_au'],
    'post-migration: all three triggers should exist');
  for (const t of triggers) {
    assert.ok(!/git_diff/.test(t.sql), `post-migration: trigger ${t.name} must not reference git_diff`);
  }
  console.log('Triggers verified.');

  // Row preservation
  const totalRows = (db.prepare('SELECT COUNT(*) c FROM project_decisions').get() as any).c;
  assert.strictEqual(totalRows, 3, 'post-migration: all 3 decision rows preserved');

  // FTS re-seeded for every row
  const ftsRows = (db.prepare('SELECT COUNT(*) c FROM project_decisions_fts').get() as any).c;
  assert.strictEqual(ftsRows, 3, 'post-migration: FTS re-seeded for all rows');

  // FTS MATCH still works
  const matched = db.prepare(
    "SELECT pd.id FROM project_decisions pd JOIN project_decisions_fts fts ON fts.id = pd.id WHERE project_decisions_fts MATCH ?"
  ).all('rationale') as any[];
  assert.ok(matched.length >= 1, 'post-migration: FTS MATCH should return at least one row');
  console.log('FTS re-seed + MATCH verified.');

  // Snapshot_id migration: only the records:// row should have been recovered
  const snapshots = db.prepare(
    "SELECT title, snapshot_id FROM project_decisions ORDER BY id"
  ).all() as any[];
  assert.strictEqual(snapshots[0].title, 'Adopt records URI');
  assert.strictEqual(snapshots[0].snapshot_id, 'deadbeefcafef00d',
    'post-migration: records://<hash> URI should be stripped into snapshot_id');
  assert.strictEqual(snapshots[1].snapshot_id, null,
    'post-migration: raw diff text must NOT produce a fabricated snapshot_id');
  assert.strictEqual(snapshots[2].snapshot_id, null,
    'post-migration: null git_diff must remain null snapshot_id');
  console.log('snapshot_id migration verified (URI extracted; no timestamp fabrication).');

  // Idempotency: running migration again should leave schema and rows unchanged
  db.close();
  const svc2 = new (ScratchpadService as any)(dbPath, 1024 * 1024 * 1024, true, 'migration-test');
  svc2.close();
  const db2 = new DatabaseSync(dbPath);
  const cols2 = (db2.prepare('PRAGMA table_info(project_decisions)').all() as any[]).map(c => c.name);
  assert.ok(!cols2.includes('git_diff'), 'idempotency: git_diff still gone');
  assert.ok(cols2.includes('snapshot_id'), 'idempotency: snapshot_id still present');
  const totalRows2 = (db2.prepare('SELECT COUNT(*) c FROM project_decisions').get() as any).c;
  assert.strictEqual(totalRows2, 3, 'idempotency: row count unchanged');
  const ftsRows2 = (db2.prepare('SELECT COUNT(*) c FROM project_decisions_fts').get() as any).c;
  assert.strictEqual(ftsRows2, 3, 'idempotency: FTS row count unchanged');
  db2.close();
  console.log('Idempotency verified.');
}

run()
  .then(() => {
    cleanup();
    console.log('Migration E2E test completed successfully!');
    process.exit(0);
  })
  .catch((err) => {
    cleanup();
    console.error('Migration E2E test failed:', err);
    process.exit(1);
  });
