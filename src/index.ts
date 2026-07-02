import { McpServerWrapper } from "./server.js";
import path from "node:path";
import { realpathSync } from "node:fs";

const args = process.argv.slice(2);
const rootDirArg = args.find(arg => !arg.startsWith('-'));

const rawRootDir = rootDirArg ? path.resolve(rootDirArg) : (process.env.ROOT_DIRECTORY || process.cwd());
const rootDir = realpathSync(rawRootDir);
const allowWrite = process.env.ALLOW_WRITE === "true";
const enableNode = process.env.ENABLE_NODE === "true";
const enablePodman = process.env.ENABLE_PODMAN === "true";
const enableProject = process.env.ENABLE_PROJECT === "true";
const dbPath = process.env.SCRATCHPAD_DB_PATH || ":memory:";
const resolvedDbPath = dbPath === ":memory:" ? dbPath : path.resolve(dbPath);
const projectId = process.env.SCRATCHPAD_DB_PROJECT_ID || "";
const maxDbSize = process.env.SCRATCHPAD_DB_SIZE_LIMIT ? parseInt(process.env.SCRATCHPAD_DB_SIZE_LIMIT) : 1024 * 1024 * 1024;

if (resolvedDbPath !== ":memory:" && !projectId) {
  console.error("Error: SCRATCHPAD_DB_PROJECT_ID is required when using persistent storage.");
  process.exit(1);
}

const server = new McpServerWrapper(rootDir, allowWrite, resolvedDbPath, maxDbSize, enableNode, enableProject, projectId, enablePodman);

const shutdown = async () => {
  console.error("Shutting down...");
  await server.terminate();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.run().catch((error) => {
  console.error("Fatal error running server:", error);
  process.exit(1);
});
