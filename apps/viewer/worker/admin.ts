/**
 * 運営者の管理画面のAPI(/api/admin/*、ADMIN_KEY 必須)。
 *
 * - コメント機能の許可(サービス全体で1つ)。**既定は許可しない。**
 *   電気通信事業の届出をしていない運営者が、配信者のうっかりでコメント(=他人の通信の媒介)を
 *   始めてしまわないよう、許可していない間は配信者コンソールからオンにできない
 * - ルームの開設・閉鎖と、視聴URL・配信者URLの発行(rooms.ts の台帳)
 * - ルームの一覧(配信者・視聴者の数、設定、使っているアバター・ステージ)
 * - ルームにアップロードされたVRM・ステージモデルの一覧と削除
 * - 既定のアバター(ルームでアバターを選ぶ前に配るVRM)のアップロードと切り替え。
 *   **デプロイし直さずに変えられる**(vrmFiles.ts)
 *
 * 一覧には台帳 `room:<ルーム>`(KV)に加えて、配信者の登録の写し `publisher:<ルーム>`(KV)と
 * R2 の `rooms/<ルーム>/` 接頭辞にあるルームも出す(台帳を入れる前から使われていて、
 * まだ開設の記録が無いルームを見落とさないため)
 */
import { authorize, broadcastPathFor, watchPathFor, type AuthEnv } from './auth';
import {
  DEFAULT_ROOM,
  ROOM_INDEX_PREFIX,
  ROOM_PATTERN,
  closeRoom,
  isOpen,
  openRoom,
  readRoom,
} from './rooms';
import {
  DEFAULT_AVATAR_PREFIX,
  MAX_VRM_BYTES,
  chosenDefaultVrmKey,
  defaultVrmKey,
  isDefaultAvatarKey,
  sanitizeVrmName,
  setDefaultVrmKey,
} from './vrmFiles';

export interface AdminEnv extends AuthEnv {
  VRM_BUCKET: R2Bucket;
  SFU_STATE: KVNamespace;
  PRESENCE: DurableObjectNamespace;
  /** セットアップで決めた既定VRM(管理画面で選び直していなければこれを使う) */
  DEFAULT_VRM_KEY?: string;
}

/** コメント機能を許可しているか(KV)。'1' のときだけ許可 */
const COMMENTS_POLICY_KEY = 'admin:comments-allowed';
const PUBLISHER_PREFIX = 'publisher:';
const ROOM_FILES_PREFIX = 'rooms/';

export async function commentsAllowed(kv: KVNamespace): Promise<boolean> {
  return (await kv.get(COMMENTS_POLICY_KEY)) === '1';
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function presence(env: AdminEnv, room: string): DurableObjectStub {
  return env.PRESENCE.get(env.PRESENCE.idFromName(room));
}

/** KVの接頭辞で並ぶキーを、接頭辞を外して全部集める(ページングあり) */
async function listKvNames(kv: KVNamespace, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const key of page.keys) names.push(key.name.slice(prefix.length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

/** R2の rooms/<ルーム>/ からルーム名を集める */
async function listFileRooms(bucket: R2Bucket): Promise<string[]> {
  const rooms: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: ROOM_FILES_PREFIX, delimiter: '/', cursor });
    for (const prefix of page.delimitedPrefixes) {
      rooms.push(prefix.slice(ROOM_FILES_PREFIX.length, -1));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return rooms;
}

async function knownRooms(env: AdminEnv): Promise<string[]> {
  const [indexed, publishing, withFiles] = await Promise.all([
    listKvNames(env.SFU_STATE, ROOM_INDEX_PREFIX),
    listKvNames(env.SFU_STATE, PUBLISHER_PREFIX),
    listFileRooms(env.VRM_BUCKET),
  ]);
  return [...new Set([DEFAULT_ROOM, ...indexed, ...publishing, ...withFiles])].sort();
}

/** 軽い取り直しで渡せるルーム数の上限(URLが長くなりすぎないように) */
const MAX_LISTED_ROOMS = 100;

/**
 * overview の `rooms=` を読む。無ければ null(一覧し直す)。
 * 1つでもルーム名として正しくなければ 'invalid'
 */
function parseRoomList(raw: string | null): string[] | null | 'invalid' {
  if (raw === null) return null;
  const rooms = [...new Set(raw.split(',').filter((room) => room !== ''))];
  if (rooms.length === 0 || rooms.length > MAX_LISTED_ROOMS) return 'invalid';
  return rooms.every((room) => ROOM_PATTERN.test(room)) ? rooms.sort() : 'invalid';
}

/** ルームファイルのキーとして正しいか(rooms/<ルーム>/... 以外は消させない) */
function isRoomFileKey(key: string): boolean {
  return (
    key.startsWith(ROOM_FILES_PREFIX) &&
    key.split('/').length >= 3 &&
    !key.split('/').some((part) => part === '' || part === '.' || part === '..')
  );
}

/** 配信者名(pid)の文字種。index.ts の PID_PATTERN と同じ(循環importを避けて写している) */
const ADMIN_PID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export async function handleAdminApi(request: Request, env: AdminEnv, url: URL): Promise<Response> {
  const auth = await authorize(env, request, url, { scope: 'admin', room: '' });
  if (!auth.ok) {
    return json(403, {
      error: auth.reason
        ? `Cloudflare Access のログインを確認できません: ${auth.reason}`
        : 'forbidden(Cloudflare Access のログインか管理者キーが必要です)',
    });
  }
  // Accessのログインは Cookie でも通るので、よそのサイトから送らせる書き込み(CSRF)を断る
  if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin) {
    return json(403, { error: 'forbidden(別のサイトからの操作です)' });
  }

  /**
   * 全体の状態とルーム一覧。
   *
   * `rooms=a,b,…` を付けると、ルームを一覧し直さずにそのルームの状態だけを返す(軽い取り直し)。
   * ルームの一覧は KV の list(無料枠は1日1,000回)と R2 の list を使うので、
   * 管理画面の定期の取り直しではこちらを使い、一覧し直すのは開いたとき・更新ボタン・操作の後だけにする。
   * 軽い取り直しでは、コメント許可(KV)も読まない(画面は前の値のまま)
   */
  if (request.method === 'GET' && url.pathname === '/api/admin/overview') {
    const given = parseRoomList(url.searchParams.get('rooms'));
    if (given === 'invalid') return json(400, { error: 'rooms が不正です' });
    const rooms = given ?? (await knownRooms(env));
    const statuses = await Promise.all(
      rooms.map(async (room) => {
        try {
          const res = await presence(env, room).fetch(
            `https://presence.internal/admin-status?room=${encodeURIComponent(room)}`,
          );
          const record = await readRoom(env.SFU_STATE, room, DEFAULT_ROOM, { fresh: true });
          return { room, record, ...((await res.json()) as Record<string, unknown>) };
        } catch (error) {
          return { room, error: String(error) };
        }
      }),
    );
    return json(200, {
      // 軽い取り直しでは読まない(省略したときは画面が前の値を使う)
      ...(given ? {} : { commentsAllowed: await commentsAllowed(env.SFU_STATE) }),
      // ルームを一覧し直したか(false なら rooms= で渡したルームだけ)
      listed: !given,
      // Accessでログインしていればそのメールアドレス(管理者キーで入ったときは無い)
      operator: auth.userId ?? null,
      // ROOM_SECRET が無いと、ルームごとの視聴URL・配信者URLを発行できない
      canIssueLinks: Boolean(env.ROOM_SECRET),
      rooms: statuses,
    });
  }

  // コメント機能の許可。接続中の視聴者へもすぐ反映する(禁止したら表示中のコメントも消える)
  if (request.method === 'POST' && url.pathname === '/api/admin/comments') {
    const body = (await request.json()) as { allowed?: unknown };
    if (typeof body.allowed !== 'boolean') return json(400, { error: 'allowed が必要です' });
    if (body.allowed) await env.SFU_STATE.put(COMMENTS_POLICY_KEY, '1');
    else await env.SFU_STATE.delete(COMMENTS_POLICY_KEY);
    const rooms = await knownRooms(env);
    // 新しい値をそのまま渡す。DOは読み置きを差し替えてから配り直す
    // (KVを読み直させると、読み置きの古い値や反映前の値を配ってしまうことがあるため)
    const refreshBody = JSON.stringify({ commentsAllowed: body.allowed });
    await Promise.all(
      rooms.map((room) =>
        presence(env, room)
          .fetch(`https://presence.internal/settings-refresh?room=${encodeURIComponent(room)}`, {
            method: 'POST',
            body: refreshBody,
          })
          .catch(() => undefined),
      ),
    );
    return json(200, { commentsAllowed: body.allowed });
  }

  // ルームの開設。閉鎖していたルームはURLの世代を上げて作り直す
  if (request.method === 'POST' && url.pathname === '/api/admin/rooms/open') {
    const body = (await request.json()) as { room?: unknown };
    const room = typeof body.room === 'string' ? body.room.trim() : '';
    if (!ROOM_PATTERN.test(room)) {
      return json(400, { error: 'ルーム名は英数字・-・_ の64文字以内にしてください' });
    }
    const { record, reopened } = await openRoom(env.SFU_STATE, room, DEFAULT_ROOM);
    if (reopened) {
      await presence(env, room).fetch(
        `https://presence.internal/reopen?room=${encodeURIComponent(room)}`,
        { method: 'POST' },
      );
    }
    return json(200, { room, record, reopened });
  }

  // ルームの閉鎖。台帳を閉じて新しく来る人を断り、接続中の人はDOが止める
  if (request.method === 'POST' && url.pathname === '/api/admin/rooms/close') {
    const body = (await request.json()) as { room?: unknown };
    const room = typeof body.room === 'string' ? body.room : '';
    if (!ROOM_PATTERN.test(room)) return json(400, { error: 'room が不正です' });
    const record = await closeRoom(env.SFU_STATE, room, DEFAULT_ROOM);
    if (!record) return json(404, { error: 'このルームは開設されていません' });
    await presence(env, room).fetch(
      `https://presence.internal/close?room=${encodeURIComponent(room)}`,
      { method: 'POST' },
    );
    return json(200, { room, record });
  }

  // 配信元の強制退室と、その取り消し。止め忘れた配信元(シミュレーションやブリッジ)を片付ける
  if (
    request.method === 'POST' &&
    (url.pathname === '/api/admin/rooms/kick' || url.pathname === '/api/admin/rooms/unkick')
  ) {
    const body = (await request.json()) as { room?: unknown; pid?: unknown };
    const room = typeof body.room === 'string' ? body.room : '';
    const pid = typeof body.pid === 'string' ? body.pid : '';
    if (!ROOM_PATTERN.test(room)) return json(400, { error: 'room が不正です' });
    if (!ADMIN_PID_PATTERN.test(pid)) return json(400, { error: '配信者名が不正です' });
    const kick = url.pathname.endsWith('/kick');
    const res = await presence(env, room).fetch(
      `https://presence.internal/${kick ? 'admin-kick' : 'admin-unkick'}?room=${encodeURIComponent(room)}`,
      { method: 'POST', body: JSON.stringify({ pid }) },
    );
    if (!res.ok) return json(502, { error: kick ? '強制退室に失敗しました' : '取り消しに失敗しました' });
    return json(200, { room, pid, ...((await res.json()) as Record<string, unknown>) });
  }

  // 開設中のルームの視聴URLと配信者URL(今の世代で計算する)
  if (request.method === 'GET' && url.pathname === '/api/admin/rooms/links') {
    const room = url.searchParams.get('room') ?? '';
    if (!ROOM_PATTERN.test(room)) return json(400, { error: 'room が不正です' });
    const record = await readRoom(env.SFU_STATE, room, DEFAULT_ROOM, { fresh: true });
    if (!isOpen(record)) return json(409, { error: 'このルームは開設されていません' });
    const [watch, broadcast] = await Promise.all([
      watchPathFor(env, room, DEFAULT_ROOM, record.gen),
      broadcastPathFor(env, room, record.gen),
    ]);
    if (!watch || !broadcast) {
      return json(503, { error: 'ROOM_SECRET が未設定のため、ルームのURLを発行できません' });
    }
    return json(200, {
      room,
      watch: `${url.origin}${watch}`,
      broadcast: `${url.origin}${broadcast}`,
    });
  }

  // ルームのファイル(VRM・ステージ)
  if (request.method === 'GET' && url.pathname === '/api/admin/files') {
    const room = url.searchParams.get('room') ?? '';
    if (!room || room.includes('/')) return json(400, { error: 'room が不正です' });
    const prefix = `${ROOM_FILES_PREFIX}${room}/`;
    const items: { key: string; size: number; uploaded: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.VRM_BUCKET.list({ prefix, cursor });
      for (const object of page.objects) {
        items.push({ key: object.key, size: object.size, uploaded: object.uploaded.getTime() });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return json(200, { room, items });
  }

  /**
   * ファイルの削除。使用中なら席のアバター・ステージも外す
   * (消したファイルを指したままだと、視聴者の読み込みが404で失敗し続ける)
   */
  if (request.method === 'POST' && url.pathname === '/api/admin/files/delete') {
    const body = (await request.json()) as { key?: unknown };
    const key = typeof body.key === 'string' ? body.key : '';
    if (!isRoomFileKey(key)) return json(400, { error: 'このキーは削除できません' });
    const room = key.split('/')[1]!;
    await env.VRM_BUCKET.delete(key);
    await presence(env, room).fetch(
      `https://presence.internal/forget-file?room=${encodeURIComponent(room)}`,
      { method: 'POST', body: JSON.stringify({ key }) },
    );
    return json(200, { ok: true });
  }

  // 既定のアバター: いま使っているものと、選べるもの(管理画面で上げたもの+セットアップのもの)
  if (request.method === 'GET' && url.pathname === '/api/admin/default-avatar') {
    const items: { key: string; name: string; size: number; uploaded: number; setup?: true }[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.VRM_BUCKET.list({ prefix: DEFAULT_AVATAR_PREFIX, cursor });
      for (const object of page.objects) {
        if (!isDefaultAvatarKey(object.key)) continue;
        items.push({
          key: object.key,
          name: object.key.slice(DEFAULT_AVATAR_PREFIX.length),
          size: object.size,
          uploaded: object.uploaded.getTime(),
        });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    // セットアップで入れたもの(R2のトップレベル)も選び直せるよう並べる
    const setupKey = env.DEFAULT_VRM_KEY;
    const setupObject = setupKey ? await env.VRM_BUCKET.head(setupKey) : null;
    if (setupKey && setupObject) {
      items.unshift({
        key: setupKey,
        name: setupKey,
        size: setupObject.size,
        uploaded: setupObject.uploaded.getTime(),
        setup: true,
      });
    }
    return json(200, {
      current: await defaultVrmKey(env),
      // 管理画面で選んでいるか(false ならセットアップで決めたものを使っている)
      chosen: (await chosenDefaultVrmKey(env)) !== null,
      items,
    });
  }

  // 既定のアバターのアップロード(ボディがVRM本体)。use=1 ならそのまま既定にする
  if (request.method === 'POST' && url.pathname === '/api/admin/default-avatar/upload') {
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
    const key = `${DEFAULT_AVATAR_PREFIX}${name}`;
    await env.VRM_BUCKET.put(key, request.body);
    if (url.searchParams.get('use') === '1') await setDefaultVrmKey(env, key);
    return json(200, { ok: true, key, name, size: declared });
  }

  // 既定のアバターの切り替え。key: null でセットアップで決めたものへ戻す
  if (request.method === 'POST' && url.pathname === '/api/admin/default-avatar/use') {
    const body = (await request.json()) as { key?: unknown };
    if (body.key === null) {
      await setDefaultVrmKey(env, null);
      return json(200, { ok: true, current: await defaultVrmKey(env) });
    }
    const key = typeof body.key === 'string' ? body.key : '';
    // 管理画面で上げたものか、セットアップで決めたものだけを選べる(任意のR2キーは指させない)
    if (!isDefaultAvatarKey(key) && key !== env.DEFAULT_VRM_KEY) {
      return json(400, { error: 'このキーは既定のアバターにできません' });
    }
    if (!(await env.VRM_BUCKET.head(key))) return json(404, { error: 'R2にそのVRMがありません' });
    // セットアップのものを選んだときは、記録を消して元の状態へ戻す
    await setDefaultVrmKey(env, key === env.DEFAULT_VRM_KEY ? null : key);
    return json(200, { ok: true, current: key });
  }

  // 既定のアバターの削除(管理画面で上げたものだけ。いま使っているものは消させない)
  if (request.method === 'POST' && url.pathname === '/api/admin/default-avatar/delete') {
    const body = (await request.json()) as { key?: unknown };
    const key = typeof body.key === 'string' ? body.key : '';
    if (!isDefaultAvatarKey(key)) return json(400, { error: 'このキーは削除できません' });
    if (key === (await defaultVrmKey(env))) {
      return json(409, { error: 'いま既定にしているアバターは削除できません。先に別のものを既定にしてください' });
    }
    await env.VRM_BUCKET.delete(key);
    // 前に既定だったころに席のアバターとして選ばれていれば、どのルームでも外す
    // (消したファイルを指したままだと、視聴者の読み込みが404で失敗し続ける)
    const rooms = await knownRooms(env);
    await Promise.all(
      rooms.map((room) =>
        presence(env, room)
          .fetch(`https://presence.internal/forget-file?room=${encodeURIComponent(room)}`, {
            method: 'POST',
            body: JSON.stringify({ key }),
          })
          .catch(() => undefined),
      ),
    );
    return json(200, { ok: true });
  }

  return json(404, { error: 'not found' });
}
