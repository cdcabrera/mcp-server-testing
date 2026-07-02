import path from 'node:path';
import fs from 'node:fs';
import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { getExpandedEnv, getMaxBuffer } from './helpers.js';
import { ScratchpadManager } from '../services/scratchpadManager.js';
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";

const execFileAsync = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode?: number;
  jobId?: string;
}

export interface RunCommandOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  async?: boolean;
  timeout?: number;
}

export class CommandExecutor {
  private readonly fallbackDir: string;

  constructor(
    private readonly rootDir: string,
    private readonly scratchpadManager: ScratchpadManager,
    private readonly toolConfig: {
      enableNode: boolean;
      enablePodman: boolean;
    }
  ) {
    this.rootDir = path.resolve(rootDir);
    this.fallbackDir = this.rootDir;
  }

  /**
   * Validates a path is within root directory and has optional required permissions.
   * @param targetPath The path to validate
   * @param mode Optional permission mode to check (defaults to F_OK if not provided, check skipped if null)
   */
  public validatePath(targetPath: string, mode: number | null = fs.constants.F_OK): string {
    const absolutePath = path.isAbsolute(targetPath)
      ? targetPath
      : path.resolve(this.rootDir, targetPath);

    const relative = path.relative(this.rootDir, absolutePath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new McpError(ErrorCode.InvalidParams, `Access denied: path ${targetPath} is outside the root directory ${this.rootDir}`);
    }

    if (mode !== null) {
      try {
        // Use provided mode, or default to F_OK (existence)
        fs.accessSync(absolutePath, mode);
      } catch (err) {
        throw new McpError(ErrorCode.InvalidParams, `Access denied: path ${targetPath} is not accessible with required permissions.`);
      }
    }

    return absolutePath;
  }

  /**
   * Validates a directory path, with optional fallback to root directory.
   */
  public validateDirectory(targetPath: string, useFallback: boolean = false): string {
    try {
      // For directories we want read and execute (search) permissions
      const absolutePath = this.validatePath(targetPath, fs.constants.R_OK | fs.constants.X_OK);
      const stats = fs.statSync(absolutePath);
      if (!stats.isDirectory()) {
        throw new Error(`Path ${targetPath} is not a directory`);
      }
      return absolutePath;
    } catch (err) {
      if (useFallback) {
        console.error(`Invalid directory ${targetPath}, falling back to ${this.fallbackDir}: ${err instanceof Error ? err.message : String(err)}`);
        return this.fallbackDir;
      }
      if (err instanceof McpError) throw err;
      throw new McpError(ErrorCode.InvalidParams, `Invalid directory ${targetPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public validateToolPermission(command: string): void {
    const cmd = command.toLowerCase();
    if ((cmd === 'node' || cmd === 'npm' || cmd === 'npx') && !this.toolConfig.enableNode) {
      throw new McpError(ErrorCode.InvalidParams, 'Node.js tools are disabled');
    }
    if ((cmd === 'podman' || cmd === 'podman-compose') && !this.toolConfig.enablePodman) {
      throw new McpError(ErrorCode.InvalidParams, 'Podman tools are disabled');
    }
  }

  /**
   * Validates that the command is a simple command name and not a path.
   */
  public validateCommand(command: string): void {
    if (command.includes('/') || command.includes('\\')) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid command: ${command}. Only command names on PATH are allowed.`);
    }
  }

  public async runCommand(options: RunCommandOptions): Promise<CommandResult> {
    const { command, args, cwd, async, timeout } = options;

    this.validateToolPermission(command);
    
    // Generic commands from run_async_command should be validated
    // Specialized tools (node, podman) already pass the command name, 
    // but it doesn't hurt to check.
    this.validateCommand(command);

    // If cwd is provided, validate it strictly. If not, use fallback (root).
    const validatedCwd = cwd ? this.validateDirectory(cwd, false) : this.fallbackDir;

    if (async) {
      const jobId = await this.scratchpadManager.startJob(command, args, validatedCwd);
      return { stdout: '', stderr: '', jobId };
    }

    try {
      const { stdout, stderr } = await execFileAsync(command, args, {
        cwd: validatedCwd,
        env: options.env || getExpandedEnv(),
        maxBuffer: getMaxBuffer(),
        timeout: timeout ? Math.max(1, Math.floor(timeout * 1000)) : undefined
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (error: any) {
      if (error.stdout !== undefined || error.stderr !== undefined) {
        return {
          stdout: error.stdout || '',
          stderr: (error.killed ? `Command timed out after ${timeout}s. ` : '') + (error.stderr || error.message),
          exitCode: error.code || 1,
        };
      }
      throw new McpError(ErrorCode.InternalError, `${command} failed: ${error.message}`);
    }
  }
}
