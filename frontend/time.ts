/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// メッセージの時刻の出し方。SDK を import しない (node --test で試す)。

/**
 * Formats a message timestamp for the timeline. Today gets the time of day
 * only; earlier days get the date and the time. Seconds are dropped, and the
 * locale is fixed, so the shape does not depend on the browser's locale
 * settings (an argument-less toLocaleString could come out in a US format).
 * `now` is a parameter so that tests can pin what "today" is.
 */
export function formatMessageTime(ts: number, now: number = Date.now()): string {
	const d = new Date(ts);
	const n = new Date(now);
	const time = d.toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit' });
	const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
	if (sameDay) return time;
	const date = d.toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric' });
	return `${date} ${time}`;
}
