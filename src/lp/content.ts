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

export interface DemoMockCard {
  badge: string;
  screenTitle: string;
  subTitle: string;
  messageTitle: string;
  messageLines: readonly string[];
  primaryAction: string;
  secondaryAction?: string;
  statusNote: string;
}

export interface StepItem {
  number: string;
  title: string;
  body: string;
}

export interface FeatureItem {
  number: string;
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
    englishName: string;
    fullName: string;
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
    mainLabel: string;
    pendingLabel: string;
    pendingNote: string;
    externalLinkAriaSuffix: string;
  };
  ui: {
    skipToMain: string;
    headerNavAriaLabel: string;
    footerNavAriaLabel: string;
    heroDemoAriaLabel: string;
    demoZoomLabel: string;
    demoZoomCloseLabel: string;
    demoDialogTitle: string;
    faqListAriaLabel: string;
    backToTopLabel: string;
    privacyLinkLabel: string;
    contactLinkLabel: string;
    contactPendingLabel: string;
    stepPrefix: string;
    faqQPrefix: string;
    faqAPrefix: string;
  };
  hero: {
    catchLines: readonly string[];
    subCopyLines: readonly string[];
    badges: readonly RichText[];
    ctaNote: string;
    demoMedia: DemoMediaConfig;
    demoMock: {
      eyebrow: string;
      caption: string;
      customerCard: DemoMockCard;
      staffCard: DemoMockCard;
    };
  };
  empathy: {
    eyebrow: string;
    heading: string;
    checklist: readonly RichText[];
    bridge: RichText;
  };
  solution: {
    eyebrow: string;
    heading: string;
    keepTitle: string;
    keepItems: readonly string[];
    needTitle: string;
    needItems: readonly RichText[];
  };
  howTo: {
    eyebrow: string;
    heading: string;
    customerTitle: string;
    customerSteps: readonly StepItem[];
    staffTitle: string;
    staffSteps: readonly StepItem[];
  };
  safety: {
    eyebrow: string;
    heading: string;
    items: readonly FeatureItem[];
  };
  fit: {
    eyebrow: string;
    heading: string;
    goodTitle: string;
    goodItems: readonly string[];
    notGoodTitle: string;
    notGoodItems: readonly string[];
    note: string;
  };
  monitor: {
    eyebrow: string;
    heading: RichText;
    detailsTitle: string;
    details: readonly MonitorDetailItem[];
    requestsTitle: string;
    requests: readonly RichText[];
    flowTitle: string;
    flowSteps: readonly string[];
  };
  faq: {
    eyebrow: string;
    heading: string;
    items: readonly FaqItem[];
  };
  finalCta: {
    heading: string;
    lead: string;
    ctaNote: string;
  };
  footer: {
    serviceName: string;
    subText: string;
    copyright: string;
  };
  privacy: {
    eyebrow: string;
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
    englishName: 'AkiUme',
    fullName: 'アキウメ（AkiUme）',
    tagline: '公式LINEに後付けできるキャンセル枠自動補充ツール',
  },
  seo: {
    lpTitle: 'アキウメ（AkiUme）｜URLを1つ置くだけで公式LINEからキャンセル枠を自動補充',
    lpDescription:
      'ホットペッパーも紙の台帳も、Lステップや普段の1対1チャットも一切変えずに導入可能。URLを1つ置くだけで、今の公式LINEから自動でキャンセル枠を埋め戻す後付けツール「アキウメ（AkiUme）」。先着3店舗・3か月無料モニター募集中。',
    privacyTitle: 'プライバシーポリシー｜アキウメ（AkiUme）',
    privacyDescription:
      'アキウメ（AkiUme）における個人情報の取り扱い方針（プライバシーポリシー）をご案内します。',
    siteName: 'アキウメ（AkiUme）',
    ogImagePath: '/lp/assets/og-image.png',
    ogImageAlt: 'アキウメ（AkiUme）｜URLを1つ置くだけで公式LINEからキャンセル枠を自動補充',
    ogImageWidth: 1200,
    ogImageHeight: 630,
    faviconPath: '/lp/assets/favicon.svg',
    twitterCard: 'summary_large_image',
  },
  cta: {
    // 外部相談フォーム（Google フォーム／Tally）を作成したら、ここか環境変数 LP_CONSULT_FORM_URL に設定します。
    defaultConsultFormUrl: '',
    headerLabel: '無料モニター相談',
    mainLabel: '先着3店舗｜3か月無料モニターに相談する',
    pendingLabel: '相談フォーム準備中',
    pendingNote: '相談フォームの公開準備を進めています。公開までしばらくお待ちください。',
    externalLinkAriaSuffix: '（新しいタブで開く）',
  },
  ui: {
    skipToMain: '本文へ移動',
    headerNavAriaLabel: 'メインナビゲーション',
    footerNavAriaLabel: 'フッターナビゲーション',
    heroDemoAriaLabel: 'アキウメの操作イメージ',
    demoZoomLabel: '画面イメージを拡大する',
    demoZoomCloseLabel: '閉じる',
    demoDialogTitle: 'アキウメ（AkiUme）画面イメージ',
    faqListAriaLabel: 'よくある質問一覧',
    backToTopLabel: 'アキウメ（AkiUme）紹介ページへ戻る',
    privacyLinkLabel: 'プライバシーポリシー',
    contactLinkLabel: 'お問い合わせ',
    contactPendingLabel: 'お問い合わせ（準備中）',
    stepPrefix: 'STEP',
    faqQPrefix: 'Q.',
    faqAPrefix: 'A.',
  },
  hero: {
    catchLines: [
      '急なキャンセル、泣き寝入りしていませんか？',
      'URLを1つ置くだけで、今の公式LINEから自動で空き枠を埋め戻す。',
    ],
    subCopyLines: [
      'ホットペッパーも紙の台帳も、Lステップや普段の1対1チャットも一切変えずに導入できます。',
      'キャンセルが出たときだけスマホから募集を開始し、希望日登録中のお客さまへ少人数ずつ自動でLINE通知。',
      'お店が「OK」を押した1名だけ確定するから、二重予約の心配もありません。',
    ],
    badges: [
      [{ text: 'Lステップ・エルメ・手動チャットと ' }, { text: '100%共存', strong: true }],
      [{ text: '既存の予約台帳は ' }, { text: '一切変更なし', strong: true }],
      [{ text: '合わなければ ' }, { text: 'URLを消すだけで元通り', strong: true }],
    ],
    ctaNote: '入力1分の簡易フォーム／初期設定はすべて代行／自動課金なし',
    demoMedia: {
      // 動画や GIF に差し替える場合は mode を 'video' または 'gif'、src を '/lp/assets/demo.mp4' 等へ変更します。
      mode: 'mock',
      src: '',
      alt: 'アキウメ（AkiUme）のお客さま画面とスタッフ画面の操作デモ',
      caption: '左：お客さまのLINE通知〜応募画面 ／ 右：スタッフの「OK／見送り」確認画面',
    },
    demoMock: {
      eyebrow: 'スマホ操作イメージ（お客さま側 ／ スタッフ側）',
      caption: '左：お客さまのLINE通知〜1タップ応募画面 ／ 右：スタッフの「OK／見送り」確認画面',
      customerCard: {
        badge: 'お客さま画面',
        screenTitle: '公式LINE 通知',
        subTitle: '空き枠のご案内',
        messageTitle: '本日 14:00〜（60分）に空きが出ました',
        messageLines: [
          '希望日：本日（12/20）',
          'メニュー：カット＋カラー',
          '1タップで応募・お店確認後に確定',
        ],
        primaryAction: 'この枠に応募する',
        statusNote: '少人数ずつ案内するため迷惑配信になりません',
      },
      staffCard: {
        badge: 'スタッフ画面',
        screenTitle: '応募の確認',
        subTitle: 'スタッフ承認制',
        messageTitle: '田中 花子さま（再来）から応募がありました',
        messageLines: [
          '対象枠：本日 14:00〜（60分）',
          '希望：カット＋カラー',
          'OKを押した1名だけ予約確定',
        ],
        primaryAction: 'OK（確定）',
        secondaryAction: '見送り',
        statusNote: '30分無反応・見送り時は自動で次の方へ繰り上げ',
      },
    },
  },
  empathy: {
    eyebrow: 'こんな「もったいない」起きていませんか？',
    heading: 'せっかく予約が埋まっていたのに、当日のキャンセルで売上が消えていく。',
    checklist: [
      [{ text: '前日・当日のキャンセルで、数千円〜数万円の枠がぽっかり空いてしまう' }],
      [
        { text: '公式LINEで一斉配信したいけど、' },
        { text: 'ブロックや配信通数の消費が怖くて送れない', strong: true },
      ],
      [{ text: 'インスタのストーリー投稿や常連さんへの個別連絡は、接客・施術の合間に手が回らない' }],
      [{ text: 'かといって、今の予約システムやLステップを丸ごと入れ替えるのは現実的じゃない' }],
    ],
    bridge: [
      { text: '必要なのは「新しい予約システム」ではなく、' },
      { text: '今ある公式LINEにポンと足せるキャンセル枠専用の仕組み', strong: true },
      { text: 'だけです。' },
    ],
  },
  solution: {
    eyebrow: 'アキウメの立ち位置',
    heading: '普段の運用は何も変えない。「キャンセル枠を埋める」一点だけの後付けツール、アキウメ。',
    keepTitle: '一切変えなくていいもの',
    keepItems: [
      '予約台帳（ホットペッパー、minimo、ビューティーメリット、食べログ、紙の手帳など）',
      '公式LINEの既存ツール（Lステップ、エルメ、自動応答、普段の1対1チャット）',
      '今のリッチメニューや友だちリスト',
    ],
    needTitle: '導入に必要なもの',
    needItems: [
      [
        { text: 'リッチメニューの1枠・インスタ・店頭QRなどに ' },
        { text: '専用URLを1つ置くだけ', strong: true },
      ],
      [{ text: '公式LINEの通知権限（Webhookは一切使わないため、既存ツールと干渉しません）' }],
    ],
  },
  howTo: {
    eyebrow: '使い方（お客さま側・お店側の3ステップ）',
    heading: '普段は放置。キャンセルが出たときだけ、スマホで30秒。',
    customerTitle: 'お客さま側',
    customerSteps: [
      {
        number: '1',
        title: 'キャンセル待ちを登録',
        body: 'リッチメニュー等のURLから希望日を選ぶだけ（初回のみ氏名・希望メニュー・新規/再来を入力。2回目以降は日付選択のみ。解除も同画面で完結）',
      },
      {
        number: '2',
        title: '空きが出たらLINEで通知',
        body: '希望日に一致したお客さまへ、お店の公式LINEから少人数ずつ通知が届きます',
      },
      {
        number: '3',
        title: '1タップで応募 → 確定通知',
        body: '確認画面で応募し、お店がOKすると確定通知が届きます（他の方で決まった場合も「埋まりました」と1回だけ通知）',
      },
    ],
    staffTitle: 'お店（スタッフ）側',
    staffSteps: [
      {
        number: '1',
        title: '空き枠を募集開始',
        body: 'キャンセルが出たら普段の台帳でその枠を仮押さえし、スマホの管理画面で日時と枠長を選んで「募集開始」',
      },
      {
        number: '2',
        title: '応募をLINEで確認して「OK」or「見送り」',
        body: '応募が来るとスタッフのLINEに氏名・希望メニュー・新規/再来が届きます。受けるなら「OK」、条件が合わなければ「見送り」をタップ',
      },
      {
        number: '3',
        title: '決まった1名だけ台帳に転記して完了',
        body: '見送りや30分無反応なら自動で次の応募者へ繰り上げ。全員見送りなら次の少人数へ追加通知し、枠開始1時間前に自動で締め切ります',
      },
    ],
  },
  safety: {
    eyebrow: '現場で安心して使える4つの仕組み',
    heading: '現場の手間とリスクを増やさないための設計。',
    items: [
      {
        number: '01',
        title: '勝手に予約が確定しない（スタッフ承認制）',
        body: '応募者の氏名・希望メニュー・新規/再来を見てから「OK」を押した1名だけ確定します。対応できないメニューや時間帯のズレを防ぎ、30分反応がなければ自動で次の方へ繰り上がります。',
      },
      {
        number: '02',
        title: '一斉配信しないからブロックされにくい',
        body: '「その日に空きが出たら行きたい」と登録した人にだけ、少人数ずつ通知します。無関係な友だちへの迷惑配信にならず、公式LINEの配信通数も最小限に抑えられます。',
      },
      {
        number: '03',
        title: 'Lステップ・エルメ・手動チャットと100%共存',
        body: '公式LINEのWebhookを使わない構造のため、すでに組んでいるステップ配信やチャット運用を一切壊しません。',
      },
      {
        number: '04',
        title: '合わなければURLを消すだけで元通り',
        body: '既存システムのデータ移行も、複雑な解約手続きもありません。試してみて合わなければリンクを外すだけで元の運用に戻せます。',
      },
    ],
  },
  fit: {
    eyebrow: 'こんなお店に向いています（／正直に向かないお店）',
    heading: '合うお店・合わないお店を正直にお伝えします。',
    goodTitle: '相性がいいお店',
    goodItems: [
      '公式LINEにすでに友だちが100人以上いて、普段のやり取りに使っている',
      '1枠あたりの単価が数千円〜数万円で、直前キャンセルの損失が大きい',
      '予約制のお店全般（美容室、まつ毛・ネイルサロン、整体・ピラティス、パーソナルジム、完全予約制の飲食店、クリニックなど）',
    ],
    notGoodTitle: '正直にあまり向かないお店',
    notGoodItems: [
      '公式LINEをまだ開設していない、または友だちがほとんどいない',
      'Instagramのストーリー投稿だけで毎回すぐに空き枠が埋まっている',
    ],
    note: '※ 無理な営業はしません。「うちでも合いそうか？」の相談だけでも大歓迎です。',
  },
  monitor: {
    eyebrow: '先着3店舗・3か月無料モニター募集',
    heading: [
      { text: 'まずは都内の先着3店舗限定。' },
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
          { text: '（無料期間終了後の自動課金は一切なし・継続は任意）' },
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
        value: [{ text: '都内の予約制店舗さま（先着3店舗）' }],
      },
    ],
    requestsTitle: 'モニターにお願いしたいこと（2点だけ）',
    requests: [
      [{ text: '導入後、月1回ほど簡単な使い心地のヒアリング（15分程度・オンラインまたはLINE）' }],
      [
        { text: '実際に埋まった件数・回復額などの導入事例へのご協力（' },
        { text: '店名・個人名は匿名OK', strong: true },
        { text: '）' },
      ],
    ],
    flowTitle: '導入の流れ（最短当日〜3日）',
    flowSteps: [
      '簡易フォームからご相談（1分で完了）',
      'オンラインで15分ほど現状ヒアリング（公式LINEの運用状況を確認）',
      'こちらで初期設定を代行 → URLを1つ置いてスタート',
    ],
  },
  faq: {
    eyebrow: 'よくある質問（FAQ）',
    heading: '導入前によくいただくご質問',
    items: [
      {
        question: 'Lステップやエルメ、普段の1対1チャットを使っていても本当に大丈夫ですか？',
        answer:
          'はい、問題ありません。公式LINEのWebhookを一切使用しない仕組みのため、既存のツールやチャット運用と競合せずに併用できます。',
      },
      {
        question: 'ホットペッパーなどの予約台帳と二重予約になりませんか？',
        answer:
          '募集を開始する前に、普段の台帳でその枠を一度仮押さえしていただく運用です。また、お客さまの応募は自動で確定せず、スタッフが「OK」を押した1名だけ確定するため、二重予約を防げます。',
      },
      {
        question: '公式LINEの無料プラン（月200通）でも使えますか？',
        answer:
          'はい、使えます。一斉配信ではなく希望日を登録した方へ少人数ずつ通知するため、無料プランの枠内でも十分に運用を始められます（※配信通数は各店舗の公式LINEプラン枠を使用します）。',
      },
      {
        question: 'どんな業種でも導入できますか？',
        answer:
          '美容サロンに限らず、整体・パーソナルジム・飲食店・クリニックなど、予約枠があるお店であれば業種を問わず利用できます。メニューはお店側で登録することも、お客さまに自由記入してもらうことも可能です。',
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
    lead: '「うちの公式LINEでも本当に共存できる？」「どんな画面か少し見てみたい」といった段階でも大丈夫です。都内・先着3店舗限定で、初期設定まで丸ごとサポートします。',
    ctaNote: '入力1分の簡易フォーム／無理な営業なし／オンライン15分相談からOK',
  },
  footer: {
    serviceName: 'アキウメ（AkiUme）',
    subText: '公式LINEに後付けできるキャンセル枠自動補充ツール',
    copyright: '© アキウメ（AkiUme）運営事務局',
  },
  privacy: {
    eyebrow: 'PRIVACY POLICY',
    heading: 'プライバシーポリシー',
    lead: 'アキウメ（AkiUme）運営事務局（以下「当事務局」といいます）は、本サービス「アキウメ（AkiUme）」および紹介ページにおいて取得する個人情報の保護を重要と考え、以下のとおりプライバシーポリシーを定めます。',
    effectiveDateLabel: '制定日',
    effectiveDate: '2026年12月13日',
    updatedDateLabel: '最終改定日',
    updatedDate: '2026年12月13日',
    operatorLabel: '運営者',
    operatorName: 'アキウメ（AkiUme）運営事務局',
    operatorNote: '※ 本ポリシーはサービス正式公開に向けた仮表記を含みます。運営体制・法人情報等の変更に応じて随時更新します。',
    sections: [
      {
        heading: '1. 運営者',
        paragraphs: [
          'アキウメ（AkiUme）運営事務局（仮表記）',
        ],
      },
      {
        heading: '2. 取得する情報',
        paragraphs: [
          '当事務局は、本サービスおよび導入相談の受付にあたり、以下の情報を取得することがあります。',
        ],
        bullets: [
          '相談フォームの入力内容（外部フォームサービス経由：お名前、店舗名・屋号、業種、公式LINEの友だち数目安、ご利用中のLINEツール、ご連絡先、ご相談内容等）',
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
