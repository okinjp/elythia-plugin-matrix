/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 検証が取りやめになったときの文言。SDK を import しない (node --test で試す)。

/** Who ended the verification, as far as the panel can tell. */
export type Canceller = 'me' | 'other' | 'unknown';

/**
 * The line to show when a verification was cancelled. The SDK's cancellation
 * code (m.user, m.timeout, …) is an internal value: it means nothing to the
 * person reading the panel, and quoting it to the other party does not help
 * either, so it is turned into words here and never shown as-is.
 */
export function cancellationMessage(code: string | null, who: Canceller): string {
	if (code === 'm.timeout') return '検証を取りやめました。時間切れになりました。';
	if (code === 'm.accepted') return 'ほかの端末で検証が受け入れられたため、この検証は取りやめになりました。';
	if (code === 'm.unknown_method' || code === 'm.incompatible_method') return '検証の方法が合わなかったため、取りやめになりました。';
	if (code === 'm.key_mismatch') return '鍵が一致しなかったため、取りやめになりました。';
	if (who === 'other') return '相手が検証を取りやめました。';
	return '検証を取りやめました。';
}
