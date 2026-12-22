import { create } from "zustand";
import type { HarnessUiState } from "./types.js";
import { registerHarnessStoreSideEffects } from "./listeners.js";
import { createAuthControlCenterSlice } from "./slices/auth-control-center-slice.js";
import { createSharesAndOAuthSlice } from "./slices/shares-and-oauth-slice.js";
import { createAccountAndOrgSlice } from "./slices/account-and-org-slice.js";
import { createConnectionAndSyncSlice } from "./slices/connection-and-sync-slice.js";
import { createUiLayoutAndPanelsSlice } from "./slices/ui-layout-and-panels-slice.js";
import { createTerminalSlice } from "./slices/terminal-slice.js";
import { createSessionLifecycleSlice } from "./slices/session-lifecycle-slice.js";
import { createSessionGroupsAndComposerSlice } from "./slices/session-groups-and-composer-slice.js";
import { createMessagingAndInterruptsSlice } from "./slices/messaging-and-interrupts-slice.js";
import { createWorkspaceAndAssetsSlice } from "./slices/workspace-and-assets-slice.js";
import { createProvidersAndModelsSlice } from "./slices/providers-and-models-slice.js";
import { createCloudBotsAndImSlice } from "./slices/cloud-bots-and-im-slice.js";
import { createEventStreamSlice } from "./slices/event-stream-slice.js";

export * from "./types.js";
export * from "./selectors.js";
export {
  isPlanApprovalInterrupt,
  resolvePlanTargetModes,
  resolveDefaultPlanTargetMode,
  resolveDisplayPlanRecord,
  resolveApprovedPlansForMessage
} from "./helpers/plan-records.js";
export {
  isUnifiedDesktopMode,
  resolveSessionOrigin,
  resolveGroupOrigin,
  resolveActiveConfigMode,
  mergeUnifiedSessions,
  mergeUnifiedSessionGroups
} from "./helpers/unified-desktop.js";

/**
 * Harness Workbench 全局状态仓库：聚合 13 个领域 Slice 并注册跨标签/系统主题/落盘副作用。
 * @author ding.shichen
 */
export const useHarnessStore = create<HarnessUiState>((set, get, api) => ({
  ...createAuthControlCenterSlice(set, get, api),
  ...createSharesAndOAuthSlice(set, get, api),
  ...createAccountAndOrgSlice(set, get, api),
  ...createConnectionAndSyncSlice(set, get, api),
  ...createUiLayoutAndPanelsSlice(set, get, api),
  ...createTerminalSlice(set, get, api),
  ...createSessionLifecycleSlice(set, get, api),
  ...createSessionGroupsAndComposerSlice(set, get, api),
  ...createMessagingAndInterruptsSlice(set, get, api),
  ...createWorkspaceAndAssetsSlice(set, get, api),
  ...createProvidersAndModelsSlice(set, get, api),
  ...createCloudBotsAndImSlice(set, get, api),
  ...createEventStreamSlice(set, get, api),
}));

registerHarnessStoreSideEffects(useHarnessStore);
