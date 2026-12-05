/** 席の片付けの判定(Durable Object から使う。ストレージに触らない純粋な関数) */

/**
 * 配信者の居ない席に残ったアバター(席1以降)と、その片付け時刻。
 * 片付けは配信者の退席・失効をきっかけにしていたため、アバターだけ決めて配信しなかった席
 * (コンソールの席を手で選んだ・配信者名が合っていなかった など)は、いつまでも視聴ページに残っていた。
 * 「アバターを決めてから配信を始める」ための猶予として、決めてから graceMs は待つ。
 * ポーズか声のどちらかが届いている席は、配信中とみなして残す。席0は待機表示の仕様なので対象外
 */
export function vacantAvatarSlots(
  avatars: Iterable<[number, { ts: number }]>,
  occupiedSlots: ReadonlySet<number>,
  graceMs: number,
): { slot: number; expiresAt: number }[] {
  const result: { slot: number; expiresAt: number }[] = [];
  for (const [slot, record] of avatars) {
    if (slot === 0 || occupiedSlots.has(slot)) continue;
    const ts = Number.isFinite(record.ts) ? record.ts : 0;
    result.push({ slot, expiresAt: ts + graceMs });
  }
  return result;
}
