import { parseLooseJson } from '../llm/parse';
import { STRUCTURED_MAX_TOKENS, type LLMProvider } from '../llm/types';
import type { BookRecord } from './store';

export interface ContractDraft {
  genre: string;
  tone: string;
  promise: string;
  /** 目标章长（#169）：单章正文篇幅目标（字）；缺省 null = 落库回退默认 3000 */
  targetChapterLength: number | null;
}

export interface ContractDraftResult extends ContractDraft {
  /** 生效模型（路由解析结果透传） */
  model: string;
}

/** LLM 产出不合法（非 JSON / 任一字段缺失）——API 层映射 502 */
export class ContractDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractDraftError';
  }
}

const MAX_GENRE_LENGTH = 50;
const MAX_TONE_LENGTH = 50;
const MAX_PROMISE_LENGTH = 2_000;

const DRAFT_PROMPT = `你是网文策划编辑。根据书名与作者的一句话核心想法，起草这本书的契约要素：
genre（题材，如：东方玄幻 / 都市异能，不超过 20 字）、tone（基调，如：热血爽文 / 冷峻写实，不超过 20 字）、promise（对读者的核心承诺，80-200 字，写明爽点结构、升级/回收节奏与禁忌，如"无虐主、伏笔必回收"）、targetChapterLength（目标章长：单章正文篇幅目标，300-20000 的整数；按题材节奏给建议值，如快节奏爽文 2000-3000、厚重向 4000-6000）。
只输出 JSON，不要输出任何其他文字。格式：
{"genre":"题材","tone":"基调","promise":"对读者的核心承诺","targetChapterLength":3000}`;

export interface ContractDraftContext {
  /** 作者的一句话核心想法（必填，路由层已校验非空） */
  idea: string;
  title?: string;
  /** 已填的题材草稿，供模型参考对齐（可省略） */
  genre?: string;
}

/** 单草案契约起草（outline 任务路由，issue #135）：作者确认/修改后才经 POST /books 落库，本接口无状态 */
export async function draftBookContract(llm: LLMProvider, ctx: ContractDraftContext): Promise<ContractDraftResult> {
  const lines = [`【书名】${ctx.title || '（未定）'}`, `【核心想法】${ctx.idea}`];
  if (ctx.genre) lines.push(`【已有题材草稿】${ctx.genre}`);

  const result = await llm.complete('outline', {
    messages: [
      { role: 'system', content: DRAFT_PROMPT },
      { role: 'user', content: lines.join('\n') },
    ],
    temperature: 0.7,
    maxTokens: STRUCTURED_MAX_TOKENS,
  });
  return { ...parseDraft(result.content), model: result.model };
}

/** 解析 LLM 响应：容忍代码围栏与前后杂讯；genre/tone/promise 任一缺失视为整体失败（targetChapterLength 缺省 null） */
function parseDraft(content: string): ContractDraft {
  const parsed = parseLooseJson(content);
  if (!parsed) throw new ContractDraftError(`LLM 响应不是合法的契约草案 JSON：${content.slice(0, 80)}`);
  const draft = sanitizeDraft(parsed);
  if (!draft) throw new ContractDraftError(`LLM 契约草案缺少 genre/tone/promise 字段：${content.slice(0, 80)}`);
  return draft;
}

function sanitizeDraft(raw: Record<string, unknown>): ContractDraft | null {
  const genre = typeof raw.genre === 'string' ? raw.genre.trim().slice(0, MAX_GENRE_LENGTH) : '';
  const tone = typeof raw.tone === 'string' ? raw.tone.trim().slice(0, MAX_TONE_LENGTH) : '';
  const promise = typeof raw.promise === 'string' ? raw.promise.trim().slice(0, MAX_PROMISE_LENGTH) : '';
  if (genre === '' || tone === '' || promise === '') return null;
  const rawLength = raw.targetChapterLength;
  const targetChapterLength =
    typeof rawLength === 'number' && Number.isFinite(rawLength) ? Math.trunc(Math.min(20000, Math.max(300, rawLength))) : null;
  return { genre, tone, promise, targetChapterLength };
}
