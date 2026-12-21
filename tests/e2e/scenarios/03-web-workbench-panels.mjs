import { runScenario } from "../helpers/audit-context.mjs";
import { collectDomTelemetry, assertLongLinePresScrollable, assertDiffHeaderSingleLine, assertLiveTodoDocked } from "../helpers/dom-telemetry.mjs";
import { selectCustomOption, readCustomOptions, setWorkbenchTheme, closeAnyModal, sendPrompt, assertScopedMessagePills } from "../helpers/workbench-ui.mjs";

/**
 * Web 端 Artifact、Todo、Diff 工作台、侧边对话与 1024 紧凑视口场景（06 ~ 09）。
 * @author ding.shichen
 */
export async function runWebWorkbenchPanelScenarios(ctx) {
  const { controlPlaneUrl, scenarios, snap, context, page, e2eAuth } = ctx;
    await runScenario(scenarios, "06-artifact-and-todo", async () => {
      await closeAnyModal(page);
      const composerInput = page.locator('[data-testid="composer-input"]');
      await composerInput.click({ timeout: 8_000 });
      await composerInput.fill("[todo] Plan architecture review");
      await composerInput.press("Enter");
      await page.locator('[data-testid="inline-todo-card"]').first().waitFor({ state: "visible", timeout: 15_000 });
      const liveTodoText = (await page.locator('[data-testid="inline-todo-card"]').first().textContent()) || "";
      if (liveTodoText.includes("实时执行计划")) {
        throw new Error(`工作台待办清单不应出现「实时执行计划」(#384): ${liveTodoText}`);
      }
      const enterState = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="composer-input"]');
        return {
          value: el ? (el.getAttribute("data-raw-value") ?? "") : null,
          focused: el === document.activeElement
        };
      });
      if (enterState.value !== "" || !enterState.focused) {
        throw new Error(`按 Enter 发送后 Composer 未清空或未保持焦点: ${JSON.stringify(enterState)}`);
      }
      await page.waitForTimeout(400);

      await sendPrompt(page, "[artifact] Produce architecture overview artifact");
      await page.locator('button:has-text("Architecture Summary")').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.locator('section[aria-label="产物预览"] h1:has-text("System Overview")').waitFor({
        state: "visible",
        timeout: 10_000
      });
      await page.waitForTimeout(400);

      const artifactChecks = await page.evaluate(() => {
        const pane = document.querySelector('section[aria-label="产物预览"]');
        const inspector = document.querySelector('aside[aria-label="右侧检查器"]');
        const mainHeader = document.querySelector("main > header");
        const header = pane?.querySelector("header");
        const titleEl = pane?.querySelector("header [data-testid='artifact-header-title']") ?? pane?.querySelector("header span");
        const titleStyle = titleEl ? getComputedStyle(titleEl) : null;
        const paneRect = pane?.getBoundingClientRect() ?? null;
        const mainHeaderRect = mainHeader?.getBoundingClientRect() ?? null;
        const headerRect = header?.getBoundingClientRect() ?? null;
        const titleRect = titleEl?.getBoundingClientRect() ?? null;
        const headerButtons = Array.from(header?.querySelectorAll("button") ?? []);
        const h1 = pane?.querySelector("h1")?.textContent?.trim() ?? "";
        const codes = Array.from(pane?.querySelectorAll("code") ?? []).map((el) =>
          (el.textContent || "").trim()
        );
        const paneText = pane?.textContent || "";
        const textarea = document.querySelector('[data-testid="composer-input"]');
        return {
          h1,
          codes,
          hasRawHeadingSyntax: paneText.includes("# System Overview"),
          hasRawCodeBackticks: paneText.includes("`harness-core`"),
          composerValue: textarea ? (textarea.getAttribute("data-raw-value") ?? "") : null,
          rightInspectorVisible: Boolean(inspector && inspector.getBoundingClientRect().width > 0),
          headerTitle: {
            text: titleEl?.textContent?.trim() ?? "",
            titleAttr: titleEl?.getAttribute("title") ?? "",
            ariaLabel: titleEl?.getAttribute("aria-label") ?? "",
            role: titleEl?.getAttribute("role") ?? "",
            scrollWidth: titleEl ? titleEl.scrollWidth : 0,
            clientWidth: titleEl ? titleEl.clientWidth : 0,
            notTruncated: Boolean(titleEl && titleEl.clientWidth > 0 && titleEl.scrollWidth <= titleEl.clientWidth + 1),
            headerHeightPx: headerRect ? Math.round(headerRect.height) : 0,
            mainHeaderHeightPx: mainHeaderRect ? Math.round(mainHeaderRect.height) : 0,
            singleRowAligned: Boolean(
              headerRect &&
                mainHeaderRect &&
                headerRect.height <= 48 &&
                Math.abs(headerRect.height - mainHeaderRect.height) <= 4
            ),
            withinHeader: Boolean(
              headerRect &&
                paneRect &&
                titleRect &&
                titleRect.left >= paneRect.left - 0.5 &&
                titleRect.right <= headerRect.right + 0.5
            ),
            allButtonsVisible:
              headerButtons.length >= 5 &&
              headerButtons.every((btn) => {
                const r = btn.getBoundingClientRect();
                return Boolean(
                  paneRect && r.width > 0 && r.left >= paneRect.left - 0.5 && r.right <= paneRect.right + 0.5
                );
              }),
            textOverflow: titleStyle?.textOverflow ?? "",
            overflowX: titleStyle?.overflowX ?? "",
            whiteSpace: titleStyle?.whiteSpace ?? ""
          }
        };
      });
      if (
        artifactChecks.h1 !== "System Overview" ||
        !artifactChecks.codes.includes("harness-core") ||
        artifactChecks.hasRawHeadingSyntax ||
        artifactChecks.hasRawCodeBackticks ||
        artifactChecks.composerValue !== "" ||
        !artifactChecks.rightInspectorVisible ||
        artifactChecks.headerTitle.text !== "Architecture Summary" ||
        artifactChecks.headerTitle.titleAttr !== "Architecture Summary" ||
        artifactChecks.headerTitle.ariaLabel !== "Architecture Summary" ||
        artifactChecks.headerTitle.role !== "heading" ||
        !artifactChecks.headerTitle.notTruncated ||
        !artifactChecks.headerTitle.singleRowAligned ||
        !artifactChecks.headerTitle.withinHeader ||
        !artifactChecks.headerTitle.allButtonsVisible ||
        artifactChecks.headerTitle.textOverflow !== "ellipsis" ||
        artifactChecks.headerTitle.overflowX !== "hidden" ||
        artifactChecks.headerTitle.whiteSpace !== "nowrap"
      ) {
        throw new Error(`Artifacts Markdown 渲染、顶栏标题完整性或 Composer 清空校验失败: ${JSON.stringify(artifactChecks)}`);
      }

      // Issue #21：write_todos 的 Result summary 代码块长行必须能横滑读完（含 "structure" 与闭合结构）
      const longLineChecks = await assertLongLinePresScrollable(page, "06-artifact-and-todo");
      const todoSummary = longLineChecks.find((c) => c.sample.startsWith("Updated todo list to"));
      if (!todoSummary) {
        throw new Error(`未找到 write_todos 的 Result summary 代码块: ${JSON.stringify(longLineChecks.map((c) => c.sample))}`);
      }
      if (!todoSummary.tail.includes("]")) {
        throw new Error(`Result summary 代码块行尾闭合结构缺失: "${todoSummary.tail}"`);
      }
      if (!todoSummary.overflows) {
        throw new Error(`Result summary 代码块应为不折行长行（overflows=false 说明被换行或裁切）: ${JSON.stringify(todoSummary)}`);
      }
      // 实际滚到行尾后截图，供多模态自审确认 "structure" 剩余部分与闭合结构肉眼可读
      await page.evaluate(() => {
        const pre = Array.from(document.querySelectorAll("pre")).find((el) =>
          (el.textContent || "").startsWith("Updated todo list to")
        );
        if (pre) {
          pre.scrollLeft = pre.scrollWidth;
          pre.scrollIntoView({ block: "center" });
        }
      });
      await page.waitForTimeout(200);
      const scrolledScreenshot = await snap(page, "06b-codeblock-scrolled-end.png");

      const scopedPills = await assertScopedMessagePills(page);
      const liveTodo = await assertLiveTodoDocked(page);
      const telemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "06-artifact-and-todo.png");
      return { screenshot, scrolledScreenshot, telemetry, artifactChecks, longLineChecks, scopedPills, liveTodo };
    });

    // 7. 行级 Diff 审查 + Code (</>) 多面板网格（深色模式下检视）
    await runScenario(scenarios, "07-diff-and-code-workbench", async () => {
      const longLineTail = "Write sample verification note with a long-line tail that must remain reachable";
      await sendPrompt(page, `[write:/autopilot-e2e-note.md] ${"long-line-".repeat(9)}${longLineTail}`);
      await page.locator('button:has-text("/autopilot-e2e-note.md")').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(300);

      const scopedPills = await assertScopedMessagePills(page, { includeFile: true });
      const liveTodo = await assertLiveTodoDocked(page);

      // 收起上一场景遗留的 Artifacts 面板，确保 Code 工作台与 Diff 审查获得合理分屏宽度
      const closeArtifactBtn = page.locator('button[title="关闭产物面板"]');
      if (await closeArtifactBtn.isVisible().catch(() => false)) {
        await closeArtifactBtn.click();
      }

      await setWorkbenchTheme(page, "dark");
      await page.keyboard.press("Control+`");
      await page.waitForTimeout(250);
      // Issue #145：验证 1440px 统一工作台多面板下同时请求 Files + Diff + RightInspector / SideChatDrawer 时，
      // 自动按优先级收敛左侧导航栏，保全 FileTreePane 与 Diff 审查（>= 260px）共存且顶栏单行不折字、标题不消失
      const filesPane = page.locator('section[aria-label="文件浏览"]');
      const diffPane = page.locator('section[aria-label="Diff 审查"]');
      const leftNav = page.locator('aside[aria-label="左侧导航栏"]');
      if (!(await filesPane.isVisible().catch(() => false))) {
        await page.locator('button[title="打开/关闭文件浏览"]').click();
        await filesPane.waitFor({ state: "visible", timeout: 5_000 });
      }
      // Issue #475：核对 Diff 审查切换按钮的无障碍名称为「打开/关闭 Diff 审查」而非字符「±」
      const diffToggleByRole = page.getByRole("button", { name: "打开/关闭 Diff 审查" });
      await diffToggleByRole.waitFor({ state: "visible", timeout: 5_000 });
      await diffToggleByRole.click();
      await diffPane.waitFor({ state: "visible", timeout: 8_000 });
      await leftNav.waitFor({ state: "hidden", timeout: 5_000 });
      await filesPane.waitFor({ state: "visible", timeout: 3_000 });
      await page.waitForTimeout(250);
      const codeDiffHeaderCheck = await assertDiffHeaderSingleLine(page, "07-code-files-diff-1440");

      await page.locator('button[title="侧边对话"]').click();
      const sideDrawer07 = page.locator('aside[aria-label="侧边对话抽屉"]');
      await sideDrawer07.waitFor({ state: "visible", timeout: 5_000 });
      await filesPane.waitFor({ state: "visible", timeout: 3_000 });
      await page.waitForTimeout(250);
      const sideChatDiffHeaderCheck = await assertDiffHeaderSingleLine(page, "07-diff-sidechat-1440");
      const diffSideChatScreenshot = await snap(page, "07e-diff-sidechat-multipanel.png");

      // 收起侧边对话并关闭 Files 后，左侧导航栏自动恢复内联展示，保持后续场景状态一致
      await sideDrawer07.locator('button[aria-label="收起侧边对话"]').click();
      await sideDrawer07.waitFor({ state: "hidden", timeout: 3_000 });
      await page.locator('button[title="打开/关闭文件浏览"]').click();
      await filesPane.waitFor({ state: "hidden", timeout: 3_000 });
      await leftNav.waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(250);

      await diffPane.waitFor({ state: "visible", timeout: 8_000 });

      const readLongLineScroll = async (mode) => diffPane.locator(`[data-diff-view="${mode}"]`).evaluate((container, { mode: viewMode, tail }) => {
        const code = Array.from(container.querySelectorAll("[data-diff-code]"))
          .find((el) => (el.textContent || "").includes(tail));
        if (!(code instanceof HTMLElement)) return { found: false };
        const scroller = viewMode === "inline" ? container : code;
        const style = getComputedStyle(code);
        const before = {
          clientWidth: scroller.clientWidth,
          scrollWidth: scroller.scrollWidth,
          minWidth: style.minWidth,
          flexBasis: style.flexBasis,
          whiteSpace: style.whiteSpace,
          overflowX: getComputedStyle(scroller).overflowX
        };
        scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
        const range = document.createRange();
        range.selectNodeContents(code);
        const tailRight = range.getBoundingClientRect().right;
        const scrollerRect = scroller.getBoundingClientRect();
        return {
          found: true,
          ...before,
          scrollLeft: scroller.scrollLeft,
          lineLength: (code.textContent || "").length,
          hasLineTail: (code.textContent || "").includes(tail),
          lineTailVisible: tailRight <= scrollerRect.right + 1 && tailRight >= scrollerRect.left
        };
      }, { mode, tail: longLineTail });
      const assertLongLineScroll = (checks, mode) => {
        if (
          !checks.found ||
          checks.lineLength < 120 ||
          !checks.hasLineTail ||
          checks.scrollWidth <= checks.clientWidth ||
          checks.scrollLeft <= 0 ||
          !checks.lineTailVisible ||
          checks.whiteSpace !== "pre" ||
          checks.overflowX !== "auto"
        ) {
          throw new Error(`${mode} Diff 长行无法横向滚动到行尾: ${JSON.stringify(checks)}`);
        }
      };

      const assertHeaderAndStickyInline = async (contextLabel, { expectedTitle, expectStickyScrolled = true, expectedSubmitText = null, expectCurrentFileBadge = false } = {}) => {
        const result = await diffPane.evaluate((pane, opts) => {
          const select = pane.querySelector('[data-select-trigger="true"][aria-label="选择变更文件"]');
          const selectRect = select ? select.getBoundingClientRect() : null;
          const submitBtn = pane.querySelector('button[data-testid="submit-inline-comments"]');
          const activeGroup = pane.querySelector('[data-comment-group][data-comment-group-active="true"]');
          const scroller = pane.querySelector('[data-diff-view="inline"]');
          const scrollerRect = scroller ? scroller.getBoundingClientRect() : null;
          const hunkText = pane.querySelector('[data-diff-hunk-header] [data-diff-hunk-text]');
          const hunkRect = hunkText ? hunkText.getBoundingClientRect() : null;
          const gutters = Array.from(pane.querySelectorAll('[data-diff-gutter]')).map((gutter) => {
            const gRect = gutter.getBoundingClientRect();
            const oldEl = gutter.querySelector('[data-col="old-line"]');
            const newEl = gutter.querySelector('[data-col="new-line"]');
            const oldRect = oldEl ? oldEl.getBoundingClientRect() : null;
            const newRect = newEl ? newEl.getBoundingClientRect() : null;
            const hit = newRect
              ? document.elementFromPoint(newRect.left + newRect.width / 2, newRect.top + newRect.height / 2)
              : null;
            const bgColor = getComputedStyle(gutter).backgroundColor;
            return {
              position: getComputedStyle(gutter).position,
              bgColor,
              gutterLeft: Math.round(gRect.left),
              oldLeft: oldRect ? Math.round(oldRect.left) : -1,
              newLeft: newRect ? Math.round(newRect.left) : -1,
              hitInsideGutter: Boolean(hit && (gutter === hit || gutter.contains(hit)))
            };
          });
          const listEl = pane.querySelector('[data-inline-comment-list]');
          const listRect = listEl ? listEl.getBoundingClientRect() : null;
          const commentTexts = Array.from(pane.querySelectorAll('span[data-inline-comment-text]')).map((el) => {
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return {
              text: (el.textContent || "").trim(),
              title: el.getAttribute("title") ?? "",
              whiteSpace: style.whiteSpace,
              textOverflow: style.textOverflow,
              scrollWidth: Math.round(el.scrollWidth),
              clientWidth: Math.round(el.clientWidth),
              height: Math.round(rect.height),
              scrollHeight: Math.round(el.scrollHeight),
              clientHeight: Math.round(el.clientHeight),
              clippedInList: Boolean(listRect && rect.bottom > listRect.bottom + 1)
            };
          });
          return {
            paneText: pane.textContent || "",
            selectWidthPx: selectRect ? Math.round(selectRect.width) : 0,
            selectTitle: select?.getAttribute("title") ?? null,
            submitText: submitBtn?.textContent?.trim() ?? null,
            activeGroupText: activeGroup?.textContent?.trim() ?? null,
            scrollLeft: scroller ? scroller.scrollLeft : 0,
            scrollWidth: scroller ? scroller.scrollWidth : 0,
            clientWidth: scroller ? scroller.clientWidth : 0,
            scrollerLeft: scrollerRect ? Math.round(scrollerRect.left) : 0,
            scrollerRight: scrollerRect ? Math.round(scrollerRect.right) : 0,
            hunkPosition: hunkText ? getComputedStyle(hunkText).position : null,
            hunkLeft: hunkRect ? Math.round(hunkRect.left) : -1,
            hunkRight: hunkRect ? Math.round(hunkRect.right) : -1,
            gutters,
            commentTexts
          };
        }, { expectedTitle, expectStickyScrolled, expectedSubmitText, expectCurrentFileBadge });

        for (const ct of result.commentTexts) {
          if (
            !ct.text ||
            ct.title !== ct.text ||
            ct.textOverflow === "ellipsis" ||
            ct.whiteSpace === "nowrap" ||
            ct.scrollWidth > ct.clientWidth + 2 ||
            ct.scrollHeight > ct.clientHeight + 2
          ) {
            throw new Error(`${contextLabel}: Diff 批注正文被截断或缺少完整 title: ${JSON.stringify(ct)}`);
          }
        }

        if (result.selectWidthPx < 140) {
          throw new Error(`${contextLabel}: 文件选择器宽度被挤压过窄 (${result.selectWidthPx}px < 140px): ${JSON.stringify(result)}`);
        }
        if (expectedTitle && result.selectTitle !== expectedTitle) {
          throw new Error(`${contextLabel}: 文件选择器 title tooltip 异常 (${result.selectTitle} !== ${expectedTitle})`);
        }
        if (result.paneText.includes("Wait for turn to finish") || result.paneText.includes("Current file")) {
          throw new Error(`${contextLabel}: Diff 审查面板存在未中文化的英文文案: ${JSON.stringify({ submitText: result.submitText, activeGroupText: result.activeGroupText })}`);
        }
        if (expectedSubmitText && !result.submitText?.includes(expectedSubmitText)) {
          throw new Error(`${contextLabel}: 提交按钮文案异常 (${result.submitText} !includes ${expectedSubmitText})`);
        }
        if (expectCurrentFileBadge && !result.activeGroupText?.includes("当前文件")) {
          throw new Error(`${contextLabel}: 活跃文件批注组缺少 "当前文件" 标识: ${result.activeGroupText}`);
        }
        if (expectStickyScrolled) {
          if (result.scrollLeft <= 0) {
            throw new Error(`${contextLabel}: Inline Diff 未处于横向滚动状态 (scrollLeft=${result.scrollLeft})`);
          }
          if (
            result.hunkPosition !== "sticky" ||
            result.hunkLeft < result.scrollerLeft - 2 ||
            result.hunkLeft > result.scrollerLeft + 24 ||
            result.hunkRight > result.scrollerRight + 2
          ) {
            throw new Error(`${contextLabel}: Hunk 标题横滑后未粘性保持在可视左边界内: ${JSON.stringify(result)}`);
          }
          if (result.gutters.length === 0) {
            throw new Error(`${contextLabel}: 未找到 [data-diff-gutter] 行号容器`);
          }
          for (const g of result.gutters) {
            const transparentBg = !g.bgColor || g.bgColor === "transparent" || /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(\.0+)?\s*\)/i.test(g.bgColor);
            if (
              g.position !== "sticky" ||
              transparentBg ||
              g.oldLeft < result.scrollerLeft - 2 ||
              g.oldLeft >= result.scrollerRight ||
              g.newLeft < result.scrollerLeft - 2 ||
              g.newLeft >= result.scrollerRight ||
              !g.hitInsideGutter
            ) {
              throw new Error(`${contextLabel}: Inline 行号 Gutter 横滑后未粘性固定或不透明: ${JSON.stringify({ scrollerLeft: result.scrollerLeft, scrollerRight: result.scrollerRight, gutter: g })}`);
            }
          }
        }
        return result;
      };

      const diffChecks = await diffPane.evaluate((pane) => {
        const hunkHeaders = Array.from(pane.querySelectorAll("[data-diff-hunk-header]")).map((el) =>
          (el.textContent || "").trim()
        );
        const rows = Array.from(pane.querySelectorAll("[data-diff-line-kind]"));
        const lineNumbers = rows.map((el) => el.getAttribute("data-new-line"));
        const rawNoise = rows
          .map((el) => el.textContent || "")
          .filter((txt) =>
            /Index:|={4,}|--- \/autopilot-e2e-note\.md|\+\+\+ \/autopilot-e2e-note\.md|@@ -0,0/.test(txt)
          );
        const codeStyles = Array.from(pane.querySelectorAll("[data-diff-code]")).map((el) => {
          const style = getComputedStyle(el);
          return { wordBreak: style.wordBreak, whiteSpace: style.whiteSpace };
        });
        return { hunkHeaders, lineNumbers, rawNoise, codeStyles };
      });
      diffChecks.inlineLongLine = await readLongLineScroll("inline");
      assertLongLineScroll(diffChecks.inlineLongLine, "Inline");
      diffChecks.inlineSticky = await assertHeaderAndStickyInline("07-inline-scrolled", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true
      });
      if (!diffChecks.hunkHeaders.includes("@@ -0,0 +1,3 @@")) {
        throw new Error(`Diff Review 未独立渲染 hunk 头: ${JSON.stringify(diffChecks)}`);
      }
      if (diffChecks.rawNoise.length > 0) {
        throw new Error(`Diff Review 代码行混入元数据头: ${JSON.stringify(diffChecks)}`);
      }
      if (JSON.stringify(diffChecks.lineNumbers) !== JSON.stringify(["1", "2", "3"])) {
        throw new Error(`Diff Review 真实新增行号应为 1..3，实际为: ${JSON.stringify(diffChecks)}`);
      }
      if (
        diffChecks.codeStyles.length !== 3 ||
        diffChecks.codeStyles.some((s) => s.wordBreak === "break-all" || s.whiteSpace !== "pre")
      ) {
        throw new Error(`Diff Review 代码行断词或空白样式异常: ${JSON.stringify(diffChecks)}`);
      }

      // Hunk 头不可点击批注
      await diffPane.locator("[data-diff-hunk-header]").first().click();
      if ((await diffPane.locator('input[placeholder^="添加第 "]').count()) !== 0) {
        throw new Error("点击 hunk 头不应弹出代码行内批注框");
      }

      // 第 1 行支持 Escape 取消与 Enter 添加真实行号批注
      const firstCodeRow = diffPane.locator('[data-diff-line-kind][data-new-line="1"]').first();
      await firstCodeRow.click();
      const commentInput = diffPane.locator('input[placeholder="添加第 1 行的批注..."]');
      await commentInput.waitFor({ state: "visible", timeout: 3_000 });
      await commentInput.fill("Temp draft comment");
      await commentInput.press("Escape");
      await commentInput.waitFor({ state: "hidden", timeout: 3_000 });

      await firstCodeRow.click();
      await commentInput.waitFor({ state: "visible", timeout: 3_000 });
      await commentInput.fill("Verify real line 1");
      await commentInput.press("Enter");
      await diffPane.getByText("/autopilot-e2e-note.md:1").waitFor({ state: "visible", timeout: 3_000 });
      await diffPane.locator('button[title="删除行内批注"]').first().click();
      await firstCodeRow.click();
      await commentInput.fill("running 期间应保留这条审查意见");
      await commentInput.press("Enter");
      await diffPane.locator('button[data-testid="submit-inline-comments"]').waitFor({ state: "visible", timeout: 5_000 });
      await diffPane.locator('span[data-inline-comment-text]:has-text("running 期间应保留这条审查意见")').waitFor({
        state: "visible", timeout: 5_000
      });

      const sessionsResult = await fetch(`${controlPlaneUrl}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${e2eAuth.accessToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "diff-mutex-list", method: "session.list", params: {} })
      })
        .then((r) => r.json())
        .then((payload) => {
          if (payload.error) throw new Error(JSON.stringify(payload.error));
          return payload.result;
        });
      const activeSessionId = sessionsResult[0]?.id;
      if (!activeSessionId) throw new Error("运行中批注互斥探测找不到活跃会话");
      const rpc = async (method, params, id) => {
        const response = await fetch(`${controlPlaneUrl}/rpc`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${e2eAuth.accessToken}`
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        return response.json();
      };

      const sent = await rpc("session.send", {
        sessionId: activeSessionId,
        content: "[clarify] hold turn for diff comment mutex"
      }, "diff-mutex-send");
      if (sent.error) throw new Error(`启动批注互斥探测回合失败: ${JSON.stringify(sent.error)}`);
      let sessionStatus = "";
      let interruptId = "";
      for (let attempt = 0; attempt < 100 && !["running", "awaiting_clarification"].includes(sessionStatus); attempt += 1) {
        const detail = await rpc("session.get", { sessionId: activeSessionId, afterSeq: 0 }, `diff-mutex-status-${attempt}`);
        if (detail.error) throw new Error(`读取运行状态失败: ${JSON.stringify(detail.error)}`);
        sessionStatus = detail.result?.session?.status ?? "";
        const clarification = detail.result?.events?.find((event) =>
          event.runId === sent.result?.runId && event.event?.type === "clarification.requested"
        );
        interruptId = clarification?.event?.interruptId ?? "";
        if (!["running", "awaiting_clarification"].includes(sessionStatus)) await page.waitForTimeout(50);
      }
      if (!["running", "awaiting_clarification"].includes(sessionStatus)) {
        throw new Error(`批注互斥探测未进入活跃状态: ${sessionStatus}`);
      }
      const runningSubmit = diffPane.locator('button[data-testid="submit-inline-comments"]');
      await runningSubmit.waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForFunction(
        () => document.querySelector('section[aria-label="Diff 审查"] button[data-testid="submit-inline-comments"]')?.disabled === true,
        undefined,
        { timeout: 5_000 }
      ).catch(async (error) => {
        await snap(page, "07b-diff-comments-running-mutex-failure.png");
        throw new Error(`按钮运行态禁用超时: ${await runningSubmit.evaluate((button) => button.outerHTML)}; ${String(error)}`);
      });
      await runningSubmit.waitFor({ state: "visible", timeout: 5_000 });
      const runningSubmitDisabled = await runningSubmit.isDisabled();
      const runningButtonChecks = {
        disabled: runningSubmitDisabled,
        title: await runningSubmit.getAttribute("title"),
        commentPreserved: await diffPane.locator('span[data-inline-comment-text]:has-text("running 期间应保留这条审查意见")').count() === 1
      };
      const runningButtonDom = await diffPane.locator("header").innerText();
      if (!runningSubmitDisabled || !runningButtonChecks.commentPreserved) {
        await snap(page, "07b-diff-comments-running-mutex-failure.png");
        throw new Error(`运行中 Diff 提交按钮与批注保留异常: ${JSON.stringify({ ...runningButtonChecks, runningButtonDom })}`);
      }
      await runningSubmit.click({ force: true }).catch(() => {});
      const rejected = await rpc("session.submitDiffComments", {
        sessionId: activeSessionId,
        comments: [{ filePath: "/autopilot-e2e-note.md", line: 1, side: "after", comment: "不应创建第二个回合" }]
      }, "diff-mutex-reject");
      const mutexChecks = {
        runningSubmitDisabled,
        commentPreserved: await diffPane.locator('span[data-inline-comment-text]:has-text("running 期间应保留这条审查意见")').count() === 1,
        rejectionCode: rejected.error?.code,
        rejectionMessage: rejected.error?.message,
        secondRunRejected: !rejected.result
      };
      if (!runningSubmitDisabled || !mutexChecks.commentPreserved || !rejected.error || rejected.result) {
        throw new Error(`运行中 Diff 批注未正确互斥或丢失: ${JSON.stringify(mutexChecks)}`);
      }
      const runningHeaderAndSticky = await assertHeaderAndStickyInline("07b-running-mutex", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true,
        expectedSubmitText: "回合结束后可提交",
        expectCurrentFileBadge: true
      });
      const runningTelemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "07b-diff-comments-running-mutex.png");
      for (let cleanupAttempt = 0; cleanupAttempt < 40; cleanupAttempt += 1) {
        const latest = await rpc("session.get", { sessionId: activeSessionId, afterSeq: 0 }, `diff-mutex-check-${cleanupAttempt}`);
        if (latest.error) throw new Error(`读取清理态会话失败: ${JSON.stringify(latest.error)}`);
        const curStatus = latest.result?.session?.status ?? "";
        if (curStatus === "idle") break;
        const clarEvt = latest.result?.events?.find((ev) =>
          ev.runId === sent.result?.runId && ev.event?.type === "clarification.requested"
        );
        const curInterruptId = clarEvt?.event?.interruptId ?? interruptId;
        if (curStatus === "awaiting_clarification" && curInterruptId) {
          const resumed = await rpc("session.resumeClarification", {
            sessionId: activeSessionId,
            interruptId: curInterruptId,
            answers: { output_format: "Markdown Report" }
          }, `diff-mutex-resume-${cleanupAttempt}`);
          if (resumed.error) throw new Error(`清理运行中批注探测回合失败: ${JSON.stringify(resumed.error)}`);
        } else if (curStatus === "running") {
          const aborted = await rpc("session.abort", { sessionId: activeSessionId }, `diff-mutex-abort-${cleanupAttempt}`);
          if (aborted.error) throw new Error(`清理运行中批注探测回合失败: ${JSON.stringify(aborted.error)}`);
        }
        await page.waitForTimeout(100);
      }
      await page.waitForFunction(
        () => {
          const submitBtn = document.querySelector('section[aria-label="Diff 审查"] button[data-testid="submit-inline-comments"]');
          const composer = document.querySelector('[data-testid="composer-input"]');
          return submitBtn?.disabled === false && Boolean(composer) && composer.getAttribute("aria-disabled") !== "true";
        },
        undefined,
        { timeout: 10_000 }
      ).catch(() => {});

      // Issue #26：跨文件批注按文件分组归属 + 删除按稳定 id 精确定位（probe5 / probe1 双顺序）
      const addFirstLineComment = async (text) => {
        const row = diffPane.locator('[data-diff-line-kind][data-new-line="1"]').first();
        await row.click();
        const input = diffPane.locator('input[placeholder="添加第 1 行的批注..."]');
        await input.waitFor({ state: "visible", timeout: 3_000 });
        await input.fill(text);
        await input.press("Enter");
        await diffPane.locator(`span[data-inline-comment-text]:has-text("${text}")`).waitFor({
          state: "visible", timeout: 5_000
        });
      };
      const readCommentGroups = () => diffPane.evaluate((pane) => {
        const groups = Array.from(pane.querySelectorAll("[data-comment-group]")).map((g) => ({
          file: g.getAttribute("data-comment-file"),
          active: g.getAttribute("data-comment-group-active") === "true",
          rows: Array.from(g.querySelectorAll("span[data-inline-comment-text]")).map((el) =>
            (el.textContent || "").trim()
          )
        }));
        const submitText =
          pane.querySelector('button[data-testid="submit-inline-comments"]')?.textContent?.trim() ?? "";
        return { groups, submitText };
      });

      // 生成第二个文件 beta 的 diff（mock write_file），等待选择器出现两个文件
      await sendPrompt(page, "[write:/autopilot-e2e-beta.md] Generate second file for cross-file comment probe");
      await page.waitForFunction(
        () =>
          document
            .querySelector('section[aria-label="Diff 审查"] [data-select-trigger="true"][aria-label="选择变更文件"]')
            ?.getAttribute("title")
            ?.includes("/autopilot-e2e-beta.md"),
        undefined,
        { timeout: 20_000 }
      );
      // 清空 mutex 探测遗留批注，保证跨文件计数从干净现场开始
      while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
        await diffPane.locator('button[title="删除行内批注"]').first().click();
      }
      const fileSelect = diffPane.locator('[data-select-trigger="true"][aria-label="选择变更文件"]');
      const fileOptions = await readCustomOptions(page, fileSelect);
      const betaOptionValue = fileOptions.find((o) => o.label.includes("/autopilot-e2e-beta.md"))?.value;
      const alphaOptionValue = fileOptions.find((o) => o.label.includes("/autopilot-e2e-note.md"))?.value;
      if (!betaOptionValue || !alphaOptionValue) throw new Error("跨文件批注探测缺少 alpha/beta diff 选项");

      // probe5 顺序：先给 beta 加 KEEP，再切回 alpha 加 DELETE；alpha 组必须置顶带归属
      await selectCustomOption(page, fileSelect, betaOptionValue);
      await addFirstLineComment("KEEP: beta note must survive");
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await addFirstLineComment("DELETE: alpha note should be removed");
      await readLongLineScroll("inline");
      const crossFileHeaderAndSticky = await assertHeaderAndStickyInline("07c-cross-file-groups", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true,
        expectedSubmitText: "提交 2 条批注",
        expectCurrentFileBadge: true
      });
      const crossFileBefore = await readCommentGroups();
      const crossFileScreenshot = await snap(page, "07c-diff-comments-cross-file-groups.png");
      if (
        crossFileBefore.groups.length !== 2 ||
        crossFileBefore.groups[0].file !== "/autopilot-e2e-note.md" ||
        !crossFileBefore.groups[0].active ||
        crossFileBefore.groups[1].file !== "/autopilot-e2e-beta.md" ||
        crossFileBefore.groups[1].active ||
        !crossFileBefore.submitText.includes("提交 2 条批注")
      ) {
        throw new Error(`跨文件批注分组归属或计数异常: ${JSON.stringify(crossFileBefore)}`);
      }
      await diffPane.locator('button[aria-label="删除 /autopilot-e2e-note.md:1（变更后）的行内批注"]').click();
      const crossFileAfter = await readCommentGroups();
      if (
        crossFileAfter.groups.length !== 1 ||
        crossFileAfter.groups[0].file !== "/autopilot-e2e-beta.md" ||
        !crossFileAfter.groups[0].rows.some((t) => t.includes("KEEP: beta note must survive")) ||
        !crossFileAfter.submitText.includes("提交 1 条批注")
      ) {
        throw new Error(`probe5 删除 alpha 批注后误删他文件批注: ${JSON.stringify(crossFileAfter)}`);
      }

      // probe1 镜像顺序：清空后先 alpha KEEP 再 beta DELETE，查看 alpha 时删除 beta 那条
      await diffPane.locator('button[title="删除行内批注"]').first().click();
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await addFirstLineComment("KEEP: alpha note must survive");
      await selectCustomOption(page, fileSelect, betaOptionValue);
      await addFirstLineComment("DELETE: beta note should be removed");
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await diffPane.locator('button[aria-label="删除 /autopilot-e2e-beta.md:1（变更后）的行内批注"]').click();
      const crossFileMirror = await readCommentGroups();
      if (
        crossFileMirror.groups.length !== 1 ||
        crossFileMirror.groups[0].file !== "/autopilot-e2e-note.md" ||
        !crossFileMirror.groups[0].active ||
        !crossFileMirror.groups[0].rows.some((t) => t.includes("KEEP: alpha note must survive")) ||
        !crossFileMirror.submitText.includes("提交 1 条批注")
      ) {
        throw new Error(`probe1 镜像删除 beta 批注后误删他文件批注: ${JSON.stringify(crossFileMirror)}`);
      }

      // Issue #49：超长批注正文自动换行可读、不省略且保留完整 title 与精确删除
      const longReviewNote =
        "Long review note: keep backward compatibility for existing callers and validate https://example.com/long/unbroken/endpoint/segment_without_spaces before submit END_OF_LONG_NOTE";
      await addFirstLineComment(longReviewNote);
      const longCommentHeaderAndSticky = await assertHeaderAndStickyInline("07d-long-comment-wrap", {
        expectedTitle: "/autopilot-e2e-note.md",
        expectStickyScrolled: true,
        expectedSubmitText: "提交 2 条批注",
        expectCurrentFileBadge: true
      });
      const wrappedNote = longCommentHeaderAndSticky.commentTexts.find((ct) =>
        ct.text.includes("END_OF_LONG_NOTE")
      );
      if (!wrappedNote || wrappedNote.height <= 24 || wrappedNote.clippedInList) {
        throw new Error(`超长 Diff 批注未自动换行或被列表底缘裁切: ${JSON.stringify(longCommentHeaderAndSticky.commentTexts)}`);
      }
      const longCommentScreenshot = await snap(page, "07d-diff-long-comment-wrap.png");

      // 恢复单文件现场：清空批注并切回 note 文件，后续 Split 行号断言不受影响
      while ((await diffPane.locator('button[title="删除行内批注"]').count()) > 0) {
        await diffPane.locator('button[title="删除行内批注"]').first().click();
      }
      await selectCustomOption(page, fileSelect, alphaOptionValue);
      await page.waitForTimeout(200);
      const crossFileChecks = { crossFileBefore, crossFileAfter, crossFileMirror, wrappedNote };

      // 切换 Split 并排视图再切回 Inline 视图
      await diffPane.getByRole("button", { name: "并排", exact: true }).click();
      await diffPane.locator('[data-diff-view="split"]').waitFor({ state: "visible", timeout: 3_000 });
      const splitLineNumbers = await diffPane
        .locator('[data-split-side="right"][data-diff-line-kind]')
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-new-line")));
      if (JSON.stringify(splitLineNumbers) !== JSON.stringify(["1", "2", "3"])) {
        throw new Error(`Split 并排视图右侧新增行号异常: ${JSON.stringify(splitLineNumbers)}`);
      }
      diffChecks.splitLongLine = await readLongLineScroll("split");
      assertLongLineScroll(diffChecks.splitLongLine, "Split");
      await diffPane.getByRole("button", { name: "内联", exact: true }).click();
      await page.waitForTimeout(300);

      const finalDiffHeaderCheck = await assertDiffHeaderSingleLine(page, "07-final-diff");
      const telemetry = await collectDomTelemetry(page);
      const finalScreenshot = await snap(page, "07-diff-and-code-workbench.png");
      return { screenshot, finalScreenshot, diffSideChatScreenshot, crossFileScreenshot, longCommentScreenshot, runningTelemetry, telemetry, diffChecks, codeDiffHeaderCheck, sideChatDiffHeaderCheck, finalDiffHeaderCheck, runningHeaderAndSticky, crossFileHeaderAndSticky, mutexChecks, crossFileChecks, scopedPills, liveTodo };
    });

    // 8. 无污染 Side Chat (Ctrl+;) + 视图折叠密度切换 (Ctrl+O) + FileTree 自动同步刷新
    await runScenario(scenarios, "08-sidechat-and-density", async () => {
      await setWorkbenchTheme(page, "light");
      // 打开 File Explorer 并关闭 Diff / Terminal，验证无需手动刷新即可看到刚写入的文件
      await page.locator('button[title="打开/关闭文件浏览"]').click();
      // Issue #475：核对 Diff 审查切换按钮的无障碍名称为「打开/关闭 Diff 审查」而非字符「±」
      const diffToggleByRole = page.getByRole("button", { name: "打开/关闭 Diff 审查" });
      await diffToggleByRole.waitFor({ state: "visible", timeout: 5_000 });
      await diffToggleByRole.click();
      await page.keyboard.press("Control+`");

      const fileExplorer = page.locator('section[aria-label="文件浏览"]');
      await fileExplorer.waitFor({ state: "visible", timeout: 5_000 });
      await fileExplorer.getByText("autopilot-e2e-note.md", { exact: true }).waitFor({
        state: "visible",
        timeout: 8_000
      });

      await page.keyboard.press("Control+KeyO");
      await page.locator('button[title="侧边对话"]').click();
      await page.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('[data-testid="composer-input"]').fill("Layout draft must remain editable");
      const mainSend = page.getByRole("button", { name: "发送消息" });
      await mainSend.click();
      await page.locator('[data-testid="composer-input"]').getAttribute("data-raw-value").then((value) => {
        if ((value ?? "") !== "") throw new Error("Side Chat 与 Files 同开时主发送按钮未成功提交草稿");
      });
      await page.locator('aside[aria-label="侧边对话抽屉"]').waitFor({ state: "visible", timeout: 3_000 });
      await page.keyboard.press("Control+`");
      await page.locator('section[aria-label="终端"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(300);
      const telemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "08-sidechat-and-density.png");
      if (telemetry.conversationWidthPx < 420 || !telemetry.composerVisible || !telemetry.composerUnobstructed) {
        throw new Error(`Files + Side Chat + Terminal 同开时主对话仍不可用: ${JSON.stringify(telemetry)}`);
      }

      // 终端：真实 PTY 随面板尺寸重排，浅/深主题材质一致，支持拖拽调高及清屏
      const terminal = page.locator('section[aria-label="终端"]');
      await terminal.waitFor({ state: "visible", timeout: 5_000 });
      await terminal.locator('[role="tab"][aria-selected="true"] [aria-label$=": 已连接"]').waitFor({
        state: "visible",
        timeout: 8_000
      });
      if ((await terminal.locator('span[role="status"]').count()) !== 0) {
        throw new Error("终端已正常连接时顶栏不应常驻连接状态文本 (#512)");
      }
      await page.waitForTimeout(300);
      const readTerminalTelemetry = () => terminal.evaluate((pane) => {
        const viewport = pane.querySelector(".xterm-viewport");
        const screen = pane.querySelector(".xterm-screen");
        const lines = Array.from(pane.querySelectorAll('.xterm-accessibility-tree [role="listitem"]'))
          .map((item) => item.textContent ?? "")
          .filter((line) => line !== "\u00a0" && line.length > 0);
        return {
          background: getComputedStyle(pane).backgroundColor,
          viewportClientWidth: viewport?.clientWidth ?? 0,
          viewportScrollWidth: viewport?.scrollWidth ?? 0,
          viewportClientHeight: viewport?.clientHeight ?? 0,
          viewportScrollHeight: viewport?.scrollHeight ?? 0,
          screenWidth: screen?.getBoundingClientRect().width ?? 0,
          viewportWidth: viewport?.getBoundingClientRect().width ?? 0,
          height: pane.getBoundingClientRect().height,
          lines,
          text: lines.join("")
        };
      });
      const terminalLight = await readTerminalTelemetry();
      if (terminalLight.background !== "rgb(243, 241, 234)") {
        throw new Error(`浅色终端应使用暖纸色背景: ${JSON.stringify(terminalLight)}`);
      }
      if (terminalLight.viewportScrollWidth > terminalLight.viewportClientWidth + 1) {
        throw new Error(`终端未随容器自适应，存在横向裁切: ${JSON.stringify(terminalLight)}`);
      }
      await page.locator('section[aria-label="文件浏览"] button[aria-label="关闭文件浏览"]').click();
      await page.waitForTimeout(250);
      const terminalResized = await readTerminalTelemetry();
      if (Math.abs(terminalResized.screenWidth - terminalResized.viewportWidth) > 20) {
        throw new Error(`侧栏开关后终端画布与容器尺寸失配: ${JSON.stringify(terminalResized)}`);
      }
      await setWorkbenchTheme(page, "dark");
      await page.waitForTimeout(250);
      const terminalDark = await readTerminalTelemetry();
      if (terminalDark.background !== "rgb(22, 21, 19)") {
        throw new Error(`深色终端背景未实时切换: ${JSON.stringify(terminalDark)}`);
      }
      await page.waitForFunction(
        () => {
          const pane = document.querySelector('section[aria-label="终端"]');
          if (!pane) return false;
          const items = Array.from(pane.querySelectorAll('.xterm-accessibility-tree [role="listitem"]'));
          const text = items
            .map((el) => el.textContent ?? "")
            .filter((line) => line !== "\u00a0")
            .join("");
          return /PS\s+[A-Za-z]:\\.*>|[$#>]\s*$/.test(text);
        },
        undefined,
        { timeout: 5_000 }
      );
      const terminalBeforeClear = await readTerminalTelemetry();
      const darkScreenshot = await snap(page, "08b-terminal-dark-resized.png");
      await terminal.locator('button[aria-label="清空终端"]').click();
      const separator = terminal.locator('[role="separator"][aria-label="调整终端高度"]');
      const handleBox = await separator.boundingBox();
      if (!handleBox) throw new Error("终端顶部拖拽手柄不可见");
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y - 32, { steps: 4 });
      await page.mouse.up();
      await separator.focus();
      await page.keyboard.press("ArrowUp");
      const terminalDragged = await readTerminalTelemetry();
      if (terminalDragged.height < terminalDark.height + 40) {
        throw new Error(`终端拖拽或键盘调高未生效: ${JSON.stringify({ terminalDark, terminalDragged })}`);
      }
      const expectedPrompt = terminalBeforeClear.text.trimEnd();
      if (!expectedPrompt || terminalDragged.text.trimEnd() !== expectedPrompt) {
        throw new Error(
          `终端清屏后提示符前缀或完整性丢失: ${JSON.stringify({
            before: terminalBeforeClear.lines,
            after: terminalDragged.lines
          })}`
        );
      }
      if (process.platform === "win32" && !terminalDragged.lines[0]?.startsWith("PS ")) {
        throw new Error(`终端清屏后首行缺少 PS 盘符前缀: ${JSON.stringify(terminalDragged.lines)}`);
      }
      await setWorkbenchTheme(page, "light");
      await page.waitForTimeout(200);
      const terminalLightScreenshot = await snap(page, "08c-terminal-light-resized.png");

      // 8c. Issue #100：Code 模式多终端标签并发创建、隔离输出缓冲、重命名与关闭销毁 PTY
      const readActiveTerminalText = () =>
        terminal.evaluate((pane) =>
          Array.from(pane.querySelectorAll('[data-terminal-active="true"] .xterm-accessibility-tree [role="listitem"]'))
            .map((el) => el.textContent ?? "")
            .filter((line) => line !== "\u00a0")
            .join("\n")
        );

      await terminal.locator('[data-terminal-active="true"]').click();
      await page.keyboard.type(`node -p "'TH_TERM_'+'ONE_100'"`);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => {
          const items = Array.from(
            document.querySelectorAll(
              'section[aria-label="终端"] [data-terminal-active="true"] .xterm-accessibility-tree [role="listitem"]'
            )
          );
          return items.some((el) => (el.textContent ?? "").includes("TH_TERM_ONE_100"));
        },
        undefined,
        { timeout: 8_000 }
      );

      await terminal.locator('button[aria-label="新建终端"]').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('section[aria-label="终端"] [role="tab"]').length === 2,
        undefined,
        { timeout: 5_000 }
      );
      await terminal.locator('[role="tab"][aria-selected="true"] [aria-label$=": 已连接"]').waitFor({
        state: "visible",
        timeout: 8_000
      });
      await page.waitForFunction(
        () => {
          const activePane = document.querySelector(
            'section[aria-label="终端"] [data-terminal-active="true"]'
          );
          if (!activePane) return false;
          const items = Array.from(
            activePane.querySelectorAll('.xterm-accessibility-tree [role="listitem"]')
          );
          const text = items
            .map((el) => el.textContent ?? "")
            .filter((line) => line !== "\u00a0")
            .join("");
          return /PS\s+[A-Za-z]:\\.*>|[$#>]\s*$/.test(text);
        },
        undefined,
        { timeout: 8_000 }
      );

      await terminal.locator('[data-terminal-active="true"]').click();
      await page.keyboard.type(`node -p "'TH_TERM_'+'TWO_100'"`);
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => {
          const items = Array.from(
            document.querySelectorAll(
              'section[aria-label="终端"] [data-terminal-active="true"] .xterm-accessibility-tree [role="listitem"]'
            )
          );
          return items.some((el) => (el.textContent ?? "").includes("TH_TERM_TWO_100"));
        },
        undefined,
        { timeout: 8_000 }
      );
      const tab2Text = await readActiveTerminalText();
      if (tab2Text.includes("TH_TERM_ONE_100")) {
        throw new Error(`新建第二个终端标签时错误串入了第一个终端的输出: ${tab2Text}`);
      }

      const secondTab = terminal.locator('[role="tab"]', { hasText: "终端 2" });
      await secondTab.dblclick();
      const renameInput = terminal.locator('input[aria-label="重命名 终端 2"]');
      await renameInput.waitFor({ state: "visible", timeout: 3_000 });
      await renameInput.fill("Dev Server");
      await renameInput.press("Enter");
      await terminal.locator('[role="tab"]', { hasText: "Dev Server" }).waitFor({
        state: "visible",
        timeout: 3_000
      });

      const multiTerminalLightScreenshot = await snap(page, "08g-terminal-multitabs-light.png");

      await terminal.locator('[role="tab"]', { hasText: "终端 1" }).click();
      await page.waitForTimeout(200);
      const tab1RestoredText = await readActiveTerminalText();
      if (!tab1RestoredText.includes("TH_TERM_ONE_100") || tab1RestoredText.includes("TH_TERM_TWO_100")) {
        throw new Error(`切回 Terminal 1 后未能独立保留其输出缓冲: ${tab1RestoredText}`);
      }

      await terminal.locator('button[aria-label="关闭 Dev Server"]').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('section[aria-label="终端"] [role="tab"]').length === 1,
        undefined,
        { timeout: 5_000 }
      );
      await terminal.locator('[role="tab"][aria-selected="true"] [aria-label$=": 已连接"]').waitFor({
        state: "visible",
        timeout: 3_000
      });

      await sendPrompt(page, "/side Verify composer reset on slash side");
      const sideDrawer = page.locator('aside[aria-label="侧边对话抽屉"]');
      await sideDrawer.getByText("Verify composer reset on slash side", { exact: true }).waitFor({
        state: "visible",
        timeout: 10_000
      });
      await sideDrawer.locator("strong", { hasText: "Deterministic Mock Agent" }).first().waitFor({
        state: "visible",
        timeout: 15_000
      });
      const sideSlashCheck = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="composer-input"]');
        return {
          value: el ? (el.getAttribute("data-raw-value") ?? "") : null,
          focused: el === document.activeElement
        };
      });
      if (sideSlashCheck.value !== "" || !sideSlashCheck.focused) {
        throw new Error(`执行 /side 指令后 Composer 未清空或未保持焦点: ${JSON.stringify(sideSlashCheck)}`);
      }

      // 8d. Side Chat 输入框语义标签、IME 防误提交、自动滚动到底部与顶栏清空重置 (#66)
      const sideInput = sideDrawer.locator('input[aria-label="输入侧边追问"]');
      await sideInput.waitFor({ state: "visible", timeout: 3_000 });
      await sideInput.fill("zhuyin-draft");
      await sideInput.evaluate((el) => {
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            keyCode: 229,
            isComposing: true,
            bubbles: true,
            cancelable: true
          })
        );
      });
      await page.waitForTimeout(120);
      if ((await sideInput.inputValue()) !== "zhuyin-draft") {
        throw new Error("Side Chat 在 IME isComposing 期间按 Enter 误清除了输入草稿");
      }

      // 逐轮提交多条支线问题，待每轮完成再发下一轮，验证列表溢出后自动滚动至底部且顶栏出现清空按钮
      for (const [idx, followUp] of [
        "Follow-up side verification #2: summarize workspace rules",
        "Follow-up side verification #3: verify checkpoint isolation",
        "Follow-up side verification #4: confirm read-only main context",
        "Follow-up side verification #5: confirm auto-scroll reaches bottom"
      ].entries()) {
        await sideInput.fill(followUp);
        await sideInput.press("Enter");
        await sideDrawer.getByText(followUp, { exact: true }).waitFor({ state: "visible", timeout: 5_000 });
        const expectedCount = (idx + 2) * 2;
        await page.waitForFunction(
          (minCount) => {
            const list = document.querySelector('[data-testid="side-chat-messages"]');
            const clearBtn = document.querySelector('button[aria-label="清空侧边对话"]');
            if (!list || !clearBtn) return false;
            return list.children.length >= minCount && !list.textContent?.includes("思考中...");
          },
          expectedCount,
          { timeout: 20_000 }
        );
      }
      await page.waitForTimeout(350);
      const sideScrollMetrics = await sideDrawer.locator('[data-testid="side-chat-messages"]').evaluate((el) => ({
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight
      }));
      if (
        sideScrollMetrics.scrollHeight > sideScrollMetrics.clientHeight &&
        sideScrollMetrics.scrollTop + sideScrollMetrics.clientHeight < sideScrollMetrics.scrollHeight - 40
      ) {
        throw new Error(`Side Chat 新消息/流式更新后未自动滚动到底部: ${JSON.stringify(sideScrollMetrics)}`);
      }
      const sideFilledLightScreenshot = await snap(page, "08d-sidechat-filled-light.png");
      await setWorkbenchTheme(page, "dark");
      await page.waitForTimeout(200);
      const sideFilledDarkScreenshot = await snap(page, "08e-sidechat-filled-dark.png");
      await setWorkbenchTheme(page, "light");
      await page.waitForTimeout(200);

      const clearSideBtn = sideDrawer.locator('button[aria-label="清空侧边对话"]');
      await clearSideBtn.click();
      await page.waitForFunction(
        () => {
          const list = document.querySelector('[data-testid="side-chat-messages"]');
          return Boolean(list && list.children.length === 0);
        },
        { timeout: 3_000 }
      );
      if ((await clearSideBtn.count()) !== 0) {
        throw new Error("点击 Clear side chat 后未隐藏清空按钮");
      }

      // 8e. Issue #69 (情形 B)：Side Chat 打开且 rightInspectorOpen=true 时，ContextRingGauge 提示需按实际可见态展示
      // "Click to open Context Inspector"，且单击 ContextRingGauge / LeftSidebar 开关 / 顶栏展开按钮均立即关闭 Side Chat 并切回 RightInspector
      const ringGauge = page.getByTestId("context-ring-gauge");
      const ringLabelWhileSideChat = (await ringGauge.getAttribute("aria-label")) ?? "";
      if (
        !ringLabelWhileSideChat.includes("点击展开上下文检视") ||
        ringLabelWhileSideChat.includes("点击收起上下文检视")
      ) {
        throw new Error(`Side Chat 打开时 ContextRingGauge aria-label 未按实际可见态更新: ${ringLabelWhileSideChat}`);
      }
      await ringGauge.click();
      await sideDrawer.waitFor({ state: "hidden", timeout: 3_000 });
      const rightInspector = page.locator('aside[aria-label="右侧检查器"]');
      await rightInspector.waitFor({ state: "visible", timeout: 3_000 });
      const ringLabelAfterSwitch = (await ringGauge.getAttribute("aria-label")) ?? "";
      if (!ringLabelAfterSwitch.includes("点击收起上下文检视")) {
        throw new Error(`切回 RightInspector 后 ContextRingGauge aria-label 未更新: ${ringLabelAfterSwitch}`);
      }

      await page.locator('button[title="侧边对话"]').click();
      await sideDrawer.waitFor({ state: "visible", timeout: 3_000 });
      await page.locator('aside[aria-label="左侧导航栏"] button[title="打开/关闭右侧检查器"]').click();
      await sideDrawer.waitFor({ state: "hidden", timeout: 3_000 });
      await rightInspector.waitFor({ state: "visible", timeout: 3_000 });

      await page.locator('button[title="侧边对话"]').click();
      await sideDrawer.waitFor({ state: "visible", timeout: 3_000 });
      await page.getByRole("button", { name: "展开右侧检查器", exact: true }).click();
      await sideDrawer.waitFor({ state: "hidden", timeout: 3_000 });
      await rightInspector.waitFor({ state: "visible", timeout: 3_000 });
      const switchInspectorScreenshot = await snap(page, "08f-sidechat-switch-to-inspector.png");

      return {
        screenshot,
        telemetry,
        sideSlashCheck,
        sideScrollMetrics,
        sideFilledLightScreenshot,
        sideFilledDarkScreenshot,
        switchInspectorScreenshot,
        terminalLight,
        terminalResized,
        terminalDark,
        terminalDragged,
        darkScreenshot,
        terminalLightScreenshot,
        multiTerminalLightScreenshot
      };
    });

    // 9. 1024x768 紧凑屏布局审计
    await runScenario(scenarios, "09-compact-1024", async () => {
      // 收起 Files 与 Side Chat 浮层，专注检视 1024x768 三栏紧凑布局自适应效果
      if (await page.locator('section[aria-label="文件浏览"]').isVisible().catch(() => false)) {
        await page.locator('section[aria-label="文件浏览"] button[aria-label="关闭文件浏览"]').click();
      }
      if (await page.locator('aside[aria-label="侧边对话抽屉"]').isVisible().catch(() => false)) {
        await page.locator('aside[aria-label="侧边对话抽屉"] button[aria-label="收起侧边对话"]').click();
      }
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.waitForTimeout(400);

      // Issue #39：1024px 紧凑屏折叠态下，顶栏内只能有唯一 1 个 Expand left sidebar（及对称的 Expand right inspector）
      const expandLeftBtn = page.getByRole("button", { name: "展开左侧导航栏", exact: true });
      const expandRightBtn = page.getByRole("button", { name: "展开右侧检查器", exact: true });
      const expandLeftCount = await expandLeftBtn.count();
      const expandRightCount = await expandRightBtn.count();
      if (expandLeftCount !== 1) {
        throw new Error(`1024px 紧凑屏 Expand left sidebar 按钮数量应为 1，实际为 ${expandLeftCount}`);
      }
      if (expandRightCount !== 1) {
        throw new Error(`1024px 紧凑屏 Expand right inspector 按钮数量应为 1，实际为 ${expandRightCount}`);
      }

      const [headerBox, leftToggleBox, rightToggleBox] = await Promise.all([
        page.locator("main > header").boundingBox(),
        expandLeftBtn.boundingBox(),
        expandRightBtn.boundingBox()
      ]);
      if (!headerBox || !leftToggleBox || !rightToggleBox) {
        throw new Error(`紧凑屏顶栏或展开按钮边界不可见: ${JSON.stringify({ headerBox, leftToggleBox, rightToggleBox })}`);
      }
      const leftInsideHeaderY =
        leftToggleBox.y >= headerBox.y - 0.5 &&
        leftToggleBox.y + leftToggleBox.height <= headerBox.y + headerBox.height + 0.5;
      const rightInsideHeaderY =
        rightToggleBox.y >= headerBox.y - 0.5 &&
        rightToggleBox.y + rightToggleBox.height <= headerBox.y + headerBox.height + 0.5;
      const leftCenterY = leftToggleBox.y + leftToggleBox.height / 2;
      const rightCenterY = rightToggleBox.y + rightToggleBox.height / 2;
      if (!leftInsideHeaderY || !rightInsideHeaderY || Math.abs(leftCenterY - rightCenterY) > 1.5) {
        throw new Error(
          `紧凑屏左右展开按钮未完全对齐在顶栏内: ${JSON.stringify({ headerBox, leftToggleBox, rightToggleBox })}`
        );
      }

      const [leftTitle, leftAria, rightTitle, rightAria] = await Promise.all([
        expandLeftBtn.getAttribute("title"),
        expandLeftBtn.getAttribute("aria-label"),
        expandRightBtn.getAttribute("title"),
        expandRightBtn.getAttribute("aria-label")
      ]);
      if (
        leftTitle !== "展开左侧导航栏" ||
        leftAria !== "展开左侧导航栏" ||
        rightTitle !== "展开右侧检查器" ||
        rightAria !== "展开右侧检查器"
      ) {
        throw new Error(
          `顶栏展开按钮缺少完整 title/aria-label: ${JSON.stringify({ leftTitle, leftAria, rightTitle, rightAria })}`
        );
      }

      // 验证点击唯一按钮可滑出覆盖式导航抽屉，点击遮罩可正常收起
      await expandLeftBtn.click();
      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('button[aria-label="关闭紧凑导航栏"]').click();
      await page.locator('aside[aria-label="左侧导航栏"]').waitFor({ state: "hidden", timeout: 5_000 });
      if ((await expandLeftBtn.count()) !== 1) {
        throw new Error("紧凑屏抽屉收起后 Expand left sidebar 数量应恢复为 1");
      }

      // Issue #21：Verbose 密度下 write_file 工具参数长行在 1024 宽必须保留可见横滑并可滚到行尾。
      // 场景 08 已按 Ctrl+O 从 normal 切到 verbose；这里读取主对话区 data-view-density 确认，避免隐式依赖。
      const mainCol = page.locator('[data-testid="main-conversation-column"]');
      const densityText = (await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "";
      if (densityText !== "verbose") {
        // normal -> verbose 一次；summary -> normal -> verbose 两次
        await page.keyboard.press("Control+KeyO");
        if (((await mainCol.getAttribute("data-view-density"))?.trim().toLowerCase() ?? "") !== "verbose") {
          await page.keyboard.press("Control+KeyO");
        }
      }
      // 校验不存在内部 toolName 的 font-code 步骤头；展开「写入了 ...」的可读步骤后点击「查看原始参数」，验证长行横滑 (#21 / #353)
      const rawWriteFileFontCodeCount = await page.locator("span.font-code", { hasText: /^write_file$/ }).count();
      if (rawWriteFileFontCodeCount > 0) {
        throw new Error(`工具步骤头不应再渲染内部名 write_file (font-code): count=${rawWriteFileFontCodeCount}`);
      }
      const verboseWriteStep = page.locator('[data-tool-name="write_file"]').first();
      await verboseWriteStep.waitFor({ state: "visible", timeout: 8_000 });
      const rawToggle = verboseWriteStep.locator('[data-testid="tool-step-raw-toggle"]');
      if (await rawToggle.isVisible().catch(() => false)) {
        await rawToggle.click();
      }
      const verboseLongLineChecks = await assertLongLinePresScrollable(page, "09-compact-1024 verbose");
      const verboseOverflowing = verboseLongLineChecks.filter((c) => c.overflows && !c.wraps);
      if (verboseOverflowing.length === 0) {
        throw new Error(
          `Verbose 工具参数应存在不折行长行用于横滑校验: ${JSON.stringify(verboseLongLineChecks.map((c) => c.sample))}`
        );
      }
      // 滚到 write_file 参数行尾并截图，供多模态自审确认 Prompt 后半段可读
      await page.evaluate(() => {
        const pres = Array.from(document.querySelectorAll("pre")).filter(
          (el) => el.scrollWidth > el.clientWidth + 1
        );
        for (const pre of pres) pre.scrollLeft = pre.scrollWidth;
        pres[0]?.scrollIntoView({ block: "center" });
      });
      await page.waitForTimeout(200);
      const verboseScrolledScreenshot = await snap(page, "09b-verbose-params-scrolled-end.png");

      const telemetry = await collectDomTelemetry(page);
      const screenshot = await snap(page, "09-compact-1024.png");

      // Issue #145：1024x768 紧凑视口下同时打开文件浏览与 Diff 审查并切至空会话欢迎页，确认图标与标题完整可见不被顶部裁切
      const closeTerminalBtn = page.locator('section[aria-label="终端"] button[aria-label="关闭终端"]');
      if (await closeTerminalBtn.isVisible().catch(() => false)) {
        await closeTerminalBtn.click();
        await page.locator('section[aria-label="终端"]').waitFor({ state: "hidden", timeout: 5_000 });
      }
      await expandLeftBtn.click();
      const compactLeftNav = page.locator('aside[aria-label="左侧导航栏"]');
      await compactLeftNav.waitFor({ state: "visible", timeout: 5_000 });
      await compactLeftNav.locator('button:has-text("新建对话")').click();
      const closeLeftOverlay = page.locator('button[aria-label="关闭紧凑导航栏"]');
      if (await closeLeftOverlay.isVisible().catch(() => false)) {
        await closeLeftOverlay.click();
      }
      await compactLeftNav.waitFor({ state: "hidden", timeout: 5_000 });

      await expandRightBtn.click();
      const compactInspector = page.locator('aside[aria-label="右侧检查器"]');
      await compactInspector.waitFor({ state: "visible", timeout: 5_000 });
      const compactFilesBtn = compactInspector.locator('button[title="打开/关闭文件浏览"]');
      const compactDiffBtn = compactInspector.locator('button[title="打开/关闭 Diff 审查"]');
      if ((await compactFilesBtn.getAttribute("aria-pressed")) !== "true") {
        await compactFilesBtn.click();
      }
      if ((await compactDiffBtn.getAttribute("aria-pressed")) !== "true") {
        await compactDiffBtn.click();
      }
      await page.locator('button[aria-label="关闭紧凑检查器"]').click();
      await compactInspector.waitFor({ state: "hidden", timeout: 5_000 });
      await page.waitForTimeout(300);

      await page.locator('section[aria-label="文件浏览"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('section[aria-label="Diff 审查"]').waitFor({ state: "visible", timeout: 5_000 });
      const compactEmptyDiffHeaderCheck = await assertDiffHeaderSingleLine(
        page,
        "09-compact-1024-empty-welcome-diff"
      );

      const assertWelcomeTopVisible = async (label) => {
        const welcomeCheck = await page.evaluate(() => {
          const mainCol = document.querySelector('[data-testid="main-conversation-column"]');
          const viewport = mainCol?.querySelector(".overflow-y-auto");
          const welcome = document.querySelector('[data-testid="empty-session-welcome"]');
          const icon = document.querySelector('[data-testid="empty-session-welcome-icon"]');
          const heading = welcome?.querySelector("h1");
          const vRect = viewport?.getBoundingClientRect();
          const iRect = icon?.getBoundingClientRect();
          const hRect = heading?.getBoundingClientRect();
          return {
            found: Boolean(viewport && welcome && icon && heading),
            scrollTop: viewport ? Math.round(viewport.scrollTop) : -1,
            headingText: (heading?.textContent || "").trim(),
            viewportRect: vRect
              ? { top: Math.round(vRect.top), bottom: Math.round(vRect.bottom), height: Math.round(vRect.height) }
              : null,
            iconRect: iRect
              ? { top: Math.round(iRect.top), bottom: Math.round(iRect.bottom), height: Math.round(iRect.height) }
              : null,
            headingRect: hRect
              ? { top: Math.round(hRect.top), bottom: Math.round(hRect.bottom), height: Math.round(hRect.height) }
              : null,
            iconVisible: Boolean(vRect && iRect && iRect.top >= vRect.top - 1 && iRect.bottom <= vRect.bottom + 1),
            headingVisible: Boolean(
              vRect && iRect && hRect && hRect.top >= iRect.bottom - 1 && hRect.bottom <= vRect.bottom + 1
            )
          };
        });
        if (
          !welcomeCheck.found ||
          welcomeCheck.scrollTop !== 0 ||
          welcomeCheck.headingText !== "今天想一起完成什么？" ||
          !welcomeCheck.iconVisible ||
          !welcomeCheck.headingVisible
        ) {
          throw new Error(`${label}: 1024x768 空会话欢迎页顶部可见性校验失败: ${JSON.stringify(welcomeCheck)}`);
        }
        return welcomeCheck;
      };

      const compactEmptyWelcomeCheck = await assertWelcomeTopVisible("09-compact-1024-empty-welcome");
      const emptyWelcomeScreenshot = await snap(page, "09c-compact-1024-empty-welcome.png");

      // 叠加终端进一步压缩主视口高度，确认欢迎页顶部仍不溢出裁切且 scrollTop 保持 0
      await page.keyboard.press("Control+`");
      await page.locator('section[aria-label="终端"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(250);
      const compactEmptyWelcomeWithTerminalCheck = await assertWelcomeTopVisible(
        "09-compact-1024-empty-welcome-with-terminal"
      );
      await page.keyboard.press("Control+`");
      await page.locator('section[aria-label="终端"]').waitFor({ state: "hidden", timeout: 5_000 });

      // #464：覆盖抽屉不占宽；1024px 保留文件树，900px 只按原有宽度预算收起文件树。
      const sideDrawer = page.getByLabel("侧边对话抽屉");
      const sideBackdrop = page.getByRole("button", { name: "关闭侧边对话遮罩" });
      const files = page.getByRole("region", { name: "文件浏览" });
      let compactSideScreenshot;
      for (const width of [1024, 900]) {
        await page.setViewportSize({ width, height: 768 });
        const fileState = width === 1024 ? "visible" : "hidden";
        await files.waitFor({ state: fileState });
        const before = await mainCol.boundingBox();
        await page.keyboard.press("Control+Semicolon");
        await sideDrawer.waitFor({ state: "visible", timeout: 5_000 });
        await sideBackdrop.waitFor({ state: "visible" });
        const measuredFileState = await page.locator('section[aria-label="文件浏览"]').isVisible();
        if (measuredFileState !== (fileState === "visible") || !(await page.locator('section[aria-label="Diff 审查"]').isVisible())) {
          throw new Error(`${width}px 打开侧边对话后其他面板状态发生变化`);
        }
        if (!(await sideDrawer.getByRole("textbox", { name: "输入侧边追问" }).evaluate((input) => input === document.activeElement))) {
          throw new Error(`${width}px 打开侧边对话后未将焦点移入抽屉`);
        }
        const check = await mainCol.evaluate((col) => {
          const rect = col.getBoundingClientRect();
          const withinColumn = (selector) => {
            const item = col.querySelector(selector)?.getBoundingClientRect();
            return Boolean(item && item.width > 0 && item.left >= rect.left - 1 && item.right <= rect.right + 1);
          };
          const composer = col.querySelector('[data-testid="composer-input"]')?.getBoundingClientRect();
          const add = col.querySelector('[aria-label="添加上下文"]')?.getBoundingClientRect();
          const drawer = document.querySelector('aside[aria-label="侧边对话抽屉"]');
          return {
            width: rect.width,
            visibleWidth: Math.min(rect.right, innerWidth, col.parentElement.getBoundingClientRect().right) - Math.max(rect.left, 0),
            drawerPosition: drawer && getComputedStyle(drawer).position,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            composerAligned: Boolean(composer && add && composer.width > 180 && composer.left >= add.right && composer.bottom >= add.top && composer.top <= add.bottom),
            statusFits: ['[aria-label="当前模型"]', '[data-testid="composer-permission-mode-trigger"]', '[data-testid="context-ring-gauge"]'].every(withinColumn)
          };
        });
        if (!before || Math.abs(check.width - before.width) > 1 || check.visibleWidth < 419 ||
            check.drawerPosition !== "fixed" || check.pageOverflow > 0 || !check.composerAligned || !check.statusFits) {
          throw new Error(`${width}px 侧边对话覆盖时主列或输入区异常: ${JSON.stringify({ before, check })}`);
        }
        if (width === 1024) {
          compactSideScreenshot = await snap(page, "09d-compact-1024-sidechat-files-diff.png");
          await sideBackdrop.click({ position: { x: 20, y: 150 } });
        } else {
          await page.keyboard.press("Escape");
        }
        await sideDrawer.waitFor({ state: "hidden", timeout: 5_000 });
      }
      await page.setViewportSize({ width: 1024, height: 768 });
      await files.waitFor({ state: "visible" });

      // 清理临时开启的文件与 Diff 面板
      await page.locator('section[aria-label="Diff 审查"] button[aria-label="关闭 Diff 审查"]').click();
      await page.locator('section[aria-label="文件浏览"] button[aria-label="关闭文件浏览"]').click();

      return {
        screenshot,
        emptyWelcomeScreenshot,
        compactSideScreenshot,
        verboseScrolledScreenshot,
        telemetry,
        verboseLongLineChecks,
        compactEmptyDiffHeaderCheck,
        compactEmptyWelcomeCheck,
        compactEmptyWelcomeWithTerminalCheck,
        compactToggleCheck: { expandLeftCount, expandRightCount, headerBox, leftToggleBox, rightToggleBox }
      };
    });

    // 10. 刷新事件回放验证 + Control Plane 网关与 Routines 弹窗（含编辑/启停/Webhook URL 与开关校验 #77）
}
