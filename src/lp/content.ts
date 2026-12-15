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

export interface HeroTimelineSlot {
  time: string;
  status?: string;
  active?: boolean;
}

export interface HeroRefillModule {
  ariaLabel: string;
  timeline: readonly HeroTimelineSlot[];
  sourceLabel: string;
  customerName: string;
  menuDetail: string;
  approveLabel: string;
  passLabel: string;
}

export interface FlowStepScreen {
  appHeader: string;
  screenTitle: string;
  rows: readonly string[];
  primaryAction: string;
  secondaryAction?: string;
  stageCaption: string;
}

export interface FlowStepItem {
  number: string;
  title: string;
  body: string;
  screen: FlowStepScreen;
}

export interface FeatureItem {
  title: string;
  body: string;
}

export interface FaqItem {
  question: string;
  answer: string;
}

export interface MonitorDetailItem {
  label: string;
  value: RichText;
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
    twitterCard: 'summary_large_image';
  };
  cta: {
    defaultConsultFormUrl: string;
    headerLabel: string;
    headerLabelMobile: string;
    mainLabel: string;
    mainLabelMobile: string;
    pendingLabel: string;
    pendingNote: string;
    externalLinkAriaSuffix: string;
  };
  ui: {
    skipToMain: string;
    headerNavAriaLabel: string;
    footerNavAriaLabel: string;
    heroImageAlt: string;
    flowStepsAriaLabel: string;
    flowStageAriaLabel: string;
    demoZoomLabel: string;
    demoZoomCloseLabel: string;
    demoDialogTitle: string;
    faqListAriaLabel: string;
    backToTopLabel: string;
    privacyLinkLabel: string;
    contactLinkLabel: string;
    contactPendingLabel: string;
    faqQPrefix: string;
    faqAPrefix: string;
  };
  hero: {
    catchLines: readonly string[];
    subCopy: string;
    ctaNote: string;
    refillModule: HeroRefillModule;
    demoMedia: DemoMediaConfig;
  };
  empathy: {
    heading: string;
    checklist: readonly RichText[];
    bridge: RichText;
  };
  solution: {
    heading: string;
    lead: string;
    keepTitle: string;
    keepItems: readonly string[];
    needTitle: string;
    needItems: readonly RichText[];
  };
  howTo: {
    heading: string;
    defaultActiveIndex: number;
    steps: readonly FlowStepItem[];
  };
  safety: {
    heading: string;
    items: readonly FeatureItem[];
  };
  fit: {
    heading: string;
    goodTitle: string;
    goodItems: readonly string[];
    notGoodTitle: string;
    notGoodItems: readonly string[];
    note: string;
  };
  monitor: {
    headingLine1: string;
    headingLine2: RichText;
    detailsTitle: string;
    details: readonly MonitorDetailItem[];
    requestsTitle: string;
    requests: readonly RichText[];
    flowTitle: string;
    flowSteps: readonly RichText[];
  };
  faq: {
    heading: string;
    items: readonly FaqItem[];
  };
  finalCta: {
    heading: string;
    leadLines: readonly string[];
    ctaNote: string;
  };
  footer: {
    serviceName: string;
    serviceSlug: string;
    publicUrl: string;
    subText: string;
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
    tagline: '公式LINEに後付けできる美容室向けキャンセル枠自動補充ツール',
  },
  seo: {
    lpTitle: 'アキウメ｜URLを1つ置くだけで公式LINEから美容室のキャンセル枠を自動補充',
    lpDescription:
      'URLを1つ置くだけで、今の公式LINEからカット・カラーの空き枠を自動で埋め戻す美容室向け後付けツール「アキウメ」。ホットペッパー・サロンボードやLステップと100%共存。都内美容室・先着3店舗限定で3か月無料モニター募集中。',
    privacyTitle: 'プライバシーポリシー｜アキウメ',
    privacyDescription:
      'アキウメにおける個人情報の取り扱い方針（プライバシーポリシー）をご案内します。',
    siteName: 'アキウメ',
    ogImagePath: '/lp/assets/og-image.png',
    ogImageAlt: 'アキウメ｜URLを1つ置くだけで公式LINEから美容室のキャンセル枠を自動補充',
    ogImageWidth: 1200,
    ogImageHeight: 630,
    faviconPath: '/lp/assets/favicon.svg',
    twitterCard: 'summary_large_image',
  },
  cta: {
    // 外部相談フォーム（Google フォーム／Tally）を作成したら、ここか環境変数 LP_CONSULT_FORM_URL に設定します。
    defaultConsultFormUrl: '',
    headerLabel: '無料モニター相談',
    headerLabelMobile: '無料モニター相談',
    mainLabel: '先着3店舗・3か月無料モニターに相談する',
    mainLabelMobile: '3か月無料モニターに相談',
    pendingLabel: '相談フォーム準備中',
    pendingNote: '相談フォームの公開準備を進めています。公開までしばらくお待ちください。',
    externalLinkAriaSuffix: '（新しいタブで開く）',
  },
  ui: {
    skipToMain: '本文へ移動',
    headerNavAriaLabel: 'メインナビゲーション',
    footerNavAriaLabel: 'フッターナビゲーション',
    heroImageAlt: '白大理石と丸いLEDミラーのある明るい美容室空間',
    flowStepsAriaLabel: '30秒で完結する3ステップ',
    flowStageAriaLabel: 'アキウメの操作画面プレビュー',
    demoZoomLabel: '画面を拡大して見る',
    demoZoomCloseLabel: '閉じる',
    demoDialogTitle: 'アキウメ 操作デモ',
    faqListAriaLabel: 'よくある質問一覧',
    backToTopLabel: 'アキウメ紹介ページへ戻る',
    privacyLinkLabel: 'プライバシーポリシー',
    contactLinkLabel: 'お問い合わせ',
    contactPendingLabel: 'お問い合わせ（準備中）',
    faqQPrefix: 'Q.',
    faqAPrefix: 'A.',
  },
  hero: {
    catchLines: [
      '急なキャンセル、',
      '泣き寝入りしていませんか？',
    ],
    subCopy: 'URLを1つ置くだけで、今の公式LINEからカット・カラーの空き枠を自動で埋め戻す。',
    ctaNote: 'ホットペッパー・Lステップと100%共存 ／ 合わなければURLを消すだけ',
    refillModule: {
      ariaLabel: '空き枠自動補充とスタッフ承認のライブプレビュー',
      timeline: [
        { time: '14:00' },
        { time: '15:00', status: '空き枠 → 補充完了', active: true },
        { time: '16:00' },
      ],
      sourceLabel: '公式LINE 応募',
      customerName: '山田 花子 様（再来）',
      menuDetail: 'カット＋カラー（90分）・本日 15:00〜',
      approveLabel: 'OK・確定',
      passLabel: '見送り',
    },
    demoMedia: {
      // 動画や GIF に差し替える場合は mode を 'video' または 'gif'、src を '/lp/assets/demo.mp4' 等へ変更します。
      mode: 'mock',
      src: '',
      alt: 'アキウメのお客さま画面とスタッフ承認画面の操作デモ',
      caption: '15:00〜16:30 承認待ち → 1タップで確定',
    },
  },
  empathy: {
    heading: 'せっかく埋まっていた予約が、当日のキャンセルでそのまま消えていく。',
    checklist: [
      [{ text: '前日・当日のキャンセルで、カットやカラーの1〜2時間枠がぽっかり空いてしまう' }],
      [
        { text: '公式LINEで一斉配信したいけれど、' },
        { text: 'ブロックや配信通数の消費が怖くて送れない', strong: true },
      ],
      [{ text: 'インスタのストーリー投稿や常連さまへの個別連絡は、施術の合間に手が回らない' }],
      [{ text: 'かといって、今のホットペッパーやサロンボード、Lステップを入れ替えるのは現実的じゃない' }],
    ],
    bridge: [
      { text: '必要なのは「新しい予約システム」ではなく、' },
      { text: '今の公式LINEにポンと足せるキャンセル枠専用の仕組み', strong: true },
      { text: 'だけです。' },
    ],
  },
  solution: {
    heading: '今のサロン運用は、何ひとつ変えない。',
    lead: '「キャンセル枠を埋める」一点だけに特化した、公式LINEの後付けツールです。',
    keepTitle: '一切変えなくていいもの',
    keepItems: [
      '予約台帳（ホットペッパービューティー／サロンボード、minimo、ビューティーメリット、紙の予約帳など）',
      '公式LINEの既存ツール（Lステップ、エルメ、自動応答、普段の1対1チャット）',
      '今のリッチメニューや友だちリスト',
    ],
    needTitle: '導入に必要なもの',
    needItems: [
      [
        { text: 'リッチメニューの1枠・Instagramプロフィール・店頭QRなどに ' },
        { text: '専用URLを1つ置くだけ', strong: true },
      ],
      [{ text: '公式LINEの通知権限（Webhookは一切使わないため、既存ツールと干渉しません）' }],
    ],
  },
  howTo: {
    heading: '普段は放置。キャンセルが出たときだけ、スマホで30秒。',
    defaultActiveIndex: 1,
    steps: [
      {
        number: '01',
        title: '希望日登録と自動通知',
        body: 'お客さまはリッチメニュー等のURLから希望日を選ぶだけ（初回のみ氏名・希望メニュー・新規/再来を入力、2回目以降は日付選択のみ）。キャンセル枠が出たら、希望日が一致したお客さまへ少人数ずつ自動で公式LINE通知が届きます。',
        screen: {
          appHeader: 'アキウメ',
          screenTitle: '空き枠のご案内',
          rows: [
            '本日 15:00〜（90分）に空きが出ました',
            '希望メニュー：カット＋カラー',
            '希望日登録中の方へ少人数ずつ通知',
          ],
          primaryAction: 'この枠に応募する',
          stageCaption: '15:00〜16:30 空き枠発生 → 希望者へ自動通知',
        },
      },
      {
        number: '02',
        title: 'スタッフが見て承認',
        body: 'お客さまが1タップ応募すると、スタッフのLINEに氏名・希望メニュー（例：カット＋カラー 90分）・新規/再来が届きます。受けられるなら「OK・確定」、条件や時間枠が合わなければ「見送り」を押すだけ。見送りや30分無反応なら自動で次の方へ繰り上がります。',
        screen: {
          appHeader: 'アキウメ',
          screenTitle: '新規応募の確認',
          rows: [
            '山田 花子 様（再来）',
            'カット＋カラー（90分）',
            '対象枠：本日 15:00〜',
          ],
          primaryAction: 'OK・確定',
          secondaryAction: '見送り',
          stageCaption: '15:00〜16:30 承認待ち → 1タップで確定',
        },
      },
      {
        number: '03',
        title: '1名だけ確定・自動締切',
        body: '「OK・確定」を押した1名だけに確定通知が届き、他の方へも自動で「埋まりました」と1回だけ案内。決まった1名だけ普段のサロンボードや台帳に転記すれば完了です（枠開始1時間前に自動締切）。',
        screen: {
          appHeader: 'アキウメ',
          screenTitle: '予約枠が確定しました',
          rows: [
            '確定：山田 花子 様（再来）',
            'カット＋カラー（90分）・本日 15:00〜',
            '他の方へ「埋まりました」を自動案内済み',
          ],
          primaryAction: '確定通知を送信済み',
          stageCaption: '15:00〜16:30 補充完了 → 台帳へ転記のみ',
        },
      },
    ],
  },
  safety: {
    heading: '施術中の手間も、二重予約のリスクも増やさない設計。',
    items: [
      {
        title: '勝手に予約が確定しない（スタッフ承認制）',
        body: '応募者の氏名・希望メニュー・新規/再来を見てから「OK・確定」を押した1名だけ確定します。メニュー時間や担当スタイリストの空きと合わないミスマッチを防ぎます。',
      },
      {
        title: '一斉配信しないからブロックされにくい',
        body: '「その日に空きが出たら行きたい」と登録したお客さまにだけ少人数ずつ通知します。無関係な友だちへの迷惑配信にならず、公式LINEの配信通数も最小限で済みます。',
      },
      {
        title: 'Lステップ・エルメ・手動チャットと100%共存',
        body: '公式LINEのWebhookを使わない構造のため、すでに運用しているステップ配信や顧客との1対1チャットを一切壊しません。',
      },
      {
        title: '合わなければURLを消すだけで元通り',
        body: 'データ移行も複雑な解約手続きも不要です。試してみて合わなければリンクを外すだけで元の運用に戻せます。',
      },
    ],
  },
  fit: {
    heading: '合うサロン・合わないサロンを正直にお伝えします。',
    goodTitle: '相性がいい美容室',
    goodItems: [
      '公式LINEにすでに友だちが100人以上いて、普段のリピーター連絡に使っている',
      'カット・カラー・トリートメント等で1枠単価が数千円〜数万円あり、直前キャンセルの損失が大きい',
      '少人数・個人経営〜中規模の美容室で、施術中にキャンセル埋め連絡へ手を割けない',
    ],
    notGoodTitle: '正直にあまり向かないサロン',
    notGoodItems: [
      '公式LINEをまだ開設していない、または友だちがほとんどいない',
      'Instagramのストーリー投稿だけで毎回すぐに空き枠が埋まっている',
    ],
    note: '※ 美容室を優先してご案内していますが、まつ毛・ネイルサロン等の予約制サロンさまのご相談も歓迎しています。無理な営業は一切しません。',
  },
  monitor: {
    headingLine1: '都内美容室・先着3店舗限定。',
    headingLine2: [
      { text: '3か月無料＋初期設定まるごと代行', strong: true },
      { text: 'で試してみませんか？' },
    ],
    detailsTitle: 'モニター内容',
    details: [
      {
        label: '利用料',
        value: [
          { text: '3か月間 ' },
          { text: '完全無料', strong: true },
          { text: '（終了後の自動課金は一切なし・継続は任意）' },
        ],
      },
      {
        label: '初期設定サポート',
        value: [
          {
            text: '公式LINEとの連携設定・管理画面のブックマーク・リッチメニュー設置案内までこちらで代行',
          },
        ],
      },
      {
        label: '対象',
        value: [{ text: '都内の美容室さま（先着3店舗）' }],
      },
    ],
    requestsTitle: 'モニターにお願いしたいこと（2点だけ）',
    requests: [
      [{ text: '導入後、月1回ほど簡単な使い心地のヒアリング（15分程度・オンラインまたはLINE）' }],
      [
        { text: '実際に埋まった件数・回復額などの導入事例へのご協力（' },
        { text: 'サロン名・個人名は匿名OK', strong: true },
        { text: '）' },
      ],
    ],
    flowTitle: '導入の流れ（最短当日〜3日）',
    flowSteps: [
      [{ text: '簡易フォームからご相談', strong: true }, { text: '（1分で完了）' }],
      [{ text: 'オンラインで15分ほど現状ヒアリング', strong: true }, { text: '（公式LINEの運用状況を確認）' }],
      [{ text: 'こちらで初期設定を代行 → URLを1つ置いてスタート', strong: true }],
    ],
  },
  faq: {
    heading: 'よくある質問',
    items: [
      {
        question: 'Lステップやエルメ、普段の1対1チャットを使っていても本当に大丈夫ですか？',
        answer:
          'はい、問題ありません。公式LINEのWebhookを一切使用しない仕組みのため、既存のツールやチャット運用と競合せずに併用できます。',
      },
      {
        question: 'ホットペッパービューティー（サロンボード）と二重予約になりませんか？',
        answer:
          '募集を開始する前に、普段の台帳でその枠を一度仮押さえしていただく運用です。また、お客さまの応募は自動で確定せず、スタッフが「OK・確定」を押した1名だけ確定するため、二重予約を防げます。',
      },
      {
        question: '公式LINEの無料プラン（月200通）でも使えますか？',
        answer:
          'はい、使えます。一斉配信ではなく希望日を登録した方へ少人数ずつ通知するため、無料プランの枠内でも十分に運用を始められます（※配信通数は各サロンの公式LINEプラン枠を使用します）。',
      },
      {
        question: 'カット＋カラーなど複数メニューや所要時間の違いにも対応できますか？',
        answer:
          'はい。スタッフ側で空いた枠の時間（例：60分・90分など）を指定して募集でき、応募者の希望メニューを見てから「OK・確定」か「見送り」を選べるため、枠に収まるメニューだけを受けられます。',
      },
      {
        question: '美容室以外のサロン（まつ毛・ネイル等）でも使えますか？',
        answer:
          'はい。現在は美容室向けに先行案内していますが、まつ毛・ネイルサロンや整体・ピラティスなど予約枠のある店舗であれば同じ仕組みで利用できます。',
      },
      {
        question: '試してみて合わなかったらすぐやめられますか？',
        answer:
          'はい。リッチメニューやSNSに置いたURLを外すだけで元の状態に戻せます。違約金や解約手続きの縛りもありません。',
      },
      {
        question: '3か月無料モニターが終わったら自動で課金されますか？',
        answer:
          'いいえ、自動課金は一切ありません。3か月使ってみて継続したいと感じていただけた場合のみご相談ください。合わなければURLを外して終了できます。',
      },
    ],
  },
  finalCta: {
    heading: '次のキャンセルから、アキウメで自動で埋め戻してみませんか？',
    leadLines: [
      '「うちの公式LINEでも本当に共存できる？」「実際の画面を少し見てみたい」といった段階でも大丈夫です。',
      '都内美容室・先着3店舗限定で、初期設定まで丸ごとサポートします。',
    ],
    ctaNote: '入力1分の簡易フォーム／無理な営業なし／オンライン15分相談からOK',
  },
  footer: {
    serviceName: 'アキウメ',
    serviceSlug: 'akiume',
    publicUrl: 'https://akiume.sagaraka.jp',
    subText: '公式LINEに後付けできる美容室向けキャンセル枠自動補充ツール',
    copyright: '© アキウメ運営事務局',
  },
  privacy: {
    heading: 'プライバシーポリシー',
    lead: 'アキウメ運営事務局（以下「当事務局」といいます）は、本サービス「アキウメ」および紹介ページ（akiume.sagaraka.jp）において取得する個人情報の保護を重要と考え、以下のとおりプライバシーポリシーを定めます。',
    effectiveDateLabel: '制定日',
    effectiveDate: '2026年12月13日',
    updatedDateLabel: '最終改定日',
    updatedDate: '2026年12月14日',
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
          '相談フォームの入力内容（外部フォームサービス経由：お名前、サロン名・店舗名、業種、公式LINEの友だち数目安、ご利用中のLINEツール、ご連絡先、ご相談内容等）',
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
