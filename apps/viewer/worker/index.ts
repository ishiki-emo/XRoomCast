/**
 * ビューアWorker:
 * 1. 静的アセット配信(ビューア本体)
 * 2. R2非公開バケットからのVRM配信(/vrm/<キー>?k=<トークン>)
 * 3. Cloudflare Realtime SFUのプロキシ(/api/sfu/*)
 *    - App Secretはこの Worker のsecretに置き、ブラウザへは出さない
 *    - パブリッシャー(ブリッジ)のセッションIDはKVで共有する。
 *      登録はBRIDGE_TOKENによるBearer認証必須(配信の乗っ取り防止)
 *    - これによりブリッジのトンネル公開が不要になる(共有リンクが固定化)
 * 4. ルーム(同時に複数の配信を成立させる単位)。SFUのパブリッシャー・同接・
 *    コメントはすべてルームごとに分かれる。ルーム名は ?room= で受け取る
 *
 * 「誰が何をしてよいか」の判定はこのファイルには無い。すべて auth.ts の
 * `authorize()` に集約してあるので、独自の会員認証を載せる場合はそちらを差し替える。
 */
import { DurableObject } from 'cloudflare:workers';
import {
  authorize,
  issueAdmission,
  resolveShortLink,
  verifyAdmission,
  watchPathFor,
  type AuthEnv,
  type AuthScope,
} from './auth';
import { commentsAllowed, handleAdminApi } from './admin';
import { DEFAULT_ROOM, ROOM_PATTERN, isOpen, readRoom } from './rooms';
import { MAX_VRM_BYTES, defaultVrmKey, sanitizeVrmName } from './vrmFiles';
import { vacantAvatarSlots } from './seats';

interface Env extends AuthEnv {
  ASSETS: Fetcher;
  VRM_BUCKET: R2Bucket;
  SFU_STATE: KVNamespace;
  PRESENCE: DurableObjectNamespace;
  CF_REALTIME_APP_ID?: string;
  CF_REALTIME_APP_SECRET?: string;
  /**
   * セットアップで決めた既定VRMのR2キー(wrangler.jsoncのvars)。
   * 管理画面で選び直していればそちらが優先される(vrmFiles.ts)
   */
  DEFAULT_VRM_KEY?: string;
}

const API_BASE = 'https://rtc.live.cloudflare.com/v1/apps';
const DATA_CHANNEL_NAME = 'pose';
/**
 * 視聴者の声のトラック名。SFUの購読(tracks/new の remote)はこの接頭辞のトラックを
 * **配信者キーを持つ人にしか許さない**(他の視聴者が聞けないようにする要)。
 * 名前はサーバーが付けるので、視聴者が自分で選ぶことはない
 */
const VIEWER_VOICE_PREFIX = 'vv-';
/**
 * 会場カメラ(管理用PCのWebカメラ)のトラック名。視聴者の声と同じく、
 * 購読は**配信者キーを持つ人にしか許さない**。お客さんの顔が映るので、視聴者には流さない
 */
const VENUE_CAMERA_PREFIX = 'vc-';
/**
 * 会場カメラの生存確認がこの時間途絶えたら止まったとみなす。
 * 管理画面のタブを閉じた・PCが眠ったときに、配信者の画面に止まった映像を残さないため
 */
const CAMERA_FRESH_MS = 2 * 60 * 1000;
/** ブリッジのハートビート(5分間隔)がこの時間途絶えたらパブリッシャー不在とみなす */
const PUBLISHER_FRESH_MS = 15 * 60 * 1000;
/**
 * KVの写し(配信者・音声の一覧)の書き直し間隔。中身(顔ぶれ)が変わらないハートビートでは、
 * この間隔を過ぎるまで書かない。以前はハートビートのたびに書いていて、配信者1人(ポーズ5分・
 * 声4分ごと)で1日約650回になり、KVの無料枠(書き込み1日1,000回)に近づいていた
 */
const KV_REFRESH_MS = 20 * 60 * 1000;
/**
 * KVの写しを読む側の鮮度。写しは最長で「書き直し間隔+ハートビート間隔」古くなるので、それより長く取る。
 * 配信者が居なくなったときは、DOの見回りが失効を検知して写しをすぐ書き直す(こちらは保険)
 */
const KV_FRESH_MS = 45 * 60 * 1000;

// Workerのモジュールexportはハンドラ/Durable Objectクラスのみ許されるため定数はexportしない
// (既定ルーム名とルーム名の規則は、管理画面のAPIと共有するため rooms.ts に置いている)

function normalizeRoom(value: string | null | undefined): string {
  const room = (value ?? '').trim();
  return ROOM_PATTERN.test(room) ? room : DEFAULT_ROOM;
}

/** ルームごとのKVキー(旧デプロイのキーとは別空間になるが、失効待ちで問題ない) */
function publisherKey(room: string): string {
  return `publisher:${room}`;
}

function audioPublisherKey(room: string): string {
  return `audio-publisher:${room}`;
}

/**
 * ステージモデルの上限。**視聴者全員がダウンロードする**ので、VRMより厳しくする
 * (演出のために毎回配るものなので軽さを優先する)
 */
const MAX_STAGE_BYTES = 10 * 1024 * 1024;

/** ルームにアップロードしたVRMのR2キー接頭辞(既定VRMはトップレベルのまま) */
function roomVrmPrefix(room: string): string {
  return `rooms/${room}/`;
}

/** ステージモデルはVRMと混ざらないよう別の接頭辞へ置く */
function roomStagePrefix(room: string): string {
  return `rooms/${room}/stage/`;
}

/** ステージモデル用。中身の検証はしないので拡張子だけで受ける */
function sanitizeStageName(raw: string): string | null {
  const name = sanitizeVrmName(raw.replace(/\.(glb|gltf)$/i, '.vrm'));
  if (!name) return null;
  const original = (raw.split(/[\\/]/).pop() ?? '').trim();
  return /\.(glb|gltf)$/i.test(original) ? original : null;
}

/**
 * R2キーを /vrm/ 配信URLに変換する(パス区切りは保ったままエンコード)。
 * version(R2のetag)を付けると、そのURLは中身が変わらない前提で長くキャッシュできる。
 * 同じ名前で上書き・既定のアバターの差し替えをしても etag が変わるのでURLも変わり、古いものは使われない
 */
function vrmUrlFor(key: string, token: string, version?: string): string {
  const path = key.split('/').map(encodeURIComponent).join('/');
  const v = version ? `&v=${encodeURIComponent(version)}` : '';
  return `/vrm/${path}?k=${encodeURIComponent(token)}${v}`;
}

/** 短縮URLの解決に渡すルーム名の規則(auth.tsは文字種を知らない) */
/** ルームのURLの世代(台帳)。開設していないルームは0(どのみち入口で断る) */
async function roomGeneration(env: Env, room: string): Promise<number> {
  return (await readRoom(env.SFU_STATE, room, DEFAULT_ROOM))?.gen ?? 0;
}

function shortLinkOptions(env: Env) {
  return {
    defaultRoom: DEFAULT_ROOM,
    normalizeRoom,
    generationOf: (room: string) => roomGeneration(env, room),
  };
}

/** ルームを指定して使うAPI。開設していない・閉鎖したルームはここで断る */
function isRoomScopedApi(pathname: string): boolean {
  return (
    pathname === '/api/presence' ||
    pathname === '/api/room-settings' ||
    pathname === '/api/peer-mode' ||
    pathname === '/api/avatar' ||
    pathname === '/api/stage' ||
    pathname.startsWith('/api/sfu/') ||
    pathname.startsWith('/api/vrm/') ||
    pathname.startsWith('/api/stage/')
  );
}

const ROOM_NOT_OPEN = 'このルームは開設されていません(閉鎖されたか、まだ開設されていません)';

/** 閉鎖・未開設のルームの短縮URLを開いたとき */
function roomClosedPage(): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>XRoomCast</title><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#141414;color:#eee;font-family:system-ui,sans-serif"><p>${ROOM_NOT_OPEN}</p></body>`,
    { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

async function cfApi(
  env: Env,
  path: string,
  body: unknown,
  method: 'POST' | 'PUT' = 'POST',
): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}/${env.CF_REALTIME_APP_ID}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.CF_REALTIME_APP_SECRET}`,
      'Content-Type': 'application/json',
    },
    // 空セッション作成はボディ自体を省略する必要がある(空JSONは400になる)
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Cloudflare API ${path} が失敗: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

/** 旧形式(単一配信者)のKVレコード。読み取り互換のためだけに残す */
interface PublisherRecord {
  sessionId: string;
  updatedAt: number;
}

/**
 * 配信者1人ぶんの登録。pid は配信元が自称する固定ID(ブリッジ/HMDごと)で、
 * 再接続してセッションIDが変わっても同じ席(slot)を保つために使う
 */
interface PublisherEntry {
  pid: string;
  slot: number;
  sessionId: string;
  updatedAt: number;
}

interface PublishersRecord {
  publishers: PublisherEntry[];
}

/** 1ルームの配信者数の上限(席は 0..MAX_PUBLISHERS-1) */
const MAX_PUBLISHERS = 8;

/** pid の文字種制限(KV/DOストレージにそのまま入るため) */
const PID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function sanitizePid(value: unknown): string {
  return typeof value === 'string' && PID_PATTERN.test(value) ? value : 'default';
}

/** 旧形式(単一レコード)のKV値も読めるように吸収する */
function parsePublishers(raw: unknown): PublisherEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  const record = raw as Partial<PublishersRecord> & Partial<PublisherRecord>;
  if (Array.isArray(record.publishers)) return record.publishers;
  if (typeof record.sessionId === 'string' && typeof record.updatedAt === 'number') {
    return [{ pid: 'default', slot: 0, sessionId: record.sessionId, updatedAt: record.updatedAt }];
  }
  return [];
}

interface AudioPublisherRecord {
  sessionId: string;
  trackName: string;
  updatedAt: number;
}

/** 席番号つきの音声パブリッシャー(KVの新形式) */
interface AudioEntry extends AudioPublisherRecord {
  slot: number;
}

/** 旧形式(単一レコード)のKV値も読めるように吸収する */
function parseAudios(raw: unknown): AudioEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  const record = raw as { audios?: AudioEntry[] } & Partial<AudioPublisherRecord>;
  if (Array.isArray(record.audios)) return record.audios;
  if (typeof record.sessionId === 'string' && typeof record.updatedAt === 'number') {
    return [
      {
        slot: 0,
        sessionId: record.sessionId,
        trackName: record.trackName ?? 'mic',
        updatedAt: record.updatedAt,
      },
    ];
  }
  return [];
}

/** 生きている音声パブリッシャー一覧(slot昇順) */
async function readAudioPublishers(env: Env, room: string): Promise<AudioEntry[]> {
  const raw = await env.SFU_STATE.get(audioPublisherKey(room), 'json');
  return parseAudios(raw)
    .filter((a) => Date.now() - a.updatedAt <= KV_FRESH_MS)
    .sort((a, b) => a.slot - b.slot);
}

/** 生きている配信者一覧(slot昇順)。ハートビートが途絶えたものは除く */
async function readPublishers(env: Env, room: string): Promise<PublisherEntry[]> {
  const raw = await env.SFU_STATE.get(publisherKey(room), 'json');
  return parsePublishers(raw)
    .filter((p) => Date.now() - p.updatedAt <= KV_FRESH_MS)
    .sort((a, b) => a.slot - b.slot);
}

/**
 * 認可の判定は auth.ts の `authorize()` に委譲する。
 * 利用者IDまで要る場所(presence)だけは `authorize()` を直接呼ぶ
 */
async function allows(
  env: Env,
  request: Request,
  url: URL,
  scope: AuthScope,
  room: string,
): Promise<boolean> {
  const generation = await roomGeneration(env, room);
  return (await authorize(env, request, url, { scope, room, generation })).ok;
}

/**
 * 視聴の認可。ルーム設定(公開/招待制)を見たうえで判定する。
 * 設定はKVの写しから読む(認可のたびにDurable Objectを起こさないため)。
 * 設定が無いルームは REQUIRE_VIEWER_TOKEN の既定に落ちる
 */
async function authorizeViewer(env: Env, request: Request, url: URL, room: string) {
  const guard = await readRoomGuard(env, room);
  return authorize(env, request, url, {
    scope: 'viewer',
    room,
    requireViewerToken: guard.access === undefined ? undefined : guard.access === 'invite',
    generation: await roomGeneration(env, room),
  });
}

/** 視聴できない理由。視聴側はこれを見て表示を出し分け、復帰も待つ */
type Unavailable = 'full' | 'stopped';

const UNAVAILABLE_TEXT: Record<Unavailable, string> = {
  full: '満員です(同時に見られる人数の上限に達しています)',
  stopped: '配信は一時停止中です',
};

/**
 * いま視聴できるか。配信者は対象外(自分の配信を確認できなくなるため)。
 * presenceだけでなくSFUの購読も止めないと、映像と音声は見られたままになり
 * 課金の歯止めにならない
 */
async function viewingBlockedBy(
  env: Env,
  request: Request,
  url: URL,
  room: string,
): Promise<Unavailable | null> {
  const guard = await readRoomGuard(env, room);
  const reason: Unavailable | null = guard.stopped ? 'stopped' : guard.full ? 'full' : null;
  if (!reason) return null;
  // 配信者は自分の配信を確認できる必要がある
  if (await allows(env, request, url, 'broadcaster', room)) return null;
  /**
   * 入室済みの人は満員でも通す。人数の判定は入室のときに済んでいるので、
   * ここで断ると**入室した本人が自分で作った満員に締め出される**。
   * 停止中は配信者の意思なので入室証があっても止める
   */
  if (reason === 'full' && (await verifyAdmission(env, room, url.searchParams.get('adm')))) {
    return null;
  }
  return reason;
}

/**
 * 音声パブリッシャーの登録/解除(bodyのsessionIdがnullなら解除)。席(slot)ごとに持つ。
 * 保存・KVへの写し・視聴者への押し出しはPresence DOが行う
 * (複数配信者の同時登録でKVの読み書きが競合しないよう、書き手をDOに一本化)
 */
async function handleAudioPublisherUpdate(request: Request, env: Env, room: string): Promise<Response> {
  const body = (await request.json()) as {
    sessionId?: string | null;
    trackName?: string;
    slot?: number;
  };
  const slot = typeof body.slot === 'number' && Number.isInteger(body.slot) ? body.slot : 0;
  if (slot < 0 || slot >= MAX_PUBLISHERS) return json(400, { error: 'slotが不正です' });
  const audio: AudioPublisherRecord | null = body.sessionId
    ? {
        sessionId: String(body.sessionId),
        trackName: String(body.trackName ?? 'mic'),
        updatedAt: Date.now(),
      }
    : null;
  const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
  const result = await stub.fetch(
    `https://presence.internal/audio?room=${encodeURIComponent(room)}`,
    { method: 'POST', body: JSON.stringify({ slot, audio }) },
  );
  if (result.status === 423) {
    return json(423, { error: 'この席は管理者が空けたため、しばらく音声を登録できません' });
  }
  if (!result.ok) return json(502, { error: '音声の登録に失敗しました' });
  return json(200, { ok: true, slot, cleared: audio === null });
}

/**
 * 視聴者の声のトラックを公開する。
 *
 * ここへ来るまでに handleSfuApi が視聴の認可と「満員・停止中」(入室証つきなら満員でも可)を
 * 済ませている。ここでは声の認可(auth.ts の 'voice')と、ルーム設定・接続の確認を足す。
 * トラック名はサーバーが付ける(`vv-` で始まり、配信者しか購読できない)。
 * セッションの作成とトラックの公開をまとめて行い、answer を返す(往復を1回に減らす)
 */
async function handleViewerVoicePublish(
  request: Request,
  env: Env,
  url: URL,
  room: string,
): Promise<Response> {
  const guard = await readRoomGuard(env, room);
  const voice = await authorize(env, request, url, {
    scope: 'voice',
    room,
    requireViewerToken: guard.access === undefined ? undefined : guard.access === 'invite',
    generation: await roomGeneration(env, room),
  });
  if (!voice.ok) return json(403, { error: 'forbidden(声を送る権限がありません)' });
  if (!env.CF_REALTIME_APP_ID || !env.CF_REALTIME_APP_SECRET) {
    return json(503, { error: 'SFU未設定(WorkerにCF_REALTIME_*のsecretを設定してください)' });
  }

  const body = (await request.json()) as { sdp?: string; mid?: string };
  if (!body.sdp || typeof body.mid !== 'string') return json(400, { error: 'sdp / mid がありません' });
  // 引換券はクエリで運ぶ(認可の資格情報と同じく、ヘッダを付けられない経路にも揃える)
  const ticket = url.searchParams.get('vt') ?? '';

  const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
  const check = await stub.fetch('https://presence.internal/voice-check', {
    method: 'POST',
    body: JSON.stringify({ ticket }),
  });
  if (!check.ok) {
    const data = (await check.json().catch(() => ({}))) as { error?: string };
    return json(check.status === 404 ? 409 : 403, { error: data.error ?? '声を送れません' });
  }

  const trackName = `${VIEWER_VOICE_PREFIX}${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const session = await cfApi(env, '/sessions/new', undefined);
  const sessionId = String(session.sessionId);
  const result = await cfApi(env, `/sessions/${sessionId}/tracks/new`, {
    sessionDescription: { type: 'offer', sdp: String(body.sdp) },
    tracks: [{ location: 'local', mid: body.mid, trackName }],
  });
  const answer = result.sessionDescription as { sdp?: string } | undefined;
  if (!answer?.sdp) return json(502, { error: 'SFUからanswerが返りませんでした' });

  const registered = await stub.fetch('https://presence.internal/voice-register', {
    method: 'POST',
    body: JSON.stringify({ ticket, sessionId, trackName }),
  });
  // 公開の途中で退室した(接続が切れた)。配信者には知らされないので鳴ることはない
  if (!registered.ok) return json(409, { error: '接続が切れました(ページを開き直してください)' });
  return json(200, { sessionId, trackName, sdp: answer.sdp });
}

/** 会場カメラ(管理画面から送る)。保存はPresence DO、配信者にだけ知らせる */
interface VenueCameraRecord {
  sessionId: string;
  trackName: string;
  updatedAt: number;
}

/**
 * 会場カメラの公開・生存確認・停止。管理画面(管理者の認可)からだけ呼べる。
 *
 * - POST /api/sfu/camera/publish?room=   : 映像トラックを公開し、そのルームの配信者へ知らせる
 * - POST /api/sfu/camera/heartbeat?room= : 公開中であることを伝える(途絶えたら止まったとみなす)
 * - POST /api/sfu/camera/stop?room=      : 止める
 *
 * 映像だけで、音声は載せない(会話の声はお客さんのQuestのマイクから届く)
 */
async function handleVenueCameraApi(
  request: Request,
  env: Env,
  url: URL,
  room: string,
): Promise<Response> {
  const admin = await authorize(env, request, url, { scope: 'admin', room: '' });
  if (!admin.ok) return json(403, { error: 'forbidden(会場カメラは管理画面からだけ送れます)' });
  // Accessのログインは Cookie でも通るので、よそのサイトから送らせる書き込み(CSRF)を断る
  if (request.headers.get('Origin') !== url.origin) {
    return json(403, { error: 'forbidden(別のサイトからの操作です)' });
  }
  const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));

  if (url.pathname === '/api/sfu/camera/stop') {
    await stub.fetch(`https://presence.internal/camera?room=${encodeURIComponent(room)}`, {
      method: 'POST',
      body: JSON.stringify({ camera: null }),
    });
    return json(200, { ok: true });
  }

  if (url.pathname === '/api/sfu/camera/heartbeat') {
    const body = (await request.json()) as { sessionId?: string };
    const res = await stub.fetch(
      `https://presence.internal/camera-heartbeat?room=${encodeURIComponent(room)}`,
      { method: 'POST', body: JSON.stringify({ sessionId: String(body.sessionId ?? '') }) },
    );
    // 404: 失効した・別の管理画面が送り直した。送る側は公開し直す
    if (!res.ok) return json(404, { error: '会場カメラの登録が見つかりません' });
    return json(200, { ok: true });
  }

  // publish
  if (!isOpen(await readRoom(env.SFU_STATE, room, DEFAULT_ROOM))) {
    return json(409, { error: `ルーム「${room}」は開設されていません` });
  }
  if (!env.CF_REALTIME_APP_ID || !env.CF_REALTIME_APP_SECRET) {
    return json(503, { error: 'SFU未設定(WorkerにCF_REALTIME_*のsecretを設定してください)' });
  }
  const body = (await request.json()) as { sdp?: string; mid?: string };
  if (!body.sdp || typeof body.mid !== 'string') return json(400, { error: 'sdp / mid がありません' });
  const trackName = `${VENUE_CAMERA_PREFIX}${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const session = await cfApi(env, '/sessions/new', undefined);
  const sessionId = String(session.sessionId);
  const result = await cfApi(env, `/sessions/${sessionId}/tracks/new`, {
    sessionDescription: { type: 'offer', sdp: String(body.sdp) },
    tracks: [{ location: 'local', mid: body.mid, trackName }],
  });
  const answer = result.sessionDescription as { sdp?: string } | undefined;
  if (!answer?.sdp) return json(502, { error: 'SFUからanswerが返りませんでした' });
  await stub.fetch(`https://presence.internal/camera?room=${encodeURIComponent(room)}`, {
    method: 'POST',
    body: JSON.stringify({ camera: { sessionId, trackName } }),
  });
  return json(200, { sessionId, trackName, sdp: answer.sdp });
}

async function handleSfuApi(request: Request, env: Env, url: URL): Promise<Response> {
  const sfuConfigured = Boolean(env.CF_REALTIME_APP_ID && env.CF_REALTIME_APP_SECRET);
  const room = normalizeRoom(url.searchParams.get('room'));

  /**
   * パブリッシャー登録系はブリッジトークン/配信者キーで別途認可するため除外し、
   * それ以外(＝視聴側が叩く経路)は視聴認可を通す。
   * presenceだけ塞いでもここが空いていればモーションと音声は取れてしまう
   */
  const publisherEndpoint =
    url.pathname === '/api/sfu/publisher' ||
    url.pathname === '/api/sfu/audio-publisher' ||
    url.pathname === '/api/sfu/audio-publisher-beacon' ||
    // 会場カメラは管理者の認可を自分で行う(管理者は視聴トークンを持たないことがある)
    url.pathname.startsWith('/api/sfu/camera/');
  const statusEndpoint = url.pathname === '/api/sfu/status';
  if (!publisherEndpoint) {
    if (!(await authorizeViewer(env, request, url, room)).ok) {
      return json(403, { error: 'forbidden(視聴トークンが必要です)' });
    }
    /**
     * 状態APIだけは満員でも停止中でも答える。**理由を知り、復帰を待つための
     * 唯一の窓口**なので、ここを塞ぐと視聴側は何も分からないまま
     * 重いセッション作成を再試行し続けることになる(KV読みだけなので安い)
     */
    if (!statusEndpoint) {
      const blocked = await viewingBlockedBy(env, request, url, room);
      if (blocked) return json(503, { error: UNAVAILABLE_TEXT[blocked] });
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/sfu/status') {
    const audios = await readAudioPublishers(env, room);
    const audio = audios.find((a) => a.slot === 0) ?? null;
    const publishers = await readPublishers(env, room);
    const blocked = await viewingBlockedBy(env, request, url, room);
    return json(200, {
      enabled: sfuConfigured,
      room,
      /** 満員・停止中の理由。視聴側はこれを見て表示を出し分け、解除を待つ */
      unavailable: blocked,
      publisherReady: publishers.length > 0,
      /**
       * 視聴側が「配信元が変わったか」を判定するために返す。
       * これが無いと、モーションが来ないだけの状態と配信元の再起動を区別できず、
       * セッションを作り直し続けることになる(Cloudflare APIへの発信が跳ね上がる)。
       * 購読には元々このIDが使われるので、視聴者に対して新たな権限にはならない。
       * 単数形は旧クライアント互換(先頭=slot最小の配信者)
       */
      publisherSessionId: publishers[0]?.sessionId ?? null,
      publishers: publishers.map((p) => ({ slot: p.slot, sessionId: p.sessionId })),
      /** 単数形は旧クライアント互換(席0の音声) */
      audio: audio ? { sessionId: audio.sessionId, trackName: audio.trackName } : null,
      audios: audios.map((a) => ({ slot: a.slot, sessionId: a.sessionId, trackName: a.trackName })),
    });
  }

  // 音声パブリッシャーの登録/解除(配信者コンソールから。要配信者キー)
  if (
    request.method === 'POST' &&
    (url.pathname === '/api/sfu/audio-publisher' || url.pathname === '/api/sfu/audio-publisher-beacon')
  ) {
    if (!(await allows(env, request, url, 'broadcaster', room))) return json(403, { error: 'forbidden' });
    return handleAudioPublisherUpdate(request, env, room);
  }

  /**
   * DataChannelの作成。
   * location:'local' はポーズの配信そのものなので配信者キーが要る
   * (HMDから直接配信する場合にブラウザから使う)。
   * location:'remote' は視聴側の購読なので誰でも可
   */
  if (request.method === 'POST' && url.pathname === '/api/sfu/datachannels/new') {
    const body = (await request.json()) as {
      sessionId?: string;
      dataChannels?: { location?: string; dataChannelName?: string; sessionId?: string }[];
    };
    if (!body.sessionId || !Array.isArray(body.dataChannels)) {
      return json(400, { error: 'sessionId / dataChannels がありません' });
    }
    const publishesLocal = body.dataChannels.some((c) => c.location === 'local');
    if (publishesLocal && !(await allows(env, request, url, 'broadcaster', room))) {
      return json(403, { error: 'forbidden(配信には配信者キーが必要です)' });
    }
    const result = await cfApi(env, `/sessions/${String(body.sessionId)}/datachannels/new`, {
      dataChannels: body.dataChannels,
    });
    return json(200, result);
  }

  // 配信者コンソールが「自分のpidの席」を引くための一覧(要配信者キー)。
  // pid を含むため視聴者には出さない
  if (request.method === 'GET' && url.pathname === '/api/sfu/publisher') {
    if (!(await allows(env, request, url, 'broadcaster', room))) {
      return json(403, { error: 'forbidden' });
    }
    const publishers = await readPublishers(env, room);
    return json(200, {
      room,
      publishers: publishers.map((p) => ({ pid: p.pid, slot: p.slot })),
    });
  }

  // パブリッシャーのセッションID登録。ブリッジ(BRIDGE_TOKEN)か配信者(BROADCAST_KEY)。
  // 席(slot)の割り当ては競合しないようDurable Objectで行う(単一スレッド)
  if (request.method === 'POST' && url.pathname === '/api/sfu/publisher') {
    if (!(await allows(env, request, url, 'publisher', room))) {
      return json(403, { error: 'forbidden' });
    }
    const body = (await request.json()) as { sessionId?: string | null; pid?: string };
    // sessionId: null は明示的な退席(席のアバター・音声も片付く)。未指定は従来どおりエラー
    if (body.sessionId === undefined || body.sessionId === '') {
      return json(400, { error: 'sessionIdがありません' });
    }
    const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
    const result = await stub.fetch(
      `https://presence.internal/publisher?room=${encodeURIComponent(room)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          pid: sanitizePid(body.pid),
          sessionId: body.sessionId === null ? null : String(body.sessionId),
        }),
      },
    );
    if (result.status === 423) {
      const { until } = (await result.json().catch(() => ({}))) as { until?: number };
      const minutes = Math.max(1, Math.ceil(((until ?? Date.now()) - Date.now()) / 60000));
      return json(423, {
        error: `管理者がこの配信者名(${sanitizePid(body.pid)})を退室させました。あと${minutes}分ほどは同じ名前で配信できません`,
        until,
      });
    }
    if (!result.ok) {
      return json(result.status === 507 ? 507 : 502, {
        error:
          result.status === 507
            ? `配信枠が満員です(1ルーム${MAX_PUBLISHERS}人まで)`
            : '配信者の登録に失敗しました',
      });
    }
    return json(200, { ok: true, room, ...((await result.json()) as object) });
  }

  if (!sfuConfigured) {
    return json(503, { error: 'SFU未設定(WorkerにCF_REALTIME_*のsecretを設定してください)' });
  }

  if (request.method === 'POST' && url.pathname === '/api/sfu/sessions/new') {
    // sdpなし(空セッション作成→後からtracks/newでSDP交換)にも対応する
    const body = (await request.json()) as { sdp?: string };
    const session = await cfApi(
      env,
      '/sessions/new',
      body.sdp ? { sessionDescription: { type: 'offer', sdp: String(body.sdp) } } : undefined,
    );
    const desc = session.sessionDescription as { sdp: string } | undefined;
    return json(200, { sessionId: session.sessionId, sdp: desc?.sdp ?? null });
  }

  // 会場カメラ(管理画面から。届け先は配信者だけ)
  if (request.method === 'POST' && url.pathname.startsWith('/api/sfu/camera/')) {
    return handleVenueCameraApi(request, env, url, room);
  }

  // 視聴者の声の公開(押している間だけ話す。届け先は配信者だけ)
  if (request.method === 'POST' && url.pathname === '/api/sfu/voice/publish') {
    return handleViewerVoicePublish(request, env, url, room);
  }

  // トラックの公開(local)/購読(remote)。localの公開はBROADCAST_KEY必須
  if (request.method === 'POST' && url.pathname === '/api/sfu/tracks/new') {
    const body = (await request.json()) as {
      sessionId?: string;
      sessionDescription?: { type: string; sdp: string };
      tracks?: { location?: string; trackName?: string }[];
    };
    if (!body.sessionId || !Array.isArray(body.tracks)) {
      return json(400, { error: 'sessionId / tracks がありません' });
    }
    const publishesLocal = body.tracks.some((t) => t.location === 'local');
    if (publishesLocal && !(await allows(env, request, url, 'broadcaster', room))) {
      return json(403, { error: 'forbidden(トラック公開には配信者キーが必要です)' });
    }
    /**
     * 視聴者の声を聞けるのは配信者だけ。**他の視聴者が購読できないことの要はここ。**
     * セッションIDとトラック名は配信者にしか知らせていないが、それに頼らず名前で塞ぐ
     */
    const listensToViewer = body.tracks.some(
      (t) => typeof t.trackName === 'string' && t.trackName.startsWith(VIEWER_VOICE_PREFIX),
    );
    if (listensToViewer && !(await allows(env, request, url, 'broadcaster', room))) {
      return json(403, { error: 'forbidden(視聴者の声は配信者だけが聞けます)' });
    }
    // 会場カメラも同じ。お客さんの顔が映るので、配信者キーが無ければ見られない
    const watchesVenue = body.tracks.some(
      (t) => typeof t.trackName === 'string' && t.trackName.startsWith(VENUE_CAMERA_PREFIX),
    );
    if (watchesVenue && !(await allows(env, request, url, 'broadcaster', room))) {
      return json(403, { error: 'forbidden(会場カメラは配信者だけが見られます)' });
    }
    const payload: Record<string, unknown> = { tracks: body.tracks };
    if (body.sessionDescription) payload.sessionDescription = body.sessionDescription;
    const result = await cfApi(env, `/sessions/${String(body.sessionId)}/tracks/new`, payload);
    return json(200, result);
  }

  // 再ネゴシエーション(リモートトラック購読時にサーバーからのofferへ答える)
  if (request.method === 'POST' && url.pathname === '/api/sfu/renegotiate') {
    const body = (await request.json()) as { sessionId?: string; sdp?: string };
    if (!body.sessionId || !body.sdp) return json(400, { error: 'sessionId / sdp がありません' });
    const result = await cfApi(
      env,
      `/sessions/${String(body.sessionId)}/renegotiate`,
      { sessionDescription: { type: 'answer', sdp: String(body.sdp) } },
      'PUT',
    );
    return json(200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/sfu/subscribe') {
    const publishers = await readPublishers(env, room);
    if (publishers.length === 0) {
      return json(503, {
        error: `パブリッシャーが未登録です(ルーム「${room}」のブリッジが起動しているか確認)`,
      });
    }
    const body = (await request.json()) as { sessionId?: string };
    // 全配信者ぶんのDataChannelを一括で作る(結果は要求順で返る)
    const result = await cfApi(env, `/sessions/${String(body.sessionId)}/datachannels/new`, {
      dataChannels: publishers.map((p) => ({
        location: 'remote',
        sessionId: p.sessionId,
        dataChannelName: DATA_CHANNEL_NAME,
      })),
    });
    const created = result.dataChannels as { id?: number }[];
    const channels = publishers.map((p, i) => ({
      slot: p.slot,
      sessionId: p.sessionId,
      id: created[i]?.id,
    }));
    if (channels.some((c) => c.id === undefined)) {
      return json(502, { error: 'DataChannel IDが取得できませんでした' });
    }
    return json(200, {
      // 単数形のフィールドは旧クライアント互換(先頭=slot最小の配信者)
      id: channels[0]!.id,
      name: DATA_CHANNEL_NAME,
      publisherSessionId: channels[0]!.sessionId,
      channels,
    });
  }

  return json(404, { error: 'not found' });
}

interface AvatarRecord {
  /** R2キー */
  key: string;
  /** 表示名(ファイル名) */
  name: string;
  /** 視聴ページがそのままロードできるURL(配信トークン入り) */
  url: string;
  ts: number;
}

/**
 * ステージ(アバターの周りの飾り)。アバターと同じく配信者が決め、
 * 接続中の視聴者へ押し出す。PC表示でもAR中でも使う
 */
interface StageRecord {
  /** none: 何も出さない / builtin: 組み込みの装飾 / model: アップロードしたモデル */
  source: 'none' | 'builtin' | 'model';
  /** source==='model' のときのR2キーと配信URL */
  key?: string;
  name?: string;
  url?: string;
  /** PC表示の空と地面の色(#rrggbb)。未指定なら既定色 */
  sky?: string | null;
  ground?: string | null;
  ts: number;
}

/** 色は #rrggbb だけ受ける(そのままCSS/threeへ渡すため) */
function sanitizeColor(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : undefined;
}

/**
 * ルームのVRM管理API(すべて配信者キーが必要)。
 * - POST /api/vrm/upload?room=&name= : R2へアップロード(ボディがVRM本体)
 * - GET  /api/vrm/list?room=         : そのルームにあるVRM一覧
 * - POST /api/vrm/delete?room=&name= : 削除
 */
async function handleVrmApi(request: Request, env: Env, url: URL): Promise<Response> {
  const room = normalizeRoom(url.searchParams.get('room'));
  if (!(await allows(env, request, url, 'broadcaster', room))) {
    return json(403, { error: 'forbidden(配信者キーが必要です)' });
  }
  const prefix = roomVrmPrefix(room);

  if (request.method === 'POST' && url.pathname === '/api/vrm/upload') {
    const name = sanitizeVrmName(url.searchParams.get('name') ?? '');
    if (!name) return json(400, { error: 'ファイル名が不正です(.vrm・100文字以内)' });
    // R2へストリームで渡すには長さが確定している必要がある
    const declared = Number(request.headers.get('Content-Length') ?? '');
    if (!Number.isFinite(declared) || declared <= 0) {
      return json(411, { error: 'Content-Lengthが必要です' });
    }
    if (declared > MAX_VRM_BYTES) {
      const limit = Math.floor(MAX_VRM_BYTES / 1024 / 1024);
      return json(413, { error: `ファイルが大きすぎます(上限 ${limit}MB)` });
    }
    if (!request.body) return json(400, { error: 'ボディがありません' });
    const key = `${prefix}${name}`;
    await env.VRM_BUCKET.put(key, request.body);
    return json(200, { ok: true, key, name, size: declared });
  }

  if (request.method === 'GET' && url.pathname === '/api/vrm/list') {
    const listed = await env.VRM_BUCKET.list({ prefix });
    const items = listed.objects.map((object) => ({
      key: object.key,
      name: object.key.slice(prefix.length),
      size: object.size,
      uploaded: object.uploaded.getTime(),
    }));
    return json(200, { room, items, defaultKey: await defaultVrmKey(env) });
  }

  if (request.method === 'POST' && url.pathname === '/api/vrm/delete') {
    const name = sanitizeVrmName(url.searchParams.get('name') ?? '');
    if (!name) return json(400, { error: 'ファイル名が不正です' });
    await env.VRM_BUCKET.delete(`${prefix}${name}`);
    return json(200, { ok: true });
  }

  return json(404, { error: 'not found' });
}

/**
 * 現在のアバターの切り替え(配信者キー必須)。
 * Presence DOへ渡し、接続中の視聴者全員へ即時ブロードキャストしたうえで
 * 保存する(あとから入室した視聴者にも同じアバターが配られる)。
 */
async function handleAvatarApi(request: Request, env: Env, url: URL): Promise<Response> {
  const room = normalizeRoom(url.searchParams.get('room'));
  if (!(await allows(env, request, url, 'broadcaster', room))) {
    return json(403, { error: 'forbidden(配信者キーが必要です)' });
  }

  // 現在のアバター(配信者コンソールが起動時に読む)
  if (request.method === 'GET') {
    const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
    const current = await stub.fetch('https://presence.internal/avatar');
    return json(200, (await current.json()) as unknown);
  }

  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });

  const body = (await request.json()) as { key?: string | null; slot?: number };
  // 席番号(複数配信者)。省略時は slot 0(=従来の単一配信者)
  const slot =
    typeof body.slot === 'number' && Number.isInteger(body.slot) ? body.slot : 0;
  if (slot < 0 || slot >= MAX_PUBLISHERS) return json(400, { error: 'slotが不正です' });

  // key: null は「席を空ける」(アバターの解除)
  if (body.key === null) {
    const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
    const result = await stub.fetch('https://presence.internal/avatar-clear', {
      method: 'POST',
      body: JSON.stringify({ slot }),
    });
    if (!result.ok) return json(502, { error: 'アバターの解除に失敗しました' });
    return json(200, { ok: true, slot, cleared: true });
  }

  if (!env.VRM_TOKEN) {
    return json(503, { error: 'VRM_TOKEN未設定のため配信URLを組み立てられません' });
  }
  const key = String(body.key ?? '');
  const prefix = roomVrmPrefix(room);
  const localName = key.startsWith(prefix) ? key.slice(prefix.length) : null;
  // 自ルームにアップロードしたVRMか、共有の既定VRMだけを許可する
  const sharedDefault = await defaultVrmKey(env);
  const allowed =
    (localName !== null && sanitizeVrmName(localName) === localName) ||
    (sharedDefault !== null && key === sharedDefault);
  if (!allowed) return json(400, { error: 'このルームでは使えないキーです' });
  const head = await env.VRM_BUCKET.head(key);
  if (!head) {
    return json(404, { error: 'R2にそのVRMがありません' });
  }

  const record: AvatarRecord = {
    key,
    name: key.slice(key.lastIndexOf('/') + 1),
    url: vrmUrlFor(key, env.VRM_TOKEN, head.etag),
    ts: Date.now(),
  };
  const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
  const result = await stub.fetch('https://presence.internal/avatar', {
    method: 'POST',
    body: JSON.stringify({ ...record, slot }),
  });
  if (!result.ok) return json(502, { error: 'アバターの配信に失敗しました' });
  return json(200, { ok: true, slot, ...record });
}

/**
 * ステージのモデル管理(すべて配信者キーが必要)。
 * VRMと同じ流れだが、置き場と拡張子と上限が違う
 * - POST /api/stage/upload?room=&name= : R2へアップロード(ボディがモデル本体)
 * - GET  /api/stage/list?room=         : そのルームのモデル一覧
 * - POST /api/stage/delete?room=&name= : 削除
 */
async function handleStageAssetApi(request: Request, env: Env, url: URL): Promise<Response> {
  const room = normalizeRoom(url.searchParams.get('room'));
  if (!(await allows(env, request, url, 'broadcaster', room))) {
    return json(403, { error: 'forbidden(配信者キーが必要です)' });
  }
  const prefix = roomStagePrefix(room);

  if (request.method === 'POST' && url.pathname === '/api/stage/upload') {
    const name = sanitizeStageName(url.searchParams.get('name') ?? '');
    if (!name) return json(400, { error: 'ファイル名が不正です(.glb / .gltf・100文字以内)' });
    const declared = Number(request.headers.get('Content-Length') ?? '');
    if (!Number.isFinite(declared) || declared <= 0) {
      return json(411, { error: 'Content-Lengthが必要です' });
    }
    if (declared > MAX_STAGE_BYTES) {
      const limit = Math.floor(MAX_STAGE_BYTES / 1024 / 1024);
      return json(413, {
        error: `ファイルが大きすぎます(上限 ${limit}MB。視聴者全員がダウンロードします)`,
      });
    }
    if (!request.body) return json(400, { error: 'ボディがありません' });
    await env.VRM_BUCKET.put(`${prefix}${name}`, request.body);
    return json(200, { ok: true, key: `${prefix}${name}`, name, size: declared });
  }

  if (request.method === 'GET' && url.pathname === '/api/stage/list') {
    const listed = await env.VRM_BUCKET.list({ prefix });
    return json(200, {
      room,
      items: listed.objects.map((object) => ({
        key: object.key,
        name: object.key.slice(prefix.length),
        size: object.size,
        uploaded: object.uploaded.getTime(),
      })),
    });
  }

  if (request.method === 'POST' && url.pathname === '/api/stage/delete') {
    const name = sanitizeStageName(url.searchParams.get('name') ?? '');
    if (!name) return json(400, { error: 'ファイル名が不正です' });
    await env.VRM_BUCKET.delete(`${prefix}${name}`);
    return json(200, { ok: true });
  }

  return json(404, { error: 'not found' });
}

/**
 * 現在のステージの取得/変更(配信者キー必須)。
 * アバターと同じくPresence DOへ渡し、接続中の視聴者へ即座に配る
 */
async function handleStageApi(request: Request, env: Env, url: URL): Promise<Response> {
  const room = normalizeRoom(url.searchParams.get('room'));
  if (!(await allows(env, request, url, 'broadcaster', room))) {
    return json(403, { error: 'forbidden(配信者キーが必要です)' });
  }
  const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));

  if (request.method === 'GET') {
    const current = await stub.fetch('https://presence.internal/stage');
    return json(200, (await current.json()) as unknown);
  }
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });

  const body = (await request.json()) as {
    source?: string;
    key?: string;
    sky?: unknown;
    ground?: unknown;
  };
  const source =
    body.source === 'none' || body.source === 'builtin' || body.source === 'model'
      ? body.source
      : 'builtin';

  const record: StageRecord = { source, ts: Date.now() };
  const sky = sanitizeColor(body.sky);
  if (sky !== undefined) record.sky = sky;
  const ground = sanitizeColor(body.ground);
  if (ground !== undefined) record.ground = ground;

  if (source === 'model') {
    if (!env.VRM_TOKEN) {
      return json(503, { error: 'VRM_TOKEN未設定のため配信URLを組み立てられません' });
    }
    const key = String(body.key ?? '');
    const prefix = roomStagePrefix(room);
    const localName = key.startsWith(prefix) ? key.slice(prefix.length) : null;
    // 自ルームにアップロードしたモデルだけを許可する
    if (localName === null || sanitizeStageName(localName) !== localName) {
      return json(400, { error: 'このルームでは使えないキーです' });
    }
    const head = await env.VRM_BUCKET.head(key);
    if (!head) {
      return json(404, { error: 'R2にそのモデルがありません' });
    }
    record.key = key;
    record.name = localName;
    record.url = vrmUrlFor(key, env.VRM_TOKEN, head.etag);
  }

  const result = await stub.fetch('https://presence.internal/stage', {
    method: 'POST',
    body: JSON.stringify(record),
  });
  if (!result.ok) return json(502, { error: 'ステージの配信に失敗しました' });
  return json(200, { ok: true, stage: record });
}

interface ChatItem {
  text: string;
  ts: number;
}

const CHAT_HISTORY_KEY = 'chat-history';
/**
 * コメントを受け付けるか。**配信者が明示的にオンにしたときだけ true を書く。**
 * 設定本体(SETTINGS_KEY)は人数上限などを変えるたびに全項目ごと保存されるため、
 * そこに残る chat は「選んだ値」と区別できない(既定がオンだった頃の値も混ざる)。
 * 電気通信事業法まわりの配慮で既定をオフにしたので、選んだ事実だけを別に持つ
 */
const CHAT_ENABLED_KEY = 'chat-enabled';
const CHAT_HISTORY_MAX = 50;
const CHAT_TEXT_MAX = 200;
const CHAT_MIN_INTERVAL_MS = 1000;
/** 視聴者の気配(位置)の最短送信間隔。クライアントは最大4Hz送信なので余裕を持たせる(旧版は10Hz) */
const PEER_MIN_INTERVAL_MS = 60;
/** WebSocketで受け付ける1メッセージの上限(位置データでも数百バイト) */
const MESSAGE_MAX_BYTES = 2048;
/** 現在のアバター(接続時に配り、切り替え時にブロードキャストする) */
const AVATAR_KEY = 'avatar';
/** slot 1 以降のアバターは 'avatar:<slot>'。slot 0 は互換のため AVATAR_KEY のまま */
function avatarStorageKey(slot: number): string {
  return slot === 0 ? AVATAR_KEY : `${AVATAR_KEY}:${slot}`;
}
/** 配信者(パブリッシャー)の席割り当て一覧(Durable Object内) */
const PUBLISHERS_KEY = 'publishers';
/** KVへ最後に写した中身の指紋と時刻(書き込みを減らすため、DOのストレージに持つ) */
const KV_SYNC_KEY = 'kvSync';
/** KVへ最後に写した満員・停止の状態(JSON) */
const GUARD_COPY_KEY = 'guardCopy';
/** 運営者のコメント許可(KV)を読み置く時間 */
const COMMENTS_POLICY_CACHE_MS = 60 * 1000;
/** 会場カメラ(管理画面から送られている映像)。配信者にだけ知らせる */
const CAMERA_KEY = 'venueCamera';
/**
 * 管理画面から強制退室させた配信元(pid → 再登録を断る期限と、空けた席)。
 * 期限切れは読むときに捨てる(アラームは要らない)
 */
const KICKED_KEY = 'kicked';
/**
 * 強制退室のあと、同じ名前の再登録を断る時間。
 * 止め忘れたブリッジ(5分ごとのハートビート)がすぐ席を取り直さないよう、それより長くする
 */
const KICK_BLOCK_MS = 10 * 60 * 1000;

interface KickRecord {
  until: number;
  /** 退室させたときに空けた席(登録が無かったときは null) */
  slot: number | null;
}
/** 現在のステージ。アバターと同じ扱い(接続時に配り、変更時に配信する) */
const STAGE_KEY = 'stage';
/**
 * 現在の音声パブリッシャー。アバターと同じく接続時に配り、変化時に配信する。
 * 以前は視聴側が30秒ごとに状態APIを叩いて確認していたが、視聴者×1日2,880回に
 * なるため押し出しに変えた。応答も速くなる(配信者がマイクを入れた瞬間に届く)
 */
const AUDIO_KEY = 'audio';
/** slot 1 以降の音声は 'audio:<slot>'。slot 0 は互換のため AUDIO_KEY のまま */
function audioStorageKey(slot: number): string {
  return slot === 0 ? AUDIO_KEY : `${AUDIO_KEY}:${slot}`;
}
/** ストレージキーから席番号を戻す(音声・アバター共通の規則) */
function slotFromStorageKey(key: string, base: string): number | null {
  const slot = key === base ? 0 : Number(key.slice(base.length + 1));
  return Number.isFinite(slot) ? slot : null;
}
/** 視聴者の気配の公開範囲 */
const PEER_MODE_KEY = 'peer-mode';
/**
 * - all: 視聴者どうしもお互いが見える(少人数のミーティング向け)
 * - broadcaster: 配信者だけに見せる。中継がN×1になるので大人数でも耐えられる
 * - off: 送受信しない
 */
type PeerMode = 'all' | 'broadcaster' | 'off';
const DEFAULT_PEER_MODE: PeerMode = 'all';

/** ルーム設定の保存キー(Durable Object内) */
const SETTINGS_KEY = 'settings';
/**
 * 自分のルーム名(Durable Object内)。
 * idFromName で作ったDOは自分の名前を知れないが、KVへ写しを書くのに要るため、
 * 最初に受け取ったリクエストから覚えておく
 */
const ROOM_NAME_KEY = 'room-name';

/**
 * ルームごとの設定。**公開配信・非公開配信・イベント会場を別物として作らず、
 * ここの切り替えだけで賄う**のが方針(docs/アーキテクチャ.md)。
 * 配信者コンソールから実行時に変更でき、デプロイし直す必要はない。
 */
interface RoomSettings {
  /** public: 誰でも視聴できる / invite: 視聴トークンが要る */
  access: 'public' | 'invite';
  /**
   * 匿名コメントの可否。**既定はオフ**(送るのも見るのも不可)。
   * 運営者が管理画面でコメント機能を許可していて、かつ配信者がオンにしたときだけ true
   */
  chat: boolean;
  /** 運営者がコメント機能を許可しているか(管理画面で決める。配信者は変えられない) */
  commentsAllowed: boolean;
  /** 同時接続の上限(null で無制限)。URLが出回ったときの課金の歯止め */
  capacity: number | null;
  /**
   * 緊急停止。立てると新規の視聴を断り、視聴中のクライアントへも停止を伝える。
   * **既に流れている購読をサーバーから切ることはできない**(視聴者のSFU
   * セッションを追跡していないため)。止まるのは新規の受け入れと、
   * 停止を受け取ったクライアントの自発的な切断
   */
  stopped: boolean;
  /** 視聴者の気配の公開範囲 */
  peerMode: PeerMode;
  /**
   * 視聴者の声(届け先は配信者だけ)。
   * - ptt: 押している間だけ話す(既定。配信向け)
   * - open: 話せばそのまま届く(現地体験向け。視聴者の端末が声を検出したときだけ送る)
   * - off: 受け付けない
   * どちらで話すかは視聴者の端末の振る舞いの違いで、サーバー側の関所は ptt と open で同じ
   * 許可制を足すときは、ここに 'approved' のような値を加え、`voiceAllowed()` で
   * 「許可された接続か」を見るだけで済むようにしてある(送出の窓口はそこ1つ)
   */
  voice: VoiceMode;
}

type VoiceMode = 'ptt' | 'open' | 'off';
const DEFAULT_VOICE_MODE: VoiceMode = 'ptt';

/** 声の設定を読む。'all' は「押して話す」しか無かった頃の値で、ptt と同じ意味 */
function parseVoiceMode(value: unknown): VoiceMode | undefined {
  if (value === 'ptt' || value === 'open' || value === 'off') return value;
  if (value === 'all') return 'ptt';
  return undefined;
}

/** 上限の上限。設定ミスで青天井にならないよう、受け付ける値自体を制限する */
const MAX_CAPACITY = 10000;

function defaultSettings(env: Env): RoomSettings {
  return {
    // 従来の環境変数は「設定を持たないルームの既定値」として残す
    access: env.REQUIRE_VIEWER_TOKEN === '1' ? 'invite' : 'public',
    chat: false,
    commentsAllowed: false,
    capacity: null,
    stopped: false,
    peerMode: DEFAULT_PEER_MODE,
    voice: DEFAULT_VOICE_MODE,
  };
}

/** 受け取った値を検証して設定へ畳み込む(未知のキーと不正な値は無視する) */
function mergeSettings(current: RoomSettings, patch: Record<string, unknown>): RoomSettings {
  const next: RoomSettings = { ...current };
  if (patch.access === 'public' || patch.access === 'invite') next.access = patch.access;
  if (typeof patch.chat === 'boolean') next.chat = patch.chat;
  if (patch.capacity === null) next.capacity = null;
  else if (typeof patch.capacity === 'number' && Number.isFinite(patch.capacity)) {
    next.capacity = Math.max(1, Math.min(MAX_CAPACITY, Math.floor(patch.capacity)));
  }
  if (patch.peerMode === 'all' || patch.peerMode === 'broadcaster' || patch.peerMode === 'off') {
    next.peerMode = patch.peerMode;
  }
  if (typeof patch.stopped === 'boolean') next.stopped = patch.stopped;
  const voice = parseVoiceMode(patch.voice);
  if (voice) next.voice = voice;
  return next;
}

/**
 * Worker本体が視聴の認可時に読む、ルーム設定の写し。
 * 認可のたびにDurable Objectを起こすのは高くつくため、KVに写しておく
 * (真の値はDO側。KVは読み取り専用の索引として扱う)
 */
function settingsKey(room: string): string {
  return `settings:${room}`;
}

/** KVに写している内容。認可のたびにDurable Objectを起こさないための索引 */
interface RoomGuard {
  access?: 'public' | 'invite';
  /**
   * 満員かどうか。**課金されるのはSFUのエグレス**なので、presenceだけ塞いでも
   * 歯止めにならない。SFUの購読を止めるにはWorker側で判定する必要があり、
   * その値をDOがここへ写している(切り替わったときだけ書くのでKVの書き込みは増えない)
   */
  full?: boolean;
  /** 緊急停止中か */
  stopped?: boolean;
}

async function readRoomGuard(env: Env, room: string): Promise<RoomGuard> {
  return (await env.SFU_STATE.get<RoomGuard>(settingsKey(room), 'json')) ?? {};
}

/**
 * 接続ごとの記録(WebSocketのattachment。ハイバネーションから復帰しても残る)。
 * id・role・userId はWorker本体が検証済みの値で、クライアントは書き換えられない
 */
interface SocketAttachment {
  id?: string;
  role?: 'broadcaster' | 'viewer';
  userId?: string;
  lastChatAt?: number;
  /**
   * 視聴者の声の引換券。この接続にだけ送る乱数で、声のトラックを公開するAPIへ
   * 添えてもらう。トラックを「どの接続のものか」に結び付けるのに使う
   * (退室したら配信者の一覧から消す・話している表示をその人に出す)
   */
  voiceTicket?: string;
  /** 公開済みの声のトラック。**配信者にだけ**知らせる(他の視聴者には配らない) */
  voice?: { sessionId: string; trackName: string };
  /** いま話しているか(押している間だけ true) */
  talking?: boolean;
}

/** 配信者へ知らせる、視聴者の声1人ぶん */
interface ViewerVoiceEntry {
  id: string;
  sessionId: string;
  trackName: string;
  talking: boolean;
}

/** DOのストレージに保存しているルーム設定(settings() の材料) */
interface StoredSettings {
  /** 配信者がコメントを明示的にオンにしたか(CHAT_ENABLED_KEY) */
  chosen: boolean;
  /** 設定本体(SETTINGS_KEY)。まだ保存されていなければ undefined */
  stored: (RoomSettings & { viewerVoice?: unknown }) | undefined;
  /** 旧方式の気配の公開範囲(PEER_MODE_KEY)。設定本体が無いときだけ読む */
  legacyPeerMode: PeerMode | undefined;
}

/**
 * 同接カウント+匿名コメント用のDurable Object(ルームごとに1インスタンス)。
 * 視聴ページがWebSocketで接続し、
 * - 同接: 開いているソケット数を増減のたびに全員へ配信
 * - コメント: 受信を検証(長さ・1秒レート制限)して全員へ配信。
 *   直近50件はストレージに保存し、接続時に履歴として送る
 * ハイバネーションAPIを使うので接続が張りっぱなしでもアイドルコストはほぼゼロ。
 */
export class Presence extends DurableObject<Env> {
  /** 視聴者の気配メッセージのレート制限(接続ID → 最終受信時刻) */
  private readonly lastPeerAt = new Map<string, number>();
  /**
   * 運営者のコメント許可(KV)の読み置き。settings() は視聴者の気配メッセージ(1人あたり最大で毎秒十数回)
   * のたびに呼ばれるため、毎回KVを読むと読み取りの無料枠(1日10万回)をすぐ使い切る。
   * 管理画面で切り替えたときは /settings-refresh で新しい値に差し替わるので、その場で効く
   */
  private commentsAllowedCache: { value: boolean; at: number } | null = null;
  /** KVへ写した満員・停止の状態(同じなら書かない。比べるためにKVを読まない) */
  private lastGuard: string | null = null;
  /**
   * ルーム設定のうちDOのストレージに保存している分の読み置き。
   * settings() は視聴者の気配メッセージのたびに呼ばれるので、毎回ストレージを読むと
   * 行の読み取りが「視聴者数×送信回数×2行」になる。書き換えは applySettings() だけなので、
   * そこで捨てて次に読み直す。ハイバネーションから起き直したときは空なので、最初の1回だけ読む
   */
  private storedSettingsCache: StoredSettings | null = null;
  /** 読み込み中に設定が書き換わったら、古い読み込み結果で上書きしないための世代番号 */
  private storedSettingsVersion = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // クライアントの生存確認ping/pongはDOを起こさずランタイムが自動応答する
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  override async fetch(request: Request): Promise<Response> {
    const requestUrl = new URL(request.url);
    const path = requestUrl.pathname;
    // KVへ写しを書くのに自分のルーム名が要る。Worker本体が付けてくる
    const roomParam = requestUrl.searchParams.get('room');
    if (roomParam && (await this.ctx.storage.get<string>(ROOM_NAME_KEY)) !== roomParam) {
      await this.ctx.storage.put(ROOM_NAME_KEY, roomParam);
    }
    // 運営者がルームを閉鎖したとき。新しく来る人は入口(台帳)で断られるので、
    // ここでは接続中の人を止める。視聴側は緊急停止と同じく自分から購読をやめる
    if (path === '/close') {
      await this.applySettings({ stopped: true });
      for (const socket of this.ctx.getWebSockets()) {
        try {
          socket.close(4003, 'room closed');
        } catch {
          // 既に閉じている
        }
      }
      return new Response(null, { status: 204 });
    }
    // 再開設。閉鎖のときに立てた停止を戻す
    if (path === '/reopen') {
      await this.applySettings({ stopped: false });
      return new Response(null, { status: 204 });
    }

    // 管理画面(Worker本体が管理者キーを検証したうえで呼ぶ内部API)
    if (path === '/admin-status') {
      const sockets = this.ctx.getWebSockets();
      const broadcasters = sockets.filter((socket) => {
        const attachment = (socket.deserializeAttachment() ?? {}) as { role?: string };
        return attachment.role === 'broadcaster';
      }).length;
      const now = Date.now();
      const publishers = ((await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [])
        .filter((p) => now - p.updatedAt <= PUBLISHER_FRESH_MS)
        .map(({ pid, slot, updatedAt }) => ({ pid, slot, updatedAt }));
      const camera = await this.freshCamera();
      const kicked = Object.entries(await this.activeKicks(now)).map(([pid, record]) => ({
        pid,
        ...record,
      }));
      return Response.json({
        camera: camera ? { updatedAt: camera.updatedAt } : null,
        kicked,
        viewers: sockets.length - broadcasters,
        consoles: broadcasters,
        publishers,
        settings: await this.settings(),
        avatars: Object.fromEntries(
          [...(await this.avatarEntries())].map(([slot, record]) => [
            slot,
            { key: record.key, name: record.name },
          ]),
        ),
        stage: await this.stage(),
      });
    }
    // 運営者がコメント機能の許可を変えたとき。接続中の全員へ設定を配り直す。
    // 読み置きを新しい値に差し替えてから配る(読み置きのままだと、切り替える前の値を配ってしまい、
    // 接続中の人には入り直すまで届かない)。値は管理画面のAPIが渡すので、KVは読まない
    if (path === '/settings-refresh') {
      const body = (await request.json().catch(() => null)) as { commentsAllowed?: unknown } | null;
      this.commentsAllowedCache =
        typeof body?.commentsAllowed === 'boolean'
          ? { value: body.commentsAllowed, at: Date.now() }
          : null;
      const settings = await this.settings();
      this.broadcastJson({ type: 'settings', settings });
      if (settings.chat) {
        const history = (await this.ctx.storage.get<ChatItem[]>(CHAT_HISTORY_KEY)) ?? [];
        this.broadcastJson({ type: 'history', items: history });
      }
      return new Response(null, { status: 204 });
    }
    // 管理画面でファイルを消したとき。それを使っている席のアバターとステージを外す
    if (path === '/forget-file') {
      const { key } = (await request.json()) as { key?: string };
      for (const [slot, record] of await this.avatarEntries()) {
        if (record.key !== key) continue;
        await this.ctx.storage.delete(avatarStorageKey(slot));
        this.broadcastJson({ type: 'avatarCleared', slot });
      }
      const stage = await this.stage();
      if (stage.source === 'model' && stage.key === key) {
        const record: StageRecord = {
          source: 'builtin',
          sky: stage.sky,
          ground: stage.ground,
          ts: Date.now(),
        };
        await this.ctx.storage.put(STAGE_KEY, record);
        this.broadcastJson({ type: 'stage', stage: record });
      }
      return new Response(null, { status: 204 });
    }

    // ルーム設定(Worker本体が配信者キーを検証したうえで呼ぶ内部API)
    if (path === '/settings') {
      if (request.method === 'POST') {
        const patch = (await request.json()) as Record<string, unknown>;
        if (patch.chat === true && !(await commentsAllowed(this.env.SFU_STATE))) {
          return Response.json(
            { error: 'コメント機能は運営者が許可していません(管理画面で許可が必要です)' },
            { status: 403 },
          );
        }
        const settings = await this.applySettings(patch);
        return Response.json({ settings });
      }
      return Response.json({ settings: await this.settings() });
    }

    // 視聴者の気配の公開範囲。ルーム設定へ統合したので、こちらは旧APIの別名
    if (path === '/peer-mode') {
      if (request.method === 'POST') {
        const body = (await request.json()) as { mode?: string };
        const settings = await this.applySettings({ peerMode: body.mode });
        return Response.json({ ok: true, mode: settings.peerMode });
      }
      return Response.json({ mode: (await this.settings()).peerMode });
    }

    // ステージの取得/変更(Worker本体が配信者キーを検証したうえで呼ぶ内部API)
    if (path === '/stage') {
      if (request.method === 'GET') {
        return Response.json({ stage: await this.stage() });
      }
      const record = (await request.json()) as StageRecord;
      await this.ctx.storage.put(STAGE_KEY, record);
      this.broadcastJson({ type: 'stage', stage: record });
      return new Response(null, { status: 204 });
    }

    // アバターの取得/切り替え(Worker本体が配信者キーを検証したうえで呼ぶ内部API)
    if (path === '/avatar') {
      if (request.method === 'GET') {
        // 席番号 → 現在のアバター。avatar(単数)は旧クライアント互換(=席0)
        const avatars = Object.fromEntries(
          [...(await this.avatarEntries())].map(([slot, record]) => [String(slot), record]),
        );
        return Response.json({ avatar: avatars['0'] ?? null, avatars });
      }
      const { slot = 0, ...record } = (await request.json()) as AvatarRecord & { slot?: number };
      await this.ctx.storage.put(avatarStorageKey(slot), record);
      this.broadcastJson({ type: 'avatar', slot, ...record });
      // 配信が始まらないまま残ったら片付けられるよう、見回りの時刻を合わせ直す
      if (slot > 0) await this.scheduleExpiryAlarm();
      return new Response(null, { status: 204 });
    }

    /**
     * 配信者(パブリッシャー)の登録・登録解除と席(slot)の割り当て。
     * 同じ pid は再接続しても同じ席を保つ。新しい pid には空いている最小の席を配る。
     * sessionId: null は明示的な退席で、席の持ち物(アバター・音声)も片付ける。
     * 単一スレッドのDOで処理するため、同時登録でも席は競合しない。
     * 一覧はKVへ写し、視聴側の状態確認・購読(Workerだけで完結する経路)が読む
     */
    if (path === '/publisher') {
      const body = (await request.json()) as { pid?: string; sessionId?: string | null };
      const pid = String(body.pid ?? 'default');

      const now = Date.now();
      const stored = (await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [];
      const fresh = stored.filter((p) => now - p.updatedAt <= PUBLISHER_FRESH_MS);
      // 失効していた席の持ち物は、この機会に片付ける
      for (const expired of stored.filter((p) => now - p.updatedAt > PUBLISHER_FRESH_MS)) {
        await this.cleanupSeat(expired.slot);
      }
      const beforeFingerprint = fresh.map((p) => `${p.slot}=${p.sessionId}`).join('|');

      // 登録解除(正常終了の退席)
      if (body.sessionId === null || body.sessionId === undefined) {
        const leaving = fresh.find((p) => p.pid === pid);
        const remaining = fresh.filter((p) => p.pid !== pid);
        if (leaving) await this.cleanupSeat(leaving.slot);
        await this.savePublishers(remaining, leaving !== undefined);
        await this.scheduleExpiryAlarm();
        return Response.json({ ok: true, left: leaving?.slot ?? null });
      }

      const sessionId = String(body.sessionId);
      if (!sessionId) return new Response('sessionId required', { status: 400 });

      // 管理画面から強制退室させた名前は、期限まで席を取り直させない
      const kicked = (await this.activeKicks(now))[pid];
      if (kicked) return Response.json({ until: kicked.until }, { status: 423 });

      let entry = fresh.find((p) => p.pid === pid);
      if (entry) {
        entry.sessionId = sessionId;
        entry.updatedAt = now;
      } else {
        const used = new Set(fresh.map((p) => p.slot));
        let slot = 0;
        while (used.has(slot)) slot += 1;
        if (slot >= MAX_PUBLISHERS) return new Response('room publishers full', { status: 507 });
        entry = { pid, slot, sessionId, updatedAt: now };
        fresh.push(entry);
      }
      fresh.sort((a, b) => a.slot - b.slot);

      // 顔ぶれ・配信元が変わったときだけ視聴者へ押し出す(ハートビートで毎回配らない)
      const afterFingerprint = fresh.map((p) => `${p.slot}=${p.sessionId}`).join('|');
      await this.savePublishers(fresh, afterFingerprint !== beforeFingerprint);
      await this.scheduleExpiryAlarm();
      return Response.json({ slot: entry.slot });
    }

    /**
     * 管理画面からの強制退室(Worker本体が管理者の認可を済ませたうえで呼ぶ)。
     * 席の持ち物(アバター・音声)を片付け、同じ名前の再登録をしばらく断る
     */
    if (path === '/admin-kick') {
      const { pid: rawPid } = (await request.json()) as { pid?: string };
      const pid = String(rawPid ?? '');
      const now = Date.now();
      const stored = (await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [];
      const fresh = stored.filter((p) => now - p.updatedAt <= PUBLISHER_FRESH_MS);
      const leaving = fresh.find((p) => p.pid === pid);
      if (leaving) await this.cleanupSeat(leaving.slot);
      await this.savePublishers(
        fresh.filter((p) => p.pid !== pid),
        leaving !== undefined,
      );
      const kicks = await this.activeKicks(now);
      const record: KickRecord = { until: now + KICK_BLOCK_MS, slot: leaving?.slot ?? null };
      kicks[pid] = record;
      await this.ctx.storage.put(KICKED_KEY, kicks);
      await this.scheduleExpiryAlarm();
      return Response.json({ ok: true, left: record.slot, until: record.until });
    }

    /** 強制退室の取り消し(期限を待たずに、同じ名前で配信し直せるようにする) */
    if (path === '/admin-unkick') {
      const { pid: rawPid } = (await request.json()) as { pid?: string };
      const pid = String(rawPid ?? '');
      const kicks = await this.activeKicks();
      const existed = pid in kicks;
      delete kicks[pid];
      await this.saveKicks(kicks);
      return Response.json({ ok: true, removed: existed });
    }

    // アバターを外す(席を空ける)。Worker本体が配信者キーを検証したうえで呼ぶ
    if (path === '/avatar-clear') {
      const { slot = 0 } = (await request.json()) as { slot?: number };
      const key = avatarStorageKey(slot);
      if ((await this.ctx.storage.get(key)) !== undefined) {
        await this.ctx.storage.delete(key);
        this.broadcastJson({ type: 'avatarCleared', slot });
      }
      return new Response(null, { status: 204 });
    }

    /**
     * 音声パブリッシャーの更新(Worker本体が配信者キーを検証したうえで呼ぶ内部API)。
     * 席(slot)ごとに保存し、変化があったときだけ配る。配信者は4分ごとに
     * ハートビートを送ってくるので、毎回配ると無意味な再購読を誘発する。
     * KVの写し(状態API用)もここで書く(書き手をDOに一本化して競合を防ぐ)
     */
    if (path === '/audio') {
      const { slot = 0, audio: next } = (await request.json()) as {
        slot?: number;
        audio?: AudioPublisherRecord | null;
      };
      const key = audioStorageKey(slot);
      const current = (await this.ctx.storage.get<AudioPublisherRecord>(key)) ?? null;
      if (!next) {
        if (current) {
          await this.ctx.storage.delete(key);
          this.broadcastJson({ type: 'audio', slot, audio: null });
          await this.syncAudioKv();
        }
        return new Response(null, { status: 204 });
      }
      // 強制退室で空けた席に、退室させた配信者のコンソールが音声を登録し直すのを断る
      // (席は番号で持つので、pid の拒否だけでは声だけが戻ってくる)
      if (await this.slotHeldByKick(slot)) return new Response(null, { status: 423 });
      await this.ctx.storage.put(key, next);
      // 登録が途絶えたまま配信者が落ちた場合に備え、失効時刻に自分で気づく
      await this.scheduleExpiryAlarm();
      if (current?.sessionId !== next.sessionId || current?.trackName !== next.trackName) {
        this.broadcastJson({
          type: 'audio',
          slot,
          audio: { sessionId: next.sessionId, trackName: next.trackName },
        });
      }
      await this.syncAudioKv();
      return new Response(null, { status: 204 });
    }

    /**
     * 視聴者の声: 公開してよいかの確認(Worker本体が視聴の認可を済ませたうえで呼ぶ)。
     * 引換券から接続を引き、ルーム設定が声を受け付けているかを見る
     */
    if (path === '/voice-check') {
      const { ticket } = (await request.json()) as { ticket?: string };
      const socket = this.socketByVoiceTicket(ticket);
      if (!socket) {
        return Response.json({ error: '接続が見つかりません(ページを開き直してください)' }, { status: 404 });
      }
      if (!(await this.voiceAllowed(socket))) {
        return Response.json({ error: 'このルームでは視聴者の声を受け付けていません' }, { status: 403 });
      }
      return Response.json({ ok: true });
    }
    /** 会場カメラの公開・停止(Worker本体が管理者の認可を済ませたうえで呼ぶ)。配信者にだけ知らせる */
    if (path === '/camera') {
      const { camera } = (await request.json()) as {
        camera?: { sessionId?: string; trackName?: string } | null;
      };
      if (camera?.sessionId && camera.trackName?.startsWith(VENUE_CAMERA_PREFIX)) {
        const record: VenueCameraRecord = {
          sessionId: camera.sessionId,
          trackName: camera.trackName,
          updatedAt: Date.now(),
        };
        await this.ctx.storage.put(CAMERA_KEY, record);
        this.sendToBroadcasters({
          type: 'venueCamera',
          camera: { sessionId: record.sessionId, trackName: record.trackName },
        });
      } else {
        await this.clearCamera();
      }
      await this.scheduleExpiryAlarm();
      return new Response(null, { status: 204 });
    }

    /** 会場カメラの生存確認。いま登録されているものと同じ配信元のときだけ延ばす */
    if (path === '/camera-heartbeat') {
      const { sessionId } = (await request.json()) as { sessionId?: string };
      const current = await this.freshCamera();
      if (!current || current.sessionId !== sessionId) return new Response('gone', { status: 404 });
      current.updatedAt = Date.now();
      await this.ctx.storage.put(CAMERA_KEY, current);
      await this.scheduleExpiryAlarm();
      return new Response(null, { status: 204 });
    }

    /**
     * 視聴者の声: 公開したトラックを接続に結び付け、配信者へ知らせる。
     * 同じ接続が公開し直した(マイクを入れ直した等)ときは差し替える
     */
    if (path === '/voice-register') {
      const { ticket, sessionId, trackName } = (await request.json()) as {
        ticket?: string;
        sessionId?: string;
        trackName?: string;
      };
      const socket = this.socketByVoiceTicket(ticket);
      if (!socket || !sessionId || !trackName?.startsWith(VIEWER_VOICE_PREFIX)) {
        return new Response('not found', { status: 404 });
      }
      const attachment = (socket.deserializeAttachment() ?? {}) as SocketAttachment;
      attachment.voice = { sessionId, trackName };
      attachment.talking = false;
      socket.serializeAttachment(attachment);
      const entry = this.voiceEntry(attachment);
      if (entry) this.sendToBroadcasters({ type: 'viewerVoice', ...entry });
      return new Response(null, { status: 204 });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }

    const settings = await this.settings();
    const isBroadcaster = new URL(request.url).searchParams.get('broadcaster') === '1';
    // 同時接続の上限。配信者は数えないし、締め出しもしない
    if (
      !isBroadcaster &&
      settings.capacity !== null &&
      this.viewerCount() >= settings.capacity
    ) {
      return new Response('room is full', { status: 503 });
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    // 視聴者の気配(位置の中継)に使う接続ごとのIDと役割、および利用者ID。
    // ハイバネーションから復帰しても残るようattachmentへ入れる。
    // いずれもWorker本体が検証済み(クライアントは書き換えられない)
    const params = new URL(request.url).searchParams;
    const attachment: SocketAttachment = {
      id: crypto.randomUUID().slice(0, 8),
      role: isBroadcaster ? 'broadcaster' : 'viewer',
      // 独自認証を入れた場合の利用者ID(既定の鍵方式では常に無い)
      userId: params.get('uid') ?? undefined,
      // 配信者は話す側ではないので引換券は渡さない
      voiceTicket: isBroadcaster ? undefined : crypto.randomUUID(),
    };
    pair[1].serializeAttachment(attachment);
    this.broadcastCount();
    // 満員になったらSFUの購読も断るようKVへ写す
    await this.syncGuard(settings);
    // 設定を先に送る(視聴側はコメントの可否を知ってから履歴を受け取る)。
    // コメントを止めているルームでは履歴も送らない
    pair[1].send(JSON.stringify({ type: 'settings', settings }));
    if (settings.chat) {
      const history = (await this.ctx.storage.get<ChatItem[]>(CHAT_HISTORY_KEY)) ?? [];
      pair[1].send(JSON.stringify({ type: 'history', items: history }));
    }
    /**
     * 入室証。ここまで来た＝人数の判定を通ったということなので、
     * 以後のSFUリクエストで「入室済み」を示せるようにする
     */
    const roomName = (await this.ctx.storage.get<string>(ROOM_NAME_KEY)) ?? DEFAULT_ROOM;
    const admission = await issueAdmission(this.env, roomName);
    if (admission) pair[1].send(JSON.stringify({ type: 'admission', token: admission }));
    // 視聴者の声の引換券(本人にだけ)。配信者には、いま声を公開している視聴者の一覧を渡す
    if (attachment.voiceTicket) {
      pair[1].send(JSON.stringify({ type: 'voiceTicket', ticket: attachment.voiceTicket }));
    }
    if (isBroadcaster) {
      pair[1].send(JSON.stringify({ type: 'viewerVoices', voices: this.viewerVoices() }));
      // 会場カメラ(途中から開いた配信者コンソールにも、送られていれば映す)
      const camera = await this.freshCamera();
      pair[1].send(
        JSON.stringify({
          type: 'venueCamera',
          camera: camera ? { sessionId: camera.sessionId, trackName: camera.trackName } : null,
        }),
      );
    }
    // 旧クライアント向け(設定メッセージを知らない版でも気配は動く)
    pair[1].send(JSON.stringify({ type: 'peerMode', mode: settings.peerMode }));
    // 途中入室者にも現在のアバターを配る(配信者が切り替えた状態に追いつける)。
    // 'avatar' が slot 0、'avatar:<slot>' がそれ以外の席
    const avatars = await this.ctx.storage.list<AvatarRecord>({ prefix: AVATAR_KEY });
    for (const [key, record] of avatars) {
      const slot = key === AVATAR_KEY ? 0 : Number(key.slice(AVATAR_KEY.length + 1));
      if (!Number.isFinite(slot)) continue;
      pair[1].send(JSON.stringify({ type: 'avatar', slot, ...record }));
    }
    // 配信者の顔ぶれ(席割り当て)。途中入室でも全員ぶんの購読を張れる
    const knownPublishers = (await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [];
    const freshPublishers = knownPublishers.filter(
      (p) => Date.now() - p.updatedAt <= PUBLISHER_FRESH_MS,
    );
    if (freshPublishers.length > 0) {
      pair[1].send(
        JSON.stringify({
          type: 'publishers',
          publishers: freshPublishers.map(({ slot, sessionId }) => ({ slot, sessionId })),
        }),
      );
    }
    // ステージも同様(途中入室でも配信者の設定した見た目になる)
    pair[1].send(JSON.stringify({ type: 'stage', stage: await this.stage() }));
    // 音声も同様。既に配信中なら入室した時点で購読できる(席ごと)
    for (const audio of await this.freshAudios()) {
      pair[1].send(
        JSON.stringify({
          type: 'audio',
          slot: audio.slot,
          audio: { sessionId: audio.sessionId, trackName: audio.trackName },
        }),
      );
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** 現在のステージ。未設定なら組み込みの装飾を出す */
  /** 席番号 → 現在のアバター */
  private async avatarEntries(): Promise<Map<number, AvatarRecord>> {
    const entries = await this.ctx.storage.list<AvatarRecord>({ prefix: AVATAR_KEY });
    const avatars = new Map<number, AvatarRecord>();
    for (const [key, record] of entries) {
      const slot = key === AVATAR_KEY ? 0 : Number(key.slice(AVATAR_KEY.length + 1));
      if (Number.isFinite(slot)) avatars.set(slot, record);
    }
    return avatars;
  }

  /** 引換券から視聴者の接続を引く(配信者の接続は対象外) */
  private socketByVoiceTicket(ticket: string | undefined): WebSocket | null {
    if (!ticket) return null;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = (socket.deserializeAttachment() ?? {}) as SocketAttachment;
      if (attachment.role !== 'broadcaster' && attachment.voiceTicket === ticket) return socket;
    }
    return null;
  }

  /**
   * この接続が声を出してよいか。**判定はここ1か所。**
   * 許可制を足すときは、ルーム設定に新しい値を加え、ここで接続ごとの許可を見る
   */
  private async voiceAllowed(socket: WebSocket): Promise<boolean> {
    const attachment = (socket.deserializeAttachment() ?? {}) as SocketAttachment;
    if (attachment.role === 'broadcaster') return false;
    return (await this.settings()).voice !== 'off';
  }

  private voiceEntry(attachment: SocketAttachment): ViewerVoiceEntry | null {
    if (!attachment.id || !attachment.voice) return null;
    return {
      id: attachment.id,
      sessionId: attachment.voice.sessionId,
      trackName: attachment.voice.trackName,
      talking: attachment.talking === true,
    };
  }

  /** 声を公開している視聴者の一覧(配信者の接続時に渡す) */
  private viewerVoices(): ViewerVoiceEntry[] {
    const entries: ViewerVoiceEntry[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      const entry = this.voiceEntry((socket.deserializeAttachment() ?? {}) as SocketAttachment);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  private async stage(): Promise<StageRecord> {
    return (
      (await this.ctx.storage.get<StageRecord>(STAGE_KEY)) ?? { source: 'builtin', ts: 0 }
    );
  }

  /**
   * 席の持ち物(アバター・音声)を片付ける。退席(明示・失効)のときに呼ぶ。
   * **席0のアバターだけは残す**——1人配信では「オフライン中も待機モーションで
   * 立っている」のが仕様で、それを壊さないため
   */
  private async cleanupSeat(slot: number): Promise<void> {
    if (slot > 0) {
      const avatarKey = avatarStorageKey(slot);
      if ((await this.ctx.storage.get(avatarKey)) !== undefined) {
        await this.ctx.storage.delete(avatarKey);
        this.broadcastJson({ type: 'avatarCleared', slot });
      }
    }
    const audioKey = audioStorageKey(slot);
    if ((await this.ctx.storage.get(audioKey)) !== undefined) {
      await this.ctx.storage.delete(audioKey);
      this.broadcastJson({ type: 'audio', slot, audio: null });
      await this.syncAudioKv();
    }
  }

  /** 期限内の強制退室の一覧。期限切れはこの機会に捨てる */
  private async activeKicks(now = Date.now()): Promise<Record<string, KickRecord>> {
    const all = (await this.ctx.storage.get<Record<string, KickRecord>>(KICKED_KEY)) ?? {};
    const active = Object.fromEntries(Object.entries(all).filter(([, r]) => r.until > now));
    if (Object.keys(active).length !== Object.keys(all).length) await this.saveKicks(active);
    return active;
  }

  private async saveKicks(kicks: Record<string, KickRecord>): Promise<void> {
    if (Object.keys(kicks).length > 0) await this.ctx.storage.put(KICKED_KEY, kicks);
    else await this.ctx.storage.delete(KICKED_KEY);
  }

  /**
   * 強制退室で空けた席が、まだ誰にも使われていないか。
   * 別の配信者がその席に入ったら、その人の音声は通す
   */
  private async slotHeldByKick(slot: number): Promise<boolean> {
    const now = Date.now();
    const kicks = Object.values(await this.activeKicks(now));
    if (!kicks.some((k) => k.slot === slot)) return false;
    const publishers = (await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [];
    return !publishers.some((p) => p.slot === slot && now - p.updatedAt <= PUBLISHER_FRESH_MS);
  }

  /** 配信者一覧の保存とKVへの写し。変わったときだけ視聴者へ押し出す */
  private async savePublishers(entries: PublisherEntry[], changed: boolean): Promise<void> {
    await this.ctx.storage.put(PUBLISHERS_KEY, entries);
    const fingerprint = entries.map((p) => `${p.pid}:${p.slot}=${p.sessionId}`).join('|');
    if (await this.kvCopyStale('publishers', fingerprint)) {
      const record: PublishersRecord = { publishers: entries };
      const roomName = (await this.ctx.storage.get<string>(ROOM_NAME_KEY)) ?? DEFAULT_ROOM;
      await this.env.SFU_STATE.put(publisherKey(roomName), JSON.stringify(record));
      await this.markKvCopied('publishers', fingerprint);
    }
    if (changed) {
      this.broadcastJson({
        type: 'publishers',
        publishers: entries.map(({ slot, sessionId }) => ({ slot, sessionId })),
      });
    }
  }

  /**
   * 次に何かが失効する時刻へアラームを合わせる(音声と配信者の両方を見る)。
   * setAlarmは上書きなので、片方だけを見て設定すると他方の失効を取りこぼす
   */
  private async scheduleExpiryAlarm(): Promise<void> {
    let earliest: number | null = null;
    const consider = (updatedAt: number): void => {
      const expiry = updatedAt + PUBLISHER_FRESH_MS;
      earliest = earliest === null ? expiry : Math.min(earliest, expiry);
    };
    const audios = await this.ctx.storage.list<AudioPublisherRecord>({ prefix: AUDIO_KEY });
    for (const record of audios.values()) consider(record.updatedAt);
    const publishers = (await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [];
    for (const p of publishers) consider(p.updatedAt);
    // 配信者の居ない席のアバター(決めてから猶予が過ぎたら片付ける)
    for (const { expiresAt } of await this.vacantAvatars()) {
      earliest = earliest === null ? expiresAt : Math.min(earliest, expiresAt);
    }
    // 会場カメラは失効が短い(管理画面を閉じたら、すぐ配信者の画面から消したい)
    const camera = await this.ctx.storage.get<VenueCameraRecord>(CAMERA_KEY);
    if (camera) {
      const expiry = camera.updatedAt + CAMERA_FRESH_MS;
      earliest = earliest === null ? expiry : Math.min(earliest, expiry);
    }
    if (earliest !== null) await this.ctx.storage.setAlarm(earliest);
  }

  /** 配信者(ポーズ・声)の居ない席に残っているアバター */
  private async vacantAvatars(now = Date.now()): Promise<{ slot: number; expiresAt: number }[]> {
    const occupied = new Set<number>();
    const publishers = (await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [];
    for (const p of publishers) if (now - p.updatedAt <= PUBLISHER_FRESH_MS) occupied.add(p.slot);
    const audios = await this.ctx.storage.list<AudioPublisherRecord>({ prefix: AUDIO_KEY });
    for (const [key, record] of audios) {
      const slot = slotFromStorageKey(key, AUDIO_KEY);
      if (slot !== null && now - record.updatedAt <= PUBLISHER_FRESH_MS) occupied.add(slot);
    }
    return vacantAvatarSlots(await this.avatarEntries(), occupied, PUBLISHER_FRESH_MS);
  }

  /** 会場カメラ(失効したものは null) */
  private async freshCamera(): Promise<VenueCameraRecord | null> {
    const camera = await this.ctx.storage.get<VenueCameraRecord>(CAMERA_KEY);
    if (!camera || Date.now() - camera.updatedAt > CAMERA_FRESH_MS) return null;
    return camera;
  }

  /** 会場カメラを止めたことにして、配信者へ知らせる */
  private async clearCamera(): Promise<void> {
    if ((await this.ctx.storage.get(CAMERA_KEY)) === undefined) return;
    await this.ctx.storage.delete(CAMERA_KEY);
    this.sendToBroadcasters({ type: 'venueCamera', camera: null });
  }

  /** 保存済みの音声パブリッシャー一覧(席ごと)。失効したものは除く */
  private async freshAudios(): Promise<AudioEntry[]> {
    const entries = await this.ctx.storage.list<AudioPublisherRecord>({ prefix: AUDIO_KEY });
    const result: AudioEntry[] = [];
    for (const [key, record] of entries) {
      const slot = slotFromStorageKey(key, AUDIO_KEY);
      if (slot === null) continue;
      if (Date.now() - record.updatedAt > PUBLISHER_FRESH_MS) continue;
      result.push({ slot, ...record });
    }
    return result.sort((a, b) => a.slot - b.slot);
  }

  /** 音声パブリッシャー一覧のKVへの写し(途中入室者の状態API用) */
  private async syncAudioKv(): Promise<void> {
    const audios = await this.freshAudios();
    const fingerprint = audios.map((a) => `${a.slot}=${a.sessionId}/${a.trackName}`).join('|');
    if (!(await this.kvCopyStale('audio', fingerprint))) return;
    const roomName = (await this.ctx.storage.get<string>(ROOM_NAME_KEY)) ?? DEFAULT_ROOM;
    await this.env.SFU_STATE.put(audioPublisherKey(roomName), JSON.stringify({ audios }));
    await this.markKvCopied('audio', fingerprint);
  }

  /**
   * KVの写しを書き直すべきか。中身が変わったか、前に写してから KV_REFRESH_MS 過ぎたとき。
   * ハートビートだけでは書かない(KVの書き込みは無料枠が1日1,000回と少ない)
   */
  private async kvCopyStale(name: 'publishers' | 'audio', fingerprint: string): Promise<boolean> {
    const sync = (await this.ctx.storage.get<Record<string, { fp: string; at: number }>>(KV_SYNC_KEY)) ?? {};
    const last = sync[name];
    return !last || last.fp !== fingerprint || Date.now() - last.at >= KV_REFRESH_MS;
  }

  private async markKvCopied(name: 'publishers' | 'audio', fingerprint: string): Promise<void> {
    const sync = (await this.ctx.storage.get<Record<string, { fp: string; at: number }>>(KV_SYNC_KEY)) ?? {};
    sync[name] = { fp: fingerprint, at: Date.now() };
    await this.ctx.storage.put(KV_SYNC_KEY, sync);
  }

  /**
   * 失効の見回り(席ごと)。
   * 音声は登録が途絶えたら止め、配信者はハートビートが途絶えたら**退席**させて
   * 席の持ち物(アバター・音声)も片付ける。配信者のタブやブリッジが
   * 登録解除を送れずに落ちた場合、これが唯一の終了通知になる
   */
  override async alarm(): Promise<void> {
    const now = Date.now();

    // 音声の失効
    const entries = await this.ctx.storage.list<AudioPublisherRecord>({ prefix: AUDIO_KEY });
    let audioRemoved = false;
    for (const [key, record] of entries) {
      const slot = slotFromStorageKey(key, AUDIO_KEY);
      if (slot === null) continue;
      if (now - record.updatedAt > PUBLISHER_FRESH_MS) {
        await this.ctx.storage.delete(key);
        this.broadcastJson({ type: 'audio', slot, audio: null });
        audioRemoved = true;
      }
    }
    if (audioRemoved) await this.syncAudioKv();

    // 会場カメラの失効(管理画面のタブを閉じた・PCが眠った)
    const camera = await this.ctx.storage.get<VenueCameraRecord>(CAMERA_KEY);
    if (camera && now - camera.updatedAt > CAMERA_FRESH_MS) await this.clearCamera();

    // 配信者の失効=退席
    const stored = (await this.ctx.storage.get<PublisherEntry[]>(PUBLISHERS_KEY)) ?? [];
    const fresh = stored.filter((p) => now - p.updatedAt <= PUBLISHER_FRESH_MS);
    if (fresh.length !== stored.length) {
      for (const gone of stored.filter((p) => now - p.updatedAt > PUBLISHER_FRESH_MS)) {
        await this.cleanupSeat(gone.slot);
      }
      await this.savePublishers(fresh, true);
    }

    // 配信者の居ないまま猶予の過ぎたアバター(席1以降)を外す。視聴ページからも消える
    for (const { slot, expiresAt } of await this.vacantAvatars(now)) {
      if (expiresAt > now) continue;
      await this.ctx.storage.delete(avatarStorageKey(slot));
      this.broadcastJson({ type: 'avatarCleared', slot });
    }

    await this.scheduleExpiryAlarm();
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    if (message.length > MESSAGE_MAX_BYTES) return;
    let data: { type?: string; text?: string };
    try {
      data = JSON.parse(message) as { type?: string; text?: string };
    } catch {
      return;
    }

    // 視聴者の気配: 位置は保存せず、送信者以外へそのまま中継するだけ。
    // 座標はアバター基準の相対値なので、各自の空間が違っても意味が通る
    if (data.type === 'peer') {
      const attachment = (ws.deserializeAttachment() ?? {}) as { id?: string };
      if (!attachment.id) return;
      const mode = (await this.settings()).peerMode;
      if (mode === 'off') return;
      const now = Date.now();
      const last = this.lastPeerAt.get(attachment.id) ?? 0;
      // 濫用防止のレート制限(ハイバネーションで消えても実害がないためメモリ上で持つ)
      if (now - last < PEER_MIN_INTERVAL_MS) return;
      this.lastPeerAt.set(attachment.id, now);
      const payload = { ...data, id: attachment.id };
      // 'broadcaster' は配信者の接続にだけ送る。中継量がN×1で済む
      if (mode === 'broadcaster') this.sendToBroadcasters(payload, ws);
      else this.broadcastJson(payload, ws);
      return;
    }

    /**
     * 視聴者の声: 押した/離した。**配信者にだけ**知らせる(他の視聴者には配らない)。
     * 音そのものはSFUを通るので、ここで扱うのは「いま誰が話しているか」の表示だけ
     */
    if (data.type === 'talk') {
      const attachment = (ws.deserializeAttachment() ?? {}) as SocketAttachment;
      if (!attachment.voice) return;
      const on = (data as { on?: unknown }).on === true && (await this.voiceAllowed(ws));
      if (attachment.talking === on) return;
      attachment.talking = on;
      ws.serializeAttachment(attachment);
      const entry = this.voiceEntry(attachment);
      if (entry) this.sendToBroadcasters({ type: 'viewerVoice', ...entry });
      return;
    }

    if (data.type !== 'chat' || typeof data.text !== 'string') return;
    // コメントを止めているルームでは受け付けない(クライアント側でも入力を塞ぐが、
    // 直接WebSocketへ送られる可能性があるのでサーバーでも弾く)
    if (!(await this.settings()).chat) return;

    const text = data.text.trim().slice(0, CHAT_TEXT_MAX);
    if (text.length === 0) return;

    // ソケット単位のレート制限(ハイバネーション耐性のためattachmentに記録)
    const attachment = (ws.deserializeAttachment() ?? {}) as { lastChatAt?: number };
    const now = Date.now();
    if (attachment.lastChatAt !== undefined && now - attachment.lastChatAt < CHAT_MIN_INTERVAL_MS) {
      return;
    }
    ws.serializeAttachment({ ...attachment, lastChatAt: now });

    const item: ChatItem = { text, ts: now };
    const history = (await this.ctx.storage.get<ChatItem[]>(CHAT_HISTORY_KEY)) ?? [];
    history.push(item);
    await this.ctx.storage.put(CHAT_HISTORY_KEY, history.slice(-CHAT_HISTORY_MAX));

    this.broadcastJson({ type: 'chat', ...item });
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.handleLeave(ws);
    // 空きが出たらSFU側の受け入れも再開する
    await this.syncGuard(await this.settings(), ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.handleLeave(ws);
    await this.syncGuard(await this.settings(), ws);
  }

  /** 退場時: 同接を配り直し、視聴者の気配を消すよう伝える */
  private handleLeave(ws: WebSocket): void {
    const attachment = (ws.deserializeAttachment() ?? {}) as SocketAttachment;
    if (attachment.id) {
      this.lastPeerAt.delete(attachment.id);
      this.broadcastJson({ type: 'peerLeft', id: attachment.id }, ws);
      // 声を公開していた人なら、配信者の一覧から外す(配信者にだけ)
      if (attachment.voice) this.sendToBroadcasters({ type: 'viewerVoiceLeft', id: attachment.id }, ws);
    }
    this.broadcastCount(ws);
  }

  private broadcastCount(closing?: WebSocket): void {
    const count = this.ctx.getWebSockets().filter((s) => s !== closing).length;
    // 旧クライアント互換のため count フィールドはトップレベルに残す
    this.broadcastJson({ type: 'count', count }, closing);
  }

  /**
   * 同時接続の上限に数える人数。
   *
   * **配信者コンソールは数えない。** 「同時に見られる人数」は視聴者を指すので、
   * 配信者が枠を1つ占めると上限1のルームが最初から満員になってしまう。
   * 切断処理中のソケットはまだ getWebSockets() に含まれるため除く
   * (数え違えると、空きが出ても満員のままになる)
   */
  private viewerCount(closing?: WebSocket): number {
    return this.ctx.getWebSockets().filter((socket) => {
      if (socket === closing) return false;
      const attachment = (socket.deserializeAttachment() ?? {}) as { role?: string };
      return attachment.role !== 'broadcaster';
    }).length;
  }

  /**
   * ルーム設定。まだ保存されていなければ既定値を組み立てる。
   * 旧方式で保存されていた気配の公開範囲は、ここで引き継ぐ
   * (設定を統合する前に作られたルームでも、設定し直さずに済むように)
   */
  private async settings(): Promise<RoomSettings> {
    // コメントは「運営者が許可している」かつ「配信者がオンにした」ときだけ
    const allowed = await this.commentsAllowedCached();
    const { chosen, stored, legacyPeerMode } = await this.storedSettings();
    const operator = { chat: allowed && chosen, commentsAllowed: allowed };
    if (stored) {
      // viewerVoice は未実装の頃に置いていた枠(常に false で保存されている)。
      // 意味を持たないので読み捨て、既定(全員話せる)に落とす
      const { viewerVoice: _legacy, ...rest } = stored;
      const merged = { ...defaultSettings(this.env), ...rest, ...operator };
      return { ...merged, voice: parseVoiceMode(merged.voice) ?? DEFAULT_VOICE_MODE };
    }
    const base = { ...defaultSettings(this.env), ...operator };
    return legacyPeerMode ? { ...base, peerMode: legacyPeerMode } : base;
  }

  /** 保存済みの設定(メモリにあればそれを返し、なければストレージから読んで置いておく) */
  private async storedSettings(): Promise<StoredSettings> {
    if (this.storedSettingsCache) return this.storedSettingsCache;
    const version = this.storedSettingsVersion;
    const chosen = (await this.ctx.storage.get<boolean>(CHAT_ENABLED_KEY)) === true;
    const stored = await this.ctx.storage.get<RoomSettings & { viewerVoice?: unknown }>(SETTINGS_KEY);
    // 旧方式の気配の公開範囲は、設定本体が無いルームでだけ見る
    const legacyPeerMode = stored ? undefined : await this.ctx.storage.get<PeerMode>(PEER_MODE_KEY);
    const loaded: StoredSettings = { chosen, stored, legacyPeerMode };
    // 読んでいる間に書き換わっていたら、この結果は古いので置かない(次の呼び出しで読み直す)
    if (version === this.storedSettingsVersion) this.storedSettingsCache = loaded;
    return loaded;
  }

  private async commentsAllowedCached(): Promise<boolean> {
    const now = Date.now();
    const cached = this.commentsAllowedCache;
    if (cached && now - cached.at < COMMENTS_POLICY_CACHE_MS) return cached.value;
    const value = await commentsAllowed(this.env.SFU_STATE);
    this.commentsAllowedCache = { value, at: now };
    return value;
  }

  /**
   * 満員かどうかをKVへ写す。Worker本体はここを見てSFUの購読を断る。
   * **切り替わったときだけ書く**(入退室のたびに書くとKVの書き込み上限に当たる)
   */
  private async syncGuard(settings: RoomSettings, closing?: WebSocket): Promise<void> {
    const full = settings.capacity !== null && this.viewerCount(closing) >= settings.capacity;
    const room = (await this.ctx.storage.get<string>(ROOM_NAME_KEY)) ?? DEFAULT_ROOM;
    const next = JSON.stringify({
      access: settings.access,
      full,
      stopped: settings.stopped,
    } satisfies RoomGuard);
    // 入退室のたびに呼ばれるので、前に写した値と同じならKVに触らない。
    // 前の値はメモリ→DOのストレージの順に見る(KVを読むと読み取りの枠を使う)
    if (this.lastGuard === null) {
      this.lastGuard = (await this.ctx.storage.get<string>(GUARD_COPY_KEY)) ?? null;
    }
    if (this.lastGuard === next) return;
    await this.env.SFU_STATE.put(settingsKey(room), next);
    await this.ctx.storage.put(GUARD_COPY_KEY, next);
    this.lastGuard = next;
  }

  /** 設定を更新して保存し、接続中の全員へ配る */
  private async applySettings(patch: Record<string, unknown>): Promise<RoomSettings> {
    const previous = await this.settings();
    const settings = mergeSettings(previous, patch);
    await this.ctx.storage.put(SETTINGS_KEY, settings);
    if (typeof patch.chat === 'boolean') await this.ctx.storage.put(CHAT_ENABLED_KEY, settings.chat);
    // 読み置きを捨てる。次の settings() で保存したての値を読み直す
    this.storedSettingsVersion += 1;
    this.storedSettingsCache = null;
    await this.syncGuard(settings);
    this.broadcastJson({ type: 'settings', settings });
    // オンにした瞬間に、接続中の全員へ履歴を配り直す(オフの間は送っていないため)
    if (settings.chat && !previous.chat) {
      const history = (await this.ctx.storage.get<ChatItem[]>(CHAT_HISTORY_KEY)) ?? [];
      this.broadcastJson({ type: 'history', items: history });
    }
    // 旧クライアント(設定メッセージを知らない版)のために気配の範囲は個別にも配る
    this.broadcastJson({ type: 'peerMode', mode: settings.peerMode });
    return settings;
  }

  /** 配信者として接続しているソケットにだけ送る */
  private sendToBroadcasters(payload: unknown, sender?: WebSocket): void {
    const message = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === sender) continue;
      const attachment = (socket.deserializeAttachment() ?? {}) as { role?: string };
      if (attachment.role !== 'broadcaster') continue;
      try {
        socket.send(message);
      } catch {
        // 送信失敗はclose側のハンドラに任せる
      }
    }
  }

  private broadcastJson(payload: unknown, closing?: WebSocket): void {
    const message = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === closing) continue;
      try {
        socket.send(message);
      } catch {
        // 送信失敗はclose側のハンドラに任せる
      }
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 開設していない・閉鎖したルームは、どの経路でも使わせない(台帳は運営者が管理画面で持つ)
    if (isRoomScopedApi(url.pathname) && request.method !== 'OPTIONS') {
      const room = normalizeRoom(url.searchParams.get('room'));
      if (!isOpen(await readRoom(env.SFU_STATE, room, DEFAULT_ROOM))) {
        return json(403, { error: ROOM_NOT_OPEN, roomClosed: true });
      }
    }

    // 同接カウント+コメント(WebSocket)。ルームごとのDurable Objectへ委譲する。
    // 既定ルームは 'main' なので、ルーム導入前のインスタンス(履歴含む)を引き継ぐ
    if (url.pathname === '/api/presence') {
      const room = normalizeRoom(url.searchParams.get('room'));
      // 視聴者の認可点(会員限定にする場合は auth.ts の authorize を差し替える)
      const viewer = await authorizeViewer(env, request, url, room);
      if (!viewer.ok) return json(403, { error: 'forbidden(視聴トークンが必要です)' });
      /**
       * 配信者かどうかはここで検証してDOへ伝える。
       * クライアントの自己申告を信じると、視聴者の位置を誰でも覗けてしまう
       */
      const broadcaster = await allows(env, request, url, 'broadcaster', room);
      const internal = new URL(request.url);
      internal.searchParams.set('broadcaster', broadcaster ? '1' : '0');
      // 独自認証が利用者IDを返したらDOまで届ける(コメントや視聴ログの紐づけ用)。
      // クライアントの自己申告ではなく、ここで検証済みの値だけを渡す
      internal.searchParams.delete('uid');
      if (viewer.userId) internal.searchParams.set('uid', viewer.userId);
      return env.PRESENCE.get(env.PRESENCE.idFromName(room)).fetch(
        new Request(internal, request),
      );
    }

    /**
     * ルーム設定の取得/変更(配信者のみ)。
     * 変更はDurable Objectを真の値として保存し、視聴の認可で使う項目だけ
     * KVへ写す(認可のたびにDOを起こさないため)
     */
    if (url.pathname === '/api/room-settings') {
      const room = normalizeRoom(url.searchParams.get('room'));
      if (!(await allows(env, request, url, 'broadcaster', room))) {
        return json(403, { error: 'forbidden(配信者キーが必要です)' });
      }
      const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
      // ルーム名を渡す(DOはKVへ写しを書くのに自分の名前が要る)
      const result = await stub.fetch(
        new Request(`https://presence.internal/settings?room=${encodeURIComponent(room)}`, {
          method: request.method,
          body: request.method === 'POST' ? await request.text() : undefined,
        }),
      );
      const data = (await result.json()) as Record<string, unknown>;
      // 案内用の視聴URL。視聴トークンは配信トークンと別導出なので、
      // 配信者が自分で計算することはできずサーバーが渡す
      const watchPath = await watchPathFor(env, room, DEFAULT_ROOM, await roomGeneration(env, room));
      return json(result.status, {
        ...data,
        watchUrl: watchPath ? `${url.origin}${watchPath}` : null,
      });
    }

    // 視聴者の気配の公開範囲(配信者が切り替える)。ルーム設定へ統合済みの旧API
    if (url.pathname === '/api/peer-mode') {
      const room = normalizeRoom(url.searchParams.get('room'));
      if (!(await allows(env, request, url, 'broadcaster', room))) {
        return json(403, { error: 'forbidden(配信者キーが必要です)' });
      }
      const stub = env.PRESENCE.get(env.PRESENCE.idFromName(room));
      const result = await stub.fetch(
        new Request('https://presence.internal/peer-mode', {
          method: request.method,
          body: request.method === 'POST' ? await request.text() : undefined,
        }),
      );
      return json(result.status, (await result.json()) as unknown);
    }

    // 視聴用の短縮URL: /watch/<ルーム>/<トークン>(または旧形式の /watch/<キー>)を
    // 開くだけで、VRMトークン入りの視聴パラメータ付きURLへリダイレクトする
    // (秘密はすべてWorker側に置く)
    if (url.pathname.startsWith('/watch/')) {
      const resolved = await resolveShortLink(
        env,
        'watch',
        url.pathname,
        '/watch/',
        shortLinkOptions(env),
      );
      if (!resolved) return new Response('not found', { status: 404 });
      if (!isOpen(await readRoom(env.SFU_STATE, resolved.room, DEFAULT_ROOM))) {
        return roomClosedPage();
      }
      const vrmKey = (await defaultVrmKey(env)) ?? 'avatar.vrm';
      const vrmHead = await env.VRM_BUCKET.head(vrmKey);
      const vrmParam = encodeURIComponent(
        vrmUrlFor(vrmKey, env.VRM_TOKEN ?? '', vrmHead?.etag),
      );
      const roomParam = encodeURIComponent(resolved.room);
      // 視聴トークンをビューアへ引き継ぐ(REQUIRE_VIEWER_TOKEN時にAPIの認可で使う)。
      // 既定では検証されないので、従来の視聴URLとの互換は保たれる
      const watchParam = encodeURIComponent(resolved.key);
      return Response.redirect(
        `${url.origin}/?vrm=${vrmParam}&transport=sfu&watch=1&room=${roomParam}&wt=${watchParam}`,
        302,
      );
    }

    // 運営者の管理画面。キーの照合は管理APIの側で行う(ページ自体は静的)
    if (url.pathname.startsWith('/admin/')) {
      const keyParam = encodeURIComponent(decodeURIComponent(url.pathname.slice('/admin/'.length)));
      return Response.redirect(`${url.origin}/admin.html?key=${keyParam}`, 302);
    }
    if (url.pathname.startsWith('/api/admin/')) {
      try {
        return await handleAdminApi(request, env, url);
      } catch (error) {
        return json(500, { error: String(error) });
      }
    }

    // 配信者コンソール(音声)の短縮URL
    if (url.pathname.startsWith('/broadcast/')) {
      const resolved = await resolveShortLink(
        env,
        'broadcast',
        url.pathname,
        '/broadcast/',
        shortLinkOptions(env),
      );
      if (!resolved) return new Response('not found', { status: 404 });
      if (!isOpen(await readRoom(env.SFU_STATE, resolved.room, DEFAULT_ROOM))) {
        return roomClosedPage();
      }
      const keyParam = encodeURIComponent(resolved.key);
      const roomParam = encodeURIComponent(resolved.room);
      return Response.redirect(
        `${url.origin}/broadcast.html?key=${keyParam}&room=${roomParam}`,
        302,
      );
    }

    if (
      url.pathname.startsWith('/api/sfu/') ||
      url.pathname.startsWith('/api/vrm/') ||
      url.pathname.startsWith('/api/stage/') ||
      url.pathname === '/api/avatar' ||
      url.pathname === '/api/stage'
    ) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      try {
        if (url.pathname.startsWith('/api/vrm/')) return await handleVrmApi(request, env, url);
        if (url.pathname.startsWith('/api/stage/')) {
          return await handleStageAssetApi(request, env, url);
        }
        if (url.pathname === '/api/avatar') return await handleAvatarApi(request, env, url);
        if (url.pathname === '/api/stage') return await handleStageApi(request, env, url);
        return await handleSfuApi(request, env, url);
      } catch (error) {
        return json(500, { error: String(error) });
      }
    }

    if (url.pathname.startsWith('/vrm/')) {
      if (request.method !== 'GET') {
        return new Response('method not allowed', { status: 405 });
      }
      // VRM本体の取得も認可点を通す(署名付きURLに変えるならauth.ts側だけで済む)
      if (!(await allows(env, request, url, 'vrm', DEFAULT_ROOM))) {
        return new Response('forbidden', { status: 403 });
      }
      const key = decodeURIComponent(url.pathname.slice('/vrm/'.length));
      // 会場Wi-Fiで全員が同時に読み込むので、端末のブラウザにキャッシュさせる。
      // URLに付けた v(etag) が今の中身と一致するときだけ長期キャッシュ(immutable)。
      // v が無い・古いURLは毎回 ETag で確かめる(変わっていなければ304で本体を送らない)。
      // トークン付きURLなので共有キャッシュには載せない(private)
      const object = await env.VRM_BUCKET.get(key, { onlyIf: request.headers });
      if (!object) {
        return new Response('not found', { status: 404 });
      }
      const versioned = url.searchParams.get('v') === object.etag;
      const headers = new Headers({
        'Content-Type': 'application/octet-stream',
        ETag: object.httpEtag,
        'Cache-Control': versioned
          ? 'private, max-age=31536000, immutable'
          : 'private, no-cache',
      });
      if (!('body' in object)) {
        // If-None-Match が一致した(条件に合わず本体を返さなかった)
        return new Response(null, { status: 304, headers });
      }
      headers.set('Content-Length', String(object.size));
      return new Response(object.body, { headers });
    }

    return env.ASSETS.fetch(request);
  },
};
