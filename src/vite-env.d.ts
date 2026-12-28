/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_TARGET?: 'web' | 'electron' | 'android';
  /** 仅联调构建使用：覆盖 Git 平台 API 根地址，生产构建不设置 */
  readonly VITE_GIT_API_BASE_GITHUB?: string;
  readonly VITE_GIT_API_BASE_GITEE?: string;
  readonly VITE_GIT_API_BASE_GITLAB?: string;
  /** 可选：Android 构建时预配置的公开 OAuth Client ID（也可在应用内配置） */
  readonly VITE_GITHUB_OAUTH_CLIENT_ID?: string;
  readonly VITE_GITLAB_OAUTH_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
