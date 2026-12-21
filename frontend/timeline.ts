/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// タイムラインの並べ方 (送信者のグルーピング、日付の区切り、新着への追随)。
// SDK を import しない (node --test で試す)。ClientView が MatrixEvent から
// 取り出した値だけを渡し、ここで画面の行の形に変える。

/** One message of a timeline, reduced to what the layout needs. */
export type TimelineItem = {
	/** The sender's user ID. */
	senderId: string;
	/** Origin timestamp (ms). */
	ts: number;
};

/** A row of the timeline view: a day separator, or a message by its index. */
export type TimelineRow =
	| { kind: 'day'; key: string; ts: number }
	| { kind: 'message'; index: number; showSender: boolean };

/** A gap at least this long starts a new sender group (ms). */
export const GROUP_GAP_MS = 5 * 60 * 1000;

/** The local calendar day of a timestamp, as a comparable key. */
export function dayKeyOf(ts: number): string {
	const d = new Date(ts);
	return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** The label of a day separator: 今日 / 昨日, else the date (with the year when it differs). */
export function formatDayLabel(ts: number, now: number): string {
	const dayMs = 24 * 60 * 60 * 1000;
	const startOf = (t: number) => {
		const d = new Date(t);
		return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	};
	const diff = Math.round((startOf(now) - startOf(ts)) / dayMs);
	if (diff === 0) return '今日';
	if (diff === 1) return '昨日';
	const d = new Date(ts);
	const date = `${d.getMonth() + 1}月${d.getDate()}日`;
	return d.getFullYear() === new Date(now).getFullYear() ? date : `${d.getFullYear()}年${date}`;
}

/**
 * Lays messages out as rows: a day separator before the first message of each
 * day, and a sender header only where a group starts (first message, a new
 * day, a different sender, or a gap of {@link GROUP_GAP_MS} or more).
 */
export function buildTimelineRows(items: TimelineItem[]): TimelineRow[] {
	const rows: TimelineRow[] = [];
	let prev: TimelineItem | null = null;
	let prevDay = '';
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const day = dayKeyOf(item.ts);
		if (day !== prevDay) {
			rows.push({ kind: 'day', key: `day-${day}`, ts: item.ts });
			prevDay = day;
		}
		const showSender = prev == null
			|| day !== dayKeyOf(prev.ts)
			|| prev.senderId !== item.senderId
			|| item.ts - prev.ts >= GROUP_GAP_MS;
		rows.push({ kind: 'message', index: i, showSender });
		prev = item;
	}
	return rows;
}

/** Scroll metrics of the timeline element. */
export type ScrollMetrics = { scrollTop: number; clientHeight: number; scrollHeight: number };

/** How close to the bottom (px) still counts as "reading the latest". */
export const FOLLOW_THRESHOLD_PX = 80;

/** Whether a newly arrived message may pull the view to the bottom. */
export function shouldFollowNewMessage(m: ScrollMetrics, threshold: number = FOLLOW_THRESHOLD_PX): boolean {
	return m.scrollHeight - m.scrollTop - m.clientHeight <= threshold;
}

/**
 * The scrollTop that keeps the same content in view after older messages were
 * prepended (the scroll height grew by the height of what was added above).
 */
export function scrollTopAfterPrepend(before: ScrollMetrics, scrollHeightAfter: number): number {
	return before.scrollTop + Math.max(0, scrollHeightAfter - before.scrollHeight);
}
