import { MOBILE_ROUTES } from '../shared/protocol.js';
import { parsePairCodeFromHash } from './utils.js';

let initialized = false;
let initialPairCode: string | null = null;
let initialWasPairRoute = false;

/**
 * Synchronously captures `#c=<code_base64url>` from `window.location.hash` on `/pair`
 * and IMMEDIATELY scrubs the secret from the URL bar and browser history via
 * `history.replaceState` BEFORE React mounts or any network call runs.
 */
export function captureAndScrubInitialPairCode(): void {
  if (initialized) return;
  initialized = true;

  if (window.location.pathname === MOBILE_ROUTES.PAIR_PAGE) {
    initialWasPairRoute = true;
    const code = parsePairCodeFromHash(window.location.hash);
    if (window.location.hash || window.location.search) {
      window.history.replaceState(null, '', MOBILE_ROUTES.PAIR_PAGE);
    }
    initialPairCode = code;
  }
}

export function getInitialPairBootstrap(): {
  isPairRoute: boolean;
  code: string | null;
} {
  captureAndScrubInitialPairCode();
  return {
    isPairRoute: initialWasPairRoute,
    code: initialPairCode,
  };
}

export function clearInitialPairCode(): void {
  initialPairCode = null;
}
