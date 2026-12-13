// Adapted from thisnick/agent-wechat v4.7.1 packages/shared/src. MIT, see LICENSE.txt.
export type CallParticipant = {
/**
 * ID of the participant within this call. It is not a contact ID; use it
 * to match audio tracks to participants.
 */
participantId: string,
/**
 * Contact ID of the participant.
 */
contactId: string,
/**
 * Whether the participant is in the room.
 */
membership: CallMembership,
/**
 * Signaling progress, separate from membership. Omitted until reported.
 */
status?: CallParticipantStatus,
/**
 * Whether the participant's microphone is on. Omitted until the server
 * reports it; an omitted value is unknown, not false.
 */
microphoneEnabled?: boolean,
/**
 * Whether the participant's camera is on. Omitted until the server
 * reports it; an omitted value is unknown, not false.
 */
cameraEnabled?: boolean, };
export type CallMembership = "joined" | "invited" | "left" | "unknown";
export type CallParticipantStatus = {
/**
 * The status number the service reported. Keep it for codes `kind` does
 * not name.
 */
code: number,
/**
 * What the code means.
 */
kind: CallParticipantStatusKind, };
export type CallParticipantStatusKind = "undefined" | "joined" | "invited" | "acknowledged" | "left" | "cancelled" | "busy" | "rejected" | "no_response" | "unknown";
export type CallConferenceInvitation = {
/**
 * Opaque ID for this account. Send it in `call.join`.
 */
invitationId: string,
/**
 * Revision of the invitation. Send it in `call.join` exactly as listed.
 */
revision: number,
/**
 * The group the conference call is in.
 */
groupId: string,
/**
 * Contact ID of the caller.
 */
callerId: string, };
export type CallInvitationResult = {
/**
 * The contact this result is for.
 */
contactId: string,
/**
 * What happened to the invitation.
 */
status: CallInvitationStatus,
/**
 * The code the service returned. Omitted when unavailable.
 */
serviceCode?: number,
/**
 * True when the service asked for a verification step. The event carries
 * no verification link.
 */
verificationRequired: boolean, };
export type CallInvitationStatus = "submitted" | "rejected" | "unknown" | "uncertain";
export type CallAudioFormat = {
/**
 * Samples per second, per channel.
 */
sampleRate: number,
/**
 * Number of interleaved channels.
 */
channels: number,
/**
 * Length of one audio frame in milliseconds.
 */
frameMs: number, };
export type CallVideoCodec = "h265" | "h264" | "jpeg";
export type CallVideoMode = "passthrough" | "transcoded";
export type CallVideoCapabilities = {
/**
 * Video codecs accepted from a sending client, in preference order.
 */
sendCodecs: Array<CallVideoCodec>,
/**
 * Video codecs deliverable to a receiving client, in preference order.
 */
receiveCodecs: Array<CallVideoCodec>,
/**
 * Maximum frame width in pixels. Omitted when no cap is specified.
 */
maxWidth?: number,
/**
 * Maximum frame height in pixels. Omitted when no cap is specified.
 */
maxHeight?: number,
/**
 * Maximum frame rate in frames per second. Omitted when no cap is specified.
 */
maxFps?: number, };
export type CallVideoFormat = {
/**
 * Codec carried on this track.
 */
codec: CallVideoCodec,
/**
 * Whether this track passes wire frames straight through or transcodes them.
 */
mode: CallVideoMode,
/**
 * Maximum frame width in pixels for this track.
 */
maxWidth: number,
/**
 * Maximum frame height in pixels for this track.
 */
maxHeight: number,
/**
 * Maximum frame rate in frames per second for this track.
 */
maxFps: number,
/**
 * Target bitrate in kbps when encoding or transcoding. Omitted for pass-through or JPEG.
 */
bitrateKbps?: number, };
export type CallTicketSocket = "control" | "media";
export type CallTicketRequest = {
/**
 * Which calls WebSocket this ticket authorizes.
 */
socket: CallTicketSocket,
/**
 * Required when `socket` is `media`; omitted when `socket` is `control`.
 */
callId?: string, };
export type CallTicketResponse = {
/**
 * Opaque single-use ticket to pass as `?ticket=` on the matching WebSocket URL. Do not log it.
 */
ticket: string,
/**
 * Unix timestamp in seconds when the ticket expires.
 */
expiresAt: number,
/**
 * Ticket lifetime in seconds from issuance.
 */
expiresInSeconds: number,
/**
 * Which calls WebSocket this ticket authorizes.
 */
socket: CallTicketSocket,
/**
 * Bound call ID when `socket` is `media`. Omitted for `control`.
 */
callId?: string, };
export type CallType = "voice" | "video";
export type CallPendingOffer = {
/**
 * ID of the incoming call.
 */
callId: string,
/**
 * Increases when the offer changes.
 */
revision: number,
/**
 * Whether the call is direct or a conference.
 */
kind: CallKind,
/**
 * Whether the call is voice or video.
 */
callType: CallType,
/**
 * Contact ID of the caller.
 */
callerId: string,
/**
 * What the call is waiting for.
 */
phase: CallPendingPhase, };
export type CallKind = "direct" | "conference";
export type CallPendingPhase = "waiting_for_ready" | "preparing";
export type CallReadyScope = { "kind": "all" } | { "kind": "outgoing" } | { "kind": "offer",
/**
 * ID of the pending incoming call.
 */
callId: string,
/**
 * The offer revision you expect; a different revision is rejected.
 */
expectedRevision: number, };
export type CallControl = { "kind": "microphone",
/**
 * True when the microphone is muted.
 */
muted: boolean, } | { "kind": "camera",
/**
 * True when the camera is sending video.
 */
enabled: boolean, };
export type CallParticipantControl = {
/**
 * The participant the control belongs to. In a direct call this is the
 * contact ID.
 */
participantId: string,
/**
 * The control and its value.
 */
control: CallControl, };
export type CallSnapshot = {
/**
 * Conference calls this account can join.
 */
conferenceInvitations: Array<CallConferenceInvitation>,
/**
 * Calling operations that are available.
 */
capabilities: CallCapabilities,
/**
 * Whether this account is in a call.
 */
availability: CallsAvailability,
/**
 * The incoming call that can be answered now, or null.
 */
currentOffer: CallOffer | null,
/**
 * An incoming call that cannot be answered yet, or null.
 */
currentPendingOffer: CallPendingOffer | null,
/**
 * The active call, or null.
 */
currentCall: CallView | null,
/**
 * The PCM format used for call audio.
 */
audioFormat: CallAudioFormat,
/**
 * Video codecs and bounds this daemon can exchange. Omitted when video is unavailable.
 */
videoCapabilities?: CallVideoCapabilities, };
export type CallCapabilities = {
/**
 * Starting a conference call in a group is available.
 */
conferenceCreate?: boolean,
/**
 * Inviting more contacts into a connected conference call is available.
 */
conferenceInvite?: boolean,
/**
 * Joining a conference call from an invitation is available.
 */
conferenceJoin?: boolean,
/**
 * Direct voice calls with one contact are available.
 */
directAudio?: boolean,
/**
 * Direct video calls are available.
 */
directVideo?: boolean,
/**
 * Audio in conference calls is available.
 */
conferenceAudio?: boolean,
/**
 * Video in conference calls is available.
 */
conferenceVideo?: boolean, };
export type CallsAvailability = {
/**
 * True while this account has a call, including one whose outcome is
 * unresolved, so a new call cannot start.
 */
busy: boolean,
/**
 * True when this connection owns that call.
 */
ownedByThisClient: boolean, };
export type CallOffer = {
/**
 * ID of the offered call.
 */
callId: string,
/**
 * Increases when the offer changes. Send the latest value as
 * `expectedRevision` when answering or rejecting.
 */
revision: number,
/**
 * Whether the call is direct or a conference.
 */
kind: CallKind,
/**
 * Whether the call is voice or video.
 */
callType: CallType,
/**
 * Contact ID of the caller.
 */
callerId: string, };
export type CallView = {
/**
 * ID of the call.
 */
callId: string,
/**
 * Increases each time the call changes. Send the latest value as
 * `expectedRevision`.
 */
revision: number,
/**
 * Whether the call is direct or a conference.
 */
kind: CallKind,
/**
 * Whether the call is voice or video.
 */
callType: CallType,
/**
 * Whether this account placed the call or received it.
 */
direction: CallDirection,
/**
 * Where the call is in its life.
 */
state: CallState,
/**
 * True when this connection owns the call. Always false in HTTP snapshots.
 */
ownedByThisClient: boolean,
/**
 * The group of a conference call. Omitted for a direct call.
 */
groupId?: string,
/**
 * The latest conference roster. Omitted for a direct call.
 */
participants?: Array<CallParticipant>,
/**
 * The latest controls reported by the other party of a direct call, also
 * given to a newly connected observer. Omitted until one is reported.
 */
controls?: Array<CallParticipantControl>, };
export type CallDirection = "incoming" | "outgoing";
export type CallState = "offered" | "dialing" | "ringing" | "connecting" | "connected" | "ending" | "ended" | "uncertain";
export type CallCommand = { "type": "call.invite",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the conference call.
 */
callId: string,
/**
 * Contacts to invite: between 1 and 100.
 */
contactIds: Array<string>, } | { "type": "call.join",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * The `invitationId` of an entry in `conferenceInvitations`.
 */
invitationId: string,
/**
 * The `revision` of that entry. A stale or used invitation fails with
 * `offer_expired`.
 */
invitationRevision: number,
/**
 * Whether to join with your camera enabled. Omitted means false.
 */
cameraEnabled?: boolean,
/**
 * Whether to join with your microphone muted. Omitted means false.
 */
muted?: boolean, } | { "type": "call.ready",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * True to advertise readiness, false to withdraw it.
 */
ready: boolean,
/**
 * The PCM format you will send and receive. It must match the
 * daemon's audio format.
 */
format: CallAudioFormat,
/**
 * Which calls readiness covers. Omitted means all. Ignored when
 * withdrawing readiness.
 */
scope?: CallReadyScope,
/**
 * Video codecs and bounds this client supports. Omitted for audio-only clients.
 */
video?: CallVideoCapabilities, } | { "type": "call.dial",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * Who to call.
 */
target: CallTarget,
/**
 * Whether to place a voice or video call.
 */
callType: CallType,
/**
 * Initial camera state for video calls. Defaults to true when `callType` is `video`, ignored for voice calls.
 */
cameraEnabled?: boolean,
/**
 * Initial microphone mute state. Omitted means false.
 */
muted?: boolean, } | { "type": "call.answer",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the offered call.
 */
callId: string,
/**
 * The latest offer `revision` you received. A stale revision is
 * rejected.
 */
expectedRevision: number,
/**
 * Initial camera state when answering a video call. Defaults to true for video calls, ignored for voice calls.
 */
cameraEnabled?: boolean,
/**
 * Initial microphone mute state when answering. Omitted means false.
 */
muted?: boolean, } | { "type": "call.reject",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the offered call.
 */
callId: string,
/**
 * The latest offer `revision` you received. A stale revision is
 * rejected.
 */
expectedRevision: number, } | { "type": "call.cancel",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of your outgoing call.
 */
callId: string,
/**
 * The latest call `revision` you received. A stale revision is
 * rejected.
 */
expectedRevision: number, } | { "type": "call.hangup",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the call.
 */
callId: string,
/**
 * The latest call `revision` you received. A stale revision is
 * rejected.
 */
expectedRevision: number, } | { "type": "call.mute",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the call.
 */
callId: string,
/**
 * True to mute, false to unmute.
 */
muted: boolean, } | { "type": "call.clear_audio",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the call.
 */
callId: string, } | { "type": "call.clear_video",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the call.
 */
callId: string, } | { "type": "call.camera",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the call.
 */
callId: string,
/**
 * True to enable outgoing video, false to disable it.
 */
enabled: boolean, } | { "type": "call.watch",
/**
 * Your ID for this command. The `command.result` repeats it.
 */
requestId: string,
/**
 * ID of the call.
 */
callId: string,
/**
 * True to watch, false to stop watching.
 */
enabled: boolean,
/**
 * The receive video track this applies to. Omitted means every track,
 * including those added later, and replaces what you set for single tracks.
 */
trackId?: number, };
export type CallTarget = { "kind": "direct",
/**
 * The contact to call. A group ID is not accepted.
 */
contactId: string, } | { "kind": "conference",
/**
 * The group to call, whose ID ends in `@chatroom`.
 */
groupId: string,
/**
 * Contacts to invite: between 1 and 100.
 */
invitees: Array<string>, };
export type CallTrack = { "media": "audio",
/**
 * Track ID to use in `track.start`, `video.request_keyframe` and binary `WXCM` frames.
 */
id: number,
/**
 * Version of the stream. Frames for an older generation are discarded; a
 * new generation starts after `call.clear_audio`, `call.clear_video`, a
 * mute change, a camera toggle, or a format change.
 */
generation: number,
/**
 * Whether you send or receive media on this track.
 */
direction: CallTrackDirection,
/**
 * The PCM format of the track.
 */
format: CallAudioFormat,
/**
 * The conference participant this track carries. Omitted when the track
 * is not tied to a participant.
 */
participantId?: string, } | { "media": "video",
/**
 * Track ID to use in `track.start`, `video.request_keyframe` and binary `WXCM` frames.
 */
id: number,
/**
 * Version of the stream. Frames for an older generation are discarded; a
 * new generation starts after `call.clear_audio`, `call.clear_video`, a
 * mute change, a camera toggle, or a format change.
 */
generation: number,
/**
 * Whether you send or receive media on this track.
 */
direction: CallTrackDirection,
/**
 * The negotiated video codec, mode and bounds of the track.
 */
format: CallVideoFormat,
/**
 * The conference participant this track carries. Omitted when the track
 * is not tied to a participant.
 */
participantId?: string,
/**
 * True when this video track is currently active.
 */
active: boolean, };
export type CallTrackDirection = "send" | "receive";
export type CallEvent = { "type": "call.invitation_result",
/**
 * ID of the conference call.
 */
callId: string,
/**
 * The `requestId` of the create or invite command.
 */
requestId: string,
/**
 * One result per invited contact.
 */
results: Array<CallInvitationResult>, } | { "type": "protocol.error",
/**
 * Why the versions were refused.
 */
code: CallProtocolErrorCode,
/**
 * The versions the client announced. Empty when the list was invalid.
 */
clientVersions: Array<number>,
/**
 * The versions the daemon supports.
 */
serverVersions: Array<number>, } | { "type": "conference.invitations",
/**
 * The current invitations.
 */
invitations: Array<CallConferenceInvitation>, } | { "type": "hello",
/**
 * Conference calls this account can join.
 */
conferenceInvitations: Array<CallConferenceInvitation>,
/**
 * The protocol version the daemon speaks on this socket.
 */
protocolVersion: number,
/**
 * ID of this connection. Send it as `clientId` in `media.attach`.
 */
clientId: string,
/**
 * Calling operations that are available.
 */
capabilities: CallCapabilities,
/**
 * Whether this account is in a call.
 */
availability: CallsAvailability,
/**
 * The incoming call that can be answered now, or null.
 */
currentOffer: CallOffer | null,
/**
 * An incoming call that cannot be answered yet, or null.
 */
currentPendingOffer: CallPendingOffer | null,
/**
 * The active call, or null.
 */
currentCall: CallView | null,
/**
 * The PCM format used for call audio.
 */
audioFormat: CallAudioFormat,
/**
 * Video codecs and bounds this daemon can exchange. Omitted when video is unavailable.
 */
videoCapabilities?: CallVideoCapabilities, } | { "type": "command.result",
/**
 * The `requestId` of the command.
 */
requestId: string,
/**
 * Whether the command was accepted, repeated or rejected.
 */
status: CallCommandStatus,
/**
 * The call the command claimed. Null unless it was a dial, answer or
 * join that succeeded.
 */
callId: string | null,
/**
 * Secret token for `media.attach` on the claimed call. Null unless a
 * call was claimed. Do not log it.
 */
ownerToken: string | null,
/**
 * Why the command failed. Null unless `status` is `error`.
 */
code: CallErrorCode | null, } | { "type": "call.offered",
/**
 * The offer. Send its `revision` in `call.answer` or `call.reject`.
 */
offer: CallOffer, } | { "type": "call.pending",
/**
 * The pending call, or null to clear it.
 */
offer: CallPendingOffer | null, } | { "type": "call.state",
/**
 * The call as it is now.
 */
call: CallView, } | { "type": "participant.updated",
/**
 * ID of the conference call.
 */
callId: string,
/**
 * The call revision after this change.
 */
revision: number,
/**
 * The participant as it is now.
 */
participant: CallParticipant, } | { "type": "call.control",
/**
 * ID of the direct call.
 */
callId: string,
/**
 * The contact whose control changed.
 */
participantId: string,
/**
 * The control and its new value.
 */
control: CallControl, } | { "type": "call.peer_status",
/**
 * ID of the direct call.
 */
callId: string,
/**
 * Contact ID of the other party.
 */
participantId: string,
/**
 * Signaling status reported by the service.
 */
status: CallParticipantStatus, } | { "type": "calls.availability",
/**
 * The new availability.
 */
availability: CallsAvailability, } | { "type": "track.added",
/**
 * ID of the call.
 */
callId: string,
/**
 * The new track.
 */
track: CallTrack, } | { "type": "track.updated",
/**
 * ID of the call.
 */
callId: string,
/**
 * The track with its new generation or state.
 */
track: CallTrack, } | { "type": "track.removed",
/**
 * ID of the call.
 */
callId: string,
/**
 * ID of the track that ended.
 */
trackId: number,
/**
 * The generation that ended.
 */
generation: number,
/**
 * Why the track ended. Currently `source_unavailable`.
 */
reason: string, } | { "type": "media.ready",
/**
 * The protocol version the daemon speaks on the media socket.
 */
protocolVersion: number,
/**
 * The tracks for media you send (audio, plus video when negotiated).
 */
sendTracks: Array<CallTrack>,
/**
 * The tracks for media you receive, one per audio or video source.
 */
receiveTracks: Array<CallTrack>, } | { "type": "video.keyframe_requested",
/**
 * ID of the call.
 */
callId: string,
/**
 * ID of your outgoing video track.
 */
trackId: number,
/**
 * Generation of your outgoing video track.
 */
generation: number, } | { "type": "call.error",
/**
 * What went wrong.
 */
code: CallErrorCode, };
export type CallProtocolErrorCode = "unsupported_protocol_version" | "invalid_protocol_version";
export type CallCommandStatus = "accepted" | "replayed" | "error";
export type CallErrorCode = "invalid_request" | "busy" | "already_claimed" | "offer_expired" | "not_owner" | "unsupported" | "media_not_ready" | "outcome_unknown" | "capacity" | "stale" | "forbidden" | "closed";
export type CallMediaSyncMode = "shared_clock";
export type CallMediaCommand = { "type": "media.attach",
/**
 * The protocol versions you support.
 */
supportedProtocolVersions: Array<number>,
/**
 * The `clientId` from the control socket's `hello`.
 */
clientId: string,
/**
 * The secret `ownerToken` from the `command.result` that claimed the
 * call. Do not log it.
 */
ownerToken: string,
/**
 * Optional cross-stream audio/video pacing mode (call protocol v4+).
 * Omit for ordinary live microphone and camera calls.
 */
mediaSync?: CallMediaSyncMode,
/**
 * Maximum audio/video arrival skew in milliseconds absorbed in
 * `shared_clock` mode (`0..=1000`, default `400`). Valid only when
 * `mediaSync` is set on call protocol v4+.
 */
maxSyncSkewMs?: number, } | { "type": "track.start",
/**
 * The send track's ID.
 */
trackId: number,
/**
 * The generation to start.
 */
generation: number, } | { "type": "video.request_keyframe",
/**
 * The receive video track's ID.
 */
trackId: number, };
