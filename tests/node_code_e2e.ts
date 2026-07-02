import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const rootDir = path.resolve(__dirname, '..');

async function testNodeCode() {
  console.log('Starting Node Code E2E test...');
  
  const server = spawn('node', [serverPath, rootDir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: rootDir, ENABLE_NODE: 'true' }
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
          const id = response.id;

          if (id === 1) { // initialize
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');
            
            // Test node tool with 'code' parameter - SYNC
            sendRequest('tools/call', {
              name: 'node',
              arguments: { 
                code: "console.log('hello from node code tool')"
              }
            });
          } else if (id === 2) { // node sync response
            assert.ok(!response.result.isError, 'node sync should succeed');
            assert.ok(response.result.content[0].text.includes('hello from node code tool'), 'Output should contain expected string');
            console.log('Node sync with code parameter verified.');

            // Test node tool with 'code' parameter - ASYNC
            sendRequest('tools/call', {
              name: 'node',
              arguments: { 
                code: "setTimeout(() => console.log('hello from async node code tool'), 500)",
                async: true
              }
            });
          } else if (id === 3) { // node async response
            assert.ok(!response.result.isError, 'node async should succeed starting');
            const text = response.result.content[0].text;
            const match = text.match(/jobId: "([a-f0-9]+)"/);
            assert.ok(match, 'Should return a jobId');
            const jobId = match[1];
            console.log(`Started async job ${jobId}, waiting for it to finish...`);

            // Poll for status
            const poll = setInterval(() => {
              sendRequest('tools/call', {
                name: 'get_async_job_status',
                arguments: { jobId }
              });
            }, 500);

            (global as any).pollInterval = poll;
          } else if (response.result && response.result.content && response.result.content[0].text.includes('Status:')) {
            const text = response.result.content[0].text;
            if (text.includes('Status: completed') || text.includes('Status: failed')) {
              clearInterval((global as any).pollInterval);
              console.log('Job finished with status:', text);
              if (text.includes('Status: completed')) {
                assert.ok(text.includes('hello from async node code tool'), 'Output should contain expected string');
                console.log('Node async with code parameter verified.');
                clearTimeout(timeout);
                server.kill();
                resolve();
              } else {
                reject(new Error(`Job failed: ${text}`));
              }
            }
          }
        } catch (e) {
          console.error('Error:', e);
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

testNodeCode().catch(err => {
  console.error(err);
  process.exit(1);
});
