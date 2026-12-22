/**
 * 将二进制 ArrayBuffer 安全分块编码为 Base64，避免对大数组使用展开运算符触发调用栈溢出。
 *
 * @author ding.shichen
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) return "";
  // 按 3 字节倍数（12KB）逐块编码并直接 btoa，既避免展开运算符栈溢出，也避免为 100MB 大文件拼接整段中间二进制字符串
  const chunkSize = 0x3000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, end))));
  }
  return chunks.join("");
}
