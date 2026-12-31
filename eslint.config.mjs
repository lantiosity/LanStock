import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      'dist/**',
      'dist-*/**',
      'dev-dist/**',
      'build/**',
      'release/**',
      'coverage/**',
      'playwright-report/**',
      'test-results/**',
      'cache/**',
      'data/**',
      'research/**',
      'android/**',
      'public/**',
      'third_party/**'
    ]
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true }
      },
      globals: {
        ...globals.browser,
        ...globals.node
      }
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'react-hooks': reactHooks
    },
    rules: {
      // 未使用变量/参数由 tsc 的 noUnusedLocals / noUnusedParameters 统一治理（见 tsconfig.json）。
      'no-unused-vars': 'off',
      // TypeScript 自己负责未定义标识符检查；避免对 DOM/Node 全局类型误报。
      'no-undef': 'off',
      // React Hooks 调用顺序必须是静态可验证的；依赖数组缺失先以 warn 暴露，不阻塞现有代码。
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      // 高价值缺陷规则（其中多数已包含在 eslint:recommended 中，这里显式固定，避免上游调整后静默失效）。
      'no-dupe-keys': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-cond-assign': 'error',
      'valid-typeof': 'error',
      'no-self-assign': 'error',
      'no-sparse-arrays': 'error',
      'no-constant-binary-expression': 'error',
      'no-unsafe-negation': 'error',
      'use-isnan': 'error',
      'no-loss-of-precision': 'error',
      // 少量无需类型信息的 TypeScript 正确性规则。
      '@typescript-eslint/no-duplicate-enum-values': 'error',
      '@typescript-eslint/no-unsafe-declaration-merging': 'error',
      '@typescript-eslint/no-misused-new': 'error'
    }
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser
      }
    },
    rules: {
      'no-unused-vars': 'off'
    }
  },
  {
    // 四条历史豁免规则（no-useless-escape、no-control-regex、no-useless-assignment、
    // no-promise-executor-return）已完成全仓清理并显式恢复为 error；高价值缺陷规则继续保持 error。
    rules: {
      'no-useless-escape': 'error',
      'no-control-regex': 'error',
      'no-useless-assignment': 'error',
      'no-promise-executor-return': 'error',
      'preserve-caught-error': 'error',
      'no-unsafe-finally': 'error'
    }
  }
);
