// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  SpreadsheetPreviewData,
  WorkspaceFilePreviewResult,
  WorkspaceTreeNode
} from "@tracking-harness/protocol";
import { ArtifactsPane } from "../components/ArtifactsPane.js";
import { ContextMenuProvider } from "../components/ContextMenu.js";
import { FilePreviewModal } from "../components/FilePreviewModal.js";
import { FileTreePane } from "../components/FileTreePane.js";
import { SpreadsheetPreview } from "../components/SpreadsheetPreview.js";
import { useHarnessStore } from "../store/useHarnessStore.js";
import {
  downloadWorkspaceOrChatFile,
  formatPreviewKindBadge,
  formatSpreadsheetSheetAsTsv,
  indexToSpreadsheetColLabel
} from "../utils/file-preview.js";
import { registerUiWorkbenchHooks } from "./helpers/ui-test-helpers.js";

/**
 * `.xlsx` 电子表格在线预览回归测试：覆盖 SpreadsheetPreview、ArtifactsPane、FilePreviewModal、FileTreePane、
 * 多工作表切换、合并单元格、单元格选中、TSV 复制与原始二进制下载。
 * @author ding.shichen
 */
registerUiWorkbenchHooks();

const SAMPLE_SPREADSHEET: SpreadsheetPreviewData = {
  totalSheets: 2,
  sheets: [
    {
      name: "季度汇总",
      rows: [
        ["Q4 营收汇总", "", ""],
        ["大区", "营收", "完成率"],
        ["华东", "12800", "96.5%"]
      ],
      totalRows: 250,
      totalCols: 3,
      truncatedRows: true,
      truncatedCols: false,
      merges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }]
    },
    {
      name: "人员明细",
      rows: [
        ["姓名", "岗位"],
        ["李明", "前端工程师"]
      ],
      totalRows: 2,
      totalCols: 2
    }
  ]
};

const SAMPLE_XLSX_PREVIEW: WorkspaceFilePreviewResult = {
  path: "/reports/q4-summary.xlsx",
  name: "q4-summary.xlsx",
  kind: "spreadsheet",
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  sizeBytes: 12_800,
  truncated: true,
  spreadsheet: SAMPLE_SPREADSHEET
};

describe(".xlsx spreadsheet preview across workbench surfaces", () => {
  it("SpreadsheetPreview 正确渲染多工作表切换、合并单元格、截断提示、选中单元格与复制表格", async () => {
    const onCopySheet = vi.fn();
    const onCopyCell = vi.fn();

    render(
      <SpreadsheetPreview
        data={SAMPLE_SPREADSHEET}
        onCopySheet={onCopySheet}
        onCopyCell={onCopyCell}
      />
    );

    expect(indexToSpreadsheetColLabel(0)).toBe("A");
    expect(indexToSpreadsheetColLabel(25)).toBe("Z");
    expect(indexToSpreadsheetColLabel(26)).toBe("AA");
    expect(formatPreviewKindBadge("q4-summary.xlsx", undefined, "spreadsheet")).toBe("表格");

    const table = screen.getByTestId("spreadsheet-grid-table");
    const mergedCell = within(table).getByText("Q4 营收汇总").closest("td")!;
    expect(mergedCell.getAttribute("colspan")).toBe("3");
    expect(screen.getByTestId("spreadsheet-truncation-notice").textContent).toContain(
      "前 3 / 250 行"
    );

    // 点击数据单元格展示顶部详情条并支持复制单元格
    fireEvent.click(within(table).getByText("96.5%"));
    const formulaBar = screen.getByTestId("spreadsheet-formula-bar");
    expect(formulaBar.textContent).toContain("C3");
    expect(within(formulaBar).getByTestId("spreadsheet-formula-bar-value").textContent).toBe(
      "96.5%"
    );
    fireEvent.click(within(formulaBar).getByRole("button", { name: "复制单元格 C3" }));
    expect(onCopyCell).toHaveBeenCalledWith("96.5%", "C3");

    // 复制当前工作表为 TSV
    fireEvent.click(screen.getByTestId("spreadsheet-copy-sheet-btn"));
    expect(onCopySheet).toHaveBeenCalledWith(
      formatSpreadsheetSheetAsTsv(SAMPLE_SPREADSHEET.sheets[0]!),
      "季度汇总"
    );

    // 切换到第二个工作表
    fireEvent.click(screen.getByTestId("spreadsheet-sheet-tab-1"));
    expect(screen.getByText("李明")).toBeTruthy();
    expect(screen.getByText("前端工程师")).toBeTruthy();
    expect(screen.queryByTestId("spreadsheet-formula-bar")).toBeNull();
  });

  it("ArtifactsPane 文件模式渲染 .xlsx 表格预览，且点击下载拉取原始二进制文件", async () => {
    const callSpy = vi.fn(async (method: string) => {
      if (method === "workspace.previewFile") {
        return SAMPLE_XLSX_PREVIEW;
      }
      return {};
    });
    const readBinarySpy = vi.fn(async () => ({
      path: "/reports/q4-summary.xlsx",
      content: "",
      encoding: "base64" as const,
      contentBase64: "UEsDBAoAAAAA",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 12_800
    }));

    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const createUrlSpy = vi.fn(() => "blob:xlsx-download");
    const revokeUrlSpy = vi.fn();
    URL.createObjectURL = createUrlSpy;
    URL.revokeObjectURL = revokeUrlSpy;

    try {
      useHarnessStore.setState({
        client: {
          call: callSpy,
          readWorkspaceFileBinary: readBinarySpy,
          subscribe: vi.fn(() => () => {}),
          uploadFile: vi.fn(),
          getBaseUrl: () => "http://127.0.0.1:14310"
        } as never,
        activeSessionId: "sess-xlsx-art",
        activeArtifactId: null,
        activeArtifactFile: {
          path: "/reports/q4-summary.xlsx",
          name: "q4-summary.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          sessionId: "sess-xlsx-art"
        }
      });

      render(
        <ContextMenuProvider>
          <ArtifactsPane />
        </ContextMenuProvider>
      );

      const previewBody = await screen.findByTestId("artifacts-preview-body");
      await waitFor(() => {
        expect(previewBody.getAttribute("data-preview-kind")).toBe("spreadsheet");
      });
      expect(within(previewBody).getByTestId("spreadsheet-preview")).toBeTruthy();
      expect(within(previewBody).getByText("华东")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "下载文件" }));
      await waitFor(() => {
        expect(readBinarySpy).toHaveBeenCalledWith({
          path: "/reports/q4-summary.xlsx",
          sessionId: "sess-xlsx-art"
        });
      });
      expect(createUrlSpy).toHaveBeenCalledTimes(1);
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });

  it("FilePreviewModal 与 FileTreePane 正确渲染 .xlsx 表格预览", async () => {
    const callSpy = vi.fn(async (method: string) => {
      if (method === "workspace.previewFile") {
        return SAMPLE_XLSX_PREVIEW;
      }
      return {};
    });

    const tree: WorkspaceTreeNode[] = [
      {
        name: "q4-summary.xlsx",
        path: "/reports/q4-summary.xlsx",
        kind: "file",
        size: 12_800
      }
    ];

    useHarnessStore.setState({
      client: {
        call: callSpy,
        subscribe: vi.fn(() => () => {}),
        uploadFile: vi.fn(),
        getBaseUrl: () => "http://127.0.0.1:14310"
      } as never,
      activeSessionId: "sess-xlsx-modal",
      workspaceTree: tree,
      filePreviewTarget: {
        path: "/reports/q4-summary.xlsx",
        name: "q4-summary.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sessionId: "sess-xlsx-modal"
      }
    });

    render(
      <ContextMenuProvider>
        <FilePreviewModal />
      </ContextMenuProvider>
    );

    const modal = await screen.findByTestId("file-preview-modal");
    await waitFor(() => {
      expect(modal.getAttribute("data-preview-kind")).toBe("spreadsheet");
    });
    expect(within(modal).getByText("表格")).toBeTruthy();
    expect(within(modal).getByText("华东")).toBeTruthy();

    // 关闭模态窗后，在文件树点击 .xlsx 文件触发紧凑模式内联预览
    useHarnessStore.setState({ filePreviewTarget: null });
    render(
      <ContextMenuProvider>
        <FileTreePane />
      </ContextMenuProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "q4-summary.xlsx" }));
    const treePane = await screen.findByTestId("file-tree-preview-pane");
    await waitFor(() => {
      expect(treePane.getAttribute("data-preview-kind")).toBe("spreadsheet");
    });
    const compactGrid = within(treePane).getByTestId("spreadsheet-preview");
    expect(compactGrid.getAttribute("data-compact")).toBe("true");
    expect(within(compactGrid).getByText("华东")).toBeTruthy();
  });

  it("云端无后缀中文标题表格在服务端误返回 application/zip 时，下载仍保留 .xlsx 后缀与精确 MIME", async () => {
    const capturedBlobs: Blob[] = [];
    const capturedDownloads: string[] = [];
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;

    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      if (blob instanceof Blob) {
        capturedBlobs.push(blob);
      }
      return "blob:xlsx-cloud-fix";
    });
    URL.revokeObjectURL = vi.fn();
    HTMLAnchorElement.prototype.click = function clickSpy(this: HTMLAnchorElement) {
      capturedDownloads.push(this.download);
    };

    try {
      const staleSandboxClient = {
        call: vi.fn(async () => ({})),
        readWorkspaceFileBinary: vi.fn(async () => ({
          path: "/work/task-1/q4-summary.xlsx",
          name: "q4-summary.xlsx",
          contentBase64: "UEsDBAoAAAAA",
          mimeType: "application/zip",
          sizeBytes: 9
        }))
      };

      await downloadWorkspaceOrChatFile(staleSandboxClient as never, {
        path: "/work/task-1/q4-summary.xlsx",
        name: "2026年Q4销售统计表",
        mimeType: "application/zip",
        sessionId: "sess-cloud-xlsx",
        preview: {
          ...SAMPLE_XLSX_PREVIEW,
          path: "/work/task-1/q4-summary.xlsx",
          name: "q4-summary.xlsx"
        }
      });

      expect(capturedDownloads).toEqual(["2026年Q4销售统计表.xlsx"]);
      expect(capturedBlobs).toHaveLength(1);
      expect(capturedBlobs[0]?.type).toBe(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );

      // 真正的 .zip 文件仍保持 .zip 后缀与 application/zip 类型
      await downloadWorkspaceOrChatFile(
        {
          call: vi.fn(async () => ({})),
          readWorkspaceFileBinary: vi.fn(async () => ({
            path: "/exports/bundle.zip",
            name: "bundle.zip",
            contentBase64: "UEsDBAoAAAAA",
            mimeType: "application/zip",
            sizeBytes: 9
          }))
        } as never,
        {
          path: "/exports/bundle.zip",
          name: "导出压缩包",
          mimeType: "application/zip",
          sessionId: "sess-cloud-zip"
        }
      );

      expect(capturedDownloads[1]).toBe("导出压缩包.zip");
      expect(capturedBlobs[1]?.type).toBe("application/zip");
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      HTMLAnchorElement.prototype.click = origClick;
    }
  });
});
