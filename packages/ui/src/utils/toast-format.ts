/**
 * 工作台瞬态 Toast 语义等级推断与长文件名中间省略工具（保留完整扩展名）。
 * @author ding.shichen
 */
export type WorkbenchToastTone = "info" | "success" | "warn" | "error";

export const WORKBENCH_TOAST_DURATION_MS: Record<WorkbenchToastTone, number> = {
  success: 4000,
  info: 4000,
  warn: 6000,
  error: 6000
};

/**
 * 按中文提示语义自动推断 Toast 级别，供无显式 tone 参数的调用方统一呈现语义图标与时长。
 * @author ding.shichen
 */
export function inferWorkbenchToastTone(text: string): WorkbenchToastTone {
  const trimmed = text.trim();
  if (
    /失败|错误|异常|无效|无法|拒绝|禁止|超限|不可用|未连接|已断开|超时|不存在|冲突/i.test(trimmed)
  ) {
    return "error";
  }
  if (/请先|暂不支持|不可切换|离线|已暂停|警告|注意|提示|未配置|暂无可/.test(trimmed)) {
    return "warn";
  }
  if (
    /^(?:已|导出|保存|创建|更新|删除|复制|导入|引用|切换|连接|挂载|重命名|归档|置顶|同步|完成|上下文已)|已完成|成功/.test(
      trimmed
    )
  ) {
    return "success";
  }
  return "info";
}

/**
 * 对超长文件名执行中间省略，完整保留扩展名（避免把 `.json` 截断为 `.js...`）。
 * @author ding.shichen
 */
export function middleTruncateFilename(filename: string, maxLength = 28): string {
  if (filename.length <= maxLength) return filename;
  const lastDot = filename.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === filename.length - 1) {
    const keepHead = Math.max(6, Math.floor((maxLength - 1) / 2));
    const keepTail = Math.max(4, maxLength - 1 - keepHead);
    return `${filename.slice(0, keepHead)}…${filename.slice(-keepTail)}`;
  }

  const ext = filename.slice(lastDot);
  const stem = filename.slice(0, lastDot);
  if (ext.length + 4 >= maxLength) {
    return `${stem.slice(0, 3)}…${ext}`;
  }
  const availableStem = maxLength - ext.length - 1;
  const tailStemLen = Math.min(6, Math.max(2, Math.floor(availableStem * 0.32)));
  const headStemLen = Math.max(3, availableStem - tailStemLen);
  if (stem.length <= headStemLen + tailStemLen) {
    return filename;
  }
  return `${stem.slice(0, headStemLen)}…${stem.slice(-tailStemLen)}${ext}`;
}

const FILENAME_OR_PATH_TOKEN_RE =
  /(?:[A-Za-z]:\\|\/)?(?:[^\s"'`<>「」『』（）()：:,，。；;]+[\\/])*[^\s"'`<>「」『』（）()：:,，。；;]+\.[A-Za-z0-9]{1,10}(?=$|[\s"'`<>「」『』（）()：:,，。；;])/g;

/**
 * 扫描 Toast 文本中的文件名或路径片段，对过长的文件名执行中间省略并保留完整扩展名。
 * @author ding.shichen
 */
export function formatToastMessageWithFilename(text: string, maxFilenameLength = 28): string {
  if (!text) return text;
  return text.replace(FILENAME_OR_PATH_TOKEN_RE, (token) => {
    const slashIdx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
    if (slashIdx >= 0) {
      const dir = token.slice(0, slashIdx + 1);
      const base = token.slice(slashIdx + 1);
      if (token.length <= maxFilenameLength + 8 && base.length <= maxFilenameLength) {
        return token;
      }
      const shortenedBase = middleTruncateFilename(base, maxFilenameLength);
      if (dir.length > 16) {
        const sep = token[slashIdx]!;
        const parts = dir.slice(0, -1).split(/[\\/]/).filter(Boolean);
        const lastDir = parts[parts.length - 1];
        return lastDir ? `…${sep}${lastDir}${sep}${shortenedBase}` : `…${sep}${shortenedBase}`;
      }
      return `${dir}${shortenedBase}`;
    }
    return middleTruncateFilename(token, maxFilenameLength);
  });
}
