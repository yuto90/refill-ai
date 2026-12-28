import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { createPublicApp } from '../dist/index.js';
import { DEFAULT_LP_CONTENT } from '../dist/lp/content.js';
import {
  ALLOWED_LP_ASSETS,
  buildLpContentSecurityPolicy,
  createLpPagesApp,
  resolvePublicLpDir,
} from '../dist/routes/lp-pages.js';
import { resolveSelfServeCheckoutReadiness } from '../dist/services/stripe-billing.js';
import {
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  buildOgImageSvg,
  generateOgImagePng,
} from './lp/generate-og-image.mjs';
import {
  APPLE_TOUCH_ICON_SIZE,
  buildAppleTouchIconSvg,
  generateAppleTouchIconPng,
} from './lp/generate-apple-touch-icon.mjs';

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

test('GET / returns 200 HTML with WhatYa-style finalized copy (all 8 sections incl. flex-wait + 11 FAQs), single standard plan, © 2026 sagaraka, zero monitor copy, zero AI auto-setup copy, zero refill-ai, and zero competitor names', async () => {
  const app = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume-consult',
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
    html.includes('<title>アキウメ｜今の公式LINEはそのまま。キャンセル枠だけ、自動で埋める。</title>'),
  );

  // Brand name discipline: never expose refill-ai or PascalCase AkiUme
  assert.equal(/refill-ai/i.test(html), false, 'LP HTML must not contain refill-ai');
  assert.equal(/AkiUme/.test(html), false, 'LP HTML must use katakana アキウメ and lowercase akiume only');

  // Zero competitor product names anywhere in LP HTML
  for (const forbidden of [
    'Lステップ',
    'エルメ',
    'ホットペッパー',
    'サロンボード',
    'minimo',
    'ビューティーメリット',
    '予約魔人',
    'Airリザーブ',
    'STORES',
  ]) {
    assert.equal(html.includes(forbidden), false, `LP HTML must not contain competitor name: ${forbidden}`);
  }

  // Mock 5 fixes & reference image lower-section typo exclusion verification
  for (const forbiddenTypo of [
    '募集の時',
    'スロット確定',
    '予充完定',
    'アキウス',
    '1,900円',
    '初期費用130円',
  ]) {
    assert.equal(html.includes(forbiddenTypo), false, `LP HTML must not contain typo or non-generic term: ${forbiddenTypo}`);
  }

  // Zero monitor-campaign terms anywhere in rendered / HTML (meta, aria-label, body, footer)
  for (const forbiddenMonitorTerm of [
    'モニター',
    '先着3店舗',
    '3か月無料',
    '1,980',
  ]) {
    assert.equal(
      html.includes(forbiddenMonitorTerm),
      false,
      `LP HTML must not contain monitor campaign term: ${forbiddenMonitorTerm}`,
    );
  }
  assert.equal(html.includes('lp-cta-limit-tag'), false, 'Hero CTA must not render lp-cta-limit-tag');
  assert.equal(html.includes('data-pricing-plan="monitor"'), false, 'Pricing must not render monitor plan card');

  // Zero AI auto-setup claims anywhere in LP HTML (Issue #167 onboarding proxy copy rule)
  for (const forbiddenAiTerm of [
    'AIが自動設定',
    'AI自動設定',
    'AIで自動設定',
    '写真1枚で自動',
    '写真１枚で自動',
    '自動設定',
  ]) {
    assert.equal(
      html.includes(forbiddenAiTerm),
      false,
      `LP HTML must not contain AI auto-setup term: ${forbiddenAiTerm}`,
    );
  }
  assert.equal(/(?<![A-Za-z])AI(?![A-Za-z])/.test(html), false, 'LP HTML must not contain standalone AI claim');

  // Verify section count remains exactly 8 (no new section added)
  const sectionMatches = [...html.matchAll(/<section\b/g)];
  assert.equal(sectionMatches.length, 8, 'LP must render exactly 8 sections');

  // Verify single centered standard pricing card
  const pricingCardMatches = [...html.matchAll(/<article class="lp-plan-card\b/g)];
  assert.equal(pricingCardMatches.length, 1, 'LP pricing must render exactly 1 standard plan card');
  assert.ok(html.includes('data-pricing-plan="standard"'), 'LP pricing must render standard plan card');

  // Verify CTA aria-labels match updated copy
  assert.ok(
    html.includes('aria-label="無料で導入相談（新しいタブで開く）"'),
    'Header CTA aria-label must match updated label',
  );
  assert.ok(
    html.includes('aria-label="無料で導入相談・デモを申し込む（新しいタブで開く）"'),
    'Hero CTA aria-label must match updated label',
  );
  assert.ok(
    html.includes('aria-label="1分フォームで導入相談・デモを申し込む（新しいタブで開く）"'),
    'Final CTA aria-label must match updated label',
  );

  // Hero visual impact & structure verification (PC & mobile unified)
  assert.ok(html.includes('lp-hero-bg-pc'), 'Hero must render PC multi-layer wave backdrop SVG');
  assert.ok(html.includes('lp-hero-bg-sp'), 'Hero must render mobile multi-layer wave backdrop SVG');
  assert.ok(html.includes('lp-hero-bottom-wave'), 'Hero must render smooth white bottom wave transition SVG');
  assert.ok(html.includes('<span class="lp-hero-accent-word">キャンセル枠</span>だけ、'), 'Hero H1 line 2 must highlight キャンセル枠 in emerald');
  assert.ok(html.includes('<span class="lp-hero-marker">自動で埋める。</span>'), 'Hero H1 line 3 must apply yellow marker to 自動で埋める。');
  assert.ok(html.includes('lp-float-alert') && html.includes('lp-float-check') && html.includes('lp-float-line'), 'Hero phone stage must render floating glass accents');

  // Verify Step 03 timeline is strictly in ascending order: 11:00 -> 13:00 -> 15:00 予約確定・満席 -> 17:00
  const step3Start = html.indexOf('data-step-index="2"');
  assert.ok(step3Start !== -1, 'Step 03 card must exist');
  const step3Slice = html.slice(step3Start, step3Start + 1800);
  const idx11 = step3Slice.indexOf('11:00');
  const idx13 = step3Slice.indexOf('13:00');
  const idx15 = step3Slice.indexOf('15:00');
  const idx15Status = step3Slice.indexOf('予約確定・満席');
  const idx17 = step3Slice.indexOf('17:00');
  assert.ok(
    idx11 > 0 && idx13 > idx11 && idx15 > idx13 && idx15Status > idx15 && idx17 > idx15Status,
    'Step 03 timeline must be strictly ascending: 11:00 -> 13:00 -> 15:00 予約確定・満席 -> 17:00',
  );

  // Verify no heading calls the service キャンセル待ちツール
  const headingMatches = [...html.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi)];
  for (const m of headingMatches) {
    assert.equal(
      m[1].includes('キャンセル待ちツール'),
      false,
      `Heading must not call the service キャンセル待ちツール: ${m[0]}`,
    );
  }

  // Verify section ordering & alternating background surfaces:
  // #how-to (gray) -> #flex-wait (white) -> #report (gray) -> #pricing (white) -> #faq (gray)
  const idxHowTo = html.indexOf('<section class="lp-section lp-surface-gray" id="how-to">');
  const idxFlexWait = html.indexOf('<section class="lp-section lp-surface-white" id="flex-wait">');
  const idxReport = html.indexOf('<section class="lp-section lp-surface-gray" id="report">');
  const idxPricing = html.indexOf('<section class="lp-section lp-surface-white" id="pricing">');
  const idxFaq = html.indexOf('<section class="lp-section lp-surface-gray" id="faq">');
  assert.ok(idxHowTo > 0, 'Section #how-to must use gray surface');
  assert.ok(idxFlexWait > idxHowTo, 'Section #flex-wait must use white surface and appear after #how-to');
  assert.ok(idxReport > idxFlexWait, 'Section #report must use gray surface and appear after #flex-wait');
  assert.ok(idxPricing > idxReport, 'Section #pricing must use white surface and appear after #report');
  assert.ok(idxFaq > idxPricing, 'Section #faq must use gray surface and appear after #pricing');

  // Verify flex-wait 2x3 (6-slot) phone mock has exactly 2 ON slots (weekday-evening & weekend-morning) and 4 OFF slots
  const flexSectionHtml = html.slice(idxFlexWait, idxReport);
  assert.ok(flexSectionHtml.includes('data-flex-grid="2x3"'), 'Flex-wait section must render 2x3 grid');
  const slotMatches = [...flexSectionHtml.matchAll(/data-flex-slot="([^"]+)"\s+data-selected="(true|false)"/g)];
  assert.equal(slotMatches.length, 6, 'Flex-wait phone mock must render exactly 6 slots');
  const slotStates = Object.fromEntries(slotMatches.map((m) => [m[1], m[2] === 'true']));
  assert.deepEqual(slotStates, {
    'weekday-morning': false,
    'weekday-afternoon': false,
    'weekday-evening': true,
    'weekend-morning': true,
    'weekend-afternoon': false,
    'weekend-evening': false,
  });

  // Verify exactly 11 FAQ accordion items, insertion order, and Q/A pairing
  const idxConsult = html.indexOf('<section class="lp-section lp-section-final" id="consult">');
  assert.ok(idxConsult > idxFaq, 'Section #consult must appear after #faq');
  const faqSectionHtml = html.slice(idxFaq, idxConsult);
  const htmlOutsideFaq = html.slice(0, idxFaq) + html.slice(idxConsult);
  assert.equal(
    htmlOutsideFaq.includes('カット＋カラー'),
    false,
    'Non-FAQ LP sections (hero/step mocks, etc.) must keep industry-generic 90分コース without カット＋カラー',
  );

  const faqMatches = [...html.matchAll(/<details class="lp-faq-item">/g)];
  assert.equal(faqMatches.length, 11, 'LP must render all 11 FAQ accordion items');
  const faqItemBlocks = [...faqSectionHtml.matchAll(/<details class="lp-faq-item">([\s\S]*?)<\/details>/g)];
  assert.equal(faqItemBlocks.length, 11, 'LP #faq section must render all 11 FAQ accordion blocks');
  const faqPairs = faqItemBlocks.map((m, idx) => {
    const qMatch = m[1].match(/<span class="lp-faq-q-text">([^<]+)<\/span>/);
    const aMatch = m[1].match(/<div class="lp-faq-answer">[\s\S]*?<p>([^<]+)<\/p>/);
    assert.ok(qMatch, `FAQ item #${idx + 1} must contain question text`);
    assert.ok(aMatch, `FAQ item #${idx + 1} must contain answer text`);
    return { question: qMatch[1], answer: aMatch[1] };
  });
  const faqQuestions = faqPairs.map((pair) => pair.question);
  assert.equal(faqQuestions.length, 11, 'LP must render 11 FAQ question texts');
  assert.deepEqual(faqPairs[3], {
    question: 'メニューごとの所要時間の違いにも対応できますか？',
    answer:
      'はい。メニューごとに所要時間を登録しておくと、空いた枠の時間（例：60分・90分）を指定して募集したときに、その時間に収まるメニューを希望しているお客さまにだけ案内が届きます。カット＋カラーのような組み合わせのご希望は、応募内容を見て「OK・確定」か「見送り」を選べます。',
  });
  assert.equal(faqQuestions[4], '最初のメニュー登録や初期設定は大変ですか？');
  assert.equal(faqQuestions[5], 'お客さまは日付を決めないと登録できませんか？');
  assert.equal(faqQuestions[6], '実際にどれくらい効果があったか分かりますか？');
  assert.equal(
    html.includes('複数メニューや所要時間の違いにも対応できますか？'),
    false,
    'FAQ #4 question must not retain legacy copy',
  );
  assert.equal(
    html.includes('スタッフ側で空いた枠の時間（例：60分・90分など）を指定して募集でき'),
    false,
    'FAQ #4 answer must not retain legacy copy',
  );
  assert.equal(
    html.includes('希望日を登録した方へ少人数ずつ通知するため'),
    false,
    'Free plan FAQ answer must be updated to include weekday/time-of-day registration',
  );
  assert.equal(
    html.includes('初期費用 0円（初期設定サポート込み）'),
    false,
    'Pricing details must be updated to onboarding proxy copy',
  );
  assert.equal(
    html.includes('初期費用は0円。まずは15分の無料オンライン相談・画面デモから始められます。'),
    false,
    'Pricing lead must be updated to onboarding proxy copy',
  );
  assert.equal(
    html.includes('入力1分の簡易フォーム。無理な営業はなく、オンライン15分相談から始められます。'),
    false,
    'Final CTA lead must be updated to onboarding proxy copy',
  );

  // Verify finalized copy across all 7 sections + header + footer
  const requiredCopySnippets = [
    // 0. Header
    'アキウメ',
    'akiume',
    '無料で導入相談',
    // 1. FV
    '既存のLINEはそのまま！自動で枠が埋まる',
    'LINE自動予約補充システム',
    '今の公式LINEはそのまま。',
    'キャンセル枠だけ、自動で埋める。',
    '予約台帳も普段のLINE運用も変えずに、URLを1つ置くだけの後付けシステム。',
    '急なキャンセルが出たときだけ、希望者へ自動でLINE通知します。',
    '無料で導入相談・デモを申し込む',
    '既存の予約台帳・配信ツールと100%共存 ／ 合わなければURLを消すだけ',
    '本日 15:00〜（90分）に',
    '空き枠が出ました！',
    '1タップで応募する',
    '山田 花子 様（再来）・90分コース',
    'OK・確定',
    '見送り',
    '補充完了・満席',
    // 2. Empathy
    'せっかく埋まっていた予約枠、当日キャンセルで空いたままにしていませんか？',
    '/lp/assets/illust-worry.jpg',
    '接客の合間に個別連絡やSNS投稿は大変。必要なのは新しい予約システムではなく、',
    '今の公式LINEにポンと足せる後付けの仕組みだけです。',
    // 3. How-to (30s 3 steps)
    '普段は放置。キャンセルが出たときだけ、スマホで30秒。',
    '自動通知',
    '本日 15:00〜',
    '枠の長さ',
    '90分',
    '募集開始',
    '空いた時間に入るメニュー希望者へ、少人数ずつ自動でLINE通知。',
    'LINEを見てOKを押すだけ',
    '山田 花子 様（再来）｜90分コース',
    '内容を確認してOKを押した1名だけ確定。見送りなら自動で次の方へ。',
    '1名だけ確定・自動締切',
    '予約確定・満席',
    '決まった1名だけ普段の台帳に転記して完了。枠開始1時間前に自動締切。',
    // 3.5. Flex Wait (weekday / weekend x time-of-day)
    '日付が決まっていなくても、',
    '&quot;ゆるく&quot;待てる。',
    '「土日の午前」「平日の夜」など、お客さまは曜日と時間帯をタップするだけ。空きが出たら、その日を指定して待っている方を優先し、次にゆる登録の方へ少人数ずつ案内します。',
    '曜日・時間帯でゆるく待つ',
    '平日',
    '土日祝',
    '午前',
    '〜12時',
    '午後',
    '12〜17時',
    '夜',
    '17時〜',
    'この内容で待つ',
    '有効期限：60日後まで',
    '1〜2タップで登録・解除',
    '日付が決まっていない常連さんも気軽に登録',
    '日付指定の方が優先',
    'その日を待っていた方へ先に案内、埋まらなければゆる登録の方へ',
    '通知しすぎない',
    '60日で自動終了、案内は1日1回まで、案内から1タップで停止',
    '普段から案内先が自然に集まりやすく、直前のキャンセル枠も埋まりやすくなります。',
    // 4. Monthly recovery report & 4 assurances
    '戻ってきた売上が、毎月LINEで見える。',
    '今月のアキウメ',
    '埋め戻し',
    '4件',
    '回復した売上',
    '¥48,000',
    '/lp/assets/illust-happy.jpg',
    '空いた時間に合う人だけに案内',
    '無駄な通知を送らずブロック防止',
    'スタッフ承認制で二重予約なし',
    'OKを押した1名だけ確定',
    '既存ツールと100%共存',
    '今の台帳もLINE配信もそのまま使える',
    '合わなければURLを消すだけ',
    'データ移行も解約の縛りもなし',
    // 5. Pricing (Single Standard Plan)
    '空き枠1つで、数か月分をまかなえる料金。',
    '初期費用は0円。メニュー表を送るだけで、面倒な初期設定も運営が代行します。',
    'スタンダードプラン',
    '2,980円',
    '初期費用 0円（メニュー登録などの初期設定も運営が無料で代行）／年払い 29,800円（税込）／いつでも解約OK・解約金なし',
    // 6. FAQ (all 11 Q&As)
    '既存のLINE配信ツールや普段の1対1チャットを使っていても大丈夫ですか？',
    '普段の予約台帳と二重予約になりませんか？',
    '公式LINEの無料プラン（月200通）でも使えますか？',
    'はい、使えます。一斉配信ではなく希望日や希望の曜日・時間帯を登録した方へ少人数ずつ通知するため、無料プランの枠内でも十分に運用を始められます（※配信通数は各店舗の公式LINEプラン枠を使用します）。',
    'メニューごとの所要時間の違いにも対応できますか？',
    'はい。メニューごとに所要時間を登録しておくと、空いた枠の時間（例：60分・90分）を指定して募集したときに、その時間に収まるメニューを希望しているお客さまにだけ案内が届きます。カット＋カラーのような組み合わせのご希望は、応募内容を見て「OK・確定」か「見送り」を選べます。',
    '最初のメニュー登録や初期設定は大変ですか？',
    'いいえ、手作業で入力していただく必要はありません。普段お使いのメニュー表（写真・スクリーンショット・PDF・文章など、メニュー名と所要時間・料金がわかるもの）を送っていただければ、初期のメニュー登録や設定はすべて運営が無料で代行します。導入後にご自身で追加・修正することもできます。',
    'お客さまは日付を決めないと登録できませんか？',
    'いいえ。「土日祝の午前」「平日の夜」など曜日と時間帯だけでもゆるく登録できます。空きが出たときは、その日を指定して待っている方を優先して案内し、埋まらなければゆる登録の方へ少人数ずつ案内します。登録は60日で自動的に終わり、案内は1日1回までなので、通知が多すぎてブロックされる心配も抑えられます。',
    '実際にどれくらい効果があったか分かりますか？',
    'どんな業種でも導入できますか？',
    '試してみて合わなかったらすぐやめられますか？',
    'まずは話だけ聞いたり、実際の画面を見せてもらうこともできますか？',
    'はい、もちろんです。オンラインで15分ほど実際のスマホ画面をお見せしながら、現在の公式LINE環境で問題なく併用できるか一緒に確認できます。相談だけで終わっても問題なく、無理な営業は一切ありません。',
    '料金はいくらですか？',
    // 7. Final CTA & Footer
    '次のキャンセルから、自動で埋め戻してみませんか？',
    '入力1分の簡易フォーム。メニュー表を送るだけで初期設定は運営が代行し、オンライン15分相談から始められます。',
    '1分フォームで導入相談・デモを申し込む',
    '© 2026 sagaraka',
    'プライバシーポリシー',
    '特定商取引法に基づく表記',
    'お問い合わせ',
  ];

  for (const snippet of requiredCopySnippets) {
    assert.ok(html.includes(snippet), `LP HTML must include finalized copy: ${snippet}`);
  }

  const footerMatch = html.match(/<footer\b[\s\S]*?<\/footer>/);
  assert.ok(footerMatch, 'LP HTML must include footer');
  assert.equal(
    footerMatch[0].includes('akiume.sagaraka.jp'),
    false,
    'LP footer must not display akiume.sagaraka.jp',
  );
  assert.equal(
    footerMatch[0].includes('© アキウメ運営事務局'),
    false,
    'LP footer must not retain legacy copyright text',
  );
});

test('src/lp/render.ts and src/lp/logo.ts keep all user-facing copy in src/lp/content.ts with zero hardcoded Japanese literals', async () => {
  for (const filePath of ['src/lp/render.ts', 'src/lp/logo.ts']) {
    const source = await readFile(resolve(filePath), 'utf8');
    assert.equal(
      /[\u3040-\u30ff\u3400-\u9fff]/.test(source),
      false,
      `${filePath} must not contain hardcoded Japanese copy; keep all copy in src/lp/content.ts`,
    );
  }
});

test('Official Puzzle & Slot logo SVG renders in header and footer on /, /privacy, and /tokushoho with unique gradient IDs and footer tagline', async () => {
  const app = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume-consult',
    },
  });

  for (const route of ['/', '/privacy', '/tokushoho']) {
    const html = await (await app.request(`https://staging.example.com${route}`)).text();

    // Header and footer both render the official Puzzle & Slot vector SVG with distinct <defs> IDs
    assert.ok(html.includes('id="lp-header-logo-header"'), `${route} header must include official logo gradient ID`);
    assert.ok(html.includes('id="lp-header-logo-piece"'), `${route} header must include puzzle piece gradient ID`);
    assert.ok(html.includes('id="lp-footer-logo-header"'), `${route} footer must include distinct logo gradient ID`);
    assert.ok(html.includes('id="lp-footer-logo-piece"'), `${route} footer must include distinct puzzle piece gradient ID`);

    // Brand colors from approved Puzzle & Slot guideline
    assert.ok(html.includes('#00B884'), `${route} must use primary emerald #00B884`);
    assert.ok(html.includes('#00C897'), `${route} must use bright mint #00C897`);
    assert.ok(html.includes('#1A3636'), `${route} must use deep outline #1A3636`);
    assert.ok(html.includes('#F6C728'), `${route} must use gold sparkle #F6C728`);

    // Legacy 4-dot slash mark must be gone
    assert.equal(html.includes('M9.5 22.5L18.5 5.5'), false, `${route} must not render legacy slash logo`);

    // Verify no duplicate SVG element IDs across the entire HTML document
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(ids.length, new Set(ids).size, `${route} HTML must not have duplicate element IDs`);

    // Footer includes horizontal lockup tagline and updated copyright without public domain text
    const footerMatch = html.match(/<footer\b[\s\S]*?<\/footer>/);
    assert.ok(footerMatch, `${route} must include footer`);
    const footerHtml = footerMatch[0];
    assert.ok(footerHtml.includes('lp-footer-logo-mark'), `${route} footer must render brand symbol`);
    assert.ok(footerHtml.includes('akiume'), `${route} footer must include akiume slug`);
    assert.ok(footerHtml.includes('LINE自動予約補充システム'), `${route} footer must include tagline`);
    assert.ok(footerHtml.includes('© 2026 sagaraka'), `${route} footer must include updated copyright`);
    assert.equal(
      footerHtml.includes('akiume.sagaraka.jp'),
      false,
      `${route} footer must not display akiume.sagaraka.jp`,
    );

    // Header does NOT show tagline (keeps mobile 375/390 header clean on 1 row)
    const headerMatch = html.match(/<header\b[\s\S]*?<\/header>/);
    assert.ok(headerMatch, `${route} must include header`);
    assert.equal(
      headerMatch[0].includes('LINE自動予約補充システム'),
      false,
      `${route} header must omit long tagline so mobile header fits cleanly on one line`,
    );

    // Head emits apple-touch-icon link
    assert.ok(
      html.includes('<link rel="apple-touch-icon" sizes="180x180" href="/lp/assets/apple-touch-icon.png">'),
      `${route} head must emit 180x180 apple-touch-icon link`,
    );
  }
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
  assert.equal(
    pendingHtml.includes('lp-cta-limit-tag'),
    false,
    'Pending hero CTA must not render removed lp-cta-limit-tag',
  );
  for (const forbiddenMonitorTerm of ['モニター', '先着3店舗', '3か月無料', '1,980']) {
    assert.equal(
      pendingHtml.includes(forbiddenMonitorTerm),
      false,
      `Pending LP HTML must not contain monitor term: ${forbiddenMonitorTerm}`,
    );
  }
  for (const slot of ['header', 'hero', 'final']) {
    const pattern = new RegExp(
      `<button\\b[^>]*disabled[^>]*data-cta="${slot}"[^>]*data-cta-state="pending"[^>]*>相談フォーム準備中</button>`,
    );
    assert.match(pendingHtml, pattern, `CTA slot "${slot}" must render pending disabled button when URL is unset`);
  }
  assert.equal(/href=""|href="#"/.test(pendingHtml), false, 'Must not emit empty or # broken CTA links');
});

test('30-second flow stage defaults to live HTML/CSS 3-step phones and supports video/GIF demo media via content.ts or LP_DEMO_MEDIA_URL', async () => {
  // 1. Default live HTML/CSS mock UI + clean illustrations
  const mockApp = createLpPagesApp({ env: {} });
  const mockRes = await mockApp.request('https://staging.example.com/');
  const mockHtml = await mockRes.text();
  assert.ok(mockHtml.includes('data-demo-mode="mock"'));
  assert.ok(mockHtml.includes('src="/lp/assets/illust-worry.jpg"'));
  assert.ok(mockHtml.includes('src="/lp/assets/illust-happy.jpg"'));
  assert.equal(mockHtml.includes('hero-salon.jpg'), false, 'Legacy GALN asset must not be referenced');
  assert.equal(mockHtml.includes('flow-salon-bg.jpg'), false, 'Legacy GALN asset must not be referenced');
  assert.equal(mockHtml.includes('rose-marble-bg.jpg'), false, 'Legacy GALN asset must not be referenced');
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

  const expectedDescription =
    '予約台帳も普段のLINE運用も変えずに、URLを1つ置くだけの後付けシステム「アキウメ」。急なキャンセルが出たときだけ、希望者へ自動でLINE通知します。月額2,980円（税込）・初期費用0円。まずは15分の無料オンライン相談・画面デモから始められます。';
  assert.ok(html.includes(`<meta name="description" content="${expectedDescription}">`));
  assert.ok(html.includes('<link rel="canonical" href="https://akiume.sagaraka.jp/">'));
  assert.ok(html.includes('<link rel="icon" type="image/svg+xml" href="/lp/assets/favicon.svg">'));
  assert.ok(html.includes('<link rel="apple-touch-icon" sizes="180x180" href="/lp/assets/apple-touch-icon.png">'));
  assert.ok(
    html.includes('<meta property="og:title" content="アキウメ｜今の公式LINEはそのまま。キャンセル枠だけ、自動で埋める。">'),
  );
  assert.ok(html.includes(`<meta property="og:description" content="${expectedDescription}">`));
  assert.ok(html.includes('<meta property="og:type" content="website">'));
  assert.ok(html.includes('<meta property="og:url" content="https://akiume.sagaraka.jp/">'));
  assert.ok(html.includes('<meta property="og:image" content="https://akiume.sagaraka.jp/lp/assets/og-image.png">'));
  assert.ok(html.includes('<meta property="og:site_name" content="アキウメ">'));
  assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'));
  assert.ok(html.includes(`<meta name="twitter:description" content="${expectedDescription}">`));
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

    const tokushohoHtml = await (await app.request('https://staging.example.com/tokushoho')).text();
    assert.ok(tokushohoHtml.includes('<meta name="robots" content="noindex, nofollow">'));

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

  const prodTokushohoHtml = await (await prodApp.request('https://prod.example.com/tokushoho')).text();
  assert.equal(prodTokushohoHtml.includes('noindex'), false);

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
    'お申し込み・導入相談への回答、ご案内、および初期設定サポートの提供のため',
    '第三者提供',
    '外部サービスの利用',
    'Google Cloud',
    '2026年12月28日',
    'Cookie（クッキー）および類似技術',
    'Google アナリティクス（提供元：Google LLC）',
    'Cookie 識別子',
    '個人を直接特定する情報は含まれません',
    'ブラウザの設定で Cookie を無効',
    'Google アナリティクス オプトアウト アドオン',
    '業務画面（LIFF 画面）は Google アナリティクスの計測対象外',
    'Stripe（決済処理・課金管理に必要な情報の提供・連携）',
    '外部フォームサービス（Google フォーム／Tally 等：導入相談・お問い合わせの受付）',
    '開示・訂正・削除等の請求窓口',
  ]) {
    assert.ok(html.includes(required), `/privacy must contain: ${required}`);
  }
});

test('GET /tokushoho returns 200 HTML with security headers, SEO metadata, all mandatory Tokushoho fields, env disclosure resolution, XSS escaping, safe email fallback, and footer links across /, /privacy, and /tokushoho', async () => {
  const FALLBACK_TEXT = 'ご請求をいただいた場合、遅滞なく開示いたします。';

  // 1. Default (env unset): HTTP 200, security headers, SEO, all required Tokushoho rows, fallback text & default email
  const defaultApp = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_SITE_URL: 'https://akiume.sagaraka.jp',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume',
    },
  });

  const res = await defaultApp.request('https://staging.example.com/tokushoho');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(res.headers.get('content-security-policy'), buildLpContentSecurityPolicy());

  const html = await res.text();
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.ok(html.includes('<html lang="ja">'));
  assert.ok(html.includes('<title>特定商取引法に基づく表記｜アキウメ</title>'));
  assert.ok(html.includes('<meta name="robots" content="noindex, nofollow">'));
  assert.ok(html.includes('<link rel="canonical" href="https://akiume.sagaraka.jp/tokushoho">'));
  assert.ok(html.includes('<meta property="og:url" content="https://akiume.sagaraka.jp/tokushoho">'));
  assert.ok(html.includes('<meta property="og:title" content="特定商取引法に基づく表記｜アキウメ">'));
  assert.ok(html.includes('<meta property="og:image" content="https://akiume.sagaraka.jp/lp/assets/og-image.png">'));
  assert.ok(html.includes('<link rel="icon" type="image/svg+xml" href="/lp/assets/favicon.svg">'));
  assert.ok(html.includes('<link rel="apple-touch-icon" sizes="180x180" href="/lp/assets/apple-touch-icon.png">'));
  assert.equal(/<script\b/i.test(html), false, '/tokushoho must not emit script tags');
  assert.equal(/<style\b/i.test(html), false, '/tokushoho must not emit inline style tags');
  assert.equal(/refill-ai/i.test(html), false, '/tokushoho must not contain refill-ai');
  assert.equal(/AkiUme/.test(html), false, '/tokushoho must not contain PascalCase AkiUme');
  assert.ok(html.includes('href="/"'), '/tokushoho must link back to LP /');

  for (const required of [
    '特定商取引法に基づく表記',
    '販売事業者名（屋号）',
    'Sagaraka',
    '運営統括責任者',
    '所在地',
    '電話番号',
    'お問い合わせメールアドレス',
    'sagaraka.office@gmail.com',
    '販売価格',
    '30日間無料お試し（クレジットカード登録あり）終了後、月額 2,980円（税込）または年額 29,800円（税込）',
    '初期費用',
    '0円',
    '商品代金以外の必要料金',
    'インターネット接続料金・通信料金等はお客様負担（公式LINEの配信通数は各店舗のLINE公式アカウントのプラン枠を使用）',
    '支払方法',
    'クレジットカード決済（Stripe）',
    '支払時期',
    '30日間無料お試し期間終了日の翌日に初回課金され、以降は月額プランは毎月、年額プランは毎年自動更新',
    'サービス提供時期',
    'お申し込み後、公式LINEにて店舗情報・メニュー表を受領し、初期設定完了次第ご利用開始（最短当日〜翌営業日目安）',
    '解約・返金条件',
    '解約金なし・いつでも解約可能（次回更新日前までの解約で次回以降の課金停止）。途中解約・日割りによる返金は原則不可（法令上必要な場合を除く）',
    '動作環境',
    'LINE公式アカウントおよびLINEアプリが動作するスマートフォン・主要Webブラウザ',
  ]) {
    assert.ok(html.includes(required), `/tokushoho must contain: ${required}`);
  }

  function extractRowDd(docHtml, fieldId) {
    const match = docHtml.match(
      new RegExp(`<div class="lp-tokushoho-row" data-tokushoho-field="${fieldId}">[\\s\\S]*?<dd>([\\s\\S]*?)<\\/dd>`),
    );
    assert.ok(match, `Row ${fieldId} must exist in /tokushoho HTML`);
    return match[1];
  }

  assert.equal(extractRowDd(html, 'representative'), FALLBACK_TEXT);
  assert.equal(extractRowDd(html, 'address'), FALLBACK_TEXT);
  assert.equal(extractRowDd(html, 'phone'), FALLBACK_TEXT);
  assert.match(
    extractRowDd(html, 'contact-email'),
    /^<a class="lp-inline-link lp-tokushoho-email" href="mailto:sagaraka\.office@gmail\.com" data-contact-link="email">sagaraka\.office@gmail\.com<\/a>$/,
  );

  // Footer link to /tokushoho exists on /, /privacy, and /tokushoho
  for (const route of ['/', '/privacy', '/tokushoho']) {
    const pageHtml = await (await defaultApp.request(`https://staging.example.com${route}`)).text();
    const footerMatch = pageHtml.match(/<footer\b[\s\S]*?<\/footer>/);
    assert.ok(footerMatch, `${route} must render footer`);
    assert.match(
      footerMatch[0],
      /<nav class="lp-footer-links"[\s\S]*?<a class="lp-footer-link" href="\/tokushoho">特定商取引法に基づく表記<\/a>[\s\S]*?<\/nav>/,
      `${route} footer lp-footer-links must include link to /tokushoho`,
    );
  }

  // 2. LP_PUBLIC_BASE_URL fallback + APP_ENV=prod (no noindex)
  const prodApp = createLpPagesApp({
    env: {
      APP_ENV: 'prod',
      LP_PUBLIC_BASE_URL: 'https://akiume.sagaraka.jp/',
    },
  });
  const prodHtml = await (await prodApp.request('http://127.0.0.1:8080/tokushoho')).text();
  assert.equal(prodHtml.includes('noindex'), false, 'prod /tokushoho must not emit noindex');
  assert.ok(prodHtml.includes('<link rel="canonical" href="https://akiume.sagaraka.jp/tokushoho">'));

  // 3. LP_TOKUSHOHO_* configured with dummy values (with surrounding spaces) -> trimmed & plain text (no tel: link)
  const configuredApp = createLpPagesApp({
    env: {
      APP_ENV: 'prod',
      LP_TOKUSHOHO_REPRESENTATIVE: '  山田 太郎  ',
      LP_TOKUSHOHO_ADDRESS: ' 東京都渋谷区テスト1-2-3 ',
      LP_TOKUSHOHO_PHONE: '  03-0000-0000  ',
      LP_CONTACT_EMAIL: '  support@example.com  ',
    },
  });
  const configuredHtml = await (await configuredApp.request('https://akiume.sagaraka.jp/tokushoho')).text();
  assert.equal(extractRowDd(configuredHtml, 'representative'), '山田 太郎');
  assert.equal(extractRowDd(configuredHtml, 'address'), '東京都渋谷区テスト1-2-3');
  assert.equal(extractRowDd(configuredHtml, 'phone'), '03-0000-0000');
  assert.equal(configuredHtml.includes('href="tel:'), false, 'Phone number must never be rendered as a tel: link');
  assert.match(
    extractRowDd(configuredHtml, 'contact-email'),
    /^<a class="lp-inline-link lp-tokushoho-email" href="mailto:support@example\.com" data-contact-link="email">support@example\.com<\/a>$/,
  );

  // 4. Empty string & whitespace-only values fall back cleanly
  for (const blankEnv of [
    {
      LP_TOKUSHOHO_REPRESENTATIVE: '',
      LP_TOKUSHOHO_ADDRESS: '',
      LP_TOKUSHOHO_PHONE: '',
      LP_CONTACT_EMAIL: '',
    },
    {
      LP_TOKUSHOHO_REPRESENTATIVE: '   ',
      LP_TOKUSHOHO_ADDRESS: '\t\n  ',
      LP_TOKUSHOHO_PHONE: '\u3000 ',
      LP_CONTACT_EMAIL: '   ',
    },
  ]) {
    const blankApp = createLpPagesApp({ env: blankEnv });
    const blankHtml = await (await blankApp.request('https://staging.example.com/tokushoho')).text();
    assert.equal(extractRowDd(blankHtml, 'representative'), FALLBACK_TEXT);
    assert.equal(extractRowDd(blankHtml, 'address'), FALLBACK_TEXT);
    assert.equal(extractRowDd(blankHtml, 'phone'), FALLBACK_TEXT);
    assert.match(
      extractRowDd(blankHtml, 'contact-email'),
      /href="mailto:sagaraka\.office@gmail\.com"/,
    );
  }

  // 5. Partial env configuration resolves each field independently
  const partialApp = createLpPagesApp({
    env: {
      LP_TOKUSHOHO_REPRESENTATIVE: '山田 太郎',
      LP_TOKUSHOHO_ADDRESS: '   ',
    },
  });
  const partialHtml = await (await partialApp.request('https://staging.example.com/tokushoho')).text();
  assert.equal(extractRowDd(partialHtml, 'representative'), '山田 太郎');
  assert.equal(extractRowDd(partialHtml, 'address'), FALLBACK_TEXT);
  assert.equal(extractRowDd(partialHtml, 'phone'), FALLBACK_TEXT);

  // 6. XSS payloads in LP_TOKUSHOHO_* are strictly HTML-escaped; unsafe LP_CONTACT_EMAIL falls back to default
  const xssPayload = '<script>alert(1)</script>"\'&';
  const expectedEscaped = '&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;';
  const phonePayload = 'tel:03-0000-0000" onclick="alert(1)';
  const expectedPhoneEscaped = 'tel:03-0000-0000&quot; onclick=&quot;alert(1)';

  for (const badEmail of [
    'invalid-email',
    '<script>alert(1)</script>@example.com',
    'javascript:alert(1)',
    'evil@example.com?subject=phish',
    'a@example.com,b@example.com',
    'a@example.com#frag',
    'bad"quote@example.com',
  ]) {
    const xssApp = createLpPagesApp({
      env: {
        LP_TOKUSHOHO_REPRESENTATIVE: xssPayload,
        LP_TOKUSHOHO_ADDRESS: xssPayload,
        LP_TOKUSHOHO_PHONE: phonePayload,
        LP_CONTACT_EMAIL: badEmail,
      },
    });
    const xssHtml = await (await xssApp.request('https://staging.example.com/tokushoho')).text();
    assert.equal(xssHtml.includes('<script>alert(1)</script>'), false, 'Raw XSS payload must never appear');
    assert.equal(xssHtml.includes('onclick="alert(1)'), false, 'Unescaped event handler must never appear');
    assert.equal(xssHtml.includes('href="tel:'), false, 'tel: link must never be emitted');
    assert.equal(extractRowDd(xssHtml, 'representative'), expectedEscaped);
    assert.equal(extractRowDd(xssHtml, 'address'), expectedEscaped);
    assert.equal(extractRowDd(xssHtml, 'phone'), expectedPhoneEscaped);
    assert.equal(xssHtml.includes(badEmail), false, `Unsafe LP_CONTACT_EMAIL (${badEmail}) must not leak`);
    assert.match(
      extractRowDd(xssHtml, 'contact-email'),
      /^<a class="lp-inline-link lp-tokushoho-email" href="mailto:sagaraka\.office@gmail\.com" data-contact-link="email">sagaraka\.office@gmail\.com<\/a>$/,
      `Unsafe LP_CONTACT_EMAIL (${badEmail}) must safely fall back to default email`,
    );
  }
});

test('LP_CONTACT_EMAIL enforces strict RFC 5322 dot-atom/domain validation and RFC 6068 percent-encoded mailto: hrefs across /, /privacy, and /tokushoho', async () => {
  const consultUrl = 'https://forms.example.com/consult-fallback';

  // 1. Malformed dot-atom / domain addresses must be rejected and fall back safely on /, /privacy, and /tokushoho
  const invalidEmails = [
    'first..last@example.com',
    '.lead@example.com',
    'trail.@example.com',
    'user@-example.com',
    'user@example-.com',
    'user@example..com',
    'user@example.c',
    `${'a'.repeat(65)}@example.com`,
    `user@${'a'.repeat(64)}.com`,
  ];

  for (const invalidEmail of invalidEmails) {
    const app = createLpPagesApp({
      env: {
        APP_ENV: 'staging',
        LP_CONSULT_FORM_URL: consultUrl,
        LP_CONTACT_EMAIL: invalidEmail,
      },
    });

    const lpHtml = await (await app.request('https://staging.example.com/')).text();
    const lpFooter = lpHtml.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
    assert.equal(lpFooter.includes('lp-footer-email'), false, `/ footer must omit email for ${invalidEmail}`);
    assert.equal(lpHtml.includes(invalidEmail), false, `/ must not emit invalid email ${invalidEmail}`);

    const privacyHtml = await (await app.request('https://staging.example.com/privacy')).text();
    const privacyMain = privacyHtml.match(/<main\b[\s\S]*?<\/main>/)?.[0] ?? '';
    assert.equal(privacyHtml.includes(invalidEmail), false, `/privacy must not emit invalid email ${invalidEmail}`);
    assert.match(
      privacyMain,
      new RegExp(`<a class="lp-inline-link" href="${consultUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*data-contact-link="form"`),
      `/privacy must fall back to consult form when LP_CONTACT_EMAIL=${invalidEmail}`,
    );

    const tokushohoHtml = await (await app.request('https://staging.example.com/tokushoho')).text();
    const tokushohoMain = tokushohoHtml.match(/<main\b[\s\S]*?<\/main>/)?.[0] ?? '';
    assert.equal(tokushohoHtml.includes(invalidEmail), false, `/tokushoho must not emit invalid email ${invalidEmail}`);
    assert.match(
      tokushohoMain,
      /<a class="lp-inline-link lp-tokushoho-email" href="mailto:sagaraka\.office@gmail\.com" data-contact-link="email">sagaraka\.office@gmail\.com<\/a>/,
      `/tokushoho must fall back to default email when LP_CONTACT_EMAIL=${invalidEmail}`,
    );
  }

  // 2. Literal % in local part (sales%41@example.com) must be percent-encoded to %25 in RFC 6068 mailto: href while preserving escaped text
  const pctEmail = 'sales%41@example.com';
  const pctApp = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_CONTACT_EMAIL: pctEmail,
    },
  });

  for (const route of ['/', '/privacy', '/tokushoho']) {
    const html = await (await pctApp.request(`https://staging.example.com${route}`)).text();
    const footer = html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
    assert.match(
      footer,
      /<a class="lp-footer-domain lp-footer-email" href="mailto:sales%2541@example\.com" data-contact-link="email">sales%41@example\.com<\/a>/,
      `${route} footer must emit RFC 6068 mailto:sales%2541@example.com`,
    );
    assert.equal(html.includes('href="mailto:sales%41@example.com"'), false, `${route} must not emit unencoded % in mailto: href`);
  }
  const pctPrivacyMain = (await (await pctApp.request('https://staging.example.com/privacy')).text()).match(/<main\b[\s\S]*?<\/main>/)?.[0] ?? '';
  assert.match(
    pctPrivacyMain,
    /<a class="lp-inline-link" href="mailto:sales%2541@example\.com" data-contact-link="email">sales%41@example\.com<\/a>/,
    '/privacy body must emit RFC 6068 mailto:sales%2541@example.com',
  );
  const pctTokushohoMain = (await (await pctApp.request('https://staging.example.com/tokushoho')).text()).match(/<main\b[\s\S]*?<\/main>/)?.[0] ?? '';
  assert.match(
    pctTokushohoMain,
    /<a class="lp-inline-link lp-tokushoho-email" href="mailto:sales%2541@example\.com" data-contact-link="email">sales%41@example\.com<\/a>/,
    '/tokushoho table must emit RFC 6068 mailto:sales%2541@example.com',
  );

  // 3. Common valid address with + tag (user+tag@example.com) remains accepted and emits valid RFC 6068 mailto: href
  const plusEmail = 'user+tag@example.com';
  const plusApp = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_CONTACT_EMAIL: plusEmail,
    },
  });

  for (const route of ['/', '/privacy', '/tokushoho']) {
    const html = await (await plusApp.request(`https://staging.example.com${route}`)).text();
    const footer = html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
    assert.match(
      footer,
      /<a class="lp-footer-domain lp-footer-email" href="mailto:user%2Btag@example\.com" data-contact-link="email">user\+tag@example\.com<\/a>/,
      `${route} footer must accept user+tag@example.com with valid RFC 6068 mailto: href`,
    );
  }
  const plusPrivacyMain = (await (await plusApp.request('https://staging.example.com/privacy')).text()).match(/<main\b[\s\S]*?<\/main>/)?.[0] ?? '';
  assert.match(
    plusPrivacyMain,
    /<a class="lp-inline-link" href="mailto:user%2Btag@example\.com" data-contact-link="email">user\+tag@example\.com<\/a>/,
    '/privacy body must accept user+tag@example.com',
  );
  const plusTokushohoMain = (await (await plusApp.request('https://staging.example.com/tokushoho')).text()).match(/<main\b[\s\S]*?<\/main>/)?.[0] ?? '';
  assert.match(
    plusTokushohoMain,
    /<a class="lp-inline-link lp-tokushoho-email" href="mailto:user%2Btag@example\.com" data-contact-link="email">user\+tag@example\.com<\/a>/,
    '/tokushoho table must accept user+tag@example.com',
  );
});

test('Common footer renders LP_CONTACT_EMAIL mailto link, dedicated contact form (with LP_CONTACT_FORM_URL override & safe fallback), © 2026 sagaraka, while preserving LP_CONSULT_FORM_URL and /privacy body mailto:', async () => {
  const DEFAULT_CONTACT_FORM_URL =
    'https://docs.google.com/forms/d/e/1FAIpQLSch5tzu2sH-UBcIrWm7A-jDTqfJlY3dRkxfcu_ulTUexb1N3Q/viewform';
  const CONSULT_FORM_URL = 'https://forms.example.com/consult';

  // 1. Standard staging/prod config: LP_CONTACT_EMAIL set, LP_CONTACT_FORM_URL unset -> default Google Form
  const standardApp = createLpPagesApp({
    env: {
      APP_ENV: 'staging',
      LP_SITE_URL: 'https://akiume.sagaraka.jp',
      LP_CONTACT_EMAIL: 'sagaraka.office@gmail.com',
      LP_CONSULT_FORM_URL: CONSULT_FORM_URL,
    },
  });

  for (const route of ['/', '/privacy', '/tokushoho']) {
    const html = await (await standardApp.request(`https://staging.example.com${route}`)).text();
    const footerMatch = html.match(/<footer\b[\s\S]*?<\/footer>/);
    assert.ok(footerMatch, `${route} must render footer`);
    const footerHtml = footerMatch[0];

    // Email mailto: link replaces akiume.sagaraka.jp in footer
    assert.match(
      footerHtml,
      /<a\b[^>]*class="lp-footer-domain lp-footer-email"[^>]*href="mailto:sagaraka\.office@gmail\.com"[^>]*data-contact-link="email"[^>]*>sagaraka\.office@gmail\.com<\/a>/,
      `${route} footer must display LP_CONTACT_EMAIL as mailto: link`,
    );
    assert.equal(
      footerHtml.includes('akiume.sagaraka.jp'),
      false,
      `${route} footer must not display akiume.sagaraka.jp`,
    );

    // Contact link points to default Google Form with target="_blank" rel="noopener noreferrer"
    assert.match(
      footerHtml,
      new RegExp(
        `<a\\b[^>]*class="lp-footer-link"[^>]*href="${DEFAULT_CONTACT_FORM_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-contact-link="form"[^>]*>お問い合わせ</a>`,
      ),
      `${route} footer contact link must point to default Google Form in a new tab`,
    );
    assert.equal(
      footerHtml.includes(CONSULT_FORM_URL),
      false,
      `${route} footer contact link must stay separate from LP_CONSULT_FORM_URL`,
    );

    // Copyright updated
    assert.ok(footerHtml.includes('<p class="lp-footer-copy">© 2026 sagaraka</p>'));
    assert.equal(footerHtml.includes('© アキウメ運営事務局'), false);

    // Operator attribution link to https://sagaraka.jp/ with target="_blank" rel="noopener noreferrer"
    assert.match(
      footerHtml,
      /<a\b[^>]*class="lp-footer-operator-link"[^>]*href="https:\/\/sagaraka\.jp\/"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*aria-label="運営：Sagaraka（新しいタブで開く）"[^>]*data-operator-link="true"[^>]*><span class="lp-footer-operator-prefix">運営：<\/span><span class="lp-footer-operator-name">Sagaraka<\/span><\/a>/,
      `${route} footer must render operator attribution link to https://sagaraka.jp/ in a new tab`,
    );
  }

  // Consult CTAs on / remain unchanged (still pointing to LP_CONSULT_FORM_URL)
  const lpHtml = await (await standardApp.request('https://staging.example.com/')).text();
  for (const slot of ['header', 'hero', 'final']) {
    assert.match(
      lpHtml,
      new RegExp(
        `<a\\b[^>]*href="${CONSULT_FORM_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-cta="${slot}"[^>]*data-cta-state="active"`,
      ),
      `CTA slot "${slot}" must keep LP_CONSULT_FORM_URL`,
    );
  }

  // /privacy body section 6 mailto:, body lead akiume.sagaraka.jp, and canonical URL remain intact
  const privacyHtml = await (await standardApp.request('https://staging.example.com/privacy')).text();
  const privacyMainMatch = privacyHtml.match(/<main\b[\s\S]*?<\/main>/);
  assert.ok(privacyMainMatch, '/privacy must include main content');
  assert.match(
    privacyMainMatch[0],
    /<p class="lp-privacy-contact">メールでのお問い合わせ：<a class="lp-inline-link" href="mailto:sagaraka\.office@gmail\.com" data-contact-link="email">sagaraka\.office@gmail\.com<\/a><\/p>/,
    '/privacy body section 6 must keep mailto: link',
  );
  assert.ok(
    privacyMainMatch[0].includes('紹介ページ（akiume.sagaraka.jp）'),
    '/privacy body lead must retain akiume.sagaraka.jp',
  );
  assert.ok(
    privacyHtml.includes('<link rel="canonical" href="https://akiume.sagaraka.jp/privacy">'),
    '/privacy canonical URL must remain unchanged',
  );

  // 2. LP_CONTACT_FORM_URL overrides footer contact link without affecting LP_CONSULT_FORM_URL CTAs
  const customContactUrl = 'https://forms.example.com/custom-inquiry?ref=footer';
  const customApp = createLpPagesApp({
    env: {
      LP_CONTACT_EMAIL: 'sagaraka.office@gmail.com',
      LP_CONSULT_FORM_URL: CONSULT_FORM_URL,
      LP_CONTACT_FORM_URL: customContactUrl,
    },
  });
  for (const route of ['/', '/privacy', '/tokushoho']) {
    const html = await (await customApp.request(`https://staging.example.com${route}`)).text();
    const footerHtml = html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
    assert.match(
      footerHtml,
      /<a\b[^>]*class="lp-footer-link"[^>]*href="https:\/\/forms\.example\.com\/custom-inquiry\?ref=footer"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-contact-link="form"[^>]*>お問い合わせ<\/a>/,
      `${route} footer contact link must use LP_CONTACT_FORM_URL when valid https URL is set`,
    );
  }
  const customLpHtml = await (await customApp.request('https://staging.example.com/')).text();
  for (const slot of ['header', 'hero', 'final']) {
    assert.match(
      customLpHtml,
      new RegExp(
        `<a\\b[^>]*href="${CONSULT_FORM_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*data-cta="${slot}"`,
      ),
      `CTA slot "${slot}" must remain unaffected by LP_CONTACT_FORM_URL`,
    );
  }

  // 3. Unsafe / blank LP_CONTACT_FORM_URL safely falls back to the default Google Form URL
  for (const badContactUrl of [
    '',
    '   ',
    'javascript:alert(1)',
    'http://insecure.example.com/contact',
    'data:text/html,<script>alert(1)</script>',
    'https://evil.example.com/form with spaces',
    'not-a-url',
  ]) {
    const fallbackApp = createLpPagesApp({
      env: { LP_CONTACT_FORM_URL: badContactUrl },
    });
    const html = await (await fallbackApp.request('https://staging.example.com/')).text();
    const footerHtml = html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
    if (badContactUrl.trim()) {
      assert.equal(
        footerHtml.includes(badContactUrl),
        false,
        `Unsafe LP_CONTACT_FORM_URL (${badContactUrl}) must not appear in footer`,
      );
    }
    assert.match(
      footerHtml,
      new RegExp(
        `<a\\b[^>]*href="${DEFAULT_CONTACT_FORM_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-contact-link="form"[^>]*>お問い合わせ</a>`,
      ),
      `Invalid LP_CONTACT_FORM_URL (${badContactUrl}) must fall back to default Google Form URL`,
    );
  }

  // 4. When LP_CONTACT_EMAIL is unset or invalid, footer omits email link & separator cleanly
  const noEmailApp = createLpPagesApp({ env: { LP_CONTACT_EMAIL: 'invalid-email' } });
  const noEmailHtml = await (await noEmailApp.request('https://staging.example.com/')).text();
  const noEmailFooter = noEmailHtml.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
  assert.equal(noEmailFooter.includes('lp-footer-email'), false);
  assert.equal(noEmailFooter.includes('lp-footer-sep'), false);
  assert.equal(noEmailFooter.includes('akiume.sagaraka.jp'), false);
  assert.ok(noEmailFooter.includes('<p class="lp-footer-copy">© 2026 sagaraka</p>'));

  // 5. Pending fallback if both LP_CONTACT_FORM_URL and content defaultContactFormUrl are empty
  const emptyContactContent = cloneContent();
  emptyContactContent.footer.defaultContactFormUrl = '';
  const pendingContactApp = createLpPagesApp({ content: emptyContactContent, env: {} });
  const pendingHtml = await (await pendingContactApp.request('https://staging.example.com/')).text();
  const pendingFooter = pendingHtml.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
  assert.match(
    pendingFooter,
    /<span\b[^>]*data-contact-link="pending"[^>]*>お問い合わせ（準備中）<\/span>/,
  );
});

test('Common footer renders operator link (運営：Sagaraka -> https://sagaraka.jp/) across all LP pages (/, /privacy, /tokushoho, /signup/thanks) with safe URL validation', async () => {
  const operatorLinkPattern =
    /<a\b[^>]*class="lp-footer-operator-link"[^>]*href="https:\/\/sagaraka\.jp\/"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*aria-label="運営：Sagaraka（新しいタブで開く）"[^>]*data-operator-link="true"[^>]*><span class="lp-footer-operator-prefix">運営：<\/span><span class="lp-footer-operator-name">Sagaraka<\/span><\/a>/;

  const envs = [
    { name: 'consult fallback without email', env: { APP_ENV: 'staging' } },
    {
      name: 'consult fallback with email',
      env: {
        APP_ENV: 'staging',
        LP_CONTACT_EMAIL: 'sagaraka.office@gmail.com',
        LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume',
      },
    },
    {
      name: 'stripe self-serve mode',
      env: {
        APP_ENV: 'prod',
        LP_SITE_URL: 'https://akiume.sagaraka.jp',
        LP_CONTACT_EMAIL: 'sagaraka.office@gmail.com',
        STRIPE_SECRET_KEY: 'sk_test_dummy_lp_footer_key',
        STRIPE_PRICE_ID_MONTHLY: 'price_test_monthly_footer',
        STRIPE_PRICE_ID_YEARLY: 'price_test_yearly_footer',
      },
    },
  ];

  for (const mode of envs) {
    const app = createLpPagesApp({ env: mode.env });
    for (const route of ['/', '/privacy', '/tokushoho', '/signup/thanks']) {
      const res = await app.request(`https://staging.example.com${route}`);
      assert.equal(res.status, 200, `${mode.name} ${route} must return 200`);
      const html = await res.text();
      const footerMatch = html.match(/<footer\b[\s\S]*?<\/footer>/);
      assert.ok(footerMatch, `${mode.name} ${route} must render footer`);
      const footerHtml = footerMatch[0];
      assert.match(
        footerHtml,
        operatorLinkPattern,
        `${mode.name} ${route} footer must include operator link to https://sagaraka.jp/ with target=_blank and rel=noopener noreferrer`,
      );
      assert.equal(
        footerHtml.includes('akiume.sagaraka.jp'),
        false,
        `${mode.name} ${route} footer must not display akiume.sagaraka.jp`,
      );
    }
  }

  // Unsafe / non-https operatorUrl values in custom content must be safely omitted
  for (const badOperatorUrl of ['', 'http://sagaraka.jp/', 'javascript:alert(1)', 'not-a-url']) {
    const unsafeContent = cloneContent();
    unsafeContent.footer.operatorUrl = badOperatorUrl;
    const unsafeApp = createLpPagesApp({ content: unsafeContent, env: {} });
    const html = await (await unsafeApp.request('https://staging.example.com/')).text();
    const footerHtml = html.match(/<footer\b[\s\S]*?<\/footer>/)?.[0] ?? '';
    assert.equal(
      footerHtml.includes('data-operator-link="true"'),
      false,
      `Unsafe operatorUrl (${badOperatorUrl}) must not emit operator link`,
    );
    if (badOperatorUrl) {
      assert.equal(footerHtml.includes(badOperatorUrl), false);
    }
  }
});

test('GET /lp/assets/* serves allowlisted files (including line-art illustrations) and rejects legacy/traversal/unknown names with 404', async () => {
  const assetsDir = resolvePublicLpDir();
  assert.ok(assetsDir.endsWith('/public/lp'));

  const app = createLpPagesApp({ env: {} });

  for (const filename of [
    'styles.css',
    'lp.js',
    'analytics.js',
    'og-image.png',
    'favicon.svg',
    'apple-touch-icon.png',
    'illust-worry.jpg',
    'illust-happy.jpg',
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
    '/lp/assets/hero-salon.jpg',
    '/lp/assets/flow-salon-bg.jpg',
    '/lp/assets/rose-marble-bg.jpg',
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

test('LP enforces strict CSP (Noto Sans JP only, no external JS/analytics), design discipline, and safe lp.js', async () => {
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

  // Stylesheets: Google Fonts (Noto Sans JP only) and local /lp/assets/styles.css only
  const styleLinks = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)];
  assert.equal(styleLinks.length, 2);
  assert.ok(
    styleLinks.some(
      (m) => m[0].includes('https://fonts.googleapis.com/css2?family=Noto+Sans+JP') && !m[0].includes('Shippori'),
    ),
    'Must load Google Fonts for Noto Sans JP only',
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
  assert.equal(/\bmonospace\b/i.test(cssSource), false, 'CSS must not introduce a monospace font family');
  assert.ok(cssSource.includes('font-variant-numeric: tabular-nums;'), 'CSS must use tabular-nums');
  assert.ok(cssSource.includes('@media (prefers-reduced-motion: reduce)'), 'CSS must honor prefers-reduced-motion');
  assert.ok(cssSource.includes('Noto Sans JP'), 'CSS must specify Noto Sans JP');
  assert.equal(cssSource.includes('Shippori Mincho'), false, 'CSS must not retain legacy Shippori Mincho');

  // No tiny < 13px font sizes anywhere in CSS
  const pxSizes = [...cssSource.matchAll(/font-size\s*:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
  for (const px of pxSizes) {
    assert.ok(px >= 13, `CSS font-size must be >= 13px, found ${px}px`);
  }
  const remSizes = [...cssSource.matchAll(/font-size\s*:\s*([0-9.]+)rem/g)].map((m) => Number(m[1]));
  for (const rem of remSizes) {
    assert.ok(rem >= 0.8125, `CSS font-size must be >= 0.8125rem (13px), found ${rem}rem`);
  }

  for (const name of ['lp.js', 'analytics.js']) {
    const jsPath = resolve(resolvePublicLpDir(), name);
    execFileSync(process.execPath, ['--check', jsPath], { stdio: 'pipe' });
    const jsSource = await readFile(jsPath, 'utf8');
    assert.doesNotMatch(jsSource, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write(?:ln)?|eval|Function)\b/);
    assert.doesNotMatch(jsSource, /\bconsole\s*\./);
  }
});

test('Initial code payload (HTML + CSS + JS + favicon) is <= 200KB and mobile CSS meets tap target and responsive rules', async () => {
  const app = createLpPagesApp({
    env: {
      APP_ENV: 'prod',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume-consult',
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
});

test('Committed public/lp/favicon.svg and public/lp/apple-touch-icon.png match official Puzzle & Slot brand spec', async () => {
  const app = createLpPagesApp({ env: {} });

  // Verify favicon.svg served over HTTP with official brand palette
  const favRes = await app.request('/lp/assets/favicon.svg');
  assert.equal(favRes.status, 200);
  assert.equal(favRes.headers.get('content-type'), 'image/svg+xml');
  assert.equal(favRes.headers.get('cache-control'), 'no-cache');
  const favSvg = await favRes.text();
  assert.ok(favSvg.includes('#00B884'), 'favicon.svg must include primary emerald #00B884');
  assert.ok(favSvg.includes('#00C897'), 'favicon.svg must include bright mint #00C897');
  assert.ok(favSvg.includes('#1A3636'), 'favicon.svg must include deep outline #1A3636');
  assert.ok(favSvg.includes('#F6C728'), 'favicon.svg must include gold sparkle #F6C728');
  assert.equal(favSvg.includes('M22 49L42 15'), false, 'favicon.svg must not retain legacy slash path');

  // Verify apple-touch-icon.png served over HTTP with valid 180x180 PNG header & reproducible generator
  const atiRes = await app.request('/lp/assets/apple-touch-icon.png');
  assert.equal(atiRes.status, 200);
  assert.equal(atiRes.headers.get('content-type'), 'image/png');
  assert.equal(atiRes.headers.get('cache-control'), 'no-cache');
  const atiBuf = Buffer.from(await atiRes.arrayBuffer());
  assert.deepEqual(parsePngDimensions(atiBuf), {
    width: APPLE_TOUCH_ICON_SIZE,
    height: APPLE_TOUCH_ICON_SIZE,
  });

  const atiSvg = buildAppleTouchIconSvg();
  assert.ok(atiSvg.includes('#00C897'));
  assert.ok(atiSvg.includes('#008E76'));
  assert.ok(atiSvg.includes('#1A3636'));
  assert.ok(atiSvg.includes('#F6C728'));
  const generatedAti = generateAppleTouchIconPng();
  assert.equal(generatedAti.width, 180);
  assert.equal(generatedAti.height, 180);
  assert.deepEqual(parsePngDimensions(generatedAti.buffer), { width: 180, height: 180 });
});

test('Committed public/lp/og-image.png and generator produce valid 1200x630 PNGs with official Puzzle & Slot branding', async () => {
  const committedPng = await readFile(resolve(resolvePublicLpDir(), 'og-image.png'));
  const committedDims = parsePngDimensions(committedPng);
  assert.deepEqual(committedDims, { width: 1200, height: 630 });

  const svg = buildOgImageSvg();
  assert.ok(svg.includes('アキウメ'));
  assert.ok(svg.includes('akiume.sagaraka.jp'));
  assert.ok(svg.includes('LINE自動予約補充システム'));
  assert.ok(svg.includes('#00B884') && svg.includes('#00C897') && svg.includes('#1A3636') && svg.includes('#1E2D3D') && svg.includes('#F6C728'));
  assert.equal(svg.includes('M10 26L20 6'), false, 'OGP image must not retain legacy slash mark');
  assert.ok(svg.includes('今の公式LINEはそのまま。'));
  assert.ok(svg.includes('キャンセル枠だけ、'));
  assert.ok(svg.includes('月額2,980円(税込)・初期費用0円 ／ オンライン15分・無料導入相談'));
  assert.ok(svg.includes('90分コース'));
  assert.equal(/refill-ai|AkiUme/i.test(svg.replaceAll('akiume', '')), false);
  assert.equal(/Lステップ|ホットペッパー|サロンボード|カット＋カラー/.test(svg), false);
  for (const forbiddenMonitorTerm of ['モニター', '先着3店舗', '3か月無料', '1,980']) {
    assert.equal(svg.includes(forbiddenMonitorTerm), false, `OGP SVG must not contain monitor term: ${forbiddenMonitorTerm}`);
  }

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
  for (const path of ['/', '/privacy', '/tokushoho', '/robots.txt']) {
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
    'analytics.js',
    'favicon.svg',
    'apple-touch-icon.png',
    'og-image.png',
    'illust-worry.jpg',
    'illust-happy.jpg',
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

test('Stripe self-serve mode renders monthly/yearly 30-day free trial Checkout CTAs, #pricing smooth scroll, consult sub-CTAs, LINE onboarding copy, connect-src self CSP, and zero forbidden terms', async () => {
  const stripeEnv = {
    APP_ENV: 'prod',
    LP_SITE_URL: 'https://akiume.sagaraka.jp',
    LP_CONSULT_FORM_URL: 'https://forms.example.com/akiume-consult',
    STRIPE_SECRET_KEY: 'sk_test_dummy_lp_self_serve_key',
    STRIPE_PRICE_ID_MONTHLY: 'price_test_monthly_2980',
    STRIPE_PRICE_ID_YEARLY: 'price_test_yearly_29800',
  };

  assert.deepEqual(resolveSelfServeCheckoutReadiness(stripeEnv), {
    enabled: true,
    monthlyReady: true,
    yearlyReady: true,
    hasSecretKey: true,
    publicOrigin: 'https://akiume.sagaraka.jp',
  });

  const app = createLpPagesApp({ env: stripeEnv });
  const res = await app.request('https://akiume.sagaraka.jp/');
  assert.equal(res.status, 200);

  // Strict CSP with connect-src 'self' only on / when Stripe self-serve is enabled
  const csp = res.headers.get('content-security-policy');
  assert.equal(csp, buildLpContentSecurityPolicy(undefined, { allowSelfConnect: true }));
  assert.ok(csp.includes("connect-src 'self'"));
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("form-action 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.equal(csp.includes("'unsafe-inline'"), false);
  assert.equal(csp.includes("'unsafe-eval'"), false);

  const html = await res.text();

  // Section count, single standard plan card, and 11 FAQ items remain intact
  assert.equal([...html.matchAll(/<section\b/g)].length, 8, 'Stripe-enabled LP must render 8 sections');
  assert.equal(
    [...html.matchAll(/<article class="lp-plan-card\b/g)].length,
    1,
    'Stripe-enabled LP pricing must render 1 standard plan card',
  );
  assert.equal([...html.matchAll(/<details class="lp-faq-item">/g)].length, 11, 'Stripe-enabled LP must render 11 FAQs');

  // Unique element IDs across entire HTML document
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, new Set(ids).size, 'Stripe-enabled LP HTML must not have duplicate element IDs');

  // Header, Hero, and Final main CTAs smooth-scroll to #pricing
  for (const slot of ['header', 'hero', 'final']) {
    assert.match(
      html,
      new RegExp(
        `<a\\b[^>]*href="#pricing"[^>]*data-cta="${slot}"[^>]*data-cta-mode="checkout-scroll"[^>]*data-cta-state="active"[^>]*data-smooth-scroll="pricing"`,
      ),
      `CTA slot "${slot}" must point to #pricing with smooth scroll in Stripe self-serve mode`,
    );
  }
  assert.ok(html.includes('30日間無料で始める'));
  assert.ok(html.includes('料金プランを選んで30日間無料で始める'));

  // Pricing section renders both monthly & yearly 30-day free trial checkout buttons + trial/LINE onboarding disclosures + alert container
  const idxPricing = html.indexOf('<section class="lp-section lp-surface-white" id="pricing">');
  const idxFaq = html.indexOf('<section class="lp-section lp-surface-gray" id="faq">');
  assert.ok(idxPricing > 0 && idxFaq > idxPricing, '#pricing section must precede #faq');
  const pricingHtml = html.slice(idxPricing, idxFaq);

  assert.ok(pricingHtml.includes('data-billing-mode="self-serve"'));
  assert.ok(pricingHtml.includes('data-billing-checkout-group'));
  assert.match(
    pricingHtml,
    /<button\b[^>]*type="button"[^>]*data-billing-checkout="true"[^>]*data-billing-plan="monthly"[^>]*aria-busy="false"[^>]*>[\s\S]*?月額2,980円で30日間無料開始[\s\S]*?<\/button>/,
    '#pricing must render monthly 30-day free trial checkout button',
  );
  assert.match(
    pricingHtml,
    /<button\b[^>]*type="button"[^>]*data-billing-checkout="true"[^>]*data-billing-plan="yearly"[^>]*aria-busy="false"[^>]*>[\s\S]*?年額29,800円で30日間無料開始[\s\S]*?<\/button>/,
    '#pricing must render yearly 30-day free trial checkout button',
  );
  assert.ok(pricingHtml.includes('30日間無料お試し'));
  assert.ok(pricingHtml.includes('クレジットカード登録が必要です'));
  assert.ok(pricingHtml.includes('無料期間中に解約すれば料金は一切かかりません'));
  assert.ok(pricingHtml.includes('決済完了後は公式LINEに店舗名とメニュー表を送るだけで、初期設定を運営が無料で代行します。'));
  assert.match(
    pricingHtml,
    /<p\b[^>]*class="lp-checkout-error"[^>]*data-billing-error[^>]*role="alert"[^>]*aria-live="polite"[^>]*hidden><\/p>/,
    '#pricing must render accessible alert region for checkout errors',
  );

  // Consult form remains as understated sub-CTAs in hero, pricing, and final CTA with safe rel/target
  for (const subSlot of ['hero', 'pricing', 'final']) {
    assert.match(
      html,
      new RegExp(
        `<a\\b[^>]*class="lp-sub-cta-link"[^>]*href="https://forms\\.example\\.com/akiume-consult"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*data-sub-cta="${subSlot}"[^>]*>無料導入相談・デモフォーム</a>`,
      ),
      `Sub-CTA slot "${subSlot}" must preserve safe consult form link`,
    );
  }

  // FAQ #5 and #11 reflect official LINE onboarding proxy and 30-day free trial
  assert.ok(
    html.includes('決済完了後、公式LINEに店舗名と普段お使いのメニュー表'),
    'FAQ #5 must explain official LINE onboarding after checkout in self-serve mode',
  );
  assert.ok(
    html.includes('30日間の無料お試し期間（クレジットカード登録あり）があり'),
    'FAQ #11 must explain 30-day free trial in self-serve mode',
  );

  // Sub-pages (/privacy, /tokushoho, /signup/thanks) link header CTA to /#pricing and keep connect-src 'none'
  for (const subRoute of ['/privacy', '/tokushoho', '/signup/thanks']) {
    const subRes = await app.request(`https://akiume.sagaraka.jp${subRoute}`);
    assert.equal(subRes.status, 200, `${subRoute} must return 200`);
    assert.ok(
      subRes.headers.get('content-security-policy')?.includes("connect-src 'none'"),
      `${subRoute} must keep connect-src 'none'`,
    );
    const subHtml = await subRes.text();
    assert.match(
      subHtml,
      /<a\b[^>]*class="lp-header-cta"[^>]*href="\/#pricing"[^>]*data-cta="header"[^>]*data-cta-mode="checkout-scroll"[^>]*data-cta-state="active"/,
      `${subRoute} header CTA must link to /#pricing when Stripe self-serve is enabled`,
    );
  }

  // Forbidden terms, brand discipline, UI discipline, and zero inline event handlers
  assert.equal(/refill-ai/i.test(html), false, 'Stripe-enabled LP must not contain refill-ai');
  assert.equal(/AkiUme/.test(html), false, 'Stripe-enabled LP must not contain PascalCase AkiUme');
  assert.equal(/\bonclick\s*=/i.test(html), false, 'Stripe-enabled LP must not contain inline onclick handlers');
  assert.equal(/\beyebrow\b|\bkicker\b|lp-eyebrow|lp-badge/i.test(html), false);
  assert.equal(/—/.test(html), false);
  assert.equal(/(?<![A-Za-z])AI(?![A-Za-z])/.test(html), false);

  for (const forbidden of [
    'モニター',
    '先着3店舗',
    '先着 3 店舗',
    '3か月無料',
    '2か月無料',
    '2 か月無料',
    '永年',
    '1,980',
    'Lステップ',
    'エルメ',
    'ホットペッパー',
    'Hot Pepper Beauty',
    'サロンボード',
    'minimo',
    'ビューティーメリット',
    '予約魔人',
    'Airリザーブ',
    'STORES',
    'AIが自動設定',
    'AI自動設定',
    '自動設定',
  ]) {
    assert.equal(
      html.includes(forbidden),
      false,
      `Stripe-enabled LP HTML must not contain forbidden term: ${forbidden}`,
    );
  }

  // With valid LP_CONSULT_FORM_URL, checkout error messages include consult form fallback guidance
  assert.ok(
    pricingHtml.includes('下の無料導入相談・デモフォームからお問い合わせください'),
    'With valid LP_CONSULT_FORM_URL, checkout error guidance should reference the consult form',
  );

  // Without LP_CONSULT_FORM_URL (or with unsafe URL), Stripe mode still renders active checkout CTAs
  // with no broken sub-CTA links and error messages that do NOT point to a non-existent consult form
  for (const badConsultUrl of [undefined, '', 'javascript:alert(1)', 'http://insecure.example.com/form']) {
    const noConsultApp = createLpPagesApp({
      env: {
        ...stripeEnv,
        ...(badConsultUrl !== undefined ? { LP_CONSULT_FORM_URL: badConsultUrl } : { LP_CONSULT_FORM_URL: '' }),
      },
    });
    const noConsultHtml = await (await noConsultApp.request('https://akiume.sagaraka.jp/')).text();
    assert.ok(noConsultHtml.includes('data-billing-plan="monthly"'));
    assert.ok(noConsultHtml.includes('data-billing-plan="yearly"'));
    assert.equal(noConsultHtml.includes('data-sub-cta='), false, 'Unset/unsafe consult URL must omit sub-CTA links');
    assert.equal(noConsultHtml.includes('data-cta-state="pending"'), false, 'Stripe mode must not render pending consult buttons');
    assert.equal(
      noConsultHtml.includes('下の無料導入相談・デモフォームからお問い合わせください'),
      false,
      'Without a rendered consult form, checkout error guidance must not reference a non-existent consult form',
    );
    assert.ok(
      noConsultHtml.includes('data-error-generic="決済画面の作成に失敗しました。時間をおいて再度お試しください。"'),
      'Without a rendered consult form, generic error must use standalone retry guidance',
    );
    assert.ok(
      noConsultHtml.includes('data-error-network="通信エラーが発生しました。通信環境をご確認のうえ再度お試しください。"'),
      'Without a rendered consult form, network error must use standalone retry guidance',
    );
    assert.ok(
      noConsultHtml.includes('data-error-invalid-url="決済画面のURL確認に失敗しました。時間をおいて再度お試しください。"'),
      'Without a rendered consult form, invalid-url error must use standalone retry guidance',
    );
    assert.ok(
      noConsultHtml.includes('data-error-unavailable="現在オンライン申込の準備中です。しばらく時間をおいて再度お試しください。"'),
      'Without a rendered consult form, unavailable error must use standalone retry guidance',
    );
    if (badConsultUrl) {
      assert.equal(noConsultHtml.includes(badConsultUrl), false);
    }
  }

  // Initial transfer size stays <= 200KB in Stripe-enabled mode as well
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  const cssBuf = Buffer.from(await (await app.request('/lp/assets/styles.css')).arrayBuffer());
  const jsBuf = Buffer.from(await (await app.request('/lp/assets/lp.js')).arrayBuffer());
  const faviconBuf = Buffer.from(await (await app.request('/lp/assets/favicon.svg')).arrayBuffer());
  const totalBytes = htmlBytes + cssBuf.byteLength + jsBuf.byteLength + faviconBuf.byteLength;
  assert.ok(
    totalBytes <= 200 * 1024,
    `Stripe-enabled initial payload must be <= 204800 bytes, got ${totalBytes}`,
  );
});

test('Stripe partial or missing configuration safely falls back to consult CTA without broken checkout buttons and stays aligned with POST /api/billing/checkout', async () => {
  const consultUrl = 'https://forms.example.com/akiume-fallback';
  const baseValid = {
    APP_ENV: 'staging',
    LP_CONSULT_FORM_URL: consultUrl,
    LP_SITE_URL: 'https://akiume.sagaraka.jp',
    STRIPE_SECRET_KEY: 'sk_test_dummy_key',
    STRIPE_PRICE_ID_MONTHLY: 'price_monthly_123',
    STRIPE_PRICE_ID_YEARLY: 'price_yearly_123',
  };

  const incompleteCases = [
    { name: 'all Stripe env vars unset', env: { APP_ENV: 'staging', LP_CONSULT_FORM_URL: consultUrl, LP_SITE_URL: 'https://akiume.sagaraka.jp' } },
    { name: 'missing STRIPE_SECRET_KEY', env: { ...baseValid, STRIPE_SECRET_KEY: '' } },
    { name: 'whitespace STRIPE_SECRET_KEY', env: { ...baseValid, STRIPE_SECRET_KEY: '   ' } },
    { name: 'malformed STRIPE_SECRET_KEY (invalid_key)', env: { ...baseValid, STRIPE_SECRET_KEY: 'invalid_key' } },
    { name: 'publishable key passed as STRIPE_SECRET_KEY', env: { ...baseValid, STRIPE_SECRET_KEY: 'pk_live_1234567890' } },
    { name: 'too short STRIPE_SECRET_KEY', env: { ...baseValid, STRIPE_SECRET_KEY: 'sk_test_12345' } },
    { name: 'whitespace inside STRIPE_SECRET_KEY', env: { ...baseValid, STRIPE_SECRET_KEY: 'sk_test_abc def' } },
    { name: 'missing STRIPE_PRICE_ID_MONTHLY', env: { ...baseValid, STRIPE_PRICE_ID_MONTHLY: '' } },
    { name: 'malformed STRIPE_PRICE_ID_MONTHLY (garbage)', env: { ...baseValid, STRIPE_PRICE_ID_MONTHLY: 'garbage' } },
    { name: 'too short STRIPE_PRICE_ID_MONTHLY', env: { ...baseValid, STRIPE_PRICE_ID_MONTHLY: 'price_123' } },
    { name: 'missing STRIPE_PRICE_ID_YEARLY', env: { ...baseValid, STRIPE_PRICE_ID_YEARLY: '' } },
    { name: 'malformed STRIPE_PRICE_ID_YEARLY (garbage)', env: { ...baseValid, STRIPE_PRICE_ID_YEARLY: 'garbage' } },
    { name: 'product ID passed as STRIPE_PRICE_ID_YEARLY (prod_123456)', env: { ...baseValid, STRIPE_PRICE_ID_YEARLY: 'prod_123456' } },
    { name: 'slash inside STRIPE_PRICE_ID_YEARLY', env: { ...baseValid, STRIPE_PRICE_ID_YEARLY: 'price_bad/slash' } },
    { name: 'missing all public origin env vars', env: { APP_ENV: 'staging', LP_CONSULT_FORM_URL: consultUrl, STRIPE_SECRET_KEY: 'sk_test_dummy_key', STRIPE_PRICE_ID_MONTHLY: 'price_monthly_123', STRIPE_PRICE_ID_YEARLY: 'price_yearly_123' } },
    { name: 'insecure http PUBLIC_BASE_URL overrides LP_SITE_URL', env: { ...baseValid, PUBLIC_BASE_URL: 'http://akiume.sagaraka.jp' } },
    { name: 'non-bare-origin PUBLIC_BASE_URL with subpath', env: { ...baseValid, PUBLIC_BASE_URL: 'https://akiume.sagaraka.jp/app' } },
    { name: 'malformed LP_SITE_URL', env: { ...baseValid, LP_SITE_URL: 'not-a-valid-origin' } },
  ];

  // Valid restricted key (rk_live_ / rk_test_) is also accepted
  assert.equal(
    resolveSelfServeCheckoutReadiness({ ...baseValid, STRIPE_SECRET_KEY: 'rk_live_valid_key_123456' }).enabled,
    true,
    'Valid rk_live_ restricted key must be accepted',
  );

  for (const tc of incompleteCases) {
    assert.equal(
      resolveSelfServeCheckoutReadiness(tc.env).enabled,
      false,
      `Expected self-serve readiness=false for: ${tc.name}`,
    );

    const app = createLpPagesApp({ env: tc.env });
    const res = await app.request('https://staging.example.com/');
    assert.equal(res.status, 200, `Expected 200 for fallback case: ${tc.name}`);
    assert.ok(
      res.headers.get('content-security-policy')?.includes("connect-src 'none'"),
      `Fallback case (${tc.name}) must keep connect-src 'none'`,
    );
    const html = await res.text();
    assert.equal(html.includes('data-billing-checkout'), false, `Fallback case (${tc.name}) must not render checkout buttons`);
    assert.equal(html.includes('data-billing-mode="self-serve"'), false, `Fallback case (${tc.name}) must not render self-serve pricing mode`);
    for (const slot of ['header', 'hero', 'final']) {
      assert.match(
        html,
        new RegExp(`<a\\b[^>]*href="${consultUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*data-cta="${slot}"[^>]*data-cta-state="active"`),
        `Fallback case (${tc.name}) must preserve consult CTA for slot "${slot}"`,
      );
    }
  }

  // Integration check via createPublicApp: same env drives both LP self-serve rendering and POST /api/billing/checkout
  const createdSessions = [];
  const mockStripeClient = {
    async createCheckoutSession(params) {
      createdSessions.push(params);
      return {
        id: `cs_test_${params.planType}_12345678`,
        url: `https://checkout.stripe.com/c/pay/cs_test_${params.planType}_12345678`,
      };
    },
    async createBillingPortalSession() {
      return { url: 'https://billing.stripe.com/session/test' };
    },
    async getSubscription() {
      throw new Error('not_used');
    },
    async updateSubscriptionMetadata() {
      throw new Error('not_used');
    },
  };

  const integratedApp = createPublicApp({
    env: baseValid,
    stripeClient: mockStripeClient,
  });

  const lpRes = await integratedApp.request('https://akiume.sagaraka.jp/');
  assert.equal(lpRes.status, 200);
  assert.ok(lpRes.headers.get('content-security-policy')?.includes("connect-src 'self'"));
  const lpHtml = await lpRes.text();
  assert.ok(lpHtml.includes('data-billing-plan="monthly"'));
  assert.ok(lpHtml.includes('data-billing-plan="yearly"'));

  for (const [plan, expectedPriceId] of [
    ['monthly', 'price_monthly_123'],
    ['yearly', 'price_yearly_123'],
  ]) {
    const checkoutRes = await integratedApp.request('https://akiume.sagaraka.jp/api/billing/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan }),
    });
    assert.equal(checkoutRes.status, 200, `Expected 200 for POST /api/billing/checkout (${plan})`);
    const payload = await checkoutRes.json();
    assert.equal(payload.url, `https://checkout.stripe.com/c/pay/cs_test_${plan}_12345678`);
    assert.equal(payload.sessionId, `cs_test_${plan}_12345678`);

    const lastCall = createdSessions[createdSessions.length - 1];
    assert.equal(lastCall.priceId, expectedPriceId);
    assert.equal(lastCall.planType, plan);
    assert.equal(lastCall.trialPeriodDays, 30);
    assert.equal(lastCall.cancelUrl, 'https://akiume.sagaraka.jp/#pricing');
    assert.equal(lastCall.successUrl, 'https://akiume.sagaraka.jp/signup/thanks?session_id={CHECKOUT_SESSION_ID}');
  }

  // When public origin is missing, createPublicApp both falls back on GET / and returns 503 on POST /api/billing/checkout
  const noOriginApp = createPublicApp({
    env: {
      APP_ENV: 'staging',
      LP_CONSULT_FORM_URL: consultUrl,
      STRIPE_SECRET_KEY: 'sk_test_dummy_key',
      STRIPE_PRICE_ID_MONTHLY: 'price_monthly_123',
      STRIPE_PRICE_ID_YEARLY: 'price_yearly_123',
    },
    stripeClient: mockStripeClient,
  });
  const noOriginLpHtml = await (await noOriginApp.request('https://staging.example.com/')).text();
  assert.equal(noOriginLpHtml.includes('data-billing-checkout'), false);
  const noOriginCheckoutRes = await noOriginApp.request('https://staging.example.com/api/billing/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plan: 'monthly' }),
  });
  assert.equal(noOriginCheckoutRes.status, 503);
  assert.equal((await noOriginCheckoutRes.json()).error, 'billing_not_configured');

  // Malformed STRIPE_SECRET_KEY or STRIPE_PRICE_ID_YEARLY: LP falls back (0 checkout buttons, connect-src 'none')
  // AND POST /api/billing/checkout returns 503 billing_not_configured
  for (const [label, badEnv, planToCheck] of [
    ['malformed STRIPE_SECRET_KEY', { ...baseValid, STRIPE_SECRET_KEY: 'invalid_key' }, 'monthly'],
    ['malformed STRIPE_PRICE_ID_YEARLY (garbage)', { ...baseValid, STRIPE_PRICE_ID_YEARLY: 'garbage' }, 'yearly'],
    ['malformed STRIPE_PRICE_ID_YEARLY (prod_123456)', { ...baseValid, STRIPE_PRICE_ID_YEARLY: 'prod_123456' }, 'yearly'],
  ]) {
    const badApp = createPublicApp({
      env: badEnv,
      stripeClient: mockStripeClient,
    });
    const badLpRes = await badApp.request('https://akiume.sagaraka.jp/');
    assert.equal(badLpRes.status, 200, `${label}: GET / must return 200`);
    assert.ok(
      badLpRes.headers.get('content-security-policy')?.includes("connect-src 'none'"),
      `${label}: GET / must emit connect-src 'none'`,
    );
    const badLpHtml = await badLpRes.text();
    assert.equal(badLpHtml.includes('data-billing-checkout'), false, `${label}: GET / must render 0 checkout buttons`);
    assert.ok(badLpHtml.includes(consultUrl), `${label}: GET / must fall back to consult form CTA`);

    const badCheckoutRes = await badApp.request('https://akiume.sagaraka.jp/api/billing/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: planToCheck }),
    });
    assert.equal(badCheckoutRes.status, 503, `${label}: POST /api/billing/checkout (${planToCheck}) must return 503`);
    assert.equal((await badCheckoutRes.json()).error, 'billing_not_configured');
  }
});

test('Privacy and signup pages exclude retired offers and use only trial or no_trial copy', async () => {
  const app = createLpPagesApp({ env: {} });
  for (const path of ['/privacy', '/signup/thanks', '/signup/thanks?plan=monitor', '/signup/thanks?trial=0']) {
    const res = await app.request(path);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.doesNotMatch(html, /モニター|1,?980|2[かヶ]月無料/);
    if (path === '/privacy') continue;
    const immediate = path.endsWith('trial=0');
    assert.ok(html.includes(immediate ? 'data-thanks-variant="no_trial"' : 'data-thanks-variant="trial"'));
    assert.equal(html.includes('30日間の無料お試し期間中'), !immediate);
  }
});

const publicPages = ['/', '/privacy', '/tokushoho', '/signup/thanks'];
const analyticsMarkers = /googletagmanager|google-analytics|analytics\.google|analytics\.js|data-(?:ga4|analytics)|gtag\(/i;

test('LP fails closed for missing, blank and malformed analytics IDs', async () => {
  for (const id of [undefined, '', '  ', 'UA-TEST1234', 'AW-TEST1234', 'G-test1234', 'G-TEST1',
    'G-TEST12345678901234567', 'G-TEST"123', "G-TEST'123", 'G-TEST 123', 'G-TEST123!', 'G-TEST123\nX']) {
    const app = createLpPagesApp({ env: { LP_GA4_MEASUREMENT_ID: id, LP_CONSULT_FORM_URL: 'https://example.org' } });
    for (const path of publicPages) {
      const res = await app.request(path);
      assert.equal(res.status, 200);
      assert.doesNotMatch(await res.text(), analyticsMarkers);
      assert.equal(res.headers.get('content-security-policy'), buildLpContentSecurityPolicy());
    }
  }
});

test('GA4 adds only external scripts and required CSP sources to public pages, never LIFF', async () => {
  for (const stripe of [false, true]) {
    const app = createPublicApp({ env: {
      APP_ENV: 'staging',
      LP_GA4_MEASUREMENT_ID: '  G-TEST1234AB\t',
      LP_CONSULT_FORM_URL: 'https://forms.example.com/consult',
      LP_SITE_URL: 'https://akiume.sagaraka.jp',
      LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000000-DemoSalonLiff',
      ...(stripe && {
        STRIPE_SECRET_KEY: 'sk_test_dummy_lp',
        STRIPE_PRICE_ID_MONTHLY: 'price_test_monthly',
        STRIPE_PRICE_ID_YEARLY: 'price_test_yearly',
      }),
    } });
    for (const path of publicPages) {
      const res = await app.request(path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), path === '/signup/thanks' ? 'no-store' : 'public, max-age=300');
      const html = await res.text();
      const csp = res.headers.get('content-security-policy');
      assert.doesNotMatch(csp + html, /unsafe-inline|unsafe-eval|nonce/i);
      assert.deepEqual(html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi), [
        '<script async src="https://www.googletagmanager.com/gtag/js?id=G-TEST1234AB"></script>',
        '<script defer src="/lp/assets/analytics.js" data-ga4-id="G-TEST1234AB"></script>',
        ...(path === '/' ? ['<script defer src="/lp/assets/lp.js"></script>'] : []),
      ]);
      const self = stripe && path === '/' ? "'self' " : '';
      const collection = 'https://www.google-analytics.com https://*.google-analytics.com';
      for (const directive of [
        "script-src 'self' https://www.googletagmanager.com",
        `connect-src ${self}${collection} https://*.analytics.google.com`,
        `img-src 'self' ${collection} https://www.googletagmanager.com`,
        "object-src 'none'", "form-action 'none'", "frame-ancestors 'none'",
      ]) assert.ok(csp.split('; ').includes(directive), directive);

      if (path === '/') {
        let bytes = Buffer.byteLength(html);
        for (const name of ['styles.css', 'favicon.svg', 'lp.js', 'analytics.js']) {
          const asset = await app.request('/lp/assets/' + name);
          assert.equal(asset.status, 200);
          if (name === 'analytics.js') assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
          bytes += (await asset.arrayBuffer()).byteLength;
        }
        assert.ok(bytes <= 200 * 1024, `GA4 initial code payload: ${bytes} bytes`);
      }
    }
    const liff = await app.request('/liff/demo-salon');
    assert.equal(liff.status, 200);
    assert.doesNotMatch(await liff.text(), analyticsMarkers);
    assert.doesNotMatch(liff.headers.get('content-security-policy'), analyticsMarkers);
  }
});

test('Checkout attribution uses compatible SHA-256 keys and bounds and cleans the session cache', async () => {
  const source = await readFile(resolve(resolvePublicLpDir(), 'analytics.js'), 'utf8');
  const now = Date.now();
  const digest = (id) => createHash('sha256').update(id).digest('base64');
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  const key = 'lp:checkout-plan';
  const plans = () => JSON.parse(values.get(key) ?? '{}');
  function load(path) {
    const window = { sessionStorage: storage };
    runInNewContext(source, {
      window, sessionStorage: storage, btoa, URLSearchParams,
      location: new URL(path, 'https://example.org'),
      document: {
        currentScript: { dataset: { ga4Id: 'G-TEST1234AB' } },
        querySelectorAll: () => [],
        querySelector: () => ({ dataset: { thanksVariant: 'trial' } }),
      },
    });
    return window;
  }
  const { rememberCheckoutPlan } = load('/').__akiumeAnalytics;
  // Include padding and block boundaries and the maximum allowed ID length.
  for (const length of [16, 55, 56, 63, 64, 65, 119, 120, 128, 136]) {
    const id = 'cs_test_'.padEnd(length, 'A');
    rememberCheckoutPlan('monthly', id);
    assert.equal(plans()[digest(id)].plan, 'monthly');
    assert.ok(!values.get(key).includes(id));
  }
  const ids = Array.from({ length: 20 }, (_, i) => 'cs_test_dummy_202_' + i);
  for (const id of ids) rememberCheckoutPlan('yearly', id);
  assert.deepEqual(Object.keys(plans()), ids.slice(-16).map(digest));

  const valid = { plan: 'monthly', ts: now };
  const target = digest(ids[0]);
  const other = digest(ids[1]);
  values.set(key, JSON.stringify({
    [target]: valid,
    [other]: valid,
    [digest(ids[2])]: { ...valid, ts: now - 7200000 },
    [digest(ids[3])]: { ...valid, ts: now + 7200000 },
    [digest(ids[4])]: { ...valid, plan: 'invalid' },
    [digest(ids[5])]: { ...valid, ts: String(now) },
    invalid: valid,
  }));
  for (const id of [undefined, '', 'cs_test_short', 'cs_test_'.padEnd(137, 'A')]) {
    rememberCheckoutPlan('yearly', id);
  }
  assert.deepEqual(plans(), { [target]: valid, [other]: valid });
  const complete = (id) => load('/signup/thanks?session_id=' + id).dataLayer
    .find((args) => args[1] === 'signup_complete')?.[2];
  const unrelated = complete(ids[2]);
  assert.equal(unrelated.thanks_variant, 'trial');
  assert.equal(unrelated.plan, undefined);
  assert.deepEqual(plans(), { [target]: valid, [other]: valid });
  assert.equal(complete(ids[0]).plan, 'monthly');
  assert.deepEqual(plans(), { [other]: valid });
  assert.equal(complete(ids[0]), undefined);
  values.set(key, '{');
  rememberCheckoutPlan('yearly', ids[6]);
  assert.deepEqual(Object.keys(plans()), [digest(ids[6])]);
});
