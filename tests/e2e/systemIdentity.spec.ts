import os from 'node:os';
import { expect, test } from '@playwright/test';
import { replaceControlChars } from '../../shared/control-chars';

function clean(value: string, maxLength: number): string {
  return replaceControlChars(value, ' ', { includeDel: true })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function expectedLocalIdentity() {
  let username: string;
  try {
    username = os.userInfo().username;
  } catch {
    username = '';
  }
  username = username || process.env.USERNAME || process.env.USER || process.env.LOGNAME || '';
  return {
    deviceName: clean(os.hostname(), 40),
    username: clean(username, 30)
  };
}

test('首次启动自动获取本机设备名与系统用户名，手动修改后重载保持不变', async ({ page }) => {
  const expected = expectedLocalIdentity();
  expect(expected.deviceName).toBeTruthy();
  expect(expected.username).toBeTruthy();

  await page.goto('/settings/workspace');
  const deviceInput = page.locator('#set-device');
  const actorInput = page.locator('#set-actor');
  await expect(deviceInput).toHaveValue(expected.deviceName);
  await expect(actorInput).toHaveValue(expected.username);

  await deviceInput.fill('实验室工作站');
  await actorInput.fill('张工');
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect(page.locator('.settings-saved-hint')).toContainText('当前修改已保存');

  await page.reload();
  await expect(page.locator('#set-device')).toHaveValue('实验室工作站');
  await expect(page.locator('#set-actor')).toHaveValue('张工');
});
