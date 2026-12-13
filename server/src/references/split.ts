import { strFromU8, unzipSync } from 'fflate';
import { Worker } from 'node:worker_threads';

/** 章节标题行：行首为「第 X 章/节/卷/回/集」（汉字或数字序号）或常见特殊章名，行长受限避免误伤正文 */
const CHAPTER_TITLE_RE =
  /^\s{0,4}(?:第\s*[0-9〇零一二三四五六七八九十百千万两]+\s*[章节卷回集][^\n]{0,40}|序章[^\n]{0,40}|楔子[^\n]{0,40}|引子[^\n]{0,40}|前言[^\n]{0,40}|后记[^\n]{0,40}|尾声[^\n]{0,40}|终章[^\n]{0,40}|Chapter\s+\d+[^\n]{0,40})\s*$/i;

export interface ParsedChapter {
  title: string;
  content: string;
}

export interface SplitResult {
  chapters: ParsedChapter[];
  /** 无任何标题命中、整本兜底为单章「全文」（preview 据此判定 whole 模式，避免跨文件比对标题字面量） */
  wholeBook: boolean;
}

/** 自定义分章正则执行超时（疑似灾难性回溯）→ API 层映射 400 */
export class SplitTimeoutError extends Error {}

/**
 * 参考书文本解码：优先 UTF-8；出现替换符（U+FFFD）时尝试 GB18030（中文网文 txt 常见编码），
 * 取替换符更少的解码结果。
 */
export function decodeReferenceText(bytes: Buffer): string {
  const utf8 = bytes.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    const gb18030 = new TextDecoder('gb18030').decode(bytes);
    const replacements = (text: string) => (text.match(/\uFFFD/g) ?? []).length;
    return replacements(gb18030) < replacements(utf8) ? gb18030 : utf8;
  } catch {
    return utf8;
  }
}

/** 编译用户自定义标题正则：统一加 i 标志（与内置规则口径一致，不区分大小写）；非法正则抛错 → API 映射 400 */
export function compileTitlePattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'i');
  } catch (cause) {
    throw new Error(`无效的分章正则：${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/** 正则匹配超时上限：用户正则可能灾难性回溯，worker 线程执行 + 超时 terminate 兜底（issue #116）；SPLIT_TIMEOUT_MS 可覆盖（测试注入小值） */
function splitTimeoutMs(): number {
  return Number(process.env.SPLIT_TIMEOUT_MS) || 3_000;
}

/**
 * 在独立线程逐行执行标题正则，返回命中行号集合（issue #116 ReDoS 兜底）：
 * 单行灾难性回溯可无限阻塞事件 loop，唯有跨线程 terminate 能强制终止。
 * worker 为纯 JS 文件（split-match.worker.cjs），不依赖 tsx/vitest 的加载器注册。
 */
export function matchTitleLines(raw: string, pattern: string, timeoutMs = splitTimeoutMs()): Promise<Set<number>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./split-match.worker.cjs', import.meta.url), {
      workerData: { raw, pattern },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new SplitTimeoutError('分章正则执行超时：正则可能过于复杂，请简化后重试'));
    }, timeoutMs);
    worker.on('message', (matched: number[]) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(new Set(matched));
    });
    worker.on('error', (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
  });
}

/** 由命中行号集合构建章节：标题行开启新章，首个标记前的内容归入「开篇」，无任何标记时整本归入「全文」 */
function buildChapters(lines: string[], matched: Set<number>): SplitResult {
  const chapters: ParsedChapter[] = [];
  let current: ParsedChapter | null = null;
  const flush = () => {
    if (!current) return;
    const content = current.content.trim();
    if (content.length > 0 || chapters.length === 0) chapters.push({ title: current.title, content });
    current = null;
  };

  for (const [index, line] of lines.entries()) {
    if (matched.has(index)) {
      flush();
      current = { title: line.trim(), content: '' };
    } else {
      if (!current) current = { title: '', content: '' };
      current.content += `${line}\n`;
    }
  }
  flush();

  if (chapters.length === 0) return { chapters: [], wholeBook: false };
  // 无任何章节标记：整本归入单章「全文」
  if (chapters.length === 1 && chapters[0]!.title === '') {
    return { chapters: [{ title: '全文', content: chapters[0]!.content }], wholeBook: true };
  }
  // 首个标记前的散落内容（无标题）归入「开篇」
  const head = chapters[0]!;
  if (head.title === '') {
    return { chapters: [{ title: '开篇', content: head.content }, ...chapters.slice(1)], wholeBook: false };
  }
  return { chapters, wholeBook: false };
}

function splitLines(raw: string): string[] {
  return raw.split(/\r?\n/);
}

/** 纯文本分章（内置默认规则；自定义正则走 matchTitleLines + splitTxtChaptersFromMatched 异步路径） */
export function splitTxtChapters(raw: string): SplitResult {
  const lines = splitLines(raw);
  const matched = new Set<number>();
  for (const [index, line] of lines.entries()) {
    if (CHAPTER_TITLE_RE.test(line)) matched.add(index);
  }
  return buildChapters(lines, matched);
}

/** 自定义正则：worker 回传命中行号后直接构建章节（主线程不二次正则扫描） */
export function splitTxtChaptersFromMatched(raw: string, matched: Set<number>): SplitResult {
  return buildChapters(splitLines(raw), matched);
}

/** epub 解析结果：元数据书名 + spine 每文档一章（#126，不依赖标题正则） */
export interface EpubParseResult {
  title?: string;
  chapters: ParsedChapter[];
}

/** 标题规范化：实体解码 + 空白折叠——章名与书名（含两者相等比较）共用同一口径 */
function normalizeTitle(raw: string): string {
  return decodeEntities(raw).replace(/\s+/g, ' ').trim();
}

/** 文档内章名：首个 h1-h6 文本优先（so-novel 等产出每章一个 xhtml，标题在正文 heading）；无 heading 回退 head <title>，与书名相同视为书级标题不采用 */
function extractDocTitle(html: string, bookTitle: string | undefined, fallback: string): string {
  const heading = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html)?.[1];
  if (heading !== undefined) {
    const text = normalizeTitle(heading.replace(/<[^>]+>/g, ''));
    if (text !== '') return text;
  }
  const headTitle = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1];
  if (headTitle !== undefined) {
    const text = normalizeTitle(headTitle);
    if (text !== '' && text !== bookTitle) return text;
  }
  return fallback;
}

/** epub → spine 每文档一章（epub 结构本身就是分章依据，#126）：空文档（封面等）跳过，全空视为不可读 */
export function parseEpub(buffer: Buffer): EpubParseResult {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(buffer));
  } catch {
    throw new Error('无法解析 epub：不是合法的 zip 文件');
  }

  const containerXml = readText(entries, 'META-INF/container.xml');
  const opfPath = /full-path="([^"]+)"/.exec(containerXml)?.[1];
  if (!opfPath || !(opfPath in entries)) throw new Error('无法解析 epub：container.xml 缺少 rootfile');

  const opfXml = readText(entries, opfPath);
  // dc:title 兼容命名空间前缀（so-novel 等 EPUB4J 产出用 <opf:package>/<opf:item> 形态，#114）；无前缀 <title> 同样兼容；实体解码与章名同口径
  const rawTitle = /<(?:[\w.-]+:)?title[^>]*>([^<]+)<\/(?:[\w.-]+:)?title>/.exec(opfXml)?.[1];
  const title = rawTitle === undefined ? undefined : normalizeTitle(rawTitle) || undefined;
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

  // manifest id → href（只取 HTML 文档，属性顺序无关），按 spine 顺序逐文档成章。
  // 标签名兼容可选命名空间前缀（<opf:item> 等，#114）
  const hrefs = new Map<string, string>();
  for (const [tag] of opfXml.matchAll(/<(?:[\w.-]+:)?item\s+([^>]*?)\/?>/g)) {
    const id = /\bid="([^"]+)"/.exec(tag)?.[1];
    const href = /\bhref="([^"]+)"/.exec(tag)?.[1];
    const mediaType = /\bmedia-type="([^"]+)"/.exec(tag)?.[1];
    if (id && href && mediaType && /xhtml|html/.test(mediaType)) hrefs.set(id, href);
  }
  const spineIds = [...opfXml.matchAll(/<(?:[\w.-]+:)?itemref\s+[^>]*idref="([^"]+)"/g)].map((m) => m[1]!);
  const chapters: ParsedChapter[] = [];
  for (const id of spineIds) {
    const href = hrefs.get(id);
    if (!href) continue;
    const entryPath = decodeURIComponent(href.startsWith('/') ? href.slice(1) : baseDir + href);
    if (!(entryPath in entries)) continue;
    const html = readText(entries, entryPath);
    const text = htmlToText(html);
    if (text === '') continue; // 封面/纯图页无文本
    chapters.push({ title: extractDocTitle(html, title, `第 ${chapters.length + 1} 章`), content: text });
  }
  if (chapters.length === 0) throw new Error('无法解析 epub：spine 中没有可读的非空 HTML 文档');
  return { title, chapters };
}

function readText(entries: Record<string, Uint8Array>, path: string): string {
  const data = entries[path];
  if (!data) throw new Error(`无法解析 epub：缺少 ${path}`);
  return strFromU8(data);
}

/** XHTML/HTML → 纯文本：去掉 head/script/style，块级元素换行，剥离标签并解码常见实体 */
export function htmlToText(html: string): string {
  const withoutInvisible = html
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const withBreaks = withoutInvisible.replace(/<\/(p|h[1-6]|div|li|tr|blockquote|section)>|<br\s*\/?>/gi, '\n');
  const stripped = withBreaks.replace(/<[^>]+>/g, '');
  return decodeEntities(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (raw, name: string) => named[name.toLowerCase()] ?? raw);
}
