/** A throwaway KIMI_CODE_HOME with one OpenAI-protocol model, for the test scripts. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function writeFakeHome({ baseUrl = 'http://127.0.0.1:1/v1', apiKey = 'test-token', autoSessionTitle = false } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'kimi-acp-home-'));
  writeFileSync(
    join(homeDir, 'config.toml'),
    [
      'defaultModel = "fake"',
      `autoSessionTitle = ${autoSessionTitle ? 'true' : 'false'}`,
      '',
      '[models.fake]',
      'name = "fake-model"',
      'protocol = "openai"',
      `baseUrl = "${baseUrl}"`,
      `apiKey = "${apiKey}"`,
      // 2.10.1's system prompt is already over 8k tokens; a tiny window would
      // auto-compact before the first turn of every test.
      'maxContextSize = 262144',
      'capabilities = ["image_in"]',
      '',
    ].join('\n'),
    'utf8',
  );
  return homeDir;
}
