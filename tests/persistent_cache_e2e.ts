import { spawn } from 'node:child_process';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.resolve(__dirname, "./persistence_test.db");
const testFilePath = path.resolve(__dirname, "./temp_persistence_test.txt");
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function runTest() {
  console.log("Starting Persistent Cache E2E test...");

  function cleanup() {
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    if (fs.existsSync(`${dbPath}-shm`)) fs.unlinkSync(`${dbPath}-shm`);
    if (fs.existsSync(`${dbPath}-wal`)) fs.unlinkSync(`${dbPath}-wal`);
    if (fs.existsSync(testFilePath)) fs.unlinkSync(testFilePath);
  }

  cleanup();

  const fullContent = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5";
  fs.writeFileSync(testFilePath, fullContent);

  let messageId = 1;

  async function performSession(dbPath: string, step: number) {
    const server = spawn('node', ['--experimental-sqlite', serverPath, 'tests'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: {
        ...process.env,
        ROOT_DIRECTORY: __dirname,
        SCRATCHPAD_DB_PATH: dbPath,
        SCRATCHPAD_DB_PROJECT_ID: 'test-project',
        ALLOW_WRITE: 'true'
      }
    });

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
        reject(new Error(`Test timed out after 15s at step ${step}`));
      }, 15000);

      server.stdout.on('data', async (data) => {
        buffer += data.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const response = JSON.parse(line);
            console.log(`Received response for ID ${response.id}`);

            if (response.id % 10 === 1) { // initialize
              server.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/initialized'
              }) + '\n');

              if (step === 1) {
                console.log("1. Requesting summary...");
                sendRequest('tools/call', {
                  name: 'read_file',
                  arguments: { path: "temp_persistence_test.txt", detail: "summary" }
                });
              } else {
                console.log("3. Requesting full content (should be cached from previous session)...");
                sendRequest('tools/call', {
                  name: 'read_file',
                  arguments: { path: "temp_persistence_test.txt", detail: "full" }
                });
              }
            } else if (response.id % 10 === 2) {
              if (step === 1) {
                // Summary response
                assert.ok(response.result.content[0].text.includes("Line 1"), "Summary should include first line");
                console.log("Summary verified.");

                // Wait a bit for background caching to happen
                console.log("Waiting for background caching...");
                setTimeout(() => {
                  console.log("2. Requesting full content in same session...");
                  sendRequest('tools/call', {
                    name: 'read_file',
                    arguments: { path: "temp_persistence_test.txt", detail: "full" }
                  });
                }, 1000);
              } else {
                // Full response after restart
                assert.strictEqual(response.result.content[0].text, fullContent, "Full content should match after restart");
                console.log("Persistence verified.");
                clearTimeout(timeout);
                server.kill();
                resolve();
              }
            } else if (response.id % 10 === 3) {
              // Full response in same session
              assert.strictEqual(response.result.content[0].text, fullContent, "Full content should match");
              console.log("Full content verified.");
              clearTimeout(timeout);
              server.kill();
              resolve();
            }
          } catch (e) {
            console.error('Error in test logic or parsing:', line, e);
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

  try {
    // Run first session
    await performSession(dbPath, 1);

    // Run second session (restart)
    messageId = 11;
    await performSession(dbPath, 2);

    console.log("Persistent Cache E2E test completed successfully!");
  } finally {
    // Cleanup
    cleanup();
  }
}

runTest().catch(error => {
  console.error("Persistent Cache E2E test failed:", error);
  process.exit(1);
});
