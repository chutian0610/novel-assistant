/**
 * LLM 响应的宽容 JSON 剥壳：容忍代码围栏与前后杂讯，取首个 { 到最后一个 } 的切片解析。
 * 服务端各响应解析（大纲展开/拆书抽取/语义核查/事实回灌）共用同一容错口径。
 * 返回 null 表示整体不可解析，由调用方抛各自的 XxxParseError（错误文案随调用方语义）。
 *
 * 真实模型实测（2026-12 验收）：小模型常在最外层闭合前提前停止（finish=stop 但大括号不平衡），
 * 故切片解析失败后再做一次括号补全修复重试。
 */
export function parseLooseJson(content: string): Record<string, unknown> | null {
  const start = content.indexOf('{');
  if (start === -1) return null;
  const end = content.lastIndexOf('}');
  if (end > start) {
    try {
      const parsed: unknown = JSON.parse(content.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 落入补全修复重试
    }
  }
  const repaired = repairBalanced(content.slice(start));
  if (repaired === null) return null;
  try {
    const parsed: unknown = JSON.parse(repaired);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 括号补全：对截断的 JSON 对象补齐未闭合的字符串/栈内括号。无法安全补全时返回 null */
function repairBalanced(fragment: string): string | null {
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (let i = 0; i < fragment.length; i++) {
    const ch = fragment[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  // 截断发生在字符串内部：收尾引号补全后，若最后的有效 token 是键名或冒号，值缺失无法安全补全
  let tail = fragment;
  if (inString) {
    if (escaped) tail += '\\';
    tail += '"';
  }
  const trimmed = tail.replace(/[\s,]*$/, '');
  if (/[{[:,]$/.test(trimmed.replace(/"\s*$/, '')) && /[:,]\s*(?:"[^"]*")?$/.test(tail) === false && /[:,]\s*$/.test(tail.replace(/\s*$/, ''))) {
    return null;
  }
  let result = trimmed;
  // 字符串截断补引号后可能以逗号/冒号结尾（值缺失），丢掉悬挂逗号
  result = result.replace(/,\s*$/, '');
  if (/[{[:]$/.test(result)) return null;
  for (let i = stack.length - 1; i >= 0; i--) {
    result += stack[i] === '{' ? '}' : ']';
  }
  return result;
}
