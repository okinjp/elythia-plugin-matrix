/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/roomList.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ROOM_PREVIEW_LENGTH, formatRoomTime, lastMessagePreview } from './roomList.ts';

const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo, d, h, mi).getTime();

test('lastMessagePreview collapses a body to one line', () => {
	assert.equal(lastMessagePreview('おはよう\nございます'), 'おはよう ございます');
	assert.equal(lastMessagePreview('  前後の空白  '), '前後の空白');
});

test('lastMessagePreview drops the reply fallback quote', () => {
	assert.equal(
		lastMessagePreview('> <@alice:example> 前の発言\n\nそれに返信します'),
		'それに返信します',
	);
	assert.equal(lastMessagePreview('> <@alice:example> 引用だけ'), null, 'a quote alone leaves nothing');
});

test('lastMessagePreview returns null for what the list cannot show', () => {
	assert.equal(lastMessagePreview(null), null);
	assert.equal(lastMessagePreview(undefined), null);
	assert.equal(lastMessagePreview(42), null);
	assert.equal(lastMessagePreview(''), null);
	assert.equal(lastMessagePreview('  \n '), null);
});

test('lastMessagePreview cuts long bodies', () => {
	const p = lastMessagePreview('あ'.repeat(500));
	assert.equal(p?.length, MAX_ROOM_PREVIEW_LENGTH + 1, 'cut length plus the ellipsis');
	assert.ok(p?.endsWith('…'));
});

test('formatRoomTime shows a clock for today, 昨日 for yesterday, a date for older', () => {
	const now = at(2026, 11, 21, 15, 30);
	assert.equal(formatRoomTime(at(2026, 11, 21, 9, 5), now), '9:05');
	assert.equal(formatRoomTime(at(2026, 11, 20, 23, 59), now), '昨日');
	assert.equal(formatRoomTime(at(2026, 11, 5, 12), now), '12/5');
	assert.equal(formatRoomTime(at(2025, 0, 3, 12), now), '2025/1/3');
});
