import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testAsyncTool() {
  console.log('Starting Async Tools E2E test...');

  const server = spawn('node', ['--experimental-sqlite', serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: '.', ENABLE_NODE: 'true', ENABLE_PROJECT: 'true' }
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
    let jobId = '';
    let listChangedReceived = false;
    const timeout = setTimeout(() => {
      server.kill();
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

          if (response.method === 'notifications/resources/list_changed') {
            console.log('Received notifications/resources/list_changed');
            listChangedReceived = true;
            continue;
          }

          if (response.id === 1) { // initialize
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');

            // Call run_async_command
            sendRequest('tools/call', {
              name: 'run_async_command',
              arguments: {
                command: 'node',
                args: ['-e', 'setTimeout(() => console.log("async-output-marker"), 2000)']
              }
            });
          } else if (response.id === 2) { // run_async_command
            if (response.error) {
               console.error('Tool call failed:', response.error);
               throw new Error(`Tool call failed: ${response.error.message}`);
            }
            const text = response.result.content[0].text;
            assert.ok(text.includes('Started background job'), `Should confirm job started, got: ${text}`);
            const match = text.match(/jobId: "([a-f0-9]+)"/);
            assert.ok(match, 'You can monitor progress');
            jobId = match[1];
            console.log(`Job started with ID: ${jobId}`);

            // Peek at the resource immediately
            setTimeout(() => {
              sendRequest('resources/read', { uri: `results://${jobId}` });
            }, 500);
          } else if (response.id === 3) { // first resource read
            const text = response.result.contents[0].text;
            assert.ok(text.includes('Status: running'), 'Job should be running initially');
            console.log('Job status verified as "running" via resource');

            // Test get_async_job_status tool
            sendRequest('tools/call', {
              name: 'get_async_job_status',
              arguments: { jobId }
            });
          } else if (response.id === 4) { // get_async_job_status tool call
            const text = response.result.content[0].text;
            assert.ok(text.includes('Status: running'), 'Job should be running when checked via tool');
            console.log('Job status verified as "running" via tool');

            // Wait and read resource again
            setTimeout(() => {
              sendRequest('resources/read', { uri: `results://${jobId}` });
            }, 3000);
          } else if (response.id === 5) { // second resource read
            const text = response.result.contents[0].text;
            assert.ok(text.includes('Status: completed'), `Job should be completed, got: ${text}`);
            assert.ok(text.includes('async-output-marker'), 'Output should contain the marker');
            assert.ok(text.includes('Exit Code: 0'), 'Exit code should be 0');
            console.log('Job completion and output verified!');

            // Final verification via tool
            sendRequest('tools/call', {
              name: 'get_async_job_status',
              arguments: { jobId }
            });
          } else if (response.id === 6) { // get_async_job_status tool call (final)
            const text = response.result.content[0].text;
            assert.ok(text.includes('Status: completed'), `Job should be completed via tool, got: ${text}`);
            assert.ok(text.includes('async-output-marker'), 'Output should contain marker via tool');
            console.log('Final job status verified via tool!');

            // Call search_files with async: true
            sendRequest('tools/call', {
              name: 'search_files',
              arguments: {
                root_path: '.',
                query: 'async-output-marker',
                async: true
              }
            });
          } else if (response.id === 7) { // search_files async
            const text = response.result.content[0].text;
            assert.ok(text.includes('Started background search'), `Should confirm search started, got: ${text}`);
            const match = text.match(/jobId: "([a-f0-9]+)"/);
            assert.ok(match, 'You can monitor progress');
            const searchJobId = match[1];
            console.log(`Search job started with ID: ${searchJobId}`);

            assert.ok(listChangedReceived, 'Should have received notifications/resources/list_changed');

            clearTimeout(timeout);
            server.kill();
            resolve();
          }
        } catch (e) {
          console.error('Error in test logic:', e);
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

    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { resources: {} },
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

testAsyncTool().then(() => {
  console.log('Async Tools E2E test passed!');
  process.exit(0);
}).catch((err) => {
  console.error('Async Tools E2E test failed:', err);
  process.exit(1);
});
