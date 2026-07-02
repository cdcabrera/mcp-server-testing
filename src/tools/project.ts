import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ScratchpadManager } from "../services/scratchpadManager.js";

export const ProjectSchema = {
  record_decision: {
    description: "Explicitly record for searchability significant architecture decisions, project decisions, project plans, and plan revisions.",
    parameters: {
      title: z.string().describe("Brief title of the decision"),
      description: z.string().describe("Detailed rationale and context for the decision"),
      category: z.enum(["architectural", "refactor", "feature", "future", "instructions", "investigation", "discovery", "plan", "chat", "followup", "manual"]).default("manual").describe("Category of the decision"),
      keywords: z.array(z.string()).optional().describe("Optional caller-supplied keywords/tags. Merged with auto-derived keywords (from title + category + first sentence of description) and indexed in FTS5 for optimized search.")
    }
  },
  get_decision_entry: {
    description: "Retrieve a specific decision entry and its associated record content (if any).",
    parameters: {
      id: z.number().optional().describe("The numeric ID of the decision to retrieve"),
      hash: z.string().optional().describe("The specific record hash (e.g., from a records:// URI) to retrieve")
    }
  },
  search_decisions: {
    description: "Search through historical decisions using keywords, dates, or file paths. Returns lightweight summary rows (id, title, category, source_tool, project_id, created_at, snippet) by default; set full=true for the complete payload (description, file_paths, snapshot_id). Bare multiword queries match all tokens as prefixes (e.g. 'phase 8' -> phase* AND 8*); wrap in double quotes for exact phrase match.",
    parameters: {
      query: z.string().optional().describe("Search query. Bare tokens are matched as prefixes; quoted queries (\"phase 8\") are exact phrases."),
      scope: z.enum(["keywords", "title", "all"]).optional().default("keywords").describe("Which FTS columns to match against. 'keywords' (default) is fastest and narrowest; 'title' matches keywords+title; 'all' matches every indexed column including description."),
      full: z.boolean().optional().default(false).describe("If true, include the full row (description, file_paths, snapshot_id) instead of a summary."),
      file_path: z.string().optional().describe("Filter by affected file path"),
      start_date: z.string().optional().describe("ISO date string for start of search range"),
      end_date: z.string().optional().describe("ISO date string for end of search range"),
      category: z.string().optional().describe("Filter by decision category"),
      limit: z.number().optional().default(20).describe("Maximum number of results to return (default 20)"),
      offset: z.number().optional().default(0).describe("Number of results to skip")
    }
  },
  get_decision_log: {
    description: "Retrieve a chronological list of recent project milestones and changes.",
    parameters: {
      category: z.string().optional().describe("Filter by category"),
      limit: z.number().optional().default(20).describe("Maximum number of results to return"),
      offset: z.number().optional().default(0).describe("Number of results to skip")
    }
  }
};

export class ProjectTools {
  constructor(private rootDir: string, private scratchpad: ScratchpadManager, private projectId: string = "") {}

  async recordDecision(args: { title: string; description: string; category: string; keywords?: string[] }) {
    try {
      const id = await this.scratchpad.recordDecision({
        ...args,
        project_id: this.projectId,
        project_root: this.rootDir,
        source_tool: "project:record_decision"
      });
      return {
        content: [{
          type: "text" as const,
          text: `Decision recorded with ID: ${id}`
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to record decision: ${error.message}`);
    }
  }

  async searchDecisions(args: any) {
    try {
      const results = await this.scratchpad.searchDecisions({
        ...args,
        project_id: this.projectId,
        project_root: this.rootDir
      });
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(results, null, 2)
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to search decisions: ${error.message}`);
    }
  }

  async getDecisionLog(args: { category?: string; limit?: number; offset?: number }) {
    try {
      const results = await this.scratchpad.searchDecisions({
        ...args,
        project_id: this.projectId,
        project_root: this.rootDir
      });
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(results, null, 2)
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Failed to get decision log: ${error.message}`);
    }
  }

  async getDecisionEntry(args: { id?: number; hash?: string }) {
    try {
      if (args.hash) {
        const entry = await this.scratchpad.getByHash(args.hash);
        if (!entry) {
          throw new McpError(ErrorCode.InvalidRequest, `Record not found for hash: ${args.hash}`);
        }
        return {
          content: [{
            type: "text" as const,
            text: entry.content instanceof Uint8Array ? new TextDecoder().decode(entry.content) : String(entry.content)
          }]
        };
      }

      if (args.id) {
        const decision = await this.scratchpad.getDecisionById(args.id);
        if (!decision) {
          throw new McpError(ErrorCode.InvalidRequest, `Decision not found for ID: ${args.id}`);
        }

        let content = JSON.stringify(decision, null, 2);

        // Resolve linked snapshot_id hashes (comma-separated)
        if (decision.snapshot_id) {
          const hashes = String(decision.snapshot_id).split(',').map((s: string) => s.trim()).filter(Boolean);
          for (const hash of hashes) {
            const entry = await this.scratchpad.getByHash(hash);
            if (entry) {
              const recordContent = entry.content instanceof Uint8Array ? new TextDecoder().decode(entry.content) : String(entry.content);
              content += `\n\n--- Linked Record Content (${hash}) ---\n\n${recordContent}`;
            }
          }
        }

        return {
          content: [{
            type: "text" as const,
            text: content
          }]
        };
      }

      throw new McpError(ErrorCode.InvalidParams, "Either 'id' or 'hash' must be provided.");
    } catch (error: any) {
      if (error instanceof McpError) throw error;
      throw new McpError(ErrorCode.InternalError, `Failed to get decision entry: ${error.message}`);
    }
  }
}
