/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 暗号化の状態 (crypto.ts の SecurityState) の、畳んだパネルにも出す要約。
// SDK を import しない (node --test で試す)。SecurityPanel が状態の kind を
// 渡し、ここで1行の文言を決める。詳しい説明と操作は、開いた中身が担う。

/**
 * One line describing the encryption state, for the security panel's
 * summary row. `kind` is SecurityState's kind, or null while the state
 * is still being read.
 */
export function securitySummary(kind: string | null): string {
	switch (kind) {
		case 'setup':
			return '暗号化の準備ができていません';
		case 'noRecoveryKey':
			return '回復鍵がありません';
		case 'verify':
			return 'このブラウザは未検証です';
		case 'ready':
			return '検証済みです';
		default:
			return '状態を確かめています';
	}
}
