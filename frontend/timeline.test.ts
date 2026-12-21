/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/timeline.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GROUP_GAP_MS, buildTimelineRows, formatDayLabel, scrollTopAfterPrepend, shouldFollowNewMessage } from './timeline.ts';

// Local timestamps on known days (built from local components, so the tests
// do not depend on the machine's timezone).
const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo, d, h, mi).getTime();
const DAY1 = at(2026, 11, 20, 10);
const DAY1_LATER = at(2026, 11, 20, 10, 1);
const DAY2 = at(2026, 11, 21, 9);

test('buildTimelineRows groups consecutive messages from one sender', () => {
	const rows = buildTimelineRows([
		{ senderId: '@a:x', ts: DAY1 },
		{ senderId: '@a:x', ts: DAY1_LATER },
		{ senderId: '@b:x', ts: at(2026, 11, 20, 10, 2) },
		{ senderId: '@b:x', ts: at(2026, 11, 20, 10, 3) },
	]);
	assert.deepEqual(rows.map(r => r.kind), ['day', 'message', 'message', 'message', 'message']);
	assert.deepEqual(
		rows.filter(r => r.kind === 'message').map(r => (r as { showSender: boolean }).showSender),
		[true, false, true, false],
	);
});

test('buildTimelineRows starts a new group after a long gap', () => {
	const rows = buildTimelineRows([
		{ senderId: '@a:x', ts: DAY1 },
		{ senderId: '@a:x', ts: DAY1 + GROUP_GAP_MS },
	]);
	const msgs = rows.filter(r => r.kind === 'message') as { showSender: boolean }[];
	assert.deepEqual(msgs.map(m => m.showSender), [true, true]);
});

test('buildTimelineRows puts a day separator before the first message of a new day, and restarts the group', () => {
	const rows = buildTimelineRows([
		{ senderId: '@a:x', ts: DAY1 },
		{ senderId: '@a:x', ts: DAY2 },
	]);
	assert.deepEqual(rows.map(r => r.kind), ['day', 'message', 'day', 'message']);
	const msgs = rows.filter(r => r.kind === 'message') as { showSender: boolean }[];
	assert.deepEqual(msgs.map(m => m.showSender), [true, true], 'a new day shows the sender again');
	assert.deepEqual(buildTimelineRows([]), []);
});

test('formatDayLabel names today and yesterday, and dates older days', () => {
	const now = at(2026, 11, 21, 15);
	assert.equal(formatDayLabel(at(2026, 11, 21, 1), now), '今日');
	assert.equal(formatDayLabel(at(2026, 11, 20, 23), now), '昨日');
	assert.equal(formatDayLabel(at(2026, 11, 5, 12), now), '12月5日');
	assert.equal(formatDayLabel(at(2025, 0, 3, 12), now), '2025年1月3日');
});

test('shouldFollowNewMessage follows only near the bottom', () => {
	const base = { clientHeight: 400, scrollHeight: 1000 };
	assert.equal(shouldFollowNewMessage({ ...base, scrollTop: 600 }), true, 'exactly at the bottom');
	assert.equal(shouldFollowNewMessage({ ...base, scrollTop: 550 }), true, 'within the threshold');
	assert.equal(shouldFollowNewMessage({ ...base, scrollTop: 100 }), false, 'reading history');
	assert.equal(shouldFollowNewMessage({ ...base, scrollTop: 600 }, 0), true, 'threshold 0 still counts the bottom itself');
	assert.equal(shouldFollowNewMessage({ ...base, scrollTop: 599 }, 0), false);
});

test('scrollTopAfterPrepend keeps the same content in view', () => {
	const before = { scrollTop: 120, clientHeight: 400, scrollHeight: 1000 };
	assert.equal(scrollTopAfterPrepend(before, 1600), 720, 'shifted by what was added above');
	assert.equal(scrollTopAfterPrepend(before, 1000), 120, 'no growth, no shift');
	assert.equal(scrollTopAfterPrepend(before, 900), 120, 'shrinkage is not followed upwards');
});
