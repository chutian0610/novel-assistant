import { describe, expect, it } from 'vitest';
import { parseLooseJson } from '../src/llm/parse';

describe('parseLooseJson 宽容剥壳', () => {
  it('解析干净 JSON 对象', () => {
    expect(parseLooseJson('{"a":1}')).toEqual({ a: 1 });
  });

  it('容忍围栏与前后杂讯，取首 { 到末 } 切片', () => {
    const content = '好的，结果如下：\n```json\n{"outer":{"inner":2}}\n```\n请查收';
    expect(parseLooseJson(content)).toEqual({ outer: { inner: 2 } });
  });

  it('外层括号不平衡时做括号补全修复（真实小模型提前停止的截断形态）', () => {
    const truncated = '{"characterStates":[{"name":"吕尘","category":"injury"},{"name":"李四"}';
    expect(parseLooseJson(truncated)).toEqual({
      characterStates: [{ name: '吕尘', category: 'injury' }, { name: '李四' }],
    });
  });

  it('字符串内部截断时补收尾引号', () => {
    expect(parseLooseJson('{"a":"一段被截断的话')).toEqual({ a: '一段被截断的话' });
  });

  it('值缺失（冒号/键名悬空）无法安全补全，返回 null', () => {
    expect(parseLooseJson('{"a":')).toBeNull();
    expect(parseLooseJson('{"a":"x","b')).toBeNull();
  });

  it('无对象时返回 null', () => {
    expect(parseLooseJson('完全不是 JSON 的回复')).toBeNull();
    expect(parseLooseJson('')).toBeNull();
  });

  it('切片为合法 JSON 数组时返回 null（顶层必须是对象）', () => {
    expect(parseLooseJson('[1,2,3]')).toBeNull();
  });
});
