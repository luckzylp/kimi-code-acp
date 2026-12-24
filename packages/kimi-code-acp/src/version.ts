/** Single source of truth for `--version`, the ACP handshake and telemetry identity. */
export const VERSION = '0.47.0';
export const AGENT_NAME = 'kimi-acp';
/** Client-visible ACP agent name, matching the official Kimi Code agent. */
export const ACP_AGENT_NAME = 'Kimi Code';
/**
 * Host identity sent on Kimi API requests (`User-Agent: kimi-code-cli/<version>`
 * and `X-Msh-Platform: kimi_code_cli`). These are the official CLI's values, so
 * Magpie and the account service recognize the requests as Kimi Code.
 */
export const KIMI_CODE_IDENTITY = {
  productName: 'kimi-code-cli',
  version: VERSION,
  platform: 'kimi_code_cli',
} as const;
