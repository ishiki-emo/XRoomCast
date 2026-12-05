/**
 * VMCブリッジの本体(実装仕様書 §5 Phase 2b)。
 * UDPでVMC(OSC)を受信 → Head/両手をFK合成+座標系変換(§7)→ §6形式に
 * シリアライズ → Cloudflare Realtime SFU へ配信する(開発用には同居のWebSocketサーバーへも)。
 * 送信レート: ポーズ30Hz、表情・手指15Hz(受信レートが高くても間引く)。
 *
 * コンソール版(index.ts)とデスクトップアプリ(apps/bridge-app)の両方から使えるよう、
 * 「受信を始める(startBridge)」「配信先へつなぐ(connect)・切る(disconnect)」「いまの状態(getStatus)」に分けてある。
 * 1つのプロセスで1つだけ動かす前提(状態はモジュールに持つ)
 */
import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSea } from 'node:sea';
import { WebSocketServer, WebSocket } from 'ws';
import {
  encodePacket,
  type BodySection,
  type DictionaryEntry,
  type ExpressionEntry,
  type Packet,
  type PoseNode,
} from '@xroomcast/protocol';
import { unityToThreePos, unityToThreeQuat } from './math.js';
import type { Quat, Vec3 } from '@xroomcast/protocol';
import { VmcSkeleton } from './skeleton.js';
import { normalizeBlendName } from './blendNames.js';
import { startVmcReceiver } from './vmcReceiver.js';
import { DATA_CHANNEL_NAME, DirectSfuApi, SfuPublisher, WorkerSfuApi } from './sfu.js';
import { savedBodyMode, saveBodyMode, type BodyMode, type BridgeSettings } from './settings.js';

export const VMC_PORT = Number(process.env.VMC_PORT ?? 39539);
const WS_PORT = Number(process.env.WS_PORT ?? 8080);
const POSE_INTERVAL_MS = 1000 / 30;

// ---- 受信状態 ----
const skeleton = new VmcSkeleton();
/** Blend/Applyで確定した表情値(VRM1.0名) */
const blendCommitted = new Map<string, number>();
/** Blend/Valで届いた未確定の表情値 */
const blendPending = new Map<string, number>();
/** 表情名 → ワイヤ上の表情ID */
const dictionary = new Map<string, number>();
let dictionaryDirty = false;
/** 前回送信した量子化済み表情値(デルタ送信用) */
const lastSentExpression = new Map<number, number>();

const stats = { received: 0, sent: 0, bytes: 0, suppressed: 0 };

/**
 * フレームアトミック化: VMCはボーン群を複数UDPパケットに分けて送るため、
 * 受信の途中でFK合成すると新旧フレーム混成の破綻ポーズができる。
 * /VMC/Ext/T(フレーム区切り)まで溜めてから一括反映する。
 * 区切りを送らない送信元のために、1秒以上区切りが来なければ即時反映へフォールバック
 */
const pendingBones = new Map<string, { pos: Vec3; rot: Quat }>();
let lastFrameMarkerAt = -Infinity;
/** 最後にボーンデータを受信した時刻。途絶えたら送信も止める(視聴側の停止中表示のため) */
let lastBoneReceivedAt = -Infinity;
const SOURCE_STALE_MS = 2000;
let sourceWasLive = false;

/** VMC送信元(addr:port)→最終受信時刻。複数送信元の混線検出用 */
const senders = new Map<string, number>();

/**
 * スパイクフィルタ: 1tick(約33ms)で0.4m以上跳んだ位置は誤検出とみなし前回値を保持する。
 * 3tick連続で跳び先に居続けたら本物の移動として受理する(遅延100ms相当)
 */
const SPIKE_THRESHOLD_M = 0.4;
const SPIKE_ACCEPT_TICKS = 3;

function createSpikeFilter(label: string) {
  let last: Vec3 | null = null;
  let outlierTicks = 0;
  return (pos: Vec3): Vec3 => {
    if (last === null) {
      last = pos;
      return pos;
    }
    const d = Math.hypot(pos[0] - last[0], pos[1] - last[1], pos[2] - last[2]);
    if (d > SPIKE_THRESHOLD_M) {
      outlierTicks += 1;
      if (outlierTicks < SPIKE_ACCEPT_TICKS) {
        stats.suppressed += 1;
        return last;
      }
      console.log(`[filter] ${label} の大きな移動(${d.toFixed(2)}m)を受理(${outlierTicks}tick継続)`);
    }
    outlierTicks = 0;
    last = pos;
    return pos;
  };
}

const spikeFilters = {
  head: createSpikeFilter('Head'),
  leftHand: createSpikeFilter('LeftHand'),
  rightHand: createSpikeFilter('RightHand'),
  hips: createSpikeFilter('Hips'),
  leftFoot: createSpikeFilter('LeftFoot'),
  rightFoot: createSpikeFilter('RightFoot'),
};

/** 体の送り方(startBridge で保存した値を読む) */
let bodyMode: BodyMode = 'upper';

/** 体の送り方を変えて保存する(次の起動でも同じ) */
export function setBodyMode(mode: BodyMode): void {
  if (mode === bodyMode) return;
  bodyMode = mode;
  try {
    saveBodyMode(mode);
  } catch (error) {
    console.warn('[設定] 体の送り方を保存できませんでした:', error);
  }
  console.log(`[設定] 体の送り方: ${mode === 'full' ? '全身(腰・ひざ・足も送る)' : '上半身だけ'}`);
}

export function getBodyMode(): BodyMode {
  return bodyMode;
}

function dictionaryId(name: string): number {
  let id = dictionary.get(name);
  if (id === undefined) {
    if (dictionary.size >= 256) {
      console.warn(`[bridge] 表情辞書が256件を超えたため無視: ${name}`);
      return -1;
    }
    id = dictionary.size;
    dictionary.set(name, id);
    dictionaryDirty = true;
    console.log(`[bridge] 表情を登録: id=${id} name=${name}`);
  }
  return id;
}

// ---- Cloudflare Realtime SFU(Phase 2c) ----
// 設定(配信者URL)が決まってから始める。それまでもVMCの受信は進めておく
let settings: BridgeSettings | null = null;
let publisher: SfuPublisher | null = null;
/** ローカルのSFU中継API用。開発用(App Secretで直接)のときだけある */
let directApi: DirectSfuApi | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
/** 登録して割り当てられた席(まだなら null) */
let slot: number | null = null;
/** 直近の1秒の受信数(状態の表示用) */
let receivedPerSecond = 0;
/** 直近の配信先への登録の失敗(状態の表示用。成功したら消す) */
let registrationError: string | null = null;

/**
 * パブリッシャー登録の宛先と資格情報。配布版は配信者キー、開発用は BRIDGE_TOKEN。
 * 開発用で VIEWER_ORIGIN / BRIDGE_TOKEN が無ければ登録しない(ローカルのWSだけで使う)
 */
function registration(): { origin: string; token: string; room: string; pid: string } | null {
  if (!settings) return null;
  if (settings.mode === 'worker') {
    return { origin: settings.origin, token: settings.key, room: settings.room, pid: settings.pid };
  }
  if (!settings.viewerOrigin || !settings.bridgeToken) return null;
  return {
    origin: settings.viewerOrigin,
    token: settings.bridgeToken,
    room: settings.room,
    pid: settings.pid,
  };
}

async function postPublisher(sessionId: string | null): Promise<{ slot?: number }> {
  const target = registration();
  if (!target) return {};
  const res = await fetch(`${target.origin}/api/sfu/publisher?room=${encodeURIComponent(target.room)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
    },
    // pid は席(slot)の識別子。再接続しても同じ席に戻る鍵になる
    body: JSON.stringify({ sessionId, pid: target.pid }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return (await res.json().catch(() => ({}))) as { slot?: number };
}

async function registerPublisher(): Promise<void> {
  const target = registration();
  if (!target || !publisher?.sessionId) return;
  try {
    const data = await postPublisher(publisher.sessionId);
    slot = typeof data.slot === 'number' ? data.slot : null;
    registrationError = null;
    const seat = slot !== null ? ` / 席 ${slot}` : '';
    console.log(`[sfu] 配信先に登録しました: ${target.origin} (ルーム: ${target.room}${seat})`);
  } catch (error) {
    registrationError = error instanceof Error ? error.message : String(error);
    console.warn('[sfu] 配信先への登録に失敗:', error);
  }
}

/** 明示的な退席。席のアバター・音声もサーバー側で片付けられる */
async function unregisterPublisher(): Promise<void> {
  try {
    await postPublisher(null);
    if (registration()) console.log('[sfu] 席を空けました');
  } catch {
    // 送れなくても15分で自動失効する
  }
}

/** 配信先へつなぐ(つながるまで裏で再試行し続ける)。つないでいたら一度切ってからつなぎ直す */
export async function connect(next: BridgeSettings): Promise<void> {
  await disconnect();
  settings = next;
  if (next.mode === 'worker') {
    publisher = new SfuPublisher(new WorkerSfuApi(next.origin, next.room, next.key));
    console.log(`[設定] 配信先: ${next.origin} / ルーム: ${next.room} / 席の名前: ${next.pid}`);
  } else {
    directApi = new DirectSfuApi({ appId: next.appId, appSecret: next.appSecret });
    publisher = new SfuPublisher(directApi);
    console.log(`[設定] 開発用: .env の App Secret で SFU に直接接続します(ルーム: ${next.room})`);
    if (!registration()) {
      console.log('[sfu] VIEWER_ORIGIN / BRIDGE_TOKEN 未設定のためWorker登録はスキップ(トンネル/ローカルAPIのみ)');
    }
  }
  // ローカルのWebSocket配信とSFU中継APIは開発用(ローカルのビューアで確かめるとき)。
  // 配布版では開かない(ポートを開けずに済み、ファイアウォールの確認も出ない)
  if (next.mode === 'direct' || process.env.WS_PORT) startLocalServer();

  publisher.onConnected = () => void registerPublisher();
  void publisher.connectWithRetry();
  // ハートビート(Worker側は15分無登録でパブリッシャー不在とみなす)
  heartbeat = setInterval(() => void registerPublisher(), 5 * 60 * 1000);
}

/** 配信先から切る(席を空ける)。つないでいなければ何もしない */
export async function disconnect(): Promise<void> {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  if (!publisher) return;
  const closing = publisher;
  publisher = null;
  closing.onConnected = null;
  closing.close();
  await unregisterPublisher();
  slot = null;
  registrationError = null;
}

export interface BridgeStatus {
  /** VMC を受け取っているか(直近2秒にボーンが届いたか) */
  receiving: boolean;
  /** 直近1秒の受信数 */
  receivedPerSecond: number;
  /** 2つ以上の送信元から届いている(ポーズが混線する) */
  multipleSenders: boolean;
  /** 配信先: off(つないでいない)/ connecting(つないでいる途中)/ live(配信できる) */
  sfu: 'off' | 'connecting' | 'live';
  slot: number | null;
  room: string | null;
  pid: string | null;
  registrationError: string | null;
  /** 体の送り方 */
  bodyMode: BodyMode;
  /**
   * 送り元から脚のボーンが届いているか。届いていればひざの曲がり(度)も付ける
   * (座りポーズなら90°前後、立っていれば0°近く。全身で送るか決める目安)
   */
  legs: { left: number; right: number } | null;
}

export function getStatus(): BridgeStatus {
  return {
    receiving: performance.now() - lastBoneReceivedAt < SOURCE_STALE_MS,
    receivedPerSecond,
    multipleSenders: senders.size >= 2,
    sfu: !publisher ? 'off' : publisher.ready ? 'live' : 'connecting',
    slot,
    room: settings?.room ?? null,
    pid: settings?.pid ?? null,
    registrationError,
    bodyMode,
    legs: legStatus(),
  };
}

function legStatus(): { left: number; right: number } | null {
  if (!skeleton.hasLegs()) return null;
  return {
    left: Math.round(skeleton.kneeBend('Left') ?? 0),
    right: Math.round(skeleton.kneeBend('Right') ?? 0),
  };
}

/** 状態の表示用の一言(コンソールのログと画面で同じ言い方にする) */
export function legStatusText(status: Pick<BridgeStatus, 'legs' | 'bodyMode'>): string {
  if (!status.legs) return '脚: 届いていません(上半身だけで動かします)';
  const knees = `左ひざ ${status.legs.left}° / 右ひざ ${status.legs.right}°`;
  return status.bodyMode === 'full'
    ? `脚: 届いています(${knees})。全身で送っています`
    : `脚: 届いています(${knees})。いまは上半身だけ送っています`;
}

// ---- HTTP API(ビューア向けSFUプロキシ。App Secretをブラウザに出さない)+ WebSocket配信 ----
function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  // ビューアはルームを ?room= で付けてくるため、パスはクエリを除いて比較する
  const pathname = (req.url ?? '/').split('?')[0] ?? '/';
  try {
    if (req.method === 'GET' && pathname === '/api/sfu/status') {
      sendJson(res, 200, {
        enabled: directApi !== null,
        room: settings?.room ?? 'main',
        publisherReady: publisher?.ready ?? false,
        // 視聴側が配信元の変化を検知するために使う(Worker側と同じ形)
        publisherSessionId: publisher?.ready ? (publisher.sessionId ?? null) : null,
      });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/sfu/sessions/new') {
      if (!directApi) {
        sendJson(res, 503, { error: 'SFU未設定(.envにCF_REALTIME_APP_ID/SECRETを設定)' });
        return;
      }
      const body = await readJsonBody(req);
      const session = await directApi.newSession(String(body.sdp));
      sendJson(res, 200, { sessionId: session.sessionId, sdp: session.sdp });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/sfu/subscribe') {
      if (!directApi || !publisher?.sessionId) {
        sendJson(res, 503, { error: 'パブリッシャーが未接続です(ブリッジのログを確認)' });
        return;
      }
      const body = await readJsonBody(req);
      const result = await directApi.newDataChannels(String(body.sessionId), [
        { location: 'remote', sessionId: publisher.sessionId, dataChannelName: DATA_CHANNEL_NAME },
      ]);
      const channelId = result.dataChannels[0]?.id;
      if (channelId === undefined) {
        sendJson(res, 502, { error: 'DataChannel IDが取得できませんでした' });
        return;
      }
      sendJson(res, 200, {
        id: channelId,
        name: DATA_CHANNEL_NAME,
        publisherSessionId: publisher.sessionId,
      });
      return;
    }
    // VRM配信: apps/viewer/public/ の .vrm をCORS付きで配る。
    // 公開ビューア(HTTPS)からトンネル経由で読み込むための簡易ホスティング
    if (req.method === 'GET' && pathname.startsWith('/vrm/') && !isSea()) {
      // ビューアのpublicと共用
      const VRM_DIR = fileURLToPath(new URL('../../viewer/public', import.meta.url));
      const name = path.basename(decodeURIComponent(pathname.slice('/vrm/'.length)));
      if (!name.toLowerCase().endsWith('.vrm')) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const filePath = path.join(VRM_DIR, name);
      if (!existsSync(filePath)) {
        sendJson(res, 404, { error: `${name} がありません(${VRM_DIR} に置いてください)` });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': statSync(filePath).size,
        'Cache-Control': 'no-store',
      });
      createReadStream(filePath).pipe(res);
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  } catch (error) {
    sendJson(res, 500, { error: String(error) });
  }
}

/** ローカルのWebSocket配信(開発用。startLocalServer で開く) */
let wss: WebSocketServer | null = null;

function startLocalServer(): void {
  if (wss) return;
  const server = http.createServer((req, res) => {
    void handleHttp(req, res);
  });
  const sockets = new WebSocketServer({ server });
  wss = sockets;
  server.listen(WS_PORT, () => {
    console.log(`[ws] 配信待機: ws://localhost:${WS_PORT}(SFUプロキシAPI同居) ルーム: ${settings?.room ?? 'main'}`);
  });
  sockets.on('connection', (client, request) => {
    console.log(`[ws] クライアント接続: ${request.socket.remoteAddress}(計${sockets.clients.size}件)`);
    // 接続時は辞書と現在の表情の全量を送る(§6.5: 2bでは接続時に必ず辞書を送信)
    const welcome: Packet = {
      sequence: nextSequence(),
      timestamp: timestamp(),
      dictionary: fullDictionary(),
      expressions: fullExpressions(),
    };
    client.send(encodePacket(welcome));
    client.on('close', () => {
      console.log(`[ws] クライアント切断(計${sockets.clients.size}件)`);
    });
  });
}

let sequence = 0;

function nextSequence(): number {
  sequence = (sequence + 1) & 0xffff;
  return sequence;
}

function timestamp(): number {
  return Math.round(performance.now()) >>> 0;
}

function quantize(v: number): number {
  return Math.round(Math.min(1, Math.max(0, v)) * 255);
}

function fullDictionary(): DictionaryEntry[] {
  return [...dictionary.entries()].map(([name, id]) => ({ id, name }));
}

function fullExpressions(): ExpressionEntry[] {
  return [...blendCommitted.entries()]
    .map(([name, value]) => ({ id: dictionary.get(name) ?? -1, value }))
    .filter((e) => e.id >= 0);
}

/** 変化のあった表情のみ(デルタ方式 §6.3)。送信済みとして記録もする */
function deltaExpressions(): ExpressionEntry[] {
  const delta: ExpressionEntry[] = [];
  for (const [name, value] of blendCommitted) {
    const id = dictionary.get(name);
    if (id === undefined) continue;
    const q = quantize(value);
    if (lastSentExpression.get(id) !== q) {
      lastSentExpression.set(id, q);
      delta.push({ id, value });
    }
  }
  return delta;
}

function poseNode(
  world: { pos: Vec3; rot: Quat },
  filter: (pos: Vec3) => Vec3,
): PoseNode {
  return { position: filter(unityToThreePos(world.pos)), rotation: unityToThreeQuat(world.rot) };
}

/** 全身で送る設定で、脚が届いているときだけ体を作る(無ければ視聴側は頭から腰を推定する) */
function bodySection(): BodySection | null {
  if (bodyMode !== 'full') return null;
  const body = skeleton.bodyWorld();
  if (!body) return null;
  return {
    hips: poseNode(body.hips, spikeFilters.hips),
    chest: unityToThreeQuat(body.chest),
    leftFoot: poseNode(body.leftFoot, spikeFilters.leftFoot),
    rightFoot: poseNode(body.rightFoot, spikeFilters.rightFoot),
    leftKnee: unityToThreePos(body.leftKnee),
    rightKnee: unityToThreePos(body.rightKnee),
  };
}

function broadcast(bytes: Uint8Array): void {
  for (const client of wss?.clients ?? []) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(bytes);
      stats.bytes += bytes.byteLength;
    }
  }
  if (publisher?.ready) {
    publisher.send(bytes);
    stats.bytes += bytes.byteLength;
  }
  stats.sent += 1;
}

let started = false;

/** VMC の受信と送信ループを始める(配信先へつなぐ前から受信は進めておく)。2回目以降は何もしない */
export function startBridge(): void {
  if (started) return;
  started = true;
  bodyMode = savedBodyMode();

  startVmcReceiver(VMC_PORT, {
    onBone: (name, pos, rot) => {
      lastBoneReceivedAt = performance.now();
      if (lastBoneReceivedAt - lastFrameMarkerAt < 1000) {
        pendingBones.set(name, { pos, rot });
      } else {
        skeleton.setBone(name, pos, rot); // フレーム区切りが来ない送信元向け
      }
    },
    onFrameEnd: () => {
      lastFrameMarkerAt = performance.now();
      for (const [name, bone] of pendingBones) skeleton.setBone(name, bone.pos, bone.rot);
      pendingBones.clear();
    },
    onRoot: (pos, rot) => skeleton.setRoot(pos, rot),
    onBlendValue: (name, value) => blendPending.set(normalizeBlendName(name), value),
    onBlendApply: () => {
      for (const [name, value] of blendPending) {
        blendCommitted.set(name, value);
        dictionaryId(name);
      }
      blendPending.clear();
    },
    onMessage: () => {
      stats.received += 1;
    },
    onSender: (sender) => {
      senders.set(sender, performance.now());
    },
  });

  // 辞書の定期再送(§6.5: 2cでは5秒間隔。SFUは一方向で途中参加者に接続時送信ができない)。
  // 合わせて表情の送信済み記録もクリアし、次のtickで全表情値が再送されるようにする
  setInterval(() => {
    if (dictionary.size === 0) return;
    dictionaryDirty = true;
    lastSentExpression.clear();
  }, 5000);

  // ---- 送信ループ(30Hz。表情・手指は2回に1回=15Hz) ----
  // WindowsのsetIntervalは分解能が粗く(約15.6ms)33ms指定では22Hz程度に落ちるため、
  // 細かいタイマーで回して絶対時刻基準で送信判定する
  let tickCount = 0;
  let nextSendAt = performance.now();
  setInterval(() => {
    const now = performance.now();
    if (now < nextSendAt) return;
    nextSendAt += POSE_INTERVAL_MS;
    if (now - nextSendAt > 1000) nextSendAt = now; // 長時間の停止後は追い付き送信しない

    if (!skeleton.isReady()) return; // VMCが届くまで送らない

    // トラッキング元(VSeeFace等)が止まったら送信も止める。
    // 最後のポーズを送り続けると視聴側で「配信停止中」を検知できない
    const sourceLive = performance.now() - lastBoneReceivedAt < SOURCE_STALE_MS;
    if (sourceLive !== sourceWasLive) {
      sourceWasLive = sourceLive;
      console.log(sourceLive ? '[bridge] トラッキング再開。送信を開始します' : '[bridge] トラッキング途絶。送信を停止します');
    }
    if (!sourceLive) return;

    const packet: Packet = {
      sequence: nextSequence(),
      timestamp: timestamp(),
      pose: {
        head: poseNode(skeleton.headWorld(), spikeFilters.head),
        leftHand: poseNode(skeleton.handWorld('Left'), spikeFilters.leftHand),
        rightHand: poseNode(skeleton.handWorld('Right'), spikeFilters.rightHand),
      },
    };
    const body = bodySection();
    if (body) packet.body = body;

    tickCount += 1;
    if (tickCount % 2 === 0) {
      packet.fingers = {
        leftCurls: skeleton.fingerCurls('Left'),
        rightCurls: skeleton.fingerCurls('Right'),
        leftSpread: 0.5, // VSeeFaceは指の開きを取らないため中立固定
        rightSpread: 0.5,
      };
      const delta = deltaExpressions();
      if (delta.length > 0) packet.expressions = delta;
      if (dictionaryDirty) {
        packet.dictionary = fullDictionary();
        dictionaryDirty = false;
      }
    }

    broadcast(encodePacket(packet));
  }, 4);

  // ---- 統計ログ(毎秒) ----
  /**
   * 直近に出力した「無通信」の行。送受信が0のあいだは同じ行が並び続けるだけなので、
   * 内容(WS件数・SFU状態)が変わるまで出力を省く
   */
  let lastIdleLine: string | null = null;
  /** 脚が届いているかの前回の値。変わったときだけログに出す */
  let legsWerePresent = false;

  setInterval(() => {
    receivedPerSecond = stats.received;
    const kb = (stats.bytes / 1024).toFixed(1);
    const suppressed = stats.suppressed > 0 ? ` | スパイク抑制 ${stats.suppressed}件` : '';
    const sfuState = publisher ? ` | SFU ${publisher.ready ? '配信中' : '接続中...'}` : '';
    const ws = wss ? ` | WS ${wss.clients.size}件` : '';
    const line = `[stats] 受信 ${stats.received} msg/s | 送信 ${stats.sent} pkt/s | ${kb} KB/s${ws}${sfuState}${suppressed}`;

    const idle = stats.received === 0 && stats.sent === 0;
    if (!idle) {
      console.log(line);
      lastIdleLine = null;
    } else if (line !== lastIdleLine) {
      // 無通信に入った1回目、または無通信のまま状態が変わったときだけ出す
      console.log(`${line} (変化があるまで省略します)`);
      lastIdleLine = line;
    }

    const legsPresent = skeleton.hasLegs();
    if (legsPresent !== legsWerePresent) {
      legsWerePresent = legsPresent;
      console.log(`[bridge] ${legStatusText(getStatus())}`);
      if (legsPresent && bodyMode === 'upper') {
        console.log('[bridge] 脚も動かすときは、全身で送る設定にしてください(コンソール版は --full-body を付けて起動)');
      }
    }

    stats.received = 0;
    stats.sent = 0;
    stats.bytes = 0;
    stats.suppressed = 0;

    // 混線検出: 直近5秒に2つ以上の送信元からVMCが届いていたら警告
    // (例: VSeeFaceとシミュレータの同時送信。ポーズが交互に上書きされて暴れる)
    const now = performance.now();
    for (const [sender, lastSeen] of senders) {
      if (now - lastSeen > 5000) senders.delete(sender);
    }
    if (senders.size >= 2) {
      console.warn(
        `[警告] 複数のVMC送信元を受信中(${[...senders.keys()].join(', ')})。` +
          'ポーズが混線して暴れます。片方(シミュレータ等)を停止してください',
      );
    }
  }, 1000);

  console.log(`[bridge] 起動しました(VMCの受信ポート: ${VMC_PORT} / 体の送り方: ${bodyMode === 'full' ? '全身' : '上半身だけ'})`);
  console.log(`[bridge] VSeeFace側: 設定 → OSC/VMCプロトコル → 送信を有効化, ポート${VMC_PORT}`);
}
