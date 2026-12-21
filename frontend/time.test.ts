/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/time.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMessageTime } from './time.ts';

// 2026-12-21 12:00 (ローカル時刻) を「いま」にする
const NOW = new Date(2026, 11, 21, 12, 0, 0).getTime();

test('formatMessageTime shows only the time for today, without seconds', () => {
	const ts = new Date(2026, 11, 21, 8, 57, 20).getTime();
	assert.equal(formatMessageTime(ts, NOW), '8:57');
});

test('formatMessageTime adds the date for earlier days', () => {
	const ts = new Date(2026, 11, 20, 8, 57, 20).getTime();
	assert.equal(formatMessageTime(ts, NOW), '2026/12/20 8:57');
});

test('formatMessageTime treats the small hours of the same day as today', () => {
	const ts = new Date(2026, 11, 21, 0, 5, 59).getTime();
	assert.equal(formatMessageTime(ts, NOW), '0:05');
});

test('formatMessageTime adds the date across a year boundary', () => {
	const newYear = new Date(2027, 0, 1, 0, 30, 0).getTime();
	const ts = new Date(2026, 11, 31, 23, 5, 9).getTime();
	assert.equal(formatMessageTime(ts, newYear), '2026/12/31 23:05');
});
