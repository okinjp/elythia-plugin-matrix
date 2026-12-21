/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// ルーム一覧の各行に出す情報 (最終メッセージの断片と時刻) の整形。
// SDK を import しない (node --test で試す)。ClientView が Room から取り出した
// 値を渡し、ここで画面に出す形に整える。

/** Previews longer than this are cut before they reach the room list. */
export const MAX_ROOM_PREVIEW_LENGTH = 80;

/**
 * Shapes a message body into a one-line room-list preview. Reply fallback
 * lines (the quoted `> …` block Matrix puts at the head of a reply body) are
 * dropped, whitespace is collapsed, and the result is cut. Returns null when
 * nothing displayable remains (e.g. an encrypted event, whose body the list
 * cannot read).
 */
export function lastMessagePreview(body: unknown): string | null {
	if (typeof body !== 'string') return null;
	const lines = body.split('\n').map(l => l.trim()).filter(l => l !== '' && !l.startsWith('>'));
	const text = lines.join(' ').replace(/\s+/g, ' ').trim();
	if (text === '') return null;
	return text.length > MAX_ROOM_PREVIEW_LENGTH ? `${text.slice(0, MAX_ROOM_PREVIEW_LENGTH)}…` : text;
}

/** A clock time (HH:MM) in local time. */
function clockOf(ts: number): string {
	const d = new Date(ts);
	return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The time shown beside a room name: today's time for today, 昨日 for
 * yesterday, a date for anything older (with the year when it differs).
 */
export function formatRoomTime(ts: number, now: number): string {
	const dayMs = 24 * 60 * 60 * 1000;
	const startOf = (t: number) => {
		const d = new Date(t);
		return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	};
	const diff = Math.round((startOf(now) - startOf(ts)) / dayMs);
	if (diff === 0) return clockOf(ts);
	if (diff === 1) return '昨日';
	const d = new Date(ts);
	const date = `${d.getMonth() + 1}/${d.getDate()}`;
	return d.getFullYear() === new Date(now).getFullYear() ? date : `${d.getFullYear()}/${date}`;
}
