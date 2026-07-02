import { spawn, execSync } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '../dist/index.js');

async function runComprehensiveTest() {
  console.log('Starting Comprehensive Tools E2E test...');

  // Create a temporary directory for the test to avoid dependency on the project's own git history
  const rawTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-test-'));
  const tempDir = await fs.realpath(rawTempDir);
  console.log(`Using temporary directory: ${tempDir}`);

  try {
    // Initialize a dummy git repository in the temp directory
    execSync('git init', { cwd: tempDir });
    execSync('git config user.email "test@example.com"', { cwd: tempDir });
    execSync('git config user.name "Test User"', { cwd: tempDir });
    await fs.writeFile(path.join(tempDir, 'initial.txt'), 'initial content');
    execSync('git add initial.txt', { cwd: tempDir });
    execSync('git commit -m "initial commit"', { cwd: tempDir });

    // Create temporary files for diff test
    const file1 = path.join(tempDir, 'temp_test_1.txt');
    const file2 = path.join(tempDir, 'temp_test_2.txt');
    await fs.writeFile(file1, 'line 1\nline 2\n');
    await fs.writeFile(file2, 'line 1\nline 2 changed\n');

    // Create a dummy package.json for get_file_info and read_file tests
    const pkgPath = path.join(tempDir, 'mcp-server', 'package.json');
    await fs.mkdir(path.dirname(pkgPath), { recursive: true });
    await fs.writeFile(pkgPath, JSON.stringify({ name: 'mcp-server', version: '0.1.0' }));

    // Create a dummy file for grep test
    const srcDir = path.join(tempDir, 'mcp-server', 'src');
    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(path.join(srcDir, 'server.ts'), 'class McpServerWrapper {}');

    const server = spawn('node', [serverPath, tempDir], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, ROOT_DIRECTORY: tempDir, ALLOW_WRITE: 'true' }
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

  await new Promise<void>((resolve, reject) => {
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
          const id = response.id;

          if (id === 1) { // initialize
            server.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/initialized'
            }) + '\n');
            sendRequest('tools/list');
          } else if (id === 2) { // tools/list
            const tools = response.result.tools.map((t: any) => t.name);
            console.log('Available tools:', tools.join(', '));
            
            // 1. Test get_file_info
            sendRequest('tools/call', {
              name: 'get_file_info',
              arguments: { path: 'mcp-server/package.json' }
            });
          } else if (id === 3) { // get_file_info response
            assert.ok(!response.result.isError, 'get_file_info should succeed');
            assert.ok(response.result.content[0].text.includes('File info:'), 'Output should contain file info');
            console.log('get_file_info verified.');

            // 2. Test read_file with jq query
            sendRequest('tools/call', {
              name: 'read_file',
              arguments: { path: 'mcp-server/package.json', query: '.name' }
            });
          } else if (id === 4) { // read_file with jq response
            assert.ok(!response.result.isError, 'read_file with jq should succeed');
            assert.ok(response.result.content[0].text.includes('mcp-server'), 'Should return package name');
            console.log('read_file with jq verified.');

            // 3. Test grep recursive
            sendRequest('tools/call', {
              name: 'grep',
              arguments: { path: 'mcp-server/src', args: ['-r', 'McpServerWrapper'] }
            });
          } else if (id === 5) { // grep response
            assert.ok(!response.result.isError, 'grep should succeed');
            assert.ok(response.result.content[0].text.includes('server.ts'), 'Should find match in server.ts');
            console.log('grep verified.');

            // 4. Test diff
            sendRequest('tools/call', {
              name: 'diff',
              arguments: { path1: 'temp_test_1.txt', path2: 'temp_test_2.txt' }
            });
          } else if (id === 6) { // diff response
            // diff might return 0 or 1 depending on exit code, but we check if it's an error from MCP
            assert.ok(!response.result.isError, 'diff tool itself should succeed');
            assert.ok(response.result.content[0].text.includes('line 2 changed'), 'Diff output should show change');
            console.log('diff verified.');

            // 5. Test git_query status
            sendRequest('tools/call', {
              name: 'git_query',
              arguments: { subcommand: 'status', path: '.' }
            });
          } else if (id === 7) { // git_query status response
            assert.ok(!response.result.isError, 'git_query status should succeed');
            assert.ok(response.result.content[0].text.includes('On branch') || response.result.content[0].text.includes('HEAD'), 'Should return git status');
            console.log('git_query status verified.');

            // 6. Test git_query branch
            sendRequest('tools/call', {
              name: 'git_query',
              arguments: { subcommand: 'branch', path: '.', args: ['--list'] }
            });
          } else if (id === 8) { // git_query branch response
            assert.ok(!response.result.isError, 'git_query branch should succeed');
            console.log('git_query branch verified.');

            // 7. Test get_system_info processes
            sendRequest('tools/call', {
              name: 'get_system_info',
              arguments: { type: 'processes' }
            });
          } else if (id === 9) { // get_system_info processes response
            assert.ok(!response.result.isError, 'get_system_info processes should succeed');
            assert.ok(response.result.content[0].text.length > 10, 'Should return process list');
            console.log('get_system_info processes verified.');

            // 8. Test get_system_info ports
            sendRequest('tools/call', {
              name: 'get_system_info',
              arguments: { type: 'ports' }
            });
          } else if (id === 10) { // get_system_info ports response
            assert.ok(!response.result.isError, 'get_system_info ports should succeed');
            console.log('get_system_info ports verified.');

            // Clean up and finish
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
  } finally {
    // Cleanup temp directory
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

runComprehensiveTest().then(() => {
  console.log('Comprehensive Tools E2E test completed successfully!');
  process.exit(0);
}).catch((err) => {
  console.error('Comprehensive Tools E2E test failed:', err);
  process.exit(1);
});
