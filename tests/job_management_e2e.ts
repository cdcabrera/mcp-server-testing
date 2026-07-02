import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const rootDir = path.resolve(__dirname, '..');

async function testJobManagement() {
  console.log('Starting Job Management E2E test...');
  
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
    let jobId: string;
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
          const id = response.id;

          if (id === 1) { // initialize
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');
            
            // 1. Start a long running job
            sendRequest('tools/call', {
              name: 'run_async_command',
              arguments: { 
                command: 'sleep',
                args: ['30']
              }
            });
          } else if (id === 2) { // start job response
            const text = response.result.content[0].text;
            const match = text.match(/jobId: "([a-f0-9]+)"/);
            assert.ok(match, 'Should return a jobId');
            jobId = match[1];
            console.log(`Started job ${jobId}`);

            // 2. List jobs via tool
            sendRequest('tools/call', {
              name: 'list_async_jobs',
              arguments: {}
            });
          } else if (id === 3) { // list_async_jobs response
            const text = response.result.content[0].text;
            assert.ok(text.includes(jobId), 'Job should be in the list');
            assert.ok(text.includes('sleep'), 'Title should include sleep');
            console.log('Job found in list_async_jobs output');

            // 3. Check jobs://list resource
            sendRequest('resources/read', {
              uri: 'jobs://list'
            });
          } else if (id === 4) { // resource read response
            const text = response.result.contents[0].text;
            assert.ok(text.includes(jobId), 'Job should be in the resource list');
            console.log('Job found in jobs://list resource');

            // 4. Stop the job
            sendRequest('tools/call', {
              name: 'stop_async_job',
              arguments: { jobId }
            });
          } else if (id === 5) { // stop_async_job response
            const text = response.result.content[0].text;
            if (!text.includes('Stopped background job')) {
              console.error('Stop job failed. Response:', JSON.stringify(response.result, null, 2));
            }
            assert.ok(text.includes('Stopped background job'), 'Should confirm job stopped');
            console.log('Stop job command confirmed');

            // 5. Verify status is stopped/failed
            sendRequest('tools/call', {
              name: 'get_async_job_status',
              arguments: { jobId }
            });
          } else if (id === 6) { // get_async_job_status final
            const text = response.result.content[0].text;
            assert.ok(text.includes('Status: stopped') || text.includes('Status: failed'), `Status should be stopped/failed, got: ${text}`);
            console.log('Job status verified as stopped');

            clearTimeout(timeout);
            server.kill();
            resolve();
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
      capabilities: { resources: {} },
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

testJobManagement().catch(err => {
  console.error(err);
  process.exit(1);
});
