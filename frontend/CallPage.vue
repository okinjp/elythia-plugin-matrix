<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<!--
	通話の画面 (Elythia-Network/elythia#4500)。参加者を並べ、話している人とマイクを切って
	いる人に印を付ける。マイクを切る・戻す、退出、ノイズ除去もここで行う。
	参加者の枠には、カメラが付いていれば映像を、無ければアイコンを置く。画面の共有は、
	参加者の枠とは別の、大きな枠に出す (#4492)。
-->
<template>
<PageWithHeader>
	<div :class="$style.root" data-testid="matrix-call-screen">
		<template v-if="callState.call != null">
			<div :class="$style.head">
				<span :class="$style.title" data-testid="matrix-call-active" :data-delayed-leave="callState.delayedLeave ?? undefined"><i class="ti ti-phone-call"></i> {{ callState.roomName }}</span>
				<span v-if="callState.call.encrypted" :class="$style.muted" data-testid="matrix-call-encryption" :data-key-index="callState.ownKeyIndex"><i class="ti ti-lock"></i> 暗号化しています</span>
				<span v-else :class="$style.muted" data-testid="matrix-call-encryption"><i class="ti ti-lock-open"></i> 暗号化していません</span>
				<span :class="$style.muted" data-testid="matrix-call-remote-audio" :data-count="callState.remoteAudio">受信している音声: {{ callState.remoteAudio }}</span>
			</div>
			<div v-if="callState.probablyLeft" :class="$style.error" data-testid="matrix-call-probably-left">homeserverとつながらないため、ほかの人からは退出したように見えています</div>
			<div v-if="callState.delayedLeave === false" :class="$style.muted" data-testid="matrix-call-no-delayed-leave">このhomeserverは退出の予約に対応していません。回線が切れたりブラウザが落ちたりすると、通話中のまま残ることがあります</div>

			<div v-if="sharing.length > 0" :class="$style.shares">
				<div
					v-for="p in sharing"
					:key="`${p.userId}\n${p.deviceId}`"
					:class="$style.share"
					data-testid="matrix-call-screen-share"
					:data-user-id="p.userId"
					:data-device-id="p.deviceId"
					:data-self="p.self || undefined"
				>
					<VideoView :track="p.screen!" :class="$style.shareVideo"/>
					<div :class="$style.label"><i class="ti ti-screen-share"></i> <span :class="$style.name">{{ nameOf(p.userId) }}{{ p.self ? ' (このブラウザ)' : '' }}の画面</span></div>
				</div>
			</div>

			<div :class="$style.tiles" data-testid="matrix-call-participants">
				<div
					v-for="p in callState.participants"
					:key="`${p.userId}\n${p.deviceId}`"
					:class="[$style.tile, { [$style.speaking]: p.speaking, [$style.away]: !p.connected }]"
					data-testid="matrix-call-participant"
					:data-user-id="p.userId"
					:data-device-id="p.deviceId"
					:data-self="p.self || undefined"
					:data-speaking="p.speaking"
					:data-muted="p.connected ? p.muted : undefined"
					:data-connected="p.connected"
					:data-camera="p.camera != null"
				>
					<div :class="$style.media">
						<VideoView v-if="p.camera != null" :track="p.camera" :mirror="p.self" data-testid="matrix-call-camera"/>
						<div v-else :class="$style.avatar">
							<MxcImage v-if="currentClient() != null && avatarOf(p.userId) != null" :client="currentClient()!" :mxc="avatarOf(p.userId)!" :alt="nameOf(p.userId)" :width="96" :height="96"/>
							<span v-else :class="$style.initial">{{ initialOf(p.userId) }}</span>
						</div>
					</div>
					<div :class="$style.label">
						<i v-if="p.connected && p.muted" class="ti ti-microphone-off" :class="$style.mutedIcon" title="マイクを切っています"></i>
						<span :class="$style.name">{{ nameOf(p.userId) }}{{ p.self ? ' (このブラウザ)' : '' }}</span>
					</div>
					<div v-if="!p.connected" :class="$style.note">音声につないでいません</div>
				</div>
			</div>

			<div :class="$style.controls">
				<MkButton
					:primary="!callState.micMuted"
					:disabled="callState.busy || callState.micSwitching"
					data-testid="matrix-call-mute"
					:data-muted="callState.micMuted"
					@click="setMicrophoneMuted(!callState.micMuted)"
				>
					<i :class="callState.micMuted ? 'ti ti-microphone-off' : 'ti ti-microphone'"></i> {{ callState.micMuted ? 'マイクを戻す' : 'マイクを切る' }}
				</MkButton>
				<MkButton
					:primary="cameraOn()"
					:disabled="callState.busy || callState.cameraSwitching"
					data-testid="matrix-call-camera-toggle"
					:data-on="cameraOn()"
					@click="setCameraEnabled(!cameraOn())"
				>
					<i :class="cameraOn() ? 'ti ti-video' : 'ti ti-video-off'"></i> {{ cameraOn() ? 'カメラを止める' : 'カメラを使う' }}
				</MkButton>
				<MkButton
					v-if="canShareScreen"
					:primary="screenSharing()"
					:disabled="callState.busy || callState.screenSwitching"
					data-testid="matrix-call-screen-toggle"
					:data-on="screenSharing()"
					@click="setScreenShareEnabled(!screenSharing())"
				>
					<i class="ti ti-screen-share"></i> {{ screenSharing() ? '共有を止める' : '画面を共有する' }}
				</MkButton>
				<MkButton danger :disabled="callState.busy" @click="leaveCall">退出する</MkButton>
				<MkA to="/plugin/matrix" :class="$style.link">チャットに戻る</MkA>
			</div>
			<div :class="$style.controls">
				<MkSwitch :modelValue="callState.noiseSuppression" :disabled="callState.busy || callState.noiseSwitching" data-testid="matrix-call-noise-switch" @update:modelValue="setNoiseSuppression">マイクのノイズ除去(RNNoise)</MkSwitch>
				<span :class="$style.muted" data-testid="matrix-call-noise" :data-mode="callState.noiseMode ?? undefined">{{ noiseLabel() }}</span>
				<!-- マイクとスピーカーの開閉は、ルームの欄 (CallPanel) と同じ形に揃える (UI-REVIEW B-2) -->
				<MkButton small data-testid="matrix-devices-toggle" @click="devicesOpen = !devicesOpen"><i class="ti ti-settings"></i> マイクとスピーカー</MkButton>
			</div>
			<DeviceSettings v-if="devicesOpen" :class="$style.devices"/>
		</template>
		<div v-else :class="$style.idle" data-testid="matrix-call-idle">
			<div>通話していません。</div>
			<MkA to="/plugin/matrix" :class="$style.link">Matrixを開く</MkA>
		</div>
		<div v-if="callState.error !== ''" :class="$style.error">{{ callState.error }}</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';
import type { MatrixClient } from 'matrix-js-sdk';
import { MkA, MkButton, MkSwitch, PageWithHeader, definePage } from '@/plugin-api.js';
import { callState, cameraOn, leaveCall, noiseLabel, screenSharing, setCameraEnabled, setMicrophoneMuted, setNoiseSuppression, setScreenShareEnabled } from './callState.js';
import { runningClient } from './runtime.js';
import DeviceSettings from './DeviceSettings.vue';
import MxcImage from './MxcImage.vue';
import VideoView from './VideoView.vue';

definePage(() => ({ title: '通話', icon: 'ti ti-phone-call' }));

let active = false;

// マイクとスピーカーの欄の開閉 (CallPanel の設定と同じく、普段は畳む)
const devicesOpen = ref(false);

// 画面を共有している参加者
const sharing = computed(() => callState.participants.filter(p => p.screen != null));
// 画面の共有ができるブラウザか (スマートフォンのブラウザの多くは持たない)
const canShareScreen = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';

// 通話中は、通話を続けるために client が動いている。**表示のたびに読む。** 画面を開いた
// ままログインし直すと、前の client は止まっている
function currentClient(): MatrixClient | null {
	return callState.call != null ? runningClient() : null;
}

function memberOf(userId: string) {
	const c = currentClient();
	const roomId = callState.roomId;
	if (c == null || roomId == null) return null;
	return c.getRoom(roomId)?.getMember(userId) ?? null;
}

function nameOf(userId: string): string {
	return memberOf(userId)?.name ?? userId;
}

function avatarOf(userId: string): string | null {
	const mxc = memberOf(userId)?.getMxcAvatarUrl();
	return mxc != null && mxc.startsWith('mxc://') ? mxc : null;
}

function initialOf(userId: string): string {
	// '@' を飛ばした最初の1文字 (サロゲートペアも1文字として)
	const name = nameOf(userId).replace(/^@/, '');
	return [...name][0]?.toUpperCase() ?? '?';
}

// 開いている間は、帯 (通話中の表示) を出さない。**Matrix の画面としては数えない。**
// 数えると、通話を終えた後もこの画面を開いている間、同期とタブの排他が続く
function activate(): void {
	if (active) return;
	active = true;
	callState.callScreens++;
}

function deactivate(): void {
	if (!active) return;
	active = false;
	callState.callScreens = Math.max(0, callState.callScreens - 1);
}

onMounted(activate);
onActivated(activate);
onDeactivated(deactivate);
onBeforeUnmount(deactivate);
</script>

<style lang="scss" module>
.root {
	padding: 16px;
	max-width: 1100px;
	margin: 0 auto;
	display: flex;
	flex-direction: column;
	gap: 12px;
}

.head {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 16px;
}

.title {
	font-weight: bold;
	font-size: 1.1em;
	overflow-wrap: anywhere;
}

.tiles {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
	gap: 12px;
}

.shares {
	display: flex;
	flex-direction: column;
	gap: 12px;
}

.share {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 8px;
	border-radius: 12px;
	background: var(--MI_THEME-panel);
}

.shareVideo {
	aspect-ratio: 16 / 9;
	/* ビューポートではなく、ページ／ウィンドウのコンテナの高さに追随する (UI-REVIEW B-6) */
	max-height: 70cqh;
}

.tile {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 8px;
	padding: 12px;
	border-radius: 12px;
	background: var(--MI_THEME-panel);
	outline: 3px solid transparent;
	transition: outline-color 0.15s;
}

.speaking {
	outline-color: var(--MI_THEME-accent);
}

.away {
	opacity: 0.6;
}

.media {
	width: 100%;
	aspect-ratio: 16 / 9;
	display: flex;
	align-items: center;
	justify-content: center;
}

.avatar {
	width: 72px;
	height: 72px;
	border-radius: 50%;
	overflow: hidden;
	display: flex;
	align-items: center;
	justify-content: center;
	background: var(--MI_THEME-accentedBg);

	img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
}

.initial {
	font-size: 1.8em;
	font-weight: bold;
}

.label {
	display: flex;
	align-items: center;
	gap: 4px;
	max-width: 100%;
}

.name {
	overflow-wrap: anywhere;
	text-align: center;
}

.mutedIcon {
	color: var(--MI_THEME-error);
}

.note {
	font-size: 0.85em;
	opacity: 0.8;
}

.controls {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
}

.link {
	color: var(--MI_THEME-accent);
}

.devices {
	max-width: 600px;
}

.muted {
	opacity: 0.8;
}

.idle {
	padding: 24px 0;
	text-align: center;
	display: flex;
	flex-direction: column;
	gap: 8px;
	align-items: center;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
