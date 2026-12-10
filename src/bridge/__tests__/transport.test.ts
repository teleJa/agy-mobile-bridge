import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import {
  ENV_ALLOW_LOOPBACK,
  TAILSCALE_HTTPS_FALLBACK_PORTS,
} from '../../shared/protocol.js';
import {
  buildTailscaleEnv,
  detectTailscale,
  getBusyTailscaleServePorts,
  isTailscalePortConflictError,
  LoopbackTestTransport,
  parseBusyTailscaleServePorts,
  parseTailscaleServeReadyUrl,
  resolveTailscaleBinary,
  TailscaleServeTransport,
} from '../transport.js';

function createFakeChild(pid = 42424) {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: NodeJS.Signals[] = [];
  const child = Object.assign(emitter, {
    pid,
    stdout,
    stderr,
    stdin: null,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      signals.push(signal);
      return true;
    },
  });
  return {
    child: child as unknown as ChildProcess,
    raw: child,
    stdout,
    stderr,
    signals,
    finish(code: number | null, signal: NodeJS.Signals | null) {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
    },
  };
}

const VALID_TS_STATUS_JSON = JSON.stringify({
  BackendState: 'Running',
  CurrentTailnet: { Name: 'example.github', MagicDNSEnabled: true },
  CertDomains: ['my-desktop.tail00000.ts.net'],
  Self: {
    HostName: 'my-desktop',
    DNSName: 'my-desktop.tail00000.ts.net.',
    TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::1'],
  },
});

describe('transport: binary & env helpers', () => {
  it('prefers macOS Tailscale.app direct binary over wrapper scripts', () => {
    const existing = new Set([
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/usr/local/bin/tailscale',
    ]);
    assert.equal(
      resolveTailscaleBinary(undefined, (p) => existing.has(p)),
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    );
  });

  it('falls back to homebrew, /usr/local/bin, then PATH tailscale', () => {
    assert.equal(
      resolveTailscaleBinary(undefined, (p) => p === '/opt/homebrew/bin/tailscale'),
      '/opt/homebrew/bin/tailscale',
    );
    assert.equal(
      resolveTailscaleBinary(undefined, (p) => p === '/usr/local/bin/tailscale'),
      '/usr/local/bin/tailscale',
    );
    assert.equal(
      resolveTailscaleBinary(undefined, () => false),
      'tailscale',
    );
  });

  it('strips proxy vars and injects TERM=dumb when missing', () => {
    const env = buildTailscaleEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/test',
      http_proxy: 'http://127.0.0.1:8080',
      https_proxy: 'http://127.0.0.1:8080',
      HTTPS_PROXY: 'http://127.0.0.1:8080',
      ALL_PROXY: 'http://127.0.0.1:8080',
    });
    assert.equal(env.TERM, 'dumb');
    assert.equal(env.http_proxy, undefined);
    assert.equal(env.https_proxy, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.ALL_PROXY, undefined);
    assert.equal(env.HOME, '/Users/test');

    const withTerm = buildTailscaleEnv({ TERM: 'xterm-256color' });
    assert.equal(withTerm.TERM, 'xterm-256color');
  });

  it('parses Tailscale Serve readiness stdout for :8443 and :443', () => {
    assert.equal(parseTailscaleServeReadyUrl('starting...'), null);
    assert.equal(
      parseTailscaleServeReadyUrl(
        'Available within your tailnet:\n\nhttps://my-desktop.tail00000.ts.net:8443/\n|-- proxy http://127.0.0.1:51234\n\nPress Ctrl+C to exit.\n',
      ),
      'https://my-desktop.tail00000.ts.net:8443/',
    );
    assert.equal(
      parseTailscaleServeReadyUrl(
        'Available within your tailnet:\n\nhttps://my-desktop.tail00000.ts.net/\nPress Ctrl+C to exit.\n',
      ),
      'https://my-desktop.tail00000.ts.net/',
    );
  });
});

describe('transport: detectTailscale', () => {
  it('returns available=true for running tailnet with HTTPS certs', async () => {
    const res = await detectTailscale({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      execFileText: async (_file, _args, opts) => {
        assert.equal(opts.env.TERM, 'dumb');
        return { stdout: VALID_TS_STATUS_JSON, stderr: '' };
      },
    });
    assert.equal(res.available, true);
    assert.equal(res.dnsName, 'my-desktop.tail00000.ts.net');
    assert.equal(res.nodeName, 'my-desktop');
    assert.equal(res.tailscaleIp, '100.64.0.10');
    assert.equal(res.error, null);
  });

  it('rejects when Tailscale is not Running or HTTPS certs are disabled', async () => {
    const stopped = await detectTailscale({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      execFileText: async () => ({
        stdout: JSON.stringify({ BackendState: 'Stopped', CertDomains: [] }),
        stderr: '',
      }),
    });
    assert.equal(stopped.available, false);
    assert.match(stopped.error ?? '', /not connected/i);

    const noCerts = await detectTailscale({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      execFileText: async () => ({
        stdout: JSON.stringify({
          BackendState: 'Running',
          CurrentTailnet: { MagicDNSEnabled: true },
          CertDomains: [],
          Self: { DNSName: 'host.tail.ts.net.' },
        }),
        stderr: '',
      }),
    });
    assert.equal(noCerts.available, false);
    assert.match(noCerts.error ?? '', /HTTPS certificates/i);
  });

  it('detects macOS GUI launch error stdout cleanly', async () => {
    const res = await detectTailscale({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      execFileText: async () => ({
        stdout: 'The Tailscale GUI failed to start: Tailscale.CLIError error 3.',
        stderr: '',
      }),
    });
    assert.equal(res.available, false);
    assert.match(res.error ?? '', /GUI launch/i);
  });
});

describe('transport: TailscaleServeTransport lifecycle', () => {
  it('starts foreground serve, parses URL, and cleans up via SIGTERM -> SIGKILL escalation', async () => {
    const fake = createFakeChild(51515);
    const killCalls: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let spawnArgs: string[] = [];

    const transport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async () => ({ stdout: VALID_TS_STATUS_JSON, stderr: '' }),
      spawnChild: (_bin, args) => {
        spawnArgs = args;
        setTimeout(() => {
          fake.stdout.write('Available within your tailnet:\n\n');
          fake.stdout.write('https://my-desktop.tail00000.ts.net:8443/\n');
          fake.stdout.write('|-- proxy http://127.0.0.1:53000\n\nPress Ctrl+C to exit.\n');
        }, 10);
        return fake.child;
      },
      killProcess: (pid, signal) => {
        killCalls.push({ pid, signal });
        if (signal === 'SIGKILL') {
          setTimeout(() => fake.finish(null, 'SIGKILL'), 5);
        }
      },
      stopGraceMs: 40,
    });

    const info = await transport.start(53000, { httpsPort: 8443 });
    assert.deepEqual(spawnArgs, ['serve', '--https=8443', 'http://127.0.0.1:53000']);
    assert.equal(info.mode, 'tailscale');
    assert.equal(info.origin, 'https://my-desktop.tail00000.ts.net:8443');
    assert.equal(info.host, 'my-desktop.tail00000.ts.net:8443');
    assert.equal(info.wsUrl, 'wss://my-desktop.tail00000.ts.net:8443/ws');
    assert.equal(info.isHttps, true);
    assert.equal(info.tailscaleNode, 'my-desktop');
    assert.equal(info.tailscaleIp, '100.64.0.10');

    await transport.stop();
    assert.deepEqual(killCalls, [
      { pid: 51515, signal: 'SIGTERM' },
      { pid: 51515, signal: 'SIGKILL' },
    ]);
    assert.equal(transport.getInfo(), null);
  });

  it('uses detached process group (-pid) when binary is a shell wrapper', async () => {
    const fake = createFakeChild(60606);
    const killCalls: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let detachedFlag: boolean | undefined;

    const transport = new TailscaleServeTransport({
      resolveBinary: () => '/usr/local/bin/tailscale',
      isShellWrapper: () => true,
      execFileText: async () => ({ stdout: VALID_TS_STATUS_JSON, stderr: '' }),
      spawnChild: (_bin, _args, opts) => {
        detachedFlag = opts.detached;
        setTimeout(() => {
          fake.stdout.write(
            'Available within your tailnet:\nhttps://my-desktop.tail00000.ts.net/\nPress Ctrl+C to exit.\n',
          );
        }, 5);
        return fake.child;
      },
      killProcess: (pid, signal) => {
        killCalls.push({ pid, signal });
        setTimeout(() => fake.finish(null, signal), 5);
      },
    });

    const info = await transport.start(53001, { httpsPort: 443 });
    assert.equal(detachedFlag, true);
    assert.equal(info.host, 'my-desktop.tail00000.ts.net');
    assert.equal(info.origin, 'https://my-desktop.tail00000.ts.net');

    await transport.stop();
    assert.deepEqual(killCalls, [{ pid: -60606, signal: 'SIGTERM' }]);
  });

  it('fails fast on port conflict stderr and notifies on unexpected exit', async () => {
    const conflictFake = createFakeChild(70701);
    const conflictTransport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async () => ({ stdout: VALID_TS_STATUS_JSON, stderr: '' }),
      spawnChild: () => {
        setTimeout(() => {
          conflictFake.stderr.write(
            'sending serve config: updating config: listener already exists for port 8443\n',
          );
          conflictFake.finish(1, null);
        }, 5);
        return conflictFake.child;
      },
    });

    await assert.rejects(
      () => conflictTransport.start(53002, { httpsPort: 8443 }),
      /already in use/i,
    );

    const dropFake = createFakeChild(70702);
    let unexpectedReason = '';
    const dropTransport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async () => ({ stdout: VALID_TS_STATUS_JSON, stderr: '' }),
      spawnChild: () => {
        setTimeout(() => {
          dropFake.stdout.write(
            'Available within your tailnet:\nhttps://my-desktop.tail00000.ts.net:8443/\nPress Ctrl+C to exit.\n',
          );
        }, 5);
        return dropFake.child;
      },
    });

    await dropTransport.start(53003, {
      onUnexpectedExit: (reason) => {
        unexpectedReason = reason;
      },
    });
    dropFake.finish(1, null);
    assert.match(unexpectedReason, /exited unexpectedly/i);
  });
});

describe('transport: Tailscale Serve port conflict detection & auto-fallback', () => {
  it('parseBusyTailscaleServePorts parses top-level TCP/Web, Foreground sessions, empty & invalid JSON', () => {
    const combinedJson = JSON.stringify({
      TCP: {
        '443': { HTTPS: true },
        '8443': { HTTPS: true },
        '0': { HTTPS: true },
        '70000': { HTTPS: true },
      },
      Web: {
        'my-desktop.tail00000.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
        'my-desktop.tail00000.ts.net:8445': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3001' } } },
        '[fd7a:115c:a1e0::1]:8446': { Handlers: {} },
        'my-desktop.tail00000.ts.net': { Handlers: {} },
        'my-desktop.tail00000.ts.net:notaport': { Handlers: {} },
      },
      Foreground: {
        sessA: {
          TCP: { '8444': { HTTPS: true } },
          Web: { 'my-desktop.tail00000.ts.net:8444': { Handlers: {} } },
        },
        sessB: {
          Web: { 'my-desktop.tail00000.ts.net:10000': { Handlers: {} } },
        },
      },
    });

    const parsed = parseBusyTailscaleServePorts(combinedJson);
    assert.deepEqual(
      [...parsed].sort((a, b) => a - b),
      [443, 8443, 8444, 8445, 8446, 10000],
    );

    assert.equal(parseBusyTailscaleServePorts('{}').size, 0);
    assert.equal(parseBusyTailscaleServePorts('').size, 0);
    assert.equal(parseBusyTailscaleServePorts('null').size, 0);
    assert.equal(parseBusyTailscaleServePorts('[]').size, 0);
    assert.equal(parseBusyTailscaleServePorts('No serve config').size, 0);
    assert.equal(parseBusyTailscaleServePorts('{invalid json').size, 0);
  });

  it('getBusyTailscaleServePorts falls back gracefully on CLI failure and recognizes conflict errors', async () => {
    const busy = await getBusyTailscaleServePorts({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      execFileText: async (_bin, args, opts) => {
        assert.deepEqual(args, ['serve', 'status', '--json']);
        assert.equal(opts.timeout, 5_000);
        assert.equal(opts.env.TERM, 'dumb');
        return {
          stdout: JSON.stringify({ TCP: { '8443': { HTTPS: true } } }),
          stderr: '',
        };
      },
    });
    assert.deepEqual([...busy], [8443]);

    const onError = await getBusyTailscaleServePorts({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      execFileText: async () => {
        throw new Error('tailscale serve status timed out');
      },
    });
    assert.equal(onError.size, 0);

    const onNoBin = await getBusyTailscaleServePorts({
      resolveBinary: () => null,
    });
    assert.equal(onNoBin.size, 0);

    assert.equal(
      isTailscalePortConflictError(
        new Error('sending serve config: updating config: listener already exists for port 8443'),
      ),
      true,
    );
    assert.equal(
      isTailscalePortConflictError(new Error('Tailscale Serve port 8443 is ALREADY IN USE')),
      true,
    );
    assert.equal(
      isTailscalePortConflictError(new Error('Tailscale is not connected')),
      false,
    );
  });

  it('pre-flight skips busy :8443 and immediately starts on :8444', async () => {
    const fake = createFakeChild(80801);
    const spawnedArgs: string[][] = [];

    const transport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async (_bin, args) => {
        if (args[0] === 'status') {
          return { stdout: VALID_TS_STATUS_JSON, stderr: '' };
        }
        return {
          stdout: JSON.stringify({
            TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true } },
            Web: {
              'my-desktop.tail00000.ts.net:443': { Handlers: {} },
              'my-desktop.tail00000.ts.net:8443': { Handlers: {} },
            },
          }),
          stderr: '',
        };
      },
      spawnChild: (_bin, args) => {
        spawnedArgs.push(args);
        setTimeout(() => {
          fake.stdout.write(
            'Available within your tailnet:\n\nhttps://my-desktop.tail00000.ts.net:8444/\n|-- proxy http://127.0.0.1:54000\n\nPress Ctrl+C to exit.\n',
          );
        }, 5);
        return fake.child;
      },
      killProcess: (_pid, signal) => {
        setTimeout(() => fake.finish(null, signal), 5);
      },
    });

    const info = await transport.start(54000);
    assert.deepEqual(spawnedArgs, [
      ['serve', '--https=8444', 'http://127.0.0.1:54000'],
    ]);
    assert.equal(info.httpsPort, 8444);
    assert.equal(info.origin, 'https://my-desktop.tail00000.ts.net:8444');
    assert.equal(info.host, 'my-desktop.tail00000.ts.net:8444');
    assert.equal(info.wsUrl, 'wss://my-desktop.tail00000.ts.net:8444/ws');

    await transport.stop();
  });

  it('auto-falls back to :8444 and kills first child on spawn-time port conflict', async () => {
    const fake1 = createFakeChild(80811);
    const fake2 = createFakeChild(80812);
    const spawnedArgs: string[][] = [];
    const killedPids: number[] = [];

    const transport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async (_bin, args) => {
        if (args[0] === 'status') {
          return { stdout: VALID_TS_STATUS_JSON, stderr: '' };
        }
        return { stdout: '{}', stderr: '' };
      },
      spawnChild: (_bin, args) => {
        spawnedArgs.push(args);
        if (spawnedArgs.length === 1) {
          setTimeout(() => {
            fake1.stderr.write(
              'sending serve config: updating config: listener already exists for port 8443\n',
            );
          }, 5);
          return fake1.child;
        }
        setTimeout(() => {
          fake2.stdout.write(
            'Available within your tailnet:\nhttps://my-desktop.tail00000.ts.net:8444/\nPress Ctrl+C to exit.\n',
          );
        }, 5);
        return fake2.child;
      },
      killProcess: (pid, signal) => {
        killedPids.push(pid);
        if (pid === 80811) {
          setTimeout(() => fake1.finish(null, signal), 5);
        } else if (pid === 80812) {
          setTimeout(() => fake2.finish(null, signal), 5);
        }
      },
      stopGraceMs: 50,
    });

    const info = await transport.start(54001);
    assert.deepEqual(spawnedArgs, [
      ['serve', '--https=8443', 'http://127.0.0.1:54001'],
      ['serve', '--https=8444', 'http://127.0.0.1:54001'],
    ]);
    assert.deepEqual(killedPids, [80811]);
    assert.equal(info.httpsPort, 8444);
    assert.equal(info.host, 'my-desktop.tail00000.ts.net:8444');

    await transport.stop();
    assert.deepEqual(killedPids, [80811, 80812]);
  });

  it('tries preferredHttpsPort first and preserves it when available', async () => {
    const fake = createFakeChild(80821);
    const spawnedArgs: string[][] = [];

    const transport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async (_bin, args) => {
        if (args[0] === 'status') {
          return { stdout: VALID_TS_STATUS_JSON, stderr: '' };
        }
        return { stdout: '{}', stderr: '' };
      },
      spawnChild: (_bin, args) => {
        spawnedArgs.push(args);
        setTimeout(() => {
          fake.stdout.write(
            'Available within your tailnet:\nhttps://my-desktop.tail00000.ts.net:8446/\nPress Ctrl+C to exit.\n',
          );
        }, 5);
        return fake.child;
      },
      killProcess: (_pid, signal) => {
        setTimeout(() => fake.finish(null, signal), 5);
      },
    });

    const info = await transport.start(54002, { preferredHttpsPort: 8446 });
    assert.deepEqual(spawnedArgs, [
      ['serve', '--https=8446', 'http://127.0.0.1:54002'],
    ]);
    assert.equal(info.httpsPort, 8446);
    assert.equal(info.origin, 'https://my-desktop.tail00000.ts.net:8446');

    await transport.stop();
  });

  it('explicit options.httpsPort fails directly without falling back', async () => {
    const fake = createFakeChild(80831);
    const spawnedArgs: string[][] = [];

    const transport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async () => ({ stdout: VALID_TS_STATUS_JSON, stderr: '' }),
      spawnChild: (_bin, args) => {
        spawnedArgs.push(args);
        setTimeout(() => {
          fake.stderr.write(
            'sending serve config: updating config: listener already exists for port 8443\n',
          );
          fake.finish(1, null);
        }, 5);
        return fake.child;
      },
    });

    await assert.rejects(
      () => transport.start(54003, { httpsPort: 8443 }),
      /already in use/i,
    );
    assert.deepEqual(spawnedArgs, [
      ['serve', '--https=8443', 'http://127.0.0.1:54003'],
    ]);

    await assert.rejects(
      () => transport.start(54003, { httpsPort: 0 }),
      /Invalid Tailscale HTTPS port/i,
    );
  });

  it('non-conflict error fails immediately without looping through fallback ports', async () => {
    const fake = createFakeChild(80841);
    const spawnedArgs: string[][] = [];

    const transport = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async (_bin, args) => {
        if (args[0] === 'status') {
          return { stdout: VALID_TS_STATUS_JSON, stderr: '' };
        }
        return { stdout: '{}', stderr: '' };
      },
      spawnChild: (_bin, args) => {
        spawnedArgs.push(args);
        setTimeout(() => {
          fake.stdout.write('The Tailscale GUI failed to start: error 3\n');
          fake.finish(1, null);
        }, 5);
        return fake.child;
      },
    });

    await assert.rejects(
      () => transport.start(54004),
      /GUI mode unexpectedly/i,
    );
    assert.deepEqual(spawnedArgs, [
      ['serve', '--https=8443', 'http://127.0.0.1:54004'],
    ]);
  });

  it('throws clear error listing tried ports when every candidate port is occupied', async () => {
    const allBusyTcp: Record<string, { HTTPS: boolean }> = {};
    for (const p of TAILSCALE_HTTPS_FALLBACK_PORTS) {
      allBusyTcp[String(p)] = { HTTPS: true };
    }
    let spawnCount = 0;

    const preflightExhausted = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async (_bin, args) => {
        if (args[0] === 'status') {
          return { stdout: VALID_TS_STATUS_JSON, stderr: '' };
        }
        return { stdout: JSON.stringify({ TCP: allBusyTcp }), stderr: '' };
      },
      spawnChild: () => {
        spawnCount += 1;
        return createFakeChild(80850).child;
      },
    });

    await assert.rejects(
      () => preflightExhausted.start(54005),
      /8443.*8444.*18443/,
    );
    assert.equal(spawnCount, 0);

    const triedOnSpawn: string[][] = [];
    const spawnExhausted = new TailscaleServeTransport({
      resolveBinary: () => '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      isShellWrapper: () => false,
      execFileText: async (_bin, args) => {
        if (args[0] === 'status') {
          return { stdout: VALID_TS_STATUS_JSON, stderr: '' };
        }
        return { stdout: '{}', stderr: '' };
      },
      spawnChild: (_bin, args) => {
        triedOnSpawn.push(args);
        const f = createFakeChild(80860 + triedOnSpawn.length);
        const portArg = args[1] ?? '';
        setTimeout(() => {
          f.stderr.write(`listener already exists for port ${portArg.replace('--https=', '')}\n`);
          f.finish(1, null);
        }, 1);
        return f.child;
      },
    });

    await assert.rejects(
      () => spawnExhausted.start(54006),
      /8443.*8444.*18443/,
    );
    assert.equal(triedOnSpawn.length, TAILSCALE_HTTPS_FALLBACK_PORTS.length);
  });
});

describe('transport: LoopbackTestTransport', () => {
  it('blocks loopback mode unless AGY_MOBILE_ALLOW_LOOPBACK=1', async () => {
    const blocked = new LoopbackTestTransport({});
    await assert.rejects(() => blocked.start(44444), /disabled/i);

    const allowed = new LoopbackTestTransport({ [ENV_ALLOW_LOOPBACK]: '1' });
    const info = await allowed.start(44444);
    assert.equal(info.mode, 'loopback');
    assert.equal(info.origin, 'http://127.0.0.1:44444');
    assert.equal(info.host, '127.0.0.1:44444');
    assert.equal(info.wsUrl, 'ws://127.0.0.1:44444/ws');
    assert.equal(info.isHttps, false);
    await allowed.stop();
    assert.equal(allowed.getInfo(), null);
  });
});
