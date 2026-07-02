import { parentPort, workerData } from 'node:worker_threads';
import { ScratchpadService } from './scratchpadService.js';

const service = new ScratchpadService(workerData.dbPath, workerData.maxDbSize, false, workerData.projectId);

parentPort?.on('message', async (message) => {
  const { id, action, payload } = message;
  try {
    let result;
    switch (action) {
      case 'set':
        result = await service.set(payload.key, payload.content, payload.metadata);
        break;
      case 'get':
        result = await service.get(payload.key);
        break;
      case 'getByHash':
        result = await service.getByHash(payload.hash);
        break;
      case 'search':
        result = await service.search(payload.key, payload.query, payload.contextLines);
        break;
      case 'readRange':
        result = await service.readRange(payload.key, payload.startLine, payload.endLine);
        break;
      case 'readSlice':
        result = await service.readSlice(payload.key, payload.options);
        break;
      case 'loadFromFile':
        result = await service.loadFromFile(payload.key, payload.filePath, payload.metadata);
        break;
      case 'loadFromCommand':
        result = await service.loadFromCommand(payload.key, payload.command, payload.args, payload.cwd, payload.metadata);
        break;
      case 'loadFromCommands':
        result = await service.loadFromCommands(payload.key, payload.executable, payload.commandList, payload.cwd, payload.metadata);
        break;
      case 'list':
        result = await service.list();
        break;
      case 'delete':
        result = await service.delete(payload.key);
        break;
      case 'sync':
        result = await service.sync(payload.keys);
        break;
      case 'saveToFile':
        result = await service.saveToFile(payload.key, payload.filePath);
        break;
      case 'appendKeyToFile':
        result = await service.appendKeyToFile(payload.key, payload.filePath);
        break;
      case 'writeContentToFile':
        result = await service.writeContentToFile(payload.content, payload.filePath, payload.append);
        break;
      case 'recordDecision':
        result = service.recordDecision(payload.decision);
        break;
      case 'getDecisionById':
        result = service.getDecisionById(payload.id);
        break;
      case 'searchDecisions':
        result = service.searchDecisions(payload.filters);
        break;
      case 'createJob':
        result = service.createJob(payload.job);
        break;
      case 'updateJob':
        result = service.updateJob(payload.id, payload.updates);
        break;
      case 'getJob':
        result = service.getJob(payload.id);
        break;
      case 'listJobs':
        result = service.listJobs();
        break;
      case 'cleanupExpiredJobs':
        result = service.cleanupExpiredJobs();
        break;
      default:
        throw new Error(`Unknown action: ${action}`);
    }
    parentPort?.postMessage({ id, result });
  } catch (error: any) {
    parentPort?.postMessage({ id, error: error.message });
  }
});
