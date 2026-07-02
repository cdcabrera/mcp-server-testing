import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ScratchpadManager } from "../services/scratchpadManager.js";
import { CommandExecutor } from "../utils/execution.js";

export const NodeSchema = {
  node: {
    description: "Run a local node command or execute a script snippet.",
    parameters: {
      args: z.array(z.string()).optional().describe("Arguments to pass to node"),
      code: z.string().optional().describe("JavaScript code snippet to execute via -e"),
      cwd: z.string().optional().describe("Working directory for the command"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().describe("Run command in the background")
    }
  },
  npm: {
    description: "Run a local npm command if available.",
    parameters: {
      args: z.array(z.string()).optional().describe("Arguments to pass to npm"),
      cwd: z.string().optional().describe("Working directory for the command"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().describe("Run command in the background")
    }
  }
};

export class NodeTools {
  constructor(private executor: CommandExecutor) {}

  private async runCommand(command: string, args: string[], cwd?: string, timeoutSeconds: number = 15, async: boolean = false) {
    const result = await this.executor.runCommand({
      command,
      args,
      cwd,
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

    if (result.exitCode !== 0) {
      return {
        content: [{
          type: "text" as const,
          text: (result.stdout ? `Stdout:\n${result.stdout}\n` : "") + (result.stderr ? `Stderr:\n${result.stderr}` : "")
        }],
        isError: true
      };
    }

    return {
      content: [{
        type: "text" as const,
        text: result.stdout + (result.stderr ? `\nStderr:\n${result.stderr}` : "") || "No output from command."
      }]
    };
  }

  async node(args: { args?: string[]; code?: string; cwd?: string; timeout?: number; async?: boolean }) {
    const nodeArgs = args.args || [];
    if (args.code) {
      nodeArgs.push("-e", args.code);
    }
    
    if (nodeArgs.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, "Either 'args' or 'code' must be provided for the node tool.");
    }

    return this.runCommand("node", nodeArgs, args.cwd, args.timeout, args.async);
  }

  async npm(args: { args?: string[]; cwd?: string; timeout?: number; async?: boolean }) {
    const npmArgs = args.args || [];
    if (npmArgs.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, "'args' must be provided for the npm tool (e.g. ['install']).");
    }
    return this.runCommand("npm", npmArgs, args.cwd, args.timeout, args.async);
  }
}
