/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/syncState.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncNotice } from './syncState.ts';

test('syncNotice is quiet while the connection is healthy', () => {
	assert.equal(syncNotice('PREPARED', true), null);
	assert.equal(syncNotice('SYNCING', true), null);
});

test('syncNotice says it is connecting until the initial sync completes', () => {
	assert.deepEqual(syncNotice('', false), { kind: 'connecting', label: '接続しています', isError: false });
	assert.deepEqual(syncNotice('SYNCING', false), { kind: 'connecting', label: '接続しています', isError: false });
	assert.deepEqual(syncNotice('PREPARED', false), { kind: 'connecting', label: '接続しています', isError: false });
});

test('syncNotice surfaces reconnecting and catching up without alarm', () => {
	assert.deepEqual(syncNotice('RECONNECTING', true), { kind: 'reconnecting', label: '再接続しています', isError: false });
	assert.deepEqual(syncNotice('CATCHUP', true), { kind: 'catchingUp', label: '遅れを取り戻しています', isError: false });
});

test('syncNotice flags errors and a stopped sync as errors, without the SDK wording', () => {
	assert.deepEqual(syncNotice('ERROR', true), { kind: 'error', label: '接続に問題があります', isError: true });
	assert.deepEqual(syncNotice('ERROR', false), { kind: 'error', label: '接続に問題があります', isError: true });
	assert.deepEqual(syncNotice('STOPPED', true), { kind: 'stopped', label: '接続が止まっています', isError: true });
});

test('syncNotice treats unknown states like the pre-sync default', () => {
	assert.equal(syncNotice('WHATEVER', true), null);
	assert.equal(syncNotice('WHATEVER', false)?.kind, 'connecting');
});
