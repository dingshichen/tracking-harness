import {
  BaseStore,
  type Item,
  type Operation,
  type OperationResults,
  type SearchItem
} from "@langchain/langgraph-checkpoint";
import type { IKeyValueStore } from "@tracking-harness/protocol";

/**
 * Adapts a platform-agnostic IKeyValueStore (SQLite in driver-local, Postgres in driver-sandbox)
 * into a LangGraph BaseStore for Deep Agents StoreBackend & MemoryMiddleware.
 */
export class DriverLangGraphStore extends BaseStore {
  constructor(private readonly kv: IKeyValueStore) {
    super();
  }

  async batch<Op extends Operation[]>(operations: Op): Promise<OperationResults<Op>> {
    const results: unknown[] = [];
    for (const op of operations) {
      if ("key" in op && "value" in op) {
        if (op.value === null) {
          await this.kv.delete(op.namespace, op.key);
        } else {
          await this.kv.put(op.namespace, op.key, op.value);
        }
        results.push(undefined);
      } else if ("key" in op) {
        const record = await this.kv.get(op.namespace, op.key);
        const item: Item | null = record
          ? {
              namespace: record.namespace,
              key: record.key,
              value: record.value,
              createdAt: new Date(record.createdAt),
              updatedAt: new Date(record.updatedAt)
            }
          : null;
        results.push(item);
      } else if ("namespacePrefix" in op) {
        const entries = await this.kv.list(
          op.namespacePrefix,
          op.limit ?? 50,
          op.offset ?? 0
        );
        const searchItems: SearchItem[] = entries
          .filter((entry) => matchesFilter(entry.value, op.filter))
          .map((entry) => ({
            namespace: entry.namespace,
            key: entry.key,
            value: entry.value,
            createdAt: new Date(entry.createdAt),
            updatedAt: new Date(entry.updatedAt),
            score: op.query
              ? JSON.stringify(entry.value).toLowerCase().includes(op.query.toLowerCase())
                ? 1
                : 0.1
              : undefined
          }));
        results.push(searchItems);
      } else {
        // ListNamespacesOperation
        const prefix = op.matchConditions?.find((m) => m.matchType === "prefix")?.path.filter(
          (s): s is string => s !== "*"
        ) ?? [];
        const entries = await this.kv.list(prefix, op.limit, op.offset);
        const seen = new Set<string>();
        const namespaces: string[][] = [];
        for (const entry of entries) {
          const ns = op.maxDepth ? entry.namespace.slice(0, op.maxDepth) : entry.namespace;
          const sig = JSON.stringify(ns);
          if (!seen.has(sig)) {
            seen.add(sig);
            namespaces.push(ns);
          }
        }
        results.push(namespaces);
      }
    }
    return results as OperationResults<Op>;
  }

  start(): void {
    // Lifecycle managed by IPersistenceDriver
  }

  stop(): void {
    // Lifecycle managed by IPersistenceDriver
  }
}

function matchesFilter(value: Record<string, unknown>, filter?: Record<string, unknown>): boolean {
  if (!filter) return true;
  for (const [key, expected] of Object.entries(filter)) {
    if (value[key] !== expected) return false;
  }
  return true;
}
