import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PeerPresence } from '../src/peers';

const pose = (x: number): number[] => [x, 0, 0, 0, 0, 0, 1];

describe('視聴者の気配の補間', () => {
  afterEach(() => vi.restoreAllMocks());

  /** 時刻を差し替えて、頭のオブジェクト(気配のグループの最初の子)を返す */
  function setup() {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const frame = new THREE.Group();
    const presence = new PeerPresence(frame);
    const head = () => frame.children[0]!.children[0]!;
    return { presence, head, setNow: (t: number) => (now = t) };
  }

  it('最初の1回は補間せずにその位置へ置く', () => {
    const { presence, head } = setup();
    presence.apply('a', { device: 'desktop', h: pose(1) });
    presence.update();
    expect(head().position.x).toBeCloseTo(1);
  });

  it('次の受信までの間隔をかけて一定の速さで動く(毎秒4回でも途中の位置が出る)', () => {
    const { presence, head, setNow } = setup();
    presence.apply('a', { device: 'desktop', h: pose(0) });
    setNow(250);
    presence.apply('a', { device: 'desktop', h: pose(1) });
    setNow(375); // 届いた間隔(250ms)の半分
    presence.update();
    expect(head().position.x).toBeCloseTo(0.5);
    setNow(500);
    presence.update();
    expect(head().position.x).toBeCloseTo(1);
  });

  it('止まっていた人が動き出したときは、補間を長くしすぎない', () => {
    const { presence, head, setNow } = setup();
    presence.apply('a', { device: 'desktop', h: pose(0) });
    setNow(4000); // 生存送信の間隔ぶん空いた
    presence.apply('a', { device: 'desktop', h: pose(1) });
    setNow(4400);
    presence.update();
    expect(head().position.x).toBeCloseTo(1);
  });

  it('生存送信の間隔(4秒)では消えず、10秒途絶えたら消える', () => {
    const { presence, setNow } = setup();
    presence.apply('a', { device: 'desktop', h: pose(0) });
    setNow(4000);
    presence.update();
    expect(presence.count).toBe(1);
    setNow(10_001);
    presence.update();
    expect(presence.count).toBe(0);
  });
});
