/**
 * ステージのモデル(GLB)に入っているアニメーションを再生する。
 *
 * - 入っているクリップを**全部、同時にループ再生**する(回るミラーボール・舞う花びら・点滅する看板など)。
 *   どれを鳴らすかを選ぶ仕組みは持たない(演出ボタンは今後の実装.md)
 * - 時間は描画ループの経過秒(`clock.elapsedTime`)をそのまま受け取り、前回との差で進める。
 *   隠している間に呼ばれなかったぶんは一気に進めず、1回あたり最大 MAX_STEP 秒に抑える
 *   (戻ってきた瞬間に早送りされて見えないように)
 * - 視聴者ごとに再生を始めた時刻が違うので、全員で動きが揃うことはない(ループする飾りなら気にならない)
 */
import * as THREE from 'three';

/** 1回の update で進める最大の秒数 */
const MAX_STEP = 0.1;

export class StageAnimator {
  private readonly mixer: THREE.AnimationMixer;
  private lastElapsed: number | null = null;

  constructor(
    private readonly root: THREE.Object3D,
    clips: readonly THREE.AnimationClip[],
  ) {
    this.mixer = new THREE.AnimationMixer(root);
    for (const clip of clips) this.mixer.clipAction(clip).play();
  }

  /** 経過秒(描画ループの時計)を渡す */
  update(elapsedSeconds: number): void {
    const step =
      this.lastElapsed === null ? 0 : Math.min(MAX_STEP, Math.max(0, elapsedSeconds - this.lastElapsed));
    this.lastElapsed = elapsedSeconds;
    this.mixer.update(step);
  }

  dispose(): void {
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.root);
  }
}
