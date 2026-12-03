/**
 * 視聴者の声(届け先は配信者だけ)。
 *
 * 話し方は2つ(ルーム設定で配信者が選ぶ):
 * - 押して話す(配信向け): `press()` / `release()`。押している間だけ流す
 * - 話せば届く(現地体験向け): `startOpen()` / `stopOpen()`。マイクを開いたままにし、
 *   端末の中で声を検出したときだけ流す(ざわめきや無音の間は流さない)
 *
 * 配信者の声(配信者 → SFU → 視聴者)と同じ経路を逆向きに使う:
 * - 送る側(視聴者): `ViewerVoiceSender`。初めて押したときにマイクの許可を求め、
 *   SFUへ音声トラックを1本公開する。以後は押している間だけトラックを有効にする
 * - 聞く側(配信者): `ViewerVoiceReceiver`。presence で知らされた視聴者のトラックを
 *   購読して、トラックを呼び出し側へ渡す(鳴らし方は呼び出し側が決める)
 *
 * **他の視聴者には届かない。** 公開したトラックの名前(`vv-...`)はサーバーが付け、
 * その名前のトラックの購読は配信者キーを持つ人にしか許さない(worker/index.ts)。
 * どのトラックが誰のものかも配信者の接続にだけ知らされる。
 *
 * 「いま話している」の通知(presence の `talk`)は呼び出し側が送る。ここは音だけを扱う。
 */
import { anonymousAuth, withAuth, type AuthProvider } from './auth';
import { DEFAULT_ROOM } from './room';

const CF_STUN_URL = 'stun:stun.cloudflare.com:3478';
/** 公開してからつながるまでの待ち時間の上限 */
const CONNECT_TIMEOUT_MS = 10000;
/**
 * 離してからマイクを手放すまでの時間。続けて話すときに毎回マイクを開き直すと
 * 出だしが切れるので少し持っておき、使わなければ手放す(録音中の表示を消す)
 */
const IDLE_RELEASE_MS = 60000;
/** 話せば届く: 接続が切れたときに公開し直すまでの待ち時間 */
const OPEN_RETRY_MS = 3000;

/**
 * 話せば届く: 声の検出。マイクの音量(dBFS)を周りの騒がしさ(下限を追う推定値)と比べ、
 * 十分に大きい音が続いたら「話している」、しばらく静かなら「話し終わった」とする。
 * 会場のざわめきは推定値が上がって吸収し、近くで話す本人の声だけを拾う狙い
 */
const VAD_INTERVAL_MS = 40;
/** 周りの騒がしさより、これだけ大きければ声とみなす(dB) */
const VAD_MARGIN_DB = 10;
/** これより小さい音は声とみなさない(静かな部屋での小さな物音よけ) */
const VAD_MIN_DB = -55;
/** 声とみなす音がこの回数(×40ms)続いたら話し始めとする(咳払い・物音の一瞬はよける) */
const VAD_ONSET_TICKS = 2;
/** 声が途切れてからこれだけ静かなら話し終わり(言葉の間で切れないように) */
const VAD_HANGOVER_MS = 800;

export type ViewerVoiceState =
  /** 話していない */
  | 'idle'
  /** マイクの許可待ち・SFUへの接続中 */
  | 'preparing'
  /** 押していて(話せば届くでは、声を検出していて)、声が配信者へ流れている */
  | 'talking'
  /** 話せば届く: マイクを開いて声を待っている(いまは流していない) */
  | 'listening'
  /** マイクが使えない・接続できない(message に理由) */
  | 'error';

async function postJson(
  url: string,
  auth: AuthProvider,
  body: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await auth.headers()) },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(data.error ?? `失敗しました (${res.status})`));
  return data;
}

function describeMicError(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'マイクの使用が許可されていません(ブラウザの設定で許可してください)';
  }
  if (name === 'NotFoundError') return 'マイクが見つかりません';
  return `マイクを開始できませんでした: ${String(error)}`;
}

interface VoiceDetector {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  /** 検出用の複製。送るトラックは話していない間 enabled=false で無音になるため、複製を聞く */
  clone: MediaStreamTrack;
  original: MediaStreamTrack;
  timer: number;
  buffer: Float32Array<ArrayBuffer>;
  floorDb: number;
  above: number;
  lastVoiceAt: number;
}

/** 視聴者側: 配信者へ声を送る(押して話す/話せば届く) */
export class ViewerVoiceSender {
  /** 状態の変化。talking になった/外れたときに presence へ知らせるのは呼び出し側 */
  onState: ((state: ViewerVoiceState, message?: string) => void) | null = null;

  private ticket = '';
  private admission = '';
  private pc: RTCPeerConnection | null = null;
  private sender: RTCRtpSender | null = null;
  private track: MediaStreamTrack | null = null;
  /** 押しているか(準備が終わったときに、この値に合わせる) */
  private wanted = false;
  private preparing: Promise<void> | null = null;
  private idleTimer: number | null = null;
  private state: ViewerVoiceState = 'idle';
  private closed = false;
  /** 話せば届く(マイクを開いたまま、声を検出したときだけ流す) */
  private open = false;
  private detectorContext: AudioContext | null = null;
  private detector: VoiceDetector | null = null;
  private retryTimer: number | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly room: string = DEFAULT_ROOM,
    private readonly auth: AuthProvider = anonymousAuth,
  ) {}

  get current(): ViewerVoiceState {
    return this.state;
  }

  /** 話せば届くでマイクを開いているか */
  get isOpen(): boolean {
    return this.open;
  }

  /**
   * presence から届く引換券。公開したトラックを自分の接続に結び付けるのに使う。
   * presence が繋ぎ直されて引換券が変わったら、公開もやり直す(古い接続に結び付いたままだと、
   * 配信者の一覧では「退室した人」になっていて鳴らない)
   */
  setTicket(ticket: string): void {
    if (ticket === this.ticket) return;
    this.ticket = ticket;
    if (!this.pc) return;
    this.teardownPeer(false);
    // 話せば届く: マイクは開いたままなので、新しい接続に公開し直す(押し直しは要らない)
    if (this.open) {
      this.wanted = false;
      this.prepareInBackground();
      return;
    }
    // 話している最中だった(押したまま繋ぎ直された)。声は止まったので表示も戻す
    if (this.state === 'talking') this.setState('idle');
  }

  /** 入室証(満員のルームでもSFUを使えるようにする。SfuTransport と同じもの) */
  setAdmission(token: string): void {
    this.admission = token;
  }

  /**
   * 押した。**ユーザー操作の処理の中で呼ぶこと**(初回はここでマイクの許可を求める)。
   * 準備が済んでいれば即座に声が流れ始める
   */
  press(): void {
    if (this.closed || this.open) return;
    this.wanted = true;
    this.clearIdleTimer();
    if (this.ready()) {
      this.applyWanted();
      return;
    }
    this.prepareInBackground();
  }

  /** 離した。声を止める(準備中に離された場合は、準備が済んでも流さない) */
  release(): void {
    if (this.open) return;
    this.wanted = false;
    if (this.track) this.track.enabled = false;
    if (this.state === 'talking' || this.state === 'preparing') this.setState('idle');
    this.scheduleIdleRelease();
  }

  /**
   * 話せば届く: マイクを開く。**ユーザー操作の処理の中で呼ぶのが望ましい**
   * (初回のマイクの許可と、声の検出に使う AudioContext の開始のため。
   * 許可済みなら操作の外でも開けるが、検出が止まっていたら次の操作で `resume()` する)
   */
  startOpen(): void {
    if (this.closed) return;
    this.open = true;
    this.wanted = false;
    this.clearIdleTimer();
    this.resume();
    if (this.ready()) {
      this.applyWanted();
      return;
    }
    this.prepareInBackground();
  }

  /** 話せば届く: マイクを切る(すぐに手放し、録音中の表示も消す) */
  stopOpen(): void {
    if (!this.open) return;
    this.open = false;
    this.wanted = false;
    this.clearRetryTimer();
    this.stopDetector();
    if (this.track) this.track.enabled = false;
    void this.sender?.replaceTrack(null).catch(() => {});
    this.track?.stop();
    this.track = null;
    this.setState('idle');
  }

  /** 声の検出が止まっていたら動かし直す(ユーザー操作の中で呼ぶ) */
  resume(): void {
    if (!this.open) return;
    if (!this.detectorContext) {
      try {
        this.detectorContext = new AudioContext();
      } catch {
        return;
      }
    }
    if (this.detectorContext.state === 'suspended') void this.detectorContext.resume().catch(() => {});
  }

  /** ページを離れるとき。マイクもSFUのセッションも手放す */
  close(): void {
    this.closed = true;
    this.open = false;
    this.wanted = false;
    this.clearIdleTimer();
    this.clearRetryTimer();
    this.stopDetector();
    void this.detectorContext?.close().catch(() => {});
    this.detectorContext = null;
    this.teardownPeer(true);
    this.setState('idle');
  }

  private prepareInBackground(): void {
    this.setState('preparing');
    this.preparing ??= this.prepare().finally(() => {
      this.preparing = null;
    });
  }

  private ready(): boolean {
    return (
      this.pc !== null &&
      this.pc.connectionState === 'connected' &&
      this.track !== null &&
      this.track.readyState === 'live' &&
      this.sender?.track === this.track
    );
  }

  private async prepare(): Promise<void> {
    try {
      // getUserMedia はこの関数の最初の await より前に呼ばれる(=押した操作の中)
      if (!this.track || this.track.readyState !== 'live') await this.acquireMic();
      const track = this.track!;
      // 準備中は流さない(押したままなら、準備が済んだところで流し始める)
      track.enabled = false;
      if (this.pc && this.sender) {
        await this.sender.replaceTrack(track);
      } else {
        await this.publish(track);
      }
      if (this.closed) return;
      this.applyWanted();
      if (!this.wanted && !this.open) this.scheduleIdleRelease();
    } catch (error) {
      const message =
        error instanceof Error && error.message.startsWith('マイク')
          ? error.message
          : `声を送れませんでした: ${error instanceof Error ? error.message : String(error)}`;
      this.teardownPeer(false);
      if (this.open) {
        // マイクが使えないなら諦める。接続の失敗なら少し待って公開し直す
        if (!this.track || this.track.readyState !== 'live') this.stopOpen();
        else this.retryOpenSoon();
      }
      this.setState('error', message);
    }
  }

  private async acquireMic(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('マイクを使えないブラウザです(https で開いているか確認してください)');
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        // 端末のスピーカーから出ている配信者の声を拾い返さないよう、エコー除去を必ず効かせる
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      throw new Error(describeMicError(error));
    }
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('マイクが見つかりません');
    // 許可を待つ間にページを離れた・取り消された
    if (this.closed) {
      track.stop();
      throw new Error('マイクを開始できませんでした(閉じられました)');
    }
    track.enabled = false;
    this.track = track;
  }

  /** SFUへトラックを公開する(セッション作成とトラック公開はサーバーが1回でまとめて行う) */
  private async publish(track: MediaStreamTrack): Promise<void> {
    if (!this.ticket) throw new Error('サーバーとの接続を待っています。少ししてからもう一度押してください');
    const pc = new RTCPeerConnection({ iceServers: [{ urls: CF_STUN_URL }], bundlePolicy: 'max-bundle' });
    this.pc = pc;
    const transceiver = pc.addTransceiver(track, { direction: 'sendonly' });
    this.sender = transceiver.sender;
    const connected = new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('接続がタイムアウトしました')), CONNECT_TIMEOUT_MS);
      pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'connected') {
          window.clearTimeout(timer);
          resolve();
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          window.clearTimeout(timer);
          reject(new Error(`接続できませんでした(${pc.connectionState})`));
        }
      });
    });
    // あとで切れたら、次に押したときに公開し直す
    pc.addEventListener('connectionstatechange', () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.teardownPeer(false);
        if (this.open) {
          this.wanted = false;
          if (this.track) this.track.enabled = false;
          this.setState('error', '接続が切れました。つなぎ直しています');
          this.retryOpenSoon();
        } else if (this.state === 'talking') {
          this.setState('error', '接続が切れました。もう一度押してください');
        }
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    let path = `${withAuth('/api/sfu/voice/publish', this.room, this.auth)}&vt=${encodeURIComponent(this.ticket)}`;
    if (this.admission) path += `&adm=${encodeURIComponent(this.admission)}`;
    const result = await postJson(`${this.baseUrl}${path}`, this.auth, {
      sdp: offer.sdp,
      mid: transceiver.mid,
    });
    if (this.pc !== pc) throw new Error('やり直されました');
    await pc.setRemoteDescription({ type: 'answer', sdp: String(result.sdp) });
    await connected;
  }

  private applyWanted(): void {
    if (!this.track) return;
    if (this.open) {
      this.startDetector(this.track);
      this.track.enabled = this.wanted;
      this.setState(this.wanted ? 'talking' : 'listening');
      return;
    }
    this.track.enabled = this.wanted;
    this.setState(this.wanted ? 'talking' : 'idle');
  }

  private scheduleIdleRelease(): void {
    this.clearIdleTimer();
    if (!this.track) return;
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null;
      if (this.wanted) return;
      // マイクだけ手放す。SFUのセッションは残し、次はトラックを差し替えるだけにする
      void this.sender?.replaceTrack(null).catch(() => {});
      this.track?.stop();
      this.track = null;
    }, IDLE_RELEASE_MS);
  }

  private retryOpenSoon(): void {
    this.clearRetryTimer();
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (this.open && !this.closed && !this.ready()) this.prepareInBackground();
    }, OPEN_RETRY_MS);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** 話せば届く: マイクの音量を見張り、声の間だけトラックを有効にする */
  private startDetector(track: MediaStreamTrack): void {
    if (this.detector?.original === track) return;
    this.stopDetector();
    this.resume();
    const context = this.detectorContext;
    if (!context) return;
    const clone = track.clone();
    clone.enabled = true;
    const source = context.createMediaStreamSource(new MediaStream([clone]));
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const detector: VoiceDetector = {
      source,
      analyser,
      clone,
      original: track,
      timer: 0,
      buffer: new Float32Array(analyser.fftSize),
      floorDb: -70,
      above: 0,
      lastVoiceAt: 0,
    };
    // requestAnimationFrame はWebXRの最中に止まるので、タイマーで回す
    detector.timer = window.setInterval(() => this.detect(detector), VAD_INTERVAL_MS);
    this.detector = detector;
  }

  private detect(detector: VoiceDetector): void {
    if (this.detector !== detector || !this.open) return;
    detector.analyser.getFloatTimeDomainData(detector.buffer);
    let sum = 0;
    for (const v of detector.buffer) sum += v * v;
    const db = 20 * Math.log10(Math.sqrt(sum / detector.buffer.length) + 1e-9);
    const speaking = this.wanted;
    // 周りの騒がしさの推定: 静かになればすぐ下げ、うるさくなればゆっくり上げる。
    // 話している間はさらにゆっくり(言葉の間で下がるので声は騒がしさに取り違えない一方、
    // 会場で音楽が鳴り始めたような途切れない音では、数十秒で「話し中」から戻る)
    if (db < detector.floorDb) detector.floorDb += (db - detector.floorDb) * 0.2;
    else detector.floorDb += (db - detector.floorDb) * (speaking ? 0.002 : 0.005);
    detector.floorDb = Math.min(-30, Math.max(-90, detector.floorDb));

    const loud = db > Math.max(detector.floorDb + VAD_MARGIN_DB, VAD_MIN_DB);
    detector.above = loud ? detector.above + 1 : 0;
    const now = performance.now();
    if (loud && (speaking || detector.above >= VAD_ONSET_TICKS)) detector.lastVoiceAt = now;
    const next = speaking
      ? now - detector.lastVoiceAt < VAD_HANGOVER_MS
      : detector.above >= VAD_ONSET_TICKS;
    if (next === speaking) return;
    this.wanted = next;
    // 公開が済んでいなければ、済んだところで applyWanted が呼ばれる
    if (this.ready()) this.applyWanted();
  }

  private stopDetector(): void {
    const detector = this.detector;
    if (!detector) return;
    this.detector = null;
    window.clearInterval(detector.timer);
    detector.source.disconnect();
    detector.clone.stop();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private teardownPeer(releaseMic: boolean): void {
    this.pc?.close();
    this.pc = null;
    this.sender = null;
    if (releaseMic) {
      this.track?.stop();
      this.track = null;
    }
  }

  private setState(state: ViewerVoiceState, message?: string): void {
    if (state === this.state && state !== 'error') return;
    this.state = state;
    this.onState?.(state, message);
  }
}

/** 配信者側に知らされる、視聴者の声1人ぶん */
export interface ViewerVoiceInfo {
  /** presence の接続ID(気配の id と同じ) */
  id: string;
  sessionId: string;
  trackName: string;
  talking: boolean;
}

/**
 * 終わったトラックのトランシーバがこれだけ溜まったら、誰も話していない隙に
 * セッションを作り直す(会場で大勢が出入りしても、SDPが際限なく膨らまないように)
 */
const REBUILD_AFTER_DEAD = 40;

/** 配信者側: 視聴者の声のトラックを購読する */
export class ViewerVoiceReceiver {
  /** 視聴者の声のトラックが届いた(null は外れた) */
  onTrack: ((id: string, track: MediaStreamTrack | null) => void) | null = null;
  onError: ((message: string) => void) | null = null;

  private pc: RTCPeerConnection | null = null;
  private sessionId: string | null = null;
  /** 視聴者ID → 購読中の配信元(sessionId/trackName) */
  private readonly subscribed = new Map<string, { sessionId: string; trackName: string; mid: string | null }>();
  /** 視聴者ID → 最新の配信元(購読したいもの) */
  private readonly wanted = new Map<string, { sessionId: string; trackName: string }>();
  private readonly midToId = new Map<string, string>();
  private readonly delivered = new Map<string, MediaStreamTrack>();
  private queue: Promise<void> = Promise.resolve();
  private dead = 0;
  private generation = 0;
  private closed = false;

  constructor(
    private readonly baseUrl: string,
    private readonly room: string = DEFAULT_ROOM,
    private readonly auth: AuthProvider = anonymousAuth,
  ) {}

  /** 声を公開した視聴者を購読する(同じ配信元なら何もしない) */
  add(info: { id: string; sessionId: string; trackName: string }): void {
    const current = this.wanted.get(info.id);
    if (current?.sessionId === info.sessionId && current.trackName === info.trackName) return;
    this.wanted.set(info.id, { sessionId: info.sessionId, trackName: info.trackName });
    this.enqueue(() => this.subscribe(info.id));
  }

  /** 退室した視聴者 */
  remove(id: string): void {
    this.wanted.delete(id);
    if (this.subscribed.delete(id)) this.dead += 1;
    this.deliver(id, null);
  }

  /** いま知っている視聴者を全部外す(presence が切れたとき。繋がり直すと一覧が届き直す) */
  clear(): void {
    for (const id of [...this.wanted.keys()]) this.remove(id);
  }

  /**
   * 誰も話していないときに呼ぶ。終わったトラックが溜まっていればセッションを作り直す
   * (話している最中に作り直すと声が途切れるため、呼び出し側が時機を選ぶ)
   */
  compactIfIdle(): void {
    if (this.dead < REBUILD_AFTER_DEAD || !this.pc) return;
    this.enqueue(async () => {
      this.resetPeer();
      for (const id of this.wanted.keys()) await this.subscribe(id);
    });
  }

  close(): void {
    this.closed = true;
    this.clear();
    this.resetPeer();
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error: unknown) => {
      console.warn('[viewer-voice] 購読に失敗:', error);
      this.onError?.(error instanceof Error ? error.message : String(error));
    });
  }

  private api(path: string): string {
    return `${this.baseUrl}${withAuth(path, this.room, this.auth)}`;
  }

  private resetPeer(): void {
    this.generation += 1;
    this.pc?.close();
    this.pc = null;
    this.sessionId = null;
    this.subscribed.clear();
    this.midToId.clear();
    this.dead = 0;
    for (const id of [...this.delivered.keys()]) this.deliver(id, null);
  }

  private async ensurePeer(): Promise<RTCPeerConnection> {
    if (this.pc && this.sessionId) return this.pc;
    const generation = this.generation;
    const pc = new RTCPeerConnection({ iceServers: [{ urls: CF_STUN_URL }], bundlePolicy: 'max-bundle' });
    pc.ontrack = (event) => {
      if (this.pc !== pc || event.track.kind !== 'audio') return;
      const mid = event.transceiver?.mid ?? null;
      const id = mid !== null ? this.midToId.get(mid) : undefined;
      if (id) this.deliver(id, event.track);
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === 'failed') {
        // 作り直して、知っている視聴者を購読し直す
        this.enqueue(async () => {
          if (this.pc !== pc) return;
          this.resetPeer();
          for (const id of this.wanted.keys()) await this.subscribe(id);
        });
      }
    };
    // 空のセッション(購読するトラックが来たらSFU側から offer が来る)
    const session = await postJson(this.api('/api/sfu/sessions/new'), this.auth, {});
    if (generation !== this.generation || this.closed) {
      pc.close();
      throw new Error('やり直されました');
    }
    this.pc = pc;
    this.sessionId = String(session.sessionId);
    return pc;
  }

  private async subscribe(id: string): Promise<void> {
    if (this.closed) return;
    const target = this.wanted.get(id);
    if (!target) return;
    const already = this.subscribed.get(id);
    if (already?.sessionId === target.sessionId && already.trackName === target.trackName) return;
    if (already) this.dead += 1; // 公開し直した(古いトラックは終わる)

    const pc = await this.ensurePeer();
    const result = await postJson(this.api('/api/sfu/tracks/new'), this.auth, {
      sessionId: this.sessionId,
      tracks: [{ location: 'remote', sessionId: target.sessionId, trackName: target.trackName }],
    });
    if (this.pc !== pc) return;
    const created = result.tracks as { mid?: string; error?: unknown }[] | undefined;
    const mid = typeof created?.[0]?.mid === 'string' ? created[0].mid : null;
    // ontrack より先に対応を控える(setRemoteDescription の中で ontrack が来る)
    if (mid !== null) this.midToId.set(mid, id);
    const desc = result.sessionDescription as { type: string; sdp: string } | undefined;
    if (result.requiresImmediateRenegotiation && desc) {
      await pc.setRemoteDescription({ type: 'offer', sdp: desc.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await postJson(this.api('/api/sfu/renegotiate'), this.auth, {
        sessionId: this.sessionId,
        sdp: answer.sdp,
      });
    }
    if (this.pc !== pc) return;
    // 購読の途中で退室・公開し直しがあった
    const latest = this.wanted.get(id);
    if (!latest || latest.sessionId !== target.sessionId) {
      this.dead += 1;
      return;
    }
    this.subscribed.set(id, { ...target, mid });
    // 再ネゴシエーションが起きなかった回は ontrack が来ないので、受信側から拾う
    if (mid !== null && !this.delivered.has(id)) {
      const track = pc
        .getTransceivers()
        .find((t) => t.mid === mid)
        ?.receiver.track;
      if (track && track.readyState === 'live') this.deliver(id, track);
    }
  }

  private deliver(id: string, track: MediaStreamTrack | null): void {
    if ((this.delivered.get(id) ?? null) === track) return;
    if (track) this.delivered.set(id, track);
    else this.delivered.delete(id);
    try {
      this.onTrack?.(id, track);
    } catch (error) {
      console.warn('[viewer-voice] トラックの受け渡しで例外:', error);
    }
  }
}
