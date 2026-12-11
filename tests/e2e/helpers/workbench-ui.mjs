/**
 * Web/Desktop/Admin 工作台交互封装（自定义 Select、主题切换、弹窗关闭、Prompt 发送与消息 Pills 断言）。
 * @author ding.shichen
 */
export async function selectCustomOption(page, triggerLocator, value) {
  if ((await triggerLocator.getAttribute("aria-expanded")) !== "true") {
    await triggerLocator.click();
  }
  const listboxId = await triggerLocator.getAttribute("aria-controls");
  const listbox = listboxId
    ? page.locator(`#${listboxId}`)
    : page.locator('[data-floating-portal="true"] [role="listbox"]').last();
  await listbox.waitFor({ state: "visible", timeout: 5_000 });
  const option = listbox.locator(`[role="option"][data-value="${value}"]`);
  await option.waitFor({ state: "visible", timeout: 5_000 });
  await option.click();
}

/**
 * 读取自定义 Select 组件当前的所有选项（{ value, label, disabled }）。
 * @author ding.shichen
 */
export async function readCustomOptions(page, triggerLocator) {
  const wasOpen = (await triggerLocator.getAttribute("aria-expanded")) === "true";
  if (!wasOpen) {
    await triggerLocator.click();
  }
  const listboxId = await triggerLocator.getAttribute("aria-controls");
  const listbox = listboxId
    ? page.locator(`#${listboxId}`)
    : page.locator('[data-floating-portal="true"] [role="listbox"]').last();
  await listbox.waitFor({ state: "visible", timeout: 5_000 });
  const options = await listbox.locator('[role="option"]').evaluateAll((els) =>
    els.map((el) => ({
      value: el.getAttribute("data-value") || "",
      label: (el.textContent || "").trim(),
      disabled: Boolean(el.disabled)
    }))
  );
  if (!wasOpen) {
    await triggerLocator.click();
  }
  return options;
}

/**
 * 通过 LeftSidebar 左下角账户菜单切换工作台三态主题（#345）。
 * @author ding.shichen
 */
export async function setWorkbenchTheme(targetPage, preference = "dark", { onlyIfVisible = false } = {}) {
  const trigger = targetPage.locator('aside[aria-label="左侧导航栏"] [data-testid="sidebar-account-trigger"]');
  if (onlyIfVisible && !(await trigger.isVisible().catch(() => false))) {
    return false;
  }
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
  const option = targetPage.locator(`[data-testid="sidebar-theme-option-${preference}"]`);
  await option.waitFor({ state: "visible", timeout: 5_000 });
  await option.click();
  if (preference === "dark" || preference === "light") {
    await targetPage
      .waitForFunction(
        (wantDark) => document.documentElement.classList.contains("dark") === wantDark,
        preference === "dark",
        { timeout: 3_000 }
      )
      .catch(() => {});
  }
  if ((await trigger.getAttribute("aria-expanded")) === "true") {
    await targetPage.keyboard.press("Escape").catch(() => {});
    await targetPage.waitForTimeout(80);
    if ((await trigger.getAttribute("aria-expanded")) === "true") {
      await trigger.click().catch(() => {});
    }
  }
  return true;
}

/**
 * 通过中控左下角账户菜单切换管理台三态主题（#345）。
 * @author ding.shichen
 */
export async function setAdminTheme(adminPage, preference = "dark", { onlyIfVisible = false } = {}) {
  const trigger = adminPage.locator('aside[aria-label="中控导航栏"] [data-testid="sidebar-account-trigger"]');
  if (onlyIfVisible && !(await trigger.isVisible().catch(() => false))) {
    return false;
  }
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") {
    await trigger.click();
  }
  const option = adminPage.locator(`[data-testid="sidebar-theme-option-${preference}"]`);
  await option.waitFor({ state: "visible", timeout: 5_000 });
  await option.click();
  if (preference === "dark" || preference === "light") {
    await adminPage
      .waitForFunction(
        (wantDark) => document.documentElement.classList.contains("dark") === wantDark,
        preference === "dark",
        { timeout: 3_000 }
      )
      .catch(() => {});
  }
  if ((await trigger.getAttribute("aria-expanded")) === "true") {
    await adminPage.keyboard.press("Escape").catch(() => {});
    await adminPage.waitForTimeout(80);
    if ((await trigger.getAttribute("aria-expanded")) === "true") {
      await trigger.click().catch(() => {});
    }
  }
  return true;
}

export async function findSidebarSessionButton(page, sessionId) {
  const row = page.locator(`[data-session-id="${sessionId}"] > button:first-child`);
  const expand = page.getByRole("button", { name: "展开全部聊天" });
  await row.or(expand).first().waitFor({ state: "visible", timeout: 10_000 });
  if (!(await row.isVisible())) await expand.click();
  return row;
}


export async function closeAnyModal(page) {
  const labeledClose = page.locator('button[aria-label="关闭弹窗"]').first();
  if (await labeledClose.isVisible().catch(() => false)) {
    await labeledClose.click().catch(() => {});
    await page.waitForTimeout(150);
    return;
  }
  const fallbackClose = page.locator('div[role="dialog"] header button').last();
  if (await fallbackClose.isVisible().catch(() => false)) {
    await fallbackClose.click().catch(() => {});
    await page.waitForTimeout(150);
  }
}

/**
 * Issue #145：校验多面板并存时 Diff 审查顶栏标题与「内联 / 并排」切换按钮单行展示且无纵排折字。
 * @author ding.shichen
 */

export async function sendPrompt(page, text) {
  await closeAnyModal(page);
  const input = page.locator('[data-testid="composer-input"]');
  await input.waitFor({ state: "visible", timeout: 10_000 });
  await input.click({ timeout: 8_000 });
  await input.fill(text);
  const sendBtn = page.locator('button[aria-label="发送消息"]');
  await sendBtn.click({ timeout: 8_000 });
}

/**
 * 在非 verbose 模式下临时展开所有已折叠的 AgentActivityBar，执行回调后精确恢复折叠态。
 * 使用唯一临时标记索引，避免多条消息复用 seg_act_0 时发生严格模式选择器冲突。
 * @author ding.shichen
 */
export async function withExpandedActivityBars(page, fn) {
  const markedCount = await page.evaluate(() => {
    const toggles = Array.from(
      document.querySelectorAll(
        '[data-message-role="assistant"] [data-testid="agent-activity-toggle"][aria-expanded="false"]'
      )
    );
    toggles.forEach((btn, idx) => btn.setAttribute("data-e2e-temp-toggle", String(idx)));
    return toggles.length;
  });

  for (let i = 0; i < markedCount; i += 1) {
    const toggle = page.locator(`[data-e2e-temp-toggle="${i}"]`);
    if ((await toggle.getAttribute("aria-expanded").catch(() => null)) === "false") {
      await toggle.click();
    }
  }

  try {
    return await fn();
  } finally {
    for (let i = 0; i < markedCount; i += 1) {
      const toggle = page.locator(`[data-e2e-temp-toggle="${i}"]`);
      if ((await toggle.getAttribute("aria-expanded").catch(() => null)) === "true") {
        await toggle.click().catch(() => {});
      }
    }
    await page
      .evaluate(() => {
        document
          .querySelectorAll("[data-e2e-temp-toggle]")
          .forEach((el) => el.removeAttribute("data-e2e-temp-toggle"));
      })
      .catch(() => {});
  }
}

/** Issue #6：按助手回合校验徽章归属，避免全局计数被新增历史消息掩盖。 */
export async function assertScopedMessagePills(page, { includeFile = false } = {}) {
  await page
    .locator('[data-message-role="assistant"] [data-pill-kind="artifact"]')
    .first()
    .waitFor({ state: "attached", timeout: 15_000 });
  if (includeFile) {
    await page
      .locator('[data-message-role="assistant"] [data-pill-kind="diff"]')
      .first()
      .waitFor({ state: "attached", timeout: 15_000 });
  }

  return withExpandedActivityBars(page, async () => {
    const rows = page.locator('[data-message-role="assistant"]');
    const rowForTool = (toolName) =>
      rows.filter({
        has: page.locator(`[data-tool-name="${toolName}"]`)
      });
    const todoRow = rowForTool("write_todos");
    const artifactRow = rowForTool("emit_artifact");
    await artifactRow.locator('[data-pill-kind="artifact"]').waitFor({ state: "attached", timeout: 15_000 });
    const telemetry = {
      assistantMessageCount: await rows.count(),
      todoArtifactPills: await todoRow.locator('[data-pill-kind="artifact"]').count(),
      todoDiffPills: await todoRow.locator('[data-pill-kind="diff"]').count(),
      artifactArtifactPills: await artifactRow.locator('[data-pill-kind="artifact"]').count(),
      artifactDiffPills: await artifactRow.locator('[data-pill-kind="diff"]').count(),
      fileArtifactPills: null,
      fileDiffPills: null,
      totalArtifactPills: await page.locator('[data-message-role="assistant"] [data-pill-kind="artifact"]').count()
    };
    if (includeFile) {
      const fileRow = rowForTool("write_file");
      await fileRow.locator('[data-pill-kind="diff"]').first().waitFor({ state: "attached", timeout: 15_000 });
      telemetry.fileArtifactPills = await fileRow.locator('[data-pill-kind="artifact"]').count();
      telemetry.fileDiffPills = await fileRow.locator('[data-pill-kind="diff"]').count();
    }
    const valid = telemetry.todoArtifactPills === 0 &&
      telemetry.todoDiffPills === 0 &&
      telemetry.artifactArtifactPills === 1 &&
      telemetry.artifactDiffPills === 0 &&
      telemetry.totalArtifactPills === 1 &&
      (!includeFile || (telemetry.fileArtifactPills === 0 && telemetry.fileDiffPills >= 1));
    if (!valid) {
      throw new Error(`Diff/Artifact 徽章跨消息重复或缺失: ${JSON.stringify(telemetry)}`);
    }
    return telemetry;
  });
}

