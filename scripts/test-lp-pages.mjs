import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';

import { createPublicApp } from '../dist/index.js';
import { DEFAULT_LP_CONTENT } from '../dist/lp/content.js';
import {
  ALLOWED_LP_ASSETS,
  buildLpContentSecurityPolicy,
  createLpPagesApp,
  resolvePublicLpDir,
} from '../dist/routes/lp-pages.js';
import {
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  buildOgImageSvg,
  generateOgImagePng,
} from './lp/generate-og-image.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parsePngDimensions(buffer) {
  assert.ok(buffer.length >= 24, 'PNG buffer must be at least 24 bytes');
  assert.ok(buffer.subarray(0, 8).equals(PNG_SIGNATURE), 'PNG signature must match');
  assert.equal(buffer.subarray(12, 16).toString('ascii'), 'IHDR', 'First chunk must be IHDR');
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function cloneContent() {
  return structuredClone(DEFAULT_LP_CONTENT);
}

test('GET / returns 200 HTML with all finalized salon-edition Akiume copy sections, akiume.sagaraka.jp, and zero refill-ai', async () => {
  const app = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume-monitor',
    },
  });

  const res = await app.request('https://staging.example.com/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');

  const html = await res.text();
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.ok(html.includes('<html lang="ja">'));
  assert.ok(
    html.includes('<title>アキウメ｜URLを1つ置くだけで公式LINEから美容室のキャンセル枠を自動補充</title>'),
  );

  // Brand name discipline: never expose refill-ai or PascalCase AkiUme
  assert.equal(/refill-ai/i.test(html), false, 'LP HTML must not contain refill-ai');
  assert.equal(/AkiUme/.test(html), false, 'LP HTML must use katakana アキウメ and lowercase akiume only');

  // Verify every section's finalized key copy from Issue #132 / lp-draft.md
  const requiredCopySnippets = [
    // 0. Header
    'アキウメ',
    'akiume',
    '無料モニター相談',
    '相談',
    // 1. FV
    '急なキャンセル、',
    '泣き寝入りしていませんか？',
    'URLを1つ置くだけで、今の公式LINEからカット・カラーの空き枠を自動で埋め戻す。',
    '先着3店舗・3か月無料モニターに相談する',
    '3か月無料モニターに相談',
    'ホットペッパー・Lステップと100%共存 ／ 合わなければURLを消すだけ',
    '14:00',
    '15:00',
    '空き枠 → 補充完了',
    '16:00',
    '公式LINE 応募',
    '山田 花子 様（再来）',
    'カット＋カラー（90分）・本日 15:00〜',
    'OK・確定',
    '見送り',
    // 2. Empathy
    'せっかく埋まっていた予約が、当日のキャンセルでそのまま消えていく。',
    '前日・当日のキャンセルで、カットやカラーの1〜2時間枠がぽっかり空いてしまう',
    'ブロックや配信通数の消費が怖くて送れない',
    'インスタのストーリー投稿や常連さまへの個別連絡は、施術の合間に手が回らない',
    'かといって、今のホットペッパーやサロンボード、Lステップを入れ替えるのは現実的じゃない',
    '今の公式LINEにポンと足せるキャンセル枠専用の仕組み',
    // 3. Solution
    '今のサロン運用は、何ひとつ変えない。',
    '「キャンセル枠を埋める」一点だけに特化した、公式LINEの後付けツールです。',
    '一切変えなくていいもの',
    '予約台帳（ホットペッパービューティー／サロンボード、minimo、ビューティーメリット、紙の予約帳など）',
    '公式LINEの既存ツール（Lステップ、エルメ、自動応答、普段の1対1チャット）',
    '今のリッチメニューや友だちリスト',
    '導入に必要なもの',
    '専用URLを1つ置くだけ',
    '公式LINEの通知権限（Webhookは一切使わないため、既存ツールと干渉しません）',
    // 4. How-to (30s 3 steps)
    '普段は放置。キャンセルが出たときだけ、スマホで30秒。',
    '希望日登録と自動通知',
    'スタッフが見て承認',
    '1名だけ確定・自動締切',
    '新規応募の確認',
    '対象枠：本日 15:00〜',
    // 5. Safety (4 mechanisms)
    '施術中の手間も、二重予約のリスクも増やさない設計。',
    '勝手に予約が確定しない（スタッフ承認制）',
    '一斉配信しないからブロックされにくい',
    'Lステップ・エルメ・手動チャットと100%共存',
    '合わなければURLを消すだけで元通り',
    // 6. Fit
    '合うサロン・合わないサロンを正直にお伝えします。',
    '相性がいい美容室',
    '正直にあまり向かないサロン',
    '公式LINEにすでに友だちが100人以上いて、普段のリピーター連絡に使っている',
    'カット・カラー・トリートメント等で1枠単価が数千円〜数万円あり、直前キャンセルの損失が大きい',
    '少人数・個人経営〜中規模の美容室で、施術中にキャンセル埋め連絡へ手を割けない',
    'Instagramのストーリー投稿だけで毎回すぐに空き枠が埋まっている',
    '美容室を優先してご案内していますが、まつ毛・ネイルサロン等の予約制サロンさまのご相談も歓迎しています。無理な営業は一切しません。',
    // 7. Monitor
    '都内美容室・先着3店舗限定。',
    '3か月無料＋初期設定まるごと代行',
    '完全無料',
    '都内の美容室さま（先着3店舗）',
    'サロン名・個人名は匿名OK',
    '導入の流れ（最短当日〜3日）',
    '簡易フォームからご相談',
    'こちらで初期設定を代行 → URLを1つ置いてスタート',
    // 8. FAQ (all 7 Q&As)
    'Lステップやエルメ、普段の1対1チャットを使っていても本当に大丈夫ですか？',
    'ホットペッパービューティー（サロンボード）と二重予約になりませんか？',
    '公式LINEの無料プラン（月200通）でも使えますか？',
    'カット＋カラーなど複数メニューや所要時間の違いにも対応できますか？',
    '美容室以外のサロン（まつ毛・ネイル等）でも使えますか？',
    '試してみて合わなかったらすぐやめられますか？',
    '3か月無料モニターが終わったら自動で課金されますか？',
    // 9. Final CTA & Footer
    '次のキャンセルから、アキウメで自動で埋め戻してみませんか？',
    '入力1分の簡易フォーム／無理な営業なし／オンライン15分相談からOK',
    'https://akiume.sagaraka.jp',
    '公式LINEに後付けできる美容室向けキャンセル枠自動補充ツール',
    'プライバシーポリシー',
    'お問い合わせ',
  ];

  for (const snippet of requiredCopySnippets) {
    assert.ok(html.includes(snippet), `LP HTML must include finalized copy: ${snippet}`);
  }
});

test('src/lp/render.ts keeps all user-facing copy in src/lp/content.ts with zero hardcoded Japanese literals', async () => {
  const renderSource = await readFile(resolve('src/lp/render.ts'), 'utf8');
  assert.equal(
    /[\u3040-\u30ff\u3400-\u9fff]/.test(renderSource),
    false,
    'src/lp/render.ts must not contain hardcoded Japanese copy; keep all copy in src/lp/content.ts',
  );
});

test('CTA URL priority: LP_CONSULT_FORM_URL (https only) -> content.ts default -> pending state across all 3 CTAs', async () => {
  const contentWithDefault = cloneContent();
  contentWithDefault.cta.defaultConsultFormUrl = 'https://default.example.com/form';

  const envApp = createLpPagesApp({
    content: contentWithDefault,
    env: { LP_CONSULT_FORM_URL: 'https://env.example.com/consult?src=lp' },
  });
  const envHtml = await (await envApp.request('https://staging.example.com/')).text();

  for (const slot of ['header', 'hero', 'final']) {
    const pattern = new RegExp(
      `<a\\b[^>]*href="https://env\\.example\\.com/consult\\?src=lp"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-cta="${slot}"[^>]*data-cta-state="active"`,
    );
    assert.match(envHtml, pattern, `CTA slot "${slot}" must open env URL in new tab with rel=noopener`);
  }

  for (const badUrl of [
    'http://insecure.example.com/form',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'not-a-url',
    'https://evil.example.com/foo bar',
  ]) {
    const fallbackApp = createLpPagesApp({
      content: contentWithDefault,
      env: { LP_CONSULT_FORM_URL: badUrl },
    });
    const fallbackHtml = await (await fallbackApp.request('https://staging.example.com/')).text();
    assert.equal(fallbackHtml.includes(badUrl), false, `Invalid URL ${badUrl} must be ignored`);
    for (const slot of ['header', 'hero', 'final']) {
      const pattern = new RegExp(
        `<a\\b[^>]*href="https://default\\.example\\.com/form"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-cta="${slot}"[^>]*data-cta-state="active"`,
      );
      assert.match(fallbackHtml, pattern, `CTA slot "${slot}" should fall back to content default for ${badUrl}`);
    }
  }

  const pendingApp = createLpPagesApp({ env: {} });
  const pendingHtml = await (await pendingApp.request('https://staging.example.com/')).text();
  for (const slot of ['header', 'hero', 'final']) {
    const pattern = new RegExp(
      `<button\\b[^>]*disabled[^>]*data-cta="${slot}"[^>]*data-cta-state="pending"[^>]*>相談フォーム準備中</button>`,
    );
    assert.match(pendingHtml, pattern, `CTA slot "${slot}" must render pending disabled button when URL is unset`);
  }
  assert.equal(/href=""|href="#"/.test(pendingHtml), false, 'Must not emit empty or # broken CTA links');
});

test('30-second flow stage defaults to interactive live HTML/CSS phone UI and switches to video or GIF via content.ts or LP_DEMO_MEDIA_URL', async () => {
  // 1. Default interactive mock UI
  const mockApp = createLpPagesApp({ env: {} });
  const mockRes = await mockApp.request('https://staging.example.com/');
  const mockHtml = await mockRes.text();
  assert.ok(mockHtml.includes('data-demo-mode="mock"'));
  assert.ok(mockHtml.includes('src="/lp/assets/hero-salon.jpg"'));
  assert.ok(mockHtml.includes('src="/lp/assets/flow-salon-bg.jpg"'));
  assert.ok(mockHtml.includes('新規応募の確認'));
  assert.ok(mockHtml.includes('山田 花子 様（再来）'));
  assert.ok(mockHtml.includes('OK・確定'));
  assert.ok(mockHtml.includes('見送り'));
  assert.equal(mockRes.headers.get('content-security-policy'), buildLpContentSecurityPolicy());

  // 2. content.ts demoMedia = video (/lp/assets/demo.mp4)
  const videoContent = cloneContent();
  videoContent.hero.demoMedia = {
    ...videoContent.hero.demoMedia,
    mode: 'video',
    src: '/lp/assets/demo.mp4',
    poster: '/lp/assets/demo-poster.png',
  };
  const contentVideoApp = createLpPagesApp({ content: videoContent, env: {} });
  const contentVideoRes = await contentVideoApp.request('https://staging.example.com/');
  const contentVideoHtml = await contentVideoRes.text();
  assert.ok(contentVideoHtml.includes('data-demo-mode="video"'));
  assert.match(
    contentVideoHtml,
    /<video\b[^>]*src="\/lp\/assets\/demo\.mp4"[^>]*poster="\/lp\/assets\/demo-poster\.png"[^>]*autoplay[^>]*muted[^>]*loop[^>]*playsinline/,
  );
  assert.ok(contentVideoRes.headers.get('content-security-policy').includes("media-src 'self';"));

  // 3. content.ts demoMedia = gif (/lp/assets/demo.gif)
  const gifContent = cloneContent();
  gifContent.hero.demoMedia = {
    ...gifContent.hero.demoMedia,
    mode: 'gif',
    src: '/lp/assets/demo.gif',
  };
  const contentGifApp = createLpPagesApp({ content: gifContent, env: {} });
  const contentGifHtml = await (await contentGifApp.request('https://staging.example.com/')).text();
  assert.ok(contentGifHtml.includes('data-demo-mode="gif"'));
  assert.match(
    contentGifHtml,
    /<img\b[^>]*src="\/lp\/assets\/demo\.gif"[^>]*loading="lazy"/,
  );

  // 4. LP_DEMO_MEDIA_URL external mp4 overrides content and adds exact origin to CSP media-src
  const envVideoApp = createLpPagesApp({
    content: gifContent,
    env: { LP_DEMO_MEDIA_URL: 'https://cdn.example.com/media/akiume.mp4?v=1' },
  });
  const envVideoRes = await envVideoApp.request('https://staging.example.com/');
  const envVideoHtml = await envVideoRes.text();
  const envVideoCsp = envVideoRes.headers.get('content-security-policy');
  assert.ok(envVideoHtml.includes('data-demo-mode="video"'));
  assert.match(
    envVideoHtml,
    /<video\b[^>]*src="https:\/\/cdn\.example\.com\/media\/akiume\.mp4\?v=1"[^>]*autoplay[^>]*muted[^>]*loop[^>]*playsinline/,
  );
  assert.ok(envVideoCsp.includes("media-src 'self' https://cdn.example.com;"));
  assert.ok(envVideoCsp.includes("img-src 'self';"));

  // 5. LP_DEMO_MEDIA_URL external gif adds exact origin to CSP img-src
  const envGifApp = createLpPagesApp({
    env: { LP_DEMO_MEDIA_URL: 'https://media.example.org/demo.gif' },
  });
  const envGifRes = await envGifApp.request('https://staging.example.com/');
  const envGifHtml = await envGifRes.text();
  const envGifCsp = envGifRes.headers.get('content-security-policy');
  assert.ok(envGifHtml.includes('data-demo-mode="gif"'));
  assert.match(
    envGifHtml,
    /<img\b[^>]*src="https:\/\/media\.example\.org\/demo\.gif"[^>]*loading="lazy"/,
  );
  assert.ok(envGifCsp.includes("img-src 'self' https://media.example.org;"));
  assert.ok(envGifCsp.includes("media-src 'self';"));

  // 6. Unsafe LP_DEMO_MEDIA_URL values are ignored and fall back to mock UI
  for (const unsafeMedia of [
    'http://insecure.example.com/demo.mp4',
    'javascript:alert(1)',
    '/lp/assets/../package.json',
    '/lp/assets/unknown.mp4',
  ]) {
    const safeFallbackApp = createLpPagesApp({ env: { LP_DEMO_MEDIA_URL: unsafeMedia } });
    const safeHtml = await (await safeFallbackApp.request('https://staging.example.com/')).text();
    assert.ok(safeHtml.includes('data-demo-mode="mock"'), `Unsafe demo URL ${unsafeMedia} must fall back to mock`);
    assert.equal(safeHtml.includes(unsafeMedia), false);
  }
});

test('SEO, OGP, Twitter card, favicon, LP_SITE_URL, and LP_PUBLIC_BASE_URL absolute URLs are emitted properly', async () => {
  const app = createLpPagesApp({
    env: {
      APP_ENV: 'prod',
      LP_SITE_URL: 'https://akiume.sagaraka.jp/',
    },
  });

  const res = await app.request('http://127.0.0.1:8080/');
  const html = await res.text();

  assert.ok(html.includes('<meta name="description" content="'));
  assert.ok(html.includes('<link rel="canonical" href="https://akiume.sagaraka.jp/">'));
  assert.ok(html.includes('<link rel="icon" type="image/svg+xml" href="/lp/assets/favicon.svg">'));
  assert.ok(
    html.includes('<meta property="og:title" content="アキウメ｜URLを1つ置くだけで公式LINEから美容室のキャンセル枠を自動補充">'),
  );
  assert.ok(html.includes('<meta property="og:description" content="'));
  assert.ok(html.includes('<meta property="og:type" content="website">'));
  assert.ok(html.includes('<meta property="og:url" content="https://akiume.sagaraka.jp/">'));
  assert.ok(html.includes('<meta property="og:image" content="https://akiume.sagaraka.jp/lp/assets/og-image.png">'));
  assert.ok(html.includes('<meta property="og:site_name" content="アキウメ">'));
  assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'));
  assert.ok(html.includes('<meta name="twitter:image" content="https://akiume.sagaraka.jp/lp/assets/og-image.png">'));

  // LP_PUBLIC_BASE_URL fallback when LP_SITE_URL is unset
  const publicBaseApp = createLpPagesApp({
    env: {
      APP_ENV: 'prod',
      LP_PUBLIC_BASE_URL: 'https://akiume.sagaraka.jp/',
    },
  });
  const publicBaseHtml = await (await publicBaseApp.request('http://127.0.0.1:8080/')).text();
  assert.ok(publicBaseHtml.includes('<link rel="canonical" href="https://akiume.sagaraka.jp/">'));
  assert.ok(publicBaseHtml.includes('<meta property="og:image" content="https://akiume.sagaraka.jp/lp/assets/og-image.png">'));

  // Without LP_SITE_URL / LP_PUBLIC_BASE_URL, falls back to request origin
  const fallbackApp = createLpPagesApp({ env: { APP_ENV: 'staging' } });
  const fallbackHtml = await (await fallbackApp.request('https://refill-staging.run.app/')).text();
  assert.ok(fallbackHtml.includes('<link rel="canonical" href="https://refill-staging.run.app/">'));
  assert.ok(fallbackHtml.includes('<meta property="og:url" content="https://refill-staging.run.app/">'));
  assert.ok(fallbackHtml.includes('<meta property="og:image" content="https://refill-staging.run.app/lp/assets/og-image.png">'));
});

test('APP_ENV controls noindex meta tag and /robots.txt Allow/Disallow', async () => {
  for (const env of [{ APP_ENV: 'staging' }, {}]) {
    const app = createLpPagesApp({ env });

    const lpHtml = await (await app.request('https://staging.example.com/')).text();
    assert.ok(lpHtml.includes('<meta name="robots" content="noindex, nofollow">'));

    const privacyHtml = await (await app.request('https://staging.example.com/privacy')).text();
    assert.ok(privacyHtml.includes('<meta name="robots" content="noindex, nofollow">'));

    const robotsRes = await app.request('https://staging.example.com/robots.txt');
    assert.equal(robotsRes.status, 200);
    assert.equal(robotsRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    const robotsTxt = await robotsRes.text();
    assert.ok(robotsTxt.includes('User-agent: *'));
    assert.ok(robotsTxt.includes('Disallow: /'));
    assert.equal(robotsTxt.includes('Allow: /'), false);
  }

  const prodApp = createLpPagesApp({ env: { APP_ENV: 'prod' } });

  const prodLpHtml = await (await prodApp.request('https://prod.example.com/')).text();
  assert.equal(prodLpHtml.includes('noindex'), false);

  const prodPrivacyHtml = await (await prodApp.request('https://prod.example.com/privacy')).text();
  assert.equal(prodPrivacyHtml.includes('noindex'), false);

  const prodRobotsRes = await prodApp.request('https://prod.example.com/robots.txt');
  assert.equal(prodRobotsRes.status, 200);
  const prodRobotsTxt = await prodRobotsRes.text();
  assert.ok(prodRobotsTxt.includes('User-agent: *'));
  assert.ok(prodRobotsTxt.includes('Allow: /'));
  assert.equal(prodRobotsTxt.includes('Disallow: /'), false);
});

test('GET /privacy renders required privacy policy sections, akiume.sagaraka.jp, zero refill-ai, and bidirectional links with LP', async () => {
  const app = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_SITE_URL: 'https://akiume.sagaraka.jp',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume',
    },
  });

  const lpHtml = await (await app.request('https://staging.example.com/')).text();
  assert.ok(lpHtml.includes('href="/privacy"'), 'LP footer must link to /privacy');

  const res = await app.request('https://staging.example.com/privacy');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));

  const html = await res.text();
  assert.equal(/refill-ai/i.test(html), false, '/privacy must not contain refill-ai');
  assert.equal(/AkiUme/.test(html), false, '/privacy must not contain PascalCase AkiUme');
  assert.ok(html.includes('<link rel="canonical" href="https://akiume.sagaraka.jp/privacy">'));
  assert.ok(html.includes('href="/"'), '/privacy must link back to LP /');

  for (const required of [
    'プライバシーポリシー',
    'アキウメ運営事務局',
    'akiume.sagaraka.jp',
    '制定日',
    '取得する情報',
    'LINE ユーザー ID',
    '利用目的',
    '第三者提供',
    '外部サービスの利用',
    'Google Cloud',
    '開示・訂正・削除等の請求窓口',
  ]) {
    assert.ok(html.includes(required), `/privacy must contain: ${required}`);
  }
});

test('Footer contact link switches between mailto: (LP_CONTACT_EMAIL), consult form URL, and pending fallback', async () => {
  const mailApp = createLpPagesApp({
    env: {
      LP_CONTACT_EMAIL: 'contact@akiume.sagaraka.jp',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/consult',
    },
  });
  const mailHtml = await (await mailApp.request('https://staging.example.com/')).text();
  assert.match(
    mailHtml,
    /<a\b[^>]*href="mailto:contact@akiume\.sagaraka\.jp"[^>]*data-contact-link="email"[^>]*>お問い合わせ<\/a>/,
  );

  const formApp = createLpPagesApp({
    env: {
      LP_CONSULT_FORM_URL: 'https://forms.example.com/consult',
    },
  });
  const formHtml = await (await formApp.request('https://staging.example.com/')).text();
  assert.match(
    formHtml,
    /<a\b[^>]*href="https:\/\/forms\.example\.com\/consult"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-contact-link="form"[^>]*>お問い合わせ<\/a>/,
  );

  const noneApp = createLpPagesApp({ env: {} });
  const noneHtml = await (await noneApp.request('https://staging.example.com/')).text();
  assert.match(
    noneHtml,
    /<span\b[^>]*data-contact-link="pending"[^>]*>お問い合わせ（準備中）<\/span>/,
  );
});

test('GET /lp/assets/* serves allowlisted files (including salon JPEGs) and rejects traversal, encoded paths, subdirectories, and unknown names with 404', async () => {
  const assetsDir = resolvePublicLpDir();
  assert.ok(assetsDir.endsWith('/public/lp'));

  const app = createLpPagesApp({ env: {} });

  for (const filename of [
    'styles.css',
    'lp.js',
    'og-image.png',
    'favicon.svg',
    'hero-salon.jpg',
    'flow-salon-bg.jpg',
    'rose-marble-bg.jpg',
  ]) {
    const res = await app.request(`/lp/assets/${filename}`);
    assert.equal(res.status, 200, `Expected 200 for /lp/assets/${filename}`);
    assert.equal(res.headers.get('content-type'), ALLOWED_LP_ASSETS[filename]);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    const body = Buffer.from(await res.arrayBuffer());
    const onDisk = await readFile(resolve(assetsDir, filename));
    assert.ok(body.equals(onDisk), `Served asset ${filename} must match file on disk`);
  }

  const blockedPaths = [
    '/lp/assets',
    '/lp/assets/',
    '/lp/assets/../package.json',
    '/lp/assets/../../package.json',
    '/lp/assets/%2e%2e/package.json',
    '/lp/assets/%2e%2e%2fpackage.json',
    '/lp/assets/..%2fpackage.json',
    '/lp/assets/%2E%2E/package.json',
    '/lp/assets/styles.css%00.txt',
    '/lp/assets/sub/styles.css',
    '/lp/assets/styles.css/extra',
    '/lp/assets/unknown.js',
    '/lp/assets/package.json',
    '/lp/assets/.env',
    '/lp/assets/..',
  ];

  for (const path of blockedPaths) {
    const res = await app.request(path);
    assert.equal(res.status, 404, `Expected 404 for ${path}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

test('LP enforces strict CSP (Google Fonts only, no external JS/analytics), design discipline, and safe lp.js', async () => {
  const app = createLpPagesApp({ env: { APP_ENV: 'prod' } });
  const res = await app.request('https://akiume.sagaraka.jp/');
  const csp = res.headers.get('content-security-policy');
  assert.ok(csp);
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("style-src 'self' https://fonts.googleapis.com"));
  assert.ok(csp.includes("font-src 'self' https://fonts.gstatic.com"));
  assert.ok(csp.includes("connect-src 'none'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.equal(csp.includes("'unsafe-inline'"), false);
  assert.equal(csp.includes("'unsafe-eval'"), false);

  const html = await res.text();
  // Script tags: only local /lp/assets/lp.js, empty body
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1);
  assert.ok(scriptTags[0][1].includes('src="/lp/assets/lp.js"'));
  assert.equal(scriptTags[0][2].trim(), '');

  // Stylesheets: Google Fonts (Shippori Mincho + Noto Sans JP) and local /lp/assets/styles.css only
  const styleLinks = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)];
  assert.equal(styleLinks.length, 2);
  assert.ok(
    styleLinks.some((m) => m[0].includes('https://fonts.googleapis.com/css2?family=Noto+Sans+JP') && m[0].includes('Shippori+Mincho')),
    'Must load Google Fonts for Shippori Mincho and Noto Sans JP',
  );
  assert.ok(
    styleLinks.some((m) => m[0].includes('href="/lp/assets/styles.css"')),
    'Must load local /lp/assets/styles.css',
  );
  assert.ok(html.includes('<link rel="preconnect" href="https://fonts.googleapis.com">'));
  assert.ok(html.includes('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'));
  assert.equal(/<style\b/i.test(html), false, 'Must not contain inline <style> tags');
  assert.equal(/googletagmanager|google-analytics|facebook\.net/i.test(html), false);

  // Forbidden UI/copy patterns check on HTML
  assert.equal(/\beyebrow\b|\bkicker\b|lp-eyebrow|lp-badge/i.test(html), false, 'HTML must not contain eyebrow/kicker/badge patterns');
  assert.equal(/<br\s*\/?>\s*<em\b/i.test(html), false, 'HTML must not split headlines with <br><em>');
  assert.equal(/—/.test(html), false, 'LP HTML must not contain em-dashes');

  // CSS discipline checks
  const cssSource = await readFile(resolve(resolvePublicLpDir(), 'styles.css'), 'utf8');
  assert.equal(/transition\s*:\s*all\b/i.test(cssSource), false, 'CSS must not use transition: all');
  assert.equal(/\.eyebrow\b|\.kicker\b|\.lp-eyebrow\b|\.lp-badge\b/i.test(cssSource), false, 'CSS must not define eyebrow/kicker/badge classes');
  assert.equal(/\bmonospace\b/i.test(cssSource), false, 'CSS must not introduce a 3rd monospace font family');
  assert.ok(cssSource.includes('font-variant-numeric: tabular-nums;'), 'CSS must use tabular-nums');
  assert.ok(cssSource.includes('@media (prefers-reduced-motion: reduce)'), 'CSS must honor prefers-reduced-motion');
  assert.ok(cssSource.includes('Shippori Mincho'), 'CSS must specify Shippori Mincho');
  assert.ok(cssSource.includes('Noto Sans JP'), 'CSS must specify Noto Sans JP');

  // No tiny < 13px font sizes anywhere in CSS
  const pxSizes = [...cssSource.matchAll(/font-size\s*:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
  for (const px of pxSizes) {
    assert.ok(px >= 13, `CSS font-size must be >= 13px, found ${px}px`);
  }
  const remSizes = [...cssSource.matchAll(/font-size\s*:\s*([0-9.]+)rem/g)].map((m) => Number(m[1]));
  for (const rem of remSizes) {
    assert.ok(rem >= 0.8125, `CSS font-size must be >= 0.8125rem (13px), found ${rem}rem`);
  }

  // lp.js syntax and unsafe sink checks
  const jsPath = resolve(resolvePublicLpDir(), 'lp.js');
  execFileSync(process.execPath, ['--check', jsPath], { stdio: 'pipe' });
  const jsSource = await readFile(jsPath, 'utf8');
  assert.equal(/\binnerHTML\b/.test(jsSource), false);
  assert.equal(/\bouterHTML\b/.test(jsSource), false);
  assert.equal(/\binsertAdjacentHTML\b/.test(jsSource), false);
  assert.equal(/\bdocument\.write\b/.test(jsSource), false);
  assert.equal(/\beval\s*\(/.test(jsSource), false);
  assert.equal(/\bconsole\.(log|info|debug|warn|error)\b/.test(jsSource), false);
});

test('Initial code payload (HTML + CSS + JS + favicon) is <= 200KB and mobile CSS meets >= 48px CTA height', async () => {
  const app = createLpPagesApp({
    env: {
      APP_ENV: 'prod',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume-monitor',
      LP_SITE_URL: 'https://akiume.sagaraka.jp',
    },
  });

  const htmlBytes = Buffer.byteLength(await (await app.request('https://akiume.sagaraka.jp/')).text(), 'utf8');
  const cssBuf = Buffer.from(await (await app.request('/lp/assets/styles.css')).arrayBuffer());
  const jsBuf = Buffer.from(await (await app.request('/lp/assets/lp.js')).arrayBuffer());
  const faviconBuf = Buffer.from(await (await app.request('/lp/assets/favicon.svg')).arrayBuffer());

  const totalInitialBytes = htmlBytes + cssBuf.byteLength + jsBuf.byteLength + faviconBuf.byteLength;
  assert.ok(
    totalInitialBytes <= 200 * 1024,
    `Initial transfer size must be <= 204800 bytes, got ${totalInitialBytes} (html=${htmlBytes}, css=${cssBuf.byteLength}, js=${jsBuf.byteLength}, favicon=${faviconBuf.byteLength})`,
  );

  const cssText = cssBuf.toString('utf8');
  assert.ok(cssText.includes('--tap-height: 48px;'), 'CSS must enforce >= 48px tap height');
  assert.ok(cssText.includes('overflow-x: clip;'), 'CSS must prevent horizontal scroll on mobile');
  assert.ok(cssText.includes('min-height: 48px;'), 'Header CTA link must have min-height >= 48px');
  assert.ok(cssText.includes('min-height: 54px;'), 'Primary CTA buttons must have min-height >= 48px');
  assert.ok(cssText.includes('word-break: auto-phrase;'), 'CSS must enforce phrase-aware Japanese line breaking');
  assert.ok(cssText.includes('@media (min-width: 768px)'), 'CSS must define dedicated tablet breakpoint');
  assert.ok(cssText.includes('@media (min-width: 1024px)'), 'CSS must define dedicated desktop breakpoint');
  assert.match(
    cssText,
    /\.lp-phone-notch\s*\{[^}]*display:\s*none;/,
    'Mobile CSS must hide phone bezel notch to avoid phone-in-phone clutter',
  );
});

test('Committed public/lp/og-image.png and generator produce valid 1200x630 PNGs with updated branding', async () => {
  const committedPng = await readFile(resolve(resolvePublicLpDir(), 'og-image.png'));
  const committedDims = parsePngDimensions(committedPng);
  assert.deepEqual(committedDims, { width: 1200, height: 630 });

  const svg = buildOgImageSvg();
  assert.ok(svg.includes('アキウメ'));
  assert.ok(svg.includes('akiume.sagaraka.jp'));
  assert.ok(svg.includes('公式LINEから美容室の'));
  assert.equal(/refill-ai|AkiUme/i.test(svg.replaceAll('akiume', '')), false);

  const generated = generateOgImagePng();
  assert.equal(generated.width, OG_IMAGE_WIDTH);
  assert.equal(generated.height, OG_IMAGE_HEIGHT);
  assert.deepEqual(parsePngDimensions(generated.buffer), { width: 1200, height: 630 });
});

test('createPublicApp preserves LP Cache-Control and LIFF security headers across all mounted routes', async () => {
  const app = createPublicApp({
    env: {
      APP_ENV: 'staging',
      K_REVISION: 'fixture-staging-lp-001',
      LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000000-DemoSalonLiff',
      LINE_TENANT_LIFF_CHANNEL_ID_DEMO_SALON: '2000000000',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume',
    },
  });

  // LP HTML and robots.txt must retain Cache-Control: public, max-age=300 (not overwritten by LIFF middleware)
  for (const path of ['/', '/privacy', '/robots.txt']) {
    const res = await app.request(path);
    assert.equal(res.status, 200, `Expected 200 for GET ${path}`);
    assert.equal(
      res.headers.get('cache-control'),
      'public, max-age=300',
      `Expected public, max-age=300 for GET ${path}`,
    );
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    const headRes = await app.request(path, { method: 'HEAD' });
    assert.equal(headRes.status, 200, `Expected 200 for HEAD ${path}`);
    assert.equal(
      headRes.headers.get('cache-control'),
      'public, max-age=300',
      `Expected public, max-age=300 for HEAD ${path}`,
    );
  }

  // LP static assets must retain Cache-Control: no-cache
  for (const filename of [
    'styles.css',
    'lp.js',
    'favicon.svg',
    'og-image.png',
    'hero-salon.jpg',
    'flow-salon-bg.jpg',
    'rose-marble-bg.jpg',
  ]) {
    const path = `/lp/assets/${filename}`;
    const res = await app.request(path);
    assert.equal(res.status, 200, `Expected 200 for GET ${path}`);
    assert.equal(res.headers.get('cache-control'), 'no-cache', `Expected no-cache for GET ${path}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }

  const traversalRes = await app.request('/lp/assets/..%2fpackage.json');
  assert.equal(traversalRes.status, 404);
  assert.equal(traversalRes.headers.get('cache-control'), 'no-store');
  assert.equal(traversalRes.headers.get('x-content-type-options'), 'nosniff');

  // Health route unchanged
  const healthRes = await app.request('/health');
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('cache-control'), 'no-store');
  assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(healthRes.headers.get('x-cloud-run-revision'), 'fixture-staging-lp-001');
  assert.deepEqual(await healthRes.json(), { status: 'ok' });

  // LIFF pages and assets retain their respective headers
  const liffPageRes = await app.request('/liff/demo-salon');
  assert.equal(liffPageRes.status, 200);
  assert.equal(liffPageRes.headers.get('cache-control'), 'no-store');
  assert.equal(liffPageRes.headers.get('x-content-type-options'), 'nosniff');

  const liffAssetRes = await app.request('/liff/assets/common.js');
  assert.equal(liffAssetRes.status, 200);
  assert.equal(liffAssetRes.headers.get('cache-control'), 'no-cache');
  assert.equal(liffAssetRes.headers.get('x-content-type-options'), 'nosniff');

  // LIFF customer & admin APIs (unauthenticated) must retain 401 + no-store + nosniff
  const customerMeRes = await app.request('/api/liff/demo-salon/me');
  assert.equal(customerMeRes.status, 401);
  assert.equal(customerMeRes.headers.get('cache-control'), 'no-store');
  assert.equal(customerMeRes.headers.get('x-content-type-options'), 'nosniff');

  const adminSummaryRes = await app.request('/api/liff/demo-salon/admin/summary');
  assert.equal(adminSummaryRes.status, 401);
  assert.equal(adminSummaryRes.headers.get('cache-control'), 'no-store');
  assert.equal(adminSummaryRes.headers.get('x-content-type-options'), 'nosniff');

  // Internal/webhook/unknown routes remain 404 with no-store
  for (const [path, init] of [
    ['/internal/refill-notify', { method: 'POST' }],
    ['/internal/line-receipt', { method: 'POST' }],
    ['/webhook/line', { method: 'POST' }],
    ['/webhook/line/demo-salon', { method: 'POST' }],
    ['/unknown-route', undefined],
  ]) {
    const res = await app.request(path, init);
    assert.equal(res.status, 404, `Expected 404 for ${path}`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
});
