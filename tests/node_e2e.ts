import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testWithNodeFlag(enabled: boolean) {
  console.log(`Starting E2E test with ENABLE_NODE=${enabled}...`);

  const server = spawn('node', [serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: '.', ENABLE_NODE: enabled.toString() }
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
      reject(new Error(`Test timed out after 10s (enabled=${enabled})`));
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
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');
            sendRequest('tools/list');
          } else if (response.id === 2) { // tools/list
            const tools = response.result.tools;
            const toolNames = tools.map((t: any) => t.name);

            if (enabled) {
              assert.ok(toolNames.includes('node'), 'Tool "node" should be present when ENABLE_NODE=true');
              assert.ok(toolNames.includes('npm'), 'Tool "npm" should be present when ENABLE_NODE=true');
              console.log('Node and NPM tools are present as expected.');

              // Call node tool
              sendRequest('tools/call', {
                name: 'node',
                arguments: { args: ['-v'] }
              });
            } else {
              assert.ok(!toolNames.includes('node'), 'Tool "node" should NOT be present when ENABLE_NODE=false');
              assert.ok(!toolNames.includes('npm'), 'Tool "npm" should NOT be present when ENABLE_NODE=false');
              console.log('Node and NPM tools are absent as expected.');
              clearTimeout(timeout);
              server.kill();
              resolve();
            }
          } else if (response.id === 3) { // tools/call (node -v)
            assert.ok(response.result, 'Should have returned a result');
            assert.ok(!response.result.isError, `Node execution failed: ${JSON.stringify(response.result)}`);
            assert.ok(response.result.content[0].text.startsWith('v'), 'Node -v output should start with "v"');
            console.log('Node execution verified.');

            // Test npm -v
            sendRequest('tools/call', {
              name: 'npm',
              arguments: { args: ['-v'] }
            });
          } else if (response.id === 4) { // tools/call (npm -v)
            assert.ok(response.result, 'Should have returned a result');
            assert.ok(!response.result.isError, `NPM execution failed: ${JSON.stringify(response.result)}`);
            // npm -v usually returns a version number string
            assert.ok(/^\d+\.\d+\.\d+/.test(response.result.content[0].text.trim()), `NPM version output should look like a version number, got: ${response.result.content[0].text}`);
            console.log('NPM execution verified.');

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

async function runTests() {
  await testWithNodeFlag(false);
  await testWithNodeFlag(true);
}

runTests().then(() => {
  console.log('Node E2E tests completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Node E2E tests failed:', err);
  process.exit(1);
});
