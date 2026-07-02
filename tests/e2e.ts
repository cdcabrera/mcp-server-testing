import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function runTest() {
  console.log('Starting E2E test...');

  // Using the current directory as the root for the server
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
          console.log(`Received response for ID ${response.id}`);

          if (response.id === 1) { // initialize
            assert.ok(response.result, 'Initialize should return a result');
            // Send notifications/initialized (no ID as it's a notification)
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');
            sendRequest('tools/list');
          } else if (response.id === 2) { // tools/list
            const tools = response.result.tools;
            const toolNames = tools.map((t: any) => t.name);
            const expectedTools = ['list_directory', 'read_file', 'search_files', 'write_files', 'update_file', 'git_log', 'git_show', 'git_diff', 'fetch_url'];
            for (const name of expectedTools) {
              assert.ok(toolNames.includes(name), `Missing tool: ${name}`);
            }
            console.log('Tool listing verified.');

            // Test validation error (missing required path)
            sendRequest('tools/call', {
              name: 'list_directory',
              arguments: {}
            });
          } else if (response.id === 3) { // tools/call (validation error)
            assert.ok(response.result?.isError, 'Should have returned isError: true for invalid arguments');
            assert.ok(response.result.content[0].text.includes('validation error'), 'Error message should mention validation error');
            console.log('Validation error verified.');

            // Test success (valid list_directory)
            sendRequest('tools/call', {
              name: 'list_directory',
              arguments: { path: '.' }
            });
          } else if (response.id === 4) { // tools/call (success)
            assert.ok(response.result, 'Should have returned a result');
            assert.ok(Array.isArray(response.result.content), 'Result should have content array');
            console.log('Tool execution verified.');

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

runTest().then(() => {
  console.log('E2E test completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('E2E test failed:', err);
  process.exit(1);
});
