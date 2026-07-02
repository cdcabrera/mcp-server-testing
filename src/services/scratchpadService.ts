import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import { spawn, exec } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { getMaxBuffer } from "../utils/helpers.js";
import { memo } from "../utils/caching.js";

const execAsync = promisify(exec);

export interface ScratchpadEntry {
  key: string;
  content: string | Buffer;
  metadata?: string;
  source_path?: string;
  mtime?: number;
  size?: number;
  hash?: string; // Content hash
  metadata_hash?: string; // Metadata hash
  git_revision?: string;
  last_accessed?: string;
  created_at?: string;
}

export interface ScratchpadReadResult {
  text: string;
  isTruncated: boolean;
  truncatedLines?: number;
  reason?: string;
  lineCount?: number;
  totalLines?: number;
  hash?: string;
}

/**
 * Synchronous service that handles the actual SQLite database interactions.
 * This is designed to be run inside a Worker thread to avoid blocking the main event loop.
 */
export class ScratchpadService {
  private db: DatabaseSync;
  private readonly MAX_DB_SIZE: number;
  private readonly isMaster: boolean;
  private gitRevisionCache: Map<string, { revision: string, timestamp: number }> = new Map();
  private readonly REVISION_CACHE_TTL = 30000; // 30 seconds

  // Prepared-statement cache, keyed by SQL text. Statements are tied to the
  // current connection and die with it (instance field).
  private stmt = memo((sql: string) => this.db.prepare(sql), {
    cacheLimit: 64,
    keyHash: (args) => (args as readonly [string])[0],
  });

  // Metadata hash memo: pure function of input metadata object.
  private metadataHashMemo = memo(
    (m: any) => crypto.createHash("sha256").update(JSON.stringify(m)).digest("hex"),
    { cacheLimit: 256, keyHash: (args) => JSON.stringify((args as readonly [any])[0]) }
  );

  constructor(private dbPath: string = ":memory:", maxDbSize: number = 1024 * 1024 * 1024, isMaster: boolean = false, private projectId: string = "") {
    this.MAX_DB_SIZE = maxDbSize;
    this.isMaster = isMaster;
    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch (err) {
          // Might already exist or permission issue
        }
      }
    }
    this.db = new DatabaseSync(dbPath);
    this.initialize();
  }

  public close() {
    if (this.db) {
      try {
        this.db.close();
      } catch (err) {
        // Already closed or other error
      }
    }
  }

  private initialize() {
    // Set busy timeout to handle concurrent initialization
    this.db.exec("PRAGMA busy_timeout = 5000;");

    // Enable WAL mode for better performance and concurrency
    try {
      this.db.exec("PRAGMA journal_mode = WAL;");
    } catch (e) {
      // Might fail if another process is initializing or has a lock,
      // but WAL mode is persistent so if it was set once it's fine.
    }

    // Performance PRAGMAs applied on every connection (master + workers).
    // Each is independently guarded so unsupported pragmas don't abort init.
    try { this.db.exec("PRAGMA synchronous = NORMAL;"); } catch (e) { /* ignore */ }
    try { this.db.exec("PRAGMA temp_store = MEMORY;"); } catch (e) { /* ignore */ }
    try { this.db.exec("PRAGMA cache_size = -20000;"); } catch (e) { /* ignore */ }
    try { this.db.exec("PRAGMA mmap_size = 268435456;"); } catch (e) { /* ignore */ }

    // If not master, we only need basic connectivity settings.
    // Master handles schema creation, migrations, and stats recalculation.
    // This significantly reduces lock contention during concurrent worker startup.
    if (!this.isMaster && this.dbPath !== ":memory:") {
      return;
    }

    // Check if we need to migrate or recreate
    if (this.isMaster) {
      // Migrate scratchpad table
      try {
        const scratchpadCols = this.db.prepare("PRAGMA table_info(scratchpad)").all() as any[];
        if (scratchpadCols.length > 0) {
          const existingCols = new Set(scratchpadCols.map(c => c.name));
          const neededCols = [
            ['source_path', 'TEXT'],
            ['mtime', 'INTEGER'],
            ['size', 'INTEGER'],
            ['hash', 'TEXT'],
            ['metadata_hash', 'TEXT'],
            ['git_revision', 'TEXT'],
            ['status', "TEXT"],
            ['last_accessed', 'TEXT'],
            ['created_at', 'TEXT']
          ];
          for (const [name, type] of neededCols) {
            if (!existingCols.has(name)) {
              this.db.exec(`ALTER TABLE scratchpad ADD COLUMN ${name} ${type}`);
            }
          }
        }
      } catch (e) {
        // Table doesn't exist yet, fine
      }

      // Migrate project_decisions table
      try {
        const decisionCols = this.db.prepare("PRAGMA table_info(project_decisions)").all() as any[];
        if (decisionCols.length > 0) {
          const existingCols = new Set(decisionCols.map(c => c.name));
          const neededCols = [
            ['project_id', 'TEXT'],
            ['project_root', 'TEXT'],
            ['source_tool', 'TEXT'],
            ['file_paths', 'TEXT'],
            ['snapshot_id', 'TEXT'],
            ['created_at', 'TEXT'],
            ['keywords', 'TEXT']
          ];
          for (const [name, type] of neededCols) {
            if (!existingCols.has(name)) {
              this.db.exec(`ALTER TABLE project_decisions ADD COLUMN ${name} ${type}`);
              // Automatic Migration for older dbs: Claim existing records for current project_id
              if (name === 'project_id' && this.projectId) {
                this.db.prepare("UPDATE project_decisions SET project_id = ? WHERE project_id IS NULL OR project_id = ''")
                  .run(this.projectId);
              }
            }
          }

          // One-shot migration: copy legacy `git_diff` records://<hash> URIs into snapshot_id, then drop git_diff
          if (existingCols.has('git_diff')) {
            try {
              this.db.exec("UPDATE project_decisions SET snapshot_id = substr(git_diff, 11) WHERE git_diff LIKE 'records://%' AND (snapshot_id IS NULL OR snapshot_id = '')");
            } catch (e) {
              // ignore
            }
            // Drop legacy triggers/FTS that reference git_diff so DROP COLUMN can succeed
            try {
              this.db.exec(`
                DROP TRIGGER IF EXISTS project_decisions_ai;
                DROP TRIGGER IF EXISTS project_decisions_ad;
                DROP TRIGGER IF EXISTS project_decisions_au;
                DROP TABLE IF EXISTS project_decisions_fts;
              `);
            } catch (e) {
              // ignore
            }
            try {
              this.db.exec("ALTER TABLE project_decisions DROP COLUMN git_diff");
            } catch (e) {
              // SQLite < 3.35 — column remains but unused
            }
          }
        }
      } catch (e) {
        // Table doesn't exist yet, fine
      }
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scratchpad (
        key TEXT PRIMARY KEY,
        content BLOB NOT NULL,
        metadata TEXT,
        source_path TEXT,
        mtime INTEGER,
        size INTEGER,
        hash TEXT,
        metadata_hash TEXT,
        git_revision TEXT,
        status TEXT DEFAULT 'LOADED',
        last_accessed TEXT DEFAULT CURRENT_TIMESTAMP,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      ) STRICT;
    `);

    // Stats table for O(1) size tracking
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scratchpad_stats (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        total_size INTEGER DEFAULT 0,
        entry_count INTEGER DEFAULT 0
      ) STRICT;
    `);

    // Project decisions table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT,
        project_root TEXT,
        category TEXT,
        title TEXT,
        description TEXT,
        source_tool TEXT,
        file_paths TEXT,
        snapshot_id TEXT,
        keywords TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      ) STRICT;
    `);

    // Background jobs table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        command TEXT,
        args TEXT,
        stdout BLOB,
        stderr BLOB,
        exit_code INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        expires_at TEXT
      ) STRICT;
    `);

    // Initialize stats if empty
    this.db.exec(`
      INSERT OR IGNORE INTO scratchpad_stats (id, total_size, entry_count)
      VALUES (1, 0, 0);
    `);

    // Recalculate stats on startup for accuracy (master only)
    if (this.isMaster) {
      this.db.exec(`
        UPDATE scratchpad_stats
        SET total_size = (SELECT COALESCE(SUM(size), 0) FROM scratchpad),
            entry_count = (SELECT COUNT(*) FROM scratchpad)
        WHERE id = 1;
      `);
    }

    this.db.exec("CREATE INDEX IF NOT EXISTS idx_scratchpad_last_accessed ON scratchpad(last_accessed);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_scratchpad_hash ON scratchpad(hash);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_scratchpad_metadata_hash ON scratchpad(metadata_hash);");

    // Create FTS5 table for efficient searching
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS scratchpad_fts USING fts5(
          key UNINDEXED,
          hash UNINDEXED,
          content
        );
      `);

      // Rebuild project_decisions FTS to include keywords column (master only)
      if (this.isMaster) {
        try {
          this.db.exec(`
            DROP TRIGGER IF EXISTS project_decisions_ai;
            DROP TRIGGER IF EXISTS project_decisions_ad;
            DROP TRIGGER IF EXISTS project_decisions_au;
            DROP TABLE IF EXISTS project_decisions_fts;
          `);
        } catch (e) {
          // ignore
        }
      }

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS project_decisions_fts USING fts5(
          id UNINDEXED,
          keywords,
          title,
          description,
          tokenize = 'unicode61 remove_diacritics 2'
        );
      `);

      // Trigger to keep FTS in sync and update stats
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS scratchpad_ai AFTER INSERT ON scratchpad BEGIN
          INSERT INTO scratchpad_fts(key, hash, content) VALUES (new.key, new.hash, CAST(new.content AS TEXT));
          UPDATE scratchpad_stats SET total_size = total_size + new.size, entry_count = entry_count + 1 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS scratchpad_ad AFTER DELETE ON scratchpad BEGIN
          DELETE FROM scratchpad_fts WHERE key = old.key;
          UPDATE scratchpad_stats SET total_size = total_size - old.size, entry_count = entry_count - 1 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS scratchpad_au AFTER UPDATE ON scratchpad BEGIN
          DELETE FROM scratchpad_fts WHERE key = old.key;
          INSERT INTO scratchpad_fts(key, hash, content) VALUES (new.key, new.hash, CAST(new.content AS TEXT));
          UPDATE scratchpad_stats SET total_size = total_size - old.size + new.size WHERE id = 1;
        END;

        CREATE TRIGGER IF NOT EXISTS project_decisions_ai AFTER INSERT ON project_decisions BEGIN
          INSERT INTO project_decisions_fts(id, keywords, title, description)
          VALUES (new.id, COALESCE(new.keywords, ''), new.title, new.description);
        END;
        CREATE TRIGGER IF NOT EXISTS project_decisions_ad AFTER DELETE ON project_decisions BEGIN
          DELETE FROM project_decisions_fts WHERE id = old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS project_decisions_au AFTER UPDATE ON project_decisions BEGIN
          DELETE FROM project_decisions_fts WHERE id = old.id;
          INSERT INTO project_decisions_fts(id, keywords, title, description)
          VALUES (new.id, COALESCE(new.keywords, ''), new.title, new.description);
        END;
      `);

      // Backfill keywords + re-seed FTS from existing rows (master only)
      if (this.isMaster) {
        try {
          const rows = this.db.prepare(
            "SELECT id, title, category, description FROM project_decisions WHERE keywords IS NULL OR keywords = ''"
          ).all() as any[];
          const upd = this.db.prepare("UPDATE project_decisions SET keywords = ? WHERE id = ?");
          for (const r of rows) {
            const kw = this.deriveKeywords(r.title || "", r.category || "", r.description || "");
            upd.run(kw, r.id);
          }
        } catch (e) {
          // ignore backfill errors
        }
        try {
          this.db.exec(
            "INSERT INTO project_decisions_fts(id, keywords, title, description) " +
            "SELECT id, COALESCE(keywords, ''), title, description FROM project_decisions " +
            "WHERE id NOT IN (SELECT id FROM project_decisions_fts)"
          );
        } catch (e) {
          // ignore
        }
      }
    } catch (error) {
      console.error("FTS5 initialization failed, falling back to LIKE searches:", error);
    }
  }

  generateMetadataHash(metadata: any): string {
    // Memoized: pure function of input metadata object.
    return this.metadataHashMemo(metadata) as string;
  }

  // Stopwords trimmed for keyword derivation. Kept small to avoid over-filtering.
  private static readonly KEYWORD_STOPWORDS = new Set([
    "the", "and", "for", "with", "from", "this", "that", "into", "onto", "than",
    "then", "also", "but", "not", "are", "was", "were", "have", "has", "had",
    "you", "your", "our", "their", "his", "her", "its", "they", "them",
    "what", "when", "where", "which", "who", "why", "how",
    "via", "per", "out", "any", "all", "use", "used", "using"
  ]);

  private deriveKeywords(title: string, category: string, description: string): string {
    const firstSentence = (description || "").split(/(?<=[.!?])\s+/, 1)[0] || "";
    const source = `${title || ""} ${category || ""} ${firstSentence}`.toLowerCase();
    const tokens = source.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of tokens) {
      if (t.length <= 2) continue;
      if (ScratchpadService.KEYWORD_STOPWORDS.has(t)) continue;
      if (seen.has(t)) continue;
      seen.add(t);
      out.push(t);
      if (out.length >= 20) break;
    }
    return out.join(" ");
  }

  private static readonly FTS_RESERVED = new Set(["AND", "OR", "NOT", "NEAR"]);

  /**
   * Build an FTS5 MATCH expression from a user-supplied query string.
   * - Fully-quoted queries are passed through as exact phrase matches.
   * - Otherwise, tokens become prefix matches joined by implicit AND.
   * - Output is scoped to the requested FTS columns.
   */
  private buildFtsMatch(query: string, scope: "keywords" | "title" | "all"): string | null {
    const q = (query || "").trim();
    if (!q) return null;

    let body: string;
    if (q.length >= 2 && q.startsWith('"') && q.endsWith('"')) {
      // Preserve caller's exact-phrase intent; re-quote with escaping.
      const inner = q.slice(1, -1).replace(/"/g, '""');
      body = `"${inner}"`;
    } else {
      const toks = q
        .split(/\s+/)
        .map(t => t.trim())
        .filter(t => t.length > 0)
        .filter(t => !ScratchpadService.FTS_RESERVED.has(t.toUpperCase()))
        .map(t => t.replace(/["()*:^]/g, ""))
        .filter(Boolean)
        .map(t => `"${t}"*`);
      if (toks.length === 0) return null;
      body = toks.join(" ");
    }

    if (scope === "keywords") return `keywords : (${body})`;
    if (scope === "title") return `{keywords title} : (${body})`;
    return body;
  }

  async set(key: string, content: string | Buffer, metadata?: any): Promise<string> {
    const metadataStr = metadata ? JSON.stringify(metadata) : null;
    const sourcePath = metadata?.path || null;
    const mtime = metadata?.mtime || null;
    const size = typeof content === "string" ? Buffer.byteLength(content) : content.length;

    // Metadata hash (The new "Observed" ID) - Generated instantly from metadata
    const metadataHash = this.generateMetadataHash({
      ...metadata,
      path: sourcePath,
      filename: sourcePath ? path.basename(sourcePath) : (metadata?.filename || null),
      mtime,
      size
    });

    // Content hash - calculated on ingestion
    const hash = crypto.createHash("sha256").update(content).digest("hex");

    const gitRevision = await this.getGitRevision(sourcePath);

    const contentToStore = typeof content === "string" ? Buffer.from(content) : content;

    const stmt = this.stmt(
      "INSERT OR REPLACE INTO scratchpad (key, content, metadata, source_path, mtime, size, hash, metadata_hash, git_revision, status, last_accessed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'LOADED', CURRENT_TIMESTAMP)"
    ) as any;
    stmt.run(key, contentToStore, metadataStr, sourcePath, mtime, size, hash, metadataHash, gitRevision);

    this.enforceSizeLimit();
    return metadataHash; // Return metadata_hash as the primary ID now
  }

  get(key: string): ScratchpadEntry | undefined {
    const stmt = this.stmt("SELECT * FROM scratchpad WHERE key = ?") as any;
    const entry = stmt.get(key) as ScratchpadEntry | undefined;

    if (entry) {
      // Update last_accessed
      (this.stmt("UPDATE scratchpad SET last_accessed = CURRENT_TIMESTAMP WHERE key = ?") as any).run(key);
    }

    return entry;
  }

  getByHash(hash: string): ScratchpadEntry | undefined {
    const stmt = this.stmt("SELECT * FROM scratchpad WHERE hash = ? OR metadata_hash = ?") as any;
    const entry = stmt.get(hash, hash) as ScratchpadEntry | undefined;

    if (entry) {
      // Update last_accessed
      (this.stmt("UPDATE scratchpad SET last_accessed = CURRENT_TIMESTAMP WHERE key = ?") as any).run(entry.key);
    }

    return entry;
  }

  search(keyOrHash: string, query: string, contextLines: number = 2): ScratchpadReadResult {
    // Try to use FTS5 if available
    try {
      const stmt = this.db.prepare(`
        SELECT content, hash, metadata_hash FROM scratchpad_fts
        JOIN scratchpad ON scratchpad.key = scratchpad_fts.key
        WHERE (scratchpad.key = ? OR scratchpad.hash = ?) AND scratchpad_fts.content MATCH ?
      `);
      // FTS5 MATCH query needs to be escaped or formatted.
      const ftsQuery = `"${query.replace(/"/g, '""')}"`;
      const result = stmt.get(keyOrHash, keyOrHash, ftsQuery) as { content: string, hash: string, metadata_hash: string } | undefined;

      if (result) {
        return {
          text: this.extractSnippets(result.content, query, contextLines),
          isTruncated: false, // Snippets are naturally "truncated" views but we don't treat search results as needing next-step pagination usually
          hash: result.metadata_hash || result.hash
        };
      }
    } catch (e) {
      // Fallback to LIKE if FTS fails
    }

    let entry = this.get(keyOrHash);
    if (!entry) {
      entry = this.getByHash(keyOrHash);
    }

    if (!entry) throw new Error(`Record '${keyOrHash}' not found.`);

    const content = typeof entry.content === 'string' ? entry.content : Buffer.from(entry.content).toString('utf-8');
    return {
      text: this.extractSnippets(content, query, contextLines),
      isTruncated: false,
      hash: entry.metadata_hash || entry.hash
    };
  }

  private extractSnippets(content: string, query: string, contextLines: number): string {
    const lines = content.split("\n");
    const results: string[] = [];
    const lowerQuery = query.toLowerCase();

    lines.forEach((line, index) => {
      if (line.toLowerCase().includes(lowerQuery)) {
        const start = Math.max(0, index - contextLines);
        const end = Math.min(lines.length, index + contextLines + 1);
        const snippet = lines.slice(start, end).join("\n");
        results.push(`--- Match at line ${index + 1} ---\n${snippet}`);
      }
    });

    return results.join("\n\n") || "No matches found.";
  }

  private countLines(content: string): number {
    let count = 0;
    let pos = 0;
    while ((pos = content.indexOf("\n", pos)) !== -1) {
      count++;
      pos++;
    }
    return count + 1; // +1 for the last line if not ending with newline
  }

  readRange(keyOrHash: string, startLine: number, endLine: number): ScratchpadReadResult {
    let entry = this.get(keyOrHash);
    if (!entry) {
      entry = this.getByHash(keyOrHash);
    }

    if (!entry) throw new Error(`Record '${keyOrHash}' not found.`);

    const content = typeof entry.content === 'string' ? entry.content : Buffer.from(entry.content).toString('utf-8');

    // Optimization: Use indexOf to find line boundaries instead of split().join()
    let currentLine = 1;
    let pos = 0;

    // Find start of startLine
    while (currentLine < startLine && pos < content.length) {
      const nextNewline = content.indexOf('\n', pos);
      if (nextNewline === -1) {
        pos = content.length;
        break;
      }
      pos = nextNewline + 1;
      currentLine++;
    }

    if (pos >= content.length && currentLine < startLine) {
      return { text: "", isTruncated: false, hash: entry.metadata_hash || entry.hash };
    }

    const startPos = pos;

    // Find end of endLine
    while (currentLine <= endLine && pos < content.length) {
      const nextNewline = content.indexOf('\n', pos);
      if (nextNewline === -1) {
        pos = content.length;
        break;
      }
      pos = nextNewline + 1;
      currentLine++;
    }

    const endPos = pos === content.length ? pos : pos - 1;
    let result = content.substring(startPos, endPos);

    // Count total lines for the truncation notice
    const totalLines = this.countLines(content);

    const isTruncated = endLine < totalLines;
    if (isTruncated) {
      result += `\n\n... (TRUNCATED, ${totalLines - endLine} lines remaining).`;
    }

    return {
      text: result,
      isTruncated,
      truncatedLines: totalLines - endLine,
      totalLines,
      hash: entry.metadata_hash || entry.hash
    };
  }

  readSlice(keyOrHash: string, options: { range?: string; query?: string; contextLines?: number }): ScratchpadReadResult {
    let entry = this.get(keyOrHash);
    if (!entry) {
      entry = this.getByHash(keyOrHash);
    }

    if (!entry) throw new Error(`Record '${keyOrHash}' not found.`);

    const content = typeof entry.content === 'string' ? entry.content : Buffer.from(entry.content).toString('utf-8');

    if (options.query) {
      return this.search(keyOrHash, options.query, options.contextLines || 2);
    }

    if (options.range) {
      const parts = options.range.split('-');
      const startLine = parseInt(parts[0], 10);
      const endLine = parseInt(parts[1] || parts[0], 10);
      if (!isNaN(startLine) && !isNaN(endLine)) {
        return this.readRange(keyOrHash, startLine, endLine);
      }
    }

    // Default: return first 50 lines or 10KB if it's too large
    const MAX_PEEK_BYTES = 10240; // Hard cap at 10KB
    let pos = 0;
    let lineCount = 0;

    while (lineCount < 50 && pos < content.length) {
      const nextNewline = content.indexOf('\n', pos);
      if (nextNewline === -1 || nextNewline > MAX_PEEK_BYTES) break;
      pos = nextNewline + 1;
      lineCount++;
    }

    const effectiveEnd = (lineCount > 0 && pos <= MAX_PEEK_BYTES) ? pos - 1 : Math.min(content.length, MAX_PEEK_BYTES);
    if (content.length <= effectiveEnd) {
      return {
        text: content,
        isTruncated: false,
        hash: entry.metadata_hash || entry.hash
      };
    }

    const totalLines = this.countLines(content);
    const truncatedLines = totalLines - lineCount;
    const reason = lineCount < 50 ? "10KB size limit" : "50 lines limit";

    return {
      text: content.substring(0, effectiveEnd) + `\n\n... (TRUNCATED: Showing first ${lineCount || '10KB'} lines/bytes due to ${reason}, ${truncatedLines} lines remaining).`,
      isTruncated: true,
      truncatedLines,
      reason,
      lineCount,
      totalLines,
      hash: entry.metadata_hash || entry.hash
    };
  }

  async loadFromFile(key: string, filePath: string, metadata?: object): Promise<any> {
    const fullPath = path.resolve(filePath);
    const stats = await fsPromises.stat(fullPath);
    const mtime = Math.floor(stats.mtimeMs);
    const size = stats.size;

    const metadataHash = this.generateMetadataHash({
      ...metadata,
      path: fullPath,
      filename: path.basename(fullPath),
      mtime,
      size
    });

    // Stage 1: Observation (Metadata Match)
    const stmt = this.stmt("SELECT * FROM scratchpad WHERE metadata_hash = ?") as any;
    const existing = stmt.get(metadataHash) as ScratchpadEntry | undefined;

    if (existing) {
      (this.stmt("UPDATE scratchpad SET key = ?, last_accessed = CURRENT_TIMESTAMP WHERE metadata_hash = ?") as any)
        .run(key, metadataHash);

      return { status: "CACHED", key, hash: existing.hash };
    }

    // Stage 2: Surgical Ingestion
    const content = await fsPromises.readFile(fullPath);

    // Check for differential sync if content changed but it was known before
    const byKey = this.get(key);
    const finalHash = await this.set(key, content, { ...metadata, path: fullPath, mtime, size });

    if (byKey && byKey.source_path === fullPath && byKey.metadata_hash !== metadataHash) {
      const oldContent = typeof byKey.content === 'string' ? byKey.content : Buffer.from(byKey.content).toString('utf-8');
      const diff = await this.generateDiff(fullPath, oldContent);
      return {
        status: "UPDATED",
        key,
        hash: finalHash,
        diff: diff || "Content updated."
      };
    }

    return { status: "STORED", key, hash: finalHash };
  }

  async loadFromCommands(key: string, executable: string, commandList: Array<{ command: string; args: string[] }>, cwd: string, metadata?: any): Promise<string> {
    let aggregatedResults = "";
    const query = metadata?.query?.toLowerCase();

    for (const cmd of commandList) {
      try {
        const fullArgs = ["-C", cwd, cmd.command, ...cmd.args];
        const { stdout } = await execAsync(`${executable} ${fullArgs.map(a => `"${a}"`).join(" ")}`, {
          cwd,
          maxBuffer: 50 * 1024 * 1024
        });

        let result = stdout;
        if (query) {
          result = stdout.split("\n").filter(line => line.toLowerCase().includes(query)).join("\n");
        }

        aggregatedResults += `--- Command: ${executable} ${cmd.command} ${cmd.args.join(" ")} ---\n${result}\n\n`;
      } catch (error: any) {
        aggregatedResults += `--- Command: ${executable} ${cmd.command} ${cmd.args.join(" ")} FAILED ---\n${error.message}\n\n`;
      }
    }

    const hash = await this.set(key, aggregatedResults, { ...metadata, type: "aggregated_commands" });
    return hash;
  }

  private async getGitRevision(filePath: string | null): Promise<string | null> {
    if (!filePath) return null;
    try {
      let dir = filePath;
      try {
        const stats = await fsPromises.stat(filePath);
        if (!stats.isDirectory()) {
          dir = path.dirname(filePath);
        }
      } catch (e) {
        dir = path.dirname(filePath);
      }

      const cacheKey = dir;
      const cached = this.gitRevisionCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp < this.REVISION_CACHE_TTL)) {
        return cached.revision;
      }

      // Guard: Check if we are actually in a git repo before calling git rev-parse
      let isGit = false;
      let current = path.resolve(dir);
      const root = path.parse(current).root;
      while (current !== root) {
        if (fs.existsSync(path.join(current, ".git"))) {
          isGit = true;
          break;
        }
        const parent = path.dirname(current);
        if (parent === current) break; // Extra safety
        current = parent;
      }

      if (!isGit) {
        // Cache negative result to avoid repeated FS checks
        this.gitRevisionCache.set(cacheKey, { revision: null as any, timestamp: Date.now() });
        return null;
      }

      const { stdout } = await execAsync("git rev-parse HEAD", {
        cwd: dir,
        timeout: 2000 // 2s timeout for git
      });
      const revision = stdout.trim();

      this.gitRevisionCache.set(cacheKey, { revision, timestamp: Date.now() });
      return revision;
    } catch (e) {
      return null;
    }
  }

  private async generateDiff(filePath: string, oldContent: string): Promise<string | null> {
    try {
      const dir = path.dirname(filePath);
      const randomSuffix = crypto.randomBytes(4).toString('hex');
      const tempOld = path.join(os.tmpdir(), `.scratchpad.${path.basename(filePath)}.${randomSuffix}.old`);
      await fsPromises.writeFile(tempOld, oldContent);

      try {
        // Try git diff --no-index first (unified format, robust)
        const { stdout } = await execAsync(`git diff --no-index "${tempOld}" "${filePath}"`, {
          cwd: dir,
          timeout: 5000
        });
        return stdout;
      } catch (e: any) {
        // git diff --no-index returns 1 if there are diffs
        if (e.stdout) return e.stdout.toString();

        // Fallback to standard diff -u
        try {
          const { stdout } = await execAsync(`diff -u "${tempOld}" "${filePath}"`, {
            cwd: dir,
            timeout: 5000
          });
          return stdout;
        } catch (diffErr: any) {
          if (diffErr.stdout) return diffErr.stdout.toString();

          // Last resort: basic manual diff
          const newContent = fs.readFileSync(filePath, "utf-8");
          if (oldContent === newContent) return "";
          return `--- ${filePath} (original)\n+++ ${filePath} (updated)\n@@ -1 +1 @@\n(Manual diff due to missing tools)\n-${oldContent.substring(0, 100)}${oldContent.length > 100 ? "..." : ""}\n+${newContent.substring(0, 100)}${newContent.length > 100 ? "..." : ""}`;
        }
      } finally {
        if (fs.existsSync(tempOld)) await fsPromises.unlink(tempOld).catch(() => {});
      }
    } catch (e) {
      return null;
    }
  }

  private getEstimatedSize(): number {
    const stmt = this.db.prepare("SELECT total_size FROM scratchpad_stats WHERE id = 1");
    const result = stmt.get() as { total_size: number };
    return result.total_size || 0;
  }

  private enforceSizeLimit() {
    // Use logical size for enforcement since VACUUM is disabled
    const currentSize = this.getEstimatedSize();

    if (currentSize > this.MAX_DB_SIZE) {
      // Use efficient batch pruning instead of row-by-row loop
      this.db.exec(`
        DELETE FROM scratchpad WHERE key IN (
          SELECT key FROM scratchpad ORDER BY last_accessed ASC LIMIT 50
        );
      `);
    }
  }

  sync(keys?: string[]): Array<{ key: string; status: string; details?: string }> {
    const results: any[] = [];
    const query = keys && keys.length > 0
      ? `SELECT * FROM scratchpad WHERE key IN (${keys.map(() => "?").join(",")})`
      : "SELECT * FROM scratchpad";

    const entries = this.db.prepare(query).all(...(keys || [])) as any as ScratchpadEntry[];

    for (const entry of entries) {
      if (!entry.source_path) {
        results.push({ key: entry.key, status: "VIRTUAL", details: "No source path tracked." });
        continue;
      }

      if (!fs.existsSync(entry.source_path)) {
        results.push({ key: entry.key, status: "STALE", details: "Source file deleted." });
        continue;
      }

      const stats = fs.statSync(entry.source_path);
      const mtime = Math.floor(stats.mtimeMs);
      if (entry.mtime === mtime && entry.size === stats.size) {
        results.push({ key: entry.key, status: "UP-TO-DATE" });
      } else {
        const content = fs.readFileSync(entry.source_path, "utf-8");
        const hash = crypto.createHash("sha256").update(content).digest("hex");
        if (entry.hash === hash) {
          results.push({ key: entry.key, status: "UP-TO-DATE", details: "Metadata changed but content identical." });
        } else {
          results.push({ key: entry.key, status: "OUTDATED", details: "Content changed on disk." });
        }
      }
    }

    return results;
  }

  async loadFromCommand(key: string, command: string, args: string[], cwd: string, metadata?: object): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd });
      let stdout = "";
      let stderr = "";
      const maxBuffer = getMaxBuffer();

      child.stdout.on("data", (data) => {
        stdout += data.toString();
        if (stdout.length > maxBuffer) {
          child.kill();
          reject(new Error(`Command output exceeded maximum buffer size of ${maxBuffer} bytes`));
        }
      });

      child.stderr.on("data", (data) => {
        stderr += data.toString();
        if (stderr.length > maxBuffer) {
          child.kill();
          reject(new Error(`Command stderr exceeded maximum buffer size of ${maxBuffer} bytes`));
        }
      });

      child.on("close", (code) => {
        if (code === 0) {
          const hash = this.set(key, stdout, { ...metadata, command: `${command} ${args.join(" ")}`, type: "command" });
          resolve(hash);
        } else {
          reject(new Error(`Command failed with code ${code}: ${stderr}`));
        }
      });

      child.on("error", (err) => {
        reject(err);
      });
    });
  }

  list(): Array<{ key: string; size: number; created_at: string }> {
    const stmt = this.stmt("SELECT key, length(content) as size, created_at FROM scratchpad ORDER BY created_at DESC") as any;
    return stmt.all() as any;
  }

  delete(key: string): boolean {
    const stmt = this.stmt("DELETE FROM scratchpad WHERE key = ?") as any;
    const result = stmt.run(key);
    return (result as any).changes > 0;
  }

  async saveToFile(key: string, filePath: string): Promise<void> {
    const entry = this.get(key);
    if (!entry) throw new Error(`Key '${key}' not found in scratchpad.`);

    return new Promise((resolve, reject) => {
      try {
        const tempPath = `${filePath}.tmp`;
        fs.writeFileSync(tempPath, entry.content);
        fs.renameSync(tempPath, filePath);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  }

  async appendKeyToFile(key: string, filePath: string): Promise<void> {
    const entry = this.get(key);
    if (!entry) throw new Error(`Key '${key}' not found in scratchpad.`);

    return new Promise((resolve, reject) => {
      try {
        fs.appendFileSync(filePath, entry.content);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  }

  recordDecision(decision: {
    project_id?: string;
    project_root: string;
    category: string;
    title: string;
    description: string;
    source_tool: string;
    file_paths?: string[];
    snapshot_id?: string;
    keywords?: string[];
  }): number {
    // Merge caller-supplied keywords (if any) with auto-derived keywords.
    const derived = this.deriveKeywords(decision.title, decision.category, decision.description);
    const seen = new Set<string>();
    const merged: string[] = [];
    const pushTokens = (s: string) => {
      for (const t of s.split(/\s+/).map(x => x.trim().toLowerCase()).filter(Boolean)) {
        if (seen.has(t)) continue;
        seen.add(t);
        merged.push(t);
      }
    };
    if (Array.isArray(decision.keywords)) {
      for (const k of decision.keywords) pushTokens(String(k || ""));
    }
    pushTokens(derived);
    const keywordsStr = merged.join(" ");

    const stmt = this.stmt(
      "INSERT INTO project_decisions (project_id, project_root, category, title, description, source_tool, file_paths, snapshot_id, keywords) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ) as any;
    const result = stmt.run(
      decision.project_id || this.projectId || null,
      decision.project_root,
      decision.category,
      decision.title,
      decision.description,
      decision.source_tool,
      decision.file_paths ? JSON.stringify(decision.file_paths) : null,
      decision.snapshot_id || null,
      keywordsStr || null
    );
    return Number((result as any).lastInsertRowid);
  }

  getDecisionById(id: number): any {
    const stmt = this.stmt("SELECT * FROM project_decisions WHERE id = ?") as any;
    return stmt.get(id);
  }

  searchDecisions(filters: {
    project_id?: string;
    project_root?: string;
    query?: string;
    file_path?: string;
    start_date?: string;
    end_date?: string;
    category?: string;
    limit?: number;
    offset?: number;
    full?: boolean;
    scope?: "keywords" | "title" | "all";
  }): any[] {
    const full = filters.full === true;
    const scope: "keywords" | "title" | "all" = filters.scope || "keywords";

    const conditions: string[] = [];
    const params: any[] = [];
    let ftsQuery: string | null = null;
    let ftsAvailable = false;

    if (filters.query && filters.query.trim()) {
      try {
        // Probe FTS availability without re-preparing on every call.
        (this.stmt("SELECT id FROM project_decisions_fts LIMIT 0") as any).get();
        ftsAvailable = true;
        ftsQuery = this.buildFtsMatch(filters.query, scope);
      } catch (e) {
        ftsAvailable = false;
      }
      if (!ftsAvailable) {
        // Fallback to LIKE if FTS is not available
        conditions.push("(pd.title LIKE ? OR pd.description LIKE ? OR pd.keywords LIKE ?)");
        const likeParam = `%${filters.query}%`;
        params.push(likeParam, likeParam, likeParam);
      }
    }

    if (filters.project_id) {
      conditions.push(`(
        pd.project_id = ?
        OR (pd.project_id IS NULL AND pd.project_root = ?)
        OR (pd.project_id IS NULL OR pd.project_id = '')
      )`);
      params.push(filters.project_id, filters.project_root);
    } else if (filters.project_root) {
      conditions.push("pd.project_root = ?");
      params.push(filters.project_root);
    }

    if (filters.file_path) {
      conditions.push("pd.file_paths LIKE ?");
      params.push(`%${filters.file_path}%`);
    }

    if (filters.category) {
      conditions.push("pd.category = ?");
      params.push(filters.category);
    }

    if (filters.start_date) {
      conditions.push("pd.created_at >= ?");
      params.push(filters.start_date);
    }

    if (filters.end_date) {
      conditions.push("pd.created_at <= ?");
      params.push(filters.end_date);
    }

    // Build projection. Summary by default; full payload on demand.
    const summaryCols = "pd.id, pd.title, pd.category, pd.source_tool, pd.project_id, pd.created_at";
    const fullExtraCols = ", pd.description, pd.file_paths, pd.snapshot_id, pd.project_root, pd.keywords";

    let sql: string;
    if (ftsQuery) {
      // descCol index in FTS = 3 (id=0, keywords=1, title=2, description=3)
      const snippetExpr = "snippet(project_decisions_fts, 3, '[', ']', '…', 12) AS snippet";
      const rankExpr = "bm25(project_decisions_fts) AS rank";
      sql = `
        SELECT ${summaryCols}${full ? fullExtraCols : ""}, ${snippetExpr}, ${rankExpr}
        FROM project_decisions pd
        JOIN project_decisions_fts pdf ON pd.id = pdf.id
        WHERE project_decisions_fts MATCH ?
      `;
      if (conditions.length > 0) {
        sql += " AND " + conditions.join(" AND ");
      }
      params.unshift(ftsQuery);
      sql += " ORDER BY rank ASC, pd.created_at DESC";
    } else {
      sql = `SELECT ${summaryCols}${full ? fullExtraCols : ""} FROM project_decisions pd`;
      if (conditions.length > 0) {
        sql += " WHERE " + conditions.join(" AND ");
      }
      sql += " ORDER BY pd.created_at DESC";
    }

    const limit = filters.limit && filters.limit > 0 ? filters.limit : 20;
    sql += " LIMIT ?";
    params.push(limit);
    if (filters.offset) {
      sql += " OFFSET ?";
      params.push(filters.offset);
    }

    return (this.stmt(sql) as any).all(...params);
  }

  async writeContentToFile(content: string, filePath: string, append: boolean = false): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        if (append) {
          fs.appendFileSync(filePath, content, "utf-8");
        } else {
          const tempPath = `${filePath}.tmp`;
          fs.writeFileSync(tempPath, content, "utf-8");
          fs.renameSync(tempPath, filePath);
        }
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  }

  createJob(job: { id: string, command: string, args: string[], expires_at: string }): void {
    const stmt = this.stmt(
      "INSERT INTO background_jobs (id, status, command, args, expires_at) VALUES (?, 'running', ?, ?, ?)"
    ) as any;
    stmt.run(job.id, job.command, JSON.stringify(job.args), job.expires_at);
  }

  updateJob(id: string, updates: { status?: string, stdout?: Buffer, stderr?: Buffer, exit_code?: number }): void {
    const sets: string[] = [];
    const params: any[] = [];
    if (updates.status) { sets.push("status = ?"); params.push(updates.status); }
    if (updates.stdout) { sets.push("stdout = ?"); params.push(updates.stdout); }
    if (updates.stderr) { sets.push("stderr = ?"); params.push(updates.stderr); }
    if (updates.exit_code !== undefined) { sets.push("exit_code = ?"); params.push(updates.exit_code); }

    if (sets.length === 0) return;

    params.push(id);
    const sql = `UPDATE background_jobs SET ${sets.join(", ")} WHERE id = ?`;
    // We don't use memoized stmt here because the SQL changes based on fields updated
    this.db.prepare(sql).run(...params);
  }

  getJob(id: string): any {
    const stmt = this.stmt("SELECT * FROM background_jobs WHERE id = ?") as any;
    return stmt.get(id);
  }

  listJobs(): any[] {
    const stmt = this.stmt("SELECT id, status, command, args, created_at, expires_at FROM background_jobs ORDER BY created_at DESC") as any;
    return stmt.all();
  }

  cleanupExpiredJobs(): number {
    const stmt = this.stmt("DELETE FROM background_jobs WHERE expires_at < CURRENT_TIMESTAMP") as any;
    const result = stmt.run();
    return (result as any).changes;
  }
}
