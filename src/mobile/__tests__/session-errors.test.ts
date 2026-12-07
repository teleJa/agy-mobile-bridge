import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, classifySessionCheckError } from '../api.js';

describe('mobile PWA session error classification (502/network vs 401)', () => {
  it('classifies HTTP 401 / UNAUTHORIZED as unpaired expired notice', () => {
    const res = classifySessionCheckError(new ApiError('Unauthorized', 401, 'UNAUTHORIZED'));
    assert.equal(res.kind, 'unpaired');
    if (res.kind === 'unpaired') {
      assert.equal(res.noticeKind, 'expired');
      assert.match(res.message, /重新扫码/);
    }
  });

  it('classifies REVOKED as unpaired revoked notice', () => {
    const res = classifySessionCheckError(new ApiError('Revoked', 401, 'REVOKED'));
    assert.equal(res.kind, 'unpaired');
    if (res.kind === 'unpaired') {
      assert.equal(res.noticeKind, 'revoked');
    }
  });

  it('classifies HTTP 502 UPSTREAM_UNREACHABLE as unreachable (NOT unpaired)', () => {
    const res = classifySessionCheckError(
      new ApiError('无法连接到桌面 Antigravity 桥接服务', 502, 'UPSTREAM_UNREACHABLE'),
    );
    assert.equal(res.kind, 'unreachable');
    if (res.kind === 'unreachable') {
      assert.equal(res.status, 502);
      assert.equal(res.code, 'UPSTREAM_UNREACHABLE');
    }
  });

  it('classifies HTTP 503 NOT_READY, status 0 NETWORK_ERROR, and raw TypeError as unreachable', () => {
    const r503 = classifySessionCheckError(new ApiError('Not ready', 503, 'NOT_READY'));
    assert.equal(r503.kind, 'unreachable');

    const rNet = classifySessionCheckError(new ApiError('Network down', 0, 'NETWORK_ERROR'));
    assert.equal(rNet.kind, 'unreachable');

    const rRaw = classifySessionCheckError(new TypeError('Failed to fetch'));
    assert.equal(rRaw.kind, 'unreachable');
  });
});
