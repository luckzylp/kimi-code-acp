/**
 * How a finished engine turn answers the request waiting on it (#5357).
 *
 * A failed turn used to answer `end_turn`, which reads to the editor exactly
 * like a turn the model chose to finish: the user saw the text stop and had no
 * idea a request was rejected or the per-turn step limit was reached. Only an
 * authentication problem has a protocol answer of its own; every other failure
 * is an internal error carrying the engine's code, so the editor can show what
 * went wrong instead of a turn that just ended.
 *
 * A turn the user cancelled is not a failure: the engine reports the reason as
 * `failed` once the request is torn down, and that answer stays `cancelled`.
 * A response the provider's content filter blocked is a refusal, not an error.
 */
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import type { StopReason } from '@agentclientprotocol/sdk/unstable';

/** The JSON-RPC code for an error the protocol has no specific answer for. */
const INTERNAL_ERROR = -32603;

/** The provider blocked the response; ACP models it as a refusal. */
const PROVIDER_FILTERED_CODE = 'provider.filtered';

/** The engine's auth failures: the client can fix these by signing in. */
const AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  'provider.auth_error',
  'auth.login_required',
  'auth.token_missing',
  'auth.token_unauthorized',
  'auth.provisioning_required',
  'auth.model_not_resolved',
]);

/** The subset of the engine's turn-end error this mapping reads. */
export interface TurnEndError {
  readonly code: string;
  readonly message?: string;
}

export type TurnAnswer =
  | { readonly stopReason: StopReason }
  | { readonly error: RequestError };

export function isAuthError(error: TurnEndError | undefined): boolean {
  return error !== undefined && AUTH_ERROR_CODES.has(error.code);
}

/**
 * The answer for one turn end. `cancelledByUser` is the run's own cancel: the
 * engine tears the request down and reports `failed` afterwards, and that must
 * not turn a Stop the user pressed into an error dialog.
 */
export function answerForTurnEnd(
  reason: 'completed' | 'cancelled' | 'failed' | 'blocked',
  error: TurnEndError | undefined,
  cancelledByUser = false,
  truncated = false,
): TurnAnswer {
  switch (reason) {
    case 'completed':
      // The model's output limit cut the reply short: say so instead of
      // reporting a reply that merely finished.
      return { stopReason: truncated ? 'max_tokens' : 'end_turn' };
    case 'cancelled':
      return { stopReason: 'cancelled' };
    case 'blocked':
      return { stopReason: 'refusal' };
    case 'failed':
      if (cancelledByUser) return { stopReason: 'cancelled' };
      if (error?.code === PROVIDER_FILTERED_CODE) return { stopReason: 'refusal' };
      if (isAuthError(error)) return { error: RequestError.authRequired(undefined, error?.message) };
      return {
        error: new RequestError(
          INTERNAL_ERROR,
          error?.message ?? 'The turn failed.',
          error === undefined ? undefined : { code: error.code },
        ),
      };
  }
}
