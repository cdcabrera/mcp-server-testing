import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testInstructions(env: Record<string, string>, expectedIncludes: string[], expectedExcludes: string[]) {
  console.log(`Testing instructions with env: ${JSON.stringify(env)}`);

  const server = spawn('node', [serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOT_DIRECTORY: '.', ...env }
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
          if (response.id === 1) { // initialize
            const instructions = response.result.instructions;
            assert.ok(instructions, 'Result should contain instructions');
            
            for (const expected of expectedIncludes) {
              assert.ok(instructions.includes(expected), `Instructions should include: "${expected}"`);
            }
            
            for (const unexpected of expectedExcludes) {
              assert.ok(!instructions.includes(unexpected), `Instructions should NOT include: "${unexpected}"`);
            }
            
            console.log('Instructions verified!');
            clearTimeout(timeout);
            server.kill();
            resolve();
          }
        } catch (e) {
          clearTimeout(timeout);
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

async function runTests() {
  // Case 1: Default
  await testInstructions({}, 
    ['file reads', 'basic git readonly operations'], 
    ['accessing node and npm', 'writes and updates', 'recording and searching decision planning and logs']
  );

  // Case 2: All enabled
  await testInstructions({
    ENABLE_NODE: 'true',
    ALLOW_WRITE: 'true',
    ENABLE_PROJECT: 'true'
  }, 
    ['accessing node and npm', 'writes and updates', 'recording and searching decision planning and logs'], 
    []
  );

  // Case 3: Partial
  await testInstructions({
    ALLOW_WRITE: 'true'
  }, 
    ['writes and updates'], 
    ['accessing node and npm', 'recording and searching decision planning and logs']
  );
}

runTests().then(() => {
  console.log('All instruction tests passed!');
  process.exit(0);
}).catch((err) => {
  console.error('Instruction tests failed:', err);
  process.exit(1);
});
