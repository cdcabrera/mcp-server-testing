import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const tempDbPath = path.resolve(__dirname, './temp_cleanup_test.db');

async function testJobCleanup() {
  console.log('Starting Job Cleanup Trigger E2E test...');

  if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);

  // Pre-populate DB with an expired job
  const db = new DatabaseSync(tempDbPath);
  db.exec(`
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
  db.prepare(`
    INSERT INTO background_jobs (id, status, command, args, expires_at)
    VALUES (?, 'completed', 'echo', '[]', ?)
  `).run('expired-job-id', '2000-01-01 00:00:00');
  db.close();

  const server = spawn('node', ['--experimental-sqlite', serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { 
      ...process.env, 
      ROOT_DIRECTORY: '.', 
      SCRATCHPAD_DB_PATH: tempDbPath,
      SCRATCHPAD_DB_PROJECT_ID: 'test-project'
    }
  });

  let messageId = 1;

  function sendRequest(method: string, params: any = {}) {
    const request = {
      jsonrpc: '2.0',
      id: messageId++,
      method,
      params
    };
    server.stdin.write(JSON.stringify(request) + '\n');
    return request.id;
  }

  return new Promise<void>((resolve, reject) => {
    let buffer = '';
    const timeout = setTimeout(() => {
      server.kill();
      if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
      reject(new Error('Test timed out after 20s'));
    }, 20000);

    server.stdout.on('data', async (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const response = JSON.parse(line);

          if (response.id === 1) { // initialize
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');

            // Verify expired job exists initially
            sendRequest('tools/call', {
              name: 'get_async_job_status',
              arguments: { jobId: 'expired-job-id' }
            });
          } else if (response.id === 2) {
            const text = response.result.content[0].text;
            console.log('Initial check response text:', text);
            assert.ok(text.includes('Status:'), 'Expired job should be found initially');
            console.log('Confirmed expired job exists before cleanup trigger');

            // Trigger cleanup by finishing a job
            sendRequest('tools/call', {
              name: 'run_async_command',
              arguments: {
                command: 'echo',
                args: ['trigger-cleanup']
              }
            });
          } else if (response.id === 3) {
             // Job started, now wait for completion (list changed notification)
          } else if (response.method === 'notifications/resources/list_changed') {
            console.log('Received list_changed, cleanup should have run');
            // Now check if expired job is gone
            sendRequest('tools/call', {
              name: 'get_async_job_status',
              arguments: { jobId: 'expired-job-id' }
            });
          } else if (response.id === 4) {
            const text = response.result.content[0].text;
            assert.ok(text.includes('Job expired-job-id not found'), `Job should have been cleaned up, got: ${text}`);
            console.log('Verified expired job was successfully cleaned up!');

            clearTimeout(timeout);
            server.kill();
            if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
            resolve();
          }
        } catch (e) {
          console.error('Error in test logic:', e);
          clearTimeout(timeout);
          server.kill();
          if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
          reject(e);
        }
      }
    });

    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { resources: {} },
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

testJobCleanup().then(() => {
  console.log('Job Cleanup Trigger E2E test passed!');
  process.exit(0);
}).catch((err) => {
  console.error('Job Cleanup Trigger E2E test failed:', err);
  process.exit(1);
});
