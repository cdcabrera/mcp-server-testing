import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testErrorHandling() {
  console.log('Starting Error Handling E2E test...');

  const server = spawn('node', [serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { 
        ...process.env, 
        ROOT_DIRECTORY: '.', 
        ENABLE_NODE: 'true',
        ENABLE_PROJECT: 'true'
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
      reject(new Error('Test timed out after 15s'));
    }, 15000);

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
            
            // 1. Test node tool failure
            sendRequest('tools/call', {
              name: 'node',
              arguments: { args: ['tests/fixtures/fail.js'] }
            });
          } else if (response.id === 2) { // node failure
            assert.ok(response.result?.isError, 'Node tool should return isError: true');
            assert.ok(response.result.content[0].text.includes('Standard output before error'), 'Should include stdout');
            assert.ok(response.result.content[0].text.includes('Standard error message'), 'Should include stderr');
            console.log('Node tool error reporting verified.');

            // 2. Test npm failure (non-existent script)
            sendRequest('tools/call', {
              name: 'npm',
              arguments: { args: ['run', 'non-existent-script'] }
            });
          } else if (response.id === 3) { // npm failure
            assert.ok(response.result?.isError, 'NPM tool should return isError: true');
            assert.ok(response.result.content[0].text.includes('npm error') || response.result.content[0].text.includes('missing script'), 'Should include npm error message');
            console.log('NPM tool error reporting verified.');

            // 3. Test git failure (invalid revision)
            sendRequest('tools/call', {
              name: 'git_show',
              arguments: { path: '.', revision: 'invalid-rev-12345' }
            });
          } else if (response.id === 4) { // git failure
            assert.ok(response.result?.isError, 'Git tool should return isError: true for invalid revision');
            assert.ok(response.result.content[0].text.toLowerCase().includes('fatal') || response.result.content[0].text.toLowerCase().includes('stderr'), 'Should include git error output');
            console.log('Git tool error reporting verified.');

            // 4. Test filesystem failure (read non-existent file)
            // Note: readFile uses fs.readFile which we currently throw McpError for if it fails, 
            // but let's check what happens. 
            // Wait, looking at filesystem.ts:
            // catch (error: any) { throw new McpError(ErrorCode.InternalError, `Failed to read file: ${error.message}`); }
            // So this will return a JSON-RPC error, not a tool result with isError: true.
            // MCP spec says tools can return errors either way, but for "swallowed" errors we wanted isError: true.
            // Actually, for filesystem tools that use external commands (tree, fd, find, grep, diff, jq, yq), 
            // they use runCommand which DOES return isError: true.
            
            sendRequest('tools/call', {
              name: 'grep',
              arguments: { path: '.', args: ['--invalid-flag', 'pattern'] }
            });
          } else if (response.id === 5) { // grep failure
            assert.ok(response.result?.isError, 'Grep tool should return isError: true for invalid flag');
            assert.ok(response.result.content[0].text.includes('usage: grep') || response.result.content[0].text.includes('Stderr:'), 'Should include grep error output');
            console.log('Grep tool error reporting verified.');

            // 5. Test validation error
            sendRequest('tools/call', {
              name: 'list_directory',
              arguments: { path: 123 } // Wrong type
            });
          } else if (response.id === 6) { // validation error
             assert.ok(response.result?.isError, 'Should return isError: true for validation error');
             assert.ok(response.result.content[0].text.includes('validation error'), 'Should mention validation error');
             console.log('Validation error reporting verified.');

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

testErrorHandling().then(() => {
  console.log('Error Handling E2E tests completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Error Handling E2E tests failed:', err);
  process.exit(1);
});
