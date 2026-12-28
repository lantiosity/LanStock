import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DOTENV_PATH, loadDotEnv } from '../../server/index';

const tempFiles: string[] = [];
function writeEnvFile(content: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lanstock-env-')), '.env');
  fs.writeFileSync(file, content, 'utf8');
  tempFiles.push(file);
  return file;
}

afterEach(() => {
  delete process.env.LANSTOCK_DOTENV_TEST_PORT;
  delete process.env.LANSTOCK_DOTENV_TEST_PRESET;
  for (const file of tempFiles.splice(0)) {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

describe('server/.env 加载', () => {
  it('DOTENV_PATH 指向项目根目录的 .env', () => {
    expect(path.basename(DOTENV_PATH)).toBe('.env');
    expect(fs.existsSync(path.join(path.dirname(DOTENV_PATH), 'package.json'))).toBe(true);
  });

  it('读取 .env 中的变量，同时保留已存在的进程环境变量', () => {
    process.env.LANSTOCK_DOTENV_TEST_PRESET = 'from-shell';
    const file = writeEnvFile('LANSTOCK_DOTENV_TEST_PORT=8799\nLANSTOCK_DOTENV_TEST_PRESET=from-file\n');
    expect(loadDotEnv(file)).toBe(true);
    expect(process.env.LANSTOCK_DOTENV_TEST_PORT).toBe('8799');
    expect(process.env.LANSTOCK_DOTENV_TEST_PRESET).toBe('from-shell');
  });

  it('文件不存在时安全返回 false 且不抛出', () => {
    expect(loadDotEnv(path.join(os.tmpdir(), 'lanstock-no-such-dir', '.env'))).toBe(false);
  });
});
