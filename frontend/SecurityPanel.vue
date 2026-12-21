<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root" data-testid="matrix-security">
	<div :class="$style.header">
		<span :class="$style.title"><i class="ti ti-shield"></i> 暗号化と検証</span>
		<MkButton small data-testid="matrix-security-toggle" @click="toggle">{{ open ? '閉じる' : '開く' }}</MkButton>
	</div>
	<div :class="$style.summary">{{ summary }}</div>
	<template v-if="bodyVisible">
	<!-- 作った回復鍵は、閉じたら二度と出せない -->
	<div v-if="recoveryKey != null" class="_gaps_s">
		<div>回復鍵を保存してください。別のブラウザや端末で、過去の暗号化したメッセージを読むときに使います。なくすと、過去のメッセージは読めなくなります。</div>
		<code :class="$style.key" data-testid="matrix-recovery-key">{{ recoveryKey }}</code>
		<div class="_buttons">
			<MkButton small @click="copyKey">{{ copied ? 'コピーしました' : 'コピー' }}</MkButton>
			<MkButton small primary @click="closeKey">保存しました</MkButton>
		</div>
	</div>

	<div v-else-if="prompt?.kind === 'password'" class="_gaps_s">
		<div>続けるには、Matrixのパスワードを入れてください。</div>
		<form class="_gaps_s" @submit.prevent="answer(password)">
			<input v-model="password" type="password" autocomplete="current-password" :class="$style.input" placeholder="パスワード"/>
			<div class="_buttons">
				<MkButton small primary type="submit" :disabled="password === ''">続ける</MkButton>
				<MkButton small @click="answer(null)">やめる</MkButton>
			</div>
		</form>
	</div>

	<div v-else-if="prompt?.kind === 'approve'" class="_gaps_s">
		<div>homeserverのページで、鍵の登録を承認してください。承認したら「承認した」を押します。</div>
		<div class="_buttons">
			<a :href="prompt.url" target="_blank" rel="noopener noreferrer" :class="$style.link">承認のページを開く</a>
			<MkButton small primary @click="answer(true)">承認した</MkButton>
			<MkButton small @click="answer(null)">やめる</MkButton>
		</div>
	</div>

	<div v-else-if="state == null" :class="$style.muted">暗号化の状態を確かめています</div>

	<div v-else-if="state.kind === 'setup' || state.kind === 'noRecoveryKey'" class="_gaps_s">
		<div v-if="state.kind === 'setup'">暗号化したルームを使う準備が、まだできていません。</div>
		<div v-else>回復鍵がまだありません。回復鍵が無いと、このブラウザの保存が消えたときに、過去のメッセージを読めなくなります。</div>
		<div v-if="state.existingBackup" :class="$style.warn">サーバーに、前に作った鍵のバックアップがあります。続けると、そのバックアップは消えます。前の回復鍵を持っているなら、先にElementなどで読み込んでください。</div>
		<div class="_buttons">
			<MkButton small primary :danger="state.existingBackup" :disabled="busy" @click="setup">{{ state.kind === 'setup' ? '暗号化の準備をする' : '回復鍵を作る' }}</MkButton>
		</div>
	</div>

	<div v-else-if="state.kind === 'verify'" class="_gaps_s">
		<div>このブラウザは、まだ検証されていません。検証すると、暗号化したメッセージを読めるようになります。</div>
		<form v-if="state.hasRecoveryKey" class="_gaps_s" @submit.prevent="unlock">
			<input v-model="keyInput" type="password" autocomplete="off" :class="$style.input" placeholder="回復鍵"/>
			<div class="_buttons">
				<MkButton small primary type="submit" :disabled="busy || keyInput.trim() === ''">回復鍵で検証する</MkButton>
			</div>
		</form>
		<div class="_buttons">
			<MkButton small :disabled="busy" @click="emit('verifyOwnDevice')">別の端末で検証する</MkButton>
		</div>
	</div>

	<div v-else :class="$style.muted">
		<i class="ti ti-shield-check"></i> このブラウザは検証済みです<template v-if="!state.backup">(鍵のバックアップは使っていません)</template>
	</div>

	<div v-if="restoring" :class="$style.muted">過去のメッセージの鍵を取り出しています</div>
	<div v-else-if="restored != null" :class="$style.muted">過去のメッセージの鍵を{{ restored }}件取り出しました</div>
	<div v-if="error !== ''" :class="$style.error">{{ error }}</div>
	</template>
</div>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api/index.js';
import type { MatrixClient } from 'matrix-js-sdk';
import { MkButton } from '@/plugin-api.js';
import { createRecoveryKey, restoreKeyBackup, securityState, setUpEncryption, unlockWithRecoveryKey } from './crypto.js';
import { securitySummary } from './securitySummary.js';
import type { SecurityState } from './crypto.js';
import type { AuthPrompt } from './uia.js';

const props = defineProps<{
	client: MatrixClient;
	/** Bumped by the parent when the verification state may have changed. */
	refresh: number;
}>();

const emit = defineEmits<{
	(ev: 'verifyOwnDevice'): void;
}>();

const state = shallowRef<SecurityState | null>(null);
// 畳めるパネル (UI-REVIEW B-2)。要約の1行は常に出し、中身は開いたときだけ。
// 既定は開いたまま (初回は準備や検証の操作が要る)。畳むかどうかは利用者が決める
const open = ref(true);
const summary = computed(() => securitySummary(state.value?.kind ?? null));
// 認証の途中や回復鍵の表示、エラーは、畳んでいても隠さない
const bodyVisible = computed(() => open.value || prompt.value != null || recoveryKey.value != null || error.value !== '');

function toggle(): void {
	open.value = !open.value;
}

const busy = ref(false);
const error = ref('');
const recoveryKey = ref<string | null>(null);
const copied = ref(false);
const keyInput = ref('');
const restoring = ref(false);
const restored = ref<number | null>(null);
const prompt = shallowRef<AuthPrompt | null>(null);
const password = ref('');
let resolvePrompt: ((v: string | true | null) => void) | null = null;
let unmounted = false;

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

async function refreshState(): Promise<void> {
	try {
		const s = await securityState(props.client);
		if (!unmounted) state.value = s;
	} catch (err) {
		if (!unmounted) error.value = `暗号化の状態を確かめられませんでした: ${message(err)}`;
	}
}

function ask(p: AuthPrompt): Promise<string | true | null> {
	password.value = '';
	prompt.value = p;
	return new Promise(resolve => {
		resolvePrompt = resolve;
	});
}

function answer(v: string | true | null): void {
	prompt.value = null;
	password.value = '';
	resolvePrompt?.(v);
	resolvePrompt = null;
}

async function setup(): Promise<void> {
	busy.value = true;
	error.value = '';
	try {
		recoveryKey.value = state.value?.kind === 'noRecoveryKey'
			? await createRecoveryKey(props.client)
			: await setUpEncryption(props.client, ask);
	} catch (err) {
		error.value = `暗号化の準備ができませんでした: ${message(err)}`;
	} finally {
		busy.value = false;
		await refreshState();
	}
}

async function copyKey(): Promise<void> {
	if (recoveryKey.value == null) return;
	try {
		await navigator.clipboard.writeText(recoveryKey.value);
		copied.value = true;
	} catch {
		// コピーできなくても、表示から写せる
	}
}

function closeKey(): void {
	recoveryKey.value = null;
	copied.value = false;
}

async function restore(): Promise<void> {
	if (restoring.value) return;
	restoring.value = true;
	try {
		const n = await restoreKeyBackup(props.client);
		if (!unmounted && n != null) restored.value = n;
	} catch (err) {
		if (!unmounted) error.value = `過去のメッセージの鍵を取り出せませんでした: ${message(err)}`;
	} finally {
		restoring.value = false;
	}
}

async function unlock(): Promise<void> {
	busy.value = true;
	error.value = '';
	try {
		await unlockWithRecoveryKey(props.client, keyInput.value);
		keyInput.value = '';
		void restore();
	} catch (err) {
		error.value = message(err);
	} finally {
		busy.value = false;
		await refreshState();
	}
}

// 別の端末での検証のあと、バックアップの鍵が届いたら、過去のメッセージの鍵を取り出す
function onBackupKeyCached(): void {
	void restore();
	void refreshState();
}

function onTrustChanged(): void {
	void refreshState();
}

watch(() => props.refresh, () => void refreshState());

onMounted(() => {
	props.client.on(CryptoEvent.KeyBackupDecryptionKeyCached, onBackupKeyCached);
	props.client.on(CryptoEvent.UserTrustStatusChanged, onTrustChanged);
	props.client.on(CryptoEvent.KeysChanged, onTrustChanged);
	void refreshState();
});

onBeforeUnmount(() => {
	unmounted = true;
	props.client.off(CryptoEvent.KeyBackupDecryptionKeyCached, onBackupKeyCached);
	props.client.off(CryptoEvent.UserTrustStatusChanged, onTrustChanged);
	props.client.off(CryptoEvent.KeysChanged, onTrustChanged);
	// 待っている認証は取りやめにする
	answer(null);
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 8px 10px;
	margin-bottom: 8px;
	border-radius: 6px;
	background: var(--MI_THEME-panel);
	font-size: 0.9em;
}

.header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}

.title {
	font-weight: bold;
}

.summary {
	opacity: 0.8;
}

.key {
	display: block;
	padding: 8px;
	border-radius: 6px;
	background: var(--MI_THEME-bg);
	font-family: monospace;
	overflow-wrap: anywhere;
	user-select: all;
}

.input {
	width: 100%;
	box-sizing: border-box;
	padding: 6px 8px;
	border-radius: 6px;
	border: solid 1px var(--MI_THEME-divider);
	background: var(--MI_THEME-bg);
	color: inherit;
	font: inherit;
}

.link {
	align-self: center;
	color: var(--MI_THEME-link);
}

.muted {
	opacity: 0.8;
}

.warn {
	color: var(--MI_THEME-warn);
}

.error {
	color: var(--MI_THEME-error);
}
</style>
