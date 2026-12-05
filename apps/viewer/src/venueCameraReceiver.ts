/**
 * 会場カメラの受信(配信者コンソール側)。
 *
 * 管理画面から送られてくる会場カメラの映像を購読する。購読できるのは配信者キーを
 * 持つ人だけ(サーバーが `vc-` で始まるトラックの購読を配信者に限っている)。
 * 映像だけで、音声は無い。
 *
 * presence の `venueCamera` メッセージ(配信者にだけ届く)で、送り元が変わる・止まる
 */
import { withAuth, type AuthProvider } from '@xroomcast/sync';

const CF_STUN_URL = 'stun:stun.cloudflare.com:3478';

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

export interface VenueCameraSource {
  sessionId: string;
  trackName: string;
}

export class VenueCameraReceiver {
  /** 映像が届いた(null は止まった) */
  onTrack: ((track: MediaStreamTrack | null) => void) | null = null;
  onError: ((message: string) => void) | null = null;

  private pc: RTCPeerConnection | null = null;
  private current: VenueCameraSource | null = null;
  private generation = 0;

  constructor(
    private readonly room: string,
    private readonly auth: AuthProvider,
  ) {}

  /** 送り元が変わった・止まった(presence から) */
  setSource(source: VenueCameraSource | null): void {
    if (
      source?.sessionId === this.current?.sessionId &&
      source?.trackName === this.current?.trackName
    ) {
      return;
    }
    this.current = source;
    this.teardown();
    if (source) void this.subscribe(source, this.generation);
  }

  close(): void {
    this.current = null;
    this.teardown();
  }

  private teardown(): void {
    this.generation += 1;
    this.pc?.close();
    this.pc = null;
    this.onTrack?.(null);
  }

  private api(path: string): string {
    return `${location.origin}${withAuth(path, this.room, this.auth)}`;
  }

  /** 送り元ごとにセッションを作り直す(送り元が変わるのはまれなので、使い回さない) */
  private async subscribe(source: VenueCameraSource, generation: number): Promise<void> {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: CF_STUN_URL }], bundlePolicy: 'max-bundle' });
    this.pc = pc;
    let delivered = false;
    const deliver = (track: MediaStreamTrack): void => {
      if (this.pc !== pc || delivered) return;
      delivered = true;
      this.onTrack?.(track);
    };
    pc.ontrack = (event) => {
      if (event.track.kind === 'video') deliver(event.track);
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      // 切れたら同じ送り元を購読し直す(送り元が止まったなら presence から知らせが来る)
      if (pc.connectionState === 'failed') {
        window.setTimeout(() => {
          if (this.pc !== pc || !this.current) return;
          const again = this.current;
          this.teardown();
          void this.subscribe(again, this.generation);
        }, 3000);
      }
    };
    try {
      const session = await postJson(this.api('/api/sfu/sessions/new'), this.auth, {});
      if (generation !== this.generation) return;
      const sessionId = String(session.sessionId);
      const result = await postJson(this.api('/api/sfu/tracks/new'), this.auth, {
        sessionId,
        tracks: [{ location: 'remote', sessionId: source.sessionId, trackName: source.trackName }],
      });
      if (generation !== this.generation) return;
      const desc = result.sessionDescription as { type: string; sdp: string } | undefined;
      if (result.requiresImmediateRenegotiation && desc) {
        await pc.setRemoteDescription({ type: 'offer', sdp: desc.sdp });
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await postJson(this.api('/api/sfu/renegotiate'), this.auth, { sessionId, sdp: answer.sdp });
      }
      if (generation !== this.generation) return;
      // 再ネゴシエーションが起きなかった回は ontrack が来ないので、受信側から拾う
      const created = result.tracks as { mid?: string }[] | undefined;
      const mid = created?.[0]?.mid;
      const track = pc.getTransceivers().find((t) => t.mid === mid)?.receiver.track;
      if (track && track.kind === 'video' && track.readyState === 'live') deliver(track);
    } catch (error) {
      if (generation !== this.generation) return;
      console.warn('[venue-camera] 購読に失敗:', error);
      this.onError?.(error instanceof Error ? error.message : String(error));
    }
  }
}
