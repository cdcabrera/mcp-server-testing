import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function testSearchOptimization() {
  console.log('Starting Search Optimization E2E test...');

  const server = spawn('node', ['--experimental-sqlite', serverPath, '.'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { 
      ...process.env, 
      ROOT_DIRECTORY: '.',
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

            // 1. Test async search to see which tool it uses (should be git in this repo)
            sendRequest('tools/call', {
              name: 'search_files',
              arguments: {
                root_path: '.',
                query: 'McpServer',
                async: true
              }
            });
          } else if (response.id === 2) {
            const text = response.result.content[0].text;
            console.log('Async search response:', text);
            assert.ok(text.includes('using git'), 'Should use git grep in a git repo');
            
            // 2. Test search with exclude_dirs
            // We'll search for something that exists in node_modules but exclude it
            sendRequest('tools/call', {
              name: 'search_files',
              arguments: {
                root_path: '.',
                query: 'zod', // 'zod' will be in node_modules
                exclude_dirs: ['node_modules'],
                async: true
              }
            });
          } else if (response.id === 3) {
            const text = response.result.content[0].text;
            console.log('Async search with exclusion response:', text);
            assert.ok(text.includes('using git'), 'Should still use git grep');
            
            const match = text.match(/search "([a-f0-9]+)"/);
            const jobId = match ? match[1] : null;
            assert.ok(jobId, 'Should have extracted jobId from response text');

            // Wait for job to finish and check results
            setTimeout(() => {
                sendRequest('tools/call', {
                    name: 'get_async_job_status',
                    arguments: { jobId }
                });
            }, 3000);
          } else if (response.id === 4) {
             const text = response.result.content[0].text;
             console.log('Job results:', text);
             const lines = text.split('\n');
             const nodeModulesMatches = lines.filter(line => line.startsWith('node_modules/'));
             assert.strictEqual(nodeModulesMatches.length, 0, 'Should not contain results from files inside node_modules');
             
             // 3. Test ignore_binary: false
             const binaryPath = path.resolve(__dirname, 'test_binary.bin');
             fs.writeFileSync(binaryPath, Buffer.from([0, 1, 2, 0, 104, 101, 108, 108, 111, 0])); // contains 'hello'
             
             sendRequest('tools/call', {
                 name: 'search_files',
                 arguments: {
                     root_path: 'tests',
                     query: 'hello',
                     ignore_binary: false
                 }
             });
          } else if (response.id === 5) {
              const res = response.result;
              console.log('Search with ignore_binary: false results:', JSON.stringify(res, null, 2));
              const text = res.content[0].text;
              assert.ok(text.includes('test_binary.bin'), 'Should find match in binary file when ignore_binary is false');
              
              // Clean up
              const binaryPath = path.resolve(__dirname, 'test_binary.bin');
              if (fs.existsSync(binaryPath)) fs.unlinkSync(binaryPath);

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
      capabilities: { resources: {} },
      clientInfo: { name: 'test-client', version: '1.0.0' }
    });
  });
}

testSearchOptimization().then(() => {
  console.log('Search Optimization E2E test passed!');
  process.exit(0);
}).catch((err) => {
  console.error('Search Optimization E2E test failed:', err);
  process.exit(1);
});
