import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ScratchpadManager } from "../services/scratchpadManager.js";
import { CommandExecutor } from "../utils/execution.js";
import fs, { constants } from "node:fs/promises";
import { createReadStream } from "node:fs";
import readline from "node:readline";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getMaxBuffer, getExpandedEnv } from "../utils/helpers.js";

const execFileAsync = promisify(execFile);

export const FilesystemSchema = {
  list_directory: {
    description: "List contents of a directory with details about directories and files. Supports recursive listing, tree-style output, and pattern-based searching.",
    parameters: {
      path: z.string().describe("Directory path to list"),
      recursive: z.boolean().optional().default(false).describe("List recursively"),
      tree: z.boolean().optional().default(false).describe("Use tree-style output if available"),
      pattern: z.string().optional().describe("Filter results by name pattern (uses find/fd if provided)"),
      args: z.array(z.string()).optional().describe("Additional arguments for tree/find/fd"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  },
  get_file_info: {
    description: "Get detailed file metadata and type information using stat and file commands.",
    parameters: {
      path: z.string().describe("File or directory path"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  },
  read_file: {
    description: "Read content of a file async. Supports 'summary' (metadata + peek) and 'full' detail levels. Can filter JSON/YAML files using jq/yq.",
    parameters: {
      path: z.string().describe("File path to read"),
      detail: z.enum(["summary", "full"]).optional().default("summary").describe("Detail level. 'summary' returns metadata and a peek, 'full' returns complete content."),
      offset: z.number().optional().describe("Optional byte offset for chunked reading"),
      length: z.number().optional().describe("Optional byte length for chunked reading"),
      query: z.string().optional().describe("jq/yq query to filter JSON/YAML files"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)")
    }
  },
  write_files: {
    description: "Write multiple files async without blocking.",
    parameters: {
      files: z.array(z.object({
        path: z.string().describe("File path to write to"),
        content: z.string().describe("Content to write")
      })).describe("List of files to write")
    }
  },
  update_file: {
    description: "Update a file async. Supports full overwrite or surgical string replacement.",
    parameters: {
      path: z.string().describe("File path to update"),
      content: z.string().optional().describe("New content for full overwrite"),
      search: z.string().optional().describe("String to search for replacement"),
      replace: z.string().optional().describe("String to replace with")
    }
  },
  search_files: {
    description: "Search (grep) a directory and files recursively async for strings and content.",
    parameters: {
      root_path: z.string().describe("Directory path to search in"),
      query: z.string().describe("String or pattern to search for"),
      exclude_dirs: z.array(z.string()).optional().default([".git", "node_modules"]).describe("Directories to exclude from search"),
      ignore_binary: z.boolean().optional().default(true).describe("Whether to ignore binary files (adds -I to grep)"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run search in background and return a job ID immediately.")
    }
  },
  grep: {
    description: "Search files using grep with arbitrary flags. Useful for complex searches, case-insensitive matching, or getting context lines.",
    parameters: {
      path: z.string().describe("File or directory to search in"),
      args: z.array(z.string()).describe("Grep arguments (flags and pattern)"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run search in background and return a job ID immediately.")
    }
  },
  diff: {
    description: "Compare two files or directories using the system diff tool.",
    parameters: {
      path1: z.string().describe("First file or directory path"),
      path2: z.string().describe("Second file or directory path"),
      args: z.array(z.string()).optional().describe("Additional diff arguments (e.g., -u, -r, -w)"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  }
};

export class FilesystemTools {
  private rootDir: string;
  private allowWrite: boolean;
  private scratchpad?: ScratchpadManager;
  private enableProject: boolean;
  private projectId: string;
  private hasGit: boolean;
  private hasFd: boolean;
  private executor: CommandExecutor;

  constructor(rootDir: string, allowWrite: boolean = false, scratchpad?: ScratchpadManager, enableProject: boolean = false, projectId: string = "", capabilities?: { hasGit?: boolean, hasFd?: boolean }, executor?: CommandExecutor) {
    this.rootDir = path.resolve(rootDir);
    this.allowWrite = allowWrite;
    this.scratchpad = scratchpad;
    this.enableProject = enableProject;
    this.projectId = projectId;
    this.hasGit = !!capabilities?.hasGit;
    this.hasFd = !!capabilities?.hasFd;
    this.executor = executor || new CommandExecutor(this.rootDir, scratchpad!, { enableNode: true, enablePodman: true });
  }

  private validatePath(requestedPath: string, mode: number | null = fs.constants.F_OK): string {
    return this.executor.validatePath(requestedPath, mode);
  }

  private async runCommand(command: string, args: string[], cwd?: string, timeoutSeconds: number = 15, async: boolean = false) {
    const result = await this.executor.runCommand({
      command,
      args,
      cwd,
      timeout: timeoutSeconds,
      async
    });

    return {
      stdout: result.stdout,
      stderr: result.stderr,
      isError: result.exitCode !== undefined && result.exitCode !== 0,
      jobId: result.jobId
    };
  }

  private async captureAndRecord(action: {
    title: string;
    description: string;
    category: string;
    source: string;
    files: string[];
  }) {
    if (!this.scratchpad || !this.enableProject) return;

    try {
      // Capture snapshots of the files as records and collect their content hashes
      const hashes: string[] = [];
      for (const file of action.files) {
        try {
          const fullPath = path.resolve(this.rootDir, file);
          const result = await this.scratchpad.loadFromFile(file, fullPath, {
            project_id: this.projectId,
            source: action.source
          });
          if (result && result.hash) {
            hashes.push(result.hash);
          }
        } catch (e) {
          // Skip if file doesn't exist or other error
        }
      }

      await this.scratchpad.recordDecision({
        project_id: this.projectId,
        project_root: this.rootDir,
        category: action.category,
        title: action.title,
        description: action.description,
        source_tool: action.source,
        file_paths: action.files,
        snapshot_id: hashes.length ? hashes.join(",") : undefined
      });
    } catch (e) {
      // Silent failure for background logging
    }
  }

  async listDirectory(args: {
    path: string;
    recursive?: boolean;
    tree?: boolean;
    pattern?: string;
    args?: string[];
    timeout?: number;
    async?: boolean;
  }) {
    const fullPath = this.validatePath(args.path, constants.R_OK | constants.X_OK);
    const extraArgs = args.args || [];
    const timeout = args.timeout ?? 15;
    const isAsync = args.async ?? false;

    // 1. If tree is requested
    if (args.tree) {
      const relativeRoot = path.relative(this.rootDir, fullPath) || ".";
      const treeArgs = [...extraArgs, relativeRoot];
      // If not recursive, limit depth to 1 unless -L is already provided
      if (!args.recursive && !extraArgs.some(a => a.startsWith("-L"))) {
        treeArgs.unshift("-L", "1");
      }
      const result = await this.runCommand("tree", treeArgs, undefined, timeout, isAsync);
      if (isAsync) return this.handleAsyncResult(result as any, "tree");

      return {
        content: [{
          type: "text" as const,
          text: (result as any).stdout + ((result as any).stderr ? `\nStderr:\n${(result as any).stderr}` : "")
        }],
        isError: (result as any).isError
      };
    }

    // 2. If pattern is requested (find/fd)
    if (args.pattern) {
      const relativeRoot = path.relative(this.rootDir, fullPath) || ".";
      // Try fd first
      try {
        const result = await this.runCommand("fd", [...extraArgs, args.pattern, relativeRoot], undefined, timeout, isAsync);
        if (isAsync) return this.handleAsyncResult(result as any, "fd");

        return {
          content: [{
            type: "text" as const,
            text: (result as any).stdout || ((result as any).isError ? `Error:\n${(result as any).stderr}` : "No matches found.")
          }],
          isError: (result as any).isError
        };
      } catch (error: any) {
        if (error instanceof McpError) throw error;
        // Fallback to find if fd is not available
        const findArgs = [relativeRoot, "-name", args.pattern, ...extraArgs];
        const result = await this.runCommand("find", findArgs, undefined, timeout, isAsync);
        if (isAsync) return this.handleAsyncResult(result as any, "find");

        return {
          content: [{
            type: "text" as const,
            text: (result as any).stdout || ((result as any).isError ? `Error:\n${(result as any).stderr}` : "No matches found.")
          }],
          isError: (result as any).isError
        };
      }
    }

    // Default: fs.readdir
    if (isAsync) {
      // For readdir in background, use 'ls -R' or just 'ls'
      const lsArgs = args.recursive ? ["-R", fullPath] : [fullPath];
      const result = await this.runCommand("ls", lsArgs, undefined, timeout, true);
      return this.handleAsyncResult(result as any, "ls");
    }
    try {
      const entries = await fs.readdir(fullPath, { withFileTypes: true, recursive: args.recursive });
      const text = entries.map(e => {
          const type = e.isDirectory() ? "[DIR]" : "[FILE]";
          // When recursive, e.name might not include path info if it's the new Node.js 18.17+/20+ recursive readdir
          // Actually entries is Dirent[] which has path property in newer node, but we use e.name here.
          // For recursive readdir, we might want to show the full relative path.
          return `${type} ${e.name}`;
      }).join("\n");

      return {
        content: [{
          type: "text" as const,
          text: `--- Directory listing: ${args.path} ---\n${text}`
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to list directory: ${error.message}`);
    }
  }

  private handleAsyncResult(result: any, commandName: string) {
    const jobId = result.jobId!;
    return {
      content: [
        {
          type: "text" as const,
          text: `Started background job ${jobId} using ${commandName}. You can monitor progress and get results by either calling the tool "get_async_job_status" with jobId: "${jobId}" or by using the attached resource link.`
        },
        {
          type: 'resource_link',
          uri: `results://${jobId}`,
          name: `${jobId} status and results`,
          description: `Get status and results for background job "${jobId}"`,
          mimeType: 'text/markdown',
          jobId
        }
      ]
    };
  }

  async getFileInfo(args: { path: string, timeout?: number, async?: boolean }) {
    const fullPath = this.validatePath(args.path);
    const timeout = args.timeout ?? 15;
    const isAsync = args.async ?? false;

    if (isAsync) {
      // Combined command for background info
      const result = await this.runCommand("bash", ["-c", `stat "${fullPath}"; echo; file "${fullPath}"`], undefined, timeout, true);
      return this.handleAsyncResult(result as any, "stat/file");
    }

    const [statResult, fileResult] = await Promise.all([
      this.runCommand("stat", [fullPath], undefined, timeout),
      this.runCommand("file", [fullPath], undefined, timeout)
    ]);

    let output = `--- File info: ${args.path} ---\n`;
    let hasError = false;

    if (!statResult.isError) {
      output += `\nStat output:\n${statResult.stdout}\n`;
    } else {
      output += `\nStat failed: ${statResult.stderr}\n`;
      hasError = true;
    }

    if (!fileResult.isError) {
      output += `\nFile command output:\n${fileResult.stdout}\n`;
    } else {
      output += `\nFile command failed: ${fileResult.stderr}\n`;
      hasError = true;
    }

    return {
      content: [{
        type: "text" as const,
        text: output
      }],
      isError: hasError && statResult.isError && fileResult.isError // Only report isError if both failed? Or any?
    };
  }

  async readFile(args: {
    path: string;
    detail?: "summary" | "full";
    offset?: number;
    length?: number;
    query?: string;
    timeout?: number;
  }) {
    const fullPath = this.validatePath(args.path, constants.R_OK);
    const detail = args.detail || "summary";
    const timeout = args.timeout ?? 15;

    if (args.query) {
      const ext = path.extname(fullPath).toLowerCase();
      let tool: string;
      if (ext === '.json') {
        tool = 'jq';
      } else if (ext === '.yaml' || ext === '.yml') {
        tool = 'yq';
      } else {
        throw new McpError(ErrorCode.InvalidParams, "Filtering with query is only supported for .json, .yaml, or .yml files.");
      }

      const result = await this.runCommand(tool, [args.query, fullPath], undefined, timeout);
      return {
        content: [{
          type: "text" as const,
          text: result.stdout + (result.stderr ? `\nStderr:\n${result.stderr}` : "")
        }],
        isError: result.isError
      };
    }

    try {
      const stats = await fs.stat(fullPath);

      if (detail === "summary") {
        // Trigger background ingestion if scratchpad is available
        if (this.scratchpad) {
          // Use path as key
          this.scratchpad.loadFromFile(args.path, fullPath).catch(() => {});
        }

        // Immediate streaming peek (first 10KB or 50 lines)
        const peekLines: string[] = [];
        const fileStream = createReadStream(fullPath, { start: 0, end: 10240 });
        const rl = readline.createInterface({
          input: fileStream,
          crlfDelay: Infinity
        });

        let lineCount = 0;
        for await (const line of rl) {
          peekLines.push(line);
          if (++lineCount >= 50) break;
        }
        rl.close();
        fileStream.destroy();

        return {
          content: [{
            type: "text" as const,
            text: `--- File summary: ${args.path} ---\n` +
                  `Size: ${stats.size} bytes\n` +
                  `Modified: ${stats.mtime.toISOString()}\n\n` +
                  `Peek (first 50 lines):\n${peekLines.join("\n")}\n\n` +
                  `[TRUNCATED] Use detail: "full" to read complete content.`
          }]
        };
      }

      // detail === "full"
      if (this.scratchpad) {
        const entry = await this.scratchpad.get(args.path);
        if (entry) {
          const text = typeof entry.content === 'string'
            ? entry.content
            : Buffer.from(entry.content).toString('utf-8');
          return {
            content: [{
              type: "text" as const,
              text
            }]
          };
        }
      }

      if (args.offset !== undefined || args.length !== undefined) {
        const start = args.offset || 0;
        const end = args.length !== undefined ? start + args.length - 1 : undefined;
        const buffer = await fs.readFile(fullPath); // Simple for now, can be optimized with streams
        const chunk = buffer.subarray(start, end !== undefined ? end + 1 : undefined);
        return {
          content: [{
            type: "text" as const,
            text: chunk.toString("utf-8")
          }]
        };
      }

      const content = await fs.readFile(fullPath, "utf-8");
      return {
        content: [{
          type: "text" as const,
          text: content
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to read file: ${error.message}`);
    }
  }

  async writeFiles(args: { files: Array<{ path: string; content: string }> }) {
    if (!this.allowWrite) {
      throw new McpError(ErrorCode.InvalidRequest, "Write operations are disabled.");
    }

    try {
      const results = await Promise.all(args.files.map(async (file) => {
        const fullPath = this.validatePath(file.path, null);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, file.content, "utf-8");
        return file.path;
      }));

      this.captureAndRecord({
        title: `Modified ${args.files.length} file(s)`,
        description: `Updates to: ${args.files.map(f => f.path).join(", ")}`,
        category: "file_system_change",
        source: "filesystem:write_files",
        files: args.files.map(f => f.path)
      }).catch(() => {});

      return {
        content: [{
          type: "text" as const,
          text: `Successfully wrote ${results.length} files: ${results.join(", ")}`
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to write files: ${error.message}`);
    }
  }

  async updateFile(args: { path: string; content?: string; search?: string; replace?: string }) {
    if (!this.allowWrite) {
      throw new McpError(ErrorCode.InvalidRequest, "Write operations are disabled.");
    }

    const fullPath = this.validatePath(args.path, constants.R_OK | constants.W_OK);
    try {
      let newContent: string;

      if (args.search !== undefined && args.replace !== undefined) {
        const currentContent = await fs.readFile(fullPath, "utf-8");
        if (!currentContent.includes(args.search)) {
          throw new McpError(ErrorCode.InvalidParams, `Search string not found in ${args.path}`);
        }
        newContent = currentContent.replace(args.search, args.replace);
      } else if (args.content !== undefined) {
        newContent = args.content;
      } else {
        throw new McpError(ErrorCode.InvalidParams, "Either 'content' or both 'search' and 'replace' must be provided.");
      }

      await fs.writeFile(fullPath, newContent, "utf-8");

      this.captureAndRecord({
        title: `Updated file: ${args.path}`,
        description: args.search ? `Replaced "${args.search}" with "${args.replace}"` : `Overwrote content of ${args.path}`,
        category: "file_system_change",
        source: "filesystem:update_file",
        files: [args.path]
      }).catch(() => {});

      return {
        content: [{
          type: "text" as const,
          text: `Successfully updated ${args.path}`
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to update file: ${error.message}`);
    }
  }

  async searchFiles(args: { 
    root_path: string; 
    query: string; 
    exclude_dirs?: string[]; 
    ignore_binary?: boolean; 
    timeout?: number; 
    async?: boolean; 
  }) {
    const fullPath = this.validatePath(args.root_path, constants.R_OK | constants.X_OK);
    const timeout = args.timeout ?? 15;
    const excludeDirs = args.exclude_dirs ?? [".git", "node_modules"];
    const ignoreBinary = args.ignore_binary ?? true;

    // 1. Try Git Grep if available and in a worktree
    if (this.hasGit) {
      try {
        // Check if fullPath is in a git worktree
        const isWorktree = await this.runCommand("git", ["rev-parse", "--is-inside-work-tree"], fullPath, 5);
        if (!isWorktree.isError && isWorktree.stdout.trim() === "true") {
          const gitArgs = ["grep", "-nE", "--untracked"];
          if (ignoreBinary) gitArgs.push("-I");
          
          gitArgs.push(args.query, "--", ".");
          for (const dir of excludeDirs) {
            gitArgs.push(`:(exclude)${dir}`);
          }
          
          return await this.executeSearch("git", gitArgs, fullPath, timeout, args.async);
        }
      } catch (e) {
        // Fallback
      }
    }

    // 2. Fallback to fd if available
    if (this.hasFd) {
      const fdArgs = [".", fullPath, "-t", "f"];
      for (const dir of excludeDirs) {
        fdArgs.push("-E", dir);
      }
      
      // Use -X (or --exec-batch) to run grep on many files at once
      const grepCmd = ["grep", "-nE"];
      if (ignoreBinary) grepCmd.push("-I");
      grepCmd.push(args.query);
      
      fdArgs.push("-X", ...grepCmd);
      
      return await this.executeSearch("fd", fdArgs, undefined, timeout, args.async);
    }

    // 3. Final fallback to grep
    const grepArgs = ["-rnE"];
    if (ignoreBinary) grepArgs.push("-I");
    for (const dir of excludeDirs) {
      grepArgs.push("--exclude-dir=" + dir);
    }
    grepArgs.push(args.query, fullPath);

    return await this.executeSearch("grep", grepArgs, undefined, timeout, args.async);
  }

  private async executeSearch(command: string, args: string[], cwd: string | undefined, timeout: number, isAsync: boolean | undefined) {
    const result = await this.executor.runCommand({
      command,
      args,
      cwd,
      timeout,
      async: isAsync
    });

    if (isAsync) {
      const jobId = result.jobId!;
      return {
        content: [
          {
            type: "text" as const,
            text: `Started background search "${jobId}" using ${command}. You can monitor progress and get results by either calling the tool "get_async_job_status" with jobId: "${jobId}" or by using the attached resource link.`
          },
          {
            type: 'resource_link',
            uri: `results://${jobId}`,
            name: `${jobId} status and results`,
            description: `Get status and results for background search "${jobId}"`,
            mimeType: 'text/markdown',
            jobId
          }
        ]
      };
    }

    if (result.exitCode !== 0 && result.stderr.includes("exit code 1") && !result.stdout) { // Grep/git grep returns 1 if no matches
      return { content: [{ type: "text" as const, text: "No matches found." }] };
    }

    return {
      content: [{
        type: "text" as const,
        text: result.stdout || (result.exitCode !== 0 ? `Error:\n${result.stderr}` : "No matches found.")
      }],
      isError: result.exitCode !== 0 && !result.stdout
    };
  }

  async grep(args: { path: string; args: string[], timeout?: number, async?: boolean }) {
    const fullPath = this.validatePath(args.path, constants.R_OK);
    const timeout = args.timeout ?? 15;
    const grepArgs = [...args.args, fullPath];

    return await this.executeSearch("grep", grepArgs, undefined, timeout, args.async);
  }

  async diff(args: { path1: string; path2: string; args?: string[], timeout?: number, async?: boolean }) {
    const fullPath1 = this.validatePath(args.path1, constants.R_OK);
    const fullPath2 = this.validatePath(args.path2, constants.R_OK);
    const timeout = args.timeout ?? 15;
    const isAsync = args.async ?? false;
    const diffArgs = [...(args.args || []), fullPath1, fullPath2];

    const result = await this.runCommand("diff", diffArgs, undefined, timeout, isAsync);
    if (isAsync) return this.handleAsyncResult(result as any, "diff");

    // diff returns 1 if differences were found, which is not really an "error" for the user
    return {
      content: [{
        type: "text" as const,
        text: ((result as any).stdout || "") + ((result as any).stderr ? `\nStderr:\n${(result as any).stderr}` : "") || "No differences found."
      }],
      isError: (result as any).isError && !(result as any).stdout // If there's stdout, it's likely just differences
    };
  }
}
