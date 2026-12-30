/**
 * Google Gemini JSON Schema 清洗器与工具名双向编解码器。
 *
 * 1) 展开局部 `$defs`/`definitions` 中的 `$ref`（防环）；
 * 2) 兼容 `type: ["string", "null"]` 与含 null 分支的 `anyOf`/`oneOf` → `nullable: true`；
 * 3) `const` → `enum: [String(val)]`；`enum` 统一转为字符串；
 * 4) 剥离 Gemini 拒绝的 JSON Schema 关键字，按白名单保留 `format`；
 * 5) 对非法或超长 MCP 工具名生成确定性 SHA-256 短别名，响应收回时无损还原原名。
 *
 * @author ding.shichen
 */
import { createHash } from "node:crypto";
import { toJsonSchema } from "@langchain/core/utils/json_schema";

const VALID_GEMINI_TOOL_NAME = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;

const ALLOWED_GEMINI_FORMATS = new Set([
  "enum",
  "date-time",
  "float",
  "double",
  "int32",
  "int64"
]);

const STRIPPED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$defs",
  "definitions",
  "additionalProperties",
  "default",
  "examples",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "propertyNames",
  "patternProperties",
  "unevaluatedProperties",
  "contentEncoding",
  "contentMediaType",
  "deprecated",
  "readOnly",
  "writeOnly"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function inferSchemaTypeFromValue(value: unknown): string {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (Array.isArray(value)) return "array";
  if (isRecord(value)) return "object";
  return "string";
}

function lookupLocalRef(
  ref: string,
  defs: Record<string, unknown>
): Record<string, unknown> | null {
  let key: string | null = null;
  if (ref.startsWith("#/$defs/")) {
    key = ref.slice("#/$defs/".length);
  } else if (ref.startsWith("#/definitions/")) {
    key = ref.slice("#/definitions/".length);
  }
  if (!key) return null;
  const decodedKey = key.replace(/~1/g, "/").replace(/~0/g, "~");
  const target = defs[decodedKey] ?? defs[key];
  return isRecord(target) ? target : null;
}

function sanitizeSchemaNode(
  node: unknown,
  defs: Record<string, unknown>,
  visitedRefs: Set<string>
): Record<string, unknown> {
  if (!isRecord(node)) {
    return { type: "object", properties: {} };
  }

  // 合并当前层局部 $defs / definitions（如嵌套定义）
  const localDefs =
    isRecord(node.$defs) || isRecord(node.definitions)
      ? {
          ...defs,
          ...(isRecord(node.definitions) ? node.definitions : {}),
          ...(isRecord(node.$defs) ? node.$defs : {})
        }
      : defs;

  // 展开局部 $ref
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    if (visitedRefs.has(ref)) {
      return {
        type: "object",
        ...(typeof node.description === "string" ? { description: node.description } : {})
      };
    }
    const target = lookupLocalRef(ref, localDefs);
    if (target) {
      const nextVisited = new Set(visitedRefs);
      nextVisited.add(ref);
      const resolved = sanitizeSchemaNode(target, localDefs, nextVisited);
      if (typeof node.description === "string" && !resolved.description) {
        resolved.description = node.description;
      }
      if (typeof node.title === "string" && !resolved.title) {
        resolved.title = node.title;
      }
      if (node.nullable === true) {
        resolved.nullable = true;
      }
      return resolved;
    }
  }

  // 处理含 null 分支的 anyOf / oneOf
  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const branches = node[unionKey];
    if (Array.isArray(branches) && branches.length > 0) {
      const nonNullBranches: unknown[] = [];
      let hasNull = node.nullable === true;
      for (const branch of branches) {
        if (isRecord(branch) && branch.type === "null") {
          hasNull = true;
        } else {
          nonNullBranches.push(branch);
        }
      }
      if (nonNullBranches.length === 1 && hasNull) {
        const single = sanitizeSchemaNode(nonNullBranches[0], localDefs, visitedRefs);
        single.nullable = true;
        if (typeof node.description === "string" && !single.description) {
          single.description = node.description;
        }
        if (typeof node.title === "string" && !single.title) {
          single.title = node.title;
        }
        return single;
      }
      if (nonNullBranches.length > 1) {
        const out: Record<string, unknown> = {
          anyOf: nonNullBranches.map((b) => sanitizeSchemaNode(b, localDefs, visitedRefs))
        };
        if (hasNull) {
          out.nullable = true;
        }
        if (typeof node.description === "string") {
          out.description = node.description;
        }
        if (typeof node.title === "string") {
          out.title = node.title;
        }
        return out;
      }
      if (nonNullBranches.length === 1) {
        const single = sanitizeSchemaNode(nonNullBranches[0], localDefs, visitedRefs);
        if (typeof node.description === "string" && !single.description) {
          single.description = node.description;
        }
        if (typeof node.title === "string" && !single.title) {
          single.title = node.title;
        }
        return single;
      }
    }
  }

  // 处理多非空类型联合（如 type: ["string", "integer"] 或 ["string", "integer", "null"]），
  // 转换为 Gemini Schema 原生支持的 anyOf 联合，保留所有非空类型及其对应约束，避免静默截断为首项。
  if (Array.isArray(node.type)) {
    const types = node.type.filter((item): item is string => typeof item === "string");
    const hasNull = types.includes("null") || node.nullable === true;
    const nonNullTypes = Array.from(new Set(types.filter((t) => t !== "null")));
    if (nonNullTypes.length > 1) {
      const branches = nonNullTypes.map((branchType) => {
        const branchNode: Record<string, unknown> = { type: branchType };
        if (branchType === "object") {
          if (isRecord(node.properties)) branchNode.properties = node.properties;
          if (Array.isArray(node.required)) branchNode.required = node.required;
          if (Array.isArray(node.allOf)) branchNode.allOf = node.allOf;
        } else if (branchType === "array") {
          if (node.items !== undefined) branchNode.items = node.items;
          if (node.minItems !== undefined) branchNode.minItems = node.minItems;
          if (node.maxItems !== undefined) branchNode.maxItems = node.maxItems;
        } else if (branchType === "string") {
          if (node.minLength !== undefined) branchNode.minLength = node.minLength;
          if (node.maxLength !== undefined) branchNode.maxLength = node.maxLength;
          if (node.pattern !== undefined) branchNode.pattern = node.pattern;
          if (node.format === "enum" || node.format === "date-time") {
            branchNode.format = node.format;
          }
          if (Array.isArray(node.enum)) {
            const stringEnums = node.enum.filter((item) => typeof item === "string");
            if (stringEnums.length > 0) branchNode.enum = stringEnums;
          }
        } else if (branchType === "number" || branchType === "integer") {
          if (node.minimum !== undefined) branchNode.minimum = node.minimum;
          if (node.maximum !== undefined) branchNode.maximum = node.maximum;
          if (
            node.format === "float" ||
            node.format === "double" ||
            node.format === "int32" ||
            node.format === "int64"
          ) {
            branchNode.format = node.format;
          }
        }
        return sanitizeSchemaNode(branchNode, localDefs, visitedRefs);
      });
      const unionOut: Record<string, unknown> = { anyOf: branches };
      if (hasNull) {
        unionOut.nullable = true;
      }
      if (typeof node.description === "string") {
        unionOut.description = node.description;
      }
      if (typeof node.title === "string") {
        unionOut.title = node.title;
      }
      return unionOut;
    }
  }

  const out: Record<string, unknown> = {};
  let ownProps: Record<string, unknown> | undefined;
  let ownRequired: string[] = [];

  for (const [key, value] of Object.entries(node)) {
    if (STRIPPED_SCHEMA_KEYS.has(key) || key === "$ref" || key === "allOf") continue;

    if (key === "type") {
      if (Array.isArray(value)) {
        const types = value.filter((item): item is string => typeof item === "string");
        const hasNull = types.includes("null");
        const nonNullTypes = Array.from(new Set(types.filter((t) => t !== "null")));
        if (hasNull) {
          out.nullable = true;
        }
        if (nonNullTypes.length === 1) {
          out.type = nonNullTypes[0];
        }
      } else if (typeof value === "string" && value !== "null") {
        out.type = value;
      }
      continue;
    }

    if (key === "const") {
      if (out.type === undefined) {
        out.type = inferSchemaTypeFromValue(value);
      }
      out.enum = [typeof value === "string" ? value : JSON.stringify(value)];
      continue;
    }

    if (key === "enum" && Array.isArray(value)) {
      const normalized = value.map((item) =>
        typeof item === "string" ? item : item === null ? "null" : String(item)
      );
      if (normalized.length > 0) {
        out.enum = normalized;
      }
      continue;
    }

    if (key === "format") {
      if (typeof value === "string" && ALLOWED_GEMINI_FORMATS.has(value)) {
        out.format = value;
      }
      continue;
    }

    if (key === "properties" && isRecord(value)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value)) {
        cleanProps[propKey] = sanitizeSchemaNode(propVal, localDefs, visitedRefs);
      }
      ownProps = cleanProps;
      continue;
    }

    if (key === "items") {
      if (Array.isArray(value)) {
        out.items =
          value.length > 0 ? sanitizeSchemaNode(value[0], localDefs, visitedRefs) : { type: "string" };
      } else if (isRecord(value)) {
        out.items = sanitizeSchemaNode(value, localDefs, visitedRefs);
      }
      continue;
    }

    if (key === "required" && Array.isArray(value)) {
      ownRequired = value.filter((item): item is string => typeof item === "string" && item.length > 0);
      continue;
    }

    if (
      key === "description" ||
      key === "title" ||
      key === "nullable" ||
      key === "minimum" ||
      key === "maximum" ||
      key === "minLength" ||
      key === "maxLength" ||
      key === "minItems" ||
      key === "maxItems" ||
      key === "pattern"
    ) {
      out[key] = value;
    }
  }

  // 与键遍历顺序无关地合并 allOf：
  // 1) 与同级 properties / required 做并集合并（同级显式属性覆盖同名键，不互相吞并）；
  // 2) 支持非 object 子项（如 $ref 指向 enum / array / number / anyOf 等），保留外层 description / title / nullable。
  const mergedProps: Record<string, unknown> = {};
  const mergedReq = new Set<string>();
  let hasMergedProps = false;

  if (Array.isArray(node.allOf)) {
    for (const entry of node.allOf) {
      const cleaned = sanitizeSchemaNode(entry, localDefs, visitedRefs);
      if (isRecord(cleaned.properties)) {
        Object.assign(mergedProps, cleaned.properties);
        hasMergedProps = true;
      }
      if (Array.isArray(cleaned.required)) {
        for (const r of cleaned.required) {
          if (typeof r === "string" && r.length > 0) mergedReq.add(r);
        }
      }
      if (Array.isArray(cleaned.anyOf) && out.anyOf === undefined) {
        out.anyOf = cleaned.anyOf;
      }
      if (Array.isArray(cleaned.enum) && cleaned.enum.length > 0) {
        if (!Array.isArray(out.enum) || out.enum.length === 0) {
          out.enum = cleaned.enum;
        } else {
          const allowed = new Set(cleaned.enum);
          const intersection = out.enum.filter((item) => allowed.has(item));
          if (intersection.length > 0) {
            out.enum = intersection;
          }
        }
      }
      if (typeof cleaned.type === "string" && out.type === undefined && out.anyOf === undefined) {
        out.type = cleaned.type;
      }
      if (isRecord(cleaned.items) && !isRecord(out.items)) {
        out.items = cleaned.items;
      }
      if (typeof cleaned.format === "string" && out.format === undefined) {
        out.format = cleaned.format;
      }
      if (cleaned.nullable === true) {
        out.nullable = true;
      }
      if (typeof cleaned.description === "string" && out.description === undefined) {
        out.description = cleaned.description;
      }
      if (typeof cleaned.title === "string" && out.title === undefined) {
        out.title = cleaned.title;
      }
      for (const minKey of ["minimum", "minLength", "minItems"] as const) {
        if (typeof cleaned[minKey] === "number") {
          out[minKey] =
            typeof out[minKey] === "number"
              ? Math.max(out[minKey] as number, cleaned[minKey] as number)
              : cleaned[minKey];
        }
      }
      for (const maxKey of ["maximum", "maxLength", "maxItems"] as const) {
        if (typeof cleaned[maxKey] === "number") {
          out[maxKey] =
            typeof out[maxKey] === "number"
              ? Math.min(out[maxKey] as number, cleaned[maxKey] as number)
              : cleaned[maxKey];
        }
      }
      if (typeof cleaned.pattern === "string" && out.pattern === undefined) {
        out.pattern = cleaned.pattern;
      }
    }
  }

  if (ownProps) {
    Object.assign(mergedProps, ownProps);
    hasMergedProps = true;
  }
  for (const r of ownRequired) {
    mergedReq.add(r);
  }
  if (hasMergedProps) {
    out.properties = mergedProps;
  }
  if (mergedReq.size > 0) {
    out.required = Array.from(mergedReq);
  }

  // 统一后置规范化（彻底摆脱源对象键序依赖）：
  // 1) Gemini enum 仅允许搭配 STRING 类型，且不得携带数值专用约束；
  if (Array.isArray(out.enum) && out.enum.length > 0) {
    out.type = "string";
    delete out.minimum;
    delete out.maximum;
    if (
      out.format === "float" ||
      out.format === "double" ||
      out.format === "int32" ||
      out.format === "int64"
    ) {
      delete out.format;
    }
  }

  // 2) 若声明为 object，清理不在 properties 中的 required 项；避免空 required: []
  if (out.anyOf === undefined && (out.type === "object" || isRecord(out.properties))) {
    out.type = "object";
    const props = isRecord(out.properties) ? out.properties : {};
    if (Array.isArray(out.required)) {
      const validReq = out.required.filter(
        (key): key is string => typeof key === "string" && key in props
      );
      if (validReq.length > 0) {
        out.required = validReq;
      } else {
        delete out.required;
      }
    }
  }

  // 3) Gemini 强制要求 ARRAY 类型必须声明合法的 items 字段
  if (out.type === "array" && !isRecord(out.items)) {
    out.items = { type: "string" };
  }

  // 4) 若没有任何 type / anyOf，安全兜底为 object 或 string
  if (out.type === undefined && out.anyOf === undefined) {
    out.type = isRecord(out.properties) ? "object" : "string";
  }

  return out;
}

/**
 * 将任意 JSON Schema 清洗为 Google Gemini API 严格兼容的 Schema 子集。
 *
 * @author ding.shichen
 */
export function sanitizeJsonSchemaForGemini(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) {
    return { type: "object", properties: {} };
  }
  const defs: Record<string, unknown> = {
    ...(isRecord(schema.definitions) ? schema.definitions : {}),
    ...(isRecord(schema.$defs) ? schema.$defs : {})
  };
  const cleaned = sanitizeSchemaNode(schema, defs, new Set());
  if (!cleaned.type && !cleaned.anyOf) {
    cleaned.type = "object";
  }
  if (cleaned.type === "object" && !isRecord(cleaned.properties)) {
    cleaned.properties = {};
  }
  return cleaned;
}

function isZodSchemaLike(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return "_zod" in value || "_def" in value;
}

/**
 * 将 LangChain 工具 schema（Zod v3/v4 或 JSON Schema）转换为 Gemini `parameters` 对象。
 *
 * @author ding.shichen
 */
export function toolSchemaToGeminiParameters(rawSchema: unknown): Record<string, unknown> {
  if (!rawSchema) {
    return { type: "object", properties: {} };
  }
  let jsonSchema: unknown = rawSchema;
  if (isZodSchemaLike(rawSchema)) {
    try {
      jsonSchema = toJsonSchema(rawSchema as Parameters<typeof toJsonSchema>[0]);
    } catch {
      jsonSchema = { type: "object", properties: {} };
    }
  }
  const sanitized = sanitizeJsonSchemaForGemini(jsonSchema);
  if (sanitized.type !== "object") {
    return { type: "object", properties: {} };
  }
  return sanitized;
}

export interface GeminiToolNameCodec {
  encode: (rawName: string) => string;
  decode: (encodedName: string) => string;
}

/**
 * 为 Gemini 工具名生成确定性双向别名映射器（合法规则：`^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$`）。
 *
 * @author ding.shichen
 */
export function createGeminiToolNameCodec(
  rawNames: Iterable<string> = []
): GeminiToolNameCodec {
  const aliases = new Map<string, string>();
  const originals = new Map<string, string>();
  const reserved = new Set<string>();

  for (const name of rawNames) {
    if (typeof name === "string" && VALID_GEMINI_TOOL_NAME.test(name)) {
      reserved.add(name);
    }
  }

  const encode = (rawName: string): string => {
    const text = typeof rawName === "string" ? rawName : "";
    if (!text) return "tool";
    if (VALID_GEMINI_TOOL_NAME.test(text)) {
      return text;
    }
    const existing = aliases.get(text);
    if (existing !== undefined) {
      return existing;
    }
    const sanitized = text.replace(/[^a-zA-Z0-9_.-]/g, "_");
    const safeHead = /^[a-zA-Z_]/.test(sanitized) ? sanitized : `t_${sanitized}`;
    const prefix = safeHead.slice(0, 39);
    let salt = 0;
    let alias: string;
    do {
      const hash = createHash("sha256")
        .update(JSON.stringify([text, salt++]))
        .digest("hex")
        .slice(0, 24);
      alias = `${prefix}_${hash}`.slice(0, 64);
    } while (reserved.has(alias) || originals.has(alias));
    aliases.set(text, alias);
    originals.set(alias, text);
    return alias;
  };

  const decode = (encodedName: string): string => {
    return originals.get(encodedName) ?? encodedName;
  };

  // 预先注册传入的名称以确保别名表完备
  for (const name of rawNames) {
    if (typeof name === "string" && name) {
      encode(name);
    }
  }

  return { encode, decode };
}
