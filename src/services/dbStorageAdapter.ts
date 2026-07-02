import { MapLike } from '../utils/caching.js';
import { ScratchpadManager } from './scratchpadManager.js';

export class DbStorageAdapter implements MapLike<string, any> {
  constructor(private manager: ScratchpadManager) {}

  async has(key: string): Promise<boolean> {
    const entry = await this.manager.get(key);
    return entry !== undefined;
  }

  async get(key: string): Promise<any | undefined> {
    const entry = await this.manager.get(key);
    if (!entry) return undefined;

    let metadata: any = {};
    if (entry.metadata) {
      try {
        metadata = JSON.parse(entry.metadata);
      } catch {
        // ignore
      }
    }

    const content = typeof entry.content === 'string'
      ? entry.content
      : Buffer.from(entry.content).toString('utf-8');

    if (metadata.isJson) {
      try {
        return JSON.parse(content);
      } catch {
        return content;
      }
    }
    return content;
  }

  async set(key: string, value: any): Promise<void> {
    const isJson = typeof value !== 'string' && !(value instanceof Buffer);
    const content = isJson ? JSON.stringify(value) : value;
    const metadata = { isJson };
    await this.manager.set(key, content, metadata);
  }

  async delete(key: string): Promise<void> {
    await this.manager.delete(key);
  }

  async clear(): Promise<void> {
    const list = await this.manager.list();
    await Promise.all(list.map((item: any) => this.manager.delete(item.key)));
  }
}
