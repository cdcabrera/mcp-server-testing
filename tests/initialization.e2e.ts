import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import packageJson from "../package.json" with { type: "json" };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testInitialization() {
  console.log('Starting Initialization E2E test...');

  const server = spawn('node', [serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: '.' }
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
      reject(new Error('Test timed out after 10s'));
    }, 10000);

    server.stdout.on('data', (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const response = JSON.parse(line);
          if (response.id === 1) { // initialize
            console.log('Received initialize response');
            assert.ok(response.result, 'Initialize should return a result');

            // Verify name change
            assert.strictEqual(response.result.serverInfo.name, packageJson.name);

            // Verify instructions
            assert.ok(response.result.instructions, 'Result should contain instructions');
            assert.ok(response.result.instructions.includes('file reads'), 'Instructions should include file reads');
            assert.ok(!response.result.instructions.includes('accessing node, npm'), 'Instructions should NOT include node by default');
            assert.ok(!response.result.instructions.includes('writes and updates'), 'Instructions should NOT include writes by default');

            // Verify capabilities
            assert.ok(response.result.capabilities, 'Result should contain capabilities');
            assert.ok(response.result.capabilities.tools, 'Capabilities should include tools');

            console.log('Initialization verified successfully!');

            sendRequest('tools/list');
          } else if (response.id === 2) { // tools/list
            console.log('Received tools/list response');
            const tools = response.result.tools;
            const searchFilesTool = tools.find((t: any) => t.name === 'search_files');
            assert.ok(searchFilesTool, 'search_files tool should exist');
            assert.strictEqual(searchFilesTool.description, 'Search (grep) a directory and files recursively async for strings and content.');

            console.log('Tool description verified!');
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

    // Start by sending initialize request
    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

testInitialization().then(() => {
  console.log('Initialization E2E test completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Initialization E2E test failed:', err);
  process.exit(1);
});
