import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CommandExecutor } from "../utils/execution.js";
import { ScratchpadManager } from "../services/scratchpadManager.js";

export const SystemSchema = {
  get_system_info: {
    description: "Get system information including processes, open ports, and network status.",
    parameters: {
      type: z.enum(["processes", "ports", "network"]).describe("Type of system information to retrieve"),
      args: z.array(z.string()).optional().describe("Additional arguments for the underlying command (ps, lsof, netstat)"),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds (default: 15)"),
      async: z.boolean().optional().default(false).describe("If true, run command in background and return a job ID immediately.")
    }
  },
  run_async_command: {
    description: "Run a command in the background and return a job ID immediately. Use this for long-running tasks like deep searches or complex builds.",
    parameters: {
      command: z.string().describe("The command to run (e.g. grep, node, npm, podman)"),
      args: z.array(z.string()).optional().describe("Arguments for the command"),
      cwd: z.string().optional().describe("Working directory")
    }
  },
  get_async_job_status: {
    description: "Get the status and output of a background job.",
    parameters: {
      jobId: z.string().describe("The ID of the job to check")
    }
  },
  stop_async_job: {
    description: "Stop a background job.",
    parameters: {
      jobId: z.string().describe("The ID of the job to stop")
    }
  },
  list_async_jobs: {
    description: "List all background jobs.",
    parameters: {}
  }
};

export class SystemTools {
  constructor(
    private executor: CommandExecutor,
    private scratchpadManager: ScratchpadManager
  ) {}

  async getSystemInfo(args: { type: "processes" | "ports" | "network"; args?: string[]; timeout?: number; async?: boolean }) {
    const extraArgs = args.args || [];
    const timeoutSeconds = args.timeout ?? 15;
    const async = args.async ?? false;
    let command: string;
    let commandArgs: string[];

    switch (args.type) {
      case "processes":
        command = "ps";
        commandArgs = extraArgs.length > 0 ? extraArgs : ["aux"];
        break;
      case "ports":
        command = "lsof";
        commandArgs = extraArgs.length > 0 ? extraArgs : ["-i", "-n", "-P"];
        break;
      case "network":
        command = "netstat";
        commandArgs = extraArgs.length > 0 ? extraArgs : ["-an"];
        break;
      default:
        throw new McpError(ErrorCode.InvalidParams, `Unknown system info type: ${args.type}`);
    }

    const result = await this.executor.runCommand({
      command,
      args: commandArgs,
      timeout: timeoutSeconds,
      async
    });

    if (async) {
      const jobId = result.jobId!;
      return {
        content: [{
          type: "text" as const,
          text: `Started background job ${jobId} using ${command}. You can monitor progress and get results by either calling the tool "get_async_job_status" with jobId: "${jobId}" or by using the attached resource link.`
        }, {
          type: 'resource_link',
          uri: `results://${jobId}`,
          name: `${jobId} status and results`,
          description: `Get status and results for background job "${jobId}"`,
          mimeType: 'text/markdown',
          jobId
        }]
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

  async runAsyncCommand(args: { command: string; args?: string[]; cwd?: string }) {
    const result = await this.executor.runCommand({
      command: args.command,
      args: args.args || [],
      cwd: args.cwd,
      async: true
    });

    const jobId = result.jobId!;
    return {
      content: [{
        type: "text" as const,
        text: `Started background job ${jobId}. You can monitor progress and get results by either calling the tool "get_async_job_status" with jobId: "${jobId}" or by using the attached resource link.`
      }, {
        type: 'resource_link',
        uri: `results://${jobId}`,
        name: `${jobId} status and results`,
        description: `Get status and results for background job "${jobId}"`,
        mimeType: 'text/markdown',
        jobId
      }]
    };
  }

  async getAsyncJobStatus(args: { jobId: string }) {
    const job = await this.scratchpadManager.getJob(args.jobId);
    if (!job) {
      return {
        content: [{
          type: "text" as const,
          text: `Job ${args.jobId} not found.`
        }],
        isError: true
      };
    }

    let text = `Command: ${job.command} ${(JSON.parse(job.args || '[]')).join(' ')}\n`;
    text += `Status: ${job.status}\n`;
    text += `Created at: ${job.created_at}\n`;
    if (job.exit_code !== null) {
      text += `Exit Code: ${job.exit_code}\n`;
    }
    text += `\n`;

    if (job.stdout && job.stdout.length > 0) {
      const stdoutText = job.stdout instanceof Uint8Array ? Buffer.from(job.stdout).toString() : job.stdout.toString();
      text += `--- Stdout ---\n${stdoutText}\n\n`;
    }
    if (job.stderr && job.stderr.length > 0) {
      const stderrText = job.stderr instanceof Uint8Array ? Buffer.from(job.stderr).toString() : job.stderr.toString();
      text += `--- Stderr ---\n${stderrText}\n\n`;
    }

    if (job.status === 'running') {
      text += `(Job is still running. Call this tool again to see updated output.)\n`;
    }

    return {
      content: [{
        type: "text" as const,
        text
      }]
    };
  }

  async stopAsyncJob(args: { jobId: string }) {
    const stopped = await this.scratchpadManager.stopJob(args.jobId);
    if (stopped) {
      return {
        content: [{
          type: "text" as const,
          text: `Stopped background job ${args.jobId}.`
        }]
      };
    } else {
      // Check if job exists in DB but is not active
      const job = await this.scratchpadManager.getJob(args.jobId);
      if (job) {
        return {
          content: [{
            type: "text" as const,
            text: `Job ${args.jobId} is already in status '${job.status}'.`
          }]
        };
      }
      return {
        content: [{
          type: "text" as const,
          text: `Job ${args.jobId} not found.`
        }],
        isError: true
      };
    }
  }

  async listAsyncJobs() {
    const jobs = await this.scratchpadManager.listJobs();
    if (jobs.length === 0) {
      return {
        content: [{
          type: "text" as const,
          text: "No background jobs found."
        }]
      };
    }

    let text = "Background Jobs:\n\n";
    for (const job of jobs) {
      const args = JSON.parse(job.args || '[]');
      const commandStr = `${job.command} ${args.join(' ')}`;
      const truncatedDesc = commandStr.length > 50 ? commandStr.substring(0, 47) + '...' : commandStr;

      text += `ID: ${job.id}\n`;
      text += `Status: ${job.status}\n`;
      text += `Created at: ${job.created_at}\n`;
      text += `Description: ${truncatedDesc}\n`;
      text += `---\n`;
    }

    return {
      content: [{
        type: "text" as const,
        text
      }]
    };
  }
}
