import React, { useEffect } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { Eye, MessageSquareDashed, PanelLeftOpen, PanelRightOpen } from "lucide-react";
import type { IPlatformBridge } from "../bridge/platform-bridge.js";
import { useHarnessRuntime } from "../runtime/useHarnessRuntime.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { ArtifactsPane } from "./ArtifactsPane.js";
import { BuiltInBrowserPane } from "./BuiltInBrowserPane.js";
import { ChatThread } from "./ChatThread.js";
import { ComposerDock } from "./ComposerDock.js";
import { DiffReviewerPane } from "./DiffReviewerPane.js";
import { FileTreePane } from "./FileTreePane.js";
import { LeftSidebar } from "./LeftSidebar.js";
import {
  CustomizeModal,
  RoutinesModal,
  SearchModal,
  SettingsModal
} from "./Modals.js";
import { RightInspector } from "./RightInspector.js";
import { SideChatDrawer } from "./SideChatDrawer.js";
import { TerminalPane } from "./TerminalPane.js";

export const WorkbenchLayout: React.FC<{ platformBridge: IPlatformBridge }> = ({
  platformBridge
}) => {
  const runtime = useHarnessRuntime();
  const {
    init,
    leftSidebarOpen,
    toggleLeftSidebar,
    rightInspectorOpen,
    toggleRightInspector,
    viewDensity,
    cycleViewDensity,
    openPanels,
    togglePanel,
    sideChatOpen,
    setModalOpen,
    activeArtifactId,
    workbenchMode,
    connected,
    connectionError,
    client
  } = useHarnessStore();

  useEffect(() => {
    void init(platformBridge.defaultServerUrl);
  }, [init, platformBridge.defaultServerUrl]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "o") {
        e.preventDefault();
        cycleViewDensity();
      } else if (mod && e.key === ";") {
        e.preventDefault();
        setModalOpen("sideChat", !sideChatOpen);
      } else if (mod && e.key === "`") {
        e.preventDefault();
        togglePanel("terminal");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cycleViewDensity, setModalOpen, sideChatOpen, togglePanel]);

  const showFiles = openPanels.includes("files");
  const showDiff = openPanels.includes("diff");
  const showBrowser = openPanels.includes("browser");
  const showTerminal = openPanels.includes("terminal");

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div
        className="flex h-screen w-screen overflow-hidden"
        style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
      >
        <LeftSidebar />

        {/* Central Dynamic Main Workspace */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Minimal Frameless Header Bar */}
          <header
            data-tauri-drag-region
            className="flex h-11 shrink-0 items-center justify-between px-3 text-xs"
            style={{ borderBottom: "1px solid var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2">
              {!leftSidebarOpen && (
                <button
                  type="button"
                  title="Expand left sidebar"
                  onClick={toggleLeftSidebar}
                  className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                >
                  <PanelLeftOpen className="h-4 w-4" />
                </button>
              )}
              <span className="font-medium" style={{ color: "var(--text-secondary)" }}>
                {workbenchMode === "code" ? "Code Workbench" : "Cowork"}
              </span>
              {!connected && connectionError && (
                <span className="flex items-center gap-1 rounded-full bg-red-500/15 py-0.5 pl-2 pr-1 text-[11px] text-red-500">
                  <span>Disconnected ({connectionError})</span>
                  <button
                    type="button"
                    onClick={() => void init(client.getBaseUrl())}
                    className="rounded-full px-1.5 py-0.5 font-medium hover:bg-red-500/15"
                  >
                    Retry
                  </button>
                  <button
                    type="button"
                    onClick={() => setModalOpen("settings", true)}
                    className="rounded-full px-1.5 py-0.5 font-medium hover:bg-red-500/15"
                  >
                    Settings
                  </button>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                title="Cycle View Density (Ctrl+O)"
                onClick={cycleViewDensity}
                className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] capitalize transition hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{viewDensity}</span>
              </button>

              <button
                type="button"
                title="Open Side Chat (Ctrl+;)"
                onClick={() => setModalOpen("sideChat", !sideChatOpen)}
                className="flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: sideChatOpen ? "var(--accent-soft)" : "transparent",
                  color: sideChatOpen ? "var(--accent)" : "var(--text-secondary)"
                }}
              >
                <MessageSquareDashed className="h-3.5 w-3.5" />
                <span>Side Chat</span>
              </button>

              {!rightInspectorOpen && (
                <button
                  type="button"
                  title="Expand right inspector"
                  onClick={toggleRightInspector}
                  className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]"
                >
                  <PanelRightOpen className="h-4 w-4" />
                </button>
              )}
            </div>
          </header>

          {/* Elastic Multi-Panel Workspace Area */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {showFiles && <FileTreePane />}

            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <ChatThread platformBridge={platformBridge} />
                  </div>
                  <ComposerDock platformBridge={platformBridge} />
                </div>

                {activeArtifactId && <ArtifactsPane />}
                {showDiff && <DiffReviewerPane />}
                {showBrowser && <BuiltInBrowserPane platformBridge={platformBridge} />}
              </div>

              {showTerminal && <TerminalPane />}
            </div>
          </div>
        </main>

        <RightInspector platformBridge={platformBridge} />

        {/* Modals & Side Chat Drawer */}
        <SideChatDrawer />
        <SearchModal />
        <CustomizeModal />
        <RoutinesModal />
        <SettingsModal />
      </div>
    </AssistantRuntimeProvider>
  );
};
