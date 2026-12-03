/**
 * 配信者コンソールの「視聴者の声」。
 *
 * presence で知らされた視聴者の声のトラックを購読して鳴らし、いま話している人を出す。
 * 「視聴者の声を全部ミュート」と、一人ずつのミュートを置く。
 * Questから配信しているときも同じページなので、VRの中でもそのまま鳴る
 * (VRのパネルの表示と操作は broadcastPreview 側が受け持ち、ここから状態を渡す)。
 *
 * **鳴らすのは `<audio>` 要素。** WebRTCのリモート音声を要素で鳴らすと、ブラウザの
 * エコー除去がそれを「スピーカーから出した音」として扱い、配信者のマイクから差し引く。
 * Web Audio で鳴らすとエコー除去の対象から外れる環境があり、会場のスピーカーや
 * 配信者のPCのスピーカーから回り込んだ視聴者の声が、配信者の声に乗って全員へ流れてしまう。
 * それでも完全には消えないので、配信者はヘッドホンを使う(ガイドに記載)。
 */
import { ViewerVoiceReceiver, type AuthProvider } from '@xroomcast/sync';
import { peerColorCss } from '@xroomcast/viewer-core';
import { normalizeVoice, type RoomSettings } from './config';

export interface ViewerVoiceMessage {
  type?: string;
  id?: string;
  sessionId?: string;
  trackName?: string;
  talking?: boolean;
  voices?: { id: string; sessionId: string; trackName: string; talking: boolean }[];
}

export interface ViewerVoiceConsoleHandle {
  /** presence のメッセージ(viewerVoices / viewerVoice / viewerVoiceLeft)を渡す。扱ったら true */
  handleMessage(data: ViewerVoiceMessage): boolean;
  /** ルーム設定の声の受け付け(止めている間は鳴らさない) */
  setRoomVoice(mode: RoomSettings['voice']): void;
  /** presence が切れた(繋がり直すと一覧が届き直す) */
  reset(): void;
  /** 全部ミュートの切り替え(VRのパネルから) */
  setAllMuted(muted: boolean): void;
}

interface Entry {
  id: string;
  talking: boolean;
  muted: boolean;
  audio: HTMLAudioElement | null;
  row: HTMLLIElement;
}

const STORAGE_KEY = 'xroomcast.viewerVoice.allMuted';

export function setupViewerVoiceConsole(options: {
  room: string;
  auth: AuthProvider;
  /** 話している視聴者の気配に印を付ける(プレビュー/VR) */
  setPeerTalking(id: string, on: boolean): void;
  /** VRのパネル向けの要約(見出しに出す)と、全部ミュートの状態 */
  onSummary(text: string, allMuted: boolean): void;
  /** 誰かが話し始めた(VRでコントローラを震わせる等) */
  onTalkStart?(): void;
}): ViewerVoiceConsoleHandle {
  const statusEl = document.getElementById('vv-status') as HTMLElement;
  const listEl = document.getElementById('vv-list') as HTMLUListElement;
  const muteAllButton = document.getElementById('vv-mute-all') as HTMLButtonElement;
  const sink = document.getElementById('vv-sink') as HTMLElement;

  const receiver = new ViewerVoiceReceiver(location.origin, options.room, options.auth);
  const entries = new Map<string, Entry>();
  let allMuted = false;
  try {
    allMuted = localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    // 覚えられないだけ
  }
  let roomVoice = normalizeVoice('ptt');
  /** 自動再生に断られた要素(次にページを触ったときに鳴らし直す) */
  const blocked = new Set<HTMLAudioElement>();
  let lastError = '';

  receiver.onError = (message) => {
    lastError = `視聴者の声を受け取れませんでした: ${message}`;
    render();
  };

  receiver.onTrack = (id, track) => {
    const entry = entries.get(id);
    if (!entry) return;
    if (!track) {
      detachAudio(entry);
      return;
    }
    // 同じ要素を使い回す(トラックが変わったときだけ差し替える)
    const audio = entry.audio ?? document.createElement('audio');
    audio.autoplay = true;
    audio.srcObject = new MediaStream([track]);
    if (!entry.audio) {
      entry.audio = audio;
      sink.append(audio);
    }
    applyMute(entry);
    play(audio);
  };

  function play(audio: HTMLAudioElement): void {
    void audio.play().then(
      () => {
        blocked.delete(audio);
        render();
      },
      () => {
        // 自動再生の制限。ページのどこかを触ったら鳴らし直す
        blocked.add(audio);
        render();
      },
    );
  }

  const retryBlocked = (): void => {
    for (const audio of [...blocked]) play(audio);
  };
  window.addEventListener('pointerdown', retryBlocked);
  window.addEventListener('keydown', retryBlocked);

  function detachAudio(entry: Entry): void {
    if (!entry.audio) return;
    blocked.delete(entry.audio);
    entry.audio.srcObject = null;
    entry.audio.remove();
    entry.audio = null;
  }

  function applyMute(entry: Entry): void {
    if (entry.audio) entry.audio.muted = allMuted || entry.muted || roomVoice === 'off';
  }

  function label(id: string): string {
    return `視聴者 ${id.slice(0, 4)}`;
  }

  function createRow(id: string): HTMLLIElement {
    const row = document.createElement('li');
    const swatch = document.createElement('span');
    swatch.className = 'vv-swatch';
    // 空間の気配と同じ色。プレビュー/VRでどの気配の人かを突き合わせられる
    swatch.style.background = peerColorCss(id);
    const name = document.createElement('span');
    name.className = 'vv-name';
    name.textContent = label(id);
    const state = document.createElement('span');
    state.className = 'vv-state';
    const mute = document.createElement('button');
    mute.className = 'small';
    mute.addEventListener('click', () => {
      const entry = entries.get(id);
      if (!entry) return;
      entry.muted = !entry.muted;
      applyMute(entry);
      render();
    });
    row.append(swatch, name, state, mute);
    return row;
  }

  function upsert(info: { id: string; sessionId: string; trackName: string; talking: boolean }): void {
    let entry = entries.get(info.id);
    if (!entry) {
      entry = { id: info.id, talking: false, muted: false, audio: null, row: createRow(info.id) };
      entries.set(info.id, entry);
      listEl.append(entry.row);
    }
    receiver.add(info);
    setTalking(entry, info.talking);
  }

  function setTalking(entry: Entry, talking: boolean): void {
    if (entry.talking === talking) return;
    entry.talking = talking;
    options.setPeerTalking(entry.id, talking);
    if (talking && !entry.muted && !allMuted) options.onTalkStart?.();
    // 誰も話していない隙に、溜まった古い購読を片付ける
    if (!talking && ![...entries.values()].some((e) => e.talking)) receiver.compactIfIdle();
  }

  function remove(id: string): void {
    const entry = entries.get(id);
    if (!entry) return;
    options.setPeerTalking(id, false);
    detachAudio(entry);
    entry.row.remove();
    entries.delete(id);
    receiver.remove(id);
  }

  function render(): void {
    const talking = [...entries.values()].filter((e) => e.talking);
    for (const entry of entries.values()) {
      entry.row.classList.toggle('talking', entry.talking);
      entry.row.classList.toggle('muted', entry.muted);
      const state = entry.row.querySelector('.vv-state') as HTMLElement;
      state.textContent = entry.talking ? (entry.muted ? '🎙 話し中(ミュート中)' : '🎙 話し中') : '';
      const mute = entry.row.querySelector('button') as HTMLButtonElement;
      mute.textContent = entry.muted ? 'ミュート解除' : 'この人をミュート';
    }
    muteAllButton.textContent = allMuted ? '🔇 全部ミュート中(押すと戻す)' : '🔊 視聴者の声を全部ミュート';
    muteAllButton.classList.toggle('danger', allMuted);

    let summary: string;
    if (roomVoice === 'off') {
      summary = '視聴者の声は受け付けていません(ルーム設定)';
    } else if (talking.length > 0) {
      summary = `🎙 話している: ${talking.map((e) => label(e.id)).join('、')}`;
    } else if (entries.size > 0) {
      summary = `声を出せる視聴者 ${entries.size}人(いまは誰も話していません)`;
    } else {
      summary = 'まだ誰も話していません';
    }
    if (allMuted && roomVoice !== 'off') summary += ' ・全部ミュート中';
    const text = blocked.size > 0 ? `${summary}\n🔈 ページのどこかを押すと視聴者の声が鳴ります` : summary;
    statusEl.textContent = lastError ? `${text}\n${lastError}` : text;
    statusEl.classList.toggle('live', talking.length > 0 && !allMuted);

    const vrText =
      roomVoice === 'off'
        ? '視聴者の声: 受け付けていません'
        : talking.length > 0
          ? `視聴者の声: 🎙 ${talking.length}人が話し中`
          : `視聴者の声(${entries.size}人)`;
    options.onSummary(vrText, allMuted);
  }

  function setAllMuted(muted: boolean): void {
    allMuted = muted;
    try {
      localStorage.setItem(STORAGE_KEY, muted ? '1' : '0');
    } catch {
      // 覚えられないだけ
    }
    for (const entry of entries.values()) applyMute(entry);
    render();
  }
  muteAllButton.addEventListener('click', () => setAllMuted(!allMuted));

  window.addEventListener('pagehide', () => receiver.close());
  render();

  return {
    handleMessage(data) {
      if (data.type === 'viewerVoices' && Array.isArray(data.voices)) {
        // 接続時の一覧。知っているのに一覧に無い人は、切れている間に退室した
        const present = new Set(data.voices.map((v) => v.id));
        for (const id of [...entries.keys()]) if (!present.has(id)) remove(id);
        for (const voice of data.voices) upsert(voice);
        render();
        return true;
      }
      if (
        data.type === 'viewerVoice' &&
        typeof data.id === 'string' &&
        typeof data.sessionId === 'string' &&
        typeof data.trackName === 'string'
      ) {
        lastError = '';
        upsert({
          id: data.id,
          sessionId: data.sessionId,
          trackName: data.trackName,
          talking: data.talking === true,
        });
        render();
        return true;
      }
      if (data.type === 'viewerVoiceLeft' && typeof data.id === 'string') {
        remove(data.id);
        render();
        return true;
      }
      return false;
    },
    setRoomVoice(mode) {
      roomVoice = normalizeVoice(mode);
      for (const entry of entries.values()) applyMute(entry);
      render();
    },
    reset() {
      for (const id of [...entries.keys()]) remove(id);
      receiver.clear();
      render();
    },
    setAllMuted,
  };
}
