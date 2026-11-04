/**
 * VRMファイルの決まりごと(ファイル名の検証・大きさの上限)と、既定のアバター。
 *
 * 既定のアバターは、ルームでアバターを選ぶ前に視聴者へ配るVRM。
 * 管理画面から差し替えられるよう、**選んだR2キーをKVに記録する**。
 * 記録が無ければ、セットアップで決めた `DEFAULT_VRM_KEY`(wrangler の vars)を使う
 * (デプロイし直さずに変えられるようにしつつ、これまでの環境はそのまま動かす)
 */

/**
 * アップロードVRMのサイズ上限。Workersのリクエストボディ上限(100MB)より
 * 手前で弾いて、分かりやすいエラーを返す
 */
export const MAX_VRM_BYTES = 80 * 1024 * 1024;

/** 管理画面からアップロードした既定のアバターの置き場所(ルームのファイルと混ぜない) */
export const DEFAULT_AVATAR_PREFIX = 'defaults/';

/** 管理画面で選んだ既定のアバターのR2キー(KV) */
const DEFAULT_AVATAR_KV_KEY = 'admin:default-vrm';

export interface DefaultAvatarEnv {
  SFU_STATE: KVNamespace;
  DEFAULT_VRM_KEY?: string;
}

/**
 * アップロードされたファイル名の検証。日本語名は許すが、パス区切り・
 * 相対参照・制御文字は弾く(R2キーに直接使うため)
 */
export function sanitizeVrmName(raw: string): string | null {
  const base = (raw.split(/[\\/]/).pop() ?? '').trim();
  if (!base || base.length > 100) return null;
  if (base.startsWith('.') || base.includes('..')) return null;
  if (/[\u0000-\u001f\u007f]/.test(base)) return null;
  if (!base.toLowerCase().endsWith('.vrm')) return null;
  return base;
}

/** 管理画面で選んだ既定のアバター(選んでいなければ null) */
export async function chosenDefaultVrmKey(env: DefaultAvatarEnv): Promise<string | null> {
  return env.SFU_STATE.get(DEFAULT_AVATAR_KV_KEY);
}

/** いま使う既定のアバターのR2キー(管理画面で選んだもの → セットアップで決めたもの) */
export async function defaultVrmKey(env: DefaultAvatarEnv): Promise<string | null> {
  return (await chosenDefaultVrmKey(env)) ?? env.DEFAULT_VRM_KEY ?? null;
}

/** 既定のアバターを選ぶ。null でセットアップで決めたものへ戻す */
export async function setDefaultVrmKey(env: DefaultAvatarEnv, key: string | null): Promise<void> {
  if (key === null) await env.SFU_STATE.delete(DEFAULT_AVATAR_KV_KEY);
  else await env.SFU_STATE.put(DEFAULT_AVATAR_KV_KEY, key);
}

/** 管理画面からアップロードした既定のアバターのキーか */
export function isDefaultAvatarKey(key: string): boolean {
  if (!key.startsWith(DEFAULT_AVATAR_PREFIX)) return false;
  const name = key.slice(DEFAULT_AVATAR_PREFIX.length);
  return sanitizeVrmName(name) === name;
}
