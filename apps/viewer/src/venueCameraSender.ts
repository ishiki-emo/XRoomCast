/**
 * 会場カメラの送信(管理画面から使う)。
 *
 * 管理用PCにつないだWebカメラの映像を、指定したルームの**配信者にだけ**送る。
 * 視聴者には流さない(お客さんの顔が映るため。SFUの購読はサーバーが配信者キーで塞ぐ)。
 * 映像だけで、音声は載せない(会話の声はお客さんのQuestのマイクから届く)。
 *
 * - セッションの作成とトラックの公開は、サーバーが1回でまとめて行う(視聴者の声と同じ)
 * - 30秒ごとに生存確認を送る。途絶えると2分でサーバーが止まったとみなし、配信者の画面から消える
 * - 接続が切れた・サーバーの登録が消えていたときは、自動で送り直す
 */

const CF_STUN_URL = 'stun:stun.cloudflare.com:3478';
const HEARTBEAT_MS = 30 * 1000;
const RETRY_MS = 3000;
const CONNECT_TIMEOUT_MS = 15000;

export type VenueCameraState = 'idle' | 'starting' | 'live' | 'error';

export interface VenueCameraQuality {
  width: number;
  height: number;
  /** 送信ビットレートの上限(bps)。会場Wi-Fiと配信者側の負荷を抑える */
  maxBitrate: number;
}

export const VENUE_CAMERA_QUALITIES: Record<'720p' | '480p' | '1080p', VenueCameraQuality> = {
  '720p': { width: 1280, height: 720, maxBitrate: 1_500_000 },
  '480p': { width: 854, height: 480, maxBitrate: 800_000 },
  '1080p': { width: 1920, height: 1080, maxBitrate: 3_000_000 },
};

export class VenueCameraSender {
  onState: ((state: VenueCameraState, message?: string) => void) | null = null;

  private stream: MediaStream | null = null;
  private pc: RTCPeerConnection | null = null;
  private sessionId: string | null = null;
  private room = '';
  private quality: VenueCameraQuality = VENUE_CAMERA_QUALITIES['720p'];
  private heartbeatTimer: number | null = null;
  private retryTimer: number | null = null;
  /** 送りたい状態か(止めたあとに遅れて届いた結果で送り直さないため) */
  private wanted = false;

  constructor(private readonly headers: () => Record<string, string>) {
    // タブを閉じたら、配信者の画面からすぐ消えるように止める(届かなくても2分で消える)
    window.addEventListener('pagehide', () => {
      if (this.wanted) void this.post('/api/sfu/camera/stop', {}, true).catch(() => {});
    });
  }

  get previewStream(): MediaStream | null {
    return this.stream;
  }

  get activeRoom(): string | null {
    return this.wanted ? this.room : null;
  }

  /** カメラを開く(プレビュー用。送信はまだしない) */
  async openCamera(deviceId: string | null, quality: VenueCameraQuality): Promise<MediaStream> {
    this.closeCamera();
    this.quality = quality;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        width: { ideal: quality.width },
        height: { ideal: quality.height },
        frameRate: { ideal: 30, max: 30 },
      },
    });
    // 送信中ならトラックだけ差し替える(配信者側の購読はそのまま)
    const track = this.stream.getVideoTracks()[0] ?? null;
    const sender = this.pc?.getSenders()[0];
    if (sender && track) {
      await sender.replaceTrack(track);
      // 画質を変えたときは、ビットレートの上限も合わせる
      const params = sender.getParameters();
      if (params.encodings?.[0]) {
        params.encodings[0].maxBitrate = quality.maxBitrate;
        await sender.setParameters(params).catch(() => {});
      }
    }
    return this.stream;
  }

  /** 指定したルームの配信者へ送り始める */
  async start(room: string): Promise<void> {
    if (!this.stream) throw new Error('先にカメラを選んでください');
    if (this.wanted && this.room !== room) await this.stop();
    this.room = room;
    this.wanted = true;
    await this.publish();
  }

  async stop(): Promise<void> {
    this.wanted = false;
    this.clearTimers();
    this.teardownPeer();
    try {
      if (this.room) await this.post('/api/sfu/camera/stop', {});
    } finally {
      this.setState('idle');
    }
  }

  /** カメラも手放す(録画中の表示を消す) */
  closeCamera(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private async publish(): Promise<void> {
    this.clearTimers();
    this.teardownPeer();
    const track = this.stream?.getVideoTracks()[0];
    if (!track) throw new Error('カメラの映像がありません');
    this.setState('starting');

    const pc = new RTCPeerConnection({ iceServers: [{ urls: CF_STUN_URL }], bundlePolicy: 'max-bundle' });
    this.pc = pc;
    const transceiver = pc.addTransceiver(track, {
      direction: 'sendonly',
      sendEncodings: [{ maxBitrate: this.quality.maxBitrate, maxFramerate: 30 }],
    });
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
    // あとで切れたら送り直す
    pc.addEventListener('connectionstatechange', () => {
      if (this.pc !== pc || !this.wanted) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.setState('error', '接続が切れました。送り直しています');
        this.retrySoon();
      }
    });

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const result = await this.post('/api/sfu/camera/publish', { sdp: offer.sdp, mid: transceiver.mid });
      if (this.pc !== pc) return;
      this.sessionId = String(result.sessionId);
      await pc.setRemoteDescription({ type: 'answer', sdp: String(result.sdp) });
      await connected;
    } catch (error) {
      if (this.pc !== pc) return;
      this.setState('error', error instanceof Error ? error.message : String(error));
      if (this.wanted) this.retrySoon();
      return;
    }
    if (this.pc !== pc || !this.wanted) return;
    this.setState('live');
    this.heartbeatTimer = window.setInterval(() => void this.heartbeat(pc), HEARTBEAT_MS);
  }

  private async heartbeat(pc: RTCPeerConnection): Promise<void> {
    if (this.pc !== pc || !this.wanted || !this.sessionId) return;
    try {
      await this.post('/api/sfu/camera/heartbeat', { sessionId: this.sessionId });
    } catch {
      // 登録が消えていた(失効した・別の管理画面が送り直した)。こちらから送り直す
      if (this.pc === pc && this.wanted) {
        this.setState('error', 'サーバーの登録が消えていました。送り直しています');
        this.retrySoon();
      }
    }
  }

  private retrySoon(): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted) void this.publish();
    }, RETRY_MS);
  }

  private teardownPeer(): void {
    this.pc?.close();
    this.pc = null;
    this.sessionId = null;
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private setState(state: VenueCameraState, message?: string): void {
    this.onState?.(state, message);
  }

  private async post(
    path: string,
    body: unknown,
    keepalive = false,
  ): Promise<Record<string, unknown>> {
    const res = await fetch(`${path}?room=${encodeURIComponent(this.room)}`, {
      method: 'POST',
      keepalive,
      headers: { 'Content-Type': 'application/json', ...this.headers() },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(data.error ?? `${path} が失敗 (${res.status})`));
    return data;
  }
}
