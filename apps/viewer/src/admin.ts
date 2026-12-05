/**
 * 運営者の管理画面(/admin)。
 *
 * - コメント機能の許可(サービス全体)。既定は許可しない
 * - ルームの開設・閉鎖と、視聴URL・配信者URL(QR付き)の表示。開設したルームだけが使える
 * - ルームの一覧(配信中か・視聴者数・設定・使っているアバターとステージ)
 * - ルームにアップロードされたVRM・ステージモデルの削除
 * - 既定のアバター(配信者が選ぶ前に配るVRM)のアップロードと切り替え
 *
 * 入り方は2つ。**Cloudflare Access で /admin と /api/admin を保護してログインする**(推奨。
 * URLに鍵が載らない)か、予備の管理者キーで /admin/<キー> から開く(Worker の ADMIN_KEY)。
 * どちらも配信者キーとは別物。APIは /api/admin/*
 */
import qrcode from 'qrcode-generator';
import type { RoomSettings, StageState } from './config';
import { eyejackUrl } from './eyejack';
import {
  VENUE_CAMERA_QUALITIES,
  VenueCameraSender,
  type VenueCameraState,
} from './venueCameraSender';

interface RoomStatus {
  room: string;
  viewers?: number;
  consoles?: number;
  publishers?: { pid: string; slot: number; updatedAt: number }[];
  /** 会場カメラが送られているか */
  camera?: { updatedAt: number } | null;
  /** 強制退室させて、再登録を断っている配信者名 */
  kicked?: { pid: string; slot: number | null; until: number }[];
  settings?: RoomSettings;
  avatars?: Record<string, { key: string; name: string }>;
  stage?: StageState;
  /** 台帳。null は未開設 */
  record?: { status: 'open' | 'closed'; gen: number; openedAt: number; closedAt?: number } | null;
  error?: string;
}

interface FileItem {
  key: string;
  size: number;
  uploaded: number;
}

/**
 * 状態(配信者・視聴者の数など)の定期の取り直し。ルームの一覧はし直さない(軽い取り直し)。
 * ルームの一覧し直しは KV の list を使い、無料枠が1日1,000回しかないので、
 * 開いたとき・更新ボタン・ルームの開設や閉鎖などの操作の後・しばらく裏にあったタブが前に戻ったときだけにする
 */
const REFRESH_MS = 15000;
/** タブが前に戻ったとき、前の一覧し直しからこれだけ経っていれば一覧し直す */
const RELIST_AFTER_HIDDEN_MS = 5 * 60 * 1000;

const KEY_STORAGE_KEY = 'xroomcast.admin.key';

/** URLのキー。消したあとの再読み込みでも使えるよう、このタブの間だけ覚えておく */
function readKey(): string {
  const fromUrl = new URLSearchParams(location.search).get('key');
  try {
    if (fromUrl) sessionStorage.setItem(KEY_STORAGE_KEY, fromUrl);
    return fromUrl ?? sessionStorage.getItem(KEY_STORAGE_KEY) ?? '';
  } catch {
    return fromUrl ?? '';
  }
}

const key = readKey();
// キーをアドレスバーと履歴に残さない(画面共有や後ろからの覗き見で漏れないように)
history.replaceState(null, '', location.pathname);

const statusEl = document.getElementById('status') as HTMLDivElement;
const policyEl = document.getElementById('c-policy') as HTMLDivElement;
const allowButton = document.getElementById('c-allow') as HTMLButtonElement;
const denyButton = document.getElementById('c-deny') as HTMLButtonElement;
const roomsEl = document.getElementById('rooms') as HTMLDivElement;
const emptyEl = document.getElementById('r-empty') as HTMLParagraphElement;
const reloadButton = document.getElementById('r-reload') as HTMLButtonElement;
const updatedEl = document.getElementById('r-updated') as HTMLSpanElement;
const versionEl = document.getElementById('app-version');
if (versionEl) versionEl.textContent = `XRoomCast v${__APP_VERSION__}`;

const newRoomInput = document.getElementById('r-new') as HTMLInputElement;
const openRoomButton = document.getElementById('r-open') as HTMLButtonElement;
const qrStage = document.getElementById('qr-stage') as HTMLDivElement;
const qrStageTitle = document.getElementById('qr-stage-title') as HTMLDivElement;
const qrStageImage = document.getElementById('qr-stage-image') as HTMLDivElement;
const qrStageUrl = document.getElementById('qr-stage-url') as HTMLDivElement;

/** ファイル一覧を開いているルーム(更新しても開いたままにする) */
const openFiles = new Set<string>();
/** URLとQRを開いているルーム */
const openLinks = new Set<string>();
/** ROOM_SECRET があり、ルームのURLを発行できるか */
let canIssueLinks = true;
let latestRooms: RoomStatus[] = [];
/** 最後にルームを一覧し直した時刻(0 はまだ) */
let lastListedAt = 0;

function setStatus(text: string, error = false): void {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', error);
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      // Accessでログインしていれば、認証はCookieに載って届く(キーは要らない)
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${path} が失敗 (${res.status})`);
  return data;
}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.ceil(bytes / 1024)} KB`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text; // textContentなのでルーム名等は無害化される
  return element;
}

function renderPolicy(allowed: boolean): void {
  policyEl.textContent = allowed
    ? '許可しています(各ルームで配信者がオンにできます)'
    : '許可していません(どのルームでもコメントは使えません)';
  policyEl.className = `policy ${allowed ? 'on' : 'off'}`;
  allowButton.classList.toggle('on', allowed);
  denyButton.classList.toggle('on', !allowed);
}

/** そのファイルを使っている席・ステージ */
function usageOf(room: RoomStatus, fileKey: string): string[] {
  const uses: string[] = [];
  for (const [slot, avatar] of Object.entries(room.avatars ?? {})) {
    if (avatar.key === fileKey) uses.push(`席${slot}のアバター`);
  }
  if (room.stage?.source === 'model' && room.stage.key === fileKey) uses.push('ステージ');
  return uses;
}

async function renderFiles(room: RoomStatus, list: HTMLUListElement): Promise<void> {
  list.replaceChildren(el('li', 'empty', '読み込み中...'));
  try {
    const { items } = await api<{ items: FileItem[] }>(
      `/api/admin/files?room=${encodeURIComponent(room.room)}`,
    );
    list.replaceChildren();
    if (items.length === 0) list.append(el('li', 'empty', 'ファイルはありません'));
    for (const item of items) {
      const li = el('li');
      const relative = item.key.slice(`rooms/${room.room}/`.length);
      const kind = relative.startsWith('stage/') ? '🎪' : '🧍';
      li.append(el('span', 'name', `${kind} ${relative}`));
      li.append(el('span', 'size', formatSize(item.size)));
      const uses = usageOf(room, item.key);
      if (uses.length > 0) li.append(el('span', 'used', `使用中: ${uses.join('・')}`));
      const remove = el('button', 'danger', '削除');
      remove.addEventListener('click', () => {
        const warning =
          uses.length > 0 ? `\n\n使用中です(${uses.join('・')})。削除すると外れます。` : '';
        if (!confirm(`「${relative}」を削除しますか？元に戻せません。${warning}`)) return;
        remove.disabled = true;
        void api('/api/admin/files/delete', {
          method: 'POST',
          body: JSON.stringify({ key: item.key }),
        })
          .then(() => refresh({ relist: false }))
          .catch((error: unknown) => {
            remove.disabled = false;
            setStatus(String(error instanceof Error ? error.message : error), true);
          });
      });
      li.append(remove);
      list.append(li);
    }
  } catch (error) {
    list.replaceChildren(el('li', 'empty', `読み込めませんでした: ${String(error)}`));
  }
}

/** QRの画像。誤り訂正はL(模様が粗く、画面越しやHMDのカメラで読みやすい) */
function qrImage(text: string, cellSize: number): HTMLElement {
  const qr = qrcode(0, 'L');
  qr.addData(text);
  qr.make();
  const holder = el('div', 'qr');
  holder.innerHTML = qr.createImgTag(cellSize, 0); // 中身は自前で生成したdata URLの<img>だけ
  return holder;
}

function showQrStage(title: string, text: string, secret: boolean): void {
  qrStageTitle.textContent = title;
  qrStageImage.replaceChildren(qrImage(text, 10));
  // 配信者URLは画面に文字で出さない(QRを映すのは読み取る瞬間だけにする)
  qrStageUrl.textContent = secret ? '' : text;
  qrStage.classList.toggle('secret', secret);
  qrStage.hidden = false;
}

function closeQrStage(): void {
  qrStage.hidden = true;
  qrStageImage.replaceChildren(); // 配信者URLのQRを残さない
}
qrStage.addEventListener('click', closeQrStage);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !qrStage.hidden) closeQrStage();
});

/** ひとつのURL(コピー・小さいQR・全画面QR) */
function linkBlock(label: string, link: string, secret: boolean): HTMLElement {
  const block = el('div', 'link');
  block.append(el('div', secret ? 'link-label secret' : 'link-label', label));
  const row = el('div', 'row');
  const input = el('input');
  input.readOnly = true;
  input.value = link;
  const copy = el('button', undefined, 'コピー');
  copy.addEventListener('click', () => {
    void navigator.clipboard.writeText(link).then(() => {
      copy.textContent = 'コピーしました';
      window.setTimeout(() => (copy.textContent = 'コピー'), 1500);
    });
  });
  const big = el('button', undefined, 'QRを大きく表示');
  big.addEventListener('click', () => showQrStage(label, link, secret));
  row.append(input, copy, big);
  block.append(row);
  if (!secret) block.append(qrImage(link, 3));
  return block;
}

async function renderLinks(room: RoomStatus, panel: HTMLElement): Promise<void> {
  panel.replaceChildren(el('div', 'empty', '読み込み中...'));
  try {
    const links = await api<{ watch: string; broadcast: string }>(
      `/api/admin/rooms/links?room=${encodeURIComponent(room.room)}`,
    );
    panel.replaceChildren(
      linkBlock('視聴URL(視聴者に配る)', links.watch, false),
      // iOS の Safari は AR 非対応なので、AR で見せたいときはこちらを配る(中身は同じ視聴URL)
      linkBlock('iPhone・iPad の AR 用(EyeJack X 経由)', eyejackUrl(links.watch), false),
    );
    // 配信者URLは配信を操作できる鍵なので、押したときだけ出す
    const reveal = el('button', 'danger', '配信者URLを表示する(配信者だけに渡す鍵)');
    reveal.addEventListener('click', () => {
      reveal.replaceWith(
        linkBlock('配信者URL(配信を操作できる鍵。人に見せない)', links.broadcast, true),
      );
    });
    panel.append(reveal);
  } catch (error) {
    panel.replaceChildren(
      el('div', 'empty', String(error instanceof Error ? error.message : error)),
    );
  }
}

/** 配信元の強制退室と、その取り消し */
async function kickPublisher(room: string, pid: string, undo: boolean): Promise<void> {
  try {
    const result = await api<{ left?: number | null }>(
      `/api/admin/rooms/${undo ? 'unkick' : 'kick'}`,
      { method: 'POST', body: JSON.stringify({ room, pid }) },
    );
    await refresh({ relist: false });
    setStatus(
      undo
        ? `「${pid}」の退室を取り消しました(同じ名前で配信し直せます)`
        : typeof result.left === 'number'
          ? `「${pid}」を退室させ、席${result.left}を空けました(10分間は同じ名前で配信できません)`
          : `「${pid}」は配信していませんでした(10分間は同じ名前で配信できません)`,
    );
  } catch (error) {
    setStatus(String(error instanceof Error ? error.message : error), true);
  }
}

async function changeRoom(room: string, action: 'open' | 'close'): Promise<void> {
  try {
    const result = await api<{ reopened?: boolean }>(`/api/admin/rooms/${action}`, {
      method: 'POST',
      body: JSON.stringify({ room }),
    });
    if (action === 'open')
      openLinks.add(room); // 開設したらそのままURLを見せる
    else openLinks.delete(room);
    await refresh();
    if (result.reopened) setStatus(`ルーム「${room}」を再開設しました(URLは新しくなりました)`);
  } catch (error) {
    setStatus(String(error instanceof Error ? error.message : error), true);
  }
}

function renderRooms(rooms: RoomStatus[]): void {
  roomsEl.replaceChildren();
  emptyEl.hidden = rooms.length > 0;
  // 配信中のルームを先に、次に開設中、視聴者の多い順
  const rank = (r: RoomStatus): number => (r.record?.status === 'open' ? 0 : 1);
  const sorted = [...rooms].sort(
    (a, b) =>
      (b.publishers?.length ?? 0) - (a.publishers?.length ?? 0) ||
      rank(a) - rank(b) ||
      (b.viewers ?? 0) - (a.viewers ?? 0) ||
      a.room.localeCompare(b.room),
  );
  for (const room of sorted) {
    const live = (room.publishers?.length ?? 0) > 0;
    const card = el('div', `room${live ? ' live' : ''}`);
    const head = el('div', 'room-head');
    head.append(el('span', 'room-name', room.room));
    const status = room.record?.status ?? 'none';
    head.append(
      status === 'open'
        ? el('span', 'badge open', '開設中')
        : el('span', 'badge', status === 'closed' ? '閉鎖' : '未開設'),
    );
    if (live) head.append(el('span', 'badge live', '● 配信中'));
    if (room.camera) head.append(el('span', 'badge', '📷 会場カメラ'));
    head.append(el('span', 'badge', `視聴者 ${room.viewers ?? 0}`));
    if (room.consoles) head.append(el('span', 'badge', `配信者コンソール ${room.consoles}`));
    if (room.settings?.chat) head.append(el('span', 'badge chat', 'コメントあり'));
    // 閉鎖は内部で停止も立てるので、閉鎖中は重ねて出さない
    if (room.settings?.stopped && status !== 'closed') {
      head.append(el('span', 'badge live', '緊急停止中'));
    }
    card.append(head);

    if (room.error) {
      card.append(el('div', 'room-meta', `状態を取得できませんでした: ${room.error}`));
    } else {
      const meta: string[] = [];
      if (room.publishers?.length) {
        meta.push(`配信元: ${room.publishers.map((p) => `席${p.slot}=${p.pid}`).join(' / ')}`);
      }
      const avatars = Object.entries(room.avatars ?? {});
      meta.push(
        `アバター: ${avatars.length ? avatars.map(([slot, a]) => `席${slot}=${a.name}`).join(' / ') : 'なし'}`,
      );
      const stage = room.stage;
      meta.push(
        `ステージ: ${stage?.source === 'model' ? (stage.name ?? 'モデル') : stage?.source === 'none' ? 'なし' : '組み込みの装飾'}`,
      );
      if (room.settings) {
        const s = room.settings;
        meta.push(
          `視聴: ${s.access === 'invite' ? '招待制' : '誰でも'} / 上限: ${s.capacity ?? '無制限'}`,
        );
      }
      const metaEl = el('div', 'room-meta');
      for (const line of meta) metaEl.append(el('div', undefined, line));
      card.append(metaEl);

      // 配信元ごとの強制退室。止め忘れた配信元(シミュレーション・ブリッジ)をここで片付ける
      const seats = el('div', 'row');
      for (const p of room.publishers ?? []) {
        const button = el('button', 'danger', `席${p.slot}「${p.pid}」を強制退室`);
        button.addEventListener('click', () => {
          const message =
            `ルーム「${room.room}」の席${p.slot}「${p.pid}」を強制退室させますか？\n\n` +
            'アバターと声が視聴者の画面から消えます。\n' +
            '10分間は同じ名前で配信し直せません(止め忘れたブリッジが戻ってこないように)。\n' +
            '本人が配信を続けているなら、配信者側にはエラーが出ます。';
          if (confirm(message)) void kickPublisher(room.room, p.pid, false);
        });
        seats.append(button);
      }
      for (const k of room.kicked ?? []) {
        const minutes = Math.max(1, Math.ceil((k.until - Date.now()) / 60000));
        const button = el('button', undefined, `「${k.pid}」の退室を取り消す(あと${minutes}分)`);
        button.addEventListener('click', () => void kickPublisher(room.room, k.pid, true));
        seats.append(button);
      }
      if (seats.childElementCount > 0) card.append(seats);
    }

    const row = el('div', 'row');
    const filesButton = el(
      'button',
      undefined,
      openFiles.has(room.room) ? 'ファイルを閉じる' : 'ファイル',
    );
    const list = el('ul', 'files');
    list.hidden = !openFiles.has(room.room);
    filesButton.addEventListener('click', () => {
      if (openFiles.has(room.room)) {
        openFiles.delete(room.room);
        list.hidden = true;
        filesButton.textContent = 'ファイル';
      } else {
        openFiles.add(room.room);
        list.hidden = false;
        filesButton.textContent = 'ファイルを閉じる';
        void renderFiles(room, list);
      }
    });
    const linksPanel = el('div', 'links');
    linksPanel.hidden = true;
    if (status === 'open') {
      const linksButton = el(
        'button',
        'primary',
        openLinks.has(room.room) ? 'URLを閉じる' : 'URLとQR',
      );
      linksButton.disabled = !canIssueLinks;
      if (!canIssueLinks) linksButton.title = 'ROOM_SECRET が未設定のため発行できません';
      linksButton.addEventListener('click', () => {
        if (openLinks.has(room.room)) {
          openLinks.delete(room.room);
          linksPanel.hidden = true;
          linksButton.textContent = 'URLとQR';
        } else {
          openLinks.add(room.room);
          linksPanel.hidden = false;
          linksButton.textContent = 'URLを閉じる';
          void renderLinks(room, linksPanel);
        }
      });
      const closeButton = el('button', 'danger', '閉鎖');
      closeButton.addEventListener('click', () => {
        const message =
          `ルーム「${room.room}」を閉鎖しますか？\n\n` +
          '配信・視聴・アップロードができなくなり、接続中の人も切断されます。ファイルは残ります。\n' +
          'もう一度開設すると、視聴URL・配信者URLは新しくなります(今のURLは使えなくなります)。';
        if (confirm(message)) void changeRoom(room.room, 'close');
      });
      row.append(linksButton, filesButton, closeButton);
      if (openLinks.has(room.room) && canIssueLinks) {
        linksPanel.hidden = false;
        void renderLinks(room, linksPanel);
      }
    } else {
      const openButton = el('button', 'primary', status === 'closed' ? '再開設' : '開設');
      openButton.addEventListener('click', () => void changeRoom(room.room, 'open'));
      row.append(openButton, filesButton);
    }
    card.append(row, linksPanel, list);
    if (openFiles.has(room.room)) void renderFiles(room, list);
    roomsEl.append(card);
  }
}

// ---- 会場カメラ ----
// 管理用PCのWebカメラの映像を、選んだルームの配信者にだけ送る(venueCameraSender.ts)
const cameraStatusEl = document.getElementById('vc-status') as HTMLDivElement;
const cameraRoomSelect = document.getElementById('vc-room') as HTMLSelectElement;
const cameraDeviceSelect = document.getElementById('vc-device') as HTMLSelectElement;
const cameraQualitySelect = document.getElementById('vc-quality') as HTMLSelectElement;
const cameraOpenButton = document.getElementById('vc-open') as HTMLButtonElement;
const cameraStartButton = document.getElementById('vc-start') as HTMLButtonElement;
const cameraStopButton = document.getElementById('vc-stop') as HTMLButtonElement;
const cameraPreview = document.getElementById('vc-preview') as HTMLVideoElement;
const cameraSender = new VenueCameraSender(() =>
  key ? { Authorization: `Bearer ${key}` } : ({} as Record<string, string>),
);
let cameraState: VenueCameraState = 'idle';
/** 直近の状態の補足(一覧の定期更新で描き直しても消えないように覚えておく) */
let cameraMessage: string | undefined;

const CAMERA_STATE_TEXT: Record<VenueCameraState, string> = {
  idle: '止まっています',
  starting: '接続しています…',
  live: '送っています',
  error: 'うまく送れていません',
};

function renderCameraState(): void {
  const message = cameraMessage;
  const room = cameraSender.activeRoom;
  const base = CAMERA_STATE_TEXT[cameraState];
  cameraStatusEl.textContent =
    (room && cameraState !== 'idle' ? `ルーム「${room}」の配信者へ: ${base}` : base) +
    (message ? `(${message})` : '');
  const sending = cameraState !== 'idle';
  cameraStartButton.disabled = !cameraSender.previewStream || !cameraRoomSelect.value;
  cameraStartButton.textContent = sending ? '送り先を切り替える' : '配信者に送る';
  cameraStopButton.disabled = !sending && !cameraSender.previewStream;
}

cameraSender.onState = (state, message) => {
  cameraState = state;
  cameraMessage = message;
  renderCameraState();
};

/** 送り先に選べるのは開設中のルームだけ */
function refreshCameraRooms(): void {
  const current = cameraRoomSelect.value || cameraSender.activeRoom || '';
  const rooms = latestRooms.filter((r) => r.record?.status === 'open').map((r) => r.room);
  cameraRoomSelect.replaceChildren(
    ...(rooms.length ? rooms : ['']).map((room) => {
      const option = el('option', undefined, room || '(開設中のルームがありません)');
      option.value = room;
      return option;
    }),
  );
  if (rooms.includes(current)) cameraRoomSelect.value = current;
  renderCameraState();
}

/** カメラの一覧。名前はカメラの使用を許可したあとでないと取れない */
async function refreshCameraDevices(): Promise<void> {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === 'videoinput',
  );
  const current = cameraDeviceSelect.value;
  cameraDeviceSelect.replaceChildren(
    ...devices.map((d, i) => {
      const option = el('option', undefined, d.label || `カメラ ${i + 1}`);
      option.value = d.deviceId;
      return option;
    }),
  );
  if (devices.some((d) => d.deviceId === current)) cameraDeviceSelect.value = current;
}

async function openCamera(): Promise<void> {
  try {
    const quality =
      VENUE_CAMERA_QUALITIES[cameraQualitySelect.value as keyof typeof VENUE_CAMERA_QUALITIES] ??
      VENUE_CAMERA_QUALITIES['720p'];
    const stream = await cameraSender.openCamera(cameraDeviceSelect.value || null, quality);
    cameraPreview.srcObject = stream;
    cameraPreview.hidden = false;
    await refreshCameraDevices();
    const track = stream.getVideoTracks()[0];
    const deviceId = track?.getSettings().deviceId;
    if (deviceId) cameraDeviceSelect.value = deviceId;
    renderCameraState();
  } catch (error) {
    setStatus(
      `カメラを開けませんでした: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }
}

cameraOpenButton.addEventListener('click', () => void openCamera());
// 送信中にカメラや画質を変えたら、その場で差し替える(配信者側はつなぎ直さない)
cameraDeviceSelect.addEventListener('change', () => {
  if (cameraSender.previewStream) void openCamera();
});
cameraQualitySelect.addEventListener('change', () => {
  if (cameraSender.previewStream) void openCamera();
});
cameraRoomSelect.addEventListener('change', () => renderCameraState());
cameraStartButton.addEventListener('click', () => {
  const room = cameraRoomSelect.value;
  if (!room) return;
  void cameraSender.start(room).finally(() => void refresh({ relist: false }));
});
cameraStopButton.addEventListener('click', () => {
  void cameraSender.stop().finally(() => {
    cameraSender.closeCamera();
    cameraPreview.srcObject = null;
    cameraPreview.hidden = true;
    renderCameraState();
    void refresh({ relist: false });
  });
});
void refreshCameraDevices().catch(() => {});

// ---- 既定のアバター ----
const defaultCurrentEl = document.getElementById('d-current') as HTMLDivElement;
const defaultFileInput = document.getElementById('d-file') as HTMLInputElement;
const defaultUploadButton = document.getElementById('d-upload') as HTMLButtonElement;
const defaultListEl = document.getElementById('d-list') as HTMLUListElement;

interface DefaultAvatarItem extends FileItem {
  name: string;
  /** セットアップのウィザードで入れたもの */
  setup?: boolean;
}

function errorText(error: unknown): string {
  return String(error instanceof Error ? error.message : error);
}

async function useDefaultAvatar(itemKey: string): Promise<void> {
  await api('/api/admin/default-avatar/use', {
    method: 'POST',
    body: JSON.stringify({ key: itemKey }),
  });
  await refreshDefaultAvatar();
}

async function refreshDefaultAvatar(): Promise<void> {
  try {
    const data = await api<{ current: string | null; items: DefaultAvatarItem[] }>(
      '/api/admin/default-avatar',
    );
    const current = data.items.find((item) => item.key === data.current);
    defaultCurrentEl.textContent = data.current
      ? `いまの既定: ${current?.name ?? data.current}`
      : 'まだ決まっていません(VRMをアップロードしてください)';
    defaultCurrentEl.className = `policy ${data.current ? 'on' : 'off'}`;

    defaultListEl.replaceChildren();
    for (const item of data.items) {
      const li = el('li');
      li.append(el('span', 'name', `🧍 ${item.name}`));
      if (item.setup) li.append(el('span', 'setup', 'セットアップ'));
      li.append(el('span', 'size', formatSize(item.size)));
      if (item.key === data.current) {
        li.append(el('span', 'used', '既定にしています'));
      } else {
        const use = el('button', undefined, '既定にする');
        use.addEventListener('click', () => {
          use.disabled = true;
          void useDefaultAvatar(item.key).catch((error: unknown) => {
            use.disabled = false;
            setStatus(errorText(error), true);
          });
        });
        li.append(use);
      }
      // セットアップのもの(R2のトップレベル)と、いま既定のものは消させない
      if (!item.setup && item.key !== data.current) {
        const remove = el('button', 'danger', '削除');
        remove.addEventListener('click', () => {
          if (!confirm(`「${item.name}」を削除しますか？元に戻せません。`)) return;
          remove.disabled = true;
          void api('/api/admin/default-avatar/delete', {
            method: 'POST',
            body: JSON.stringify({ key: item.key }),
          })
            .then(() => refreshDefaultAvatar())
            .catch((error: unknown) => {
              remove.disabled = false;
              setStatus(errorText(error), true);
            });
        });
        li.append(remove);
      }
      defaultListEl.append(li);
    }
  } catch (error) {
    defaultCurrentEl.textContent = `読み込めませんでした: ${errorText(error)}`;
    defaultCurrentEl.className = 'policy off';
  }
}

defaultFileInput.addEventListener('change', () => {
  defaultUploadButton.disabled = !defaultFileInput.files?.length;
});
defaultUploadButton.addEventListener('click', () => {
  const file = defaultFileInput.files?.[0];
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.vrm')) {
    setStatus('.vrm のファイルを選んでください', true);
    return;
  }
  defaultUploadButton.disabled = true;
  defaultUploadButton.textContent = 'アップロード中...';
  // 本体をそのまま送る(api() は JSON 用なので使わない)
  void fetch(`/api/admin/default-avatar/upload?name=${encodeURIComponent(file.name)}&use=1`, {
    method: 'POST',
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      'Content-Type': 'application/octet-stream',
    },
    body: file,
  })
    .then(async (res) => {
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `アップロードに失敗しました (${res.status})`);
      defaultFileInput.value = '';
      setStatus(`「${file.name}」を既定のアバターにしました`);
      await refreshDefaultAvatar();
    })
    .catch((error: unknown) => setStatus(errorText(error), true))
    .finally(() => {
      defaultUploadButton.textContent = 'アップロードして既定にする';
      defaultUploadButton.disabled = !defaultFileInput.files?.length;
    });
});

/**
 * 一覧と状態を取り直す。`relist: false` なら、いま並んでいるルームの状態だけを取り直す
 * (ルームの一覧し直しと、コメント許可の読み直しをしない)。まだ一覧が無ければ一覧し直す
 */
async function refresh(options: { relist?: boolean } = {}): Promise<void> {
  const known = latestRooms.map((r) => r.room);
  const relist = options.relist !== false || known.length === 0;
  const path = relist
    ? '/api/admin/overview'
    : `/api/admin/overview?rooms=${encodeURIComponent(known.join(','))}`;
  try {
    const data = await api<{
      commentsAllowed?: boolean;
      operator?: string | null;
      canIssueLinks?: boolean;
      rooms: RoomStatus[];
    }>(path);
    if (relist) lastListedAt = Date.now();
    if (typeof data.commentsAllowed === 'boolean') renderPolicy(data.commentsAllowed);
    canIssueLinks = data.canIssueLinks !== false;
    latestRooms = data.rooms;
    refreshCameraRooms();
    renderRooms(latestRooms);
    const live = latestRooms.filter((r) => (r.publishers?.length ?? 0) > 0).length;
    const opened = latestRooms.filter((r) => r.record?.status === 'open').length;
    const who = data.operator ? `${data.operator} でログイン中 / ` : '';
    setStatus(`${who}開設中のルーム ${opened} 件(配信中 ${live} 件)`);
    updatedEl.textContent = `${new Date().toLocaleTimeString()} 時点`;
  } catch (error) {
    setStatus(String(error instanceof Error ? error.message : error), true);
  }
}

async function setPolicy(allowed: boolean): Promise<void> {
  if (
    allowed &&
    !confirm(
      'コメント機能を許可しますか？\n\n視聴者どうしのコメントは、他人の通信の媒介にあたる場合があります。必要な届出などを済ませている場合だけ許可してください。',
    )
  ) {
    return;
  }
  allowButton.disabled = denyButton.disabled = true;
  try {
    const data = await api<{ commentsAllowed: boolean }>('/api/admin/comments', {
      method: 'POST',
      body: JSON.stringify({ allowed }),
    });
    renderPolicy(data.commentsAllowed);
    await refresh();
  } catch (error) {
    setStatus(String(error instanceof Error ? error.message : error), true);
  } finally {
    allowButton.disabled = denyButton.disabled = false;
  }
}

allowButton.addEventListener('click', () => void setPolicy(true));
denyButton.addEventListener('click', () => void setPolicy(false));
reloadButton.addEventListener('click', () => void refresh());
openRoomButton.addEventListener('click', () => {
  const room = newRoomInput.value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(room)) {
    setStatus('ルーム名は英数字・-・_ の64文字以内にしてください', true);
    return;
  }
  newRoomInput.value = '';
  void changeRoom(room, 'open');
});
newRoomInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) openRoomButton.click();
});

// キーが無くても試す(Accessでログインしていれば通る)。断られたら理由がそのまま出る
void refresh();
void refreshDefaultAvatar();
/** ファイル一覧やURLを見ている最中に並びが変わらないよう、開いていないときだけ自動更新する */
function isBusy(): boolean {
  return openFiles.size > 0 || openLinks.size > 0 || !qrStage.hidden;
}
window.setInterval(() => {
  if (!isBusy() && document.visibilityState === 'visible') void refresh({ relist: false });
}, REFRESH_MS);
// しばらく裏にあったタブが前に戻ったら、ルームを一覧し直す(ほかの管理画面で開設されたルームを拾う)。
// それ以外は定期の取り直しに任せる
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || isBusy()) return;
  if (Date.now() - lastListedAt >= RELIST_AFTER_HIDDEN_MS) void refresh();
});
