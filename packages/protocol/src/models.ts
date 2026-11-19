import { z } from "zod";

export const LlmProviderIdSchema = z.enum([
  "anthropic",
  "openai",
  "google-genai",
  "deepseek",
  "mock"
]);
export type LlmProviderId = z.infer<typeof LlmProviderIdSchema>;

export const ReasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const PermissionModeSchema = z.enum(["ask", "plan", "code", "auto"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const WorkbenchModeSchema = z.enum(["cowork", "code"]);
export type WorkbenchMode = z.infer<typeof WorkbenchModeSchema>;

export const ViewDensitySchema = z.enum(["summary", "normal", "verbose"]);
export type ViewDensity = z.infer<typeof ViewDensitySchema>;

export const ProviderConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: LlmProviderIdSchema,
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  enabled: z.boolean().default(true)
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const DiscoveredModelSchema = z.object({
  model: z.string(),
  label: z.string(),
  contextWindowTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  ownedBy: z.string().optional()
});
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

export const ModelConfigSchema = z.object({
  id: z.string(),
  providerId: z.string().optional(),
  provider: LlmProviderIdSchema,
  model: z.string(),
  label: z.string(),
  enabled: z.boolean().default(true),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.default("xhigh"),
  contextWindowTokens: z.number().int().positive().default(1_000_000),
  maxOutputTokens: z.number().int().positive().default(16_384),
  temperature: z.number().min(0).max(2).default(0.2),
  fallbackModels: z.array(z.string()).default([])
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const McpServerConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  transport: z.enum(["stdio", "sse", "streamable_http"]),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
  toolCount: z.number().int().nonnegative().default(0)
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const PluginConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean().default(true),
  skills: z.array(z.string()).default([]),
  mcpServerIds: z.array(z.string()).default([])
});
export type PluginConfig = z.infer<typeof PluginConfigSchema>;

export const SkillSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  path: z.string(),
  enabled: z.boolean().default(true),
  tokensEstimate: z.number().int().nonnegative().default(0)
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const MemoryFileSummarySchema = z.object({
  path: z.string(),
  title: z.string(),
  tokensEstimate: z.number().int().nonnegative().default(0),
  updatedAt: z.string().optional()
});
export type MemoryFileSummary = z.infer<typeof MemoryFileSummarySchema>;

export const RoutineDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  prompt: z.string(),
  scheduleCron: z.string().optional(),
  webhookEnabled: z.boolean().default(false),
  webhookSecret: z.string().optional(),
  enabled: z.boolean().default(true),
  workspaceId: z.string().default("default"),
  lastRunAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  lastStatus: z.enum(["idle", "running", "success", "error"]).default("idle")
});
export type RoutineDefinition = z.infer<typeof RoutineDefinitionSchema>;

export const EnvironmentInfoSchema = z.object({
  hostLabel: z.string(),
  mode: z.enum(["local", "sandbox"]),
  platform: z.string(),
  workspaceRoots: z.array(z.string()),
  activeRoot: z.string(),
  gitBranch: z.string().optional(),
  gitDirtyCount: z.number().int().nonnegative().optional(),
  sandboxId: z.string().optional(),
  vncAvailable: z.boolean().default(false)
});
export type EnvironmentInfo = z.infer<typeof EnvironmentInfoSchema>;

export const EnvironmentPresetSchema = z.object({
  id: z.string(),
  name: z.string(),
  workspaceRoots: z.array(z.string()),
  connectorIds: z.array(z.string()),
  permissionMode: PermissionModeSchema.default("auto"),
  createdAt: z.string()
});
export type EnvironmentPreset = z.infer<typeof EnvironmentPresetSchema>;

export const GatewayEndpointSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.enum(["local-inprocess", "local-daemon", "cloud-control-plane"]),
  url: z.string().optional(),
  accountName: z.string().default("forev")
});
export type GatewayEndpoint = z.infer<typeof GatewayEndpointSchema>;

export const HarnessSettingsSchema = z.object({
  activeModelId: z.string().default(""),
  providers: z.array(ProviderConfigSchema).default([]),
  models: z.array(ModelConfigSchema).default([]),
  systemInstructions: z.string().default(""),
  permissionMode: PermissionModeSchema.default("auto"),
  autocompactThresholdRatio: z.number().min(0.4).max(0.95).default(0.82),
  autocompactBufferRatio: z.number().min(0.05).max(0.3).default(0.15),
  mcpServers: z.array(McpServerConfigSchema).default([]),
  plugins: z.array(PluginConfigSchema).default([]),
  activeGatewayId: z.string().default("local-daemon"),
  gateways: z.array(GatewayEndpointSchema).default([])
});
export type HarnessSettings = z.infer<typeof HarnessSettingsSchema>;

/**
 * Partial update schema for settings.update without default-value injection,
 * ensuring omitted fields stay undefined instead of overwriting persisted config.
 * @author ding.shichen
 */
export const HarnessSettingsPatchSchema = z.object({
  activeModelId: z.string().optional(),
  providers: z.array(ProviderConfigSchema).optional(),
  models: z.array(ModelConfigSchema).optional(),
  systemInstructions: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  autocompactThresholdRatio: z.number().min(0.4).max(0.95).optional(),
  autocompactBufferRatio: z.number().min(0.05).max(0.3).optional(),
  mcpServers: z.array(McpServerConfigSchema).optional(),
  plugins: z.array(PluginConfigSchema).optional(),
  activeGatewayId: z.string().optional(),
  gateways: z.array(GatewayEndpointSchema).optional()
});
export type HarnessSettingsPatch = z.infer<typeof HarnessSettingsPatchSchema>;

/**
 * Return only models that are explicitly enabled and whose parent provider (if any) is enabled.
 * @author ding.shichen
 */
export function getEnabledModels(settings?: HarnessSettings | null): ModelConfig[] {
  if (!settings) return [];
  const providers = settings.providers ?? [];
  return (settings.models ?? []).filter((m) => {
    if (m.enabled === false) return false;
    if (m.providerId) {
      const prov = providers.find((p) => p.id === m.providerId);
      return prov ? prov.enabled !== false : false;
    }
    return true;
  });
}

/**
 * Resolve an enabled model configuration and merge credentials/baseUrl from its parent provider.
 * @author ding.shichen
 */
export function resolveEffectiveModelConfig(
  settings: HarnessSettings,
  overrideId?: string
): ModelConfig | null {
  const enabledModels = getEnabledModels(settings);
  if (enabledModels.length === 0) return null;

  const selected =
    (overrideId ? enabledModels.find((m) => m.id === overrideId) : undefined) ??
    (settings.activeModelId
      ? enabledModels.find((m) => m.id === settings.activeModelId)
      : undefined) ??
    enabledModels[0]!;

  const provider = selected.providerId
    ? (settings.providers ?? []).find((p) => p.id === selected.providerId)
    : undefined;

  return {
    ...selected,
    provider: provider?.type ?? selected.provider,
    baseUrl: selected.baseUrl || provider?.baseUrl || undefined,
    apiKey: selected.apiKey || provider?.apiKey || undefined,
    apiKeyEnv: selected.apiKeyEnv || provider?.apiKeyEnv || undefined
  };
}

/**
 * Normalize legacy or partial settings payloads against current defaults.
 * @author ding.shichen
 */
export function normalizeHarnessSettings(
  raw?: Partial<HarnessSettings> | null,
  defaults?: Partial<HarnessSettings>
): HarnessSettings {
  return HarnessSettingsSchema.parse({
    ...defaults,
    ...raw,
    providers: raw?.providers ?? defaults?.providers ?? [],
    models: raw?.models ?? defaults?.models ?? [],
    mcpServers: raw?.mcpServers ?? defaults?.mcpServers ?? [],
    plugins: raw?.plugins ?? defaults?.plugins ?? [],
    gateways: raw?.gateways ?? defaults?.gateways ?? []
  });
}

export const AttachmentRefSchema = z.object({
  id: z.string(),
  kind: z.enum(["file", "folder", "image", "connector"]),
  name: z.string(),
  path: z.string(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional()
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;
