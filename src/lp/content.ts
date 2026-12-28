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

export type FlexPointIconKey = 'tap' | 'priority' | 'calm';

export interface FlexPointItem {
  icon: FlexPointIconKey;
  title: string;
  body: string;
}

export interface FlexSlotCell {
  id: string;
  periodLabel: string;
  timeRange: string;
  selected: boolean;
}

export interface FlexMatrixRow {
  id: 'weekday' | 'weekend';
  label: string;
  slots: readonly FlexSlotCell[];
}

export interface ReportChartBar {
  label: string;
  heightPercent: number;
  tone: 'mint' | 'emerald' | 'cyan';
}

export interface FaqItem {
  question: string;
  answer: string;
  selfServeAnswer?: string;
}

export interface PrivacySection {
  heading: string;
  paragraphs?: readonly string[];
  bullets?: readonly string[];
  includeContactAction?: boolean;
}

export type TokushohoDynamicSource =
  | 'representative'
  | 'address'
  | 'phone'
  | 'contactEmail';

export interface TokushohoRowConfig {
  id: string;
  label: string;
  value?: string;
  dynamicSource?: TokushohoDynamicSource;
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
    lpSelfServeDescription: string;
    privacyTitle: string;
    privacyDescription: string;
    tokushohoTitle: string;
    tokushohoDescription: string;
    signupThanksTitle: string;
    signupThanksDescription: string;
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
    selfServe: {
      headerLabel: string;
      heroLabel: string;
      finalLabel: string;
      heroCtaNote: string;
      monthlyButtonLabel: string;
      yearlyButtonLabel: string;
      loadingLabel: string;
      subConsultHeroPrefix: string;
      subConsultPricingPrefix: string;
      subConsultFinalPrefix: string;
      subConsultLinkLabel: string;
      errorGeneric: string;
      errorNetwork: string;
      errorInvalidUrl: string;
      errorUnavailable: string;
      errorGenericNoConsult: string;
      errorNetworkNoConsult: string;
      errorInvalidUrlNoConsult: string;
      errorUnavailableNoConsult: string;
    };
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
    tokushohoLinkLabel: string;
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
  flexWait: {
    headingLines: readonly string[];
    lead: string;
    phoneAriaLabel: string;
    screenTitle: string;
    selectedStateLabel: string;
    rows: readonly FlexMatrixRow[];
    submitLabel: string;
    expiryNote: string;
    points: readonly FlexPointItem[];
    footnote: string;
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
    selfServeLead: string;
    standard: {
      name: string;
      pricePrefix: string;
      priceAmount: string;
      priceTax: string;
      details: string;
      selfServeTrialLabel: string;
      selfServeYearlySummary: string;
      selfServeDetails: string;
      selfServeTrialDisclosure: string;
      selfServeOnboardingNote: string;
    };
  };
  faq: {
    heading: string;
    items: readonly FaqItem[];
  };
  finalCta: {
    heading: string;
    lead: string;
    selfServeLead: string;
  };
  footer: {
    serviceName: string;
    serviceSlug: string;
    publicDomain: string;
    publicUrl: string;
    defaultContactFormUrl: string;
    operatorPrefix: string;
    operatorName: string;
    operatorUrl: string;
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
  tokushoho: {
    heading: string;
    lead: string;
    disclosureOnRequestText: string;
    defaultContactEmail: string;
    rows: readonly TokushohoRowConfig[];
  };
  signupThanks: {
    heading: string;
    lead: string;
    onboardingNotice: string;
    lineCardTitle: string;
    lineBasicIdLabel: string;
    lineBasicId: string;
    lineButtonLabel: string;
    lineHelpNote: string;
    stepsHeading: string;
    steps: readonly string[];
    referenceLabel: string;
    referenceNote: string;
    trialReminder: string;
    noTrial: {
      heading: string;
      lead: string;
      description: string;
      trialReminder: string;
    };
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
      '予約台帳も普段のLINE運用も変えずに、URLを1つ置くだけの後付けシステム「アキウメ」。急なキャンセルが出たときだけ、希望者へ自動でLINE通知します。月額2,980円（税込）・初期費用0円。まずは15分の無料オンライン相談・画面デモから始められます。',
    lpSelfServeDescription:
      '予約台帳も普段のLINE運用も変えずに、URLを1つ置くだけの後付けシステム「アキウメ」。急なキャンセルが出たときだけ、希望者へ自動でLINE通知します。月額2,980円（税込）・年額29,800円（税込）・初期費用0円。30日間無料お試しから始められます。',
    privacyTitle: 'プライバシーポリシー｜アキウメ',
    privacyDescription:
      'アキウメにおける個人情報の取り扱い方針（プライバシーポリシー）をご案内します。',
    tokushohoTitle: '特定商取引法に基づく表記｜アキウメ',
    tokushohoDescription:
      'アキウメ（Sagaraka）の特定商取引法に基づく表記（販売事業者情報・販売価格・支払方法・サービス提供時期・解約条件等）をご案内します。',
    signupThanksTitle: 'お申し込み完了｜アキウメ',
    signupThanksDescription:
      'アキウメの30日間無料お試しにお申し込みいただきありがとうございます。公式LINEを友だち追加して初期設定へお進みください。',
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
    headerLabel: '無料で導入相談',
    mainLabel: '無料で導入相談・デモを申し込む',
    finalLabel: '1分フォームで導入相談・デモを申し込む',
    pendingLabel: '相談フォーム準備中',
    pendingNote: '相談フォームの公開準備を進めています。公開までしばらくお待ちください。',
    externalLinkAriaSuffix: '（新しいタブで開く）',
    selfServe: {
      headerLabel: '30日間無料で始める',
      heroLabel: '30日間無料で始める',
      finalLabel: '料金プランを選んで30日間無料で始める',
      heroCtaNote: '30日間無料お試し（カード登録あり・無料期間中の解約は課金なし）',
      monthlyButtonLabel: '月額2,980円で30日間無料開始',
      yearlyButtonLabel: '年額29,800円で30日間無料開始',
      loadingLabel: '決済画面へ移動中...',
      subConsultHeroPrefix: 'まずは相談・画面デモをご希望の方は',
      subConsultPricingPrefix: 'まずは画面を見て相談したい方は',
      subConsultFinalPrefix: '導入前にオンライン15分相談をご希望の方は',
      subConsultLinkLabel: '無料導入相談・デモフォーム',
      errorGeneric:
        '決済画面の作成に失敗しました。時間をおいて再度お試しいただくか、下の無料導入相談・デモフォームからお問い合わせください。',
      errorNetwork:
        '通信エラーが発生しました。通信環境をご確認のうえ再度お試しいただくか、下の無料導入相談・デモフォームからお問い合わせください。',
      errorInvalidUrl:
        '決済画面のURL確認に失敗しました。時間をおいて再度お試しいただくか、下の無料導入相談・デモフォームからお問い合わせください。',
      errorUnavailable:
        '現在オンライン申込の準備中です。下の無料導入相談・デモフォームからお問い合わせください。',
      errorGenericNoConsult:
        '決済画面の作成に失敗しました。時間をおいて再度お試しください。',
      errorNetworkNoConsult:
        '通信エラーが発生しました。通信環境をご確認のうえ再度お試しください。',
      errorInvalidUrlNoConsult:
        '決済画面のURL確認に失敗しました。時間をおいて再度お試しください。',
      errorUnavailableNoConsult:
        '現在オンライン申込の準備中です。しばらく時間をおいて再度お試しください。',
    },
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
    tokushohoLinkLabel: '特定商取引法に基づく表記',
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
  flexWait: {
    headingLines: ['日付が決まっていなくても、', '"ゆるく"待てる。'],
    lead: '「土日の午前」「平日の夜」など、お客さまは曜日と時間帯をタップするだけ。空きが出たら、その日を指定して待っている方を優先し、次にゆる登録の方へ少人数ずつ案内します。',
    phoneAriaLabel: '曜日・時間帯のゆる登録スマホ画面イメージ',
    screenTitle: '曜日・時間帯でゆるく待つ',
    selectedStateLabel: '選択中',
    rows: [
      {
        id: 'weekday',
        label: '平日',
        slots: [
          { id: 'weekday-morning', periodLabel: '午前', timeRange: '〜12時', selected: false },
          { id: 'weekday-afternoon', periodLabel: '午後', timeRange: '12〜17時', selected: false },
          { id: 'weekday-evening', periodLabel: '夜', timeRange: '17時〜', selected: true },
        ],
      },
      {
        id: 'weekend',
        label: '土日祝',
        slots: [
          { id: 'weekend-morning', periodLabel: '午前', timeRange: '〜12時', selected: true },
          { id: 'weekend-afternoon', periodLabel: '午後', timeRange: '12〜17時', selected: false },
          { id: 'weekend-evening', periodLabel: '夜', timeRange: '17時〜', selected: false },
        ],
      },
    ],
    submitLabel: 'この内容で待つ',
    expiryNote: '有効期限：60日後まで',
    points: [
      {
        icon: 'tap',
        title: '1〜2タップで登録・解除',
        body: '日付が決まっていない常連さんも気軽に登録',
      },
      {
        icon: 'priority',
        title: '日付指定の方が優先',
        body: 'その日を待っていた方へ先に案内、埋まらなければゆる登録の方へ',
      },
      {
        icon: 'calm',
        title: '通知しすぎない',
        body: '60日で自動終了、案内は1日1回まで、案内から1タップで停止',
      },
    ],
    footnote: '普段から案内先が自然に集まりやすく、直前のキャンセル枠も埋まりやすくなります。',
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
    lead: '初期費用は0円。メニュー表を送るだけで、面倒な初期設定も運営が代行します。',
    selfServeLead:
      '初期費用は0円。決済完了後は公式LINEに店舗名とメニュー表を送るだけで、初期設定を運営が無料で代行します。',
    standard: {
      name: 'スタンダードプラン',
      pricePrefix: '月額',
      priceAmount: '2,980円',
      priceTax: '（税込）',
      details: '初期費用 0円（メニュー登録などの初期設定も運営が無料で代行）／年払い 29,800円（税込）／いつでも解約OK・解約金なし',
      selfServeTrialLabel: '30日間無料お試し',
      selfServeYearlySummary: '年払い：年額 29,800円（税込）',
      selfServeDetails: '初期費用 0円 ／ いつでも解約OK・解約金なし',
      selfServeTrialDisclosure:
        '※ 30日間無料お試しのご利用にはクレジットカード登録が必要です。無料期間中に解約すれば料金は一切かかりません。',
      selfServeOnboardingNote:
        '決済完了後は公式LINEに店舗名とメニュー表を送るだけで、初期設定を運営が無料で代行します。',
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
          'はい、使えます。一斉配信ではなく希望日や希望の曜日・時間帯を登録した方へ少人数ずつ通知するため、無料プランの枠内でも十分に運用を始められます（※配信通数は各店舗の公式LINEプラン枠を使用します）。',
      },
      {
        question: 'メニューごとの所要時間の違いにも対応できますか？',
        answer:
          'はい。メニューごとに所要時間を登録しておくと、空いた枠の時間（例：60分・90分）を指定して募集したときに、その時間に収まるメニューを希望しているお客さまにだけ案内が届きます。カット＋カラーのような組み合わせのご希望は、応募内容を見て「OK・確定」か「見送り」を選べます。',
      },
      {
        question: '最初のメニュー登録や初期設定は大変ですか？',
        answer:
          'いいえ、手作業で入力していただく必要はありません。普段お使いのメニュー表（写真・スクリーンショット・PDF・文章など、メニュー名と所要時間・料金がわかるもの）を送っていただければ、初期のメニュー登録や設定はすべて運営が無料で代行します。導入後にご自身で追加・修正することもできます。',
        selfServeAnswer:
          'いいえ、手作業で入力していただく必要はありません。決済完了後、公式LINEに店舗名と普段お使いのメニュー表（写真・スクリーンショット・PDF・文章など、メニュー名と所要時間・料金がわかるもの）を送っていただければ、初期のメニュー登録や設定はすべて運営が無料で代行します。導入後にご自身で追加・修正することもできます。',
      },
      {
        question: 'お客さまは日付を決めないと登録できませんか？',
        answer:
          'いいえ。「土日祝の午前」「平日の夜」など曜日と時間帯だけでもゆるく登録できます。空きが出たときは、その日を指定して待っている方を優先して案内し、埋まらなければゆる登録の方へ少人数ずつ案内します。登録は60日で自動的に終わり、案内は1日1回までなので、通知が多すぎてブロックされる心配も抑えられます。',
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
        question: 'まずは話だけ聞いたり、実際の画面を見せてもらうこともできますか？',
        answer:
          'はい、もちろんです。オンラインで15分ほど実際のスマホ画面をお見せしながら、現在の公式LINE環境で問題なく併用できるか一緒に確認できます。相談だけで終わっても問題なく、無理な営業は一切ありません。',
      },
      {
        question: '料金はいくらですか？',
        answer:
          '月額2,980円（税込）、初期費用は0円です。年払いなら29,800円（税込）です。空き枠1つで数か月分をまかなえる金額にしていて、埋め戻した件数と売上は毎月LINEのレポートで確認できます。いつでも解約でき、解約金もありません。',
        selfServeAnswer:
          '月額2,980円（税込）、初期費用は0円です。年払いなら29,800円（税込）です。いずれも30日間の無料お試し期間（クレジットカード登録あり）があり、無料期間中に解約すれば料金はかかりません。空き枠1つで数か月分をまかなえる金額にしていて、埋め戻した件数と売上は毎月LINEのレポートで確認できます。いつでも解約でき、解約金もありません。',
      },
    ],
  },
  finalCta: {
    heading: '次のキャンセルから、自動で埋め戻してみませんか？',
    lead: '入力1分の簡易フォーム。メニュー表を送るだけで初期設定は運営が代行し、オンライン15分相談から始められます。',
    selfServeLead:
      'まずは30日間無料でお試し。決済完了後は公式LINEに店舗名とメニュー表を送るだけで初期設定を運営が代行します。',
  },
  footer: {
    serviceName: 'アキウメ',
    serviceSlug: 'akiume',
    publicDomain: 'akiume.sagaraka.jp',
    publicUrl: 'https://akiume.sagaraka.jp',
    defaultContactFormUrl:
      'https://docs.google.com/forms/d/e/1FAIpQLSch5tzu2sH-UBcIrWm7A-jDTqfJlY3dRkxfcu_ulTUexb1N3Q/viewform',
    operatorPrefix: '運営：',
    operatorName: 'Sagaraka',
    operatorUrl: 'https://sagaraka.jp/',
    copyright: '© 2026 sagaraka',
  },
  privacy: {
    heading: 'プライバシーポリシー',
    lead: 'アキウメ運営事務局（以下「当事務局」といいます）は、本サービス「アキウメ」および紹介ページ（akiume.sagaraka.jp）において取得する個人情報の保護を重要と考え、以下のとおりプライバシーポリシーを定めます。',
    effectiveDateLabel: '制定日',
    effectiveDate: '2026年12月13日',
    updatedDateLabel: '最終改定日',
    updatedDate: '2026年12月28日',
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
          'お申し込み・導入相談への回答、ご案内、および初期設定サポートの提供のため',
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
          'Stripe（決済処理・課金管理に必要な情報の提供・連携）',
          '外部フォームサービス（Google フォーム／Tally 等：導入相談・お問い合わせの受付）',
        ],
      },
      {
        heading: '6. Cookie（クッキー）とアクセス解析',
        paragraphs: [
          '当事務局は、サイトの利用状況を分析し、サービスや案内ページを改善するため、公開ページで Cookie（クッキー）および類似技術を用いる Google アナリティクス（提供元：Google LLC）を利用します。導入店舗向けの業務画面（LIFF 画面）は Google アナリティクスの計測対象外です。',
          '閲覧したページ、ボタンのクリック状況、端末やブラウザなどの利用環境、Cookie 識別子などが Google LLC に送信されます。送信する情報に、氏名やメールアドレスなど個人を直接特定する情報は含まれません。',
          'ブラウザの設定で Cookie を無効にできます。また、Google アナリティクス オプトアウト アドオンをブラウザに追加すると、Google アナリティクスによるデータ収集を無効にできます。',
        ],
      },
      {
        heading: '7. 開示・訂正・削除等の請求窓口',
        paragraphs: [
          'ご本人からの個人情報の開示、訂正、追加、削除、利用停止等のご請求や、個人情報に関するお問い合わせは、以下の窓口よりご連絡ください。ご本人確認のうえ、法令に基づき速やかに対応します。',
        ],
        includeContactAction: true,
      },
      {
        heading: '8. プライバシーポリシーの改定',
        paragraphs: [
          '当事務局は、法令の改正やサービス内容の変更等に応じて、本ポリシーの内容を適宜見直し、改定することがあります。改定後のプライバシーポリシーは、本ページに掲載した時点から効力を生じるものとします。',
        ],
      },
    ],
    contactActionLabel: 'お問い合わせ窓口へ進む',
    contactMailPrefix: 'メールでのお問い合わせ：',
  },
  tokushoho: {
    heading: '特定商取引法に基づく表記',
    lead: 'アキウメ（akiume.sagaraka.jp）に関する特定商取引法に基づく表記は以下のとおりです。',
    disclosureOnRequestText: 'ご請求をいただいた場合、遅滞なく開示いたします。',
    defaultContactEmail: 'sagaraka.office@gmail.com',
    rows: [
      {
        id: 'seller-name',
        label: '販売事業者名（屋号）',
        value: 'Sagaraka',
      },
      {
        id: 'representative',
        label: '運営統括責任者',
        dynamicSource: 'representative',
      },
      {
        id: 'address',
        label: '所在地',
        dynamicSource: 'address',
      },
      {
        id: 'phone',
        label: '電話番号',
        dynamicSource: 'phone',
      },
      {
        id: 'contact-email',
        label: 'お問い合わせメールアドレス',
        dynamicSource: 'contactEmail',
      },
      {
        id: 'price',
        label: '販売価格',
        value: '30日間無料お試し（クレジットカード登録あり）終了後、月額 2,980円（税込）または年額 29,800円（税込）',
      },
      {
        id: 'initial-fee',
        label: '初期費用',
        value: '0円',
      },
      {
        id: 'additional-fees',
        label: '商品代金以外の必要料金',
        value: 'インターネット接続料金・通信料金等はお客様負担（公式LINEの配信通数は各店舗のLINE公式アカウントのプラン枠を使用）',
      },
      {
        id: 'payment-method',
        label: '支払方法',
        value: 'クレジットカード決済（Stripe）',
      },
      {
        id: 'payment-timing',
        label: '支払時期',
        value: '30日間無料お試し期間終了日の翌日に初回課金され、以降は月額プランは毎月、年額プランは毎年自動更新',
      },
      {
        id: 'delivery-timing',
        label: 'サービス提供時期',
        value: 'お申し込み後、公式LINEにて店舗情報・メニュー表を受領し、初期設定完了次第ご利用開始（最短当日〜翌営業日目安）',
      },
      {
        id: 'cancellation-refund',
        label: '解約・返金条件',
        value: '解約金なし・いつでも解約可能（次回更新日前までの解約で次回以降の課金停止）。途中解約・日割りによる返金は原則不可（法令上必要な場合を除く）',
      },
      {
        id: 'operating-environment',
        label: '動作環境',
        value: 'LINE公式アカウントおよびLINEアプリが動作するスマートフォン・主要Webブラウザ',
      },
    ],
  },
  signupThanks: {
    heading: '30日間無料お試しのお申し込みを受け付けました',
    lead: 'お申し込みありがとうございます。初期設定をスムーズに進めるため、下記のアキウメ運営用公式LINEを友だち追加してください。',
    onboardingNotice: '店舗名とメニュー表のスクショを送るだけで初期設定を運営が代行します',
    lineCardTitle: 'アキウメ運営用 公式LINE',
    lineBasicIdLabel: 'LINE ID',
    lineBasicId: '@575jzzcj',
    lineButtonLabel: 'アキウメ運営用公式LINEを友だち追加',
    lineHelpNote: '友だち追加後、トーク画面で「店舗名」と「メニュー表のスクショ（または写真・URL）」をお送りください。最短当日〜翌営業日目安で初期設定を完了します。',
    stepsHeading: 'ご利用開始までの3ステップ',
    steps: [
      '上のボタンからアキウメ運営用公式LINE（@575jzzcj）を友だち追加してください。',
      '店舗名とメニュー表のスクショを送るだけで初期設定を運営が代行します。',
      '初期設定完了のご案内が届いたら、今の公式LINEにURLを1つ置くだけですぐに始められます。',
    ],
    referenceLabel: 'お問い合わせ用参照コード',
    referenceNote: '公式LINEでご連絡いただく際にあわせてお伝えいただくと確認がスムーズです。',
    trialReminder: '30日間の無料お試し期間中はいつでも解約でき、解約金はかかりません。お支払い方法の変更や解約は、開通後のスタッフ管理画面からいつでもお手続きいただけます。',
    noTrial: {
      heading: 'お申し込み・お支払い設定が完了しました',
      lead: 'お申し込みありがとうございます。初期設定やご利用開始のご案内を進めるため、下記のアキウメ運営用公式LINEよりご連絡ください。',
      description: 'アキウメにお申し込みいただきありがとうございます。公式LINEより初期設定へお進みください。',
      trialReminder: '解約金はかかりません。お支払い方法の変更や解約は、開通後のスタッフ管理画面からいつでもお手続きいただけます。',
    },
  },
};
