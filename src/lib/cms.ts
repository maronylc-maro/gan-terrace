// microCMS から記事を取得する（ビルド時のみ）。
//
// 取得に失敗したときは、ビルドを失敗させる（記事が消えた状態で公開しないため）。
// 失敗してもサイトは直前の状態のまま残る。
//
// 必要な環境変数（Cloudflare のビルド用変数。ローカルでは .env）
//   MICROCMS_SERVICE_DOMAIN : サービスID（例: gan-terrace）
//   MICROCMS_API_KEY        : APIキー（シークレット）

export const KINDS = ['道案内', 'ブログ', 'お知らせ', '固定ページ'] as const;
export type Kind = (typeof KINDS)[number];

/** 一覧・新着に出す種類（固定ページは URL を知っている人向けで、一覧には出さない） */
export const LISTED_KINDS: Kind[] = ['道案内', 'ブログ', 'お知らせ'];

export interface Article {
  id: string;
  title: string;
  kind: Kind;
  description: string;
  eyecatch?: { url: string; width?: number; height?: number };
  /** 記事本文（HTML）。表示用に整えたもの */
  body: string;
  /** アイキャッチを一覧と共有用だけに使い、詳細ページには出さない（道案内用） */
  hideEyecatch?: boolean;
  /** 公開日（日本時間, YYYY-MM-DD） */
  date: string;
  /** 更新日（日本時間, YYYY-MM-DD） */
  updated: string;
  /** 公開日時・更新日時（ISO形式。構造化データ用） */
  publishedAt: string;
  revisedAt: string;
}

// ===== 取得 =====

const TIMEOUT_MS = 60_000;
const ATTEMPTS = 3;
const LIMIT = 100;

function env(name: string): string {
  const value = (process.env[name] || (import.meta.env as Record<string, string>)[name] || '').trim();
  if (!value) {
    throw new Error(
      `${name} が設定されていません。` +
        'Cloudflare の Settings → ビルド → 変数とシークレット（ローカルでは .env ファイル）に登録してください。',
    );
  }
  return value;
}

async function fetchPage(endpoint: string, offset: number): Promise<{ contents: any[]; totalCount: number }> {
  const domain = env('MICROCMS_SERVICE_DOMAIN');
  const key = env('MICROCMS_API_KEY');
  const url = `https://${domain}.microcms.io/api/v1/${endpoint}?limit=${LIMIT}&offset=${offset}&orders=-publishedAt`;

  let lastError: unknown;
  for (let i = 1; i <= ATTEMPTS; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'X-MICROCMS-API-KEY': key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`microCMS への接続に失敗しました（HTTP ${res.status}）`);
      return (await res.json()) as { contents: any[]; totalCount: number };
    } catch (err) {
      lastError = err;
      console.warn(`[cms] 取得に失敗（${i}/${ATTEMPTS}回目）: ${err}`);
      if (i < ATTEMPTS) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw new Error(`記事の取得に失敗しました: ${lastError}`);
}

async function fetchAll(endpoint: string): Promise<any[]> {
  const all: any[] = [];
  let offset = 0;
  while (true) {
    const page = await fetchPage(endpoint, offset);
    all.push(...page.contents);
    offset += LIMIT;
    if (offset >= page.totalCount) break;
  }
  return all;
}

// ===== 整形 =====

/** ISO日時 → 日本時間の YYYY-MM-DD */
export function jstDate(iso: string): string {
  return new Date(Date.parse(iso) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 画像URLに、表示サイズなどの指定を付ける（microCMS の画像変換機能） */
export function img(url: string, params: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${params}`;
}

/**
 * 本文HTMLを表示用に整える。
 *  - 見出しを1段下げる（ページの h1 は記事タイトル。本文の見出し1 → h2 ...）
 *  - 画像を軽くする（幅960px・WebP・遅延読み込み）
 *  - 表を横スクロールできるように包む（スマホ対策）。道案内は最初の表を「案内ボックス」にする
 */
function formatBody(html: string, kind: Kind): string {
  let out = html;

  out = out.replace(/<(\/?)h([1-5])(?=[\s>])/g, (_m, slash, n) => `<${slash}h${Number(n) + 1}`);

  out = out.replace(/<img\b([^>]*?)\/?>/g, (_m, attrs: string) => {
    let a = attrs.replace(/src="(https:\/\/images\.microcms-assets\.io\/[^"?]+)"/, 'src="$1?w=960&fm=webp"');
    if (!/\sloading=/.test(a)) a += ' loading="lazy"';
    if (!/\sdecoding=/.test(a)) a += ' decoding="async"';
    return `<img${a}>`;
  });

  let tableCount = 0;
  out = out.replace(/<table\b[^>]*>[\s\S]*?<\/table>/g, (table) => {
    tableCount++;
    const cls = kind === '道案内' && tableCount === 1 ? 'table-scroll route-summary' : 'table-scroll';
    return `<div class="${cls}">${table}</div>`;
  });

  return out;
}

function toArticle(raw: any): Article {
  const kindRaw = Array.isArray(raw.kind) ? raw.kind[0] : raw.kind;
  const kind: Kind = (KINDS as readonly string[]).includes(kindRaw) ? kindRaw : 'ブログ';
  const publishedAt = raw.publishedAt || raw.createdAt;
  const revisedAt = raw.revisedAt || raw.updatedAt || publishedAt;

  return {
    id: String(raw.id),
    title: String(raw.title ?? '').trim(),
    kind,
    description: String(raw.description ?? '').trim(),
    eyecatch: raw.eyecatch?.url ? raw.eyecatch : undefined,
    body: formatBody(String(raw.body ?? ''), kind),
    date: jstDate(publishedAt),
    updated: jstDate(revisedAt),
    publishedAt,
    revisedAt,
  };
}

// ===== 道案内（API「guides」） =====
// 写真と一言の入力から、記事と同じ形のページを組み立てる

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toGuide(raw: any): Article {
  const facility = String(raw.facility ?? '').trim();
  const station = String(raw.station ?? '').trim();
  const address = String(raw.address ?? '').trim();
  const walk = raw.minutes ? `徒歩約${raw.minutes}分` : '';
  const steps: any[] = Array.isArray(raw.steps) ? raw.steps : [];
  const publishedAt = raw.publishedAt || raw.createdAt;
  const revisedAt = raw.revisedAt || raw.updatedAt || publishedAt;

  const items = steps.map((step, i) => {
    const text = String(step.text ?? '').trim();
    const alt = escapeHtml(`${facility}への道順${i + 1} ${text}`.trim());
    const photo = step.photo?.url
      ? `<img src="${img(step.photo.url, 'w=960&fm=webp')}" alt="${alt}" width="${step.photo.width}" height="${step.photo.height}" loading="lazy" decoding="async">`
      : '';
    return `<li><p>${escapeHtml(text).replace(/\r?\n/g, '<br>')}</p>${photo}</li>`;
  });

  const mapUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${facility} ${address}`.trim())}`;
  const info = [
    ['最寄り駅・出口', station],
    ['徒歩', walk.replace('徒歩', '')],
    ['住所', address],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `<tr><th>${label}</th><td>${escapeHtml(value)}</td></tr>`)
    .join('');

  const body = [
    `<div class="table-scroll route-summary"><table><tbody>${info}</tbody></table></div>`,
    `<p><a class="btn-outline route-button" href="${mapUrl}" target="_blank" rel="noopener">Googleマップで経路を見る</a></p>`,
    `<h2>道順</h2>`,
    `<ol class="route-steps">${items.join('')}</ol>`,
  ].join('');

  // 一覧と共有用の画像は、最後の写真（目的地）を使う
  const lastPhoto = [...steps].reverse().find((s) => s.photo?.url)?.photo;

  return {
    id: String(raw.id),
    title: walk ? `${facility}への行き方（${station}から${walk}）` : `${facility}への行き方（${station}から）`,
    kind: '道案内',
    description: `${station}から${facility}までの道順を、写真付きで案内します。${walk ? `${walk}です。` : ''}`,
    eyecatch: lastPhoto,
    hideEyecatch: true,
    body,
    date: jstDate(publishedAt),
    updated: jstDate(revisedAt),
    publishedAt,
    revisedAt,
  };
}

const [articleRaws, guideRaws] = await Promise.all([fetchAll('articles'), fetchAll('guides')]);

/** 公開日の新しい順 */
export const articles: Article[] = [...articleRaws.map(toArticle), ...guideRaws.map(toGuide)].sort(
  (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt),
);

console.log(`[cms] articles ${articles.length}`);
