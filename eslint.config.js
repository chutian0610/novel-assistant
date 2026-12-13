import pluginVue from 'eslint-plugin-vue';
import tseslint from 'typescript-eslint';

// 复盘守卫（chore/retro-guardrails）：vue-tsc 与 vite 运行时编译之间存在断层——
// 模板结构错（如未闭合标签）typecheck 不报、e2e 跑起来才炸。essential 层只抓
// 结构与真实错误，不做风格判断（风格归两轴 review 的 Standards 轴）。
export default tseslint.config(
  { ignores: ['node_modules/**', 'dist/**', 'web/dist/**', 'playwright-report/**', 'test-results/**', 'data/**'] },
  ...pluginVue.configs['flat/essential'],
  {
    files: ['**/*.ts'],
    languageOptions: { parser: tseslint.parser },
  },
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: { parser: tseslint.parser, sourceType: 'module', extraFileExtensions: ['.vue'] },
    },
  },
);
