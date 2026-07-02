import { spawn, execSync } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');
const rootDir = path.resolve(__dirname, '..');

function checkToolAvailable(cmd: string) {
  try {
    execSync(`${cmd} --version`, { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

const isPodmanAvailable = checkToolAvailable('podman');

async function testPodmanAsync() {
  if (!isPodmanAvailable) {
    console.log('Podman not available, skipping test.');
    return;
  }

  console.log('Starting Podman Async E2E test...');
  
  const server = spawn('node', [serverPath, rootDir], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: rootDir, ENABLE_PODMAN: 'true' }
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
            
            // Test podman tool with async: true
            sendRequest('tools/call', {
              name: 'podman',
              arguments: { 
                args: ['--version'],
                async: true
              }
            });
          } else if (id === 2) { // podman async response
            assert.ok(!response.result.isError, 'podman async should succeed starting');
            const text = response.result.content[0].text;
            const match = text.match(/jobId: "([a-f0-9]+)"/);
            assert.ok(match, 'Should return a jobId');
            const jobId = match[1];
            console.log(`Started podman job ${jobId}, waiting for it to finish...`);

            // Poll for status
            const poll = setInterval(() => {
              sendRequest('tools/call', {
                name: 'get_async_job_status',
                arguments: { jobId }
              });
            }, 1000);

            (global as any).pollInterval = poll;
          } else if (response.result && response.result.content && response.result.content[0].text.includes('Status:')) {
            const text = response.result.content[0].text;
            if (text.includes('Status: completed') || text.includes('Status: failed')) {
              clearInterval((global as any).pollInterval);
              console.log('Job finished with status:', text);
              if (text.includes('Status: completed')) {
                assert.ok(text.includes('podman version'), 'Output should contain "podman version"');
                console.log('Podman async verified.');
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

testPodmanAsync().catch(err => {
  console.error(err);
  process.exit(1);
});
