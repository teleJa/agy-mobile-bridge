import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { UPLOAD_IMAGE_FILENAME_RE } from '../../../shared/protocol.js';
import {
  createDesktopSyncBackend,
  DESKTOP_SYNC_CAPABILITIES,
  detectUploadedImageType,
  extractMobileAttachedImages,
  extractReferencedLocalImagePathsFromText,
  extractUploadedImages,
  parseTranscriptJsonl,
  parseTranscriptLine,
  safeResolveArtifactPath,
  stripMobileAttachedImages,
  UnsupportedMediaTypeError,
  unwrapUserRequest,
} from '../desktop-sync.js';
import type { TranscriptUpdateEvent } from '../types.js';

describe('desktop-sync transcript parsing (empirical Stage 1 formats)', () => {
  it('unwraps USER_INPUT <USER_REQUEST> and strips <ADDITIONAL_METADATA>', () => {
    const line = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-03T02:52:21Z',
      content:
        '<USER_REQUEST>\nReply with only OK\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-03T10:52:21+08:00.\n</ADDITIONAL_METADATA>',
    });
    const entry = parseTranscriptLine(line);
    assert.ok(entry);
    assert.equal(entry.stepIndex, 0);
    assert.equal(entry.type, 'USER_INPUT');
    assert.equal(entry.role, 'user');
    assert.equal(entry.content, 'Reply with only OK');
    assert.equal(entry.images, undefined);
    assert.ok(entry.rawContent?.includes('<ADDITIONAL_METADATA>'));
  });

  it('extracts single and multiple user-uploaded image paths from USER_INPUT <ADDITIONAL_METADATA>', () => {
    const singleLine = JSON.stringify({
      step_index: 5,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-08T07:19:07Z',
      content: [
        '<USER_REQUEST>',
        'Please inspect this screenshot.',
        '</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        'The current local time is: 2026-12-08T15:19:07+08:00.',
        '',
        'The user has uploaded 1 image(s):',
        '- /workspace/brain/conv-demo/.user_uploaded/media_001.jpg',
        'You can embed this image in an artifact if you need the USER to review it.',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
    });
    const singleEntry = parseTranscriptLine(singleLine);
    assert.ok(singleEntry);
    assert.equal(singleEntry.content, 'Please inspect this screenshot.');
    assert.deepEqual(singleEntry.images, [
      {
        src: '/workspace/brain/conv-demo/.user_uploaded/media_001.jpg',
        alt: 'media_001.jpg',
      },
    ]);

    const multiRaw = [
      '<USER_REQUEST>\nCompare both frames\n</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The user has uploaded 2 image(s):',
      '- /workspace/brain/conv-demo/.user_uploaded/frame_a.png',
      '- /workspace/brain/conv-demo/.user_uploaded/frame_b.webp',
      '- /workspace/brain/conv-demo/.user_uploaded/frame_a.png',
      '- /workspace/brain/conv-demo/.user_uploaded/ignored.txt',
      'You can embed these images in an artifact if you need the USER to review them.',
      '</ADDITIONAL_METADATA>',
    ].join('\n');
    const extracted = extractUploadedImages(multiRaw);
    assert.deepEqual(extracted, [
      { src: '/workspace/brain/conv-demo/.user_uploaded/frame_a.png', alt: 'frame_a.png' },
      { src: '/workspace/brain/conv-demo/.user_uploaded/frame_b.webp', alt: 'frame_b.webp' },
    ]);
  });

  it('normalizes Mobile Connect SYSTEM_MESSAGE into user role with viaMobile=true', () => {
    const line = JSON.stringify({
      step_index: 2,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-03T02:52:24Z',
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T02:52:24Z sender=agy-mobile-bridge/bridge title=Mobile Connect priority=MESSAGE_PRIORITY_HIGH content=Reply with only PONG\nSecond line\n</SYSTEM_MESSAGE>',
    });
    const entry = parseTranscriptLine(line);
    assert.ok(entry);
    assert.equal(entry.role, 'user');
    assert.equal(entry.viaMobile, true);
    assert.equal(entry.content, 'Reply with only PONG\nSecond line');
  });

  it('keeps non-mobile SYSTEM_MESSAGE as role=system', () => {
    const line = JSON.stringify({
      step_index: 1,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-03T02:52:22Z',
      content:
        'The following is a <SYSTEM_MESSAGE>.\n\n<SYSTEM_MESSAGE>\n[board] new message #4\n</SYSTEM_MESSAGE>',
    });
    const entry = parseTranscriptLine(line);
    assert.ok(entry);
    assert.equal(entry.role, 'system');
    assert.equal(entry.viaMobile, undefined);
    assert.equal(entry.content, '[board] new message #4');
  });

  it('extracts and strips <MOBILE_ATTACHED_IMAGES> for mobile SYSTEM_MESSAGE (text+images and image-only) and USER_INPUT', () => {
    const mobileWithText = JSON.stringify({
      step_index: 6,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-11T05:40:00Z',
      content: [
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
        '',
        '<SYSTEM_MESSAGE>',
        '[Message] timestamp=2026-12-11T05:40:00Z sender=agy-mobile-bridge/bridge title=Mobile Connect priority=MESSAGE_PRIORITY_HIGH content=请分析这两张截图',
        '',
        '<MOBILE_ATTACHED_IMAGES>',
        'The user attached 2 image(s) from Mobile Connect. Use `read_file` on each absolute path below to inspect them:',
        '- /workspace/brain/conv-1/.user_uploaded/mobile_1700000000000_abcdef012345.png',
        '- /workspace/brain/conv-1/.user_uploaded/mobile_1700000000001_123456789abc.webp',
        '- /workspace/brain/conv-1/.user_uploaded/mobile_1700000000000_abcdef012345.png',
        '- /workspace/brain/conv-1/.user_uploaded/not-an-image.txt',
        '</MOBILE_ATTACHED_IMAGES>',
        '</SYSTEM_MESSAGE>',
      ].join('\n'),
    });
    const entryWithText = parseTranscriptLine(mobileWithText);
    assert.ok(entryWithText);
    assert.equal(entryWithText.role, 'user');
    assert.equal(entryWithText.viaMobile, true);
    assert.equal(entryWithText.content, '请分析这两张截图');
    assert.ok(entryWithText.rawContent?.includes('<MOBILE_ATTACHED_IMAGES>'));
    assert.deepEqual(entryWithText.images, [
      {
        src: '/workspace/brain/conv-1/.user_uploaded/mobile_1700000000000_abcdef012345.png',
        alt: 'mobile_1700000000000_abcdef012345.png',
      },
      {
        src: '/workspace/brain/conv-1/.user_uploaded/mobile_1700000000001_123456789abc.webp',
        alt: 'mobile_1700000000001_123456789abc.webp',
      },
    ]);

    const mobileImageOnly = JSON.stringify({
      step_index: 7,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-11T05:41:00Z',
      content: [
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
        '',
        '<SYSTEM_MESSAGE>',
        '[Message] timestamp=2026-12-11T05:41:00Z sender=agy-mobile-bridge/bridge title=Mobile Connect priority=MESSAGE_PRIORITY_HIGH content=<MOBILE_ATTACHED_IMAGES>',
        'The user sent 1 image(s) from Mobile Connect without extra text. Use `read_file` on each absolute path below to inspect them:',
        '- /workspace/brain/conv-1/.user_uploaded/mobile_1700000000002_deadbeef1234.jpg',
        '</MOBILE_ATTACHED_IMAGES>',
        '</SYSTEM_MESSAGE>',
      ].join('\n'),
    });
    const entryImageOnly = parseTranscriptLine(mobileImageOnly);
    assert.ok(entryImageOnly);
    assert.equal(entryImageOnly.role, 'user');
    assert.equal(entryImageOnly.viaMobile, true);
    assert.equal(entryImageOnly.content, '');
    assert.ok(entryImageOnly.rawContent?.includes('<MOBILE_ATTACHED_IMAGES>'));
    assert.deepEqual(entryImageOnly.images, [
      {
        src: '/workspace/brain/conv-1/.user_uploaded/mobile_1700000000002_deadbeef1234.jpg',
        alt: 'mobile_1700000000002_deadbeef1234.jpg',
      },
    ]);

    const userInputMerged = JSON.stringify({
      step_index: 8,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-11T05:42:00Z',
      content: [
        '<USER_REQUEST>',
        'Compare these',
        '',
        '<MOBILE_ATTACHED_IMAGES>',
        '- /workspace/brain/conv-1/.user_uploaded/mobile_1700000000003_aaaa1111bbbb.gif',
        '- /workspace/brain/conv-1/.user_uploaded/desktop_01.png',
        '</MOBILE_ATTACHED_IMAGES>',
        '</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        'The user has uploaded 1 image(s):',
        '- /workspace/brain/conv-1/.user_uploaded/desktop_01.png',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
    });
    const entryUserMerged = parseTranscriptLine(userInputMerged);
    assert.ok(entryUserMerged);
    assert.equal(entryUserMerged.content, 'Compare these');
    assert.deepEqual(entryUserMerged.images, [
      {
        src: '/workspace/brain/conv-1/.user_uploaded/desktop_01.png',
        alt: 'desktop_01.png',
      },
      {
        src: '/workspace/brain/conv-1/.user_uploaded/mobile_1700000000003_aaaa1111bbbb.gif',
        alt: 'mobile_1700000000003_aaaa1111bbbb.gif',
      },
    ]);

    assert.equal(stripMobileAttachedImages('Plain text'), 'Plain text');
    assert.deepEqual(extractMobileAttachedImages('No tags here'), []);
  });

  it('detects magic bytes for PNG/JPEG/GIF/WebP and rejects SVG/text/HTML/truncated/empty buffers', () => {
    assert.deepEqual(
      detectUploadedImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
      { ext: 'png', mimeType: 'image/png' },
    );
    assert.deepEqual(detectUploadedImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])), {
      ext: 'jpg',
      mimeType: 'image/jpeg',
    });
    assert.deepEqual(detectUploadedImageType(Buffer.from('GIF87a\x01\x00', 'ascii')), {
      ext: 'gif',
      mimeType: 'image/gif',
    });
    assert.deepEqual(detectUploadedImageType(Buffer.from('GIF89a\x01\x00', 'ascii')), {
      ext: 'gif',
      mimeType: 'image/gif',
    });
    assert.deepEqual(detectUploadedImageType(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'ascii')), {
      ext: 'webp',
      mimeType: 'image/webp',
    });

    const invalidPayloads: Array<[string, Buffer]> = [
      ['empty buffer', Buffer.alloc(0)],
      ['SVG markup', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
      ['HTML document', Buffer.from('<!doctype html><html><body>hi</body></html>')],
      ['plain text', Buffer.from('hello world')],
      ['truncated PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
      ['truncated JPEG', Buffer.from([0xff, 0xd8])],
      ['truncated GIF', Buffer.from('GIF89', 'ascii')],
      ['non-WEBP RIFF', Buffer.from('RIFF\x00\x00\x00\x00WAVE', 'ascii')],
    ];
    for (const [label, buf] of invalidPayloads) {
      assert.throws(
        () => detectUploadedImageType(buf),
        (err: unknown) =>
          err instanceof UnsupportedMediaTypeError && err.code === 'UNSUPPORTED_MEDIA_TYPE',
        `Expected UnsupportedMediaTypeError for ${label}`,
      );
    }
  });

  it('parses PLANNER_RESPONSE with thinking, usage, and JSON-stringified tool_calls args', () => {
    const line = JSON.stringify({
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-03T02:55:00Z',
      model: 'gemini-4-neon-xhigh',
      thinking: 'Let me read the file first.',
      content: 'Reading file now.',
      input_tokens: 13954,
      cache_read_tokens: 10156,
      output_tokens: 42,
      tool_calls: [
        {
          name: 'read_file',
          args: {
            Path: '"/workspace/file.ts"',
            StartLine: '1',
            RawNonJson: 'unquoted_value',
          },
        },
      ],
    });
    const entry = parseTranscriptLine(line);
    assert.ok(entry);
    assert.equal(entry.role, 'assistant');
    assert.equal(entry.model, 'gemini-4-neon-xhigh');
    assert.equal(entry.thinking, 'Let me read the file first.');
    assert.deepEqual(entry.usage, {
      inputTokens: 13954,
      cacheReadTokens: 10156,
      outputTokens: 42,
    });
    assert.equal(entry.toolCalls?.length, 1);
    assert.equal(entry.toolCalls?.[0].name, 'read_file');
    assert.deepEqual(entry.toolCalls?.[0].args, {
      Path: '/workspace/file.ts',
      StartLine: 1,
      RawNonJson: 'unquoted_value',
    });
    assert.equal(entry.toolCalls?.[0].rawArgs?.Path, '"/workspace/file.ts"');
  });

  it('parses GENERIC as tool and ERROR_MESSAGE as error, skipping malformed lines', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-03T02:55:01Z',
        content: 'tool stdout here',
      }),
      '{this is torn json',
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-03T02:55:02Z',
        error: { message: 'Rate limit reached' },
      }),
    ].join('\n');

    const entries = parseTranscriptJsonl(jsonl);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].role, 'tool');
    assert.equal(entries[0].content, 'tool stdout here');
    assert.equal(entries[1].role, 'error');
    assert.equal(entries[1].content, 'Rate limit reached');
    assert.equal(unwrapUserRequest('plain message'), 'plain message');
  });
});

describe('desktop-sync backend end-to-end with temp fixtures & mock LS', () => {
  let rootTmp: string;
  let appDataDir: string;
  let configDir: string;
  let gitRepoDir: string;
  let otherProjectDir: string;
  let outsideSecretFile: string;
  let outsideImageFile: string;
  let mockServer: http.Server;
  let lsAddress: string;
  const csrfToken = 'test-csrf-token-123';
  const convId = '11111111-2222-3333-4444-555555555555';
  const subagentConvId = '22222222-3333-4444-5555-666666666666';
  const otherProjectConvId = '33333333-4444-5555-6666-777777777777';
  const projectId = 'proj-test-001';
  const otherProjectId = 'proj-other-002';
  let mockRunState = 'RUN_STATE_IDLE';
  const recordedListCalls: Array<Record<string, unknown>> = [];
  const recordedCreateCalls: Array<Record<string, unknown>> = [];

  before(async () => {
    rootTmp = mkdtempSync(join(tmpdir(), 'agy-desktop-sync-test-'));
    appDataDir = join(rootTmp, 'antigravity');
    configDir = join(rootTmp, 'config');
    gitRepoDir = join(rootTmp, 'sample-repo');
    otherProjectDir = join(rootTmp, 'other-repo');
    outsideSecretFile = join(rootTmp, 'outside-secret.txt');
    outsideImageFile = join(rootTmp, 'outside-secret.png');

    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', convId, '.system_generated', 'logs'), {
      recursive: true,
    });
    mkdirSync(join(appDataDir, 'brain', convId, 'scratch'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', convId, '.user_uploaded'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', subagentConvId), { recursive: true });
    mkdirSync(join(gitRepoDir, 'docs'), { recursive: true });
    mkdirSync(join(otherProjectDir, 'docs'), { recursive: true });
    writeFileSync(outsideSecretFile, 'TOP_SECRET_OUTSIDE');
    writeFileSync(outsideImageFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // Create sample git repo with committed file + unstaged edit + untracked file
    execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
    writeFileSync(join(gitRepoDir, 'hello.txt'), 'line 1\nline 2\n');
    execFileSync('git', ['add', 'hello.txt'], { cwd: gitRepoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });
    writeFileSync(join(gitRepoDir, 'hello.txt'), 'line 1\nline 2 modified\n');
    writeFileSync(join(gitRepoDir, 'untracked.txt'), 'new file\n');

    // Project JSONs
    writeFileSync(
      join(configDir, 'projects', `${projectId}.json`),
      JSON.stringify({
        id: projectId,
        name: 'Sample Repo',
        projectResources: {
          resources: [
            {
              gitFolder: {
                folderUri: pathToFileURL(gitRepoDir).toString(),
                defaultBranch: 'main',
              },
            },
          ],
        },
      }),
    );
    writeFileSync(
      join(configDir, 'projects', `${otherProjectId}.json`),
      JSON.stringify({
        id: otherProjectId,
        name: 'Other Repo',
        projectResources: {
          resources: [
            {
              folderUri: pathToFileURL(otherProjectDir).toString(),
            },
          ],
        },
      }),
    );
    // Corrupt project JSON should be skipped gracefully
    writeFileSync(join(configDir, 'projects', 'corrupt.json'), '{broken');

    // Artifacts + media fixtures + symlink escape fixtures
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    writeFileSync(join(appDataDir, 'brain', convId, 'plan.md'), '# Plan\nHello world');
    writeFileSync(join(appDataDir, 'brain', convId, 'reply shot.png'), pngBytes);
    writeFileSync(join(appDataDir, 'brain', convId, 'scratch', 'tmp.md'), 'hidden scratch');
    writeFileSync(join(appDataDir, 'brain', convId, 'scratch', 'scratch-shot.png'), pngBytes);
    writeFileSync(
      join(appDataDir, 'brain', convId, '.user_uploaded', 'uploaded-photo.jpg'),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    );
    writeFileSync(
      join(appDataDir, 'brain', subagentConvId, 'worker-shot.webp'),
      Buffer.from('RIFF\x00\x00\x00\x00WEBP'),
    );
    writeFileSync(join(gitRepoDir, 'docs', 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFileSync(join(gitRepoDir, 'docs', 'source.ts'), 'export const x = 1;');
    writeFileSync(join(otherProjectDir, 'docs', 'other-proj.png'), pngBytes);
    writeFileSync(join(appDataDir, 'brain', convId, 'oversized.png'), '');
    truncateSync(join(appDataDir, 'brain', convId, 'oversized.png'), 21 * 1024 * 1024);

    symlinkSync(outsideSecretFile, join(appDataDir, 'brain', convId, 'escape-link.md'));
    symlinkSync(outsideImageFile, join(appDataDir, 'brain', convId, 'escape-img.png'));
    symlinkSync(
      join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
      join(appDataDir, 'brain', convId, 'sneaky-transcript.png'),
    );

    // Initial transcript.jsonl + transcript_full.jsonl
    writeFileSync(
      join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-03T03:00:00Z',
          content: '<USER_REQUEST>\nHello desktop\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-03T03:00:01Z',
          content: 'truncated...',
          truncated_fields: ['content'],
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'FULL_EXPANDED_TOOL_OUTPUT',
      }) + '\n',
    );

    // Mock Connect LanguageServer ConversationService
    mockServer = http.createServer((req, res) => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'permission_denied', message: 'bad csrf' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          recordedListCalls.push(body);
          const allConversations = [
            {
              id: convId,
              metadata: { projectId, createTime: '2026-12-03T03:00:00Z' },
              annotations: { title: 'Test Conv', pinned: true },
              state: {
                summary: 'Summary fallback',
                runState: mockRunState,
                updateTime: '2026-12-03T03:00:02Z',
              },
            },
            {
              id: otherProjectConvId,
              metadata: { projectId: otherProjectId, createTime: '2026-12-03T02:00:00Z' },
              annotations: { title: 'Other Project Conv' },
              state: {
                summary: 'Other project thread',
                runState: 'RUN_STATE_IDLE',
                updateTime: '2026-12-03T02:05:00Z',
              },
            },
            {
              id: '44444444-5555-6666-7777-888888888888',
              metadata: { projectId: 'outside-of-project', createTime: '2026-12-03T01:00:00Z' },
              annotations: { title: 'Standalone Conv' },
              state: {
                summary: 'Unassociated chat',
                runState: 'RUN_STATE_IDLE',
                updateTime: '2026-12-03T01:05:00Z',
              },
            },
          ];
          const filtered =
            typeof body.projectId === 'string' && body.projectId
              ? allConversations.filter((c) => c.metadata.projectId === body.projectId)
              : allConversations;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations: filtered,
              ...(body.pageToken === 'page-1' ? { nextPageToken: 'page-2' } : {}),
            }),
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          if (body.conversationId !== convId) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'not_found', message: 'not found' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: convId,
              metadata: { projectId, createTime: '2026-12-03T03:00:00Z' },
              annotations: { title: 'Test Conv' },
              state: { runState: mockRunState, updateTime: '2026-12-03T03:00:02Z' },
            }),
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/CreateConversation') {
          recordedCreateCalls.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversation: {
                id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                metadata: {
                  projectId: (body.projectId as string) || 'outside-of-project',
                  createTime: '2026-12-03T03:05:00Z',
                },
                annotations: { title: (body.title as string) || '' },
                state: { runState: 'RUN_STATE_RUNNING' },
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolvePromise) => {
      mockServer.listen(0, '127.0.0.1', () => resolvePromise());
    });
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === 'object');
    lsAddress = `127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolvePromise) => mockServer.close(() => resolvePromise()));
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it('lists projects, conversations, creates conversation, and expands truncated transcript fields', async () => {
    const backend = createDesktopSyncBackend({ lsAddress, csrfToken, appDataDir, configDir });
    assert.deepEqual(backend.capabilities, DESKTOP_SYNC_CAPABILITIES);

    const projects = await backend.listProjects();
    assert.equal(projects.length, 2);
    const sampleProj = projects.find((p) => p.id === projectId);
    assert.ok(sampleProj);
    assert.equal(sampleProj.folders[0].isGit, true);

    const list = await backend.listConversations();
    assert.equal(list.conversations.length, 3);
    assert.equal(list.conversations[0].projectName, 'Sample Repo');
    assert.equal(list.conversations[0].pinned, true);
    assert.equal(list.conversations[1].projectName, 'Other Repo');
    assert.equal(list.conversations[2].projectName, '未归属项目');

    // Filtered projectId forwarding, whitespace trimming, pageSize clamping, pagination
    recordedListCalls.length = 0;
    const filteredOther = await backend.listConversations({
      projectId: `  ${otherProjectId}  `,
      pageSize: 250,
      pageToken: ' page-1 ',
      includeArchived: true,
    });
    assert.equal(filteredOther.conversations.length, 1);
    assert.equal(filteredOther.conversations[0].id, otherProjectConvId);
    assert.equal(filteredOther.conversations[0].projectName, 'Other Repo');
    assert.equal(filteredOther.nextPageToken, 'page-2');
    assert.deepEqual(recordedListCalls[0], {
      pageSize: 100,
      includeArchived: true,
      projectId: otherProjectId,
      pageToken: 'page-1',
    });

    const filteredOutside = await backend.listConversations({ projectId: 'outside-of-project' });
    assert.equal(filteredOutside.conversations.length, 1);
    assert.equal(filteredOutside.conversations[0].projectId, 'outside-of-project');
    assert.equal(filteredOutside.conversations[0].projectName, '未归属项目');

    const created = await backend.createConversation({
      projectId,
      model: 'flash_lite',
      title: 'New Mobile Chat',
      prompt: 'Hi from phone',
    });
    assert.equal(created.id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.equal(created.runState, 'RUN_STATE_RUNNING');

    const transcript = await backend.getTranscript(convId);
    assert.equal(transcript.entries.length, 2);
    assert.equal(transcript.entries[0].content, 'Hello desktop');
    assert.equal(transcript.entries[1].content, 'FULL_EXPANDED_TOOL_OUTPUT');

    await backend.dispose?.();
  });

  it('enforces artifact containment and blocks traversal & symlink escapes', async () => {
    const backend = createDesktopSyncBackend({ lsAddress, csrfToken, appDataDir, configDir });
    const brainDir = join(appDataDir, 'brain', convId);

    const list = await backend.listArtifacts(convId);
    assert.ok(list.some((a) => a.relativePath === 'plan.md'));
    assert.equal(list.some((a) => a.relativePath.includes('escape-link')), false);
    assert.equal(list.some((a) => a.relativePath.includes('scratch')), false);

    const plan = await backend.readArtifact(convId, 'plan.md');
    assert.equal(plan.encoding, 'utf8');
    assert.equal(plan.content, '# Plan\nHello world');

    assert.throws(() => safeResolveArtifactPath(brainDir, '../outside-secret.txt'));
    assert.throws(() => safeResolveArtifactPath(brainDir, '.system_generated/logs/transcript.jsonl'));
    assert.throws(() => safeResolveArtifactPath(brainDir, 'scratch/tmp.md'));
    assert.throws(() => safeResolveArtifactPath(brainDir, 'escape-link.md'));
    await assert.rejects(() => backend.readArtifact(convId, 'escape-link.md'));

    await backend.dispose?.();
  });

  it('resolves allowed media images securely and blocks traversal, symlinks, non-images, and oversized files', async () => {
    const backend = createDesktopSyncBackend({ lsAddress, csrfToken, appDataDir, configDir });

    const brainShotAbs = join(appDataDir, 'brain', convId, 'reply shot.png');
    const fromAbs = await backend.readMedia(convId, brainShotAbs);
    assert.equal(fromAbs.mimeType, 'image/png');
    assert.equal(fromAbs.fileName, 'reply shot.png');

    // file:// URI with percent-encoded space
    const fromFileUrl = await backend.readMedia(convId, pathToFileURL(brainShotAbs).toString());
    assert.equal(fromFileUrl.mimeType, 'image/png');
    assert.equal(fromFileUrl.fileName, 'reply shot.png');

    // Relative filename in conv brain dir, scratch/, .user_uploaded/, and project folder
    const fromRelBrain = await backend.readMedia(convId, 'reply shot.png');
    assert.equal(fromRelBrain.fileName, 'reply shot.png');

    const fromRelScratch = await backend.readMedia(convId, 'scratch-shot.png');
    assert.equal(fromRelScratch.fileName, 'scratch-shot.png');

    const fromRelUpload = await backend.readMedia(convId, 'uploaded-photo.jpg');
    assert.equal(fromRelUpload.mimeType, 'image/jpeg');

    // Subagent brain dir screenshot (absolute path under brain/)
    const subagentShot = join(appDataDir, 'brain', subagentConvId, 'worker-shot.webp');
    const fromSubagent = await backend.readMedia(convId, subagentShot);
    assert.equal(fromSubagent.mimeType, 'image/webp');
    assert.equal(fromSubagent.fileName, 'worker-shot.webp');

    // Conversation's own project folder image (both absolute and relative)
    const projSvgAbs = join(gitRepoDir, 'docs', 'diagram.svg');
    const fromProjAbs = await backend.readMedia(convId, projSvgAbs);
    assert.equal(fromProjAbs.mimeType, 'image/svg+xml');

    const fromProjRel = await backend.readMedia(convId, 'docs/diagram.svg');
    assert.equal(fromProjRel.mimeType, 'image/svg+xml');

    // Different project's folder image -> FORBIDDEN
    await assert.rejects(
      () => backend.readMedia(convId, join(otherProjectDir, 'docs', 'other-proj.png')),
      (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
    );

    // Path traversal -> FORBIDDEN
    for (const badPath of [
      '../outside-secret.png',
      '../../outside-secret.png',
      '..%2Foutside-secret.png',
      outsideImageFile,
      pathToFileURL(outsideImageFile).toString(),
      'https://example.com/img.png',
    ]) {
      await assert.rejects(
        () => backend.readMedia(convId, badPath),
        (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
        `Expected FORBIDDEN for ${badPath}`,
      );
    }

    // Symlink escape to outside image -> FORBIDDEN
    await assert.rejects(
      () => backend.readMedia(convId, 'escape-img.png'),
      (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => backend.readMedia(convId, join(appDataDir, 'brain', convId, 'escape-img.png')),
      (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
    );

    // Symlink inside brain pointing to non-image transcript.jsonl -> FORBIDDEN
    await assert.rejects(
      () => backend.readMedia(convId, 'sneaky-transcript.png'),
      (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
    );

    // Non-image files inside brain or project folder -> FORBIDDEN
    for (const nonImg of [
      'plan.md',
      join(gitRepoDir, 'docs', 'source.ts'),
      join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
    ]) {
      await assert.rejects(
        () => backend.readMedia(convId, nonImg),
        (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
        `Expected FORBIDDEN for non-image ${nonImg}`,
      );
    }

    // Missing file inside allowed root -> NOT_FOUND
    await assert.rejects(
      () => backend.readMedia(convId, 'does-not-exist.png'),
      (err: unknown) => (err as { code?: string }).code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => backend.readMedia(convId, join(appDataDir, 'brain', convId, 'missing.png')),
      (err: unknown) => (err as { code?: string }).code === 'NOT_FOUND',
    );

    // Oversized image (> 20 MiB) -> PAYLOAD_TOO_LARGE
    await assert.rejects(
      () => backend.readMedia(convId, 'oversized.png'),
      (err: unknown) => (err as { code?: string }).code === 'PAYLOAD_TOO_LARGE',
    );

    await backend.dispose?.();
  });

  it('reads git status and unified diff cleanly', async () => {
    const backend = createDesktopSyncBackend({ lsAddress, csrfToken, appDataDir, configDir });
    const gitDiff = await backend.getGitDiff(projectId);
    assert.equal(gitDiff.projectId, projectId);
    assert.equal(gitDiff.folders.length, 1);
    const folder = gitDiff.folders[0];
    assert.equal(folder.branch, 'main');
    assert.equal(folder.clean, false);
    assert.ok(folder.files.some((f) => f.path === 'hello.txt' && f.unstaged));
    assert.ok(folder.files.some((f) => f.path === 'untracked.txt' && f.untracked));
    assert.ok(folder.diff.includes('+line 2 modified'));

    const unassociated = await backend.getGitDiff('outside-of-project');
    assert.equal(unassociated.projectId, 'outside-of-project');
    assert.equal(unassociated.projectName, '未归属项目');
    assert.deepEqual(unassociated.folders, []);

    await backend.dispose?.();
  });

  it('streams incremental transcript appends and runState changes via subscribeTranscript', async () => {
    const backend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      appDataDir,
      configDir,
      runStatePollMs: 120,
      watchFallbackPollMs: 120,
    });

    const events: TranscriptUpdateEvent[] = [];
    const unsubscribe = backend.subscribeTranscript(
      convId,
      (evt) => {
        events.push(evt);
      },
      { afterStepIndex: 1 },
    );

    // Append a new step and flip runState
    mockRunState = 'RUN_STATE_RUNNING';
    appendFileSync(
      join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T03:00:05Z',
        content: 'Live appended response',
      }) + '\n',
    );

    await new Promise<void>((resolvePromise) => {
      const check = setInterval(() => {
        if (
          events.some((e) => e.entries.some((x) => x.stepIndex === 2)) &&
          events.some((e) => e.runState === 'RUN_STATE_RUNNING')
        ) {
          clearInterval(check);
          resolvePromise();
        }
      }, 40);
      setTimeout(() => {
        clearInterval(check);
        resolvePromise();
      }, 2000);
    });

    unsubscribe();
    mockRunState = 'RUN_STATE_IDLE';

    assert.ok(
      events.some((e) => e.entries.some((x) => x.stepIndex === 2 && x.content === 'Live appended response')),
      'Expected incremental step_index 2 event',
    );
    assert.ok(
      events.some((e) => e.runState === 'RUN_STATE_RUNNING'),
      'Expected RUN_STATE_RUNNING notification',
    );

    await backend.dispose?.();
  });

  it('invokes agentapi send-message with exact safe args without shell interpolation', async () => {
    const fakeBin = join(rootTmp, 'fake-agentapi.mjs');
    const capturedPath = join(rootTmp, 'captured-args.json');
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ argv: process.argv.slice(2), ls: process.env.ANTIGRAVITY_LS_ADDRESS, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN, proxy: process.env.https_proxy ?? null }));\nprocess.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: process.argv[6], content: process.argv[7] } } }));\n`,
      { mode: 0o755 },
    );

    const backend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      agentApiExe: fakeBin,
      appDataDir,
      configDir,
    });
    const res = await backend.sendMessage(convId, 'Hello $(whoami) & `test`');
    assert.equal(res.conversationId, convId);
    assert.equal(res.delivered, true);

    const { readFileSync } = await import('node:fs');
    const captured = JSON.parse(readFileSync(capturedPath, 'utf8')) as {
      argv: string[];
      ls: string;
      csrf: string;
      proxy: string | null;
    };
    assert.deepEqual(captured.argv, [
      'agentapi',
      'send-message',
      '--as-user',
      convId,
      'Hello $(whoami) & `test`',
    ]);
    assert.equal(captured.ls, lsAddress);
    assert.equal(captured.csrf, csrfToken);
    assert.equal(captured.proxy, null);
    await backend.dispose?.();
  });

  it('falls back to legacy --title delivery when --as-user is unsupported, and propagates unrelated errors', async () => {
    const fakeFallbackBin = join(rootTmp, 'fake-agentapi-fallback.mjs');
    const callsPath = join(rootTmp, 'fallback-calls.jsonl');
    writeFileSync(
      fakeFallbackBin,
      [
        '#!/usr/bin/env node',
        "import { appendFileSync } from 'node:fs';",
        'const argv = process.argv.slice(2);',
        `appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(argv) + '\\n');`,
        'if (argv.includes("--as-user")) {',
        '  process.stdout.write(JSON.stringify({ response: {}, error: "--as-user can only be used by a sidecar, such as a scheduled automation" }));',
        '  process.exit(1);',
        '}',
        'process.stdout.write(JSON.stringify({ ok: true }));',
      ].join('\n'),
      { mode: 0o755 },
    );

    const backend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      agentApiExe: fakeFallbackBin,
      appDataDir,
      configDir,
    });
    const res = await backend.sendMessage(convId, 'Fallback message');
    assert.equal(res.delivered, true);

    const calls = readFileSync(callsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], ['agentapi', 'send-message', '--as-user', convId, 'Fallback message']);
    assert.deepEqual(calls[1], [
      'agentapi',
      'send-message',
      '--title',
      'Mobile Connect',
      convId,
      'Fallback message',
    ]);

    // Unrelated error (e.g., conversation not found) must NOT fall back and retry
    const fakeErrBin = join(rootTmp, 'fake-agentapi-err.mjs');
    const errCallsPath = join(rootTmp, 'err-calls.jsonl');
    writeFileSync(
      fakeErrBin,
      [
        '#!/usr/bin/env node',
        "import { appendFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(errCallsPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
        'process.stderr.write("conversation not found\\n");',
        'process.exit(1);',
      ].join('\n'),
      { mode: 0o755 },
    );
    const errBackend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      agentApiExe: fakeErrBin,
      appDataDir,
      configDir,
    });
    await assert.rejects(() => errBackend.sendMessage(convId, 'Should fail once'));
    const errCalls = readFileSync(errCallsPath, 'utf8').trim().split('\n');
    assert.equal(errCalls.length, 1);

    await backend.dispose?.();
    await errBackend.dispose?.();
  });

  it('supports createConversation with deferInitialPrompt: true and still rejects empty prompt otherwise', async () => {
    const backend = createDesktopSyncBackend({ lsAddress, csrfToken, appDataDir, configDir });

    await assert.rejects(
      () => backend.createConversation({ projectId, model: 'flash', prompt: '   ' }),
      (err: unknown) =>
        (err as { code?: string }).code === 'INVALID_ARGUMENT' &&
        /Prompt cannot be empty/i.test((err as Error).message),
    );

    recordedCreateCalls.length = 0;
    const created = await backend.createConversation({
      projectId,
      model: 'flash',
      title: 'Deferred Image Chat',
      prompt: '',
      deferInitialPrompt: true,
    });
    assert.equal(created.id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.equal(recordedCreateCalls.length, 1);
    assert.equal('prompt' in recordedCreateCalls[0], false);
    assert.equal(recordedCreateCalls[0].model, 'flash');
    assert.equal(recordedCreateCalls[0].projectId, projectId);
    assert.equal(recordedCreateCalls[0].title, 'Deferred Image Chat');

    await backend.dispose?.();
  });

  it('uploads validated images atomically, rejects spoofed/SVG/unknown-conv uploads, and validates sendMessage attachments', async () => {
    const fakeBin = join(rootTmp, 'fake-agentapi-attach.mjs');
    const capturedPath = join(rootTmp, 'captured-attach-args.json');
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ argv: process.argv.slice(2) }));\nprocess.stdout.write(JSON.stringify({ ok: true }));\n`,
      { mode: 0o755 },
    );

    const backend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      agentApiExe: fakeBin,
      appDataDir,
      configDir,
    });
    assert.ok(backend.uploadMedia);

    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const uploaded = await backend.uploadMedia(convId, pngBuf, { contentType: 'image/png' });
    assert.match(uploaded.fileName, UPLOAD_IMAGE_FILENAME_RE);
    assert.equal(uploaded.mimeType, 'image/png');
    assert.equal(uploaded.sizeBytes, pngBuf.length);
    assert.ok(uploaded.mediaUrl.includes(encodeURIComponent(uploaded.fileName)));

    const uploadDir = join(appDataDir, 'brain', convId, '.user_uploaded');
    const storedPath = join(uploadDir, uploaded.fileName);
    assert.equal(existsSync(storedPath), true);
    assert.deepEqual(readFileSync(storedPath), pngBuf);
    assert.equal(statSync(storedPath).mode & 0o777, 0o600);
    assert.equal(
      readdirSync(uploadDir).some((name) => name.startsWith('.tmp.')),
      false,
      'Expected no leftover temp files after atomic rename',
    );

    // Spoofed Content-Type: image/png with SVG payload -> UnsupportedMediaTypeError (415)
    await assert.rejects(
      () =>
        backend.uploadMedia!(convId, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), {
          contentType: 'image/png',
        }),
      (err: unknown) =>
        err instanceof UnsupportedMediaTypeError && err.code === 'UNSUPPORTED_MEDIA_TYPE',
    );

    // Explicit SVG Content-Type even with PNG bytes -> UnsupportedMediaTypeError (415)
    await assert.rejects(
      () => backend.uploadMedia!(convId, pngBuf, { contentType: 'image/svg+xml' }),
      (err: unknown) =>
        err instanceof UnsupportedMediaTypeError && err.code === 'UNSUPPORTED_MEDIA_TYPE',
    );

    // Non-existent conversation -> NOT_FOUND and must NOT create orphan brain dir
    const unknownConvId = '99999999-9999-9999-9999-999999999999';
    await assert.rejects(
      () => backend.uploadMedia!(unknownConvId, pngBuf, { contentType: 'image/png' }),
      (err: unknown) => (err as { code?: string }).code === 'NOT_FOUND',
    );
    assert.equal(existsSync(join(appDataDir, 'brain', unknownConvId)), false);

    // Valid sendMessage with text + attachment
    await backend.sendMessage(convId, 'Check this photo', { attachments: [uploaded.fileName] });
    const capturedWithText = JSON.parse(readFileSync(capturedPath, 'utf8')) as { argv: string[] };
    const deliveredWithText = capturedWithText.argv[capturedWithText.argv.length - 1] ?? '';
    assert.ok(deliveredWithText.startsWith('Check this photo\n\n<MOBILE_ATTACHED_IMAGES>\n'));
    assert.ok(deliveredWithText.includes(uploaded.fileName));
    assert.ok(deliveredWithText.includes('read_file'));

    // Valid sendMessage with image-only (empty text)
    await backend.sendMessage(convId, '', { attachments: [uploaded.fileName] });
    const capturedImageOnly = JSON.parse(readFileSync(capturedPath, 'utf8')) as { argv: string[] };
    const deliveredImageOnly = capturedImageOnly.argv[capturedImageOnly.argv.length - 1] ?? '';
    assert.ok(deliveredImageOnly.startsWith('<MOBILE_ATTACHED_IMAGES>\n'));
    assert.ok(deliveredImageOnly.includes('without extra text'));
    assert.ok(deliveredImageOnly.includes(uploaded.fileName));

    // Reject path traversal, non-existent file, >4 attachments, symlink escape
    await assert.rejects(
      () => backend.sendMessage(convId, 'bad', { attachments: ['../foo.png'] }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_ARGUMENT',
    );
    await assert.rejects(
      () =>
        backend.sendMessage(convId, 'missing', {
          attachments: ['mobile_1700000000000_deadbeef1234.png'],
        }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_ARGUMENT',
    );
    await assert.rejects(
      () =>
        backend.sendMessage(convId, 'too many', {
          attachments: [
            uploaded.fileName,
            uploaded.fileName,
            uploaded.fileName,
            uploaded.fileName,
            uploaded.fileName,
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_ARGUMENT',
    );

    const symlinkName = 'mobile_1700000000999_abcdefabcdef.png';
    symlinkSync(outsideImageFile, join(uploadDir, symlinkName));
    await assert.rejects(
      () => backend.sendMessage(convId, 'symlink', { attachments: [symlinkName] }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_ARGUMENT',
    );

    // Truncated mobile SYSTEM_MESSAGE in transcript.jsonl (missing closing </SYSTEM_MESSAGE>)
    // must still be promoted to user + viaMobile with stripped content & extracted images from transcript_full.jsonl
    const truncConvId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const truncLogsDir = join(appDataDir, 'brain', truncConvId, '.system_generated', 'logs');
    mkdirSync(truncLogsDir, { recursive: true });
    const longBody = '分析这个日志：' + 'A'.repeat(2500);
    const fullMobileContent = [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-11T05:55:00Z sender=agy-mobile-bridge/bridge title=Mobile Connect priority=MESSAGE_PRIORITY_HIGH content=${longBody}`,
      '',
      '<MOBILE_ATTACHED_IMAGES>',
      'The user attached 1 image(s) from Mobile Connect. Use `read_file` on each absolute path below to inspect them:',
      `- ${storedPath}`,
      '</MOBILE_ATTACHED_IMAGES>',
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    const compactTruncated = fullMobileContent.slice(0, 400) + '... [truncated]';
    writeFileSync(
      join(truncLogsDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-11T05:55:00Z',
        content: compactTruncated,
        truncated_fields: ['content'],
      }) + '\n',
    );
    writeFileSync(
      join(truncLogsDir, 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-11T05:55:00Z',
        content: fullMobileContent,
      }) + '\n',
    );
    const truncPage = await backend.getTranscript(truncConvId);
    assert.equal(truncPage.entries.length, 1);
    assert.equal(truncPage.entries[0].role, 'user');
    assert.equal(truncPage.entries[0].viaMobile, true);
    assert.equal(truncPage.entries[0].content, longBody);
    assert.equal(truncPage.entries[0].images?.length, 1);
    assert.equal(truncPage.entries[0].images?.[0]?.src, storedPath);

    await backend.dispose?.();
  });
});

describe('DesktopSyncBackend subagent-aware runState aggregation', () => {
  let rootTmp: string;
  let appDataDir: string;
  let configDir: string;
  let lsServer: http.Server;
  let lsAddress: string;
  const csrfToken = 'subagent-csrf-token';
  const parentId = 'parent-conv-0001';
  const child1Id = 'subagent-conv-0001';
  const child2Id = 'subagent-conv-0002';
  const grandChildId = 'grandchild-conv-0001';
  const unrelatedRunningId = 'unrelated-conv-9999';
  const swarmOnlyParentId = 'swarm-parent-0001';
  const swarmChildId = 'swarm-child-0001';
  const projectId = 'proj-subagent-01';

  const runStates = new Map<string, string>();
  let failChildListRequests = false;

  function buildRawConv(
    id: string,
    opts: {
      parentConversationId?: string;
      rootConversationId?: string;
      title?: string;
      updateTime?: string;
    } = {},
  ) {
    return {
      id,
      metadata: {
        createTime: '2026-12-25T10:00:00Z',
        projectId,
        rootConversationId: opts.rootConversationId ?? id,
        ...(opts.parentConversationId ? { parentConversationId: opts.parentConversationId } : {}),
      },
      annotations: opts.title ? { title: opts.title } : {},
      state: {
        summary: opts.title ?? '',
        runState: runStates.get(id) ?? 'RUN_STATE_IDLE',
        updateTime: opts.updateTime ?? new Date().toISOString(),
      },
    };
  }

  before(async () => {
    rootTmp = mkdtempSync(join(tmpdir(), 'agy-subagent-state-test-'));
    appDataDir = join(rootTmp, 'antigravity');
    configDir = join(rootTmp, 'config');
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', parentId, '.system_generated', 'logs'), {
      recursive: true,
    });
    mkdirSync(join(appDataDir, 'brain', child1Id, '.system_generated', 'logs'), {
      recursive: true,
    });
    mkdirSync(join(appDataDir, 'brain', swarmOnlyParentId, '.system_generated', 'logs'), {
      recursive: true,
    });

    writeFileSync(
      join(configDir, 'projects', `${projectId}.json`),
      JSON.stringify({ id: projectId, name: 'Subagent Lab', projectResources: { resources: [] } }),
    );

    // Parent transcript references child1 + an unrelated running conversation ID in plain text
    writeFileSync(
      join(appDataDir, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-25T10:01:00Z',
          content: `Created the following subagent:\n{\n  "conversationId": "${child1Id}"\n}`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-25T10:01:05Z',
          content: `Debug log mentions {"conversationId": "${unrelatedRunningId}"}`,
        }),
      ].join('\n') + '\n',
    );

    // Child1 transcript references grandchild
    writeFileSync(
      join(appDataDir, 'brain', child1Id, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T10:01:10Z',
        content: `Created the following subagent:\n{\n  "conversationId": "${grandChildId}"\n}`,
      }) + '\n',
    );

    // Swarm-only parent has no transcript child references (tests LS parentConversationId discovery)
    writeFileSync(
      join(appDataDir, 'brain', swarmOnlyParentId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T10:01:15Z',
        content: 'Waiting for swarm worker',
      }) + '\n',
    );

    runStates.set(parentId, 'RUN_STATE_IDLE');
    runStates.set(child1Id, 'RUN_STATE_IDLE');
    runStates.set(child2Id, 'RUN_STATE_IDLE');
    runStates.set(grandChildId, 'RUN_STATE_IDLE');
    runStates.set(unrelatedRunningId, 'RUN_STATE_RUNNING');
    runStates.set(swarmOnlyParentId, 'RUN_STATE_IDLE');
    runStates.set(swarmChildId, 'RUN_STATE_IDLE');

    lsServer = http.createServer((req, res) => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          const requestedParent =
            typeof body.parentConversationId === 'string' ? body.parentConversationId : '';
          if (requestedParent) {
            if (failChildListRequests) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ code: 'internal', message: 'simulated failure' }));
              return;
            }
            if (requestedParent === parentId) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  conversations: [
                    buildRawConv(child1Id, {
                      parentConversationId: parentId,
                      rootConversationId: parentId,
                    }),
                    buildRawConv(child2Id, {
                      parentConversationId: parentId,
                      rootConversationId: parentId,
                    }),
                  ],
                }),
              );
              return;
            }
            if (requestedParent === swarmOnlyParentId) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  conversations: [
                    buildRawConv(swarmChildId, {
                      parentConversationId: swarmOnlyParentId,
                      rootConversationId: swarmOnlyParentId,
                    }),
                  ],
                }),
              );
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ conversations: [] }));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations: [
                buildRawConv(parentId, { title: 'Main Orchestrator' }),
                buildRawConv(swarmOnlyParentId, { title: 'Swarm Coordinator' }),
                buildRawConv(unrelatedRunningId, { title: 'Other Running Thread' }),
              ],
            }),
          );
          return;
        }

        if (req.url === '/product.v1.ConversationService/GetConversation') {
          const cid = String(body.conversationId ?? '');
          const map: Record<string, ReturnType<typeof buildRawConv>> = {
            [parentId]: buildRawConv(parentId, { title: 'Main Orchestrator' }),
            [child1Id]: buildRawConv(child1Id, {
              parentConversationId: parentId,
              rootConversationId: parentId,
            }),
            [child2Id]: buildRawConv(child2Id, {
              parentConversationId: parentId,
              rootConversationId: parentId,
            }),
            [grandChildId]: buildRawConv(grandChildId, {
              parentConversationId: child1Id,
              rootConversationId: parentId,
            }),
            [unrelatedRunningId]: buildRawConv(unrelatedRunningId, {
              title: 'Other Running Thread',
            }),
            [swarmOnlyParentId]: buildRawConv(swarmOnlyParentId, { title: 'Swarm Coordinator' }),
            [swarmChildId]: buildRawConv(swarmChildId, {
              parentConversationId: swarmOnlyParentId,
              rootConversationId: swarmOnlyParentId,
            }),
          };
          const found = map[cid];
          if (found) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(found));
            return;
          }
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });

    await new Promise<void>((resolvePromise) => {
      lsServer.listen(0, '127.0.0.1', () => {
        const addr = lsServer.address();
        assert.ok(addr && typeof addr === 'object');
        lsAddress = `127.0.0.1:${addr.port}`;
        resolvePromise();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolvePromise) => lsServer.close(() => resolvePromise()));
    rmSync(rootTmp, { recursive: true, force: true });
  });

  it('ignores unrelated running conversation IDs mentioned in transcript and stays IDLE when no subagents run', async () => {
    runStates.set(parentId, 'RUN_STATE_IDLE');
    runStates.set(child1Id, 'RUN_STATE_IDLE');
    runStates.set(child2Id, 'RUN_STATE_IDLE');
    runStates.set(grandChildId, 'RUN_STATE_IDLE');
    runStates.set(unrelatedRunningId, 'RUN_STATE_RUNNING');
    runStates.set(swarmOnlyParentId, 'RUN_STATE_IDLE');
    runStates.set(swarmChildId, 'RUN_STATE_IDLE');

    const backend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      appDataDir,
      configDir,
      subagentCacheTtlMs: 50,
    });
    const conv = await backend.getConversation(parentId);
    assert.ok(conv);
    assert.equal(conv.runState, 'RUN_STATE_IDLE');
    assert.equal(conv.waitingForSubagents, undefined);
    assert.equal(conv.activeSubagentCount, undefined);

    const list = await backend.listConversations();
    const listedParent = list.conversations.find((c) => c.id === parentId);
    assert.equal(listedParent?.runState, 'RUN_STATE_IDLE');
    assert.equal(listedParent?.waitingForSubagents, undefined);
    await backend.dispose?.();
  });

  it('reports RUN_STATE_RUNNING + waitingForSubagents across getConversation, getTranscript, and listConversations for direct, swarm, and nested subagents', async () => {
    const backend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      appDataDir,
      configDir,
      subagentCacheTtlMs: 50,
    });

    // 1. Two direct subagents running + swarm child running
    runStates.set(parentId, 'RUN_STATE_IDLE');
    runStates.set(child1Id, 'RUN_STATE_RUNNING');
    runStates.set(child2Id, 'RUN_STATE_RUNNING');
    runStates.set(grandChildId, 'RUN_STATE_IDLE');
    runStates.set(swarmOnlyParentId, 'RUN_STATE_IDLE');
    runStates.set(swarmChildId, 'RUN_STATE_RUNNING');

    const conv = await backend.getConversation(parentId);
    assert.equal(conv?.runState, 'RUN_STATE_RUNNING');
    assert.equal(conv?.waitingForSubagents, true);
    assert.equal(conv?.activeSubagentCount, 2);

    const page = await backend.getTranscript(parentId);
    assert.equal(page.runState, 'RUN_STATE_RUNNING');
    assert.equal(page.waitingForSubagents, true);
    assert.equal(page.activeSubagentCount, 2);

    const list = await backend.listConversations();
    const listedParent = list.conversations.find((c) => c.id === parentId);
    const listedSwarm = list.conversations.find((c) => c.id === swarmOnlyParentId);
    assert.equal(listedParent?.runState, 'RUN_STATE_RUNNING');
    assert.equal(listedParent?.waitingForSubagents, true);
    assert.equal(listedParent?.activeSubagentCount, 2);
    assert.equal(listedSwarm?.runState, 'RUN_STATE_RUNNING');
    assert.equal(listedSwarm?.waitingForSubagents, true);
    assert.equal(listedSwarm?.activeSubagentCount, 1);

    // 2. Nested grandchild running while both parent and direct child1 are IDLE
    runStates.set(child1Id, 'RUN_STATE_IDLE');
    runStates.set(child2Id, 'RUN_STATE_IDLE');
    runStates.set(grandChildId, 'RUN_STATE_RUNNING');
    runStates.set(swarmChildId, 'RUN_STATE_IDLE');

    const nestedConv = await backend.getConversation(parentId);
    assert.equal(nestedConv?.runState, 'RUN_STATE_RUNNING');
    assert.equal(nestedConv?.waitingForSubagents, true);
    assert.equal(nestedConv?.activeSubagentCount, 1);

    // 3. Graceful fallback if ListConversations(parentConversationId) fails (transcript IDs still work)
    failChildListRequests = true;
    try {
      const degraded = await backend.getConversation(parentId);
      assert.equal(degraded?.runState, 'RUN_STATE_RUNNING');
      assert.equal(degraded?.waitingForSubagents, true);
    } finally {
      failChildListRequests = false;
    }

    runStates.set(grandChildId, 'RUN_STATE_IDLE');
    await backend.dispose?.();
  });

  it('streams smooth state transitions via subscribeTranscript without flashing IDLE while waiting on subagents', async () => {
    runStates.set(parentId, 'RUN_STATE_RUNNING');
    runStates.set(child1Id, 'RUN_STATE_RUNNING');
    runStates.set(child2Id, 'RUN_STATE_RUNNING');
    runStates.set(grandChildId, 'RUN_STATE_IDLE');

    const backend = createDesktopSyncBackend({
      lsAddress,
      csrfToken,
      appDataDir,
      configDir,
      runStatePollMs: 60,
      watchFallbackPollMs: 120,
      subagentCacheTtlMs: 5000,
    });

    const events: TranscriptUpdateEvent[] = [];
    const unsubscribe = backend.subscribeTranscript(
      parentId,
      (evt) => {
        events.push(evt);
      },
      { afterStepIndex: 1 },
    );

    const waitUntil = (pred: () => boolean, timeoutMs = 2000) =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (pred()) {
            clearInterval(timer);
            resolvePromise();
          } else if (Date.now() - start > timeoutMs) {
            clearInterval(timer);
            rejectPromise(new Error('Timed out waiting for expected transcript state event'));
          }
        }, 25);
      });

    try {
      // Phase 1: Main agent running on its own
      await waitUntil(() =>
        events.some((e) => e.runState === 'RUN_STATE_RUNNING' && !e.waitingForSubagents),
      );

      // Phase 2: Main agent finishes turn (IDLE) while 2 subagents are running
      runStates.set(parentId, 'RUN_STATE_IDLE');
      await waitUntil(() =>
        events.some(
          (e) =>
            e.runState === 'RUN_STATE_RUNNING' &&
            e.waitingForSubagents === true &&
            e.activeSubagentCount === 2,
        ),
      );

      // Ensure we never flashed RUN_STATE_IDLE during the transition
      assert.equal(
        events.some((e) => e.runState === 'RUN_STATE_IDLE'),
        false,
        'Must not flash RUN_STATE_IDLE while subagents are still running',
      );

      // Phase 3: One subagent finishes -> count drops from 2 to 1
      runStates.set(child2Id, 'RUN_STATE_IDLE');
      await waitUntil(() =>
        events.some(
          (e) =>
            e.runState === 'RUN_STATE_RUNNING' &&
            e.waitingForSubagents === true &&
            e.activeSubagentCount === 1,
        ),
      );

      // Phase 4: Last subagent finishes -> main conversation cleanly transitions to IDLE
      runStates.set(child1Id, 'RUN_STATE_IDLE');
      await waitUntil(() =>
        events.some(
          (e) =>
            e.runState === 'RUN_STATE_IDLE' &&
            !e.waitingForSubagents &&
            e.activeSubagentCount === undefined,
        ),
      );
    } finally {
      unsubscribe();
      await backend.dispose?.();
    }
  });
});

describe('DesktopSyncBackend conversation-referenced external local images', () => {
  it('extracts file://, Markdown, and backticked local image paths while ignoring non-images', () => {
    const sample = [
      '对比试镜板：[route2_real_candidates_abc.jpg](file:///Users/demo/Downloads/quark-relay/route2%20real.jpg)',
      '嵌入图：![shot](/tmp/verify/out-shot.png "title")',
      '反引号路径：`/var/tmp/qa/preview.webp` 和 `/Users/demo/notes.md`',
      '普通文本：/Users/demo/Desktop/final_card.jpg 与 https://example.com/a.png',
    ].join('\n');

    const extracted = extractReferencedLocalImagePathsFromText(sample);
    assert.ok(extracted.includes('/Users/demo/Downloads/quark-relay/route2 real.jpg'));
    assert.ok(extracted.includes('/tmp/verify/out-shot.png'));
    assert.ok(extracted.includes('/var/tmp/qa/preview.webp'));
    assert.ok(extracted.includes('/Users/demo/Desktop/final_card.jpg'));
    assert.equal(extracted.some((p) => p.endsWith('notes.md')), false);
    assert.equal(extracted.some((p) => p.includes('example.com')), false);
  });

  it('allows readMedia for external images explicitly referenced in transcript or markdown artifacts, while blocking unreferenced siblings and other conversations', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-ref-media-test-'));
    const appDataDir = join(tmpRoot, 'antigravity');
    const configDir = join(tmpRoot, 'config');
    const externalDir = join(tmpRoot, 'downloads', 'showcase');
    const convA = 'conv-ref-a-001';
    const convB = 'conv-ref-b-002';

    mkdirSync(join(appDataDir, 'brain', convA, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appDataDir, 'brain', convB, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    const referencedJpg = join(externalDir, 'route2 candidates abc.jpg');
    const artifactRefPng = join(externalDir, 'artifact-linked.png');
    const unreferencedSibling = join(externalDir, 'private-sibling.jpg');
    const referencedNonImage = join(externalDir, 'secret.txt');

    writeFileSync(referencedJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    writeFileSync(artifactRefPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(unreferencedSibling, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    writeFileSync(referencedNonImage, 'do not leak');

    // Conversation A references referencedJpg in transcript.jsonl and artifactRefPng in report.md
    writeFileSync(
      join(appDataDir, 'brain', convA, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T10:00:00Z',
        content: `对比图：[showcase](${pathToFileURL(referencedJpg).toString()}) 与 [note](${pathToFileURL(referencedNonImage).toString()})`,
      }) + '\n',
    );
    writeFileSync(
      join(appDataDir, 'brain', convA, 'report.md'),
      `# Report\n\n![Artifact Shot](${artifactRefPng})\n`,
    );
    writeFileSync(
      join(appDataDir, 'brain', convB, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T10:00:00Z',
        content: 'No external images here.',
      }) + '\n',
    );

    const backend = createDesktopSyncBackend({ appDataDir, configDir });
    try {
      // 1. Transcript-referenced external file:// image succeeds for convA
      const fromFileUrl = await backend.readMedia(convA, pathToFileURL(referencedJpg).toString());
      assert.equal(fromFileUrl.mimeType, 'image/jpeg');
      assert.equal(fromFileUrl.fileName, 'route2 candidates abc.jpg');

      // 2. Artifact-referenced external absolute image succeeds for convA
      const fromArtifactRef = await backend.readMedia(convA, artifactRefPng);
      assert.equal(fromArtifactRef.mimeType, 'image/png');
      assert.equal(fromArtifactRef.fileName, 'artifact-linked.png');

      // 3. Unreferenced sibling image in the SAME directory stays FORBIDDEN
      await assert.rejects(
        () => backend.readMedia(convA, unreferencedSibling),
        (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
      );

      // 4. Non-image referenced in transcript stays FORBIDDEN
      await assert.rejects(
        () => backend.readMedia(convA, referencedNonImage),
        (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
      );

      // 5. Cross-conversation isolation: convB cannot read convA's referenced external image
      await assert.rejects(
        () => backend.readMedia(convB, pathToFileURL(referencedJpg).toString()),
        (err: unknown) => (err as { code?: string }).code === 'FORBIDDEN',
      );
    } finally {
      await backend.dispose?.();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
