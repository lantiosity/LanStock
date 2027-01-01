import { useEffect, useRef, useState } from 'react';
import type { GitOAuthProviderId, GitOAuthStatusResponse, GitProviderId } from '@shared/contracts';
import { gitClient } from '@/lib/sync/client';
import { isMobileOAuthClient, shouldAutoOpenOAuthPage } from '@/lib/oauth-browser';
import { openExternalPage } from '@/lib/external-browser';
import { useToast } from '@/context/ToastContext';
import {
  OAUTH_CLIENT_ID_RE,
  isOAuthProvider,
  readStoredOAuthClientId,
  storeOAuthClientId,
  type OAuthFlowState,
  type OAuthGrantInfo
} from './oauth';

export type OAuthAuthenticateResult = { ok: true } | { ok: false; message: string };

type OAuthAuthorizationOptions = {
  provider: GitProviderId;
  /** 使用 OAuth 取得的 token 完成账号验证；结果由父组件统一写入 token/account 状态。 */
  onAuthenticate: (provider: GitOAuthProviderId, token: string) => Promise<OAuthAuthenticateResult>;
  /** 发起授权前清除父级向导错误，避免旧错误与授权流程同时显示。 */
  onStart?: () => void;
};

/**
 * 自包含的 Git OAuth 设备授权流程：运行时能力探测、本机 Client ID、
 * 设备码倒计时、轮询、授权页面打开与复制、失败重试。
 */
export function useOAuthAuthorization({ provider, onAuthenticate, onStart }: OAuthAuthorizationOptions) {
  const toast = useToast();
  const [oauthStatus, setOAuthStatus] = useState<GitOAuthStatusResponse['providers'] | null>(null);
  const [oauthFlow, setOAuthFlow] = useState<OAuthFlowState | null>(null);
  const [oauthGrant, setOAuthGrant] = useState<OAuthGrantInfo | null>(null);
  const [oauthBusy, setOAuthBusy] = useState(false);
  const [oauthError, setOAuthError] = useState('');
  const [runtimeClientId, setRuntimeClientId] = useState(() => readStoredOAuthClientId('github'));
  const [oauthClientIdInput, setOAuthClientIdInput] = useState(() => readStoredOAuthClientId('github'));
  const [oauthNow, setOAuthNow] = useState(() => Date.now());
  const providerRef = useRef(provider);
  providerRef.current = provider;
  /** 每次发起/取消/切换平台都会推进代次，使迟到的启动或轮询响应失效。 */
  const startRunRef = useRef(0);
  const startInFlightRef = useRef(false);

  const mobileOAuthClient = isMobileOAuthClient(
    import.meta.env.VITE_TARGET,
    typeof navigator === 'undefined' ? '' : navigator.userAgent
  );
  const oauthSupported = isOAuthProvider(provider);
  const oauthEnvEnabled = Boolean(oauthStatus?.[provider]?.enabled);
  const oauthCustomizable = oauthStatus?.[provider]?.customizable !== false;
  const oauthCustomActive = Boolean(runtimeClientId) && oauthCustomizable;
  const oauthAvailable = oauthSupported && (oauthEnvEnabled || oauthCustomActive);
  const oauthInstallUrl =
    provider === 'github' && oauthSupported && oauthStatus?.github?.installUrl && !oauthCustomActive
      ? oauthStatus.github.installUrl
      : null;
  const oauthHelpUrl =
    provider === 'github'
      ? 'https://github.com/settings/apps/new'
      : 'https://gitlab.com/-/user_settings/applications';
  const oauthRemaining = oauthFlow ? Math.max(0, Math.ceil((oauthFlow.expiresAt - oauthNow) / 1000)) : 0;

  useEffect(() => {
    let cancelled = false;
    void gitClient
      .oauthStatus()
      .then((res) => {
        if (!cancelled) setOAuthStatus(res.providers);
      })
      .catch(() => {
        // 旧服务端或网络不可用时静默回退到访问令牌登录
        if (!cancelled) setOAuthStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    startRunRef.current += 1;
    startInFlightRef.current = false;
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
    setOAuthBusy(false);
    setOAuthNow(Date.now());
    const stored = readStoredOAuthClientId(provider);
    setRuntimeClientId(stored);
    setOAuthClientIdInput(stored);
  }, [provider]);

  useEffect(() => {
    if (!oauthFlow || oauthFlow.status !== 'waiting') return;
    setOAuthNow(Date.now());
    const id = window.setInterval(() => setOAuthNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [oauthFlow]);

  useEffect(() => {
    const flow = oauthFlow;
    if (!flow || flow.status !== 'waiting') return;
    let cancelled = false;
    let timer: number | undefined;
    let interval = Math.max(1, flow.interval);
    const finishWith = (status: 'error' | 'expired' | 'denied') => {
      if (cancelled || providerRef.current !== flow.provider) return;
      setOAuthFlow((prev) => (prev && prev.deviceCode === flow.deviceCode ? { ...prev, status } : prev));
    };
    const pollOnce = async (): Promise<void> => {
      if (cancelled || providerRef.current !== flow.provider) return;
      if (Date.now() >= flow.expiresAt) {
        finishWith('expired');
        return;
      }
      try {
        const result = await gitClient.oauthPoll(flow.provider, flow.deviceCode, flow.clientId);
        if (cancelled || providerRef.current !== flow.provider) return;
        if (result.status === 'success') {
          const grantedAt = Date.now();
          setOAuthGrant({
            provider: flow.provider,
            clientId: flow.clientId,
            refreshToken: result.refreshToken,
            tokenExpiresAt: result.expiresIn ? grantedAt + result.expiresIn * 1000 : undefined,
            refreshTokenExpiresAt: result.refreshTokenExpiresIn
              ? grantedAt + result.refreshTokenExpiresIn * 1000
              : undefined
          });
          const auth = await onAuthenticate(flow.provider, result.token);
          if (cancelled || providerRef.current !== flow.provider) return;
          if (!auth.ok) {
            setOAuthGrant(null);
            setOAuthError(auth.message);
            finishWith('error');
            return;
          }
          setOAuthFlow(null);
          setOAuthError('');
          return;
        }
        if (result.status === 'expired') {
          finishWith('expired');
          return;
        }
        if (result.status === 'denied') {
          finishWith('denied');
          return;
        }
        if (result.status === 'slow_down') interval = Math.max(interval + 5, result.interval || 0);
        if (Date.now() >= flow.expiresAt) {
          finishWith('expired');
          return;
        }
        if (!cancelled) timer = window.setTimeout(() => void pollOnce(), interval * 1000);
      } catch (err) {
        if (cancelled || providerRef.current !== flow.provider) return;
        setOAuthError(err instanceof Error ? err.message : '查询授权状态失败，请重新发起授权');
        finishWith('error');
      }
    };
    timer = window.setTimeout(() => void pollOnce(), interval * 1000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [oauthFlow, onAuthenticate]);

  const reset = () => {
    startRunRef.current += 1;
    startInFlightRef.current = false;
    setOAuthBusy(false);
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
    setOAuthNow(Date.now());
  };

  const clearGrant = () => setOAuthGrant(null);

  const handleStart = async () => {
    const requestProvider = provider;
    if (!isOAuthProvider(requestProvider)) return;
    if (startInFlightRef.current) return;
    if (!oauthAvailable) {
      setOAuthError('直接登录授权暂不可用，请展开下方“自定义 OAuth Client ID”填写公开的 Client ID，或使用访问令牌登录');
      return;
    }
    const clientId = oauthCustomActive ? runtimeClientId : undefined;
    const runId = ++startRunRef.current;
    startInFlightRef.current = true;
    setOAuthBusy(true);
    setOAuthError('');
    onStart?.();
    setOAuthGrant(null);
    try {
      const started = await gitClient.oauthStart(requestProvider, clientId);
      if (runId !== startRunRef.current || providerRef.current !== requestProvider) return;
      if (started.provider !== requestProvider) throw new Error('授权平台响应不一致，请重新发起授权');
      const flow: OAuthFlowState = {
        ...started,
        provider: requestProvider,
        clientId,
        expiresAt: Date.now() + started.expiresIn * 1000,
        status: 'waiting'
      };
      setOAuthNow(Date.now());
      setOAuthFlow(flow);
      if (shouldAutoOpenOAuthPage(import.meta.env.VITE_TARGET, navigator.userAgent)) {
        try {
          await openExternalPage(started.verificationUriComplete ?? started.verificationUri);
        } catch {
          // 浏览器未能自动打开时，授权面板仍提供可点击的授权页面链接。
        }
      }
    } catch (err) {
      if (runId !== startRunRef.current || providerRef.current !== requestProvider) return;
      setOAuthError(err instanceof Error ? err.message : '发起直接登录授权失败，请稍后重试');
    } finally {
      if (runId === startRunRef.current && providerRef.current === requestProvider) {
        startInFlightRef.current = false;
        setOAuthBusy(false);
      }
    }
  };

  const handleOpenAuthPage = async () => {
    if (!oauthFlow) return;
    try {
      await openExternalPage(oauthFlow.verificationUriComplete ?? oauthFlow.verificationUri);
    } catch {
      setOAuthError('无法打开授权页面，请复制授权页面链接后在浏览器中手动打开');
    }
  };

  const handleCopyCode = async () => {
    if (!oauthFlow) return;
    try {
      await navigator.clipboard.writeText(oauthFlow.userCode);
      toast.success('授权码已复制', oauthFlow.userCode);
    } catch {
      toast.error('复制失败', '请手动选择并复制一次性授权码');
    }
  };

  const handleCancel = () => {
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
  };

  const handleSaveClientId = () => {
    if (!isOAuthProvider(provider)) return;
    const value = oauthClientIdInput.trim();
    if (!OAUTH_CLIENT_ID_RE.test(value)) {
      setOAuthError('OAuth Client ID 格式不正确：应为 8–128 位字母、数字、点、下划线或短横线');
      return;
    }
    storeOAuthClientId(provider, value);
    setRuntimeClientId(value);
    setOAuthClientIdInput(value);
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
  };

  const handleRemoveClientId = () => {
    if (!isOAuthProvider(provider)) return;
    storeOAuthClientId(provider, '');
    setRuntimeClientId('');
    setOAuthClientIdInput('');
    setOAuthFlow(null);
    setOAuthGrant(null);
    setOAuthError('');
  };

  return {
    oauthStatus,
    oauthFlow,
    oauthError,
    oauthBusy,
    oauthClientIdInput,
    setOAuthClientIdInput,
    runtimeClientId,
    oauthSupported,
    oauthCustomizable,
    oauthCustomActive,
    oauthAvailable,
    oauthInstallUrl,
    oauthHelpUrl,
    mobileOAuthClient,
    oauthRemaining,
    grant: oauthGrant,
    clearGrant,
    reset,
    handleStart,
    handleOpenAuthPage,
    handleCopyCode,
    handleCancel,
    handleSaveClientId,
    handleRemoveClientId
  };
}

export type OAuthAuthorization = ReturnType<typeof useOAuthAuthorization>;
