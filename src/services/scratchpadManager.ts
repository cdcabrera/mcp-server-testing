import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ScratchpadEntry, ScratchpadReadResult, ScratchpadService } from './scratchpadService.js';
import { memo } from '../utils/caching.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { getExpandedEnv, getMaxBuffer } from '../utils/helpers.js';
import { EventEmitter } from 'node:events';

/**
 * Simple concurrency-limited queue for managing asynchronous tasks.
 */
class AsyncFileQueue {
  private tasks: { task: () => Promise<any>; priority: number; resolve: Function; reject: Function }[] = [];
  private activeCount = 0;

  constructor(private maxConcurrency: number) {}

  async enqueue<T>(task: () => Promise<T>, priority: number = 0): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.tasks.push({ task, priority, resolve, reject });
      // Sort tasks by priority (higher number first)
      this.tasks.sort((a, b) => b.priority - a.priority);
      this.processNext();
    });
  }

  private async processNext() {
    if (this.activeCount >= this.maxConcurrency || this.tasks.length === 0) return;

    this.activeCount++;
    const { task, resolve, reject } = this.tasks.shift()!;
    try {
      const result = await task();
      resolve(result);
    } catch (err) {
      reject(err);
    } finally {
      this.activeCount--;
      this.processNext();
    }
  }
}

/**
 * Asynchronous proxy for the ScratchpadService that runs in a Worker thread.
 * This prevents heavy SQLite operations from blocking the main event loop.
 */
export class ScratchpadManager extends EventEmitter {
  private workers: Worker[] = [];
  private workerStates: { busy: boolean }[] = [];
  private nextId = 1;
  private pending = new Map<number, { resolve: Function; reject: Function; workerIndex: number }>();
  private queue: AsyncFileQueue;
  private readonly dbPath: string;
  private readonly maxDbSize?: number;
  private masterService?: ScratchpadService;
  private readonly numWorkers = 4;
  private workerRestarts: number[] = new Array(4).fill(0);
  private readonly MAX_RESTARTS = 5;
  private readonly keyPrefix: string = "";
  private readonly projectId: string;
  private activeJobs = new Map<string, ChildProcess>();
  private terminating = false;

  constructor(dbPath: string = ":memory:", maxDbSize?: number, rootDir?: string, projectId: string = "") {
    super();
    // If using in-memory DB, use a shared cache URI so all workers see the same data.
    // We use a unique name per instance to avoid collisions if multiple managers exist.
    if (dbPath === ":memory:") {
      const memId = randomBytes(8).toString('hex');
      this.dbPath = `file:memdb_${memId}?mode=memory&cache=shared`;
    } else {
      this.dbPath = dbPath;
    }
    this.maxDbSize = maxDbSize;
    this.projectId = projectId;
    this.queue = new AsyncFileQueue(this.numWorkers);

    if (rootDir) {
      // Use a short hash of the rootDir as a prefix to isolate keys between projects
      this.keyPrefix = `${path.basename(rootDir)}_${createHash('sha256').update(rootDir).digest('hex').substring(0, 8)}:`;
    }

    // Initialize the database once in the main thread to ensure schema is ready
    // and WAL mode is set before workers start.
    try {
      this.masterService = new ScratchpadService(this.dbPath, maxDbSize, true, projectId);
      // For shared memory DBs, we must keep at least one connection open 
      // otherwise the database is deleted when the last connection closes.
      if (!this.dbPath.includes("mode=memory")) {
        this.masterService.close();
        this.masterService = undefined;
      }
    } catch (err) {
      console.error("Main thread scratchpad initialization failed:", err);
      // We don't throw here to allow workers to try initializing themselves,
      // but it's a sign of potential issues.
    }

    for (let i = 0; i < this.numWorkers; i++) {
      this.startWorker(i);
    }
  }

  private startWorker(index: number) {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const isTs = import.meta.url.endsWith('.ts');
    const workerExt = isTs ? '.ts' : '.js';
    const workerPath = path.resolve(__dirname, `./scratchpadWorker${workerExt}`);

    const workerOptions: any = { workerData: { dbPath: this.dbPath, maxDbSize: this.maxDbSize, projectId: this.projectId } };
    if (isTs) {
      workerOptions.execArgv = ['--import', 'tsx/esm'];
    }

    const worker = new Worker(workerPath, workerOptions);
    this.workers[index] = worker;
    this.workerStates[index] = { busy: false };

    worker.on('message', (msg) => {
      const p = this.pending.get(msg.id);
      if (p) {
        if (msg.error) {
          p.reject(new Error(msg.error));
        } else {
          p.resolve(msg.result);
        }
        this.pending.delete(msg.id);
      }
    });

    worker.on('error', (err: any) => {
      console.error(`Scratchpad Worker ${index} error:`, err);
    });

    worker.on('exit', (code) => {
      if (code !== 0 && !this.terminating) {
        console.error(`Scratchpad Worker ${index} stopped with exit code ${code}`);
        // Reject tasks that were assigned to this worker
        this.rejectWorkerTasks(index, `Worker stopped with exit code ${code}`);

        // Restart worker after a delay if limit not reached
        if (this.workerRestarts[index] < this.MAX_RESTARTS) {
          this.workerRestarts[index]++;
          const delay = Math.min(1000 * Math.pow(2, this.workerRestarts[index]), 30000);
          console.error(`Restarting Scratchpad Worker ${index} in ${delay}ms (attempt ${this.workerRestarts[index]}/${this.MAX_RESTARTS})`);
          setTimeout(() => {
            if (this.workers[index] === worker && !this.terminating) {
              this.startWorker(index);
            }
          }, delay);
        } else {
          console.error(`Scratchpad Worker ${index} exceeded maximum restart attempts and will not be restarted.`);
        }
      }
    });
  }

  private rejectAllPending(reason: string) {
    for (const [id, p] of this.pending) {
      p.reject(new Error(reason));
    }
    this.pending.clear();
    this.workerStates.forEach(s => s.busy = false);
  }

  private rejectWorkerTasks(workerIndex: number, reason: string) {
    for (const [id, p] of this.pending) {
      if (p.workerIndex === workerIndex) {
        p.reject(new Error(reason));
        this.pending.delete(id);
      }
    }
    if (this.workerStates[workerIndex]) {
      this.workerStates[workerIndex].busy = false;
    }
  }

  // Maximum time to wait for a worker slot before giving up. Prevents indefinite
  // hangs if a worker's busy flag is left set due to a silently-dead worker or
  // a missed message round-trip.
  private readonly WORKER_ACQUIRE_TIMEOUT_MS = 20000;

  private async getAvailableWorkerIndex(): Promise<number> {
    const start = Date.now();
    while (true) {
      const index = this.workerStates.findIndex((s, i) => !s.busy && !!this.workers[i]);
      if (index !== -1) return index;
      if (Date.now() - start > this.WORKER_ACQUIRE_TIMEOUT_MS) {
        throw new Error(
          `Timed out after ${this.WORKER_ACQUIRE_TIMEOUT_MS}ms waiting for an available scratchpad worker ` +
          `(states: ${JSON.stringify(this.workerStates)}, pending: ${this.pending.size})`
        );
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  async set(key: string, content: string | Buffer, metadata?: object): Promise<string> {
    const prefixedKey = this.keyPrefix + key;
    const result = await this.queue.enqueue(() => this.send('set', { key: prefixedKey, content, metadata }), 5) as string;
    // Records are content-addressed; clear the cache so newly stored hashes resolve.
    this.getByHash.clear();
    return result;
  }

  async get(key: string): Promise<ScratchpadEntry | undefined> {
    const prefixedKey = this.keyPrefix + key;
    return this.queue.enqueue(() => this.send('get', { key: prefixedKey }), 1);
  }

  // Memoized: short TTL + cache only positive results. Records are content-addressed,
  // so a found entry is immutable for a given hash. `set`/`delete` clear the cache.
  getByHash = memo(
    (hash: string): Promise<ScratchpadEntry | undefined> =>
      this.queue.enqueue(() => this.send('getByHash', { hash }), 1),
    {
      expire: 10_000,
      cacheLimit: 256,
      cacheErrors: false,
      keyHash: (args) => (args as readonly [string])[0],
    }
  ) as ((hash: string) => Promise<ScratchpadEntry | undefined>) & { clear: () => void; delete: (key: unknown) => void };

  async search(keyOrHash: string, query: string, contextLines: number = 2): Promise<ScratchpadReadResult> {
    const prefixedKey = keyOrHash.includes(':') || keyOrHash.length === 40 ? keyOrHash : this.keyPrefix + keyOrHash;
    return this.queue.enqueue(() => this.send('search', { key: prefixedKey, query, contextLines }), 10);
  }

  async readRange(keyOrHash: string, startLine: number, endLine: number): Promise<ScratchpadReadResult> {
    const prefixedKey = keyOrHash.includes(':') || keyOrHash.length === 40 ? keyOrHash : this.keyPrefix + keyOrHash;
    return this.queue.enqueue(() => this.send('readRange', { key: prefixedKey, startLine, endLine }), 1);
  }

  async readSlice(keyOrHash: string, options: { range?: string; query?: string; contextLines?: number }): Promise<ScratchpadReadResult> {
    const prefixedKey = keyOrHash.includes(':') || keyOrHash.length === 40 ? keyOrHash : this.keyPrefix + keyOrHash;
    return this.queue.enqueue(() => this.send('readSlice', { key: prefixedKey, options }), 1);
  }

  async loadFromFile(key: string, filePath: string, metadata?: object): Promise<{ status: string; key: string; hash: string; diff?: string }> {
    const prefixedKey = this.keyPrefix + key;
    return this.queue.enqueue(() => this.send('loadFromFile', { key: prefixedKey, filePath, metadata }), 10);
  }

  async loadFromCommand(key: string, command: string, args: string[], cwd: string, metadata?: object): Promise<string> {
    const prefixedKey = this.keyPrefix + key;
    return this.queue.enqueue(() => this.send('loadFromCommand', { key: prefixedKey, command, args, cwd, metadata }), 10);
  }

  async loadFromCommands(key: string, executable: string, commandList: Array<{ command: string; args: string[] }>, cwd: string, metadata?: object): Promise<string> {
    const prefixedKey = this.keyPrefix + key;
    return this.queue.enqueue(() => this.send('loadFromCommands', { key: prefixedKey, executable, commandList, cwd, metadata }), 10);
  }

  async list(): Promise<Array<{ key: string; size: number; created_at: string }>> {
    const results = await this.queue.enqueue(() => this.send('list', {}), 1) as Array<{ key: string; size: number; created_at: string }>;
    if (!this.keyPrefix) return results;
    return results
      .filter(item => item.key.startsWith(this.keyPrefix))
      .map(item => ({ ...item, key: item.key.substring(this.keyPrefix.length) }));
  }

  async delete(key: string): Promise<boolean> {
    const prefixedKey = this.keyPrefix + key;
    const result = await this.queue.enqueue(() => this.send('delete', { key: prefixedKey }), 1) as boolean;
    this.getByHash.clear();
    return result;
  }

  async sync(keys?: string[]): Promise<Array<{ key: string; status: string; details?: string }>> {
    const prefixedKeys = keys ? keys.map(k => this.keyPrefix + k) : undefined;
    const results = await this.queue.enqueue(() => this.send('sync', { keys: prefixedKeys }), 1) as Array<{ key: string; status: string; details?: string }>;
    if (!this.keyPrefix) return results;
    return results.map(item => ({ ...item, key: item.key.startsWith(this.keyPrefix) ? item.key.substring(this.keyPrefix.length) : item.key }));
  }

  async saveToFile(key: string, filePath: string): Promise<void> {
    const prefixedKey = this.keyPrefix + key;
    return this.queue.enqueue(() => this.send('saveToFile', { key: prefixedKey, filePath }), 10);
  }

  async appendKeyToFile(key: string, filePath: string): Promise<void> {
    const prefixedKey = this.keyPrefix + key;
    return this.queue.enqueue(() => this.send('appendKeyToFile', { key: prefixedKey, filePath }), 10);
  }

  async writeContentToFile(content: string, filePath: string, append: boolean = false): Promise<void> {
    return this.queue.enqueue(() => this.send('writeContentToFile', { content, filePath, append }), 10);
  }

  async startJob(command: string, args: string[], cwd?: string): Promise<string> {
    const jobId = randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').substring(0, 19);

    await this.queue.enqueue(() => this.send('createJob', { job: { id: jobId, command, args, expires_at: expiresAt } }), 10);

    const child = spawn(command, args, {
      cwd: cwd || process.cwd(),
      env: getExpandedEnv()
    });

    this.activeJobs.set(jobId, child);

    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const maxBuffer = getMaxBuffer();
    let finished = false;

    const finish = (status: string, updates: { stdout?: Buffer, stderr?: Buffer, exit_code?: number } = {}) => {
      if (finished) return;
      finished = true;
      this.activeJobs.delete(jobId);
      
      this.updateJob(jobId, {
        status,
        stdout: updates.stdout ?? stdout,
        stderr: updates.stderr ?? stderr,
        exit_code: updates.exit_code ?? (status === 'completed' ? 0 : -1)
      }).then(() => {
        this.emit('jobFinished', jobId);
      }).catch(() => {
        this.emit('jobFinished', jobId);
      });
    };

    child.stdout.on('data', (data) => {
      stdout = Buffer.concat([stdout, data]);
      if (stdout.length > maxBuffer) {
        child.kill();
        finish('failed', { stderr: Buffer.concat([stderr, Buffer.from(`\nOutput exceeded ${maxBuffer} bytes.`)]) });
      }
    });

    child.stderr.on('data', (data) => {
      stderr = Buffer.concat([stderr, data]);
      if (stderr.length > maxBuffer) {
        child.kill();
        finish('failed', { stderr: Buffer.concat([stderr, Buffer.from(`\nOutput exceeded ${maxBuffer} bytes.`)]) });
      }
    });

    child.on('close', (code) => {
      finish(code === 0 ? 'completed' : 'failed', { exit_code: code ?? -1 });
    });

    child.on('error', (err) => {
      finish('failed', { stderr: Buffer.concat([stderr, Buffer.from(`\nError: ${err.message}`)]) });
    });

    return jobId;
  }

  async stopJob(id: string): Promise<boolean> {
    const child = this.activeJobs.get(id);
    if (child) {
      child.kill();
      this.activeJobs.delete(id);
      await this.updateJob(id, { status: 'stopped' });
      return true;
    }
    return false;
  }

  async updateJob(id: string, updates: any): Promise<void> {
    return this.queue.enqueue(() => this.send('updateJob', { id, updates }), 5);
  }

  async getJob(id: string): Promise<any> {
    return this.queue.enqueue(() => this.send('getJob', { id }), 1);
  }

  async listJobs(): Promise<any[]> {
    return this.queue.enqueue(() => this.send('listJobs', {}), 1);
  }

  async cleanupExpiredJobs(): Promise<number> {
    return this.queue.enqueue(() => this.send('cleanupExpiredJobs', {}), 1);
  }

  async recordDecision(decision: {
    project_id?: string;
    project_root: string;
    category: string;
    title: string;
    description: string;
    source_tool: string;
    file_paths?: string[];
    snapshot_id?: string;
    keywords?: string[];
  }): Promise<number> {
    const result = await this.queue.enqueue(() => this.send('recordDecision', { decision }), 5) as number;
    // New decision invalidates any cached id->row lookup (LRU may include placeholder ids).
    this.getDecisionById.clear();
    return result;
  }

  // Memoized: decisions are append-only. New rows clear the cache via `recordDecision`.
  getDecisionById = memo(
    (id: number): Promise<any> =>
      this.queue.enqueue(() => this.send('getDecisionById', { id }), 5),
    {
      cacheLimit: 512,
      cacheErrors: false,
      keyHash: (args) => String((args as readonly [number])[0]),
    }
  ) as ((id: number) => Promise<any>) & { clear: () => void; delete: (key: unknown) => void };

  async searchDecisions(filters: {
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
  }): Promise<any[]> {
    return this.queue.enqueue(() => this.send('searchDecisions', { filters }), 5);
  }

  private async send(action: string, payload: any): Promise<any> {
    const id = this.nextId++;
    const workerIndex = await this.getAvailableWorkerIndex();
    this.workerStates[workerIndex].busy = true;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          this.workerStates[workerIndex].busy = false;
          reject(new Error(`Scratchpad task '${action}' timed out after 25s`));
        }
      }, 25000); // 25s timeout (just under MCP 30s)

      this.pending.set(id, {
        workerIndex,
        resolve: (res: any) => {
          clearTimeout(timeout);
          this.workerStates[workerIndex].busy = false;
          resolve(res);
        },
        reject: (err: any) => {
          clearTimeout(timeout);
          this.workerStates[workerIndex].busy = false;
          reject(err);
        }
      });
      this.workers[workerIndex].postMessage({ id, action, payload });
    });
  }

  async terminate(): Promise<void> {
    this.terminating = true;
    // Kill all active background jobs
    for (const [jobId, child] of this.activeJobs) {
      try {
        child.kill();
      } catch (err) {
        console.error(`Error killing job ${jobId}:`, err);
      }
    }
    this.activeJobs.clear();

    if (this.masterService) {
      this.masterService.close();
      this.masterService = undefined;
    }

    await Promise.all(this.workers.map(w => w.terminate()));
  }
}
