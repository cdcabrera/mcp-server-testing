import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { execSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const testDir = path.resolve(__dirname, 'test-project-env');

async function setupTestDir() {
  await fs.mkdir(testDir, { recursive: true });
  try {
    execSync('git init', { cwd: testDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: testDir, stdio: 'ignore' });
    execSync('git config user.name "Test User"', { cwd: testDir, stdio: 'ignore' });
  } catch (e) {
    console.warn('Git init failed, skipping git-specific tests');
  }
}

async function cleanupTestDir() {
  await fs.rm(testDir, { recursive: true, force: true });
}

async function runProjectTest() {
  console.log('Starting Project E2E test...');
  await setupTestDir();

  const server = spawn('node', [serverPath, testDir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: testDir, ALLOW_WRITE: 'true', ENABLE_PROJECT: 'true' }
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
      reject(new Error('Test timed out after 15s'));
    }, 15000);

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

            // 1. Record a manual decision
            sendRequest('tools/call', {
              name: 'record_decision',
              arguments: {
                title: 'Test Manual Decision',
                description: 'Decided to test the project tools',
                category: 'manual'
              }
            });
          } else if (response.id === 2) { // record_decision response
            assert.ok(response.result.content[0].text.includes('Decision recorded with ID'), 'Manual decision should be recorded');
            console.log('Manual decision recorded.');

            // 2. Write a file to trigger background logging
            sendRequest('tools/call', {
              name: 'write_files',
              arguments: {
                files: [{ path: 'test.txt', content: 'Initial content\n' }]
              }
            });
          } else if (response.id === 3) { // write_files response
            assert.ok(!response.result.isError, 'File write should succeed');
            console.log('File written.');

            // Give some time for background logging to finish
            setTimeout(() => {
                // 3. Search for decisions
                sendRequest('tools/call', {
                    name: 'search_decisions',
                    arguments: { query: 'Modified' }
                });
            }, 1000);
          } else if (response.id === 4) { // search_decisions response
            const results = JSON.parse(response.result.content[0].text);
            assert.ok(results.length > 0, 'Should find at least one decision (from write_files)');
            assert.ok(results.some((r: any) => r.title.includes('Modified')), 'Results should contain the background log');
            console.log('Search for "Modified" successful.');

            // 4. Update file and check for diff capture
            sendRequest('tools/call', {
                name: 'update_file',
                arguments: {
                    path: 'test.txt',
                    search: 'Initial content',
                    replace: 'Updated content'
                }
            });
          } else if (response.id === 5) { // update_file response
            assert.ok(!response.result.isError, 'File update should succeed');
            console.log('File updated.');

            setTimeout(() => {
                // 5. Search specifically for the update and check for diff
                sendRequest('tools/call', {
                    name: 'search_decisions',
                    arguments: { query: 'Updated content' }
                });
            }, 1000);
          } else if (response.id === 6) { // search_decisions for update
            const results = JSON.parse(response.result.content[0].text);
            assert.ok(results.length > 0, 'Should find the update decision');
            const updateDecision = results[0];
            assert.ok(updateDecision.title.includes('Updated file'), 'Should be the update decision');
            console.log('Update decision found.');

            // 6. Get decision log
            sendRequest('tools/call', {
                name: 'get_decision_log',
                arguments: { limit: 5 }
            });
          } else if (response.id === 7) { // get_decision_log response
            const results = JSON.parse(response.result.content[0].text);
            assert.ok(results.length >= 3, 'Log should contain at least 3 entries');
            console.log('Decision log retrieved successfully.');

            clearTimeout(timeout);
            server.kill();
            await cleanupTestDir();
            resolve();
          }
        } catch (e) {
          console.error('Error in test logic or parsing:', line, e);
          clearTimeout(timeout);
          server.kill();
          await cleanupTestDir();
          reject(e);
        }
      }
    });

    server.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    server.on('exit', (code) => {
      clearTimeout(timeout);
      if (code !== 0 && code !== null) {
        reject(new Error(`Server exited unexpectedly with code ${code}`));
      }
    });

    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

runProjectTest().then(async () => {
  console.log('Project E2E enabled tests completed successfully!');

  // Now verify that it's hidden when disabled
  console.log('Verifying Project tools are hidden when ENABLE_PROJECT is false...');
  await runProjectDisabledTest();
  console.log('Project tools successfully hidden when disabled.');

  process.exit(0);
}).catch((err) => {
  console.error('Project E2E tests failed:', err);
  process.exit(1);
});

async function runProjectDisabledTest() {
  await setupTestDir();
  const server = spawn('node', [serverPath, testDir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: testDir, ALLOW_WRITE: 'true', ENABLE_PROJECT: 'false' }
  });

  let messageId = 1;

  function sendRequest(method: string, params: any = {}) {
    const request = { jsonrpc: '2.0', id: messageId++, method, params };
    server.stdin.write(JSON.stringify(request) + '\n');
    return request.id;
  }

  return new Promise<void>((resolve, reject) => {
    let buffer = '';
    const timeout = setTimeout(() => {
      server.kill();
      reject(new Error('Disabled test timed out'));
    }, 10000);

    server.stdout.on('data', async (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const response = JSON.parse(line);
          if (response.id === 1) { // initialize response
            sendRequest('tools/list');
          } else if (response.id === 2) { // list_tools response
            const tools = response.result.tools;
            const projectTools = tools.filter((t: any) =>
              ['record_decision', 'search_decisions', 'get_decision_log'].includes(t.name)
            );
            assert.strictEqual(projectTools.length, 0, 'Project tools should not be visible when disabled');

            clearTimeout(timeout);
            server.kill();
            await cleanupTestDir();
            resolve();
          }
        } catch (e) {
          clearTimeout(timeout);
          server.kill();
          reject(e);
        }
      }
    });

    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}
