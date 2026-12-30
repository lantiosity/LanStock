import { spawnSync } from 'node:child_process';
import { webBuildInvocation } from './build-android.mjs';

// 单独构建 Android Web 资源时复用正式构建的环境收敛逻辑：
// 正式模式显式清空 VITE_GIT_API_BASE_* / VITE_LANSTOCK_E2E，避免被环境或 .env* 文件注入联调覆盖。
const invocation = webBuildInvocation({ e2e: process.argv.includes('--e2e') });
const result = spawnSync(invocation.command, invocation.args, {
  ...invocation.options,
  stdio: 'inherit'
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
