<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.backdrop">
	<div :class="$style.dialog" class="_gaps_s" role="dialog" aria-label="端末の検証" data-testid="matrix-verification">
		<div :class="$style.title">{{ request.isSelfVerification ? '端末の検証' : `${otherName}の検証` }}</div>

		<template v-if="phase === VerificationPhase.Requested && !request.initiatedByMe">
			<div>{{ request.isSelfVerification ? '自分の別の端末' : otherName }}から、検証を求められています。</div>
			<div class="_buttons">
				<MkButton primary :disabled="request.accepting" @click="accept">受け入れる</MkButton>
				<MkButton @click="cancel">断る</MkButton>
			</div>
		</template>

		<template v-else-if="phase === VerificationPhase.Unsent || phase === VerificationPhase.Requested">
			<div>もう一方の端末で、検証の依頼を受け入れてください。</div>
			<div class="_buttons">
				<MkButton @click="cancel">やめる</MkButton>
			</div>
		</template>

		<template v-else-if="phase === VerificationPhase.Ready">
			<template v-if="qr != null">
				<div>もう一方の端末で、このQRコードを読み取ってください。</div>
				<svg :viewBox="`0 0 ${qr.size} ${qr.size}`" :class="$style.qr" role="img" aria-label="検証のQRコード" shape-rendering="crispEdges">
					<rect :width="qr.size" :height="qr.size" fill="#fff"/>
					<path :d="qr.path" fill="#000"/>
				</svg>
				<div>読み取れないときは、絵文字で検証します。</div>
			</template>
			<div v-else>両方の端末に出る絵文字を見比べて検証します。</div>
			<div class="_buttons">
				<MkButton primary :disabled="starting" @click="startSas">絵文字で検証する</MkButton>
				<MkButton @click="cancel">やめる</MkButton>
			</div>
		</template>

		<template v-else-if="phase === VerificationPhase.Started && sas != null">
			<div>両方の端末に、同じ絵文字が同じ順に出ているか確かめてください。</div>
			<div v-if="sas.sas.emoji != null" :class="$style.emojis" data-testid="matrix-sas">
				<div v-for="([emoji, name], i) in sas.sas.emoji" :key="i" :class="$style.emoji">
					<div :class="$style.emojiChar">{{ emoji }}</div>
					<div :class="$style.emojiName">{{ name }}</div>
				</div>
			</div>
			<div v-else-if="sas.sas.decimal != null" :class="$style.decimal" data-testid="matrix-sas">{{ sas.sas.decimal.join(' ') }}</div>
			<div class="_buttons">
				<MkButton primary :disabled="confirming" @click="confirmSas">一致する</MkButton>
				<MkButton danger @click="mismatch">一致しない</MkButton>
			</div>
		</template>

		<template v-else-if="phase === VerificationPhase.Started && reciprocate != null">
			<div>もう一方の端末に、QRコードを読み取れたと出ていますか?</div>
			<div class="_buttons">
				<MkButton primary @click="confirmQr">はい</MkButton>
				<MkButton danger @click="rejectQr">いいえ</MkButton>
			</div>
		</template>

		<template v-else-if="phase === VerificationPhase.Started">
			<div>検証しています。もう一方の端末の表示も確かめてください。</div>
			<div class="_buttons">
				<MkButton @click="cancel">やめる</MkButton>
			</div>
		</template>

		<template v-else-if="phase === VerificationPhase.Done">
			<div>検証しました。</div>
			<div class="_buttons">
				<MkButton primary @click="emit('close')">閉じる</MkButton>
			</div>
		</template>

		<template v-else>
			<div>{{ cancelledMessage }}</div>
			<div class="_buttons">
				<MkButton @click="emit('close')">閉じる</MkButton>
			</div>
		</template>

		<div v-if="error !== ''" :class="$style.error">{{ error }}</div>
	</div>
</div>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import qrcode from 'qrcode-generator';
import { VerificationPhase, VerificationRequestEvent, VerifierEvent } from 'matrix-js-sdk/lib/crypto-api/index.js';
import type { ShowQrCodeCallbacks, ShowSasCallbacks, VerificationRequest, Verifier } from 'matrix-js-sdk/lib/crypto-api/index.js';
import type { MatrixClient } from 'matrix-js-sdk';
import { MkButton } from '@/plugin-api.js';
import { cancellationMessage } from './verificationText.js';
import type { Canceller } from './verificationText.js';

const props = defineProps<{
	request: VerificationRequest;
	client: MatrixClient;
}>();

const emit = defineEmits<{
	(ev: 'close'): void;
	(ev: 'done'): void;
}>();

// request は SDK のオブジェクトなので reactive にしない。変わったことを tick で知る
const tick = ref(0);
const phase = computed(() => {
	void tick.value;
	return props.request.phase;
});
// 相手の表示名 (CallPage と揃える)。ルームのメンバーとして取れなければ ID のまま
const otherName = computed(() => {
	void tick.value;
	const roomId = props.request.roomId;
	if (roomId != null) {
		const name = props.client.getRoom(roomId)?.getMember(props.request.otherUserId)?.name;
		if (name != null && name !== '') return name;
	}
	return props.request.otherUserId;
});

// 取りやめたのが誰かと、取りやめの文言。コード (m.user など) は出さない
const canceller = computed<Canceller>(() => {
	void tick.value;
	const by = props.request.cancellingUserId;
	if (by == null) return 'unknown';
	if (by === props.client.getUserId()) return 'me';
	if (by === props.request.otherUserId) return 'other';
	return 'unknown';
});
const cancelledMessage = computed(() => {
	void tick.value;
	return cancellationMessage(props.request.cancellationCode, canceller.value);
});
const sas = shallowRef<ShowSasCallbacks | null>(null);
const reciprocate = shallowRef<ShowQrCodeCallbacks | null>(null);
const qr = shallowRef<{ size: number; path: string } | null>(null);
const error = ref('');
const starting = ref(false);
const confirming = ref(false);
let verifier: Verifier | null = null;
let qrRequested = false;
let doneEmitted = false;

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Renders the QR code of the verification (binary data) as one SVG path. */
function qrPath(data: Uint8ClampedArray): { size: number; path: string } {
	const code = qrcode(0, 'L');
	// バイトをそのまま 1 文字ずつにする (このライブラリは charCode の下位 8 ビットを使う)
	code.addData(String.fromCharCode(...data), 'Byte');
	code.make();
	const n = code.getModuleCount();
	const margin = 4;
	let path = '';
	for (let r = 0; r < n; r++) {
		for (let c = 0; c < n; c++) {
			if (code.isDark(r, c)) path += `M${c + margin} ${r + margin}h1v1h-1z`;
		}
	}
	return { size: n + margin * 2, path };
}

async function loadQr(): Promise<void> {
	if (qrRequested) return;
	qrRequested = true;
	// 相手が読み取れるときだけ出す (カメラが要るので、こちらからは読み取らない)
	if (!props.request.otherPartySupportsMethod('m.qr_code.scan.v1')) return;
	try {
		const data = await props.request.generateQRCode();
		if (data != null) qr.value = qrPath(data);
	} catch {
		// QR が作れなくても、絵文字で検証できる
	}
}

function attach(v: Verifier): void {
	if (v === verifier) return;
	verifier = v;
	v.on(VerifierEvent.ShowSas, s => {
		sas.value = s;
	});
	v.on(VerifierEvent.ShowReciprocateQr, q => {
		reciprocate.value = q;
	});
	// 相手が始めた検証も、verify() を呼ぶまで進まない
	v.verify().catch(err => {
		if (!v.hasBeenCancelled) error.value = `検証できませんでした: ${message(err)}`;
	});
	sas.value = v.getShowSasCallbacks();
	reciprocate.value = v.getReciprocateQrCodeCallbacks();
}

function onChange(): void {
	tick.value++;
	const req = props.request;
	if (req.verifier != null) attach(req.verifier);
	if (req.phase === VerificationPhase.Ready) void loadQr();
	if (req.phase === VerificationPhase.Done && !doneEmitted) {
		doneEmitted = true;
		emit('done');
	}
}

async function accept(): Promise<void> {
	error.value = '';
	try {
		await props.request.accept();
	} catch (err) {
		error.value = message(err);
	}
}

async function startSas(): Promise<void> {
	starting.value = true;
	error.value = '';
	try {
		attach(await props.request.startVerification('m.sas.v1'));
	} catch (err) {
		error.value = message(err);
	} finally {
		starting.value = false;
	}
}

async function confirmSas(): Promise<void> {
	if (sas.value == null) return;
	confirming.value = true;
	try {
		await sas.value.confirm();
	} catch (err) {
		error.value = message(err);
	} finally {
		confirming.value = false;
	}
}

function mismatch(): void {
	sas.value?.mismatch();
}

function confirmQr(): void {
	reciprocate.value?.confirm();
}

function rejectQr(): void {
	reciprocate.value?.cancel();
}

function cancel(): void {
	void props.request.cancel().catch(() => {});
}

onMounted(() => {
	props.request.on(VerificationRequestEvent.Change, onChange);
	onChange();
});

onBeforeUnmount(() => {
	props.request.off(VerificationRequestEvent.Change, onChange);
	// 途中で閉じたら、相手を待たせないように取りやめる
	if (props.request.pending) void props.request.cancel().catch(() => {});
});
</script>

<style lang="scss" module>
.backdrop {
	position: fixed;
	inset: 0;
	z-index: 1000;
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 16px;
	background: rgba(0, 0, 0, 0.5);
}

.dialog {
	width: 100%;
	max-width: 420px;
	padding: 20px;
	border-radius: 12px;
	background: var(--MI_THEME-panel);
	text-align: center;
}

.title {
	font-weight: bold;
}

.qr {
	display: block;
	width: 220px;
	height: 220px;
	margin: 0 auto;
}

.emojis {
	display: flex;
	flex-wrap: wrap;
	justify-content: center;
	gap: 8px;
}

.emoji {
	width: 64px;
}

.emojiChar {
	font-size: 2em;
}

.emojiName {
	font-size: 0.75em;
	opacity: 0.8;
}

.decimal {
	font-size: 1.5em;
	font-family: monospace;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
