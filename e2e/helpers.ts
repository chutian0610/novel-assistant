import { request } from '@playwright/test';

/** 隔离后端的库文件路径（与 playwright.config.ts webServer env 一致，直插夹具用） */
export const E2E_DB_PATH = 'data/e2e.sqlite';

/** 隔离后端（playwright.config 的 webServer 起）的 API 客户端 */
export async function api() {
  return await request.newContext({ baseURL: 'http://localhost:8811' });
}

/** 建一本测试书，返回 id */
export async function createBook(title: string): Promise<number> {
  const ctx = await api();
  const res = await ctx.post('/api/books', { data: { title, genre: '仙侠', tone: '测试', promise: '测试承诺' } });
  const body = await res.json();
  await ctx.dispose();
  return body.id as number;
}

/** 删测试书 */
export async function deleteBook(id: number): Promise<void> {
  const ctx = await api();
  await ctx.delete(`/api/books/${id}`);
  await ctx.dispose();
}
