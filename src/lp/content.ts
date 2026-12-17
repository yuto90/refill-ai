export interface TextSegment {
  text: string;
  strong?: boolean;
}

export type RichText = readonly TextSegment[];

export type DemoMediaMode = 'mock' | 'video' | 'gif';

export interface DemoMediaConfig {
  mode: DemoMediaMode;
  src: string;
  poster?: string;
  alt: string;
  caption: string;
}

export interface TimelineSlot {
  time: string;
  status: string;
  highlighted?: boolean;
}

export interface HeroVisualContent {
  ariaLabel: string;
  timelineHeading: string;
  chatLine1: string;
  chatLine2: string;
  chatActionLabel: string;
  approvalCustomer: string;
  approvalApproveLabel: string;
  approvalPassLabel: string;
  timeline: readonly TimelineSlot[];
}

export type StepScreenVariant = 'setup' | 'approval' | 'timeline';

export interface StepSetupScreen {
  variant: 'setup';
  title: string;
  fields: readonly { label: string; value: string }[];
  actionLabel: string;
}

export interface StepApprovalScreen {
  variant: 'approval';
  title: string;
  applicantLine: string;
  approveLabel: string;
  passLabel: string;
}

export interface StepTimelineScreen {
  variant: 'timeline';
  timeline: readonly TimelineSlot[];
}

export type StepScreenConfig =
  | StepSetupScreen
  | StepApprovalScreen
  | StepTimelineScreen;

export interface FlowStepItem {
  number: string;
  mobileBadgeLabel: string;
  title: string;
  body: string;
  screen: StepScreenConfig;
}

export type AssuranceIconKey = 'clock' | 'shield' | 'sync' | 'unlink';

export interface AssuranceItem {
  icon: AssuranceIconKey;
  title: string;
  body: string;
}

export interface ReportChartBar {
  label: string;
  heightPercent: number;
  tone: 'mint' | 'emerald' | 'cyan';
}

export interface FaqItem {
  question: string;
  answer: string;
}

export interface PrivacySection {
  heading: string;
  paragraphs?: readonly string[];
  bullets?: readonly string[];
  includeContactAction?: boolean;
}

export interface LpContent {
  brand: {
    name: string;
    slug: string;
    publicDomain: string;
    publicUrl: string;
    tagline: string;
    logoTagline: string;
  };
  seo: {
    lpTitle: string;
    lpDescription: string;
    privacyTitle: string;
    privacyDescription: string;
    siteName: string;
    ogImagePath: string;
    ogImageAlt: string;
    ogImageWidth: number;
    ogImageHeight: number;
    faviconPath: string;
    appleTouchIconPath: string;
    twitterCard: 'summary_large_image';
  };
  cta: {
    defaultConsultFormUrl: string;
    headerLabel: string;
    mainLabel: string;
    finalLabel: string;
    pendingLabel: string;
    pendingNote: string;
    externalLinkAriaSuffix: string;
  };
  ui: {
    skipToMain: string;
    headerNavAriaLabel: string;
    footerNavAriaLabel: string;
    demoZoomLabel: string;
    demoZoomCloseLabel: string;
    demoDialogTitle: string;
    flowStageAriaLabel: string;
    faqListAriaLabel: string;
    backToTopLabel: string;
    privacyLinkLabel: string;
    contactLinkLabel: string;
    contactPendingLabel: string;
    faqQPrefix: string;
    faqAPrefix: string;
    footerDomainSeparator: string;
    logoTaglineSeparator: string;
  };
  hero: {
    leadText: string;
    systemPillText: string;
    headline: {
      line1: string;
      line2Accent: string;
      line2Suffix: string;
      line3Marker: string;
    };
    catchLines: readonly string[];
    subCopyLines: readonly string[];
    ctaLimitTag: string;
    ctaNote: string;
    visual: HeroVisualContent;
    demoMedia: DemoMediaConfig;
  };
  empathy: {
    heading: string;
    illustrationPath: string;
    illustrationAlt: string;
    bridgeLines: readonly string[];
  };
  howTo: {
    heading: string;
    steps: readonly FlowStepItem[];
  };
  report: {
    heading: string;
    phoneAriaLabel: string;
    reportTitle: string;
    filledLabel: string;
    filledValue: string;
    revenueLabel: string;
    revenueValue: string;
    chartAriaLabel: string;
    chartBars: readonly ReportChartBar[];
    illustrationPath: string;
    illustrationAlt: string;
    illustrationCaption: string;
    assurances: readonly AssuranceItem[];
  };
  pricing: {
    heading: string;
    lead: string;
    standard: {
      name: string;
      pricePrefix: string;
      priceAmount: string;
      priceTax: string;
      details: string;
    };
    monitor: {
      name: string;
      offerHeadline: string;
      noteLine1: string;
      noteLine2: RichText;
    };
  };
  faq: {
    heading: string;
    items: readonly FaqItem[];
  };
  finalCta: {
    heading: string;
    lead: string;
  };
  footer: {
    serviceName: string;
    serviceSlug: string;
    publicDomain: string;
    publicUrl: string;
    defaultContactFormUrl: string;
    copyright: string;
  };
  privacy: {
    heading: string;
    lead: string;
    effectiveDateLabel: string;
    effectiveDate: string;
    updatedDateLabel: string;
    updatedDate: string;
    operatorLabel: string;
    operatorName: string;
    operatorNote: string;
    sections: readonly PrivacySection[];
    contactActionLabel: string;
    contactMailPrefix: string;
  };
}

export const DEFAULT_LP_CONTENT: LpContent = {
  brand: {
    name: 'アキウメ',
    slug: 'akiume',
    publicDomain: 'akiume.sagaraka.jp',
    publicUrl: 'https://akiume.sagaraka.jp',
    tagline: '今の公式LINEに後付けできるキャンセル枠自動補充システム',
    logoTagline: 'LINE自動予約補充システム',
  },
  seo: {
    lpTitle: 'アキウメ｜今の公式LINEはそのまま。キャンセル枠だけ、自動で埋める。',
    lpDescription:
      '予約台帳も普段のLINE運用も変えずに、URLを1つ置くだけの後付けシステム「アキウメ」。急なキャンセルが出たときだけ、希望者へ自動でLINE通知します。月額2,980円（税込）・初期費用0円。先着3店舗限定で3か月無料モニター募集中。',
    privacyTitle: 'プライバシーポリシー｜アキウメ',
    privacyDescription:
      'アキウメにおける個人情報の取り扱い方針（プライバシーポリシー）をご案内します。',
    siteName: 'アキウメ',
    ogImagePath: '/lp/assets/og-image.png',
    ogImageAlt: 'アキウメ｜今の公式LINEはそのまま。キャンセル枠だけ、自動で埋める。',
    ogImageWidth: 1200,
    ogImageHeight: 630,
    faviconPath: '/lp/assets/favicon.svg',
    appleTouchIconPath: '/lp/assets/apple-touch-icon.png',
    twitterCard: 'summary_large_image',
  },
  cta: {
    // 外部相談フォーム（Google フォーム／Tally）を作成したら、ここか環境変数 LP_CONSULT_FORM_URL に設定します。
    defaultConsultFormUrl: '',
    headerLabel: '無料モニター相談',
    mainLabel: '先着3店舗・3か月無料モニターに相談する',
    finalLabel: '1分フォームで無料モニターに相談する',
    pendingLabel: '相談フォーム準備中',
    pendingNote: '相談フォームの公開準備を進めています。公開までしばらくお待ちください。',
    externalLinkAriaSuffix: '（新しいタブで開く）',
  },
  ui: {
    skipToMain: '本文へ移動',
    headerNavAriaLabel: 'メインナビゲーション',
    footerNavAriaLabel: 'フッターナビゲーション',
    demoZoomLabel: '画面を拡大して見る',
    demoZoomCloseLabel: '閉じる',
    demoDialogTitle: 'アキウメ 操作デモ',
    flowStageAriaLabel: 'アキウメの操作デモ映像',
    faqListAriaLabel: 'よくある質問一覧',
    backToTopLabel: 'アキウメ紹介ページへ戻る',
    privacyLinkLabel: 'プライバシーポリシー',
    contactLinkLabel: 'お問い合わせ',
    contactPendingLabel: 'お問い合わせ（準備中）',
    faqQPrefix: 'Q.',
    faqAPrefix: 'A.',
    footerDomainSeparator: '｜',
    logoTaglineSeparator: '|',
  },
  hero: {
    leadText: '既存のLINEはそのまま！自動で枠が埋まる',
    systemPillText: 'LINE自動予約補充システム',
    headline: {
      line1: '今の公式LINEはそのまま。',
      line2Accent: 'キャンセル枠',
      line2Suffix: 'だけ、',
      line3Marker: '自動で埋める。',
    },
    catchLines: [
      '今の公式LINEはそのまま。',
      'キャンセル枠だけ、',
      '自動で埋める。',
    ],
    subCopyLines: [
      '予約台帳も普段のLINE運用も変えずに、URLを1つ置くだけの後付けシステム。',
      '急なキャンセルが出たときだけ、希望者へ自動でLINE通知します。',
    ],
    ctaLimitTag: '【先着3店舗限定】',
    ctaNote: '既存の予約台帳・配信ツールと100%共存 ／ 合わなければURLを消すだけ',
    visual: {
      ariaLabel: '公式LINE通知・スタッフ承認・当日予約タイムラインの画面イメージ',
      timelineHeading: '当日予約タイムライン',
      chatLine1: '本日 15:00〜（90分）に',
      chatLine2: '空き枠が出ました！',
      chatActionLabel: '1タップで応募する',
      approvalCustomer: '山田 花子 様（再来）・90分コース',
      approvalApproveLabel: 'OK・確定',
      approvalPassLabel: '見送り',
      timeline: [
        { time: '11:00', status: '満席' },
        { time: '13:00', status: '満席' },
        { time: '15:00', status: '補充完了・満席', highlighted: true },
        { time: '17:00', status: '満席' },
      ],
    },
    demoMedia: {
      // 動画や GIF に差し替える場合は mode を 'video' または 'gif'、src を '/lp/assets/demo.mp4' 等へ変更します。
      mode: 'mock',
      src: '',
      alt: 'アキウメのお客さま画面とスタッフ承認画面の操作デモ',
      caption: '15:00〜（90分）空き枠発生 → 1タップ承認で補充完了',
    },
  },
  empathy: {
    heading: 'せっかく埋まっていた予約枠、当日キャンセルで空いたままにしていませんか？',
    illustrationPath: '/lp/assets/illust-worry.jpg',
    illustrationAlt: '当日キャンセルで空いた予約枠と売上低下に悩む店舗オーナーの線画イラスト',
    bridgeLines: [
      '接客の合間に個別連絡やSNS投稿は大変。必要なのは新しい予約システムではなく、',
      '今の公式LINEにポンと足せる後付けの仕組みだけです。',
    ],
  },
  howTo: {
    heading: '普段は放置。キャンセルが出たときだけ、スマホで30秒。',
    steps: [
      {
        number: '01',
        mobileBadgeLabel: 'STEP 01',
        title: '自動通知',
        body: '空いた時間に入るメニュー希望者へ、少人数ずつ自動でLINE通知。',
        screen: {
          variant: 'setup',
          title: '空き枠の募集設定',
          fields: [
            { label: '日時', value: '本日 15:00〜' },
            { label: '枠の長さ', value: '90分' },
          ],
          actionLabel: '募集開始',
        },
      },
      {
        number: '02',
        mobileBadgeLabel: 'STEP 02',
        title: 'LINEを見てOKを押すだけ',
        body: '内容を確認してOKを押した1名だけ確定。見送りなら自動で次の方へ。',
        screen: {
          variant: 'approval',
          title: '新規応募の確認',
          applicantLine: '山田 花子 様（再来）｜90分コース',
          approveLabel: 'OK・確定',
          passLabel: '見送り',
        },
      },
      {
        number: '03',
        mobileBadgeLabel: 'STEP 03',
        title: '1名だけ確定・自動締切',
        body: '決まった1名だけ普段の台帳に転記して完了。枠開始1時間前に自動締切。',
        screen: {
          variant: 'timeline',
          timeline: [
            { time: '11:00', status: '満席' },
            { time: '13:00', status: '満席' },
            { time: '15:00', status: '予約確定・満席', highlighted: true },
            { time: '17:00', status: '満席' },
          ],
        },
      },
    ],
  },
  report: {
    heading: '戻ってきた売上が、毎月LINEで見える。',
    phoneAriaLabel: '毎月の回復売上LINEレポート画面イメージ',
    reportTitle: '今月のアキウメ',
    filledLabel: '埋め戻し',
    filledValue: '4件',
    revenueLabel: '回復した売上',
    revenueValue: '¥48,000',
    chartAriaLabel: '月次の回復売上推移グラフ',
    chartBars: [
      { label: '1週目', heightPercent: 28, tone: 'mint' },
      { label: '2週目', heightPercent: 48, tone: 'mint' },
      { label: '3週目', heightPercent: 42, tone: 'cyan' },
      { label: '4週目', heightPercent: 68, tone: 'cyan' },
      { label: '今月', heightPercent: 94, tone: 'emerald' },
    ],
    illustrationPath: '/lp/assets/illust-happy.jpg',
    illustrationAlt: '予約台帳と公式LINEをそのまま活用し、売上回復に笑顔を見せるスタッフの線画イラスト',
    illustrationCaption: '今の予約台帳と公式LINEに、アキウメURLを1つ置くだけ',
    assurances: [
      {
        icon: 'clock',
        title: '空いた時間に合う人だけに案内',
        body: '無駄な通知を送らずブロック防止',
      },
      {
        icon: 'shield',
        title: 'スタッフ承認制で二重予約なし',
        body: 'OKを押した1名だけ確定',
      },
      {
        icon: 'sync',
        title: '既存ツールと100%共存',
        body: '今の台帳もLINE配信もそのまま使える',
      },
      {
        icon: 'unlink',
        title: '合わなければURLを消すだけ',
        body: 'データ移行も解約の縛りもなし',
      },
    ],
  },
  pricing: {
    heading: '空き枠1つで、数か月分をまかなえる料金。',
    lead: '初期費用は0円。まずは無料モニターで、実際に空き枠が埋まる手応えを試せます。',
    standard: {
      name: '通常プラン',
      pricePrefix: '月額',
      priceAmount: '2,980円',
      priceTax: '（税込）',
      details: '初期費用 0円・年払い 29,800円（税込）・いつでも解約OK',
    },
    monitor: {
      name: '先着3店舗モニター',
      offerHeadline: '3か月無料 ＋ 初期設定代行',
      noteLine1: 'カード登録なし・自動課金なし',
      noteLine2: [
        { text: '続ける場合も ' },
        { text: 'ずっと月額 1,980円（税込）', strong: true },
      ],
    },
  },
  faq: {
    heading: 'よくある質問',
    items: [
      {
        question: '既存のLINE配信ツールや普段の1対1チャットを使っていても大丈夫ですか？',
        answer:
          'はい、問題ありません。公式LINEのWebhookを一切使用しない仕組みのため、既存のツールやチャット運用と競合せずに併用できます。',
      },
      {
        question: '普段の予約台帳と二重予約になりませんか？',
        answer:
          '募集を開始する前に、普段の台帳でその枠を一度仮押さえしていただく運用です。また、お客さまの応募は自動で確定せず、スタッフが「OK・確定」を押した1名だけ確定するため、二重予約を防げます。',
      },
      {
        question: '公式LINEの無料プラン（月200通）でも使えますか？',
        answer:
          'はい、使えます。一斉配信ではなく希望日を登録した方へ少人数ずつ通知するため、無料プランの枠内でも十分に運用を始められます（※配信通数は各店舗の公式LINEプラン枠を使用します）。',
      },
      {
        question: '複数メニューや所要時間の違いにも対応できますか？',
        answer:
          'はい。スタッフ側で空いた枠の時間（例：60分・90分など）を指定して募集でき、空いた時間に入るメニュー希望者へ案内したうえで、応募内容を見て「OK・確定」か「見送り」を選べます。',
      },
      {
        question: '実際にどれくらい効果があったか分かりますか？',
        answer:
          'はい。毎月1日に、前月に埋まった枠の件数・売上・埋まった割合などをスタッフのLINEへお届けします。売上はご登録いただいたメニュー単価の合計で、実際のお会計額とは異なる場合があります。',
      },
      {
        question: 'どんな業種でも導入できますか？',
        answer:
          '美容室・まつ毛・ネイルサロンに限らず、整体・ピラティス・パーソナルジム・飲食店・クリニックなど、予約枠があるお店であれば業種を問わず利用できます。',
      },
      {
        question: '試してみて合わなかったらすぐやめられますか？',
        answer:
          'はい。リッチメニューやSNSに置いたURLを外すだけで元の状態に戻せます。違約金や解約手続きの縛りもありません。',
      },
      {
        question: '3か月無料モニターが終わったら自動で課金されますか？',
        answer:
          'いいえ、自動課金は一切ありません。無料期間中はカード登録も不要です。3か月使ってみて継続したいと感じていただけた場合のみ、お支払い手続きのご案内をお送りします。合わなければURLを外して終了できます。',
      },
      {
        question: '料金はいくらですか？',
        answer:
          '月額2,980円（税込）、初期費用は0円です。年払いなら29,800円（税込）です。空き枠1つで数か月分をまかなえる金額にしていて、埋め戻した件数と売上は毎月LINEのレポートで確認できます。いつでも解約でき、解約金もありません。',
      },
    ],
  },
  finalCta: {
    heading: '次のキャンセルから、自動で埋め戻してみませんか？',
    lead: '入力1分の簡易フォーム。無理な営業はなく、オンライン15分相談から始められます。',
  },
  footer: {
    serviceName: 'アキウメ',
    serviceSlug: 'akiume',
    publicDomain: 'akiume.sagaraka.jp',
    publicUrl: 'https://akiume.sagaraka.jp',
    defaultContactFormUrl:
      'https://docs.google.com/forms/d/e/1FAIpQLSch5tzu2sH-UBcIrWm7A-jDTqfJlY3dRkxfcu_ulTUexb1N3Q/viewform',
    copyright: '© 2026 sagaraka',
  },
  privacy: {
    heading: 'プライバシーポリシー',
    lead: 'アキウメ運営事務局（以下「当事務局」といいます）は、本サービス「アキウメ」および紹介ページ（akiume.sagaraka.jp）において取得する個人情報の保護を重要と考え、以下のとおりプライバシーポリシーを定めます。',
    effectiveDateLabel: '制定日',
    effectiveDate: '2026年12月13日',
    updatedDateLabel: '最終改定日',
    updatedDate: '2026年12月15日',
    operatorLabel: '運営者',
    operatorName: 'アキウメ運営事務局',
    operatorNote: '※ 本ポリシーはサービス正式公開に向けた仮表記を含みます。運営体制・法人情報等の変更に応じて随時更新します。',
    sections: [
      {
        heading: '1. 運営者',
        paragraphs: [
          'アキウメ運営事務局（仮表記）',
        ],
      },
      {
        heading: '2. 取得する情報',
        paragraphs: [
          '当事務局は、本サービスおよび導入相談の受付にあたり、以下の情報を取得することがあります。',
        ],
        bullets: [
          '相談フォームの入力内容（外部フォームサービス経由：お名前、店舗名、業種、公式LINEの友だち数目安、ご利用中のLINEツール、ご連絡先、ご相談内容等）',
          'サービス利用時に店舗のお客さまから取得する情報（LINE ユーザー ID、表示名、氏名、希望メニュー、新規／再来区分、キャンセル待ち希望日等）',
          'アクセスログおよび技術情報（アクセス日時、閲覧ページ、IP アドレス、ユーザーエージェント等、システムの安定運用および不正利用防止に必要な範囲）',
        ],
      },
      {
        heading: '3. 利用目的',
        paragraphs: [
          '取得した情報は、以下の目的の範囲内で利用します。',
        ],
        bullets: [
          '無料モニター・導入相談への回答、ご案内、および初期設定サポートの提供のため',
          'キャンセル待ち登録、空き枠通知、応募受付、および店舗スタッフによる承認・確定処理など本サービスの提供・運用のため',
          'システムの保守、障害対応、不正利用防止、および品質向上・機能改善のため',
        ],
      },
      {
        heading: '4. 第三者提供',
        paragraphs: [
          '当事務局は、法令に基づく場合を除き、ご本人の事前の同意なく個人情報を第三者へ提供しません。なお、キャンセル待ち・応募に関する情報は、お客さまが登録・応募された導入店舗の予約調整・対応のために当該店舗へ共有されます。',
        ],
      },
      {
        heading: '5. 外部サービスの利用',
        paragraphs: [
          '当事務局は、本サービスの提供・運用および導入相談の受付にあたり、以下の外部サービスを利用しています。各サービスにおける情報の取り扱いは、各提供事業者のプライバシーポリシーに従います。',
        ],
        bullets: [
          'LINE（LINEヤフー株式会社：公式アカウント通知および LIFF 認証機能）',
          'Google Cloud（Google LLC：アプリケーション実行基盤およびデータベース等のクラウド基盤）',
          '外部フォームサービス（Google フォーム／Tally 等：導入相談・無料モニター申込の受付）',
        ],
      },
      {
        heading: '6. 開示・訂正・削除等の請求窓口',
        paragraphs: [
          'ご本人からの個人情報の開示、訂正、追加、削除、利用停止等のご請求や、個人情報に関するお問い合わせは、以下の窓口よりご連絡ください。ご本人確認のうえ、法令に基づき速やかに対応します。',
        ],
        includeContactAction: true,
      },
      {
        heading: '7. プライバシーポリシーの改定',
        paragraphs: [
          '当事務局は、法令の改正やサービス内容の変更等に応じて、本ポリシーの内容を適宜見直し、改定することがあります。改定後のプライバシーポリシーは、本ページに掲載した時点から効力を生じるものとします。',
        ],
      },
    ],
    contactActionLabel: 'お問い合わせ窓口へ進む',
    contactMailPrefix: 'メールでのお問い合わせ：',
  },
};
