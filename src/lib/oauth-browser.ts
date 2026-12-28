/**
 * 判断当前是否为手机端授权场景（Android/iOS 独立应用构建，或移动端浏览器）。
 * 手机端自动拉起系统浏览器会遮挡设备码，因此仅展示设备码并等待用户手动打开授权页。
 */
export function isMobileOAuthClient(target: string | undefined, userAgent: string | undefined): boolean {
  if (target === 'android' || target === 'ios') return true;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent ?? '');
}

export function shouldAutoOpenOAuthPage(target: string | undefined, userAgent: string | undefined): boolean {
  return !isMobileOAuthClient(target, userAgent);
}
