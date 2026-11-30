import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { displayTitle, isPublishableTitle } from '../src/session';
import { firstTypedPrompt } from '../src/replay';
import {
  clipAssistantExcerpt,
  composeTitleInput,
  fallbackTitle,
  generateTitle,
  isManagedTitleModel,
  MAX_ASSISTANT_CONTEXT_CHARS,
  MAX_PREPROCESS_CHARS,
  MAX_TITLE_CHARS,
  parseTitleSettings,
  preprocessPrompt,
  readTitleSettings,
  resolveTitleConfig,
  resolveTitleModel,
  sanitizeTitle,
  truncateUtf8,
  withTitleLock,
} from '../src/title';

describe('parseTitleSettings', () => {
  it('reads the adapter title table and ignores everything else', () => {
    const settings = parseTitleSettings(
      [
        'autoSessionTitle = false',
        '',
        '[title]',
        'enabled = true # the explicit table wins',
        'model = "deepseek/deepseek-chat"',
        'max_input_bytes = 500',
        'max_output_tokens = 24',
        'timeout_secs = 4.5',
        '',
        '[other]',
        'enabled = false',
        'model = "ignored"',
      ].join('\n'),
    );
    expect(settings).toEqual({
      enabled: true,
      model: 'deepseek/deepseek-chat',
      maxInputBytes: 500,
      maxOutputTokens: 24,
      timeoutMs: 4_500,
    });
  });

  it('keeps defaults for malformed values', () => {
    const settings = parseTitleSettings(
      ['[title]', 'enabled = maybe', 'max_input_bytes = -1', 'max_output_tokens = 0', 'timeout_secs = 0'].join('\n'),
    );
    expect(settings).toEqual({});
  });

  it('reads a title table from a file, and tolerates a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kimi-title-'));
    try {
      const path = join(dir, 'config.toml');
      writeFileSync(path, '[title]\nenabled = false\nmodel = "cheap"\n', 'utf8');
      expect(readTitleSettings(path)).toEqual({ enabled: false, model: 'cheap' });
      expect(readTitleSettings(join(dir, 'missing.toml'))).toEqual({});
      expect(readTitleSettings(undefined)).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveTitleConfig', () => {
  it('enables automatic titles by default and follows autoSessionTitle off', () => {
    expect(resolveTitleConfig({} as never, {}).enabled).toBe(true);
    expect(resolveTitleConfig({ autoSessionTitle: false } as never, {}).enabled).toBe(false);
    expect(resolveTitleConfig({ autoSessionTitle: false } as never, { enabled: true }).enabled).toBe(true);
  });

  it('applies the engineering defaults', () => {
    expect(resolveTitleConfig({} as never, {})).toEqual({
      enabled: true,
      maxInputBytes: 800,
      // A ceiling, not a spend: 32 left reasoning models with an empty answer.
      maxOutputTokens: 512,
      timeoutMs: 15_000,
    });
  });
});

describe('preprocessPrompt', () => {
  it('drops injected reminders and collapses whitespace', () => {
    expect(
      preprocessPrompt(
        '<system-reminder>today is Monday</system-reminder>\n\n  fix\n\n\n the   parser  ',
      ),
    ).toBe('fix\n\n the parser');
  });

  it('keeps the head, which is where the task usually is', () => {
    const prompt = `${'x'.repeat(2_000)}TAIL`;
    expect(preprocessPrompt(prompt).startsWith('xxxx')).toBe(true);
  });

  it('bounds a huge paste instead of walking all of it', () => {
    const prompt = 'x'.repeat(MAX_PREPROCESS_CHARS * 4);
    expect(preprocessPrompt(prompt).length).toBeLessThanOrEqual(MAX_PREPROCESS_CHARS);
  });
});

describe('truncateUtf8', () => {
  it('cuts ASCII at the byte budget', () => {
    expect(truncateUtf8('abcdefghij', 4)).toBe('abcd');
    expect(truncateUtf8('abc', 4)).toBe('abc');
  });

  it('never splits a multi-byte character', () => {
    expect(truncateUtf8('中中', 4)).toBe('中');
    expect(truncateUtf8('中中', 2)).toBe('');
    expect(truncateUtf8('😀x', 2)).toBe('');
    expect(truncateUtf8('😀x', 4)).toBe('😀');
    for (const bytes of [1, 2, 3, 4, 5, 6, 7]) {
      expect(truncateUtf8('中文标题', bytes)).not.toContain('\uFFFD');
    }
  });

  it('keeps a whole string that fits', () => {
    expect(truncateUtf8('把 SQL 查询优化一下', 800)).toBe('把 SQL 查询优化一下');
  });
});

describe('fallbackTitle', () => {
  it('takes the first meaningful line without markdown noise', () => {
    expect(fallbackTitle('## Fix the parser\n\nmore text')).toBe('Fix the parser');
    expect(fallbackTitle("'quoted title'")).toBe('quoted title');
    expect(fallbackTitle('- **Add Docker support**')).toBe('Add Docker support');
    expect(fallbackTitle('   \n\n')).toBeUndefined();
  });

  it('skips a leading code block instead of titling the code', () => {
    expect(fallbackTitle('```ts\nconst x = 1;\n```\nAdd Docker support')).toBe('Add Docker support');
  });

  it('drops an unterminated code fence with the code that follows it', () => {
    expect(fallbackTitle('Add Docker support\n```ts\nconst x = 1;')).toBe('Add Docker support');
    // Nothing but code: no fallback at all, not a title of "ts".
    expect(fallbackTitle('```ts\nconst x = 1;')).toBeUndefined();
  });

  it('keeps a sharp in a technical name', () => {
    expect(fallbackTitle('# C# parser bug')).toBe('C# parser bug');
  });

  it('strips a polite prefix and a dangling connector', () => {
    expect(fallbackTitle('Please fix the parser bug for')).toBe('Fix the parser bug');
    expect(fallbackTitle('请帮我修复 JWT 解析器崩溃')).toBe('修复 JWT 解析器崩溃');
  });

  it('uses the first clause of a sentence that would not fit', () => {
    expect(
      fallbackTitle('修复 Redis 分布式锁，要求支持自动续期、超时释放和可重入，并补充监控指标'),
    ).toBe('修复 Redis 分布式锁');
    // A line that already fits is not cut.
    expect(fallbackTitle('Fix the parser, then the linter')).toBe('Fix the parser, then the linter');
  });

  it('fits a long line at a word boundary instead of cutting a word', () => {
    const title = fallbackTitle('Implement WebSocket reconnection with exponential backoff');
    expect(title).toBe('Implement WebSocket reconnection');
    expect([...(title ?? '')].length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
  });

  it('refuses a fallback it cannot shorten without cutting a word', () => {
    expect(fallbackTitle('x'.repeat(200))).toBeUndefined();
    expect(fallbackTitle('中'.repeat(200))).toBeUndefined();
  });
});

describe('assistant context', () => {
  it('labels the first prompt and the assistant excerpt', () => {
    expect(composeTitleInput('fix the parser', 'The parser is fixed.')).toBe(
      'user: fix the parser\nassistant: The parser is fixed.',
    );
    expect(composeTitleInput('fix the parser', undefined)).toBe('fix the parser');
  });

  it('keeps both ends of a long answer within 300 characters', () => {
    const excerpt = clipAssistantExcerpt(`${'a'.repeat(500)}ENDING`);
    expect(excerpt).toBeDefined();
    expect([...(excerpt ?? '')].length).toBe(MAX_ASSISTANT_CONTEXT_CHARS);
    expect(excerpt?.startsWith('aaa')).toBe(true);
    expect(excerpt?.endsWith('ENDING')).toBe(true);
    expect(excerpt).toContain('…');
  });

  it('has no excerpt for a blank answer', () => {
    expect(clipAssistantExcerpt('   \n ')).toBeUndefined();
  });
});

describe('sanitizeTitle', () => {
  it('keeps only the first line and strips quotes and a title label', () => {
    expect(sanitizeTitle('Title: "Fix the parser."\nmore notes')).toBe('Fix the parser');
    expect(sanitizeTitle('Session title - Fix the parser')).toBe('Fix the parser');
    expect(sanitizeTitle('Title：修复解析器')).toBe('修复解析器');
  });

  it('does not read a hyphenated word as a label', () => {
    expect(sanitizeTitle('Title-case the headers')).toBe('Title-case the headers');
  });

  it("strips a trailing period in either script and markdown decoration", () => {
    expect(sanitizeTitle('实现 WebSocket 自动重连。')).toBe('实现 WebSocket 自动重连');
    expect(sanitizeTitle('**Add Docker support**')).toBe('Add Docker support');
    expect(sanitizeTitle('Use `Redis` for the **lock**')).toBe('Use Redis for the lock');
  });

  it('drops a dangling connector instead of returning a fragment', () => {
    expect(sanitizeTitle('Fix the parser bug for')).toBe('Fix the parser bug');
    expect(sanitizeTitle('Support Node and')).toBe('Support Node');
    // A phrasal verb keeps its particle.
    expect(sanitizeTitle('Log in')).toBe('Log in');
  });

  it('strips leading politeness without eating real prefixes', () => {
    expect(sanitizeTitle('Please, add Docker support')).toBe('Add Docker support');
    expect(sanitizeTitle('Help me fix the parser')).toBe('Fix the parser');
    expect(sanitizeTitle('请帮我修复 JWT 解析器崩溃')).toBe('修复 JWT 解析器崩溃');
    expect(sanitizeTitle('请问 WebSocket 重连怎么做')).toBe('WebSocket 重连怎么做');
    // `请求` is "request", not the polite `请`; `Help menu` is a feature.
    expect(sanitizeTitle('请求重试机制')).toBe('请求重试机制');
    expect(sanitizeTitle('Help menu rewrite')).toBe('Help menu rewrite');
    expect(sanitizeTitle('麻烦的构建脚本')).toBe('麻烦的构建脚本');
  });

  it('cuts a long answer at a clause or word boundary, never mid-word', () => {
    expect(
      sanitizeTitle('修复 Redis 分布式锁，要求支持自动续期和超时释放以及可重入和监控告警以及审计日志'),
    ).toBe('修复 Redis 分布式锁');
    expect(sanitizeTitle('Implement WebSocket reconnection with exponential backoff')).toBe(
      'Implement WebSocket reconnection',
    );
    expect(sanitizeTitle('Implement Redis lock: renewal, timeout and monitoring')).toBe(
      'Implement Redis lock',
    );
  });

  it('rejects a title that would only fit by cutting a word', () => {
    expect(sanitizeTitle('中'.repeat(40))).toBeUndefined();
    expect(sanitizeTitle('x'.repeat(40))).toBeUndefined();
  });

  it('rejects generic non-answers', () => {
    expect(sanitizeTitle('Untitled')).toBeUndefined();
    expect(sanitizeTitle('session title')).toBeUndefined();
    expect(sanitizeTitle('   \n  ')).toBeUndefined();
  });

  it('never splits a surrogate pair when shortening', () => {
    const title = sanitizeTitle(`${'😀 '.repeat(40)}fix`);
    expect(title).toBeDefined();
    expect(title).not.toContain('\uFFFD');
    expect([...(title ?? '')].length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
  });
});

interface FakeRequest {
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

interface FakeProvider {
  readonly baseUrl: string;
  readonly requests: FakeRequest[];
  close: () => Promise<void>;
}

async function fakeProvider(
  handler: (request: FakeRequest, response: ServerResponse) => void,
): Promise<FakeProvider> {
  const requests: FakeRequest[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const captured: FakeRequest = {
        url: request.url ?? '',
        headers: request.headers,
        body,
      };
      requests.push(captured);
      handler(captured, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function configFor(baseUrl: string, extra: Record<string, unknown> = {}): never {
  return {
    providers: { p: { type: 'openai', baseUrl, apiKey: 'sk-test' } },
    models: { m: { provider: 'p', model: 'real-model' } },
    defaultModel: 'm',
    ...extra,
  } as never;
}

function answer(response: ServerResponse, content: string): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content } }],
    }),
  );
}

describe('firstTypedPrompt', () => {
  const user = (text: string, origin?: { kind: string }) => ({
    role: 'user',
    content: [{ type: 'text', text }],
    ...(origin === undefined ? {} : { origin }),
  });

  it('returns the first prompt the user typed, skipping injected context', () => {
    expect(
      firstTypedPrompt([
        user('<system-reminder>today is Monday</system-reminder>'),
        user('continue the goal', { kind: 'task' }),
        user('  fix\n the parser  '),
        user('now the linter'),
      ]),
    ).toBe('fix\n the parser');
  });

  it('has nothing for empty or imageless history', () => {
    expect(firstTypedPrompt([])).toBeUndefined();
    expect(firstTypedPrompt([{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }])).toBeUndefined();
    expect(firstTypedPrompt([user('<system-reminder>only context</system-reminder>')])).toBeUndefined();
  });
});

describe('isManagedTitleModel', () => {
  const managed = (extra: Record<string, unknown>) =>
    ({
      providers: { kimi: { type: 'kimi', baseUrl: 'https://api.kimi.com/v1', oauth: { storage: 'file', key: 'k' }, ...extra } },
      models: { a: { provider: 'kimi', model: 'm-a' } },
      defaultModel: 'a',
    }) as never;

  it('is true for the OAuth provider with no direct key', () => {
    expect(isManagedTitleModel(managed({}), 'a')).toBe(true);
  });

  it('is false once a direct key exists, or for an ordinary provider', () => {
    expect(isManagedTitleModel(managed({ apiKey: 'sk-direct' }), 'a')).toBe(false);
    const plain = {
      providers: { p: { type: 'openai', baseUrl: 'https://x/v1' } },
      models: { a: { provider: 'p', model: 'm-a' } },
      defaultModel: 'a',
    } as never;
    expect(isManagedTitleModel(plain, 'a')).toBe(false);
  });

  it('is false when the session model itself cannot be resolved', () => {
    expect(isManagedTitleModel(managed({}), 'removed-model')).toBe(false);
  });

  it('recognizes the managed provider by id when the oauth ref is absent', () => {
    const config = {
      providers: {
        'managed:kimi-code': { type: 'kimi', baseUrl: 'https://api.kimi.com/v1' },
      },
      models: { a: { provider: 'managed:kimi-code', model: 'm-a' } },
      defaultModel: 'a',
    } as never;
    expect(isManagedTitleModel(config, 'a')).toBe(true);
  });
});

describe('generateTitle', () => {
  it('asks the session model once, with a short prompt and a small output budget', async () => {
    const provider = await fakeProvider((_request, response) => answer(response, '"Fix parser bug."'));
    try {
      const title = await generateTitle({
        config: configFor(provider.baseUrl),
        settings: {},
        sessionModel: 'm',
        prompt: 'please fix the parser bug',
      });
      expect(title).toBe('Fix parser bug');
      expect(provider.requests).toHaveLength(1);
      const request = provider.requests[0]!;
      expect(request.url).toBe('/v1/chat/completions');
      expect(request.headers['authorization']).toBe('Bearer sk-test');
      const body = JSON.parse(request.body) as {
        model: string;
        stream: boolean;
        max_tokens: number;
        temperature: number;
        tools?: unknown;
        messages: { role: string; content: string }[];
      };
      expect(body.model).toBe('real-model');
      expect(body.stream).toBe(false);
      expect(body.max_tokens).toBe(512);
      expect(body.temperature).toBe(0.2);
      expect(body.tools).toBeUndefined();
      expect(body.messages[0]?.role).toBe('system');
      expect(body.messages[0]?.content).toContain('short, complete');
      expect(body.messages[0]?.content).toContain('action and its object');
      expect(body.messages[0]?.content).toContain('28 characters');
      expect(body.messages[0]?.content).toContain('never exceed 36');
      expect(body.messages[0]?.content).toContain('Examples:');
      expect(body.messages[0]?.content).toContain('fix the flaky retry test');
      expect(body.messages[1]).toEqual({ role: 'user', content: 'please fix the parser bug' });
    } finally {
      await provider.close();
    }
  });

  it('carries the first prompt plus a bounded assistant excerpt', async () => {
    const provider = await fakeProvider((_request, response) => answer(response, 'Parser Bug Fix'));
    try {
      const longAnswer = `${'detail '.repeat(100)}DONE`;
      await generateTitle({
        config: configFor(provider.baseUrl),
        settings: {},
        sessionModel: 'm',
        prompt: 'please fix the parser bug',
        assistant: longAnswer,
      });
      const body = JSON.parse(provider.requests[0]!.body) as { messages: { content: string }[] };
      const sent = body.messages[1]?.content ?? '';
      expect(sent.startsWith('user: please fix the parser bug\nassistant: ')).toBe(true);
      const excerpt = sent.slice(sent.indexOf('assistant: ') + 'assistant: '.length);
      expect([...excerpt].length).toBeLessThanOrEqual(MAX_ASSISTANT_CONTEXT_CHARS);
      expect(excerpt.endsWith('DONE')).toBe(true);
    } finally {
      await provider.close();
    }
  });

  it('spends at most 800 bytes on the first prompt, keeping its head', async () => {
    const provider = await fakeProvider((_request, response) => answer(response, 'A title'));
    try {
      const prompt = `HEAD ${'x'.repeat(2_000)} TAIL`;
      await generateTitle({
        config: configFor(provider.baseUrl),
        settings: {},
        sessionModel: 'm',
        prompt,
      });
      const body = JSON.parse(provider.requests[0]!.body) as { messages: { content: string }[] };
      const sent = body.messages[1]?.content ?? '';
      expect(Buffer.byteLength(sent, 'utf8')).toBeLessThanOrEqual(800);
      expect(sent.startsWith('HEAD')).toBe(true);
      expect(sent.includes('TAIL')).toBe(false);
    } finally {
      await provider.close();
    }
  });

  it('does not retry a failed request', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'nope' } }));
    });
    try {
      const title = await generateTitle({
        config: configFor(provider.baseUrl),
        settings: {},
        sessionModel: 'm',
        prompt: 'fix the parser',
      });
      expect(title).toBeUndefined();
      expect(provider.requests).toHaveLength(1);
    } finally {
      await provider.close();
    }
  });

  it('gives up at the timeout instead of holding the turn', async () => {
    const provider = await fakeProvider(() => undefined);
    try {
      const title = await generateTitle({
        config: configFor(provider.baseUrl),
        settings: { timeoutMs: 30 },
        sessionModel: 'm',
        prompt: 'fix the parser',
      });
      expect(title).toBeUndefined();
    } finally {
      await provider.close();
    }
  });

  it('honours a dedicated title model alias', async () => {
    const cheap = await fakeProvider((_request, response) => answer(response, 'Cheap Title'));
    try {
      const config = {
        providers: {
          main: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'x' },
          cheap: { type: 'openai', baseUrl: cheap.baseUrl, apiKey: 'y' },
        },
        models: {
          session: { provider: 'main', model: 'session-model' },
          titler: { provider: 'cheap', model: 'cheap-model' },
        },
        defaultModel: 'session',
      } as never;
      const title = await generateTitle({
        config,
        settings: { model: 'titler', maxOutputTokens: 24 },
        sessionModel: 'session',
        prompt: 'fix the parser',
      });
      expect(title).toBe('Cheap Title');
      const body = JSON.parse(cheap.requests[0]!.body) as { model: string; max_tokens: number };
      expect(body.model).toBe('cheap-model');
      expect(body.max_tokens).toBe(24);
    } finally {
      await cheap.close();
    }
  });

  it('falls back to the session model when an unknown title alias is configured', async () => {
    const provider = await fakeProvider((_request, response) => answer(response, 'Session Model Title'));
    try {
      const title = await generateTitle({
        config: configFor(provider.baseUrl),
        settings: { model: 'does-not-exist' },
        sessionModel: 'm',
        prompt: 'fix the parser',
      });
      expect(title).toBe('Session Model Title');
      const body = JSON.parse(provider.requests[0]!.body) as { model: string };
      expect(body.model).toBe('real-model');
    } finally {
      await provider.close();
    }
  });

  it('does nothing when automatic titles are off, unless forced', async () => {
    const provider = await fakeProvider((_request, response) => answer(response, 'Generated'));
    try {
      const config = configFor(provider.baseUrl, { autoSessionTitle: false });
      expect(
        await generateTitle({ config, settings: {}, sessionModel: 'm', prompt: 'fix the parser' }),
      ).toBeUndefined();
      expect(provider.requests).toHaveLength(0);
      expect(
        await generateTitle({
          config,
          settings: {},
          sessionModel: 'm',
          prompt: 'fix the parser',
          force: true,
        }),
      ).toBe('Generated');
      expect(provider.requests).toHaveLength(1);
    } finally {
      await provider.close();
    }
  });

  it('asks an anthropic-shaped provider with its own protocol', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ content: [{ type: 'text', text: 'Anthropic Title' }] }));
    });
    try {
      const config = {
        providers: { p: { type: 'anthropic', baseUrl: provider.baseUrl, apiKey: 'k' } },
        models: { a: { provider: 'p', model: 'claude-test' } },
        defaultModel: 'a',
      } as never;
      const title = await generateTitle({
        config,
        settings: {},
        sessionModel: 'a',
        prompt: 'fix the parser',
      });
      expect(title).toBe('Anthropic Title');
      expect(provider.requests).toHaveLength(1);
      const request = provider.requests[0]!;
      expect(request.url).toBe('/v1/messages');
      expect(request.headers['x-api-key']).toBe('k');
      expect(request.headers['anthropic-version']).toBe('2023-06-01');
      const body = JSON.parse(request.body) as {
        model: string;
        max_tokens: number;
        system: string;
        messages: { role: string; content: string }[];
      };
      expect(body.model).toBe('claude-test');
      expect(body.max_tokens).toBe(512);
      expect(body.system).toContain('session title');
      expect(body.messages).toEqual([{ role: 'user', content: 'fix the parser' }]);
    } finally {
      await provider.close();
    }
  });

  it('asks an OpenAI Responses provider with its own shape', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ output_text: 'Responses Title' }));
    });
    try {
      const config = {
        providers: { p: { type: 'openai_responses', baseUrl: provider.baseUrl, apiKey: 'k' } },
        models: { a: { provider: 'p', model: 'gpt-test' } },
        defaultModel: 'a',
      } as never;
      const title = await generateTitle({
        config,
        settings: {},
        sessionModel: 'a',
        prompt: 'fix the parser',
      });
      expect(title).toBe('Responses Title');
      const request = provider.requests[0]!;
      expect(request.url).toBe('/v1/responses');
      expect(request.headers['authorization']).toBe('Bearer k');
      const body = JSON.parse(request.body) as Record<string, unknown>;
      expect(body['model']).toBe('gpt-test');
      expect(body['input']).toBe('fix the parser');
      expect(body['max_output_tokens']).toBe(512);
      expect(body['instructions']).toContain('session title');
      // No chat-completions vocabulary leaks into the Responses shape.
      expect(body['messages']).toBeUndefined();
      expect(body['max_tokens']).toBeUndefined();
    } finally {
      await provider.close();
    }
  });

  it('routes the managed OAuth model through the engine generator, once', async () => {
    const calls: string[] = [];
    const config = {
      providers: { kimi: { type: 'kimi', baseUrl: 'https://api.kimi.com/v1', oauth: { storage: 'file', key: 'k' } } },
      models: { a: { provider: 'kimi', model: 'kimi-managed' } },
      defaultModel: 'a',
    } as never;
    const managed = async () => {
      calls.push('engine');
      return 'Title: "Managed Title."';
    };
    const title = await generateTitle({ config, settings: {}, sessionModel: 'a', prompt: 'fix the parser', managed });
    expect(title).toBe('Managed Title');
    expect(calls).toEqual(['engine']);
    // A failed engine generation is a failure, not a second attempt.
    await expect(
      generateTitle({
        config,
        settings: {},
        sessionModel: 'a',
        prompt: 'fix the parser',
        managed: async () => {
          calls.push('engine');
          throw new Error('provider_unavailable');
        },
      }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(['engine', 'engine']);
  });

  it('asks the engine for first_turn only when assistant context exists', async () => {
    const config = {
      providers: { kimi: { type: 'kimi', baseUrl: 'https://api.kimi.com/v1', oauth: { storage: 'file', key: 'k' } } },
      models: { a: { provider: 'kimi', model: 'kimi-managed' } },
      defaultModel: 'a',
    } as never;
    const seen: Array<[boolean, boolean]> = [];
    const managed = async (force: boolean, withAssistant: boolean) => {
      seen.push([force, withAssistant]);
      return 'Engine Title';
    };
    await generateTitle({ config, settings: {}, sessionModel: 'a', prompt: 'fix the parser', managed });
    await generateTitle({
      config,
      settings: {},
      sessionModel: 'a',
      prompt: 'fix the parser',
      assistant: 'the parser is fixed',
      managed,
    });
    expect(seen).toEqual([
      [false, false],
      [false, true],
    ]);
  });

  it('passes force to the engine only for an explicit request', async () => {
    const config = {
      providers: { kimi: { type: 'kimi', baseUrl: 'https://api.kimi.com/v1', oauth: { storage: 'file', key: 'k' } } },
      models: { a: { provider: 'kimi', model: 'kimi-managed' } },
      defaultModel: 'a',
    } as never;
    const seen: boolean[] = [];
    const managed = async (force: boolean) => {
      seen.push(force);
      return 'Engine Title';
    };
    await generateTitle({ config, settings: {}, sessionModel: 'a', prompt: 'fix the parser', managed });
    await generateTitle({
      config,
      settings: {},
      sessionModel: 'a',
      prompt: 'fix the parser',
      force: true,
      managed,
    });
    expect(seen).toEqual([false, true]);
  });

  it('replaces an engine title that fails sanitization with the fallback', async () => {
    const config = {
      providers: { kimi: { type: 'kimi', baseUrl: 'https://api.kimi.com/v1', oauth: { storage: 'file', key: 'k' } } },
      models: { a: { provider: 'kimi', model: 'kimi-managed' } },
      defaultModel: 'a',
    } as never;
    // The engine already applied "Untitled"; the adapter must not leave it.
    const title = await generateTitle({
      config,
      settings: {},
      sessionModel: 'a',
      prompt: 'fix the parser',
      fallback: 'Fix the parser',
      managed: async () => 'Untitled',
    });
    expect(title).toBe('Fix the parser');
    // With no fallback there is nothing better to write.
    await expect(
      generateTitle({
        config,
        settings: {},
        sessionModel: 'a',
        prompt: 'fix the parser',
        managed: async () => 'Untitled',
      }),
    ).resolves.toBeUndefined();
  });

  it('never uses the engine generator for a model with a direct endpoint', async () => {
    const provider = await fakeProvider((_request, response) => answer(response, 'Direct Title'));
    try {
      const managed = vi.fn(async () => 'Engine Title');
      const title = await generateTitle({
        config: configFor(provider.baseUrl),
        settings: {},
        sessionModel: 'm',
        prompt: 'fix the parser',
        managed,
      });
      expect(title).toBe('Direct Title');
      expect(managed).not.toHaveBeenCalled();
    } finally {
      await provider.close();
    }
  });

  it('does not use the engine generator when the model cannot be resolved at all', async () => {
    const managed = vi.fn(async () => 'Engine Title');
    const config = { providers: {}, models: { x: { name: 'm' } }, defaultModel: 'x' } as never;
    await expect(
      generateTitle({ config, settings: {}, sessionModel: 'x', prompt: 'fix the parser', managed }),
    ).resolves.toBeUndefined();
    expect(managed).not.toHaveBeenCalled();
  });
});

describe('resolveTitleModel', () => {
  it('resolves a model that names a provider entry', () => {
    const config = {
      providers: { p: { type: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-key' } },
      models: { 'p/model': { provider: 'p', model: 'real-model' } },
      defaultModel: 'p/model',
    } as never;
    expect(resolveTitleModel(config, undefined)).toEqual({
      apiType: 'openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-key',
      model: 'real-model',
    });
  });

  it('falls back to an inline model endpoint', () => {
    const config = {
      providers: {},
      models: {
        fake: { protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 't', name: 'fake-model' },
      },
      defaultModel: 'fake',
    } as never;
    expect(resolveTitleModel(config, 'fake')).toMatchObject({
      apiType: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 't',
      model: 'fake-model',
    });
  });

  it('uses the session model alias when it is known', () => {
    const config = {
      providers: { p: { type: 'openai_responses', baseUrl: 'https://x/v1' } },
      models: {
        a: { provider: 'p', model: 'm-a' },
        b: { provider: 'p', model: 'm-b' },
      },
      defaultModel: 'a',
    } as never;
    expect(resolveTitleModel(config, 'b')).toMatchObject({ model: 'm-b', apiType: 'openai_responses' });
  });

  it('prefers the configured title alias when it exists', () => {
    const config = {
      providers: { p: { type: 'openai', baseUrl: 'https://x/v1' } },
      models: {
        a: { provider: 'p', model: 'm-a' },
        b: { provider: 'p', model: 'm-b' },
      },
      defaultModel: 'a',
    } as never;
    expect(resolveTitleModel(config, 'a', 'b')).toMatchObject({ model: 'm-b' });
  });

  it('does not silently switch to another model when the session model is unknown', () => {
    const config = {
      providers: { p: { type: 'openai', baseUrl: 'https://x/v1', apiKey: 'k' } },
      models: { a: { provider: 'p', model: 'm-a' } },
      defaultModel: 'a',
    } as never;
    expect(resolveTitleModel(config, 'removed-model')).toBeUndefined();
  });

  it('does not call a managed OAuth provider without a direct key', () => {
    const config = {
      providers: { p: { type: 'kimi', baseUrl: 'https://api.example.com/v1', oauth: { storage: 'file', key: 'k' } } },
      models: { a: { provider: 'p', model: 'm-a' } },
      defaultModel: 'a',
    } as never;
    expect(resolveTitleModel(config, 'a')).toBeUndefined();
  });

  it('returns undefined without an endpoint', () => {
    const config = { providers: {}, models: { x: { name: 'm' } }, defaultModel: 'x' } as never;
    expect(resolveTitleModel(config, undefined)).toBeUndefined();
  });
});

describe('displayTitle', () => {
  it('trusts the kind a live or restored session carries', () => {
    expect(displayTitle({ title: '构建脚本工具链', titleKind: 'custom' })).toBe('构建脚本工具链');
    expect(displayTitle({ title: '构建脚本工具链', titleKind: 'generated' })).toBe('构建脚本工具链');
    expect(displayTitle({ title: '帮我看看构建脚本', titleKind: 'replaceable' })).toBeUndefined();
  });

  it('tells a listed placeholder by being exactly the first 200 characters of the prompt', () => {
    const prompt = 'x'.repeat(250);
    expect(displayTitle({ title: prompt.slice(0, 200), lastPrompt: prompt })).toBeUndefined();
    expect(displayTitle({ title: '构建脚本工具链', lastPrompt: '帮我看看这个仓库的构建脚本' })).toBe('构建脚本工具链');
  });

  it('does not mistake a generated title that merely starts like the prompt', () => {
    // A short prompt whose title starts with the same words is a real title.
    expect(displayTitle({ title: '测试', lastPrompt: '测试一下登录流程' })).toBe('测试');
  });

  it('has nothing to show for an untitled session', () => {
    expect(displayTitle(undefined)).toBeUndefined();
    expect(displayTitle({ title: '   ' })).toBeUndefined();
    expect(displayTitle({})).toBeUndefined();
  });
});

describe('withTitleLock', () => {
  it('gives up on a rename the engine never answers, and frees the lock', async () => {
    const holder = { titleLock: Promise.resolve() };
    const started = Date.now();
    await expect(
      withTitleLock(holder, () => new Promise<never>(() => undefined), 20),
    ).rejects.toThrow(/session rename timed out/);
    expect(Date.now() - started).toBeLessThan(500);
    // The next rename is not stuck behind the abandoned one.
    await expect(withTitleLock(holder, async () => 'later', 20)).resolves.toBe('later');
  });

  it('gives up on a lock whose holder never releases it', async () => {
    const holder = { titleLock: new Promise<void>(() => undefined) };
    await expect(withTitleLock(holder, async () => 'x', 20)).rejects.toThrow(/title lock timed out/);
  });
});

describe('isPublishableTitle', () => {
  it('drops the engine placeholder, which is just the first prompt', () => {
    // The engine names an untitled session after its first message so its own
    // list is never empty; a client that showed it would name the thread that.
    expect(isPublishableTitle({ lastPrompt: '帮我看看这个仓库', isCustomTitle: false }, '帮我看看这个仓库')).toBe(false);
  });

  it('keeps a custom title, which is what the adapter rename and /title set', () => {
    expect(isPublishableTitle({ title: '仓库构建脚本工具链', isCustomTitle: true }, '仓库构建脚本工具链')).toBe(true);
  });

  it('keeps a generated title that carries no prompt patch', () => {
    expect(isPublishableTitle(undefined, '仓库构建脚本工具链')).toBe(true);
  });

  it('ignores an update without a title', () => {
    expect(isPublishableTitle({ lastPrompt: 'hi' }, undefined)).toBe(false);
    expect(isPublishableTitle(undefined, '   ')).toBe(false);
  });
});
