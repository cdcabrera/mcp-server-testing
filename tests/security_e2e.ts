import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const rootDir = path.resolve(__dirname, '..'); // mcp-server directory

async function testSecurity() {
  console.log('Starting Security (Path Traversal) E2E test...');

  const server = spawn('node', [serverPath, rootDir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { 
        ...process.env, 
        ROOT_DIRECTORY: rootDir, 
        ENABLE_NODE: 'true',
        ENABLE_PODMAN: 'true'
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
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');
            
            // 1. Test path traversal in list_directory
            sendRequest('tools/call', {
              name: 'list_directory',
              arguments: { path: '../../' }
            });
          } else if (response.id === 2) { // list_directory traversal
            assert.ok(response.error || response.result?.isError, 'Should return error for path traversal');
            const errorText = response.error?.message || response.result.content[0].text;
            assert.ok(errorText.includes('Access denied') || errorText.includes('outside the root directory'), `Unexpected error message: ${errorText}`);
            console.log('list_directory path traversal blocked.');

            // 2. Test path traversal in run_async_command cwd
            sendRequest('tools/call', {
              name: 'run_async_command',
              arguments: { command: 'ls', args: [], cwd: '../../' }
            });
          } else if (response.id === 3) { // run_async_command traversal
            // run_async_command uses CommandExecutor which throws McpError if validation fails.
            // When McpError is thrown in tool handler, it's caught and returned as JSON-RPC error or isError: true depending on implementation.
            // In server.ts, tool handlers are wrapped.
            assert.ok(response.error || response.result?.isError, 'Should return error for run_async_command path traversal');
            console.log('run_async_command path traversal blocked.');

            // 3. Test node tool with traversal in cwd (if supported)
            sendRequest('tools/call', {
              name: 'node',
              arguments: { args: ['-v'], cwd: '../../' }
            });
          } else if (response.id === 4) { // node traversal
            assert.ok(response.error || response.result?.isError, 'Should return error for node path traversal');
            console.log('node tool path traversal blocked.');

            // 4. Test sibling directory traversal attempt
            // If rootDir is /.../mcp-server, try /.../mcp-server-sibling
            const siblingPath = rootDir + '-sibling';
            sendRequest('tools/call', {
              name: 'list_directory',
              arguments: { path: siblingPath }
            });
          } else if (response.id === 5) { // sibling traversal
            assert.ok(response.error || response.result?.isError, 'Should return error for sibling path traversal');
            console.log('sibling directory traversal blocked.');
            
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

    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

testSecurity().then(() => {
  console.log('Security E2E tests completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Security E2E tests failed:', err);
  process.exit(1);
});
