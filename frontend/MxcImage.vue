<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<img v-if="src != null" :src="src" :alt="alt" :class="$style.img" loading="lazy"/>
<div v-else-if="failed" :class="$style.failed">
	<span>画像を読み込めませんでした</span>
	<MkButton small @click="retry">再試行</MkButton>
</div>
<div v-else :class="$style.placeholder"></div>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, ref, watch } from 'vue';
import type { MatrixClient } from 'matrix-js-sdk';
import { MkButton } from '@/plugin-api.js';
import { decryptAttachment, readCapped, safeImageType } from './attachment.js';
import type { EncryptedFile } from './attachment.js';

// **認証付きのメディアは、fetch で取って blob の URL にする。** homeserver のメディアは
// Authorization のヘッダーが要り (MSC3916)、<img> の src に直接書けない。blob: に
// すると、CSP の img-src に homeserver を足さずに済む。

const props = defineProps<{
	client: MatrixClient;
	mxc: string;
	/** The key of an encrypted attachment. The server cannot make a thumbnail of it. */
	file?: EncryptedFile | null;
	/** The type the sender gave. Only used for an encrypted attachment. */
	mimetype?: unknown;
	alt?: string;
	width?: number;
	height?: number;
}>();

// メモリへ丸ごと読むので (暗号化したものは復号のため)、大きすぎるものは読まない
const MAX_BYTES = 32 * 1024 * 1024;

const src = ref<string | null>(null);
const failed = ref(false);
let controller: AbortController | null = null;

function revoke(): void {
	if (src.value != null) URL.revokeObjectURL(src.value);
	src.value = null;
}

async function load(): Promise<void> {
	controller?.abort();
	revoke();
	failed.value = false;
	const c = new AbortController();
	controller = c;
	const file = props.file ?? null;
	// 暗号化したものはサーバーが縮小できないので、元のファイルを取る
	const url = file != null
		? props.client.mxcUrlToHttp(props.mxc, undefined, undefined, undefined, false, true, true)
		: props.client.mxcUrlToHttp(props.mxc, props.width, props.height, 'scale', false, true, true);
	if (url == null) {
		failed.value = true;
		return;
	}
	try {
		const res = await window.fetch(url, {
			headers: { Authorization: `Bearer ${props.client.getAccessToken() ?? ''}` },
			signal: c.signal,
		});
		if (!res.ok) throw new Error(String(res.status));
		const data = await readCapped(res, MAX_BYTES);
		// 暗号化していないものも、型はサーバーの言うままにしない (safeImageType を参照)
		const blob = file != null
			? new Blob([await decryptAttachment(data, file)], { type: safeImageType(props.mimetype) })
			: new Blob([data], { type: safeImageType(res.headers.get('Content-Type')?.split(';')[0].trim()) });
		if (c.signal.aborted) return;
		src.value = URL.createObjectURL(blob);
	} catch {
		if (!c.signal.aborted) failed.value = true;
	}
}

function retry(): void {
	void load();
}

// file はテンプレートで毎回作り直されるので、中身 (ハッシュ) で変化を見る
watch(() => `${props.mxc} ${props.file?.hashes.sha256 ?? ''}`, () => void load(), { immediate: true });

onBeforeUnmount(() => {
	controller?.abort();
	revoke();
});
</script>

<style lang="scss" module>
.img {
	display: block;
	max-width: min(100%, 360px);
	max-height: 360px;
	border-radius: 8px;
}

.placeholder {
	width: 120px;
	height: 80px;
	border-radius: 8px;
	background: var(--MI_THEME-buttonBg);
}

.failed {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 0.85em;
	opacity: 0.7;
}
</style>
