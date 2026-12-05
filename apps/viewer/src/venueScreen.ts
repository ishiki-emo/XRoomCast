/**
 * VRの中に置く会場カメラの画面(Questから配信している配信者向け)。
 *
 * 管理画面から送られてくる会場(客席)の映像を、板に貼って空間に置く。
 * HMDを外さずにお客さんの様子を見ながら演じるためのもの。
 *
 * - 置き場所は「目の前に置く」を押したときの視線の先(正面・少し下、ライブの返しモニターの位置)。
 *   一度置いたら世界に固定する(頭についてこない)
 * - 映像が初めて届いたときと、VRに入ったときにも、目の前に置き直す
 * - 視聴者には映らない(このページは配信者コンソールで、映像は送らない)
 */
import * as THREE from 'three';

/** 画面の横幅(メートル) */
export const VENUE_SCREEN_SIZES = { s: 0.6, m: 0.9, l: 1.3 } as const;
export type VenueScreenSize = keyof typeof VENUE_SCREEN_SIZES;

/** 目の前に置くときの距離と、目の高さからの下げ幅(メートル) */
const PLACE_DISTANCE = 1.4;
const PLACE_DROP = 0.3;

const _head = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _quat = new THREE.Quaternion();

export class VenueScreen {
  readonly object = new THREE.Group();
  private readonly video = document.createElement('video');
  private readonly texture: THREE.VideoTexture;
  private readonly screen: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private readonly frame: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private track: MediaStreamTrack | null = null;
  private shown = true;
  private inXr = false;
  private placePending = false;
  private aspect = 16 / 9;
  private width: number = VENUE_SCREEN_SIZES.m;

  constructor() {
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.addEventListener('resize', () => {
      if (this.video.videoWidth && this.video.videoHeight) {
        this.aspect = this.video.videoWidth / this.video.videoHeight;
        this.applySize();
      }
    });
    this.texture = new THREE.VideoTexture(this.video);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.screen = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.texture, toneMapped: false }),
    );
    // 縁取り。パススルーの明るい部屋でも画面の境目が分かるように
    this.frame = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ color: 0x111111, toneMapped: false }),
    );
    this.frame.position.z = -0.002;
    this.object.add(this.frame, this.screen);
    this.object.visible = false;
    this.applySize();
  }

  get hasTrack(): boolean {
    return this.track !== null;
  }

  /** 映像が届いた(null は止まった) */
  setTrack(track: MediaStreamTrack | null): void {
    if (track === this.track) return;
    const first = this.track === null && track !== null;
    this.track = track;
    this.video.srcObject = track ? new MediaStream([track]) : null;
    if (track) void this.video.play().catch(() => {});
    if (first) this.placePending = true;
    this.refreshVisible();
  }

  setShown(shown: boolean): void {
    this.shown = shown;
    if (shown) this.placePending = true;
    this.refreshVisible();
  }

  setSize(size: VenueScreenSize): void {
    this.width = VENUE_SCREEN_SIZES[size];
    this.applySize();
  }

  /** VRに入った・出た。VRの外(PCの画面)では出さない(コンソールに映像があるため) */
  setXr(inXr: boolean): void {
    this.inXr = inXr;
    if (inXr) this.placePending = true;
    this.refreshVisible();
  }

  /** 次のフレームで、視線の先に置き直す */
  requestPlace(): void {
    this.placePending = true;
  }

  /** 毎フレーム。置き直しを頼まれていれば、いまの頭の位置と向きから置く */
  update(frame: XRFrame | undefined, refSpace: XRReferenceSpace | null): void {
    if (!this.placePending || !this.object.visible || !frame || !refSpace) return;
    const viewer = frame.getViewerPose(refSpace);
    if (!viewer) return;
    const { position, orientation } = viewer.transform;
    _head.set(position.x, position.y, position.z);
    _quat.set(orientation.x, orientation.y, orientation.z, orientation.w);
    // 水平な前方(上下を向いていても、画面は正面の少し下に立てる)
    _forward.set(0, 0, -1).applyQuaternion(_quat).setY(0);
    if (_forward.lengthSq() < 1e-6) _forward.set(0, 0, -1);
    _forward.normalize();
    this.object.position.copy(_head).addScaledVector(_forward, PLACE_DISTANCE);
    this.object.position.y = _head.y - PLACE_DROP;
    // 板の表(+Z)を頭へ向ける。傾けずに立てる
    this.object.lookAt(_head.x, this.object.position.y, _head.z);
    this.placePending = false;
  }

  private refreshVisible(): void {
    this.object.visible = this.inXr && this.shown && this.track !== null;
  }

  private applySize(): void {
    const height = this.width / this.aspect;
    this.screen.scale.set(this.width, height, 1);
    this.frame.scale.set(this.width + 0.04, height + 0.04, 1);
  }
}
