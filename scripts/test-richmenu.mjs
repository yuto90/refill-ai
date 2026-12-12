import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect, promisify } from 'node:util';
import {
  MAX_IMAGE_BYTES,
  renderRichMenuPng,
  validateRichMenuImage,
} from './richmenu/image.mjs';
import {
  WAITLIST_MANAGE_LABEL,
  WAITLIST_MANAGE_POSTBACK_DATA,
  WAITLIST_REGISTER_LABEL,
  WAITLIST_REGISTER_POSTBACK_DATA,
} from './richmenu/template.mjs';
import {
  buildRichMenuDefinition,
  managedRichMenuName,
  parseCliArgs,
  resolveAccessToken,
  resolveTokenEnvVarName,
  runCli,
  setupRichMenu,
} from './setup-richmenu.mjs';

const execFileAsync = promisify(execFile);

function makeMinimalPng(width, height, extraBytes = 0) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLength = Buffer.alloc(4);
  ihdrLength.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const ihdrCrc = Buffer.alloc(4);
  const padding = extraBytes > 0 ? Buffer.alloc(extraBytes) : Buffer.alloc(0);
  return Buffer.concat([signature, ihdrLength, ihdrType, ihdrData, ihdrCrc, padding]);
}

function makeMinimalJpeg(width, height, extraBytes = 0) {
  const soi = Buffer.from([0xff, 0xd8]);
  // APP0 segment (length 16)
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  // SOF0 segment: marker FF C0, length 11, precision 8, height(2), width(2), components 1, component spec(3)
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;
  const eoi = Buffer.from([0xff, 0xd9]);
  const padding = extraBytes > 0 ? Buffer.alloc(extraBytes) : Buffer.alloc(0);
  return Buffer.concat([soi, app0, sof0, padding, eoi]);
}

test('Argument parsing validates tenant, color, store name, and rejects token flags', () => {
  const defaultArgs = parseCliArgs(['--tenant', 'default']);
  assert.equal(defaultArgs.tenantId, 'default');
  assert.equal(defaultArgs.color, '#1E6B52');
  assert.equal(defaultArgs.storeName, undefined);
  assert.equal(defaultArgs.dryRun, false);

  const customArgs = parseCliArgs([
    '--tenant', 'salon-01',
    '--store-name', '  テスト店  ',
    '--color', '#2a6f97',
    '--dry-run',
    '--out', '/tmp/menu.png',
  ]);
  assert.equal(customArgs.tenantId, 'salon-01');
  assert.equal(customArgs.storeName, 'テスト店');
  assert.equal(customArgs.color, '#2A6F97');
  assert.equal(customArgs.dryRun, true);
  assert.equal(customArgs.outPath, '/tmp/menu.png');

  const maxLenTenant = 'a' + 'b0-'.repeat(15) + 'cd';
  assert.equal(maxLenTenant.length, 48);
  assert.equal(parseCliArgs(['--tenant', maxLenTenant]).tenantId, maxLenTenant);

  // Missing tenant
  assert.throws(() => parseCliArgs([]), /--tenant/);

  // Invalid tenant IDs
  for (const invalid of ['', 'Default', 'salon_a', '1salon', '-salon', 'salon\n', 'a'.repeat(49)]) {
    assert.throws(() => parseCliArgs(['--tenant', invalid]), /--tenant/);
  }

  // Invalid colors
  for (const badColor of ['red', '#fff', '1E6B52', '#12345G', '#1234567']) {
    assert.throws(() => parseCliArgs(['--tenant', 'default', '--color', badColor]), /#RRGGBB/);
  }

  // Control characters or overly long store name
  assert.throws(() => parseCliArgs(['--tenant', 'default', '--store-name', '店\n名']), /制御文字/);
  assert.throws(() => parseCliArgs(['--tenant', 'default', '--store-name', 'あ'.repeat(61)]), /60 文字以内/);

  // Unknown flags and positionals rejected
  assert.throws(() => parseCliArgs(['--tenant', 'default', '--unknown', '1']), /引数の指定が不正/);
  assert.throws(() => parseCliArgs(['--tenant', 'default', 'extra']), /引数の指定が不正/);

  // Secret token flags rejected without echoing the secret
  const secret = `secret-token-${randomUUID()}`;
  for (const argv of [
    ['--tenant', 'default', '--token', secret],
    ['--tenant', 'default', `--token=${secret}`],
    ['--tenant', 'default', '--access-token', secret],
    ['--tenant', 'default', `--access-token=${secret}`],
    ['--tenant', 'default', '-t', secret],
  ]) {
    assert.throws(
      () => parseCliArgs(argv),
      (err) => {
        assert.match(err.message, /環境変数/);
        assert.equal(inspect(err, { showHidden: true }).includes(secret), false);
        return true;
      },
    );
  }
});

test('Token environment variable resolution matches app conventions without fallback', () => {
  assert.equal(resolveTokenEnvVarName('default'), 'LINE_CHANNEL_ACCESS_TOKEN');
  assert.equal(resolveTokenEnvVarName('salon-a'), 'LINE_TENANT_ACCESS_TOKEN_SALON_A');
  assert.equal(resolveTokenEnvVarName('shop-01-tokyo'), 'LINE_TENANT_ACCESS_TOKEN_SHOP_01_TOKYO');

  const defaultToken = `default-${randomUUID()}`;
  const salonToken = `salon-${randomUUID()}`;
  const env = {
    LINE_CHANNEL_ACCESS_TOKEN: `  ${defaultToken}  `,
    LINE_TENANT_ACCESS_TOKEN_SALON_A: salonToken,
    LINE_TENANT_ACCESS_TOKEN_BLANK: '   ',
  };

  assert.deepEqual(resolveAccessToken('default', env), {
    envVarName: 'LINE_CHANNEL_ACCESS_TOKEN',
    token: defaultToken,
  });
  assert.deepEqual(resolveAccessToken('salon-a', env), {
    envVarName: 'LINE_TENANT_ACCESS_TOKEN_SALON_A',
    token: salonToken,
  });

  // Missing and blank tokens fail cleanly with env var name and never fall back
  assert.throws(() => resolveAccessToken('salon-b', env), /LINE_TENANT_ACCESS_TOKEN_SALON_B/);
  assert.throws(() => resolveAccessToken('blank', env), /LINE_TENANT_ACCESS_TOKEN_BLANK/);
  assert.throws(
    () => resolveAccessToken('default', { LINE_TENANT_ACCESS_TOKEN_SALON_A: salonToken }),
    /LINE_CHANNEL_ACCESS_TOKEN/,
  );
});

test('Rich menu definition has 2-split layout and postback actions matching waitlist customer handlers', () => {
  const def = buildRichMenuDefinition({ tenantId: 'salon-a' });
  assert.deepEqual(def, {
    size: { width: 2500, height: 843 },
    selected: true,
    name: 'refill-ai:salon-a',
    chatBarText: 'メニュー',
    areas: [
      {
        bounds: { x: 0, y: 0, width: 1250, height: 843 },
        action: {
          type: 'postback',
          label: 'キャンセル待ち登録',
          data: 'action=start_waitlist_register',
          displayText: 'キャンセル待ち登録',
        },
      },
      {
        bounds: { x: 1250, y: 0, width: 1250, height: 843 },
        action: {
          type: 'postback',
          label: '登録内容の確認・解除',
          data: 'action=manage_waitlist',
          displayText: '登録内容の確認・解除',
        },
      },
    ],
  });

  // Verify postback payload contract aligned with waitlist-customer.ts (#78)
  assert.equal(def.areas[0].action.label, WAITLIST_REGISTER_LABEL);
  assert.equal(def.areas[0].action.data, WAITLIST_REGISTER_POSTBACK_DATA);
  assert.equal(new URLSearchParams(def.areas[0].action.data).get('action'), 'start_waitlist_register');
  assert.equal(def.areas[1].action.label, WAITLIST_MANAGE_LABEL);
  assert.equal(def.areas[1].action.data, WAITLIST_MANAGE_POSTBACK_DATA);
  assert.equal(new URLSearchParams(def.areas[1].action.data).get('action'), 'manage_waitlist');

  // Custom valid dimensions split cleanly with full coverage
  const oddWidthDef = buildRichMenuDefinition({ tenantId: 'default', width: 1201, height: 405 });
  assert.equal(oddWidthDef.size.width, 1201);
  assert.equal(oddWidthDef.areas[0].bounds.x, 0);
  assert.equal(oddWidthDef.areas[0].bounds.width, 600);
  assert.equal(oddWidthDef.areas[1].bounds.x, 600);
  assert.equal(oddWidthDef.areas[1].bounds.width, 601);
});

test('Image generator produces valid Japanese PNGs and image validator enforces LINE constraints', () => {
  const withStore = renderRichMenuPng({ storeName: 'テスト店', color: '#1E6B52' });
  assert.equal(withStore.meta.format, 'png');
  assert.equal(withStore.meta.contentType, 'image/png');
  assert.equal(withStore.meta.width, 2500);
  assert.equal(withStore.meta.height, 843);
  assert.ok(withStore.meta.byteLength > 10_000 && withStore.meta.byteLength <= MAX_IMAGE_BYTES);
  assert.ok(withStore.svg.includes('テスト店'));
  assert.ok(withStore.svg.includes('キャンセル待ち登録'));
  assert.ok(withStore.svg.includes('登録内容の確認・解除'));
  assert.equal(withStore.svg.includes('新規予約'), false);
  assert.equal(withStore.svg.includes('予約の変更・キャンセル'), false);

  const withoutStore = renderRichMenuPng({ color: '#FDE68A' });
  assert.equal(withoutStore.meta.width, 2500);
  assert.equal(withoutStore.meta.height, 843);
  assert.equal(withoutStore.svg.includes('テスト店'), false);
  // Rendering with store name produces distinct pixels from rendering without
  assert.equal(withStore.buffer.equals(withoutStore.buffer), false);

  // Valid custom JPEG
  const validJpeg = makeMinimalJpeg(1200, 405);
  const jpegMeta = validateRichMenuImage(validJpeg);
  assert.equal(jpegMeta.format, 'jpeg');
  assert.equal(jpegMeta.contentType, 'image/jpeg');
  assert.equal(jpegMeta.width, 1200);
  assert.equal(jpegMeta.height, 405);

  // Valid boundary PNG (800x250, ratio 3.2)
  assert.equal(validateRichMenuImage(makeMinimalPng(800, 250)).format, 'png');

  // Empty & unsupported formats
  assert.throws(() => validateRichMenuImage(Buffer.alloc(0)), /空/);
  assert.throws(() => validateRichMenuImage(Buffer.from('GIF89a...')), /未対応の画像形式/);

  // Width out of range
  assert.throws(() => validateRichMenuImage(makeMinimalPng(799, 250)), /幅/);
  assert.throws(() => validateRichMenuImage(makeMinimalPng(2501, 843)), /幅/);

  // Height below minimum
  assert.throws(() => validateRichMenuImage(makeMinimalPng(800, 249)), /高さ/);

  // Aspect ratio < 1.45
  assert.throws(() => validateRichMenuImage(makeMinimalPng(1000, 1000)), /アスペクト比/);

  // File size > 1 MB
  const basePng = makeMinimalPng(2500, 843);
  const oversized = makeMinimalPng(2500, 843, MAX_IMAGE_BYTES - basePng.length + 1);
  assert.equal(oversized.length, MAX_IMAGE_BYTES + 1);
  assert.throws(() => validateRichMenuImage(oversized), /上限/);
});

test('--dry-run does not call LINE API, does not require token, and writes --out image', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'refill-richmenu-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outPath = join(dir, 'dry-run.png');

  let fetchCalls = 0;
  const stdoutLines = [];
  const stderrLines = [];
  const exitCode = await runCli(
    ['--tenant', 'default', '--store-name', 'テスト店', '--dry-run', '--out', outPath],
    {
      env: {},
      fetch: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
      stdout: (line) => stdoutLines.push(line),
      stderr: (line) => stderrLines.push(line),
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(stderrLines, []);
  const output = stdoutLines.join('\n');
  assert.match(output, /dry-run/);
  assert.match(output, /LINE_CHANNEL_ACCESS_TOKEN/);
  assert.match(output, /action=start_waitlist_register/);
  assert.match(output, /action=manage_waitlist/);
  assert.equal(output.includes('action=start_booking'), false);
  assert.equal(output.includes('action=start_cancel'), false);

  const written = await readFile(outPath);
  const meta = validateRichMenuImage(written);
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 2500);
  assert.equal(meta.height, 843);

  // Also test actual CLI invocation via subprocess
  const cliOut = join(dir, 'cli-dry-run.png');
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['scripts/setup-richmenu.mjs', '--tenant', 'default', '--store-name', 'テスト店', '--dry-run', '--out', cliOut],
    { env: { PATH: process.env.PATH } },
  );
  assert.match(stdout, /dry-run/);
  assert.match(stdout, /メニュー/);
  assert.equal(stderr.includes('エラー:'), false);
  const cliPng = validateRichMenuImage(await readFile(cliOut));
  assert.equal(cliPng.width, 2500);
  assert.equal(cliPng.height, 843);
});

test('Registration executes create -> upload -> set default, then deletes only old managed menus on rerun', async () => {
  const token = `tok-${randomUUID()}`;
  const env = { LINE_TENANT_ACCESS_TOKEN_SALON_A: token };

  // Stateful mock LINE Rich Menu API
  let nextId = 1;
  let defaultRichMenuId = 'richmenu-manual-initial';
  const storedMenus = new Map([
    ['richmenu-manual-initial', { richMenuId: 'richmenu-manual-initial', name: 'manual-campaign' }],
    ['richmenu-other-tenant', { richMenuId: 'richmenu-other-tenant', name: managedRichMenuName('salon-b') }],
  ]);
  const callLog = [];

  const mockFetch = async (url, init) => {
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    assert.equal(init.redirect, 'error');
    const href = url.href;
    callLog.push({ method: init.method, href, contentType: init.headers['Content-Type'] ?? null });

    if (init.method === 'POST' && href === 'https://api.line.me/v2/bot/richmenu') {
      const body = JSON.parse(init.body);
      const richMenuId = `richmenu-created-${nextId++}`;
      storedMenus.set(richMenuId, { richMenuId, ...body });
      return new Response(JSON.stringify({ richMenuId }), { status: 200 });
    }
    const uploadMatch = href.match(/^https:\/\/api-data\.line\.me\/v2\/bot\/richmenu\/([^/]+)\/content$/);
    if (init.method === 'POST' && uploadMatch) {
      const id = decodeURIComponent(uploadMatch[1]);
      assert.ok(storedMenus.has(id));
      assert.equal(init.headers['Content-Type'], 'image/png');
      assert.ok(Buffer.isBuffer(init.body) && init.body.length > 0);
      return new Response('{}', { status: 200 });
    }
    const defaultMatch = href.match(/^https:\/\/api\.line\.me\/v2\/bot\/user\/all\/richmenu\/([^/]+)$/);
    if (init.method === 'POST' && defaultMatch) {
      const id = decodeURIComponent(defaultMatch[1]);
      assert.ok(storedMenus.has(id));
      defaultRichMenuId = id;
      return new Response('{}', { status: 200 });
    }
    if (init.method === 'GET' && href === 'https://api.line.me/v2/bot/richmenu/list') {
      return new Response(JSON.stringify({ richmenus: [...storedMenus.values()] }), { status: 200 });
    }
    const deleteMatch = href.match(/^https:\/\/api\.line\.me\/v2\/bot\/richmenu\/([^/]+)$/);
    if (init.method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1]);
      // Ensure the menu being deleted is not the currently active default menu
      assert.notEqual(id, defaultRichMenuId);
      storedMenus.delete(id);
      return new Response('{}', { status: 200 });
    }
    throw new Error(`Unexpected request: ${init.method} ${href}`);
  };

  // Run 1: initial setup
  const stdout1 = [];
  const code1 = await runCli(['--tenant', 'salon-a', '--store-name', 'サロンA'], {
    env,
    fetch: mockFetch,
    stdout: (line) => stdout1.push(line),
    stderr: () => {
      throw new Error('stderr should not be called on success');
    },
  });
  assert.equal(code1, 0);
  assert.equal(defaultRichMenuId, 'richmenu-created-1');
  assert.deepEqual(
    callLog.map((c) => `${c.method} ${c.href}`),
    [
      'POST https://api.line.me/v2/bot/richmenu',
      'POST https://api-data.line.me/v2/bot/richmenu/richmenu-created-1/content',
      'POST https://api.line.me/v2/bot/user/all/richmenu/richmenu-created-1',
      'GET https://api.line.me/v2/bot/richmenu/list',
    ],
  );
  // Manual and other-tenant menus are untouched
  assert.ok(storedMenus.has('richmenu-manual-initial'));
  assert.ok(storedMenus.has('richmenu-other-tenant'));
  const out1 = stdout1.join('\n');
  assert.match(out1, /salon-a/);
  assert.match(out1, /richmenu-created-1/);
  assert.match(out1, /既定/);
  assert.equal(out1.includes(token), false);

  // Run 2: rerun replaces default first, then deletes richmenu-created-1 only
  callLog.length = 0;
  const stdout2 = [];
  const code2 = await runCli(['--tenant', 'salon-a', '--color', '#2563EB'], {
    env,
    fetch: mockFetch,
    stdout: (line) => stdout2.push(line),
    stderr: () => {
      throw new Error('stderr should not be called on rerun success');
    },
  });
  assert.equal(code2, 0);
  assert.equal(defaultRichMenuId, 'richmenu-created-2');
  assert.deepEqual(
    callLog.map((c) => `${c.method} ${c.href}`),
    [
      'POST https://api.line.me/v2/bot/richmenu',
      'POST https://api-data.line.me/v2/bot/richmenu/richmenu-created-2/content',
      'POST https://api.line.me/v2/bot/user/all/richmenu/richmenu-created-2',
      'GET https://api.line.me/v2/bot/richmenu/list',
      'DELETE https://api.line.me/v2/bot/richmenu/richmenu-created-1',
    ],
  );
  // Only one managed menu for salon-a remains, and unmanaged menus remain intact
  const salonAMenus = [...storedMenus.values()].filter((m) => m.name === managedRichMenuName('salon-a'));
  assert.deepEqual(
    salonAMenus.map((m) => m.richMenuId),
    ['richmenu-created-2'],
  );
  assert.ok(storedMenus.has('richmenu-manual-initial'));
  assert.ok(storedMenus.has('richmenu-other-tenant'));
  assert.equal(stdout2.join('\n').includes(token), false);
});

test('Custom --image JPEG is uploaded with image/jpeg content-type and matching rich menu size', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'refill-richmenu-jpeg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jpegPath = join(dir, 'custom.jpg');
  const jpegBytes = makeMinimalJpeg(1200, 405);
  await writeFile(jpegPath, jpegBytes);

  const token = `tok-jpg-${randomUUID()}`;
  let createdDef = null;
  let uploadedContentType = null;
  let uploadedBody = null;

  const result = await setupRichMenu(
    { tenantId: 'default', imagePath: jpegPath },
    {
      env: { LINE_CHANNEL_ACCESS_TOKEN: token },
      fetch: async (url, init) => {
        if (init.method === 'POST' && url.pathname === '/v2/bot/richmenu') {
          createdDef = JSON.parse(init.body);
          return new Response(JSON.stringify({ richMenuId: 'richmenu-jpg-1' }), { status: 200 });
        }
        if (init.method === 'POST' && url.pathname === '/v2/bot/richmenu/richmenu-jpg-1/content') {
          uploadedContentType = init.headers['Content-Type'];
          uploadedBody = init.body;
          return new Response('{}', { status: 200 });
        }
        if (init.method === 'POST' && url.pathname === '/v2/bot/user/all/richmenu/richmenu-jpg-1') {
          return new Response('{}', { status: 200 });
        }
        if (init.method === 'GET' && url.pathname === '/v2/bot/richmenu/list') {
          return new Response(JSON.stringify({ richmenus: [{ richMenuId: 'richmenu-jpg-1', name: 'refill-ai:default' }] }), { status: 200 });
        }
        throw new Error(`Unexpected call: ${init.method} ${url.href}`);
      },
    },
  );

  assert.equal(result.richMenuId, 'richmenu-jpg-1');
  assert.deepEqual(createdDef.size, { width: 1200, height: 405 });
  assert.equal(uploadedContentType, 'image/jpeg');
  assert.ok(Buffer.from(uploadedBody).equals(jpegBytes));
});

test('Mid-flow failure cleans up partially created rich menu and leaves existing default untouched', async () => {
  const token = `tok-fail-${randomUUID()}`;
  const env = { LINE_CHANNEL_ACCESS_TOKEN: token };

  // Case 1: Image upload fails -> created rich menu is deleted, default is NOT changed
  const calls1 = [];
  const stderr1 = [];
  const code1 = await runCli(['--tenant', 'default'], {
    env,
    fetch: async (url, init) => {
      calls1.push(`${init.method} ${url.href}`);
      if (init.method === 'POST' && url.pathname === '/v2/bot/richmenu') {
        return new Response(JSON.stringify({ richMenuId: 'richmenu-partial-1' }), { status: 200 });
      }
      if (init.method === 'POST' && url.pathname === '/v2/bot/richmenu/richmenu-partial-1/content') {
        // Echo token in error body/statusText to verify token is never leaked
        return new Response(`upload failed for ${token}`, { status: 500, statusText: `err ${token}` });
      }
      if (init.method === 'DELETE' && url.pathname === '/v2/bot/richmenu/richmenu-partial-1') {
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected call: ${init.method} ${url.href}`);
    },
    stdout: () => {
      throw new Error('stdout should not be called on failure');
    },
    stderr: (line) => stderr1.push(line),
  });

  assert.equal(code1, 1);
  assert.deepEqual(calls1, [
    'POST https://api.line.me/v2/bot/richmenu',
    'POST https://api-data.line.me/v2/bot/richmenu/richmenu-partial-1/content',
    'DELETE https://api.line.me/v2/bot/richmenu/richmenu-partial-1',
  ]);
  const errText1 = stderr1.join('\n');
  assert.match(errText1, /HTTP 500/);
  assert.match(errText1, /richmenu-partial-1/);
  assert.match(errText1, /削除しました/);
  assert.equal(errText1.includes(token), false);

  // Case 2: Setting default fails (network error containing token) -> created rich menu is deleted, token never leaked
  const calls2 = [];
  const stderr2 = [];
  const code2 = await runCli(['--tenant', 'default'], {
    env,
    fetch: async (url, init) => {
      calls2.push(`${init.method} ${url.href}`);
      if (init.method === 'POST' && url.pathname === '/v2/bot/richmenu') {
        return new Response(JSON.stringify({ richMenuId: 'richmenu-partial-2' }), { status: 200 });
      }
      if (init.method === 'POST' && url.pathname === '/v2/bot/richmenu/richmenu-partial-2/content') {
        return new Response('{}', { status: 200 });
      }
      if (init.method === 'POST' && url.pathname === '/v2/bot/user/all/richmenu/richmenu-partial-2') {
        throw new Error(`socket hang up with Bearer ${token}`);
      }
      if (init.method === 'DELETE' && url.pathname === '/v2/bot/richmenu/richmenu-partial-2') {
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected call: ${init.method} ${url.href}`);
    },
    stdout: () => {
      throw new Error('stdout should not be called on failure');
    },
    stderr: (line) => stderr2.push(line),
  });

  assert.equal(code2, 1);
  assert.deepEqual(calls2, [
    'POST https://api.line.me/v2/bot/richmenu',
    'POST https://api-data.line.me/v2/bot/richmenu/richmenu-partial-2/content',
    'POST https://api.line.me/v2/bot/user/all/richmenu/richmenu-partial-2',
    'DELETE https://api.line.me/v2/bot/richmenu/richmenu-partial-2',
  ]);
  const errText2 = stderr2.join('\n');
  assert.match(errText2, /set_default_richmenu/);
  assert.match(errText2, /削除しました/);
  assert.equal(errText2.includes(token), false);
});

test('Token never appears in thrown errors when API rejects create or times out', async () => {
  const token = `tok-secret-${randomUUID()}`;
  const env = { LINE_CHANNEL_ACCESS_TOKEN: token };

  await assert.rejects(
    setupRichMenu(
      { tenantId: 'default' },
      {
        env,
        fetch: async () => new Response(`Authorization: Bearer ${token}`, { status: 401, statusText: token }),
      },
    ),
    (err) => {
      assert.match(err.message, /HTTP 401/);
      assert.equal(inspect(err, { showHidden: true }).includes(token), false);
      return true;
    },
  );

  await assert.rejects(
    setupRichMenu(
      { tenantId: 'default' },
      {
        env,
        timeoutMs: 15,
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error(`aborted ${token}`)));
          }),
      },
    ),
    (err) => {
      assert.match(err.message, /タイムアウト/);
      assert.equal(inspect(err, { showHidden: true }).includes(token), false);
      return true;
    },
  );
});
