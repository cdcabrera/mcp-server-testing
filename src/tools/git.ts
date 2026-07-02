import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ScratchpadManager } from "../services/scratchpadManager.js";
import { CommandExecutor } from "../utils/execution.js";
import path from "node:path";
import { constants } from "node:fs";

const gitSafetyRules: Record<string, { 
    allowedArgs?: string[]; 
    requiredArgs?: string[];
    allowNoArgs?: boolean;
}> = {
  branch: { 
    allowedArgs: ['-a', '--all', '-r', '--remotes', '-l', '--list', '-v', '--verbose', '--merged', '--no-merged', '--contains', '--no-contains', '--points-at', '--format', '--sort', '--column', '--no-column', '--show-current'],
    allowNoArgs: true
  },
  tag: {
    allowedArgs: ['-l', '--list', '-n', '--column', '--contains', '--no-contains', '--points-at', '--merged', '--no-merged', '--sort', '--format'],
    allowNoArgs: true
  },
  remote: { 
    allowedArgs: ['-v', '--verbose'],
    requiredArgs: ['show', 'get-url'],
    allowNoArgs: true 
  },
  stash: { 
    requiredArgs: ['list', 'show'] 
  },
  config: { 
    allowedArgs: ['--list', '-l', '--get', '--get-all', '--get-regexp', '--get-urlmatch'],
    requiredArgs: ['get']
  }
};

const pureReadCommands = ["status", "blame", "ls-files", "ls-tree", "rev-parse", "describe", "grep", "log", "show", "diff"];

const dangerousFlags = ['-d', '-D', '-m', '-M', '-c', '-C', '-u', '--delete', '--move', '--copy', '--set-upstream-to', '--unset-upstream', '--add', '--remove', '--unset', '--rename-section', '--remove-section'];

export const GitSchema = {
  git_log: {
    description: "Get git commit log. Supports 'summary' (one-line) and 'full' detail levels.",
    parameters: {
      path: z.string().describe("Path to git repository"),
      limit: z.number().optional().default(10).describe("Number of commits to show"),
      detail: z.enum(["summary", "full"]).optional().default("summary").describe("Detail level. 'summary' returns one-line log, 'full' returns detailed messages."),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  },
  git_show: {
    description: "Show details of a commit. Supports 'summary' (metadata + files) and 'full' (patch) detail levels.",
    parameters: {
      path: z.string().describe("Path to git repository"),
      revision: z.string().describe("Commit hash or revision"),
      detail: z.enum(["summary", "full"]).optional().default("summary").describe("Detail level. 'summary' returns metadata and list of affected files, 'full' returns the complete patch."),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  },
  git_diff: {
    description: "Show git diff. Supports 'summary' (stat) and 'full' (patch) detail levels.",
    parameters: {
      path: z.string().describe("Path to git repository"),
      base: z.string().optional().describe("Base revision"),
      head: z.string().optional().describe("Head revision"),
      detail: z.enum(["summary", "full"]).optional().default("summary").describe("Detail level. 'summary' returns diff stat, 'full' returns the complete patch."),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  },
  git_query: {
    description: "Execute a read-only git command to inspect repository state, metadata, or file history.",
    parameters: {
      path: z.string().describe("Path to git repository"),
      subcommand: z.enum([
        "status", "blame", "branch", "tag", "ls-files", 
        "ls-tree", "config", "remote", "rev-parse", "describe", "stash", "grep",
        "log", "show", "diff"
      ]).describe("The git subcommand to execute"),
      args: z.array(z.string()).optional().describe("Additional flags and arguments"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  }
};

export class GitTools {
  private rootDir: string;
  private scratchpad?: ScratchpadManager;
  private executor: CommandExecutor;

  constructor(rootDir: string, scratchpad?: ScratchpadManager, executor?: CommandExecutor) {
    this.rootDir = path.resolve(rootDir);
    this.scratchpad = scratchpad;
    this.executor = executor || new CommandExecutor(this.rootDir, scratchpad!, { enableNode: true, enablePodman: true });
  }

  private validatePath(requestedPath: string): string {
    return this.executor.validatePath(requestedPath, constants.R_OK);
  }

  private async runGit(repoPath: string, args: string[], timeoutSeconds: number = 15, async: boolean = false) {
    const fullPath = this.validatePath(repoPath);
    const result = await this.executor.runCommand({
      command: "git",
      args: ["-C", fullPath, ...args],
      timeout: timeoutSeconds,
      async
    });

    if (async) {
      const jobId = result.jobId!;
      return {
        content: [
          {
            type: "text" as const,
            text: `Started background job ${jobId}. You can monitor progress and get results by either calling the tool "get_async_job_status" with jobId: "${jobId}" or by using the attached resource link.`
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

    return {
      stdout: result.stdout,
      stderr: result.stderr,
      isError: result.exitCode !== 0
    };
  }

  async gitLog(args: { path: string; limit?: number; detail?: "summary" | "full"; timeout?: number; async?: boolean }) {
    const detail = args.detail || "summary";
    const limit = args.limit || 10;
    const timeout = args.timeout ?? 15;
    const async = args.async ?? false;
    const gitArgs = detail === "summary"
      ? ["log", `-${limit}`, "--oneline", "--graph", "--decorate"]
      : ["log", `-${limit}`, "--graph", "--decorate", "--patch-with-stat"];

    const result = await this.runGit(args.path, gitArgs, timeout, async);
    if (async) return result as any;

    return {
      content: [{
        type: "text" as const,
        text: (result as any).stdout + ((result as any).stderr ? `\nStderr:\n${(result as any).stderr}` : "")
      }],
      isError: (result as any).isError
    };
  }

  async gitShow(args: { path: string; revision: string; detail?: "summary" | "full"; timeout?: number; async?: boolean }) {
    const detail = args.detail || "summary";
    const timeout = args.timeout ?? 15;
    const async = args.async ?? false;
    const gitArgs = detail === "summary"
      ? ["show", "--name-only", "--summary", args.revision]
      : ["show", args.revision];

    const fullPath = this.validatePath(args.path);
    const result = await this.runGit(args.path, gitArgs, timeout, async);
    if (async) return result as any;

    if (detail === "summary" && this.scratchpad) {
       // Trigger background full ingestion
       this.scratchpad.loadFromCommand(`git_show_${args.revision}`, "git", ["-C", fullPath, "show", args.revision], fullPath).catch(() => {});
    }

    if (detail === "full" && this.scratchpad) {
        const entry = await this.scratchpad.get(`git_show_${args.revision}`);
        if (entry) {
            const text = typeof entry.content === 'string'
              ? entry.content
              : Buffer.from(entry.content).toString('utf-8');
            return { content: [{ type: "text" as const, text }] };
        }
    }

    return {
      content: [{
        type: "text" as const,
        text: result.stdout + (result.stderr ? `\nStderr:\n${result.stderr}` : "")
      }],
      isError: result.isError
    };
  }

  async gitDiff(args: { path: string; base?: string; head?: string; detail?: "summary" | "full"; timeout?: number; async?: boolean }) {
    const detail = args.detail || "summary";
    const timeout = args.timeout ?? 15;
    const async = args.async ?? false;
    const diffArgs = [...(args.base ? [args.base] : []), ...(args.head ? [args.head] : [])];
    const gitArgs = detail === "summary"
      ? ["diff", "--stat", ...diffArgs]
      : ["diff", ...diffArgs];

    const fullPath = this.validatePath(args.path);
    const result = await this.runGit(args.path, gitArgs, timeout, async);
    if (async) return result as any;

    const cacheKey = `git_diff_${args.base || 'HEAD'}_${args.head || ''}`;

    if (detail === "summary" && this.scratchpad) {
       // Trigger background full ingestion
       this.scratchpad.loadFromCommand(cacheKey, "git", ["-C", fullPath, "diff", ...diffArgs], fullPath).catch(() => {});
    }

    if (detail === "full" && this.scratchpad) {
        const entry = await this.scratchpad.get(cacheKey);
        if (entry) {
            const text = typeof entry.content === 'string'
              ? entry.content
              : Buffer.from(entry.content).toString('utf-8');
            return { content: [{ type: "text" as const, text }] };
        }
    }

    return {
      content: [{
        type: "text" as const,
        text: result.stdout + (result.stderr ? `\nStderr:\n${result.stderr}` : "")
      }],
      isError: result.isError
    };
  }

  async gitQuery(args: { path: string; subcommand: string; args?: string[]; timeout?: number; async?: boolean }) {
    const { subcommand, args: extraArgs = [], timeout = 15, async = false } = args;

    if (pureReadCommands.includes(subcommand)) {
      const result = await this.runGit(args.path, [subcommand, ...extraArgs], timeout, async);
      if (async) return result as any;
      
      const gitResult = result as { stdout: string, stderr: string, isError: boolean };
      return {
        content: [{
          type: "text" as const,
          text: gitResult.stdout + (gitResult.stderr ? `\nStderr:\n${gitResult.stderr}` : "")
        }],
        isError: gitResult.isError
      };
    }

    const safetyRule = gitSafetyRules[subcommand];
    if (!safetyRule) {
      throw new McpError(ErrorCode.InvalidParams, `Subcommand '${subcommand}' is not allowed.`);
    }

    // Check if at least one argument is in the whitelist of allowed "safe" operations/flags
    const isSafe = extraArgs.length === 0 
      ? !!safetyRule.allowNoArgs 
      : extraArgs.some(arg => safetyRule.allowedArgs?.includes(arg) || safetyRule.requiredArgs?.includes(arg));
    
    if (!isSafe) {
      throw new McpError(ErrorCode.InvalidParams, `Subcommand '${subcommand}' with provided arguments is not allowed. Mixed commands require explicit safe flags or sub-commands.`);
    }
    
    // Check for blacklisted dangerous flags
    if (extraArgs.some(arg => dangerousFlags.includes(arg))) {
      throw new McpError(ErrorCode.InvalidParams, `Destructive flags are not allowed.`);
    }

    const result = await this.runGit(args.path, [subcommand, ...extraArgs], timeout);
    return {
      content: [{
        type: "text" as const,
        text: result.stdout + (result.stderr ? `\nStderr:\n${result.stderr}` : "")
      }],
      isError: result.isError
    };
  }
}
