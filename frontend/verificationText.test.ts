/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/verificationText.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancellationMessage } from './verificationText.ts';

test('cancellationMessage never shows the raw code', () => {
	for (const code of ['m.user', 'm.timeout', 'm.unknown_method', 'm.key_mismatch', 'm.accepted', 'm.something_new']) {
		for (const who of ['me', 'other', 'unknown'] as const) {
			assert.ok(!cancellationMessage(code, who).includes(code), `${code} / ${who}`);
			assert.ok(!cancellationMessage(code, who).includes('m.'), `${code} / ${who}`);
		}
	}
	assert.ok(!cancellationMessage(null, 'me').includes('m.'));
});

test('cancellationMessage says who cancelled when the other party did', () => {
	assert.equal(cancellationMessage('m.user', 'other'), '相手が検証を取りやめました。');
	assert.equal(cancellationMessage('m.user', 'me'), '検証を取りやめました。');
	assert.equal(cancellationMessage(null, 'unknown'), '検証を取りやめました。');
});

test('cancellationMessage phrases the representative codes', () => {
	assert.match(cancellationMessage('m.timeout', 'unknown'), /時間切れ/);
	assert.match(cancellationMessage('m.unknown_method', 'other'), /方法が合わなかった/);
	assert.match(cancellationMessage('m.incompatible_method', 'me'), /方法が合わなかった/);
	assert.match(cancellationMessage('m.key_mismatch', 'other'), /鍵が一致しなかった/);
	assert.match(cancellationMessage('m.accepted', 'unknown'), /ほかの端末/);
});
