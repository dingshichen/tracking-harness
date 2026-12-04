/**
 * 控制中心数据库分页参数解析与 SQL LIKE 模式安全转义工具。
 * @author ding.shichen
 */

export interface PaginationParams {
  limit: number;
  offset: number;
}

/**
 * 转义 PostgreSQL LIKE/ILIKE 模式中的通配符与转义字符（配合 ESCAPE '\' 使用）。
 * @author ding.shichen
 */
export function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * 解析并钳制分页参数，确保 limit 处于 [1, maxLimit] 且 offset >= 0。
 * @author ding.shichen
 */
export function parsePaginationParams(
  q: { limit?: string | number; offset?: string | number } | undefined | null,
  defaults: { limit: number; maxLimit: number }
): PaginationParams {
  const rawLimit = q?.limit !== undefined && q.limit !== "" ? Number(q.limit) : defaults.limit;
  const rawOffset = q?.offset !== undefined && q.offset !== "" ? Number(q.offset) : 0;

  const safeLimit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), defaults.maxLimit)
    : defaults.limit;
  const safeOffset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0;

  return {
    limit: safeLimit,
    offset: safeOffset
  };
}

/**
 * 判断查询对象是否显式启用了分页或携带分页/筛选参数（用于兼容旧数组返回契约）。
 * @author ding.shichen
 */
export function hasPaginatedQuery(
  q: Record<string, unknown> | undefined | null,
  keys: readonly string[]
): boolean {
  if (!q) return false;
  if (q.paginated === "1" || q.paginated === "true" || q.paginated === true) {
    return true;
  }
  return keys.some((key) => {
    const val = q[key];
    return val !== undefined && val !== null && String(val).trim() !== "";
  });
}
