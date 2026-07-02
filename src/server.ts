import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FilesystemTools, FilesystemSchema } from "./tools/filesystem.js";
import { GitTools, GitSchema } from "./tools/git.js";
import { FetchTools, FetchSchema } from "./tools/fetch.js";
import { NodeTools, NodeSchema } from "./tools/node.js";
import { PodmanTools, PodmanSchema } from "./tools/podman.js";
import { ProjectTools, ProjectSchema } from "./tools/project.js";
import { SystemTools, SystemSchema } from "./tools/system.js";
import { ScratchpadManager } from "./services/scratchpadManager.js";
import { memo } from "./utils/caching.js";
import { DbStorageAdapter } from "./services/dbStorageAdapter.js";
import { generateHash, getExpandedEnv, getFormattedMaxBuffer } from "./utils/helpers.js";
import { CommandExecutor } from "./utils/execution.js";
import { execSync } from "node:child_process";

// temp
const packageJson: { name: string; version: string } = {
  name: "@cdcabrera/mcp-server",
  version: "0.1.0"
};

/**
 * MCP Server implementation providing filesystem, git, and web fetch tools.
 */
export class McpServerWrapper {
  private server: McpServer;
  private fsTools: FilesystemTools;
  private gitTools: GitTools;
  private fetchTools: FetchTools;
  private nodeTools: NodeTools;
  private podmanTools: PodmanTools;
  private projectTools: ProjectTools;
  private scratchpadManager: ScratchpadManager;
  private dbAdapter: DbStorageAdapter;
  private enableNode: boolean;
  private enablePodman: boolean;
  private enableProject: boolean;
  private hasDiff: boolean = false;
  private hasTree: boolean = false;
  private hasFd: boolean = false;
  private hasFind: boolean = false;
  private hasFile: boolean = false;
  private hasStat: boolean = false;
  private hasJq: boolean = false;
  private hasYq: boolean = false;
  private hasPs: boolean = false;
  private hasLsof: boolean = false;
  private hasNetstat: boolean = false;
  private hasNode: boolean = false;
  private hasNpm: boolean = false;
  private hasPodman: boolean = false;
  private hasPodmanCompose: boolean = false;
  private hasGit: boolean = false;
  private usePodmanSubcommand: boolean = false;
  private systemTools: SystemTools;
  private executor: CommandExecutor;
  private projectId: string;

  constructor(rootDir: string, allowWrite: boolean = false, dbPath: string = ":memory:", maxDbSize?: number, enableNode: boolean = false, enableProject: boolean = false, projectId: string = "", enablePodman: boolean = false) {
    this.enableNode = enableNode;
    this.enablePodman = enablePodman;
    this.enableProject = enableProject;
    this.projectId = projectId;

    // Check for tool availability
    const checkTool = (cmd: string) => {
      try {
        const env = getExpandedEnv();
        execSync(`${cmd} --version`, { stdio: 'ignore', env });
        return true;
      } catch (e) {
        try {
          const env = getExpandedEnv();
          // Some tools might not support --version but exist (e.g. BSD stat)
          execSync(`which ${cmd}`, { stdio: 'ignore', env });
          return true;
        } catch (e2) {
          return false;
        }
      }
    };

    this.hasDiff = checkTool("diff");
    this.hasTree = checkTool("tree");
    this.hasFd = checkTool("fd") || checkTool("fdfind");
    this.hasFind = checkTool("find");
    this.hasFile = checkTool("file");
    this.hasStat = checkTool("stat");
    this.hasJq = checkTool("jq");
    this.hasYq = checkTool("yq");
    this.hasPs = checkTool("ps");
    this.hasLsof = checkTool("lsof");
    this.hasNetstat = checkTool("netstat");
    this.hasNode = checkTool("node");
    this.hasNpm = checkTool("npm");
    this.hasPodman = checkTool("podman");
    this.hasGit = checkTool("git");
    this.hasPodmanCompose = checkTool("podman-compose");
    this.usePodmanSubcommand = !this.hasPodmanCompose && checkTool("podman compose");
    if (this.usePodmanSubcommand) {
      this.hasPodmanCompose = true;
    }

    this.server = new McpServer({
      name: packageJson.name,
      version: packageJson.version,
    }, {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {}
      },
      instructions: this.generateInstructions(allowWrite, enableNode, enableProject, enablePodman)
    });

    this.scratchpadManager = new ScratchpadManager(dbPath, maxDbSize, rootDir, projectId);
    this.scratchpadManager.on('jobFinished', (jobId) => {
      this.server.sendResourceListChanged();
      this.scratchpadManager.cleanupExpiredJobs().catch(() => {});
    });
    this.dbAdapter = new DbStorageAdapter(this.scratchpadManager);
    this.executor = new CommandExecutor(rootDir, this.scratchpadManager, {
      enableNode: this.enableNode,
      enablePodman: this.enablePodman
    });

    this.fsTools = new FilesystemTools(rootDir, allowWrite, this.scratchpadManager, enableProject, projectId, {
      hasGit: this.hasGit,
      hasFd: this.hasFd
    }, this.executor);
    this.gitTools = new GitTools(rootDir, this.scratchpadManager, this.executor);
    this.fetchTools = new FetchTools(this.scratchpadManager);
    this.nodeTools = new NodeTools(this.executor);
    this.podmanTools = new PodmanTools(this.executor, this.usePodmanSubcommand);
    this.projectTools = new ProjectTools(rootDir, this.scratchpadManager, projectId);
    this.systemTools = new SystemTools(this.executor, this.scratchpadManager);

    this.setupTools();

  }

  private setupTools() {
    // Capture rootDir and projectId for cache isolation
    const rootDir = (this.fsTools as any).rootDir;
    const projectId = this.projectId;
    const persistentMemo = (func: any, options?: any) => memo(func, {
      storage: this.dbAdapter,
      keyHash: (args) => generateHash({ ...args, _projectRoot: rootDir, _projectId: projectId }),
      ...options
    });

    // Filesystem Tools
    this.server.registerTool(
      "list_directory",
      {
        description: FilesystemSchema.list_directory.description,
        inputSchema: FilesystemSchema.list_directory.parameters
      },
      persistentMemo((args: any) => this.fsTools.listDirectory(args)) as any
    );

    this.server.registerTool(
      "get_file_info",
      {
        description: FilesystemSchema.get_file_info.description,
        inputSchema: FilesystemSchema.get_file_info.parameters
      },
      persistentMemo((args: any) => this.fsTools.getFileInfo(args)) as any
    );

    const readFileDesc = FilesystemSchema.read_file.description +
      (this.hasJq || this.hasYq ? ` Filters available: ${[this.hasJq ? "jq" : null, this.hasYq ? "yq" : null].filter(Boolean).join(", ")}.` : "");

    this.server.registerTool(
      "read_file",
      {
        description: readFileDesc,
        inputSchema: FilesystemSchema.read_file.parameters
      },
      persistentMemo((args: any) => this.fsTools.readFile(args)) as any
    );

    this.server.registerTool(
      "search_files",
      {
        description: FilesystemSchema.search_files.description,
        inputSchema: FilesystemSchema.search_files.parameters
      },
      persistentMemo((args: any) => this.fsTools.searchFiles(args), { cacheLimit: 5 }) as any
    );

    this.server.registerTool(
      "grep",
      {
        description: FilesystemSchema.grep.description,
        inputSchema: FilesystemSchema.grep.parameters
      },
      persistentMemo((args: any) => this.fsTools.grep(args), { cacheLimit: 5 }) as any
    );

    // Register diff tool if available in environment
    if (this.hasDiff) {
      this.server.registerTool(
        "diff",
        {
          description: FilesystemSchema.diff.description,
          inputSchema: FilesystemSchema.diff.parameters
        },
        persistentMemo((args: any) => this.fsTools.diff(args), { cacheLimit: 5 }) as any
      );
    }

    this.server.registerTool(
      "write_files",
      {
        description: FilesystemSchema.write_files.description,
        inputSchema: FilesystemSchema.write_files.parameters
      },
      ((args: any) => this.fsTools.writeFiles(args)) as any
    );

    this.server.registerTool(
      "update_file",
      {
        description: FilesystemSchema.update_file.description,
        inputSchema: FilesystemSchema.update_file.parameters
      },
      ((args: any) => this.fsTools.updateFile(args)) as any
    );

    // Git Tools
    this.server.registerTool(
      "git_log",
      {
        description: GitSchema.git_log.description,
        inputSchema: GitSchema.git_log.parameters
      },
      persistentMemo((args: any) => this.gitTools.gitLog(args)) as any
    );

    this.server.registerTool(
      "git_show",
      {
        description: GitSchema.git_show.description,
        inputSchema: GitSchema.git_show.parameters
      },
      persistentMemo((args: any) => this.gitTools.gitShow(args)) as any
    );

    this.server.registerTool(
      "git_diff",
      {
        description: GitSchema.git_diff.description,
        inputSchema: GitSchema.git_diff.parameters
      },
      persistentMemo((args: any) => this.gitTools.gitDiff(args)) as any
    );

    this.server.registerTool(
      "git_query",
      {
        description: GitSchema.git_query.description,
        inputSchema: GitSchema.git_query.parameters
      },
      persistentMemo((args: any) => this.gitTools.gitQuery(args), { cacheLimit: 15 }) as any
    );

    // Fetch Tool
    this.server.registerTool(
      "fetch_url",
      {
        description: FetchSchema.fetch_url.description,
        inputSchema: FetchSchema.fetch_url.parameters
      },
      persistentMemo((args: any) => this.fetchTools.fetchUrl(args)) as any
    );

    this.server.registerTool(
      "run_async_command",
      {
        description: SystemSchema.run_async_command.description,
        inputSchema: SystemSchema.run_async_command.parameters
      },
      (args: any) => this.systemTools.runAsyncCommand(args) as any
    );

    this.server.registerTool(
      "get_async_job_status",
      {
        description: SystemSchema.get_async_job_status.description,
        inputSchema: SystemSchema.get_async_job_status.parameters
      },
      (args: any) => this.systemTools.getAsyncJobStatus(args) as any
    );

    this.server.registerTool(
      "stop_async_job",
      {
        description: SystemSchema.stop_async_job.description,
        inputSchema: SystemSchema.stop_async_job.parameters
      },
      (args: any) => this.systemTools.stopAsyncJob(args) as any
    );

    this.server.registerTool(
      "list_async_jobs",
      {
        description: SystemSchema.list_async_jobs.description,
        inputSchema: SystemSchema.list_async_jobs.parameters
      },
      (args: any) => this.systemTools.listAsyncJobs() as any
    );

    // System Tools
    if (this.hasPs || this.hasLsof || this.hasNetstat) {
      const systemInfoDesc = SystemSchema.get_system_info.description +
        ` Available types: ${[this.hasPs ? "processes" : null, this.hasLsof ? "ports" : null, this.hasNetstat ? "network" : null].filter(Boolean).join(", ")}.`;

      this.server.registerTool(
        "get_system_info",
        {
          description: systemInfoDesc,
          inputSchema: SystemSchema.get_system_info.parameters
        },
        persistentMemo((args: any) => this.systemTools.getSystemInfo(args)) as any
      );
    }

    // Node and NPM Tools (Conditional)
    if (this.enableNode && (this.hasNode || this.hasNpm)) {
      if (this.hasNode) {
        this.server.registerTool(
          "node",
          {
            description: NodeSchema.node.description,
            inputSchema: NodeSchema.node.parameters
          },
          ((args: any) => this.nodeTools.node(args)) as any
        );
      }

      if (this.hasNpm) {
        this.server.registerTool(
          "npm",
          {
            description: NodeSchema.npm.description,
            inputSchema: NodeSchema.npm.parameters
          },
          ((args: any) => this.nodeTools.npm(args)) as any
        );
      }
    }

    // Podman Tools (Conditional)
    if (this.enablePodman && this.hasPodman) {
      this.server.registerTool(
        "podman",
        {
          description: PodmanSchema.podman.description,
          inputSchema: PodmanSchema.podman.parameters
        },
        ((args: any) => this.podmanTools.podman(args)) as any
      );

      if (this.hasPodmanCompose) {
        this.server.registerTool(
          "podman_compose",
          {
            description: PodmanSchema.podman_compose.description,
            inputSchema: PodmanSchema.podman_compose.parameters
          },
          ((args: any) => this.podmanTools.podmanCompose(args)) as any
        );
      }
    }

    // Project Tools (Conditional)
    const jobsCallback = async (uri: URL, params: any) => {
      const jobId = params.jobId;
      const job = await this.scratchpadManager.getJob(jobId);

      if (!job) {
        throw new Error(`Job not found for URI ${uri}: ${jobId}`);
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
        text += `(Job is still running. Refresh this resource to see updated output.)\n`;
      }

      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text
        }]
      };
    };

    const jobsListCallback = async (uri: URL) => {
      const result = await this.systemTools.listAsyncJobs();
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text: (result.content[0] as any).text
        }]
      };
    };

    this.server.registerResource(
      "async-job-result",
      new ResourceTemplate("results://{jobId}", { list: undefined }),
      {
        title: 'Background Job Result',
        description: "Results of an asynchronous background task"
      },
      jobsCallback
    );

    this.server.registerResource(
      "async-jobs-list",
      "jobs://list",
      {
        title: 'Background Jobs List',
        description: "List of all active and recent background jobs"
      },
      jobsListCallback
    );

    if (this.enableProject) {
      this.server.registerTool(
        "record_decision",
        {
          description: ProjectSchema.record_decision.description,
          inputSchema: ProjectSchema.record_decision.parameters
        },
        ((args: any) => this.projectTools.recordDecision(args)) as any
      );

      this.server.registerTool(
        "search_decisions",
        {
          description: ProjectSchema.search_decisions.description,
          inputSchema: ProjectSchema.search_decisions.parameters
        },
        ((args: any) => this.projectTools.searchDecisions(args)) as any
      );

      this.server.registerTool(
        "get_decision_log",
        {
          description: ProjectSchema.get_decision_log.description,
        inputSchema: ProjectSchema.get_decision_log.parameters
      },
      ((args: any) => this.projectTools.getDecisionLog(args)) as any
    );

    this.server.registerTool(
      "get_decision_entry",
      {
        description: ProjectSchema.get_decision_entry.description,
        inputSchema: ProjectSchema.get_decision_entry.parameters
      },
      ((args: any) => this.projectTools.getDecisionEntry(args)) as any
    );

    this.server.registerPrompt(
      "record",
      {
        title: 'Record a decision',
        description: 'Record a decision, plan, or conversation.',
        argsSchema: {
          directions: z.string().describe("Directions on what to record (e.g. 'the plan that was just reviewed or finalized')")
        }
      },
      (args) => ({
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: `1. First, review the users directions
  - ${args.directions}
2. Next, review your recent user conversation and changes
3. Then, use the "record_decision" tool to document the user's request for optimized search and recall:
  - Provide a concise title
  - Provide a detailed plan, discovery, future work, followup tasks, or chat (including rationale and consequences)
  - Provide an appropriate category (e.g. architectural, plans, instructions, manual)
4. Finally, confirm that the decision was recorded correctly
`
          }
        }]
      })
    );

    // Shared callback for both records://{hash} and records://{id} templates
    const recordsCallback = async (uri: URL, params: any) => {
      const value = params.hash ?? params.id;
      const entry = await this.scratchpadManager.getByHash(value);

      if (!entry) {
        throw new Error(`Record not found for URI ${uri}: ${value}`);
      }

      const text = entry.content instanceof Uint8Array
        ? new TextDecoder().decode(entry.content)
        : String(entry.content);

      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text
        }]
      };
    };

      this.server.registerResource(
        "project-context",
        'records://context',
        {
          title: 'MCP Server Context',
          description: "Information about the MCP server."
        },
        (passedUri: URL) => (
          {
            contents: [{
              uri: passedUri?.toString(),
              mimeType: 'text/markdown',
              text: `This MCP server provides access to the following features:
**Key Features:**
- Using MCP tools records a SQLite action log that can be persisted and searched later, and used to help recreate process and decision making.
- Record planning and decision making for context optimized SQLite persistence and keyword search.
- Optimized file and directory searching.
- Asynchronous background tasks for long-running operations.

**Environment:**
- Process output is limited to ${getFormattedMaxBuffer()}. Redirect to a file for larger logs if using shell-like tools (node, npm, podman).
- Background job results expire after 24 hours.`
            }]
          }
        )
      );

    this.server.registerResource(
      "project-record-hash",
      new ResourceTemplate("records://{hash}", { list: undefined }),
      {
        title: 'Scratchpad Record (by hash or id)',
        description: "Historical point-in-time planning or content snapshot (resolved by hash or id)"
      },
      recordsCallback
    );

    this.server.registerResource(
      "project-record-id",
      new ResourceTemplate("records://{id}", { list: undefined }),
      {
        title: 'Scratchpad Record (by id or hash)',
        description: "Historical point-in-time planning or content snapshot (resolved by id or hash)"
      },
      recordsCallback
    );
}
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error(`${packageJson.name} Server running on stdio`);
  }

  async terminate() {
    await this.scratchpadManager.terminate();
  }

  private generateInstructions(allowWrite: boolean, enableNode: boolean, enableProject: boolean, enablePodman: boolean): string {
    const parts = [];
    if (enableNode) parts.push("accessing node and npm");
    if (enablePodman && this.hasPodman) {
      parts.push(`accessing podman${this.hasPodmanCompose ? " and podman-compose" : ""}`);
    }

    const fsParts = ["file reads", "metadata inspection (get_file_info)"];
    if (this.hasJq || this.hasYq) {
      const filters = [this.hasJq ? "jq" : null, this.hasYq ? "yq" : null].filter(Boolean);
      fsParts[0] += ` (advanced filtering with ${filters.join("/")})`;
    }
    if (allowWrite) fsParts.push("writes and updates");

    let searchPart = "file and directory listing and searching (list_directory, search_files, grep)";
    const searchCapabilities = ["list_directory", "search_files", "grep"];
    if (this.hasDiff) searchCapabilities.push("diff");

    searchPart = `file and directory listing, searching, and comparison (${searchCapabilities.join(", ")})`;
    fsParts.push(searchPart);

    parts.push(`using ${fsParts.join(", ")}`);

    parts.push("basic git readonly operations (log, show, diff, query)", "web fetch");

    const sysCapabilities = [this.hasPs ? "processes" : null, this.hasLsof ? "ports" : null, this.hasNetstat ? "network" : null].filter(Boolean);
    if (sysCapabilities.length > 0) {
      parts.push(`system monitoring (${sysCapabilities.join(", ")})`);
    }

    if (enableProject) parts.push("recording and searching decision planning and logs");

    parts.push("running and monitoring long-running background tasks (run_async_command, get_async_job_status)");

    return `Use this for ${parts.join(", ")}.`;
  }
}
