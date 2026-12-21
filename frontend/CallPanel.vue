<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root" data-testid="matrix-call">
	<template v-if="here">
		<span :class="$style.state" data-testid="matrix-call-active" :data-delayed-leave="callState.delayedLeave ?? undefined"><i class="ti ti-phone-call"></i> 通話中</span>
		<span v-if="callState.call?.encrypted" :class="$style.muted" data-testid="matrix-call-encryption" :data-key-index="callState.ownKeyIndex"><i class="ti ti-lock"></i> 暗号化しています</span>
		<span v-else :class="$style.muted" data-testid="matrix-call-encryption"><i class="ti ti-lock-open"></i> 暗号化していません</span>
		<span :class="$style.muted" data-testid="matrix-call-remote-audio" :data-count="callState.remoteAudio">受信している音声: {{ callState.remoteAudio }}</span>
		<MkA to="/plugin/matrix/call" :class="$style.link" data-testid="matrix-call-open-screen">通話の画面を開く</MkA>
		<MkButton small danger :disabled="callState.busy" @click="leaveCall">退出する</MkButton>
		<span v-if="callState.probablyLeft" :class="$style.error" data-testid="matrix-call-probably-left">homeserverとつながらないため、ほかの人からは退出したように見えています</span>
		<span v-if="callState.delayedLeave === false" :class="$style.muted" data-testid="matrix-call-no-delayed-leave">このhomeserverは退出の予約に対応していません。回線が切れたりブラウザが落ちたりすると、通話中のまま残ることがあります</span>
	</template>
	<template v-else-if="callState.call != null">
		<span :class="$style.muted" data-testid="matrix-call-elsewhere">ほかのルーム「{{ callState.roomName }}」で通話しています</span>
		<MkButton small danger :disabled="callState.busy" @click="leaveCall">その通話から退出する</MkButton>
	</template>
	<span v-else-if="transport === null" :class="$style.muted">このhomeserverは通話に対応していません</span>
	<template v-else>
		<span v-if="members.length > 0" :class="$style.state"><i class="ti ti-phone"></i> 通話に{{ members.length }}人が参加しています</span>
		<MkButton small :disabled="callState.busy || transport === undefined" @click="join">{{ members.length > 0 ? '通話に参加する' : '通話を始める' }}</MkButton>
	</template>
	<!-- 設定 (ノイズ除去と、通話の前はマイクとスピーカー) は畳んでおく (UI-REVIEW B-2)。
	     常に出すのは、通話の状態と参加・退出だけにする -->
	<MkButton v-if="callState.call != null || transport != null" small data-testid="matrix-devices-toggle" @click="settingsOpen = !settingsOpen"><i class="ti ti-settings"></i> 設定</MkButton>
	<div v-if="settingsOpen" :class="$style.settings">
		<MkSwitch :modelValue="callState.noiseSuppression" :disabled="callState.busy || callState.noiseSwitching" data-testid="matrix-call-noise-switch" @update:modelValue="setNoiseSuppression">マイクのノイズ除去(RNNoise)</MkSwitch>
		<span :class="$style.muted" data-testid="matrix-call-noise" :data-mode="callState.noiseMode ?? undefined">{{ noiseLabel() }}</span>
		<DeviceSettings v-if="callState.call == null" :class="$style.devices"/>
	</div>
	<span v-if="members.length > 0" :class="$style.members" data-testid="matrix-call-members">{{ members.join(', ') }}</span>
	<span v-if="callState.error !== ''" :class="$style.error">{{ callState.error }}</span>
</div>
</template>

<script lang="ts" setup>
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef } from 'vue';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { MkA, MkButton, MkSwitch } from '@/plugin-api.js';
import { findCallTransport } from './rtc.js';
import type { CallTransport } from './rtc.js';
import { callState, leaveCall, noiseLabel, setNoiseSuppression, startCall } from './callState.js';
import { openCallScreen } from './navigation.js';
import DeviceSettings from './DeviceSettings.vue';

const props = defineProps<{
	client: MatrixClient;
	room: Room;
}>();

// undefined: 確かめている途中、null: この homeserver は通話に対応していない
const transport = shallowRef<CallTransport | null | undefined>(undefined);
const tick = ref(0);
// 設定の開閉。通話に入る前は、マイクとスピーカーを選んで試す欄 (#4501) もここに出す
const settingsOpen = ref(false);
let session: MatrixRTCSession | null = null;
let unmounted = false;
// この欄が見えているか。KeepAlive で退避されると deactivated になる
let shown = true;

// このルームの通話に、このタブが参加しているか。**ルームや画面を離れても通話は続く**
// (Elythia-Network/elythia#4494)。抜けるのは、退出を押したとき (帯からも押せる)
const here = computed(() => callState.call != null && callState.roomId === props.room.roomId);

const members = computed(() => {
	void tick.value;
	// 端末ごとの印なので、同じ人の2台目は数えない
	return [...new Set((session?.memberships ?? []).map(m => m.userId))];
});

function onMemberships(): void {
	tick.value++;
}

async function join(): Promise<void> {
	const t = transport.value;
	if (t == null) {
		callState.error = 'このhomeserverは通話に対応していません';
		return;
	}
	await startCall(props.client, props.room, t);
	// 入れたら通話の画面を開く。**このルームの通話に入れたときだけ。** 失敗したときや、
	// 待っている間にほかの画面へ移ったとき (本体はこの画面を KeepAlive で取っておくので、
	// unmount されないことがある) は移らない
	if (!unmounted && shown && callState.pageOpen && callState.call != null && callState.roomId === props.room.roomId) openCallScreen();
}

onMounted(async () => {
	session = props.client.matrixRTC.getRoomSession(props.room);
	session.on(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
	tick.value++;
	const t = await findCallTransport(props.client);
	if (!unmounted) transport.value = t;
});

onActivated(() => {
	shown = true;
});

onDeactivated(() => {
	shown = false;
});

onBeforeUnmount(() => {
	unmounted = true;
	session?.off(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	font-size: 0.9em;
}

.state {
	font-weight: bold;
}

.members {
	opacity: 0.8;
	overflow-wrap: anywhere;
}

.muted {
	opacity: 0.8;
}

.settings {
	flex-basis: 100%;
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.devices {
	max-width: 600px;
}

.link {
	color: var(--MI_THEME-accent);
}

.error {
	color: var(--MI_THEME-error);
}
</style>
