/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/securitySummary.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { securitySummary } from './securitySummary.ts';

test('securitySummary names each state in one line', () => {
	assert.equal(securitySummary('setup'), '暗号化の準備ができていません');
	assert.equal(securitySummary('noRecoveryKey'), '回復鍵がありません');
	assert.equal(securitySummary('verify'), 'このブラウザは未検証です');
	assert.equal(securitySummary('ready'), '検証済みです');
});

test('securitySummary falls back to checking while the state is unread or unknown', () => {
	assert.equal(securitySummary(null), '状態を確かめています');
	assert.equal(securitySummary('WHATEVER'), '状態を確かめています');
});
