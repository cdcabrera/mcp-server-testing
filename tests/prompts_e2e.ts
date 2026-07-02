import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testPrompts() {
  console.log('Starting Prompts E2E test...');

  const server = spawn('node', ['--experimental-sqlite', serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { 
      ...process.env, 
      ROOT_DIRECTORY: '.',
      ENABLE_PROJECT: 'true',
      SCRATCHPAD_DB_PATH: ':memory:'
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
      reject(new Error('Test timed out after 30s'));
    }, 30000);

    server.stdout.on('data', async (data) => {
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

            // 1. List prompts
            sendRequest('prompts/list');
          } else if (response.id === 2) {
            const prompts = response.result.prompts;
            console.log('Prompts list:', JSON.stringify(prompts, null, 2));
            assert.ok(prompts.some((p: any) => p.name === 'record'), 'Should contain "record" prompt');
            
            const recordPrompt = prompts.find((p: any) => p.name === 'record');
            assert.ok(recordPrompt.arguments.some((a: any) => a.name === 'directions'), 'Should have "directions" argument');

            // 2. Get prompt
            sendRequest('prompts/get', {
              name: 'record',
              arguments: {
                directions: 'the plan we just went over'
              }
            });
          } else if (response.id === 3) {
            const messages = response.result.messages;
            console.log('Prompt messages:', JSON.stringify(messages, null, 2));
            assert.strictEqual(messages.length, 1);
            assert.strictEqual(messages[0].role, 'user');
            assert.ok(messages[0].content.text.includes('the plan we just went over'));
            assert.ok(messages[0].content.text.includes('record_decision'));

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

    sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { prompts: {} },
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

testPrompts().then(() => {
  console.log('Prompts E2E test passed!');
  process.exit(0);
}).catch((err) => {
  console.error('Prompts E2E test failed:', err);
  process.exit(1);
});
