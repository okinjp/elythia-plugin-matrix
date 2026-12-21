/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 同期の状態 (matrix-js-sdk の SyncState) の、画面への出し方。
// SDK を import しない (node --test で試す)。ClientView が Sync イベントで
// 受けた状態の名前を渡し、ここで「出すかどうか・文言・色味」を決める。
// エラーの中身 (SDK の文面) は出さない。問題があることだけを知らせる。

/** A sync problem or wait worth one quiet line. Healthy sync shows nothing. */
export type SyncNotice = {
	kind: 'connecting' | 'reconnecting' | 'catchingUp' | 'error' | 'stopped';
	label: string;
	/** Shown in the error colour instead of the muted one. */
	isError: boolean;
};

/**
 * Reads a sync state name (the SDK's SyncState values are plain strings:
 * PREPARED / SYNCING / ERROR / RECONNECTING / CATCHUP / STOPPED).
 * `prepared` is whether the initial sync has completed at least once.
 * Returns null while the connection is healthy.
 */
export function syncNotice(state: string, prepared: boolean): SyncNotice | null {
	switch (state) {
		case 'ERROR':
			return { kind: 'error', label: '接続に問題があります', isError: true };
		case 'STOPPED':
			return { kind: 'stopped', label: '接続が止まっています', isError: true };
		case 'RECONNECTING':
			return { kind: 'reconnecting', label: '再接続しています', isError: false };
		case 'CATCHUP':
			return { kind: 'catchingUp', label: '遅れを取り戻しています', isError: false };
		case 'PREPARED':
		case 'SYNCING':
			return prepared ? null : { kind: 'connecting', label: '接続しています', isError: false };
		default:
			// まだ Sync イベントが来ていない (空文字)、あるいは知らない状態。
			// 初期同期の前は接続中として出し、済んだ後は静かにする
			return prepared ? null : { kind: 'connecting', label: '接続しています', isError: false };
	}
}
