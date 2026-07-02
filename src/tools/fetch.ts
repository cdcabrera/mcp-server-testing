import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ScratchpadManager } from "../services/scratchpadManager.js";

export const FetchSchema = {
  fetch_url: {
    description: "Fetch content from one or more URLs async. Supports 'summary' and 'full' detail levels.",
    parameters: {
      urls: z.array(z.string().url()).describe("List of URLs to fetch"),
      detail: z.enum(["summary", "full"]).optional().default("summary").describe("Detail level. 'summary' returns metadata and a snippet, 'full' returns complete content."),
      timeout: z.number().optional().default(15).describe("Request timeout in seconds per URL (default: 15)")
    }
  }
};

export class FetchTools {
  private scratchpad?: ScratchpadManager;

  constructor(scratchpad?: ScratchpadManager) {
    this.scratchpad = scratchpad;
  }

  async fetchUrl(args: { urls: string[]; detail?: "summary" | "full", timeout?: number }) {
    const detail = args.detail || "summary";
    const timeoutSeconds = args.timeout ?? 15;

    try {
      const results = await Promise.all(args.urls.map(async (url) => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), Math.max(1, Math.floor(timeoutSeconds * 1000)));

        try {
          const response = await fetch(url, { signal: controller.signal });
          clearTimeout(timeoutId);
          if (!response.ok) {
            return `--- Fetch from: ${url} FAILED ---\nHTTP error! status: ${response.status}\n\n`;
          }
          const text = await response.text();

          if (detail === "summary") {
             // Trigger background ingestion
             if (this.scratchpad) {
                 this.scratchpad.set(url, text, { url, type: "fetch" }).catch(() => {});
             }
             const snippet = text.slice(0, 1000);
             return `--- Content from: ${url} (Summary) ---\n${snippet}\n\n[TRUNCATED] Use detail: "full" to read complete content.\n\n`;
          }

          // detail === "full"
          if (this.scratchpad) {
              const entry = await this.scratchpad.get(url);
              if (entry) {
                  const text = typeof entry.content === 'string'
                    ? entry.content
                    : Buffer.from(entry.content).toString('utf-8');
                  return `--- Content from: ${url} (Full) ---\n${text}\n\n`;
              }
          }

          return `--- Content from: ${url} (Full) ---\n${text}\n\n`;
        } catch (err: any) {
          clearTimeout(timeoutId);
          if (err.name === 'AbortError') {
            return `--- Fetch from: ${url} TIMED OUT ---\nCommand timed out after ${timeoutSeconds}s.\n\n`;
          }
          return `--- Fetch from: ${url} FAILED ---\nError: ${err.message}\n\n`;
        }
      }));

      return {
        content: [{
          type: "text" as const,
          text: results.join("\n")
        }]
      };
    } catch (error: any) {
      throw new McpError(ErrorCode.InternalError, `Fetch failed: ${error.message}`);
    }
  }
}
