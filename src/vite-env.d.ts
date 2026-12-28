/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_TARGET?: 'web' | 'electron' | 'android';
  /** 仅联调构建使用：覆盖 Git 平台 API 根地址，生产构建不设置 */
  readonly VITE_GIT_API_BASE_GITHUB?: string;
  readonly VITE_GIT_API_BASE_GITEE?: string;
  readonly VITE_GIT_API_BASE_GITLAB?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
