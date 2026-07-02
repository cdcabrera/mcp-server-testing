import { generateHash, isPromise } from './helpers.js';

interface MapLike<K, V> {
  get(key: K): V | undefined | Promise<V | undefined>;
  set(key: K, value: V): any | Promise<any>;
  has(key: K): boolean | Promise<boolean>;
  delete?(key: K): any | Promise<any>;
  clear?(): any | Promise<any>;
}

type MemoCacheHandlerResponse<TReturn = unknown> = {
  remaining: TReturn[];
  removed: TReturn[];
  all: TReturn[];
};

type OnMemoCacheHandler<TReturn = unknown> = (cache: MemoCacheHandlerResponse<TReturn>) => void | Promise<void>;

type MemoDebugHandler<TReturn = unknown> = (info: { type: string; value: unknown; cache: any }) => void;

interface MemoOptions<TArgs extends unknown[] = unknown[], TReturn = unknown> {
  cacheErrors?: boolean;
  cacheLimit?: number;
  debug?: MemoDebugHandler<TReturn>;
  expire?: number;
  keyHash?: (args: Readonly<TArgs>) => unknown;
  onCacheExpire?: OnMemoCacheHandler<TReturn>;
  onCacheRollout?: OnMemoCacheHandler<TReturn>;
  storage?: Map<any, any> | MapLike<any, any> | Promise<Map<any, any> | MapLike<any, any>>;
}

/**
 * Enhanced memoize with support for external storage (Map or MapLike).
 */
const memo = <TArgs extends unknown[], TReturn = unknown>(
  func: (...args: TArgs) => TReturn,
  {
    cacheErrors = true,
    cacheLimit = 1,
    debug = () => {},
    expire,
    keyHash = generateHash,
    onCacheExpire,
    onCacheRollout,
    storage
  }: MemoOptions<TArgs, TReturn> = {}
): ((...args: TArgs) => TReturn | Promise<TReturn>) & { clear: () => void; delete: (key: unknown) => void } => {
  const isCacheErrors = Boolean(cacheErrors);
  const updatedExpire = typeof expire === 'number' ? expire : undefined;

  // Track insertion order for rollout if we are using a Map/MapLike
  const keys: unknown[] = [];

  const ized = function () {
    let resolvedStorage: MapLike<unknown, any> | Map<unknown, any>;
    let storagePromise: Promise<MapLike<unknown, any> | Map<unknown, any>> | undefined;

    if (isPromise(storage)) {
      storagePromise = storage as Promise<MapLike<unknown, any> | Map<unknown, any>>;
    } else if (storage) {
      resolvedStorage = storage as MapLike<unknown, any> | Map<unknown, any>;
    } else {
      resolvedStorage = new Map<unknown, any>();
    }

    let timeout: NodeJS.Timeout | undefined;
    const localCache = new Map<unknown, any>();

    const fn = (...args: TArgs): any => {
      const isMemo = cacheLimit > 0;
      const key = keyHash(args);

      const getResult = (store: MapLike<unknown, any> | Map<unknown, any>) => {
        if (localCache.has(key)) {
          const cached = localCache.get(key);
          debug({ type: 'memo hit (local)', value: cached, cache: localCache });
          return cached;
        }

        const execute = () => {
          const result = func(...args);

          const handleResult = (val: any) => {
            localCache.set(key, val);
            keys.push(key);

            // Background persistent store
            if (store !== localCache) {
                Promise.resolve(store.set(key, val)).catch(() => {});
            }

            if (isMemo && keys.length > cacheLimit) {
              const removedKey = keys.shift();
              if (removedKey !== undefined) {
                const removedValue = localCache.get(removedKey);
                localCache.delete(removedKey);
                // Also delete from persistent store? Maybe not if we want it to persist across restarts
                // But cacheLimit is for memory management.
                if (onCacheRollout) {
                   onCacheRollout({ remaining: [], removed: [removedValue], all: [] });
                }
              }
            }

            if (updatedExpire) {
              clearTimeout(timeout);
              timeout = setTimeout(() => {
                localCache.clear();
                keys.length = 0;
                if (onCacheExpire) onCacheExpire({ remaining: [], removed: [], all: [] });
              }, updatedExpire);
              timeout.unref();
            }

            return val;
          };

          if (isPromise(result)) {
            const p = Promise.resolve(result).then(handleResult).catch(err => {
              localCache.delete(key);
              const idx = keys.indexOf(key);
              if (idx > -1) keys.splice(idx, 1);
              throw err;
            });
            localCache.set(key, p);
            return p;
          } else {
            try {
              return handleResult(result);
            } catch (err) {
              if (isCacheErrors) {
                localCache.set(key, err);
                keys.push(key);
              }
              throw err;
            }
          }
        };

        if (store !== localCache) {
          const stored = store.get(key);
          if (isPromise(stored)) {
            return (stored as Promise<any>).then(val => {
              if (val !== undefined) {
                localCache.set(key, val);
                debug({ type: 'memo hit (store)', value: val, cache: store });
                return val;
              }
              return execute();
            });
          } else if (stored !== undefined) {
            localCache.set(key, stored);
            debug({ type: 'memo hit (store)', value: stored, cache: store });
            return stored;
          }
        }

        return execute();
      };

      if (storagePromise) {
        return storagePromise.then(store => {
          resolvedStorage = store;
          storagePromise = undefined;
          return getResult(store);
        });
      }

      return getResult(resolvedStorage);
    };

    (fn as any).clear = () => {
      localCache.clear();
      keys.length = 0;
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
    };
    (fn as any).delete = (key: unknown) => {
      localCache.delete(key);
      const idx = keys.indexOf(key);
      if (idx > -1) keys.splice(idx, 1);
    };

    return fn as ((...args: TArgs) => any) & { clear: () => void; delete: (key: unknown) => void };
  };

  return ized() as ((...args: TArgs) => TReturn | Promise<TReturn>) & { clear: () => void; delete: (key: unknown) => void };
};

export { memo, type MemoOptions, type MapLike };
