import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DATA_FILES,
  SECURITY,
  SESSION_COOKIE_NAME,
} from '../../shared/protocol.js';
import {
  AuthManager,
  buildClearSessionCookie,
  buildSessionCookie,
} from '../auth.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'agy-mobile-auth-test-'));
}

function extractFragmentCode(pairUrl: string): string {
  const hashIdx = pairUrl.indexOf('#c=');
  assert.ok(hashIdx > 0, `Expected #c= fragment in ${pairUrl}`);
  assert.equal(pairUrl.includes('?'), false, 'Pairing code must NOT be in query string');
  return pairUrl.slice(hashIdx + 3);
}

describe('auth: QR pairing, rate limiting, auto-burn, sessions & audit hygiene', () => {
  it('generates fragment-only QR SVG, redeems once atomically, and enforces 0600 storage without secrets', () => {
    const dir = makeTempDir();
    try {
      let nowMs = 1_700_000_000_000;
      const auth = new AuthManager({ dataDir: dir, now: () => nowMs });

      const qr = auth.generatePairingQr('https://host.tail.ts.net:8443');
      assert.equal(qr.burned, false);
      assert.equal(qr.ttlSeconds, SECURITY.PAIR_CODE_TTL_SECONDS);
      assert.ok(qr.qrSvg.includes('<svg'), 'Expected inline SVG QR');
      const code = extractFragmentCode(qr.pairUrl);
      assert.ok(code.length >= 40, 'Expected high-entropy 32-byte base64url code');

      const first = auth.redeemPairingCode({
        code,
        deviceName: 'My iPhone',
        userAgent: 'Mozilla/5.0 (iPhone)',
        ip: '100.64.0.99',
        transport: 'tailscale',
        tailscaleUser: 'alice@github',
      });
      assert.equal(first.ok, true);
      if (!first.ok) return;

      assert.equal(first.device.name, 'My iPhone');
      assert.equal(first.device.tailscaleUser, 'alice@github');
      assert.ok(first.sessionToken.length >= 40);
      assert.ok(first.csrfToken.length >= 30);

      // QR is burned immediately after single redemption.
      assert.equal(auth.getCurrentPairingQr()?.burned, true);
      const second = auth.redeemPairingCode({
        code,
        userAgent: 'Mozilla/5.0 (iPhone)',
        ip: '100.64.0.99',
        transport: 'tailscale',
      });
      assert.equal(second.ok, false);
      if (!second.ok) {
        assert.equal(second.status, 401);
        assert.equal(second.code, 'PAIR_EXPIRED');
      }

      // Check file modes and verify zero raw secrets on disk.
      const dirMode = statSync(dir).mode & 0o777;
      assert.equal(dirMode, 0o700);
      const devicesPath = join(dir, DATA_FILES.DEVICES);
      const auditPath = join(dir, DATA_FILES.AUDIT_LOG);
      assert.equal(statSync(devicesPath).mode & 0o777, 0o600);
      assert.equal(statSync(auditPath).mode & 0o777, 0o600);

      const devicesText = readFileSync(devicesPath, 'utf8');
      assert.equal(devicesText.includes(first.sessionToken), false);
      assert.equal(devicesText.includes(first.csrfToken), false);
      assert.equal(devicesText.includes(code), false);

      // Even if a caller accidentally passes secret keys to audit.log, they are stripped.
      auth.audit.log('test_sanitization', {
        code,
        pairUrl: qr.pairUrl,
        token: first.sessionToken,
        csrfToken: first.csrfToken,
        safeField: 'visible',
      });
      const auditText = readFileSync(auditPath, 'utf8');
      assert.equal(auditText.includes(code), false);
      assert.equal(auditText.includes(first.sessionToken), false);
      assert.equal(auditText.includes(first.csrfToken), false);
      assert.equal(auditText.includes('visible'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces 180s QR TTL expiration', () => {
    const dir = makeTempDir();
    try {
      let nowMs = 1_700_000_000_000;
      const auth = new AuthManager({ dataDir: dir, now: () => nowMs });
      const qr = auth.generatePairingQr('https://host.tail.ts.net:8443');
      const code = extractFragmentCode(qr.pairUrl);

      nowMs += SECURITY.PAIR_CODE_TTL_SECONDS * 1000;
      assert.equal(auth.getCurrentPairingQr()?.burned, true);
      const res = auth.redeemPairingCode({
        code,
        userAgent: 'Safari',
        ip: '100.64.0.20',
        transport: 'tailscale',
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, 'PAIR_EXPIRED');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-burns QR globally after 5 failed attempts across distinct IPs', () => {
    const dir = makeTempDir();
    try {
      const auth = new AuthManager({ dataDir: dir });
      const qr = auth.generatePairingQr('https://host.tail.ts.net:8443');
      const realCode = extractFragmentCode(qr.pairUrl);

      for (let i = 1; i <= 4; i++) {
        const fail = auth.redeemPairingCode({
          code: `wrong-${i}`,
          userAgent: 'Attacker',
          ip: `100.64.0.${i}`,
          transport: 'tailscale',
        });
        assert.equal(fail.ok, false);
        if (!fail.ok) assert.equal(fail.code, 'INVALID_PAIR_CODE');
      }

      // 5th failure burns the QR immediately.
      const fifth = auth.redeemPairingCode({
        code: 'wrong-5',
        userAgent: 'Attacker',
        ip: '100.64.0.5',
        transport: 'tailscale',
      });
      assert.equal(fifth.ok, false);
      if (!fifth.ok) assert.equal(fifth.code, 'PAIR_BURNED');
      assert.equal(auth.getCurrentPairingQr()?.burned, true);

      // Even the genuine code is now rejected.
      const legitAfterBurn = auth.redeemPairingCode({
        code: realCode,
        userAgent: 'iPhone',
        ip: '100.64.0.99',
        transport: 'tailscale',
      });
      assert.equal(legitAfterBurn.ok, false);
      if (!legitAfterBurn.ok) assert.equal(legitAfterBurn.code, 'PAIR_EXPIRED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces per-IP sliding rate limit (5 attempts / 60s) and recovers after window', () => {
    const dir = makeTempDir();
    try {
      let nowMs = 1_700_000_000_000;
      const auth = new AuthManager({ dataDir: dir, now: () => nowMs });
      auth.generatePairingQr('https://host.tail.ts.net:8443');

      for (let i = 0; i < SECURITY.PAIR_RATE_LIMIT_MAX_PER_IP; i++) {
        const res = auth.redeemPairingCode({
          code: `bad-${i}`,
          userAgent: 'Bot',
          ip: '100.64.1.10',
          transport: 'tailscale',
        });
        assert.equal(res.ok, false);
        if (!res.ok) assert.equal(res.status, 401);
      }

      // 6th attempt from same IP within window is rate limited with 429.
      const limited = auth.redeemPairingCode({
        code: 'bad-6',
        userAgent: 'Bot',
        ip: '100.64.1.10',
        transport: 'tailscale',
      });
      assert.equal(limited.ok, false);
      if (!limited.ok) {
        assert.equal(limited.status, 429);
        assert.equal(limited.code, 'RATE_LIMITED');
      }

      // Advance past window and regenerate QR -> IP can pair again.
      nowMs += SECURITY.PAIR_RATE_LIMIT_WINDOW_MS + 10;
      const qr2 = auth.generatePairingQr('https://host.tail.ts.net:8443');
      const code2 = extractFragmentCode(qr2.pairUrl);
      const ok = auth.redeemPairingCode({
        code: code2,
        userAgent: 'iPhone',
        ip: '100.64.1.10',
        transport: 'tailscale',
      });
      assert.equal(ok.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists sessions across reload, scopes by transport, enforces idle/max TTL, and formats cookies', () => {
    const dir = makeTempDir();
    try {
      let nowMs = 1_700_000_000_000;
      const auth1 = new AuthManager({ dataDir: dir, now: () => nowMs });
      const qr = auth1.generatePairingQr('https://host.tail.ts.net:8443');
      const redeemed = auth1.redeemPairingCode({
        code: extractFragmentCode(qr.pairUrl),
        userAgent: 'iPhone',
        ip: '100.64.0.10',
        transport: 'tailscale',
      });
      assert.equal(redeemed.ok, true);
      if (!redeemed.ok) return;

      // Cookie attributes
      const httpsCookie = buildSessionCookie(redeemed.sessionToken, true);
      assert.ok(httpsCookie.includes(`${SESSION_COOKIE_NAME}=`));
      assert.ok(httpsCookie.includes('HttpOnly'));
      assert.ok(httpsCookie.includes('SameSite=Strict'));
      assert.ok(httpsCookie.includes('; Secure'));

      const httpCookie = buildSessionCookie(redeemed.sessionToken, false);
      assert.equal(httpCookie.includes('Secure'), false);

      assert.ok(buildClearSessionCookie(true).includes('Max-Age=0'));

      // Reload AuthManager from disk -> cookie still authenticates and issues fresh in-memory CSRF token.
      const auth2 = new AuthManager({ dataDir: dir, now: () => nowMs });
      const cookieHdr = `${SESSION_COOKIE_NAME}=${redeemed.sessionToken}`;

      // Wrong transport is rejected.
      assert.equal(
        auth2.authenticateCookieHeader(cookieHdr, { ip: '127.0.0.1', transport: 'loopback' }),
        null,
      );

      const session = auth2.authenticateCookieHeader(cookieHdr, {
        ip: '100.64.0.10',
        transport: 'tailscale',
      });
      assert.ok(session);
      assert.equal(session.device.deviceId, redeemed.device.deviceId);
      assert.equal(auth2.verifyCsrfToken(session.device.deviceId, session.csrfToken), true);
      assert.equal(auth2.verifyCsrfToken(session.device.deviceId, 'wrong-csrf'), false);

      // Sliding idle expiry (24h).
      nowMs += SECURITY.SESSION_IDLE_TTL_MS + 1;
      assert.equal(
        auth2.authenticateCookieHeader(cookieHdr, { ip: '100.64.0.10', transport: 'tailscale' }),
        null,
      );
      assert.equal(auth2.listDevices().length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
