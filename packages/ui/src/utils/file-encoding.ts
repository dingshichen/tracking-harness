/**
 * 将二进制 ArrayBuffer 安全分块编码为 Base64，避免对大数组使用展开运算符触发调用栈溢出。
 *
 * @author ding.shichen
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) return "";
  // 16KB 分块远低于 V8 / JavaScriptCore / SpiderMonkey 的函数参数栈上限
  const chunkSize = 0x4000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    chunks.push(String.fromCharCode(...bytes.subarray(offset, end)));
  }
  return btoa(chunks.join(""));
}
