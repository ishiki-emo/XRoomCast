/**
 * ステージのモデルに入っているアニメーションが、描画ループの経過秒で進むこと
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { StageAnimator } from '../src/stageAnimation';

/** 1秒で x が 0 → 1 に動くクリップ(ループ) */
function makeScene(): { root: THREE.Object3D; target: THREE.Object3D; clip: THREE.AnimationClip } {
  const root = new THREE.Object3D();
  const target = new THREE.Object3D();
  target.name = 'mover';
  root.add(target);
  const track = new THREE.NumberKeyframeTrack('mover.position[x]', [0, 1], [0, 1]);
  return { root, target, clip: new THREE.AnimationClip('move', 1, [track]) };
}

describe('StageAnimator', () => {
  it('経過秒の差だけ進める', () => {
    const { root, target, clip } = makeScene();
    const animator = new StageAnimator(root, [clip]);
    animator.update(10); // 最初の呼び出しは基準を取るだけ
    expect(target.position.x).toBeCloseTo(0);
    animator.update(10.05);
    expect(target.position.x).toBeCloseTo(0.05);
    animator.update(10.1);
    expect(target.position.x).toBeCloseTo(0.1);
  });

  it('しばらく呼ばれなかった後も、一気に早送りしない', () => {
    const { root, target, clip } = makeScene();
    const animator = new StageAnimator(root, [clip]);
    animator.update(0);
    animator.update(5); // 隠していた5秒ぶんは、最大0.1秒だけ進める
    expect(target.position.x).toBeCloseTo(0.1);
  });

  it('ループする', () => {
    const { root, target, clip } = makeScene();
    const animator = new StageAnimator(root, [clip]);
    animator.update(0);
    for (let t = 0.1; t <= 1.25 + 1e-9; t += 0.05) animator.update(t);
    expect(target.position.x).toBeCloseTo(0.25, 1);
  });

  it('止めると動かなくなる', () => {
    const { root, target, clip } = makeScene();
    const animator = new StageAnimator(root, [clip]);
    animator.update(0);
    animator.update(0.05);
    animator.dispose();
    const before = target.position.x;
    animator.update(0.1);
    expect(target.position.x).toBe(before);
  });
});
