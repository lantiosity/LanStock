import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ANDROID_BACK_EVENT,
  ANDROID_BACK_EXIT_EVENT,
  dismissTopLayerOnBack,
  getAndroidBackTarget
} from '@/lib/android-back';

/**
 * 统一处理 Android 硬件返回键：关闭覆盖层 → 返回父级页面 → 首页退出应用。
 * 仅在 Android 独立应用中由原生 backButton 触发；自定义事件同时供自动化测试驱动。
 */
export function AndroidBackHandler() {
  const navigate = useNavigate();
  const location = useLocation();
  const pathRef = useRef(location.pathname);

  useEffect(() => {
    pathRef.current = location.pathname;
  }, [location.pathname]);

  useEffect(() => {
    const handleBack = () => {
      if (dismissTopLayerOnBack()) return;
      const target = getAndroidBackTarget(pathRef.current);
      if (target) {
        navigate(target, { replace: true });
        return;
      }
      window.dispatchEvent(new Event(ANDROID_BACK_EXIT_EVENT));
      if (import.meta.env.VITE_TARGET === 'android') {
        void import('@capacitor/app')
          .then(({ App }) => App.exitApp())
          .catch(() => undefined);
      }
    };
    window.addEventListener(ANDROID_BACK_EVENT, handleBack);
    return () => window.removeEventListener(ANDROID_BACK_EVENT, handleBack);
  }, [navigate]);

  return null;
}
