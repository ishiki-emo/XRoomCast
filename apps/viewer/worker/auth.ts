/**
 * Worker側の認可。**「誰が何をしてよいか」を決める唯一の場所。**
 *
 * 独自の会員認証(IdPのJWT検証、セッションCookie、自前のユーザーDB等)を載せる
 * 場合は、このファイルの `authorize()` だけを差し替えれば足りるようにしてある。
 * ルーティングやSFUの中継処理(index.ts)には秘密の比較を一切残していない。
 *
 * 既定の実装は「URLに載せた鍵を照合する」方式:
 * - 配信者 : BROADCAST_KEY(全ルーム共通のマスターキー)または
 *            HMAC(ROOM_SECRET, "broadcast:<ルーム>")
 * - 視聴者 : 既定は無条件で許可(匿名視聴)。REQUIRE_VIEWER_TOKEN='1' のときだけ
 *            WATCH_KEY または HMAC(ROOM_SECRET, "watch:<ルーム>")を要求する
 * - ブリッジ: BRIDGE_TOKEN(配信者キーでも代替できる)
 * - VRM配信 : VRM_TOKEN
 * - 運営者 : Cloudflare Access のログイン(ACCESS_TEAM_DOMAIN + ACCESS_AUD。推奨)または
 *            ADMIN_KEY(管理画面 /admin/<キー>)。配信者キーでは代替できない。どちらも未設定なら管理画面は使えない
 *
 * クライアント側の対になる差し替え点は src/auth.ts の `createAuth()`。
 */

import { verifyAccess, type AccessEnv } from './access';

/** 認可に関わる環境変数だけを切り出したもの(index.ts の Env はこれを継承する) */
export interface AuthEnv extends AccessEnv {
  /** R2のVRM配信の照合トークン */
  VRM_TOKEN?: string;
  /** ブリッジのパブリッシャー登録用 */
  BRIDGE_TOKEN?: string;
  /** 視聴用の短縮パス /watch/<キー> の照合キー。既定ルーム専用の旧方式 */
  WATCH_KEY?: string;
  /** 配信者コンソール /broadcast/<キー> の照合キー。全ルームのマスターキーも兼ねる */
  BROADCAST_KEY?: string;
  /**
   * ルームごとの視聴/配信トークンを導出するマスターシークレット。
   * これを設定すると /watch/<ルーム>/<トークン> 形式で無制限にルームを作れる
   * (トークンの計算にルーム一覧は要らない)。ルームを使えるのは管理画面で開設したものだけで、
   * URLも管理画面に出る(scripts/roomLink.mjs は世代0のURLを計算する)
   */
  ROOM_SECRET?: string;
  /**
   * '1' で視聴にもトークンを要求する。
   * 既定(未設定)はルーム名を知っていれば誰でも視聴できる匿名視聴
   */
  REQUIRE_VIEWER_TOKEN?: string;
  /**
   * 運営者の管理画面(/admin/<キー>)の照合キー。配信者キーとは別に持つので、
   * 配信者URLを渡しても管理画面(コメント機能の許可・全ルームのファイル削除)には入れない。
   * Cloudflare Access を設定したら、URLに鍵を載せないため消してよい(予備の入り口)
   */
  ADMIN_KEY?: string;
}

/**
 * 認可を求める操作の種別。
 * - viewer     : 視聴(ポーズ・音声の購読、同接・コメント)
 * - voice      : 視聴者の声の送出(届け先は配信者だけ)。既定は視聴と同じ条件。
 *                ルーム設定(全員/受け付けない)と入室の確認は呼び出し側が別に行う
 * - broadcaster: 配信の操作(トラック公開、アバターの切り替え・アップロード、公開範囲)
 * - publisher  : パブリッシャーのセッション登録(ブリッジまたは配信者)
 * - vrm        : R2のVRM本体の取得
 * - admin      : 運営者の管理画面(全ルームの一覧・ファイル削除・コメント機能の許可)
 */
export type AuthScope = 'viewer' | 'voice' | 'broadcaster' | 'publisher' | 'vrm' | 'admin';

export interface AuthResult {
  ok: boolean;
  /**
   * 利用者の識別子。既定の鍵方式は「鍵を持っているか」しか見ないので常に undefined。
   * 独自の会員認証を入れた場合はここに利用者IDを載せると、Presence Durable Object
   * まで届く(接続ごとのattachmentに入る)ので、コメントや視聴ログを
   * アカウントに紐づけられる
   */
  userId?: string;
  /** 断った理由(管理画面のAccessで、トークンが届いていたのに通らなかったとき) */
  reason?: string;
}

const OK: AuthResult = { ok: true };
const DENIED: AuthResult = { ok: false };

const TOKEN_LENGTH = 22;
const textEncoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * ルームトークンの導出: HMAC-SHA256(ROOM_SECRET, "<用途>:<ルーム>")。
 * ルーム一覧をサーバーに保存せずに、ルームごとに異なる鍵を配れる。
 * 閉鎖したルームを再開設すると世代(generation)が上がり、"<用途>:<ルーム>#<世代>" から導出する
 * (閉鎖前のURLを無効にするため)。世代0は従来どおりなので既存のURLは変わらない
 */
async function roomToken(
  secret: string,
  scope: 'watch' | 'broadcast',
  room: string,
  generation = 0,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = generation > 0 ? `${scope}:${room}#${generation}` : `${scope}:${room}`;
  const signature = await crypto.subtle.sign('HMAC', key, textEncoder.encode(message));
  return base64url(new Uint8Array(signature)).slice(0, TOKEN_LENGTH);
}

/** 秘密の比較は文字列長・内容ともに早期リターンしない */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function matchesRoomToken(
  env: AuthEnv,
  scope: 'watch' | 'broadcast',
  room: string,
  candidate: string,
  generation = 0,
): Promise<boolean> {
  if (!env.ROOM_SECRET || !candidate) return false;
  return timingSafeEqual(await roomToken(env.ROOM_SECRET, scope, room, generation), candidate);
}

/**
 * リクエストから資格情報を取り出す。
 * ヘッダを優先し、無ければクエリを見る。**クエリを受けるのは必須**で、
 * ブラウザのWebSocket(presence)とsendBeaconは `Authorization` を付けられないため。
 * クエリ名は用途ごとに分けてある(key=配信者 / wt=視聴 / k=VRM)
 */
function readCredential(request: Request, url: URL, queryNames: string[]): string {
  const header = request.headers.get('Authorization') ?? '';
  if (header.startsWith('Bearer ')) return header.slice('Bearer '.length);
  for (const name of queryNames) {
    const value = url.searchParams.get(name);
    if (value) return value;
  }
  return '';
}

async function isBroadcaster(
  env: AuthEnv,
  request: Request,
  url: URL,
  room: string,
  generation = 0,
): Promise<boolean> {
  const candidate = readCredential(request, url, ['key']);
  if (!candidate) return false;
  if (env.BROADCAST_KEY && timingSafeEqual(env.BROADCAST_KEY, candidate)) return true;
  return matchesRoomToken(env, 'broadcast', room, candidate, generation);
}

/**
 * 認可の判定。差し替えるならこの関数。
 * `request` と `room` が渡るので、Cookieの検証でもJWTの検証でも判断材料は足りる。
 */
export async function authorize(
  env: AuthEnv,
  request: Request,
  url: URL,
  ctx: {
    scope: AuthScope;
    room: string;
    /**
     * 視聴にトークンを要求するか。ルームごとの設定で実行時に切り替えるため、
     * 呼び出し側が解決して渡す。省略時は REQUIRE_VIEWER_TOKEN を既定として使う
     * (設定を持たない従来のルームはこちらに落ちる)
     */
    requireViewerToken?: boolean;
    /** ルームのURLの世代(台帳から呼び出し側が解決して渡す。省略時は0) */
    generation?: number;
  },
): Promise<AuthResult> {
  const { scope, room } = ctx;
  const generation = ctx.generation ?? 0;

  if (scope === 'vrm') {
    // トークン未設定時は配信自体を無効にする(安全側)
    if (!env.VRM_TOKEN) return DENIED;
    const candidate = readCredential(request, url, ['k']);
    return timingSafeEqual(env.VRM_TOKEN, candidate) ? OK : DENIED;
  }

  if (scope === 'admin') {
    // Cloudflare Access のログインを優先する。利用者IDはログインしたメールアドレス
    const access = await verifyAccess(env, request);
    if ('email' in access) return { ok: true, userId: access.email || undefined };
    // 予備の入り口。未設定なら使えない(安全側)。配信者キーでは代替できない
    const keyMatches =
      Boolean(env.ADMIN_KEY) &&
      timingSafeEqual(env.ADMIN_KEY!, readCredential(request, url, ['key']));
    if (keyMatches) return OK;
    return access.failure ? { ok: false, reason: access.failure } : DENIED;
  }

  if (scope === 'publisher') {
    const header = request.headers.get('Authorization') ?? '';
    if (env.BRIDGE_TOKEN && header === `Bearer ${env.BRIDGE_TOKEN}`) return OK;
    return (await isBroadcaster(env, request, url, room, generation)) ? OK : DENIED;
  }

  if (scope === 'broadcaster') {
    return (await isBroadcaster(env, request, url, room, generation)) ? OK : DENIED;
  }

  // scope === 'viewer' | 'voice'
  // 声は「見られる人なら話せる」を既定にしている。会員だけに話させる等はここで分ける
  const requireToken = ctx.requireViewerToken ?? env.REQUIRE_VIEWER_TOKEN === '1';
  if (!requireToken) return OK; // 匿名視聴
  // 配信者は当然視聴もできる(配信者コンソールのプレビューがこの経路を通る)
  if (await isBroadcaster(env, request, url, room, generation)) return OK;
  const candidate = readCredential(request, url, ['wt']);
  if (!candidate) return DENIED;
  if (env.WATCH_KEY && timingSafeEqual(env.WATCH_KEY, candidate)) return OK;
  return (await matchesRoomToken(env, 'watch', room, candidate, generation)) ? OK : DENIED;
}

/**
 * 入室証。**「同時に見られる人数」の判定は入室のときに済んでいる**という事実を、
 * あとから来るSFUのリクエストへ持ち回るためのもの。
 *
 * これが無いと、上限1のルームで1人目が入室した瞬間にそのルームは満員になり、
 * **入室した本人がSFUを断られる**(自分で自分を締め出す)。かといって満員でも
 * SFUを通すと、入室を断られた人が直接購読できてしまい課金の歯止めにならない。
 * 「入室を許された人か」を判定できる必要がある。
 *
 * 形式は `<失効時刻>.<HMAC>`。サーバーは状態を持たない
 */
const ADMISSION_TTL_MS = 12 * 60 * 60 * 1000;

async function admissionSignature(
  secret: string,
  room: string,
  expiresAt: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    textEncoder.encode(`admit:${room}:${expiresAt}`),
  );
  return base64url(new Uint8Array(signature)).slice(0, TOKEN_LENGTH);
}

/** 入室を許した時点で発行する。ROOM_SECRETが無ければ発行しない(従来どおり) */
export async function issueAdmission(
  env: AuthEnv,
  room: string,
  now = Date.now(),
): Promise<string | null> {
  if (!env.ROOM_SECRET) return null;
  const expiresAt = now + ADMISSION_TTL_MS;
  return `${expiresAt}.${await admissionSignature(env.ROOM_SECRET, room, expiresAt)}`;
}

export async function verifyAdmission(
  env: AuthEnv,
  room: string,
  token: string | null,
  now = Date.now(),
): Promise<boolean> {
  if (!env.ROOM_SECRET || !token) return false;
  const [rawExpiry, signature] = token.split('.');
  const expiresAt = Number(rawExpiry);
  if (!Number.isFinite(expiresAt) || expiresAt < now || !signature) return false;
  return timingSafeEqual(await admissionSignature(env.ROOM_SECRET, room, expiresAt), signature);
}

/**
 * そのルームの視聴URL(パス部分)を組み立てる。
 * 配信者コンソールで「ここから見られます」と案内するために使う。
 * **視聴トークンは配信トークンとは別の導出**なので、配信者が自分の鍵から
 * 計算することはできず、サーバーが渡す必要がある
 */
export function watchPathFor(
  env: AuthEnv,
  room: string,
  defaultRoom: string,
  generation = 0,
): Promise<string | null> {
  if (env.ROOM_SECRET) {
    return roomToken(env.ROOM_SECRET, 'watch', room, generation).then(
      (token) => `/watch/${encodeURIComponent(room)}/${encodeURIComponent(token)}`,
    );
  }
  // 旧方式(既定ルーム専用)
  if (env.WATCH_KEY && room === defaultRoom) {
    return Promise.resolve(`/watch/${encodeURIComponent(env.WATCH_KEY)}`);
  }
  return Promise.resolve(null);
}

/**
 * そのルームの配信者URL(パス部分)。管理画面でルームを開設した運営者へ案内するために使う。
 * ROOM_SECRET が無ければ作れない(既定ルームは BROADCAST_KEY の旧形式で開ける)
 */
export async function broadcastPathFor(
  env: AuthEnv,
  room: string,
  generation = 0,
): Promise<string | null> {
  if (!env.ROOM_SECRET) return null;
  const token = await roomToken(env.ROOM_SECRET, 'broadcast', room, generation);
  return `/broadcast/${encodeURIComponent(room)}/${encodeURIComponent(token)}`;
}

/**
 * 短縮URLのルーム解決。
 * - /<用途>/<ルーム>/<トークン>: ROOM_SECRETから導出したトークンと照合する新形式
 * - /<用途>/<キー>: 既定ルーム専用の旧形式(WATCH_KEY / BROADCAST_KEY)
 * 戻り値の key は、リダイレクト先のURLへ引き継いでAPIの認可に使う
 */
export async function resolveShortLink(
  env: AuthEnv,
  scope: 'watch' | 'broadcast',
  pathname: string,
  prefix: string,
  options: {
    defaultRoom: string;
    normalizeRoom: (value: string) => string;
    /** ルームのURLの世代(台帳)。省略時は0 */
    generationOf?: (room: string) => Promise<number>;
  },
): Promise<{ room: string; key: string } | null> {
  let segments: string[];
  try {
    segments = pathname.slice(prefix.length).split('/').map(decodeURIComponent);
  } catch {
    return null; // 不正なパーセントエンコード
  }
  // 末尾スラッシュを許容する
  if (segments.length > 1 && segments[segments.length - 1] === '') segments.pop();

  if (segments.length === 2) {
    const room = segments[0] ?? '';
    const token = segments[1] ?? '';
    // 正規化で名前が変わるルーム(=文字種違反)はトークンが一致しても拒否する
    if (!token || options.normalizeRoom(room) !== room) return null;
    const generation = (await options.generationOf?.(room)) ?? 0;
    return (await matchesRoomToken(env, scope, room, token, generation))
      ? { room, key: token }
      : null;
  }

  if (segments.length === 1) {
    const legacy = scope === 'watch' ? env.WATCH_KEY : env.BROADCAST_KEY;
    const key = segments[0] ?? '';
    if (!legacy || !key || !timingSafeEqual(legacy, key)) return null;
    return { room: options.defaultRoom, key };
  }

  return null;
}
