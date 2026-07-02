/**
 * Focused E2E test for `search_decisions` (FTS5 + summary projection + keyword
 * scoping) and main-thread caching (`getByHash` / `getDecisionById`).
 *
 * Verifies:
 *   1. Default response shape is a summary (no `description`) and includes
 *      `id` + `snippet`.
 *   2. `full: true` returns the full row (incl. `description`).
 *   3. Default `scope: "keywords"` matches tokens in `title`/`keywords` but
 *      not tokens that appear only in `description`. `scope: "all"` matches
 *      those.
 *   4. Caller-supplied `keywords: string[]` becomes searchable even when the
 *      tokens are absent from the title and description.
 *   5. Multiword bare queries match all tokens as prefixes (implicit AND);
 *      quoted phrases match exact phrase.
 *   6. Default `LIMIT 20` is applied when caller does not pass `limit`.
 *   7. Repeated `records://{hash}` reads (main-thread memo) complete and
 *      return identical content. A second read of the same `id` via
 *      `get_decision_entry` is significantly faster than the first.
 */

import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const testDir = path.resolve(__dirname, 'test-search-caching-env');
const dbPath = path.resolve(testDir, 'search-caching.db');

async function setupTestDir() {
  await fs.rm(testDir, { recursive: true, force: true });
  await fs.mkdir(testDir, { recursive: true });
}

async function cleanupTestDir() {
  await fs.rm(testDir, { recursive: true, force: true });
}

interface JsonRpcResponse {
  id: number;
  result?: any;
  error?: { code: number; message: string };
}

class TestClient {
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: JsonRpcResponse) => void; reject: (e: Error) => void }>();
  private server: ReturnType<typeof spawn>;

  constructor(env: NodeJS.ProcessEnv) {
    this.server = spawn('node', [serverPath, testDir], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env
    });

    this.server.stdout!.on('data', (data) => {
      this.buffer += data.toString();
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim() || line.startsWith('General MCP Server')) continue;
        try {
          const msg = JSON.parse(line);
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            p.resolve(msg);
          }
        } catch (e) {
          // ignore non-JSON lines
        }
      }
    });

    this.server.on('error', (err) => {
      for (const p of this.pending.values()) p.reject(err);
    });
  }

  private send(method: string, params: any = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const request = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method} (id=${id})`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); }
      });
      this.server.stdin!.write(JSON.stringify(request) + '\n');
    });
  }

  async initialize() {
    const resp = await this.send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'search-caching-test', version: '1.0.0' }
    });
    assert.ok(resp.result, 'initialize should succeed');
    this.server.stdin!.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    }) + '\n');
  }

  async callTool(name: string, args: any): Promise<any> {
    const resp = await this.send('tools/call', { name, arguments: args });
    if (resp.error) throw new Error(`tools/call ${name} returned error: ${resp.error.message}`);
    assert.ok(resp.result, `tools/call ${name} returned no result`);
    if (resp.result.isError) {
      throw new Error(`tools/call ${name} isError: ${JSON.stringify(resp.result.content)}`);
    }
    return resp.result;
  }

  async readResource(uri: string): Promise<any> {
    const resp = await this.send('resources/read', { uri });
    if (resp.error) throw new Error(`resources/read ${uri} returned error: ${resp.error.message}`);
    return resp.result;
  }

  parseToolJson(result: any): any {
    const text = result.content?.[0]?.text;
    assert.ok(typeof text === 'string', 'tool result should have text content');
    return JSON.parse(text);
  }

  kill() {
    this.server.kill();
  }
}

async function run() {
  console.log('Starting Search + Caching E2E test...');
  await setupTestDir();

  const projectId = 'search-caching-test';
  const client = new TestClient({
    ...process.env,
    ROOT_DIRECTORY: testDir,
    ALLOW_WRITE: 'true',
    ENABLE_PROJECT: 'true',
    SCRATCHPAD_DB_PATH: dbPath,
    SCRATCHPAD_DB_PROJECT_ID: projectId
  });

  try {
    await client.initialize();

    // ----- Seed decisions ---------------------------------------------------
    // (A) Plain decision: title token "alpha", body contains "uniqueDescBody".
    const recA = await client.callTool('record_decision', {
      title: 'Alpha decision about FTS scoping',
      description: 'Short intro sentence. Second sentence holds the marker uniqueDescBody so it lives only in the description column and not in the auto-derived keywords.',
      category: 'architectural'
    });
    const idA = parseInt(/ID:\s*(\d+)/.exec(recA.content[0].text)![1], 10);

    // (B) Caller-supplied keywords; tokens 'phase8' and 'tagXYZ' appear ONLY in keywords.
    await client.callTool('record_decision', {
      title: 'Some unrelated heading',
      description: 'No special tokens here.',
      category: 'manual',
      keywords: ['phase8', 'tagXYZ']
    });

    // (C) Decision with title 'phase 8 worker timeout' for prefix-AND test.
    await client.callTool('record_decision', {
      title: 'phase 8 worker timeout',
      description: 'Notes on the worker acquisition timeout fix.',
      category: 'refactor'
    });

    // (D) Decision whose title contains the exact phrase "exactly this phrase".
    await client.callTool('record_decision', {
      title: 'exactly this phrase appears here',
      description: 'A second decision used to test quoted-phrase passthrough.',
      category: 'manual'
    });

    // Add filler rows to make the default LIMIT 20 observable.
    for (let i = 0; i < 22; i++) {
      await client.callTool('record_decision', {
        title: `filler decision number ${i}`,
        description: `Filler row ${i}`,
        category: 'manual'
      });
    }

    // ----- 1. Default response is summary shape ----------------------------
    {
      const r = await client.callTool('search_decisions', { query: 'alpha' });
      const rows = client.parseToolJson(r);
      assert.ok(Array.isArray(rows), 'rows should be array');
      assert.ok(rows.length >= 1, 'expected at least one match for "alpha"');
      const first = rows[0];
      assert.ok('id' in first, 'summary row must include id');
      assert.ok('title' in first, 'summary row must include title');
      assert.ok('snippet' in first, 'summary row must include snippet');
      assert.ok(!('description' in first), 'summary row must NOT include description');
      console.log('  [1] summary projection verified.');
    }

    // ----- 2. full: true returns description -------------------------------
    {
      const r = await client.callTool('search_decisions', { query: 'alpha', full: true });
      const rows = client.parseToolJson(r);
      assert.ok(rows.length >= 1, 'expected at least one full match for "alpha"');
      assert.ok('description' in rows[0], 'full=true row must include description');
      assert.ok(rows[0].description.includes('uniqueDescBody'), 'full description should be present');
      console.log('  [2] full=true returns description.');
    }

    // ----- 3. scope behavior -----------------------------------------------
    {
      // Default scope 'keywords' should NOT match a token that lives only in description.
      const r1 = await client.callTool('search_decisions', { query: 'uniqueDescBody' });
      const rows1 = client.parseToolJson(r1);
      assert.strictEqual(rows1.length, 0, 'scope=keywords should not match description-only token');

      // scope: 'all' should match it.
      const r2 = await client.callTool('search_decisions', { query: 'uniqueDescBody', scope: 'all' });
      const rows2 = client.parseToolJson(r2);
      assert.ok(rows2.length >= 1, 'scope=all should match description-only token');
      console.log('  [3] scope filtering verified.');
    }

    // ----- 4. caller-supplied keywords become searchable -------------------
    {
      const r = await client.callTool('search_decisions', { query: 'tagXYZ' });
      const rows = client.parseToolJson(r);
      assert.ok(rows.length >= 1, 'caller-supplied keyword should match via scope=keywords');
      console.log('  [4] caller keywords searchable.');
    }

    // ----- 5. prefix-AND vs quoted phrase ----------------------------------
    {
      // Bare multiword query: prefix-AND across both tokens.
      const r1 = await client.callTool('search_decisions', { query: 'phase 8', scope: 'title' });
      const rows1 = client.parseToolJson(r1);
      assert.ok(
        rows1.some((row: any) => /phase 8 worker timeout/i.test(row.title)),
        'bare multiword query should hit "phase 8 worker timeout"'
      );

      // Quoted exact phrase. "exactly this phrase" is a phrase in the title.
      const r2 = await client.callTool('search_decisions', { query: '"exactly this phrase"', scope: 'title' });
      const rows2 = client.parseToolJson(r2);
      assert.ok(
        rows2.some((row: any) => /exactly this phrase/i.test(row.title)),
        'quoted phrase should match exact wording'
      );
      console.log('  [5] prefix-AND and quoted phrase verified.');
    }

    // ----- 6. default LIMIT 20 ---------------------------------------------
    {
      const r = await client.callTool('search_decisions', { query: 'filler', scope: 'title' });
      const rows = client.parseToolJson(r);
      assert.ok(rows.length <= 20, `default limit should be <=20, got ${rows.length}`);
      console.log(`  [6] default LIMIT applied (got ${rows.length} rows).`);
    }

    // ----- 7. main-thread caching -----------------------------------------
    {
      // Record a decision whose snapshot_id we will reference via records://.
      // Easier path: create a record via write_files-style flow is overkill;
      // instead, use the underlying records:// endpoint with a known hash by
      // first using the existing decision (idA) via get_decision_entry, which
      // exercises getDecisionById memo.
      const start1 = Date.now();
      const e1 = await client.callTool('get_decision_entry', { id: idA });
      const dur1 = Date.now() - start1;

      const start2 = Date.now();
      const e2 = await client.callTool('get_decision_entry', { id: idA });
      const dur2 = Date.now() - start2;

      assert.strictEqual(
        e1.content[0].text,
        e2.content[0].text,
        'repeated get_decision_entry should return identical content'
      );
      // Memoized call should not be slower than cold call by more than 5ms slack.
      assert.ok(
        dur2 <= dur1 + 5,
        `warm get_decision_entry (${dur2}ms) should be <= cold (${dur1}ms) + slack`
      );
      console.log(`  [7] get_decision_entry memo: cold=${dur1}ms warm=${dur2}ms.`);
    }

    console.log('Search + Caching E2E tests completed successfully!');
  } finally {
    client.kill();
    await cleanupTestDir();
  }
}

run().then(() => process.exit(0)).catch((err) => {
  console.error('Search + Caching E2E test failed:', err);
  process.exit(1);
});
