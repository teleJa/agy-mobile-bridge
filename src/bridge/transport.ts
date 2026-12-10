import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileOptions,
  type SpawnOptions,
} from 'node:child_process';
import { existsSync, openSync, readSync, closeSync } from 'node:fs';
import {
  ENV_ALLOW_LOOPBACK,
  TAILSCALE_HTTPS_FALLBACK_PORTS,
  WS_PATH,
} from '../shared/protocol.js';
import type { TransportInfo, TransportMode } from '../shared/types.js';

export const TAILSCALE_BINARY_CANDIDATES = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  'tailscale',
] as const;

const PROXY_ENV_KEYS = [
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
] as const;

const TAILSCALE_GUI_ERROR_MARKER = 'The Tailscale GUI failed to start';

export interface TailscaleDetectResult {
  available: boolean;
  binaryPath: string | null;
  dnsName: string | null;
  nodeName: string | null;
  tailscaleIp: string | null;
  certDomains: string[];
  error: string | null;
}

export interface TransportStartOptions {
  httpsPort?: number;
  preferredHttpsPort?: number;
  onUnexpectedExit?: (reason: string) => void;
}

export interface TransportProvider {
  readonly mode: TransportMode;
  start(localPort: number, options?: TransportStartOptions): Promise<TransportInfo>;
  stop(): Promise<void>;
  getInfo(): TransportInfo | null;
}

export interface TailscaleProcessDeps {
  resolveBinary?: () => string | null;
  isShellWrapper?: (binPath: string) => boolean;
  execFileText?: (
    file: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeout: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  spawnChild?: (
    file: string,
    args: string[],
    options: SpawnOptions,
  ) => ChildProcess;
  killProcess?: (pid: number, signal: NodeJS.Signals) => void;
  startTimeoutMs?: number;
  stopGraceMs?: number;
}

export function isLoopbackTransportAllowed(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[ENV_ALLOW_LOOPBACK] === '1';
}

/**
 * Builds a clean environment for invoking the Tailscale CLI from a macOS GUI
 * sidecar: strips HTTP(S) proxy variables so Tailscale local calls are never
 * hijacked, and guarantees `TERM` is set so `/Applications/Tailscale.app/...`
 * enters CLI mode instead of attempting GUI launch.
 */
export function buildTailscaleEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of PROXY_ENV_KEYS) {
    delete env[key];
  }
  if (!env.TERM || env.TERM.trim().length === 0) {
    env.TERM = 'dumb';
  }
  return env;
}

export function resolveTailscaleBinary(
  candidates: readonly string[] = TAILSCALE_BINARY_CANDIDATES,
  existsFn: (p: string) => boolean = existsSync,
): string | null {
  for (const candidate of candidates) {
    if (candidate.includes('/')) {
      if (existsFn(candidate)) {
        return candidate;
      }
    } else {
      return candidate;
    }
  }
  return null;
}

/**
 * Detects whether a resolved Tailscale CLI path is a `#!/bin/sh` wrapper
 * (like `/usr/local/bin/tailscale` on macOS, which omits `exec` and would
 * otherwise leave an orphan grandchild process if signaled directly).
 */
export function isShellWrapperScript(binPath: string): boolean {
  if (!binPath.includes('/')) {
    return false;
  }
  let fd: number | null = null;
  try {
    fd = openSync(binPath, 'r');
    const header = Buffer.alloc(2);
    const bytesRead = readSync(fd, header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21; // "#!"
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function defaultExecFileText(
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const execOpts: ExecFileOptions = {
      env: options.env,
      timeout: options.timeout,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    };
    execFile(file, args, execOpts, (err, stdout, stderr) => {
      if (err) {
        const msg =
          typeof stderr === 'string' && stderr.trim().length > 0
            ? stderr.trim()
            : err.message;
        reject(new Error(msg));
        return;
      }
      resolve({
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
      });
    });
  });
}

interface RawTailscaleStatus {
  BackendState?: string;
  MagicDNSSuffix?: string;
  CurrentTailnet?: {
    Name?: string;
    MagicDNSEnabled?: boolean;
  };
  CertDomains?: string[];
  Self?: {
    HostName?: string;
    DNSName?: string;
    TailscaleIPs?: string[];
  };
}

export async function detectTailscale(
  deps: Pick<TailscaleProcessDeps, 'resolveBinary' | 'execFileText'> = {},
): Promise<TailscaleDetectResult> {
  const resolveBin = deps.resolveBinary ?? (() => resolveTailscaleBinary());
  const execText = deps.execFileText ?? defaultExecFileText;

  const binaryPath = resolveBin();
  if (!binaryPath) {
    return {
      available: false,
      binaryPath: null,
      dnsName: null,
      nodeName: null,
      tailscaleIp: null,
      certDomains: [],
      error: 'Tailscale CLI not found. Install Tailscale for macOS and sign in.',
    };
  }

  let stdout: string;
  try {
    const res = await execText(binaryPath, ['status', '--json'], {
      env: buildTailscaleEnv(),
      timeout: 5_000,
    });
    stdout = res.stdout;
  } catch (err) {
    return {
      available: false,
      binaryPath,
      dnsName: null,
      nodeName: null,
      tailscaleIp: null,
      certDomains: [],
      error: `Failed to query Tailscale status: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (stdout.includes(TAILSCALE_GUI_ERROR_MARKER)) {
    return {
      available: false,
      binaryPath,
      dnsName: null,
      nodeName: null,
      tailscaleIp: null,
      certDomains: [],
      error: 'Tailscale CLI attempted GUI launch instead of CLI mode.',
    };
  }

  let parsed: RawTailscaleStatus;
  try {
    parsed = JSON.parse(stdout) as RawTailscaleStatus;
  } catch (err) {
    return {
      available: false,
      binaryPath,
      dnsName: null,
      nodeName: null,
      tailscaleIp: null,
      certDomains: [],
      error: `Invalid JSON from tailscale status: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const dnsName = parsed.Self?.DNSName
    ? parsed.Self.DNSName.replace(/\.$/, '')
    : null;
  const nodeName = parsed.Self?.HostName ?? null;
  const tailscaleIp =
    Array.isArray(parsed.Self?.TailscaleIPs) && parsed.Self.TailscaleIPs.length > 0
      ? parsed.Self.TailscaleIPs[0] ?? null
      : null;
  const certDomains = Array.isArray(parsed.CertDomains)
    ? parsed.CertDomains.filter((d): d is string => typeof d === 'string' && d.length > 0)
    : [];

  if (parsed.BackendState !== 'Running') {
    return {
      available: false,
      binaryPath,
      dnsName,
      nodeName,
      tailscaleIp,
      certDomains,
      error: `Tailscale is not connected (state: ${parsed.BackendState ?? 'unknown'}).`,
    };
  }

  if (parsed.CurrentTailnet?.MagicDNSEnabled === false || !dnsName) {
    return {
      available: false,
      binaryPath,
      dnsName,
      nodeName,
      tailscaleIp,
      certDomains,
      error: 'Tailscale MagicDNS must be enabled on your tailnet to use Tailscale Serve.',
    };
  }

  if (certDomains.length === 0) {
    return {
      available: false,
      binaryPath,
      dnsName,
      nodeName,
      tailscaleIp,
      certDomains,
      error: 'Tailscale HTTPS certificates are not enabled on your tailnet (enable HTTPS in Tailscale admin console).',
    };
  }

  return {
    available: true,
    binaryPath,
    dnsName,
    nodeName,
    tailscaleIp,
    certDomains,
    error: null,
  };
}

function isValidPortNumber(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function extractPortFromServeKey(key: string): number | null {
  const trimmed = key.trim();
  if (!trimmed) {
    return null;
  }
  let rawPort: string | null = null;
  if (/^\d+$/.test(trimmed)) {
    rawPort = trimmed;
  } else {
    const match = trimmed.match(/:(\d+)$/);
    if (match?.[1]) {
      rawPort = match[1];
    }
  }
  if (!rawPort) {
    return null;
  }
  const parsed = Number.parseInt(rawPort, 10);
  return isValidPortNumber(parsed) ? parsed : null;
}

function collectServeConfigPorts(config: unknown, busy: Set<number>): void {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return;
  }
  const record = config as Record<string, unknown>;
  for (const sectionName of ['TCP', 'Web'] as const) {
    const section = record[sectionName];
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      continue;
    }
    for (const [key, value] of Object.entries(section as Record<string, unknown>)) {
      if (value === null || value === undefined) {
        continue;
      }
      const port = extractPortFromServeKey(key);
      if (port !== null) {
        busy.add(port);
      }
    }
  }
}

/**
 * Parses `tailscale serve status --json` output and collects every TCP/Web
 * port currently occupied by either persistent top-level rules or foreground
 * `tailscale serve` sessions (`Foreground.<id>.TCP`/`Web`).
 */
export function parseBusyTailscaleServePorts(jsonText: string): Set<number> {
  const busy = new Set<number>();
  if (!jsonText || jsonText.trim().length === 0) {
    return busy;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return busy;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return busy;
  }

  collectServeConfigPorts(parsed, busy);

  const foreground = (parsed as Record<string, unknown>).Foreground;
  if (foreground && typeof foreground === 'object' && !Array.isArray(foreground)) {
    for (const entry of Object.values(foreground as Record<string, unknown>)) {
      collectServeConfigPorts(entry, busy);
    }
  }

  return busy;
}

export async function getBusyTailscaleServePorts(
  deps: Pick<TailscaleProcessDeps, 'resolveBinary' | 'execFileText'> & {
    binaryPath?: string;
  } = {},
): Promise<Set<number>> {
  const binaryPath =
    deps.binaryPath ?? (deps.resolveBinary ?? (() => resolveTailscaleBinary()))();
  if (!binaryPath) {
    return new Set<number>();
  }
  const execText = deps.execFileText ?? defaultExecFileText;
  try {
    const res = await execText(binaryPath, ['serve', 'status', '--json'], {
      env: buildTailscaleEnv(),
      timeout: 5_000,
    });
    if (res.stdout.includes(TAILSCALE_GUI_ERROR_MARKER)) {
      return new Set<number>();
    }
    return parseBusyTailscaleServePorts(res.stdout);
  } catch {
    return new Set<number>();
  }
}

export function isTailscalePortConflictError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : String(err ?? '');
  const lower = message.toLowerCase();
  return (
    lower.includes('listener already exists for port') ||
    lower.includes('already in use')
  );
}

/**
 * Parses the Tailscale Serve foreground readiness stdout emitted by
 * `tailscale serve --https=<port> http://127.0.0.1:<localPort>`.
 */
export function parseTailscaleServeReadyUrl(stdout: string): string | null {
  const hasReadyCue =
    stdout.includes('Press Ctrl+C to exit.') ||
    stdout.includes('Available within your tailnet:');
  if (!hasReadyCue) {
    return null;
  }
  const match = stdout.match(/https:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/?/);
  if (!match) {
    return null;
  }
  return match[0];
}

export class TailscaleServeTransport implements TransportProvider {
  readonly mode: TransportMode = 'tailscale';

  private readonly deps: TailscaleProcessDeps;
  private child: ChildProcess | null = null;
  private detachedWrapper = false;
  private info: TransportInfo | null = null;
  private stopping = false;

  constructor(deps: TailscaleProcessDeps = {}) {
    this.deps = deps;
  }

  getInfo(): TransportInfo | null {
    return this.info;
  }

  async detect(): Promise<TailscaleDetectResult> {
    return detectTailscale({
      resolveBinary: this.deps.resolveBinary,
      execFileText: this.deps.execFileText,
    });
  }

  async start(
    localPort: number,
    options: TransportStartOptions = {},
  ): Promise<TransportInfo> {
    if (this.child || this.info) {
      await this.stop();
    }

    const isExplicitPort = options.httpsPort !== undefined;
    let candidatePorts: number[];

    if (isExplicitPort) {
      if (!isValidPortNumber(options.httpsPort)) {
        throw new Error(`Invalid Tailscale HTTPS port: ${String(options.httpsPort)}`);
      }
      candidatePorts = [options.httpsPort];
    } else {
      const seen = new Set<number>();
      candidatePorts = [];
      if (isValidPortNumber(options.preferredHttpsPort)) {
        seen.add(options.preferredHttpsPort);
        candidatePorts.push(options.preferredHttpsPort);
      }
      for (const port of TAILSCALE_HTTPS_FALLBACK_PORTS) {
        if (!seen.has(port)) {
          seen.add(port);
          candidatePorts.push(port);
        }
      }
    }

    const detected = await this.detect();
    if (!detected.available || !detected.binaryPath) {
      throw new Error(detected.error ?? 'Tailscale Serve is unavailable.');
    }
    const binaryPath = detected.binaryPath;

    let portsToTry = candidatePorts;
    if (!isExplicitPort) {
      const busyPorts = await getBusyTailscaleServePorts({
        binaryPath,
        execFileText: this.deps.execFileText,
      });
      portsToTry = candidatePorts.filter((port) => !busyPorts.has(port));
      if (portsToTry.length === 0) {
        throw new Error(
          `All candidate Tailscale Serve HTTPS ports are already in use: ${candidatePorts.join(', ')}.`,
        );
      }
    }

    for (const httpsPort of portsToTry) {
      try {
        return await this.startOnPort(localPort, httpsPort, binaryPath, detected, options);
      } catch (err) {
        if (!isExplicitPort && isTailscalePortConflictError(err)) {
          continue;
        }
        throw err;
      }
    }

    throw new Error(
      `All candidate Tailscale Serve HTTPS ports are already in use (tried: ${candidatePorts.join(', ')}).`,
    );
  }

  private async startOnPort(
    localPort: number,
    httpsPort: number,
    binaryPath: string,
    detected: TailscaleDetectResult,
    options: TransportStartOptions,
  ): Promise<TransportInfo> {
    const isWrapperFn = this.deps.isShellWrapper ?? isShellWrapperScript;
    const spawnFn = this.deps.spawnChild ?? spawn;
    const startTimeoutMs = this.deps.startTimeoutMs ?? 10_000;

    const isWrapper = isWrapperFn(binaryPath);
    this.detachedWrapper = isWrapper;
    this.stopping = false;

    const args = ['serve', `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`];
    const child = spawnFn(binaryPath, args, {
      env: buildTailscaleEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: isWrapper,
    });
    this.child = child;

    let readyUrl: string;
    try {
      readyUrl = await new Promise<string>((resolve, reject) => {
        let settled = false;
        let stdoutBuf = '';
        let stderrBuf = '';

        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.stdout?.off('data', onStdout);
          child.stderr?.off('data', onStderr);
          child.off('error', onError);
          child.off('exit', onExit);
          fn();
        };

        const timer = setTimeout(() => {
          finish(() => {
            const detail = stderrBuf.trim() || stdoutBuf.trim();
            reject(
              new Error(
                `Timed out waiting for Tailscale Serve readiness after ${startTimeoutMs}ms${detail ? `: ${detail}` : ''}`,
              ),
            );
          });
        }, startTimeoutMs);
        timer.unref?.();

        const onStdout = (chunk: Buffer | string): void => {
          stdoutBuf += chunk.toString();
          if (stdoutBuf.includes(TAILSCALE_GUI_ERROR_MARKER)) {
            finish(() => {
              reject(new Error('Tailscale binary launched GUI mode unexpectedly.'));
            });
            return;
          }
          const parsedUrl = parseTailscaleServeReadyUrl(stdoutBuf);
          if (parsedUrl) {
            finish(() => resolve(parsedUrl));
          }
        };

        const onStderr = (chunk: Buffer | string): void => {
          stderrBuf += chunk.toString();
          if (isTailscalePortConflictError(stderrBuf)) {
            finish(() => {
              reject(
                new Error(
                  `Tailscale Serve port ${httpsPort} is already in use (${stderrBuf.trim()}).`,
                ),
              );
            });
          }
        };

        const onError = (err: Error): void => {
          finish(() => {
            reject(new Error(`Failed to spawn Tailscale Serve: ${err.message}`));
          });
        };

        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
          finish(() => {
            const detail = stderrBuf.trim() || stdoutBuf.trim();
            reject(
              new Error(
                `Tailscale Serve exited before ready (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ''}`,
              ),
            );
          });
        };

        child.stdout?.on('data', onStdout);
        child.stderr?.on('data', onStderr);
        child.on('error', onError);
        child.on('exit', onExit);
      });
    } catch (err) {
      await this.stop();
      throw err;
    }

    const parsed = new URL(readyUrl);
    const transportInfo: TransportInfo = {
      mode: 'tailscale',
      origin: parsed.origin,
      wsUrl: `wss://${parsed.host}${WS_PATH}`,
      host: parsed.host,
      localPort,
      httpsPort,
      isHttps: true,
      tailscaleNode: detected.nodeName ?? undefined,
      tailscaleIp: detected.tailscaleIp ?? undefined,
    };
    this.info = transportInfo;

    // Drain streams post-ready so child never blocks on full stdio pipe buffers.
    child.stdout?.resume();
    child.stderr?.resume();

    child.once('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.info = null;
      }
      if (!this.stopping && options.onUnexpectedExit) {
        options.onUnexpectedExit(
          `Tailscale Serve exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        );
      }
    });

    return transportInfo;
  }

  async stop(): Promise<void> {
    const child = this.child;
    const isWrapper = this.detachedWrapper;
    this.stopping = true;
    this.child = null;
    this.info = null;
    this.detachedWrapper = false;

    if (!child) {
      return;
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    const stopGraceMs = this.deps.stopGraceMs ?? 2_000;
    const killFn =
      this.deps.killProcess ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));

    const sendSignal = (sig: NodeJS.Signals): void => {
      try {
        if (isWrapper && typeof child.pid === 'number' && child.pid > 0) {
          killFn(-child.pid, sig);
        } else if (typeof child.pid === 'number' && child.pid > 0 && this.deps.killProcess) {
          killFn(child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        // Process already exited.
      }
    };

    const waitForExit = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
    });

    sendSignal('SIGTERM');

    let graceTimer: NodeJS.Timeout | undefined;
    const exitedInGrace = await Promise.race([
      waitForExit.then(() => {
        if (graceTimer) clearTimeout(graceTimer);
        return true;
      }),
      new Promise<boolean>((resolve) => {
        graceTimer = setTimeout(() => resolve(false), stopGraceMs);
      }),
    ]);

    if (!exitedInGrace && child.exitCode === null && child.signalCode === null) {
      sendSignal('SIGKILL');
      let killTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        waitForExit.then(() => {
          if (killTimer) clearTimeout(killTimer);
        }),
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => resolve(), 1_000);
        }),
      ]);
    }
  }
}

export class LoopbackTestTransport implements TransportProvider {
  readonly mode: TransportMode = 'loopback';

  private info: TransportInfo | null = null;
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
  }

  getInfo(): TransportInfo | null {
    return this.info;
  }

  async start(localPort: number): Promise<TransportInfo> {
    if (!isLoopbackTransportAllowed(this.env)) {
      throw new Error(
        `Loopback transport is disabled. Set ${ENV_ALLOW_LOOPBACK}=1 strictly for automated local testing.`,
      );
    }

    const host = `127.0.0.1:${localPort}`;
    const info: TransportInfo = {
      mode: 'loopback',
      origin: `http://${host}`,
      wsUrl: `ws://${host}${WS_PATH}`,
      host,
      localPort,
      isHttps: false,
    };
    this.info = info;
    return info;
  }

  async stop(): Promise<void> {
    this.info = null;
  }
}
