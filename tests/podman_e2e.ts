import { spawn, execSync } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

// Helper to check if podman is actually available on the system
function checkToolAvailable(cmd: string) {
  try {
    execSync(`${cmd} --version`, { stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

const isPodmanAvailable = checkToolAvailable('podman');
const isPodmanComposeAvailable = checkToolAvailable('podman-compose') || checkToolAvailable('podman compose');

async function testWithPodmanFlag(enabled: boolean) {
  console.log(`Starting E2E test with ENABLE_PODMAN=${enabled}...`);

  const server = spawn('node', [serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: '.', ENABLE_PODMAN: enabled.toString() }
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

              if (enabled && isPodmanAvailable) {
              assert.ok(toolNames.includes('podman'), 'Tool "podman" should be present when ENABLE_PODMAN=true and podman is available');
              if (isPodmanComposeAvailable) {
                assert.ok(toolNames.includes('podman_compose'), 'Tool "podman_compose" should be present when ENABLE_PODMAN=true and podman-compose (or podman compose) is available');
              } else {
                assert.ok(!toolNames.includes('podman_compose'), 'Tool "podman_compose" should NOT be present when podman-compose is not available');
              }
              console.log('Podman tool(s) are present as expected.');

              // Call podman tool
              sendRequest('tools/call', {
                name: 'podman',
                arguments: { args: ['--version'] }
              });
            } else {
              assert.ok(!toolNames.includes('podman'), `Tool "podman" should NOT be present when ENABLE_PODMAN=${enabled} and isPodmanAvailable=${isPodmanAvailable}`);
              assert.ok(!toolNames.includes('podman_compose'), `Tool "podman_compose" should NOT be present when ENABLE_PODMAN=${enabled}`);
              console.log('Podman tool(s) are absent as expected.');
              clearTimeout(timeout);
              server.kill();
              resolve();
            }
          } else if (response.id === 3) { // tools/call (podman --version)
            assert.ok(response.result, 'Should have returned a result');
            assert.ok(!response.result.isError, `Podman execution failed: ${JSON.stringify(response.result)}`);
            assert.ok(response.result.content[0].text.includes('podman version'), 'Podman --version output should contain "podman version"');
            console.log('Podman execution verified.');

            if (isPodmanComposeAvailable) {
              sendRequest('tools/call', {
                name: 'podman_compose',
                arguments: { args: ['version'] }
              });
            } else {
              clearTimeout(timeout);
              server.kill();
              resolve();
            }
          } else if (response.id === 4) { // tools/call (podman_compose version)
            assert.ok(response.result, 'Should have returned a result');
            assert.ok(!response.result.isError, `Podman compose execution failed: ${JSON.stringify(response.result)}`);
            // podman-compose might return "podman-compose version" or "Docker Compose version" depending on the implementation
            assert.ok(response.result.content[0].text.toLowerCase().includes('version'), 'Podman compose version output should contain "version"');
            console.log('Podman compose execution verified.');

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
  await testWithPodmanFlag(false);
  await testWithPodmanFlag(true);
}

runTests().then(() => {
  console.log('Podman E2E tests completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Podman E2E tests failed:', err);
  process.exit(1);
});
