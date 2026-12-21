<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps_m" :class="$style.root">
	<div :class="$style.note">
		使っているMatrixのhomeserverのアドレスを入れてください(例: matrix.org)。ログインの情報はこのブラウザにだけ保存し、Elythiaのサーバーには送りません。
	</div>
	<MkInput v-model="address" type="text" placeholder="matrix.org" :disabled="busy" @enter="find">
		<template #label>homeserver</template>
	</MkInput>
	<div class="_buttons">
		<MkButton primary :disabled="busy || address.trim() === ''" @click="find">次へ</MkButton>
	</div>
	<div v-if="busy" :class="$style.busy"><MkLoading/> 処理しています。応答の遅いhomeserverでは、少し時間がかかります。</div>

	<template v-if="methods != null && baseUrl != null">
		<div :class="$style.note">{{ baseUrl }}</div>
		<!-- OAuth とパスワードの両方があれば、両方を出す (#8) -->
		<div v-if="methods.oauth != null" class="_buttons">
			<MkButton primary :disabled="busy" @click="oauth">{{ hostOf(baseUrl) }}でログインする</MkButton>
		</div>
		<div v-if="methods.sso != null" class="_buttons" data-testid="matrix-login-sso">
			<MkButton v-if="methods.sso.length === 0" primary :disabled="busy" @click="sso(null)">{{ hostOf(baseUrl) }}のSSOでログインする</MkButton>
			<MkButton v-for="idp in methods.sso" :key="idp.id" :disabled="busy" @click="sso(idp.id)">{{ idp.name }}でログインする</MkButton>
		</div>
		<div v-if="methods.password && (methods.oauth != null || methods.sso != null)" :class="$style.note">または、パスワードでログインする</div>
		<form v-if="methods.password" class="_gaps_s" @submit.prevent="password">
			<MkInput v-model="user" type="text" autocomplete="username" :disabled="busy">
				<template #label>ユーザー名</template>
				<template #caption>@alice:example.org の形でも、alice だけでもかまいません。</template>
			</MkInput>
			<MkInput v-model="pass" type="password" autocomplete="current-password" :disabled="busy">
				<template #label>パスワード</template>
			</MkInput>
			<div class="_buttons">
				<MkButton primary type="submit" :disabled="busy || user === '' || pass === ''">ログインする</MkButton>
			</div>
		</form>
		<div v-if="methods.oauth == null && methods.sso == null && !methods.password" :class="$style.error">このhomeserverは、使えるログインの方法を提供していません。</div>
	</template>

	<div v-if="error !== ''" :class="$style.error">{{ error }}</div>
</div>
</template>

<script lang="ts" setup>
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { MkButton, MkInput, MkLoading } from '@/plugin-api.js';
import { discoverHomeserver, getLoginMethods, passwordLogin, startOAuthLogin, startSsoLogin } from './auth.js';
import type { LoginMethods } from './auth.js';
import { takePendingSso } from './session.js';
import { loadDefaultHomeserver, shouldFillDefault } from './serverConfig.js';
import type { MatrixSession } from './session.js';

const emit = defineEmits<{
	(ev: 'loggedIn', session: MatrixSession): void;
}>();

const address = ref('');
const baseUrl = ref<string | null>(null);
const methods = ref<LoginMethods | null>(null);
const user = ref('');
const pass = ref('');
const busy = ref(false);
const error = ref('');

// ログインの画面に戻ってきたら、途中でやめた SSO のログインは捨てる。戻るボタンで
// bfcache から戻ったときは、移動の前の busy のままなので、操作できるように戻す
function onPageShow(ev: PageTransitionEvent): void {
	if (!ev.persisted) return;
	takePendingSso();
	busy.value = false;
}

onMounted(async () => {
	takePendingSso();
	window.addEventListener('pageshow', onPageShow);
	// 運営者が勧める homeserver を入れておき、ログインの方法も探しておく (#7)。
	// 読み込む間に利用者が何か入れたら、そちらを優先する
	const d = await loadDefaultHomeserver();
	if (d == null || !shouldFillDefault({ address: address.value, busy: busy.value, hasMethods: methods.value != null })) return;
	address.value = d;
	await autoFind(d);
});

// 利用者が探すたびに進める。古い探索の結果で、後から始めた探索の結果を上書きしない
let findSeq = 0;
// 出ているログインの方法を探したときの欄の値
let foundFor = '';

// 方法が出た後に欄を書き換えたら、前の homeserver の方法を下げる。残すと、欄とは
// 別の homeserver へログインしてしまう
watch(address, v => {
	if (methods.value != null && v.trim() !== foundFor) {
		methods.value = null;
		baseUrl.value = null;
	}
});

// 勧めた homeserver を、利用者の操作を止めずに探す。応答が遅い homeserver でも欄を
// 書き換えられるよう busy を立てず、失敗も出さない (利用者が選んだものではないため)
async function autoFind(d: string): Promise<void> {
	const seq = ++findSeq;
	try {
		const url = await discoverHomeserver(d);
		const m = await getLoginMethods(url);
		if (seq !== findSeq || address.value.trim() !== d) return;
		baseUrl.value = url;
		methods.value = m;
		foundFor = d;
		error.value = '';
	} catch (err) {
		console.warn('[matrix] the recommended homeserver did not answer', err);
	}
}

onUnmounted(() => {
	window.removeEventListener('pageshow', onPageShow);
});

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function hostOf(url: string): string {
	return new URL(url).host;
}

async function run(fn: () => Promise<void>): Promise<void> {
	busy.value = true;
	error.value = '';
	try {
		await fn();
	} catch (err) {
		error.value = message(err);
	} finally {
		busy.value = false;
	}
}

function find(): Promise<void> {
	// 探している間は欄もボタンも止まるので、ここで止めるのは自動の探索の結果だけ
	findSeq++;
	return run(async () => {
		methods.value = null;
		baseUrl.value = null;
		const input = address.value.trim();
		const url = await discoverHomeserver(input);
		const m = await getLoginMethods(url);
		baseUrl.value = url;
		methods.value = m;
		foundFor = input;
	});
}

function oauth(): Promise<void> {
	return run(async () => {
		if (baseUrl.value == null || methods.value?.oauth == null) return;
		await startOAuthLogin(baseUrl.value, methods.value.oauth);
	});
}

function sso(idp: string | null): Promise<void> {
	return run(async () => {
		if (baseUrl.value == null) return;
		await startSsoLogin(baseUrl.value, idp, methods.value?.ssoType);
	});
}

function password(): Promise<void> {
	return run(async () => {
		if (baseUrl.value == null) return;
		const session = await passwordLogin(baseUrl.value, user.value, pass.value);
		pass.value = '';
		emit('loggedIn', session);
	});
}
</script>

<style lang="scss" module>
.root {
	max-width: 480px;
	margin: 0 auto;
	padding: 24px 0;
}

.note {
	font-size: 0.9em;
	opacity: 0.8;
}

.busy {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 0.9em;
	opacity: 0.8;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
