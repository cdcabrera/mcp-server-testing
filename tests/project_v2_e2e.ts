import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { execSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const testDir = path.resolve(__dirname, 'test-project-v2-env');
const dbPath = path.resolve(testDir, 'test.db');

async function setupTestDir() {
  await fs.mkdir(testDir, { recursive: true });
}

async function cleanupTestDir() {
  await fs.rm(testDir, { recursive: true, force: true });
}

async function runProjectV2Test() {
  console.log('Starting Project V2 E2E test...');
  await setupTestDir();

  // 1. Test mandatory SCRATCHPAD_DB_PROJECT_ID for persistence
  console.log('Verifying SCRATCHPAD_DB_PROJECT_ID enforcement...');
  const failServer = spawn("node", [serverPath, testDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ROOT_DIRECTORY: testDir,
      ALLOW_WRITE: 'true',
      ENABLE_PROJECT: 'true',
      SCRATCHPAD_DB_PATH: dbPath
      // SCRATCHPAD_DB_PROJECT_ID is missing
    }
  });

  const failureOccurred = await new Promise((resolve) => {
    let errorOutput = '';
    failServer.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });
    failServer.on('exit', (code) => {
      resolve(code !== 0 && errorOutput.includes('SCRATCHPAD_DB_PROJECT_ID is required'));
    });
    // Set a timeout just in case
    setTimeout(() => {
        failServer.kill();
        resolve(false);
    }, 5000);
  });

  assert.ok(failureOccurred, 'Server should fail when SCRATCHPAD_DB_PROJECT_ID is missing for persistent DB');
  console.log('Enforcement verified.');

  // 2. Start server correctly
  const projectId = 'test-project-v2';
  const server = spawn('node', [serverPath, testDir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env,
      ROOT_DIRECTORY: testDir,
      ALLOW_WRITE: 'true',
      ENABLE_PROJECT: 'true',
      SCRATCHPAD_DB_PATH: dbPath,
      SCRATCHPAD_DB_PROJECT_ID: projectId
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
      reject(new Error('Test timed out after 20s'));
    }, 20000);

    let recordedId: number;
    let recordHash: string;

    server.stdout.on('data', async (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim() || line.startsWith('General MCP Server')) continue;
        try {
          const response = JSON.parse(line);

          if (response.id === 1) { // initialize response
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');

            // Write a file to trigger automatic snapshot and cross-linking
            sendRequest('tools/call', {
              name: 'write_files',
              arguments: {
                files: [{ path: 'v2-test.txt', content: 'V2 Test Content\nLine 2\n' }],
                description: 'Initial V2 file'
              }
            });
          } else if (response.id === 2) { // write_files response
            assert.ok(!response.result.isError, 'File write should succeed');

            // Give time for background logging
            setTimeout(() => {
                sendRequest('tools/call', {
                    name: 'get_decision_log',
                    arguments: { limit: 1 }
                });
            }, 1000);
          } else if (response.id === 3) { // get_decision_log response
            const results = JSON.parse(response.result.content[0].text);
            assert.ok(results.length > 0, 'Should have recorded a decision');
            const decision = results[0];
            recordedId = decision.id;

            assert.ok(decision.git_diff.includes('records://'), 'Decision should contain a records:// link');
            const match = decision.git_diff.match(/records:\/\/([a-f0-9]+)/);
            assert.ok(match, 'Should find record hash in git_diff');
            recordHash = match[1];
            console.log(`Cross-link found: ${decision.git_diff}`);

            // 3. Test get_decision_entry with ID
            sendRequest('tools/call', {
                name: 'get_decision_entry',
                arguments: { id: recordedId }
            });
          } else if (response.id === 4) { // get_decision_entry (ID) response
            const text = response.result.content[0].text;
            assert.ok(text.includes('V2 Test Content'), 'Decision entry should include the linked record content');
            assert.ok(text.includes('--- Linked Record Content'), 'Should have the separator');
            console.log('get_decision_entry (ID) verified.');

            // 4. Test get_decision_entry with Hash
            sendRequest('tools/call', {
                name: 'get_decision_entry',
                arguments: { hash: recordHash }
            });
          } else if (response.id === 5) { // get_decision_entry (Hash) response
            const text = response.result.content[0].text;
            assert.strictEqual(text, 'V2 Test Content\nLine 2\n', 'Hash lookup should return exact content');
            console.log('get_decision_entry (Hash) verified.');

            // 5. Test MCP Resource resolution
            sendRequest('resources/read', {
                uri: `records://${recordHash}`
            });
          } else if (response.id === 6) { // resources/read response
            const content = response.result.contents[0];
            assert.strictEqual(content.uri, `records://${recordHash}`);
            assert.strictEqual(content.text, 'V2 Test Content\nLine 2\n');
            console.log('MCP Resource resolution verified.');

            // 6. Test manual record_decision with git_diff
            sendRequest('tools/call', {
                name: 'record_decision',
                arguments: {
                    title: 'Manual with diff',
                    description: 'Testing manual diff storage',
                    git_diff: 'Manual diff content'
                }
            });
          } else if (response.id === 7) { // manual record_decision response
            assert.ok(response.result.content[0].text.includes('Decision recorded'), 'Manual decision should be recorded');

            // Verify it was stored correctly
            sendRequest('tools/call', {
                name: 'search_decisions',
                arguments: { query: 'Manual diff content' }
            });
          } else if (response.id === 8) { // search_decisions response
            const results = JSON.parse(response.result.content[0].text);
            assert.ok(results.length > 0, 'Should find the manual decision by diff content');
            assert.strictEqual(results[0].git_diff, 'Manual diff content');
            console.log('Manual decision with diff verified.');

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

    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

runProjectV2Test().then(() => {
  console.log('Project V2 E2E tests completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Project V2 E2E tests failed:', err);
  process.exit(1);
});
