// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceTreeNode } from "@tracking-harness/protocol";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { FilePreviewModal } from "../components/FilePreviewModal.js";
import { FileTreePane } from "../components/FileTreePane.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

/**
 * 图片预览缺失数据或解码失败时显示图片预览失败并提供重试的回归测试 (#510)。
 * @author ding.shichen
 */

registerUiWorkbenchHooks();

const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("Image preview load/decode failure state and retry (#510)", () => {
  it("ArtifactsPane shows image preview failure copy with retry instead of unsupported, and recovers on retry", async () => {
    let attempts = 0;
    const callSpy = vi.fn(async (method: string) => {
      if (method === "workspace.previewFile") {
        attempts += 1;
        if (attempts === 1) {
          return {
            path: "/assets/broken.png",
            name: "broken.png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 64,
            contentBase64: ""
          };
        }
        return {
          path: "/assets/broken.png",
          name: "broken.png",
          kind: "image",
          mimeType: "image/png",
          sizeBytes: 68,
          contentBase64: VALID_PNG_BASE64
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      activeSessionId: "sess-img-510-art",
      activeArtifactId: null,
      activeArtifactFile: {
        path: "/assets/broken.png",
        name: "broken.png",
        mimeType: "image/png",
        sessionId: "sess-img-510-art"
      }
    });

    render(
      <ContextMenuProvider>
        <ArtifactsPane />
      </ContextMenuProvider>
    );

    const errBlock = await screen.findByTestId("file-preview-image-error");
    expect(errBlock.textContent).toContain("图片预览失败");
    expect(errBlock.textContent).not.toContain("暂不支持预览");

    const retryBtn = within(errBlock).getByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);

    const recoveredImg = (await screen.findByTestId("file-preview-image")) as HTMLImageElement;
    expect(recoveredImg.getAttribute("src")).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);
    expect(callSpy).toHaveBeenCalledTimes(2);

    // 模拟浏览器解码失败 (img onError) -> 展示图片预览失败并允许再次重试
    fireEvent.error(recoveredImg);
    const decodeErrBlock = await screen.findByTestId("file-preview-image-error");
    expect(decodeErrBlock.textContent).toContain("图片预览失败");
    expect(decodeErrBlock.textContent).not.toContain("暂不支持预览");
    expect(within(decodeErrBlock).getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("FilePreviewModal shows image preview failure with retry even when opened with broken initialData", async () => {
    const callSpy = vi.fn(async (method: string) => {
      if (method === "workspace.previewFile") {
        return {
          path: "/assets/modal.png",
          name: "modal.png",
          kind: "image",
          mimeType: "image/png",
          sizeBytes: 68,
          contentBase64: VALID_PNG_BASE64
        };
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      activeSessionId: "sess-img-510-modal",
      filePreviewTarget: {
        path: "/assets/modal.png",
        name: "modal.png",
        mimeType: "image/png",
        sessionId: "sess-img-510-modal",
        initialData: {
          path: "/assets/modal.png",
          name: "modal.png",
          kind: "image",
          mimeType: "image/png",
          sizeBytes: 64,
          contentBase64: ""
        }
      }
    });

    render(<FilePreviewModal />);

    const errBlock = await screen.findByTestId("file-preview-image-error");
    expect(errBlock.textContent).toContain("图片预览失败");
    expect(errBlock.textContent).not.toContain("暂不支持预览");

    fireEvent.click(within(errBlock).getByRole("button", { name: "重试" }));

    const recoveredImg = (await screen.findByTestId("file-preview-image")) as HTMLImageElement;
    expect(recoveredImg.getAttribute("src")).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);
    expect(callSpy).toHaveBeenCalledTimes(1);
  });

  it("FileTreePane distinguishes image failure with retry from truly unsupported file types", async () => {
    let imageAttempts = 0;
    const treeNodes: WorkspaceTreeNode[] = [
      { path: "/broken.png", name: "broken.png", kind: "file" },
      { path: "/archive.bin", name: "archive.bin", kind: "file" }
    ];
    const callSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.listTree") return { tree: treeNodes };
      if (method === "workspace.previewFile") {
        if (params?.path === "/broken.png") {
          imageAttempts += 1;
          return {
            path: "/broken.png",
            name: "broken.png",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: 68,
            contentBase64: imageAttempts === 1 ? "" : VALID_PNG_BASE64
          };
        }
        if (params?.path === "/archive.bin") {
          return {
            path: "/archive.bin",
            name: "archive.bin",
            kind: "unsupported",
            mimeType: "application/octet-stream",
            sizeBytes: 1024,
            reason: "暂不支持预览此文件类型。"
          };
        }
      }
      return {};
    });

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      workspaceTree: treeNodes,
      activeSessionId: "sess-img-510-tree"
    });

    render(
      <ContextMenuProvider>
        <FileTreePane />
      </ContextMenuProvider>
    );

    fireEvent.click(screen.getByText("broken.png"));
    const imgErrBlock = await screen.findByTestId("file-tree-preview-image-error");
    expect(imgErrBlock.textContent).toContain("图片预览失败");
    expect(imgErrBlock.textContent).not.toContain("暂不支持预览");
    expect(screen.queryByTestId("file-tree-preview-unsupported")).toBeNull();

    fireEvent.click(within(imgErrBlock).getByRole("button", { name: "重试" }));
    const treeImg = (await screen.findByTestId("file-tree-preview-image")) as HTMLImageElement;
    expect(treeImg.getAttribute("src")).toBe(`data:image/png;base64,${VALID_PNG_BASE64}`);

    // 真正不支持的文件类型仍保留「暂不支持预览」
    fireEvent.click(screen.getByText("archive.bin"));
    const unsupportedBlock = await screen.findByTestId("file-tree-preview-unsupported");
    await waitFor(() => {
      expect(unsupportedBlock.textContent).toContain("暂不支持预览");
    });
    expect(screen.queryByTestId("file-tree-preview-image-error")).toBeNull();
  });
});
