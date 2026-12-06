/**
 * 他の視聴者の「気配」表示(Tier 1)。
 *
 * 視聴者はそれぞれ別の物理空間にいるため、共通の座標系は存在しない。
 * そこで位置は「アバター(配置フレーム)から見た相対座標」で共有する。
 * 各自が自分の空間で設置したアバターを基準に配置するので、結果として
 * みんながアバターを囲んでいるように見える。フレームの子なので、AR設置・
 * 卓上ミニサイズ・つかみ移動にもそのまま追従する。
 *
 * 表示は端末に合わせて変える(HMDならゴーグルとコントローラ、スマホなら板)。
 * 顔や名前は出さず、あくまで「そこに誰かが居る」ことだけを伝える。
 */
import * as THREE from 'three';

export type PeerDevice = 'hmd' | 'phone' | 'desktop';

/** 位置と向き(x,y,z, qx,qy,qz,qw)。送信量を抑えるため配列で持つ */
export type PeerNode = number[];

export interface PeerState {
  device?: PeerDevice;
  /** 頭(またはカメラ) */
  h?: PeerNode;
  /** 左手・右手(HMDのみ) */
  l?: PeerNode;
  r?: PeerNode;
}

/**
 * 更新が途絶えた視聴者を消すまでの時間。
 * 送る側は動いていない間は数秒に1回(PEER_KEEPALIVE_MS)しか送らないので、それより十分長くする
 */
const STALE_MS = 10000;
/**
 * 受信間隔に合わせた補間の長さの範囲。
 * 送る側は毎秒4回程度なので、前の位置から次の位置まで「届いた間隔」をかけて動かすと
 * 次の受信とちょうどつながり、カクつかない。止まっていた人が動き出したとき
 * (前の受信から数秒空く)は上限で切って、もっさりしないようにする
 */
const INTERP_MIN_MS = 50;
const INTERP_MAX_MS = 400;
const INTERP_DEFAULT_MS = 250;

/** IDから決まる色。同じ人は常に同じ色になる */
function colorFor(id: string): THREE.Color {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return new THREE.Color().setHSL((hash % 360) / 360, 0.55, 0.62);
}

/**
 * 気配の色をCSSの色で返す。画面の一覧(配信者コンソールの「視聴者の声」など)で
 * 「空間のどの気配がその人か」を色で突き合わせられるようにする
 */
export function peerColorCss(id: string): string {
  return `#${colorFor(id).getHexString()}`;
}

/** 話している印(頭の上の光る輪)の高さ */
const TALK_MARK_HEIGHT = 0.17;

function bodyMaterial(color: THREE.Color): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.45,
    metalness: 0.1,
    transparent: true,
    opacity: 0.9,
  });
}

/** 画面・レンズ面。暗くして「こちらを見ている面」が分かるようにする */
function screenMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: 0x1a1a22, roughness: 0.3, metalness: 0.2 });
}

/** HMD: ゴーグル本体(横長の箱)+ 前面の暗いレンズ面 */
function buildHmd(color: THREE.Color): THREE.Group {
  const group = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.19, 0.09, 0.1), bodyMaterial(color));
  const lens = new THREE.Mesh(new THREE.PlaneGeometry(0.16, 0.065), screenMaterial());
  lens.position.z = -0.051; // 視線方向(-Z)が前
  lens.rotation.y = Math.PI;
  group.add(body, lens);
  return group;
}

/** コントローラ: 握り部分の小さなカプセル */
function buildController(color: THREE.Color): THREE.Group {
  const group = new THREE.Group();
  const grip = new THREE.Mesh(new THREE.CapsuleGeometry(0.022, 0.07, 6, 12), bodyMaterial(color));
  grip.rotation.x = Math.PI / 2.4; // 自然な握りの角度
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(0.035, 0.008, 8, 20),
    bodyMaterial(color),
  );
  ring.position.set(0, 0.03, -0.02);
  ring.rotation.x = Math.PI / 2;
  group.add(grip, ring);
  return group;
}

/** スマホ: 縦長の薄い板。画面側が視聴者の向き */
function buildPhone(color: THREE.Color): THREE.Group {
  const group = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.15, 0.009), bodyMaterial(color));
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.066, 0.135), screenMaterial());
  screen.position.z = -0.005;
  screen.rotation.y = Math.PI;
  group.add(body, screen);
  return group;
}

/** PC: 小さなモニタ(画面+スタンド)。動かないので控えめな大きさ */
function buildDesktop(color: THREE.Color): THREE.Group {
  const group = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.11, 0.012), bodyMaterial(color));
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.155, 0.095), screenMaterial());
  screen.position.z = -0.007;
  screen.rotation.y = Math.PI;
  const stand = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.035, 0.01), bodyMaterial(color));
  stand.position.y = -0.072;
  group.add(body, screen, stand);
  return group;
}

function buildHead(device: PeerDevice, color: THREE.Color): THREE.Group {
  if (device === 'hmd') return buildHmd(color);
  if (device === 'phone') return buildPhone(color);
  return buildDesktop(color);
}

/**
 * 受信した姿勢の間を補間して動かすノード。
 * 新しい値が届いたら「いま表示している姿勢」から「届いた姿勢」へ、前回の受信からの間隔をかけて
 * 一定の速さで動かす(フレームレートに依存しない)。送信頻度を下げても滑らかに見える
 */
class SmoothNode {
  readonly object = new THREE.Group();
  private readonly fromPosition = new THREE.Vector3();
  private readonly fromQuaternion = new THREE.Quaternion();
  private readonly targetPosition = new THREE.Vector3();
  private readonly targetQuaternion = new THREE.Quaternion();
  private started = false;
  private startedAt = 0;
  private duration = INTERP_DEFAULT_MS;
  private lastReceivedAt = 0;

  setTarget(node: PeerNode, now: number): void {
    if (node.length < 7) return;
    this.targetPosition.set(node[0]!, node[1]!, node[2]!);
    this.targetQuaternion.set(node[3]!, node[4]!, node[5]!, node[6]!);
    if (!this.started || !this.object.visible) {
      // 最初の1回(と、手が隠れていた後)は補間せずに合わせる(遠くから飛んでくるのを防ぐ)
      this.started = true;
      this.object.position.copy(this.targetPosition);
      this.object.quaternion.copy(this.targetQuaternion);
      this.fromPosition.copy(this.targetPosition);
      this.fromQuaternion.copy(this.targetQuaternion);
      this.duration = INTERP_DEFAULT_MS;
    } else {
      this.fromPosition.copy(this.object.position);
      this.fromQuaternion.copy(this.object.quaternion);
      const interval = now - this.lastReceivedAt;
      this.duration = Math.min(INTERP_MAX_MS, Math.max(INTERP_MIN_MS, interval));
    }
    this.startedAt = now;
    this.lastReceivedAt = now;
    this.object.visible = true;
  }

  update(now: number): void {
    if (!this.started) return;
    const t = Math.min(1, Math.max(0, (now - this.startedAt) / this.duration));
    this.object.position.lerpVectors(this.fromPosition, this.targetPosition, t);
    this.object.quaternion.slerpQuaternions(this.fromQuaternion, this.targetQuaternion, t);
  }
}

class Peer {
  readonly group = new THREE.Group();
  private readonly head = new SmoothNode();
  private readonly hands: SmoothNode[] = [];
  private device: PeerDevice;
  /** 話している印。頭の形は端末が変わると作り直すので、頭とは別に持って追従させる */
  private readonly talkMark: THREE.Mesh;
  lastSeen = 0;

  constructor(
    readonly id: string,
    device: PeerDevice,
  ) {
    this.device = device;
    const color = colorFor(id);
    this.head.object.add(buildHead(device, color));
    this.group.add(this.head.object);
    this.talkMark = new THREE.Mesh(
      new THREE.TorusGeometry(0.06, 0.012, 8, 32).rotateX(Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x7dffa8, transparent: true, opacity: 0.95 }),
    );
    this.talkMark.visible = false;
    this.group.add(this.talkMark);

    for (let i = 0; i < 2; i += 1) {
      const hand = new SmoothNode();
      hand.object.add(buildController(color));
      hand.object.visible = false;
      this.hands.push(hand);
      this.group.add(hand.object);
    }
  }

  apply(state: PeerState, now: number): void {
    this.lastSeen = now;
    // 端末が変わった(PCで開いていた人がHMDに入った等)ら見た目を作り直す
    if (state.device && state.device !== this.device) {
      this.device = state.device;
      const color = colorFor(this.id);
      this.head.object.clear();
      this.head.object.add(buildHead(this.device, color));
    }
    if (state.h) this.head.setTarget(state.h, now);
    if (state.l) this.hands[0]!.setTarget(state.l, now);
    else this.hands[0]!.object.visible = false;
    if (state.r) this.hands[1]!.setTarget(state.r, now);
    else this.hands[1]!.object.visible = false;
  }

  setTalking(on: boolean): void {
    this.talkMark.visible = on;
  }

  update(now: number): void {
    this.head.update(now);
    for (const hand of this.hands) hand.update(now);
    if (this.talkMark.visible) {
      this.talkMark.position.copy(this.head.object.position);
      this.talkMark.position.y += TALK_MARK_HEIGHT;
      // ゆっくり脈打たせて、遠くからでも「いま話している」と分かるようにする
      const pulse = 1 + 0.18 * Math.sin(performance.now() / 120);
      this.talkMark.scale.setScalar(pulse);
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    this.group.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) material.dispose();
    });
  }
}

export class PeerPresence {
  private readonly peers = new Map<string, Peer>();
  /** 話している視聴者。気配がまだ届いていない人の分も覚えておき、現れたときに付ける */
  private readonly talking = new Set<string>();
  private enabled = true;

  /** @param frame アバターの配置フレーム。位置はこのローカル座標で受け取る */
  constructor(private readonly frame: THREE.Object3D) {}

  get count(): number {
    return this.peers.size;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) this.clear();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  apply(id: string, state: PeerState): void {
    if (!this.enabled) return;
    let peer = this.peers.get(id);
    if (!peer) {
      peer = new Peer(id, state.device ?? 'desktop');
      peer.setTalking(this.talking.has(id));
      this.peers.set(id, peer);
      this.frame.add(peer.group);
    }
    peer.apply(state, performance.now());
  }

  /** 視聴者が話しているか(配信者側で、声の主の気配に印を付ける) */
  setTalking(id: string, on: boolean): void {
    if (on) this.talking.add(id);
    else this.talking.delete(id);
    this.peers.get(id)?.setTalking(on);
  }

  remove(id: string): void {
    this.talking.delete(id);
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.dispose();
    this.peers.delete(id);
  }

  clear(): void {
    for (const peer of this.peers.values()) peer.dispose();
    this.peers.clear();
  }

  /** 毎フレーム呼ぶ。補間の更新と、途絶えた視聴者の掃除 */
  update(): void {
    const now = performance.now();
    for (const [id, peer] of this.peers) {
      if (now - peer.lastSeen > STALE_MS) {
        peer.dispose();
        this.peers.delete(id);
        continue;
      }
      peer.update(now);
    }
  }
}
