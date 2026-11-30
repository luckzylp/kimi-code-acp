/**
 * Session titles for clients that show them (Zed's thread name, AIR's session
 * index).
 *
 * A title is cheap on purpose: one short completion per session, generated
 * from the first user prompt while the main agent runs, and then frozen. No
 * agent session, no tools, no digest of the conversation, no second attempt.
 * The fallback title is derived locally and shown immediately, so a client
 * never waits for the model to name a thread and a provider failure leaves a
 * readable title behind instead of "Untitled".
 *
 * The engine's own `generateSessionTitle` answers only for the managed Kimi
 * Code OAuth provider (`provider_unavailable` for a custom endpoint), so a
 * direct request to the configured model is the normal route. The two are
 * complementary: a managed-OAuth model cannot be called directly (its token
 * lives in the engine's session), so for that one model the engine's generator
 * is the transport — still a single completion on the session's own model.
 *
 * Configuration lives in an adapter-only `[title]` table in config.toml. The
 * engine ignores unknown top-level tables, and the adapter reads the same file
 * directly (the v2 engine does not expose `KimiConfig.raw`). These budget keys
 * describe the direct request; the managed path uses the engine's own excerpt
 * (up to three user prompts, 1000 characters) and its 200-character title cap,
 * after which the adapter still applies `sanitizeTitle`.
 *
 * ```toml
 * [title]
 * enabled = true                   # default: follows auto_session_title
 * model = "deepseek/deepseek-chat" # optional model alias; default: session model
 * max_input_bytes = 800
 * max_output_tokens = 512          # a ceiling, not a spend: see TITLE_DEFAULTS
 * timeout_secs = 15
 * ```
 */
import { readFileSync } from 'node:fs';

import type { KimiConfig } from '@moonshot-ai/kimi-code-sdk';

import { log } from './log';
import { stripInjectedMarkers } from './replay';

/** Longest title kept, in characters (code points), generated or fallback. */
export const MAX_TITLE_CHARS = 36;

/** The soft target the prompt asks for; the hard cap above still applies. */
export const PREFERRED_TITLE_CHARS = 28;

/**
 * Engineering defaults: one cheap completion.
 *
 * `maxOutputTokens` is a ceiling, not a budget. A compliant model emits
 * ~20 tokens and stops on its own whatever the ceiling, so raising it costs
 * nothing in the normal case — but a reasoning model spends its first tokens
 * thinking, and a 32-token ceiling left deepseek returning an empty `content`
 * every time (the title never appeared). 512 lets a short reasoning pass
 * finish; the timeout is sized for the same models.
 */
export const TITLE_DEFAULTS = {
  maxInputBytes: 800,
  maxOutputTokens: 512,
  timeoutMs: 15_000,
} as const;

/**
 * The fixed instruction half of the title request. Brevity must never turn
 * the answer into a fragment: a title is an action plus its object, not a list
 * of nouns and not a sentence.
 */
export const TITLE_SYSTEM_PROMPT = [
  'Write a short, complete session title for this coding task.',
  '',
  'Rules:',
  "- Use the user's language.",
  '- State the task as an action and its object; never return a bare fragment or a list of nouns.',
  '- Be concise, but keep every word the meaning needs.',
  '- Prefer 2-6 words (or the equivalent in your language).',
  `- Aim for ${String(PREFERRED_TITLE_CHARS)} characters or fewer; never exceed ${String(MAX_TITLE_CHARS)}.`,
  '- Preserve important technical names.',
  '- Never end mid-word or on a dangling connector.',
  '- Use the assistant excerpt to understand the task; title the task, not the answer.',
  '- Return only the title, no quotes or trailing punctuation.',
  '',
  'Examples:',
  '- "fix the flaky retry test in the auth suite" -> "Fix flaky retry test"',
  '- "帮我修复令牌包含两个点时 JWT 解析器崩溃的问题" -> "修复 JWT 解析崩溃"',
].join('\n');

/** The `[title]` table, as read from config.toml. */
export interface TitleSettings {
  readonly enabled?: boolean | undefined;
  readonly model?: string | undefined;
  readonly maxInputBytes?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

/** The effective title configuration for one attempt. */
export interface TitleConfig {
  readonly enabled: boolean;
  readonly model?: string | undefined;
  readonly maxInputBytes: number;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
}

/** A model endpoint the title request can reach. */
export interface ResolvedModel {
  readonly apiType: string;
  readonly baseUrl?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly customHeaders?: Readonly<Record<string, string>> | undefined;
  readonly model: string;
}

export interface TitleGenerationInput {
  readonly config: KimiConfig;
  readonly settings: TitleSettings;
  readonly sessionModel: string | undefined;
  /** Raw prompt text, or normalized when `normalized` is set. */
  readonly prompt: string;
  /**
   * The final assistant text of the first turn, for context only. Clipped to
   * `MAX_ASSISTANT_CONTEXT_CHARS` before it reaches the model.
   */
  readonly assistant?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** An explicit `/title` works even when automatic titles are disabled. */
  readonly force?: boolean | undefined;
  /** `prompt` already passed through `preprocessPrompt`. */
  readonly normalized?: boolean | undefined;
  /**
   * The local first-line title. Used only to replace an engine-applied title
   * that failed sanitization: the engine may already have persisted its raw
   * answer, and leaving that is worse than the fallback.
   */
  readonly fallback?: string | undefined;
  /**
   * The engine's own generator, used instead of a direct request when the
   * model a title would use is the managed OAuth provider (the only route to
   * it). `force` is true for an explicit `/title`; `withAssistant` asks for
   * the engine's `first_turn` excerpt (user + answer) instead of
   * `user_prompts`. One completion on the session's model either way.
   */
  readonly managed?: ((force: boolean, withAssistant: boolean) => Promise<string | undefined>) | undefined;
}

/**
 * Strip a TOML `#` comment that is outside a quoted string, so
 * `enabled = false # off` parses. The `[title]` values are simple scalars; a
 * full TOML parser would be a dependency for one table.
 */
function stripTomlComment(value: string): string {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote === undefined) {
      if (char === '"' || char === "'") quote = char;
      else if (char === '#') return value.slice(0, index);
    } else if (char === quote) {
      quote = undefined;
    }
  }
  return value;
}

function tomlString(value: string): string | undefined {
  const trimmed = value.trim();
  const double = /^"((?:[^"\\]|\\.)*)"$/.exec(trimmed);
  if (double !== null) {
    const body = double[1] ?? '';
    return body.replace(/\\(["\\])/g, '$1');
  }
  const single = /^'([^']*)'$/.exec(trimmed);
  if (single !== null) return single[1];
  // A bare token is not valid TOML, but accepting it makes a hand-written
  // `model = foo` work instead of silently disabling titles.
  return trimmed.length === 0 || trimmed.startsWith('[') ? undefined : trimmed;
}

function positiveInteger(value: string, max: number): number | undefined {
  const parsed = Number(value.trim());
  return Number.isInteger(parsed) && parsed > 0 && parsed <= max ? parsed : undefined;
}

/**
 * Parse the `[title]` table out of a config.toml document. Unknown keys and
 * other tables are ignored. Throws nothing: a malformed value is skipped and
 * the default applies.
 */
export function parseTitleSettings(text: string): TitleSettings {
  let enabled: boolean | undefined;
  let model: string | undefined;
  let maxInputBytes: number | undefined;
  let maxOutputTokens: number | undefined;
  let timeoutMs: number | undefined;
  let inTitle = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header !== null) {
      inTitle = header[1]?.trim().toLowerCase() === 'title';
      continue;
    }
    if (!inTitle) continue;
    const entry = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (entry === null) continue;
    const key = entry[1]?.toLowerCase();
    const value = entry[2] ?? '';
    switch (key) {
      case 'enabled':
        if (value === 'true') enabled = true;
        else if (value === 'false') enabled = false;
        break;
      case 'model': {
        const parsed = tomlString(value);
        if (parsed !== undefined && parsed.length > 0) model = parsed;
        break;
      }
      case 'max_input_bytes': {
        const parsed = positiveInteger(value, 1_000_000);
        if (parsed !== undefined) maxInputBytes = parsed;
        break;
      }
      case 'max_output_tokens': {
        const parsed = positiveInteger(value, 4_096);
        if (parsed !== undefined) maxOutputTokens = parsed;
        break;
      }
      case 'timeout_secs': {
        const seconds = Number(value.trim());
        if (Number.isFinite(seconds) && seconds > 0) {
          timeoutMs = Math.min(60_000, Math.max(100, Math.round(seconds * 1_000)));
        }
        break;
      }
      default:
        break;
    }
  }
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(model === undefined ? {} : { model }),
    ...(maxInputBytes === undefined ? {} : { maxInputBytes }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/** Read the `[title]` table from the harness's config path; absent is normal. */
export function readTitleSettings(configPath: string | undefined): TitleSettings {
  if (configPath === undefined || configPath.length === 0) return {};
  try {
    return parseTitleSettings(readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Layer the adapter's `[title]` table over the engine's `autoSessionTitle`.
 * Automatic titles are on unless the user turned them off; an explicit
 * `[title] enabled` wins over the engine's setting.
 */
export function resolveTitleConfig(config: KimiConfig, settings: TitleSettings): TitleConfig {
  return {
    enabled: settings.enabled ?? config.autoSessionTitle !== false,
    ...(settings.model === undefined ? {} : { model: settings.model }),
    maxInputBytes: settings.maxInputBytes ?? TITLE_DEFAULTS.maxInputBytes,
    maxOutputTokens: settings.maxOutputTokens ?? TITLE_DEFAULTS.maxOutputTokens,
    timeoutMs: settings.timeoutMs ?? TITLE_DEFAULTS.timeoutMs,
  };
}

/**
 * How much of a prompt preprocessing looks at. The title request only ever
 * needs the first 800 bytes; walking a multi-megabyte paste with four regex
 * passes would block the event loop for no benefit.
 */
export const MAX_PREPROCESS_CHARS = 32_000;

function headOf(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Do not leave half a surrogate pair at the cut.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * Normalize a user prompt for the title request: drop injected context, then
 * collapse whitespace so the 800-byte budget is spent on words. The head is
 * kept because a coding task usually states its goal first.
 */
export function preprocessPrompt(text: string): string {
  return stripInjectedMarkers(headOf(text, MAX_PREPROCESS_CHARS))
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Cut a UTF-8 string to at most `maxBytes` without splitting a code point.
 * `maxBytes` is bytes, not characters: CJK text costs three bytes per glyph.
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  // `end` is the first byte *not* kept. A continuation byte there means the
  // cut landed inside a multi-byte character, so walk back to its lead byte.
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

/** How much of the first turn's answer travels with the title request. */
export const MAX_ASSISTANT_CONTEXT_CHARS = 300;

/**
 * The assistant excerpt is context, not a second prompt: keep both ends of the
 * final answer (the opening usually says what was done, the close says how it
 * ended) and stay inside the 300-character budget.
 */
export function clipAssistantExcerpt(
  text: string,
  maxChars: number = MAX_ASSISTANT_CONTEXT_CHARS,
): string | undefined {
  const normalized = preprocessPrompt(text);
  if (normalized.length === 0) return undefined;
  const chars = [...normalized];
  if (chars.length <= maxChars) return normalized;
  const budget = Math.max(1, maxChars - 1);
  const head = Math.ceil(budget / 2);
  const tail = budget - head;
  return `${chars.slice(0, head).join('')}…${tail > 0 ? chars.slice(-tail).join('') : ''}`;
}

/** First prompt plus the optional first-turn answer, labelled for the model. */
export function composeTitleInput(prompt: string, assistant: string | undefined): string {
  return assistant === undefined ? prompt : `user: ${prompt}\nassistant: ${assistant}`;
}

const MARKDOWN_PREFIX = /^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/;

function stripMarkdownNoise(line: string): string {
  return line
    .trim()
    .replace(MARKDOWN_PREFIX, '')
    .replace(/^\*\*(.*)\*\*$/, '$1')
    .replace(/[`]/g, '')
    .replace(/\*\*/g, '')
    .replace(/^[`"'“‘]+|[`"'”’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Words that cannot carry the end of a complete title: dropping them keeps
 * the phrase from reading as a cut-off sentence. Phrasal-verb particles
 * (`in`, `on`, `up`, `off`, `out`) are deliberately absent — "Log in" is
 * complete, and trimming it would break it.
 */
const DANGLING_ENDINGS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'for',
  'with',
  'without',
  'of',
  'to',
  'from',
  'at',
  'by',
  'as',
  'via',
  'using',
  'than',
  'because',
  'about',
  'after',
  'before',
  'between',
  'through',
  'during',
  'against',
  'per',
]);

function trimDangling(title: string): string {
  const words = title.split(/\s+/);
  while (words.length > 1) {
    const last = words[words.length - 1]?.toLowerCase().replace(/[.,;:!?]+$/, '');
    if (last === undefined || !DANGLING_ENDINGS.has(last)) break;
    words.pop();
  }
  return words.join(' ').trim();
}

/**
 * Fit a title into the hard cap without cutting a word. A clause boundary
 * wins; a space boundary is next; a single unbroken token that does not fit is
 * rejected rather than returned as a fragment.
 */
const CLAUSE_SEPARATORS: ReadonlySet<string> = new Set([
  '，',
  ',',
  '；',
  ';',
  '。',
  '！',
  '？',
  '!',
  '?',
  '：',
  ':',
  '—',
  '–',
]);

/** A Latin clause needs more letters than a CJK one to stand on its own. */
function minimumPrefix(candidate: string): number {
  return /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(candidate) ? 3 : 6;
}

function fitTitle(title: string, maxChars: number): string | undefined {
  const chars = [...title];
  if (chars.length <= maxChars) return title;
  const head = chars.slice(0, maxChars).join('');
  // The first separator that leaves a usable clause gives the shortest
  // complete title; a later one may append a bare noun ("lock: renewal").
  for (let index = 1; index < head.length; index += 1) {
    if (!CLAUSE_SEPARATORS.has(head[index]!)) continue;
    const candidate = trimDangling(head.slice(0, index).trim());
    if ([...candidate].length >= minimumPrefix(candidate)) return candidate;
  }
  const space = head.lastIndexOf(' ');
  if (space >= 7) {
    const candidate = trimDangling(head.slice(0, space).trim());
    if ([...candidate].length >= 8) return candidate;
  }
  return undefined;
}

/**
 * Validate a model answer as a title: first non-empty line, no markdown or
 * quotes, no trailing period, no dangling connector, and at most
 * `MAX_TITLE_CHARS` code points. Generic non-answers are rejected so the
 * fallback stays; so is a title that would only fit by cutting a word, because
 * a half-word is not a complete title.
 */
/**
 * Leading politeness that carries no information. Longer CJK forms come
 * first (leftmost-first alternation), and `请` is not stripped from `请求`
 * ("request retry") or `麻烦` from `麻烦的` ("troublesome").
 */
const FILLER_PREFIX =
  /^(?:please\b|pls\b|kindly\b|help\s+me\b|help\s+to\b|can\s+you\b|could\s+you\b|would\s+you\b|请问|请(?!求)|帮我|帮忙|麻烦(?!的))[,，!！\s]*/iu;

function stripFiller(title: string): string {
  let current = title;
  let stripped = false;
  for (let next = current.replace(FILLER_PREFIX, '').trim(); next !== current; next = current.replace(FILLER_PREFIX, '').trim()) {
    current = next;
    stripped = true;
  }
  if (stripped && /^[a-z]/.test(current)) current = current[0]!.toUpperCase() + current.slice(1);
  return current;
}

export function sanitizeTitle(raw: string): string | undefined {
  const first = raw.split('\n').find((line) => line.trim().length > 0);
  if (first === undefined) return undefined;
  // A label is "Title:" / "Title：" / "Title - "; a bare "Title-case the
  // headers" is a title, not a label.
  const stripped = stripMarkdownNoise(first)
    .replace(/^(?:session\s+)?title\s*(?:[:：]|\s-\s)\s*/i, '')
    .trim();
  // The label can sit outside the quotes ("Title: \"…\""), so strip them again
  // after removing it.
  let title = stripFiller(
    stripped
      .replace(/^[`"'“‘]+|[`"'”’]+$/g, '')
      .replace(/[.。,，;；:：!！?？\-—–]+$/, '')
      .trim(),
  );
  title = trimDangling(title);
  if (title.length === 0) return undefined;
  if (/^(?:untitled|new session|session|title|session title|no title)$/i.test(title)) return undefined;
  return fitTitle(title, MAX_TITLE_CHARS);
}

/**
 * A zero-token fallback from the first prompt: the first meaningful line.
 * Fenced code is skipped — a closed block is removed, and an unterminated
 * opening fence drops the rest of the prompt with it, since those lines are
 * code too. Nothing left means no fallback rather than a title of "ts".
 */
export function fallbackTitle(prompt: string): string | undefined {
  const text = prompt.replace(/```[\s\S]*?```/g, '\n').replace(/```[\s\S]*$/, '\n');
  const line = text.split('\n').find((entry) => entry.trim().length > 0);
  if (line === undefined) return undefined;
  const cleaned = line.trim();
  const full = sanitizeTitle(cleaned);
  if (full === undefined) return undefined;
  // A line that already fits is the fallback. A longer one is often a whole
  // sentence; its first clause is the task, and reads better than a cut at 36.
  if ([...cleaned].length <= MAX_TITLE_CHARS) return full;
  const clause = cleaned.split(/[，,；;。!！?？]/)[0]?.trim();
  if (clause !== undefined && [...clause].length >= 3) {
    const short = sanitizeTitle(clause);
    if (short !== undefined) return short;
  }
  return full;
}

/** The engine's name for the provider whose token lives in its OAuth session. */
const MANAGED_PROVIDER_ID = 'managed:kimi-code';

/** A model entry and the config that carries its endpoint (provider, or the entry itself). */
interface ResolvedAlias {
  readonly alias: string;
  readonly entry: Record<string, unknown>;
  readonly source: Record<string, unknown>;
  readonly providerId?: string | undefined;
}

/**
 * Pick the model alias a title uses: `[title] model` when it names a
 * configured alias, else the session's, else the default. A session model
 * that is gone from the config resolves to nothing — the design forbids
 * quietly titling with another paid model.
 */
function resolveAlias(
  config: KimiConfig,
  sessionAlias: string | undefined,
  preferredAlias: string | undefined,
): ResolvedAlias | undefined {
  const models = (config.models ?? {}) as Record<string, Record<string, unknown>>;
  const known = (alias: string | undefined): alias is string => alias !== undefined && models[alias] !== undefined;
  if (preferredAlias !== undefined && !known(preferredAlias)) {
    log.warn('acp: [title] model is not a configured alias; using the session model', {
      alias: preferredAlias,
    });
  }
  if (!known(preferredAlias) && sessionAlias !== undefined && !known(sessionAlias)) {
    log.warn('acp: the session model is not a configured alias; not titling with another model', {
      alias: sessionAlias,
    });
    return undefined;
  }
  const alias = known(preferredAlias)
    ? preferredAlias
    : known(sessionAlias)
      ? sessionAlias
      : config.defaultModel;
  const entry = alias === undefined ? undefined : models[alias];
  if (alias === undefined || entry === undefined) return undefined;
  const providers = (config.providers ?? {}) as Record<string, Record<string, unknown>>;
  const providerId = typeof entry['provider'] === 'string' ? entry['provider'] : undefined;
  const provider = providerId === undefined ? undefined : providers[providerId];
  // Older/simple configs keep the endpoint on the model itself; treat that as
  // an implicit provider.
  return {
    alias,
    entry,
    source: provider ?? entry,
    ...(providerId === undefined ? {} : { providerId }),
  };
}

function directApiKey(source: Record<string, unknown>): string | undefined {
  if (typeof source['apiKey'] === 'string') return source['apiKey'];
  const env = typeof source['apiKeyEnv'] === 'string' ? source['apiKeyEnv'] : undefined;
  return env === undefined ? undefined : process.env[env];
}

/**
 * Whether this model is reachable only through the engine. The `oauth` ref is
 * the explicit signal; the provider id is a fallback for a config view that
 * drops it (the engine itself keys off the provider name).
 */
function isManagedProvider(source: Record<string, unknown>, providerId: string | undefined): boolean {
  return source['oauth'] !== undefined || providerId === MANAGED_PROVIDER_ID;
}

/** Where a title request should go: a direct endpoint, the engine, or nowhere. */
export type TitleTarget =
  | { readonly kind: 'direct'; readonly model: ResolvedModel }
  | { readonly kind: 'managed' }
  | { readonly kind: 'none' };

/**
 * Resolve the title target once. Managed OAuth is decided before the endpoint:
 * it has a base URL but no key the adapter can send, so a direct attempt would
 * only 401. A configured `[title] model` with a direct key still goes direct.
 */
export function resolveTitleTarget(
  config: KimiConfig,
  sessionAlias: string | undefined,
  preferredAlias?: string | undefined,
): TitleTarget {
  const resolved = resolveAlias(config, sessionAlias, preferredAlias);
  if (resolved === undefined) return { kind: 'none' };
  const { alias, entry, source, providerId } = resolved;
  const apiKey = directApiKey(source);
  if (isManagedProvider(source, providerId) && (apiKey === undefined || apiKey.length === 0)) {
    log.debug('acp: managed OAuth model is titled through the engine', { model: alias });
    return { kind: 'managed' };
  }
  const baseUrl = typeof source['baseUrl'] === 'string' ? source['baseUrl'] : undefined;
  if (baseUrl === undefined) return { kind: 'none' };
  const model =
    typeof entry['model'] === 'string'
      ? entry['model']
      : typeof entry['name'] === 'string'
        ? entry['name']
        : alias;
  return {
    kind: 'direct',
    model: {
      apiType:
        typeof source['type'] === 'string'
          ? source['type']
          : typeof source['protocol'] === 'string'
            ? source['protocol']
            : 'openai',
      baseUrl,
      apiKey,
      ...(source['customHeaders'] === undefined
        ? {}
        : { customHeaders: source['customHeaders'] as Record<string, string> }),
      model,
    },
  };
}

/**
 * Whether the model a title would use is the managed OAuth provider with no
 * direct key. Such a model is reachable only through the engine, whose
 * session holds the token; `generateTitle` routes it there.
 */
export function isManagedTitleModel(
  config: KimiConfig,
  sessionAlias: string | undefined,
  preferredAlias?: string | undefined,
): boolean {
  return resolveTitleTarget(config, sessionAlias, preferredAlias).kind === 'managed';
}

/**
 * The direct endpoint for one model alias, or undefined when the target is
 * the engine or nothing.
 */
export function resolveTitleModel(
  config: KimiConfig,
  sessionAlias: string | undefined,
  preferredAlias?: string | undefined,
): ResolvedModel | undefined {
  const target = resolveTitleTarget(config, sessionAlias, preferredAlias);
  return target.kind === 'direct' ? target.model : undefined;
}

function contentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const text = value
    .map((part) => {
      if (typeof part !== 'object' || part === null) return '';
      const candidate = (part as { readonly text?: unknown }).text;
      return typeof candidate === 'string' ? candidate : '';
    })
    .join(' ');
  return text.length === 0 ? undefined : text;
}

async function logHttpFailure(response: Response, model: ResolvedModel): Promise<void> {
  const body = await response.text().catch(() => '');
  log.warn('acp: title request failed', {
    apiType: model.apiType,
    status: response.status,
    body: body.slice(0, 200),
  });
}

interface RequestTitleInput {
  readonly model: ResolvedModel;
  readonly prompt: string;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/** One non-streaming completion. No tools, no thinking switch, no retry. */
async function requestTitle(input: RequestTitleInput): Promise<string | undefined> {
  const { model } = input;
  if (model.baseUrl === undefined) return undefined;
  const base = model.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(model.customHeaders ?? {}),
  };
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (input.signal?.aborted === true) controller.abort();
  input.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  timer.unref?.();

  try {
    if (model.apiType === 'openai_responses') {
      if (model.apiKey !== undefined && model.apiKey.length > 0) {
        headers['authorization'] = `Bearer ${model.apiKey}`;
      }
      const response = await fetch(`${base}/responses`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: model.model,
          instructions: TITLE_SYSTEM_PROMPT,
          input: input.prompt,
          max_output_tokens: input.maxOutputTokens,
        }),
      });
      if (!response.ok) {
        await logHttpFailure(response, model);
        return undefined;
      }
      const body = (await response.json()) as {
        output_text?: unknown;
        output?: readonly { content?: readonly { text?: unknown }[] }[];
      };
      const text =
        typeof body.output_text === 'string'
          ? body.output_text
          : (body.output ?? [])
              .flatMap((item) => item.content ?? [])
              .map((part) => (typeof part.text === 'string' ? part.text : ''))
              .join(' ');
      return text.length === 0 ? undefined : sanitizeTitle(text);
    }

    if (model.apiType === 'anthropic') {
      if (model.apiKey !== undefined && model.apiKey.length > 0) {
        headers['x-api-key'] = model.apiKey;
      }
      headers['anthropic-version'] = '2023-06-01';
      const endpoint = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: model.model,
          max_tokens: input.maxOutputTokens,
          temperature: 0.2,
          system: TITLE_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: input.prompt }],
        }),
      });
      if (!response.ok) {
        await logHttpFailure(response, model);
        return undefined;
      }
      const body = (await response.json()) as {
        content?: readonly { type?: unknown; text?: unknown }[];
      };
      const text = (body.content ?? [])
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join(' ');
      return text.length === 0 ? undefined : sanitizeTitle(text);
    }

    if (model.apiType !== 'openai' && model.apiType !== 'kimi') {
      log.warn('acp: title generation is not supported for this provider type', {
        apiType: model.apiType,
        model: model.model,
      });
      return undefined;
    }

    if (model.apiKey !== undefined && model.apiKey.length > 0) {
      headers['authorization'] = `Bearer ${model.apiKey}`;
    }
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: model.model,
        messages: [
          { role: 'system', content: TITLE_SYSTEM_PROMPT },
          { role: 'user', content: input.prompt },
        ],
        max_tokens: input.maxOutputTokens,
        temperature: 0.2,
        stream: false,
      }),
    });
    if (!response.ok) {
      await logHttpFailure(response, model);
      return undefined;
    }
    const payload = (await response.json()) as {
      choices?: readonly { message?: { content?: unknown } }[];
    };
    const content = contentText(payload.choices?.[0]?.message?.content);
    if (process.env['KIMI_ACP_TITLE_DEBUG'] === '1') {
      log.info('acp: title response', {
        status: response.status,
        content: content === undefined ? null : content.slice(0, 80),
      });
    }
    return content === undefined ? undefined : sanitizeTitle(content);
  } catch (error) {
    if (controller.signal.aborted) {
      if (input.signal?.aborted === true) {
        log.debug('acp: title request cancelled', { model: model.model });
      } else {
        log.info('acp: title request timed out', { model: model.model });
      }
    } else {
      log.warn('acp: title request failed', {
        model: model.model,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return undefined;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Generate one title: preprocess the first prompt, truncate it to the byte
 * budget, and ask the resolved model for plain text — directly, or through
 * the engine when that model is the managed OAuth provider. Returns
 * undefined on every failure path; the caller keeps whatever fallback it
 * showed. Never retries.
 */
export async function generateTitle(input: TitleGenerationInput): Promise<string | undefined> {
  const titleConfig = resolveTitleConfig(input.config, input.settings);
  if (!titleConfig.enabled && input.force !== true) return undefined;
  const text = input.normalized === true ? input.prompt : preprocessPrompt(input.prompt);
  const prompt = truncateUtf8(text, titleConfig.maxInputBytes);
  if (prompt.length === 0) return undefined;
  const assistant = input.assistant === undefined ? undefined : clipAssistantExcerpt(input.assistant);
  const requestText = composeTitleInput(prompt, assistant);
  const target = resolveTitleTarget(input.config, input.sessionModel, titleConfig.model);
  if (target.kind === 'direct') {
    return requestTitle({
      model: target.model,
      prompt: requestText,
      maxOutputTokens: titleConfig.maxOutputTokens,
      timeoutMs: titleConfig.timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  }
  if (target.kind !== 'managed' || input.managed === undefined) {
    log.debug('acp: no endpoint for a title request', {
      sessionModel: input.sessionModel ?? null,
      titleModel: titleConfig.model ?? null,
    });
    return undefined;
  }
  if (input.signal?.aborted === true) return undefined;
  // The engine applies its own input limits and reads the session's prompts
  // itself, so the truncated copy is not passed on. It also applies the title
  // before returning; if that title fails sanitization, the raw answer is
  // already stored, so overwrite it with the local fallback instead of
  // leaving a non-title behind.
  try {
    const raw = await input.managed(input.force === true, assistant !== undefined);
    if (raw === undefined) return undefined;
    const sanitized = sanitizeTitle(raw);
    return sanitized ?? input.fallback;
  } catch (error) {
    log.warn('acp: engine title generation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** A session whose renames are serialized through `withTitleLock`. */
export interface TitleLockHolder {
  titleLock: Promise<void>;
}

function bounded<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error(`${what} timed out after ${timeoutMs}ms`)), timeoutMs).unref?.();
    }),
  ]);
}

/**
 * Run one rename with the session's title lock held, so the last writer is
 * the user's. Both the wait for the lock and the rename itself are bounded: a
 * rename the engine never answers must not block every later one. Giving up
 * does not cancel the rename — if it lands after all, it can still overwrite
 * what was applied meanwhile, which is the price of not waiting forever.
 */
export async function withTitleLock<T>(
  holder: TitleLockHolder,
  rename: () => Promise<T>,
  timeoutMs: number = 10_000,
): Promise<T> {
  const previous = holder.titleLock;
  let release = (): void => undefined;
  holder.titleLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await bounded(previous, timeoutMs, 'title lock');
    return await bounded(rename(), timeoutMs, 'session rename');
  } finally {
    release();
  }
}
