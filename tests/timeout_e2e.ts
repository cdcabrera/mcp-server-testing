import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testTimeout() {
  console.log('Starting Timeout E2E test...');

  const server = spawn('node', [serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { 
        ...process.env, 
        ROOT_DIRECTORY: '.', 
        ENABLE_NODE: 'true'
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
            
            // 1. Test node tool timeout
            sendRequest('tools/call', {
              name: 'node',
              arguments: { 
                args: ['tests/fixtures/slow.js'],
                timeout: 1
              }
            });
          } else if (response.id === 2) { // node timeout
            assert.ok(response.result?.isError, 'Node tool should return isError: true on timeout');
            assert.ok(response.result.content[0].text.includes('timed out after 1s'), `Error message should mention timeout, got: ${response.result.content[0].text}`);
            console.log('Node tool timeout verified.');

            // 2. Test system tool with extremely short timeout
            sendRequest('tools/call', {
              name: 'get_system_info',
              arguments: { 
                type: 'processes',
                timeout: 0.001 // 1ms - should almost certainly timeout
              }
            });
          } else if (response.id === 3) { // system tool timeout
            // On some systems it might be too fast even for 1ms if it's cached or something, 
            // but usually it should work.
            if (response.result?.isError) {
                assert.ok(response.result.content[0].text.includes('timed out after 0.001s'), 'Should mention timeout');
                console.log('System tool timeout verified.');
            } else {
                console.log('System tool was too fast for 1ms timeout, skipping assertion.');
            }

            // 3. Test list_directory with a valid path and short timeout
            sendRequest('tools/call', {
              name: 'list_directory',
              arguments: { 
                path: '.',
                recursive: true,
                timeout: 0.001
              }
            });
          } else if (response.id === 4) {
            // Success or timeout are both fine as long as it didn't crash
            if (response.result?.isError && response.result.content[0].text.includes('timed out')) {
                console.log('list_directory timeout verified.');
            } else {
                console.log('list_directory completed too fast for timeout.');
            }
            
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

testTimeout().then(() => {
  console.log('Timeout E2E tests completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Timeout E2E tests failed:', err);
  process.exit(1);
});
