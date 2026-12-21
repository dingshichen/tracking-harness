/**
 * Google Gemini REST v1beta/v1 与 Imagen :predict 协议类型定义。
 *
 * @author ding.shichen
 */

export interface GeminiInlineData {
  mimeType: string;
  data: string;
}

export interface GeminiFileData {
  fileUri: string;
  mimeType?: string;
}

export interface GeminiFunctionCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface GeminiFunctionResponsePart {
  inlineData?: GeminiInlineData;
  fileData?: GeminiFileData;
}

export interface GeminiFunctionResponse {
  id?: string;
  name: string;
  response: Record<string, unknown>;
  parts?: GeminiFunctionResponsePart[];
}

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: GeminiInlineData;
  fileData?: GeminiFileData;
  functionCall?: GeminiFunctionCall;
  functionResponse?: GeminiFunctionResponse;
}

export interface GeminiContent {
  role?: "user" | "model" | "function";
  parts: GeminiPart[];
}

export type GeminiThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";

export interface GeminiThinkingConfig {
  thinkingBudget?: number;
  thinkingLevel?: GeminiThinkingLevel;
  includeThoughts?: boolean;
}

export interface GeminiImageConfig {
  aspectRatio?: string;
  imageSize?: string;
}

export type GeminiResponseModality = "TEXT" | "IMAGE" | "AUDIO";

export interface GeminiGenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  stopSequences?: string[];
  candidateCount?: number;
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  responseModalities?: GeminiResponseModality[];
  thinkingConfig?: GeminiThinkingConfig;
  imageConfig?: GeminiImageConfig;
}

export interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface GeminiTool {
  functionDeclarations?: GeminiFunctionDeclaration[];
}

export interface GeminiFunctionCallingConfig {
  mode?: "AUTO" | "ANY" | "NONE" | "VALIDATED";
  allowedFunctionNames?: string[];
}

export interface GeminiToolConfig {
  functionCallingConfig?: GeminiFunctionCallingConfig;
}

export interface GeminiGenerateContentRequest {
  contents: GeminiContent[];
  systemInstruction?: {
    role?: "user" | "system";
    parts: GeminiPart[];
  };
  tools?: GeminiTool[];
  toolConfig?: GeminiToolConfig;
  generationConfig?: GeminiGenerationConfig;
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  toolUsePromptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

export interface GeminiCandidate {
  index?: number;
  content?: {
    role?: string;
    parts?: GeminiPart[];
  };
  finishReason?: string;
  finishMessage?: string;
  safetyRatings?: Array<Record<string, unknown>>;
}

export interface GeminiApiErrorBody {
  code?: number;
  message?: string;
  status?: string;
  details?: unknown[];
}

export interface GeminiGenerateContentResponse {
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
  responseId?: string;
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
    safetyRatings?: Array<Record<string, unknown>>;
  };
  error?: GeminiApiErrorBody;
}

export interface ImagenPredictInstance {
  prompt: string;
}

export interface ImagenPredictParameters {
  sampleCount?: number;
  aspectRatio?: string;
  personGeneration?: string;
  outputOptions?: {
    mimeType?: string;
  };
}

export interface ImagenPredictRequest {
  instances: ImagenPredictInstance[];
  parameters?: ImagenPredictParameters;
}

export interface ImagenPredictionItem {
  bytesBase64Encoded?: string;
  mimeType?: string;
  prompt?: string;
}

export interface ImagenPredictResponse {
  predictions?: ImagenPredictionItem[];
  error?: GeminiApiErrorBody;
}

export interface VeoPredictInstance {
  prompt: string;
  image?: {
    bytesBase64Encoded: string;
    mimeType: string;
  };
}

export interface VeoPredictParameters {
  aspectRatio?: string;
  resolution?: string;
  durationSeconds?: number;
  sampleCount?: number;
  personGeneration?: string;
}

export interface VeoPredictLongRunningRequest {
  instances: VeoPredictInstance[];
  parameters?: VeoPredictParameters;
}

export interface VeoGeneratedVideoSample {
  video?: {
    uri?: string;
    mimeType?: string;
    bytesBase64Encoded?: string;
  };
}

export interface VeoOperationResponse {
  name?: string;
  done?: boolean;
  error?: GeminiApiErrorBody;
  response?: {
    generateVideoResponse?: {
      generatedSamples?: VeoGeneratedVideoSample[];
      raiMediaFilteredCount?: number;
      raiMediaFilteredReasons?: string[];
    };
    generatedVideos?: VeoGeneratedVideoSample[];
    predictions?: Array<{
      bytesBase64Encoded?: string;
      mimeType?: string;
      uri?: string;
    }>;
  };
}
