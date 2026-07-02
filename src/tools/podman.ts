import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ScratchpadManager } from "../services/scratchpadManager.js";
import { CommandExecutor } from "../utils/execution.js";

export const PodmanSchema = {
  podman: {
    description: "Run a local podman command if available.",
    parameters: {
      args: z.array(z.string()).describe("Arguments to pass to podman"),
      cwd: z.string().optional().describe("Working directory for the command"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().describe("Run command in the background")
    }
  },
  podman_compose: {
    description: "Run a local podman-compose command if available.",
    parameters: {
      args: z.array(z.string()).describe("Arguments to pass to podman-compose"),
      cwd: z.string().optional().describe("Working directory for the command"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().describe("Run command in the background")
    }
  }
};

export class PodmanTools {
  private usePodmanSubcommand: boolean;

  constructor(private executor: CommandExecutor, usePodmanSubcommand: boolean = false) {
    this.usePodmanSubcommand = usePodmanSubcommand;
  }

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

  async podman(args: { args: string[]; cwd?: string; timeout?: number; async?: boolean }) {
    return this.runCommand("podman", args.args, args.cwd, args.timeout, args.async);
  }

  async podmanCompose(args: { args: string[]; cwd?: string; timeout?: number; async?: boolean }) {
    if (this.usePodmanSubcommand) {
      return this.runCommand("podman", ["compose", ...args.args], args.cwd, args.timeout, args.async);
    }
    return this.runCommand("podman-compose", args.args, args.cwd, args.timeout, args.async);
  }
}
