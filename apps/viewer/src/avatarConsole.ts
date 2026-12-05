/**
 * 配信者コンソールのアバター管理。
 * VRMをルームのR2領域へアップロードし、「切り替え」を押すとWorker経由で
 * Presence Durable Objectへ通知され、視聴中の全員が読み込み直す。
 * (視聴者ごとにダウンロード完了時点で差し替わるため、切り替えは同時ではない)
 */
import type { AuthProvider } from '@xroomcast/sync';
import { withRoom } from '@xroomcast/sync';

interface VrmItem {
  key: string;
  name: string;
  size: number;
  uploaded: number;
}

interface ListResponse {
  items?: VrmItem[];
  defaultKey?: string | null;
  error?: string;
}

interface AvatarResponse {
  avatar?: { key: string; name: string; url: string } | null;
  /** 席番号 → 現在のアバター(新サーバーのみ。旧サーバーは avatar のみ) */
  avatars?: Record<string, { key: string; name: string; url: string }>;
  error?: string;
}

function formatSize(bytes: number): string {
  if (bytes <= 0) return '';
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function setupAvatarConsole(options: {
  room: string;
  auth: AuthProvider;
  /** 「自動(自分の席)」の解決。自分の配信元が居なければnullを返す */
  resolveOwnSlot?: () => Promise<number | null>;
  /**
   * 自分の配信元がまだ居ないときに仮に使う席(空いていれば席0、埋まっていればnull)。
   * 一人配信なら配信開始で席0になるので、開始前のアバター設定がそのまま当たる
   */
  resolveVacantSlot?: () => Promise<number | null>;
  /**
   * いま配信中の配信元(配信者名と席)の一覧。自分の席が分からないまま操作したとき、どの席か聞くのに使う
   * (中継アプリなど別のもので配信していて、配信者名がコンソールと合っていないとき)
   */
  listLivePublishers?: () => Promise<{ pid: string; slot: number }[]>;
  /**
   * コンソールの配信者名をこの配信元の名前に合わせる(以後「自動」でその席に決まる)。
   * 合わせられないとき(マイク配信中など)は false
   */
  adoptPublisherName?: (pid: string) => boolean;
  /** 操作対象の席が変わったとき(鏡のプレビューが追従する)。nullは未確定 */
  onSeatChanged?: (slot: number | null) => void;
}): void {
  const { room, auth, resolveOwnSlot, resolveVacantSlot, listLivePublishers, adoptPublisherName, onSeatChanged } =
    options;

  const statusEl = document.getElementById('a-status') as HTMLDivElement;
  const fileInput = document.getElementById('a-file') as HTMLInputElement;
  const uploadButton = document.getElementById('a-upload') as HTMLButtonElement;
  const progressEl = document.getElementById('a-progress') as HTMLProgressElement;
  const listEl = document.getElementById('a-list') as HTMLUListElement;
  const emptyEl = document.getElementById('a-empty') as HTMLParagraphElement;
  const defaultButton = document.getElementById('a-default') as HTMLButtonElement;
  const reloadButton = document.getElementById('a-reload') as HTMLButtonElement;
  const slotSelect = document.getElementById('a-slot') as HTMLSelectElement | null;
  const clearButton = document.getElementById('a-clear') as HTMLButtonElement | null;

  /** 操作対象の席。'auto' は自分(配信者名)の配信元の席に追従する */
  let slotChoice: 'auto' | number = slotSelect && slotSelect.value !== 'auto' ? Number(slotSelect.value) || 0 : 'auto';
  /** 「自動」の解決結果(自分の配信元が居なければnull) */
  let autoSlot: number | null = null;
  /** 「自動」が未解決のときの仮の席(resolveVacantSlot の結果) */
  let vacantSlot: number | null = null;
  /** 席番号 → 配信中のVRMキー */
  let currentKeys: Record<string, string> = {};
  let defaultKey: string | null = null;
  let busy = false;
  let lastItems: VrmItem[] = [];

  /** いま操作対象になっている席番号(自動が未解決ならnull) */
  function effectiveSlot(): number | null {
    return slotChoice === 'auto' ? (autoSlot ?? vacantSlot) : slotChoice;
  }

  /** 「自動」を解決し直す。自分の配信元が居なければ、仮の席も引く */
  async function resolveAuto(): Promise<void> {
    autoSlot = resolveOwnSlot ? await resolveOwnSlot() : null;
    vacantSlot = autoSlot === null && resolveVacantSlot ? await resolveVacantSlot() : null;
  }

  /** 操作対象の席の変化を外へ知らせる(同じ値の連打は抑える) */
  let reportedSeat: number | null | undefined;
  function reportSeat(): void {
    const seat = effectiveSlot();
    if (seat === reportedSeat) return;
    reportedSeat = seat;
    onSeatChanged?.(seat);
  }

  /** いま選択中の席の配信中キー */
  function currentKey(): string | null {
    const slot = effectiveSlot();
    return slot === null ? null : (currentKeys[String(slot)] ?? null);
  }

  function setStatus(text: string, kind: 'idle' | 'live' | 'error' = 'idle'): void {
    statusEl.textContent = text;
    statusEl.classList.toggle('live', kind === 'live');
    statusEl.classList.toggle('error', kind === 'error');
  }

  function setBusy(on: boolean): void {
    busy = on;
    uploadButton.disabled = on;
    reloadButton.disabled = on;
    defaultButton.disabled = on;
    if (clearButton) clearButton.disabled = on;
    for (const button of listEl.querySelectorAll('button')) button.disabled = on;
  }

  async function callJson(
    path: string,
    init: RequestInit = {},
  ): Promise<Record<string, unknown>> {
    const res = await fetch(withRoom(path, room), {
      ...init,
      headers: { ...init.headers, ...(await auth.headers()) },
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(data.error ?? `${path} が失敗 (${res.status})`));
    return data;
  }

  function render(items: VrmItem[]): void {
    lastItems = items;
    listEl.replaceChildren();
    emptyEl.hidden = items.length > 0;
    const current = currentKey();

    for (const item of items) {
      const li = document.createElement('li');
      li.classList.toggle('current', item.key === current);

      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = item.name;
      li.appendChild(name);

      const size = document.createElement('span');
      size.className = 'size';
      size.textContent = formatSize(item.size);
      li.appendChild(size);

      const switchButton = document.createElement('button');
      switchButton.className = 'small primary';
      switchButton.textContent = item.key === current ? '配信中' : '切り替え';
      switchButton.disabled = item.key === current || busy;
      switchButton.addEventListener('click', () => void switchTo(item.key, item.name));
      li.appendChild(switchButton);

      const deleteButton = document.createElement('button');
      deleteButton.className = 'small danger';
      deleteButton.textContent = '削除';
      deleteButton.disabled = busy;
      deleteButton.addEventListener('click', () => void remove(item.name));
      li.appendChild(deleteButton);

      listEl.appendChild(li);
    }

    defaultButton.hidden = defaultKey === null;
    defaultButton.disabled = busy || defaultKey === current;
    defaultButton.textContent =
      defaultKey === current ? '既定のVRMを配信中' : '既定のVRMに切り替え';
    // 空ける対象(そのアバター)が無い席ではボタンを無効化する
    if (clearButton) clearButton.disabled = busy || current === null;
  }

  /** 席の表記(「自動」は解決結果も添える) */
  function seatLabel(): string {
    if (slotChoice === 'auto') {
      if (autoSlot !== null) return `自分の席(席${autoSlot})`;
      return vacantSlot === null ? '自分の席(未確定)' : `席${vacantSlot}(配信開始前のため仮)`;
    }
    return `席${slotChoice}`;
  }

  /** いま選択中の席の状態をステータス行へ出す */
  function reportCurrent(): void {
    const slot = effectiveSlot();
    if (slot === null) {
      setStatus(
        '自分の席が未確定で、席0はほかの配信者が使用中です(ブリッジ/HMD配信を開始すると決まります。先に選ぶ場合は席番号を手動で)',
      );
      return;
    }
    const key = currentKey();
    if (key) {
      const name = key.slice(key.lastIndexOf('/') + 1);
      setStatus(`${seatLabel()}: 配信中のアバター: ${name}`, 'live');
    } else if (slot === 0) {
      setStatus('まだ切り替えていません(視聴者は視聴URLの既定VRMを表示中)');
    } else {
      setStatus(`${seatLabel()}はまだアバター未設定です`);
    }
  }

  /**
   * 一覧と席の状態を取り直す。
   * keepStatus: 操作(切り替え・削除・席を空ける)の結果をステータス行に残す。
   * 以前は操作の直後に取り直して「配信中のアバター: …」で上書きしていたため、
   * 失敗の理由が一瞬で消え、押しても何も起きないように見えていた
   */
  async function refresh(keepStatus = false): Promise<void> {
    try {
      const [listed, current] = await Promise.all([
        callJson('/api/vrm/list') as Promise<ListResponse>,
        callJson('/api/avatar') as Promise<AvatarResponse>,
        resolveAuto(),
      ]);
      defaultKey = listed.defaultKey ?? null;
      currentKeys = {};
      // 旧サーバーは avatar(席0)だけを返す
      if (current.avatar?.key) currentKeys['0'] = current.avatar.key;
      for (const [slotKey, record] of Object.entries(current.avatars ?? {})) {
        if (record?.key) currentKeys[slotKey] = record.key;
      }
      render(listed.items ?? []);
      if (!keepStatus) reportCurrent();
      reportSeat();
    } catch (error) {
      setStatus(`一覧の取得に失敗: ${String(error)}`, 'error');
    }
  }

  /** 直前の seatForAction で席を確かめたか(席を空けるときに確認を二重に出さない) */
  let seatConfirmed = false;

  /**
   * 操作する席を決める。「自動」で決まらないとき(席0がほかの配信元で埋まっていて、自分の配信者名の
   * 配信元が見つからない)は、配信中の席が1つならその席でよいか確かめる。よければコンソールの
   * 配信者名をその配信元に合わせ、以後は「自動」のまま聞かずにその席に決まるようにする
   * (中継アプリとコンソールで配信者名がずれていたのが原因なので、ずれ自体を直す)。
   * 他人の席を黙って差し替えないよう、初回だけは必ず聞く
   */
  async function seatForAction(action: string): Promise<number | null> {
    seatConfirmed = false;
    let slot = effectiveSlot();
    if (slot === null) {
      await resolveAuto();
      slot = effectiveSlot();
    }
    if (slot !== null) return slot;
    const live = listLivePublishers ? await listLivePublishers() : [];
    if (live.length === 1) {
      const { pid, slot: only } = live[0] as { pid: string; slot: number };
      const ok = window.confirm(
        '自分の席が分かりません(このコンソールの配信者名で配信しているものが見つかりません)。\n' +
          `いま配信中なのは席${only}(配信者名「${pid}」)です。席${only}の${action}か?\n\n` +
          `OKなら、このコンソールの配信者名も「${pid}」に合わせ、次からは聞かずに席${only}にします。\n` +
          'ほかの人の席なら「キャンセル」を押して、アバター欄の「席」で自分の席を選んでください',
      );
      if (!ok) {
        setStatus('取りやめました。アバター欄の「席」で自分の席を選んでから、もう一度押してください', 'error');
        return null;
      }
      seatConfirmed = true;
      if (adoptPublisherName?.(pid)) {
        // 「自動」のまま、その席に決まった状態にする(次の解決でも配信者名で同じ席が引ける)
        autoSlot = only;
      } else {
        // 配信者名を変えられない(マイク配信中など)ときは、席を手動で固定する
        slotChoice = only;
        if (slotSelect) slotSelect.value = String(only);
      }
      render(lastItems);
      reportSeat();
      return only;
    }
    setStatus(
      live.length > 1
        ? `自分の席が分かりません。いま配信中なのは${[...new Set(live.map((p) => p.slot))].sort((a, b) => a - b).map((s) => `席${s}`).join('・')}です。アバター欄の「席」で自分の席を選んでから、もう一度押してください`
        : '自分の席が分かりません。アバター欄の「席」で席を選んでから、もう一度押してください',
      'error',
    );
    slotSelect?.focus();
    return null;
  }

  async function switchTo(vrmKey: string, name: string): Promise<void> {
    setBusy(true);
    try {
      const slot = await seatForAction(`アバターを「${name}」に切り替えます`);
      if (slot === null) return;
      setStatus(`${seatLabel()}を「${name}」に切り替えています...`);
      await callJson('/api/avatar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: vrmKey, slot }),
      });
      currentKeys[String(slot)] = vrmKey;
      setStatus(`${seatLabel()}を「${name}」に切り替えました(視聴者はDL完了順に反映されます)`, 'live');
    } catch (error) {
      setStatus(`切り替えに失敗: ${String(error)}`, 'error');
    } finally {
      setBusy(false);
      await refresh(true);
    }
  }

  async function remove(name: string): Promise<void> {
    if (!window.confirm(`「${name}」を削除しますか?`)) return;
    setBusy(true);
    try {
      await callJson(`/api/vrm/delete?name=${encodeURIComponent(name)}`, { method: 'POST' });
      setStatus(`「${name}」を削除しました`);
    } catch (error) {
      setStatus(`削除に失敗: ${String(error)}`, 'error');
    } finally {
      setBusy(false);
      await refresh(true);
    }
  }

  /** 進捗を出したいので fetch ではなく XHR を使う(fetchは上りの進捗を取れない) */
  async function upload(file: File): Promise<{ key?: string; name?: string }> {
    // XHRのヘッダは同期的に積むため、資格情報は open の前に解決しておく
    const authHeaders = await auth.headers();
    return new Promise((resolve, reject) => {
      const path = withRoom(`/api/vrm/upload?name=${encodeURIComponent(file.name)}`, room);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', path);
      for (const [name, value] of Object.entries(authHeaders)) xhr.setRequestHeader(name, value);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        progressEl.value = (event.loaded / event.total) * 100;
        const mb = (event.loaded / 1024 / 1024).toFixed(1);
        const totalMb = (event.total / 1024 / 1024).toFixed(1);
        setStatus(`アップロード中... ${mb} / ${totalMb} MB`);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as { key?: string; name?: string });
          } catch {
            resolve({});
          }
          return;
        }
        let message = `アップロードに失敗 (${xhr.status})`;
        try {
          message = String((JSON.parse(xhr.responseText) as { error?: string }).error ?? message);
        } catch {
          // JSONでない応答はそのまま既定メッセージ
        }
        reject(new Error(message));
      };
      xhr.onerror = () => reject(new Error('ネットワークエラー'));
      xhr.send(file);
    });
  }

  uploadButton.addEventListener('click', () => {
    const file = fileInput.files?.[0];
    if (!file) {
      setStatus('VRMファイルを選択してください', 'error');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.vrm')) {
      setStatus('拡張子が .vrm のファイルを選んでください', 'error');
      return;
    }
    setBusy(true);
    progressEl.hidden = false;
    progressEl.value = 0;
    upload(file)
      .then(async (uploaded) => {
        fileInput.value = '';
        // 上げたらそのまま切り替える(「アップロード → 一覧で切り替え」の二段階で迷わせない)
        if (uploaded.key) {
          await switchTo(uploaded.key, uploaded.name ?? file.name);
        } else {
          setStatus(`「${file.name}」をアップロードしました`, 'live');
          await refresh(true);
        }
      })
      .catch((error: unknown) => {
        setStatus(`アップロードに失敗: ${String(error)}`, 'error');
      })
      .finally(() => {
        progressEl.hidden = true;
        setBusy(false);
      });
  });

  /** 席のアバターを外す(退席の掃除。配信元の居ない席は視聴者からも消える) */
  async function clearSeat(): Promise<void> {
    const slot = await seatForAction('アバターを外します');
    if (slot === null) return;
    if (!seatConfirmed && !window.confirm(`${seatLabel()}のアバターを外しますか?`)) return;
    setBusy(true);
    try {
      await callJson('/api/avatar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: null, slot }),
      });
      delete currentKeys[String(slot)];
      setStatus(`${seatLabel()}を空けました`);
    } catch (error) {
      setStatus(`席を空けられませんでした: ${String(error)}`, 'error');
    } finally {
      setBusy(false);
      await refresh(true);
    }
  }

  reloadButton.addEventListener('click', () => void refresh());
  defaultButton.addEventListener('click', () => {
    if (defaultKey) void switchTo(defaultKey, defaultKey);
  });
  clearButton?.addEventListener('click', () => void clearSeat());
  // 席の切り替えは表示の対象を変えるだけ(一覧は共通なので取得し直さない)。
  // 「自動」へ戻したときだけ解決し直す
  slotSelect?.addEventListener('change', () => {
    if (slotSelect.value === 'auto') {
      slotChoice = 'auto';
      void resolveAuto().then(() => {
        render(lastItems);
        reportCurrent();
        reportSeat();
      });
      return;
    }
    slotChoice = Number(slotSelect.value) || 0;
    render(lastItems);
    reportCurrent();
    reportSeat();
  });

  void refresh();
}
