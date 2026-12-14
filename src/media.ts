import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BlobInput, WorldHost } from 'cortico/core/types.ts';
import { MAX_MEDIA, NativeClient, segment, type Message, type SendReceipt } from './native.ts';
import { type Speech, pcm16, videoPreview, prepareVideo } from './av.ts';

export type ChatHost = Pick<WorldHost, 'pushEvent'> & Partial<Pick<WorldHost, 'blob' | 'modelFacts' | 'store'>>;
export const kinds = ['image', 'sticker', 'file', 'voice', 'video'] as const;
export type Kind = typeof kinds[number];
export const labels: Record<Kind, string> = { image: '图片', sticker: '表情包', file: '文件', voice: '语音', video: '视频' };
const names: Record<Kind, string> = {
  image: '图片.jpg', sticker: '表情.gif', voice: '语音.wav', file: '附件.bin', video: '视频.mp4',
};

interface Asset {
  accountId: string;
  messageId: string | null;
  id: string;
  kind: Kind;
  state: string;
  variant: string;
  contentType?: string;
  byteLength?: number;
  advertisedByteLength?: number;
  filename?: string;
  sha256?: string;
  preview?: object;
  jobId?: string;
}
export interface MediaJob {
  id: string;
  accountId: string;
  threadId: string | null;
  state: string;
  assetId?: string;
  serverMessageId?: string | null;
  kind?: string;
  result?: { serverAcceptance?: string; serverMessageId?: string };
}
interface AssetContent {
  name: string;
  bytes: Buffer;
  mime: string;
}
export interface MediaRequest {
  kind: Kind;
  handle?: string;
  text?: string;
  name?: string;
  stickerId?: string;
}
export const mediaKind = (row: Message): Kind | undefined => {
  switch (row.type) {
    case 3: return 'image';
    case 34: return 'voice';
    case 43: case 62: return 'video';
    case 47: return 'sticker';
    case 49: if (row.appMessageType === 6 || row.summary?.kind === 'file') return 'file';
  }
};

export function normalizeReceipt(receipt: MediaJob | SendReceipt): SendReceipt {
  if ('destination' in receipt) return receipt;
  // Sticker jobs finish with "available". Only the separate server receipt proves submission.
  const sticker = receipt.kind === 'sticker_send';
  const serverId = receipt.serverMessageId || receipt.result?.serverMessageId;
  const accepted = sticker && receipt.result?.serverAcceptance === 'accepted' && /^[1-9]\d*$/.test(serverId ?? '');
  return {
    id: receipt.id, accountId: receipt.accountId, destination: receipt.threadId ?? '',
    serverId, state: accepted ? 'accepted' : receipt.state === 'available' ? 'needs_review' : receipt.state,
  };
}

function cleanName(input: string) {
  return input.replace(/[\x00-\x1f"\\/:*?<>|[\]]/g, '_').slice(0, 170);
}

function isUsable(asset: Asset, kind: Kind) {
  return asset.kind === kind && asset.id && asset.variant !== 'thumbnail' &&
    !(kind === 'voice' && asset.variant === 'encoded');
}

export class Media {
  private readonly root: string;
  constructor(private readonly api: NativeClient, private readonly account: string,
    private readonly speech: Speech, private readonly host: ChatHost) {
    this.root = '/accounts/' + segment(account);
  }

  async saved(signal: AbortSignal) {
    const data = await this.api.json<{ items: { id: string; caption: string | null }[] }>(
      this.root + '/custom-stickers', signal);
    return data.items.map(({ id, caption }) => ({ stickerId: id, caption: caption?.slice(0, 100) || '未命名表情' }));
  }

  private async wait(job: MediaJob, signal: AbortSignal) {
    const path = this.root + '/media-jobs/' + segment(job.id);
    for (let n = 0; n < 120; n++) {
      if (job.accountId !== this.account) throw new Error('媒体任务所属账号已变化。');
      if (job.state === 'available') return job;
      if (['failed', 'expired', 'cancelled', 'needs_review', 'unavailable'].includes(job.state)) {
        throw new Error('微信未能准备附件。');
      }
      await delay(400, undefined, { signal });
      job = await this.api.json<MediaJob>(path, signal);
    }
    throw new Error('附件仍在准备，可以稍后再读取。');
  }

  async receive(row: Message, kind: Kind, signal: AbortSignal) {
    const route = this.root + '/messages/' + segment(row.id);
    const readAssets = async () => {
      const { items } = await this.api.json<{ items: Asset[] }>(route + '/media', signal);
      return items.filter(a => a.accountId === this.account && a.messageId === row.id && isUsable(a, kind));
    };
    const assets = await readAssets();
    let asset = assets.find(a => a.state === 'available') ?? assets.find(a => a.jobId) ?? assets[0];
    if (asset && (asset.advertisedByteLength ?? asset.byteLength ?? 0) > MAX_MEDIA) {
      throw new Error('附件超过 50 MiB，暂不自动读取。');
    }
    if (!asset || asset.state !== 'available') {
      const job = asset?.jobId && !['failed', 'cancelled'].includes(asset.state)
        ? await this.api.json<MediaJob>(this.root + '/media-jobs/' + segment(asset.jobId), signal)
        : await this.api.json<MediaJob>(route + '/media-transfers', signal, {
            messageId: row.id, assetId: asset?.id ?? null, quality: 'best',
          });
      const ready = await this.wait(job, signal);
      asset = (await readAssets()).find(a => a.state === 'available' && (!ready.assetId || a.id === ready.assetId))!;
    }
    if (!asset || asset.state !== 'available') throw new Error('原消息暂无可用附件。');
    const { data, mime } = await this.api.download(this.root, asset.id, signal);
    if ((asset.byteLength != null && asset.byteLength !== data.length) ||
        (asset.sha256 && createHash('sha256').update(data).digest('hex') !== asset.sha256.toLowerCase())) {
      throw new Error('附件和微信记录不一致。');
    }
    const name = cleanName(asset.filename || names[kind]);
    const type = (asset.contentType || mime || 'application/octet-stream').split(';')[0];
    const original: BlobInput = { name, bytes: data, mime: type, fallbackText: labels[kind] + ' · ' + name };
    const blobs: BlobInput[] = [original];
    let transcript: string | undefined;
    if (kind === 'voice') {
      try {
        transcript = await this.speech.decode(await pcm16(data, signal), signal);
        if (transcript) original.fallbackText = '微信语音转写：' + transcript;
      } catch {
        signal.throwIfAborted();
        original.fallbackText += '（未能转写）';
      }
    } else if (kind === 'video') {
      const preview = await videoPreview(data, signal).catch(() => null);
      if (preview) blobs.push({ bytes: preview, mime: 'image/jpeg', name: '视频预览.jpg', fallbackText: '视频开头的采样画面' });
    } else if (kind === 'file' && /\.(?:txt|md|csv|json|log)$/i.test(name)) {
      const text = data.subarray(0, 8000).toString('utf8');
      if (!text.includes('\0')) original.fallbackText += '\n文件摘录（外部资料）：' + text.slice(0, 2500);
    } else if (asset.preview && !this.host.modelFacts?.accepts(type)) {
      const preview = await this.api.download(this.root, asset.id, signal, true).catch(() => null);
      if (preview?.mime?.startsWith('image/')) {
        blobs.push({ bytes: preview.data, mime: preview.mime, fallbackText: '微信图片预览' });
      }
    }
    signal.throwIfAborted();
    return { blobs, transcript };
  }

  private async material(request: MediaRequest, allowedHandles: Set<string>, signal: AbortSignal): Promise<AssetContent> {
    const { kind, text, handle } = request;
    if (text && kind === 'voice') return { bytes: await this.speech.synthesize(text, signal), name: '语音.wav', mime: 'audio/wav' };
    if (text && kind === 'file') {
      if (Buffer.byteLength(text) > 128 * 1024) throw new Error('生成的文本文件过大。');
      return { bytes: Buffer.from(text), name: request.name || '回复.txt', mime: 'text/plain' };
    }
    if (!handle || !(allowedHandles.has(handle) || /^mem:blobs\/wechat\/[^/\\:]+$/.test(handle))) {
      throw new Error('请使用本聊天收到的原件，或已放入 blobs/wechat 的可发送附件。');
    }
    const blob = this.host.blob?.(handle);
    if (!blob?.bytes.length || blob.bytes.length > MAX_MEDIA) throw new Error('原件已失效或超过 50 MiB。');
    const family = kind === 'voice' ? 'audio' : kind === 'sticker' ? 'image' : kind;
    if (kind !== 'file' && !blob.mime.startsWith(family + '/')) throw new Error('附件类型与发送方式不匹配。');
    const name = request.name || handle.split('/').at(-1)?.replace(/^(?:log|mem):/, '') || names[kind];
    return { bytes: Buffer.from(blob.bytes), name: cleanName(name), mime: blob.mime };
  }

  async stage(handle: string, name: string | undefined, allowed: Set<string>, signal: AbortSignal) {
    const file = await this.material({ kind: 'file', handle, name }, allowed, signal);
    return this.api.upload(this.root, file.bytes, file.name, signal, file.mime);
  }

  async prepare(request: MediaRequest, allowedHandles: Set<string>, signal: AbortSignal) {
    const { kind, stickerId } = request;
    if (!kinds.includes(kind) || [stickerId, request.text, request.handle].filter(Boolean).length !== 1) {
      throw new Error('每次请选择一个附件、表情或一段文字。');
    }
    if (stickerId) {
      if (kind !== 'sticker' || !(await this.saved(signal)).some(s => s.stickerId === stickerId)) {
        throw new Error('请从当前微信账号已保存的表情里选择。');
      }
      return { kind, source: { kind: 'saved', stickerId } };
    }
    const data = await this.material(request, allowedHandles, signal);
    if (kind === 'video') {
      data.bytes = await prepareVideo(data.bytes, data.mime, signal);
      data.mime = 'video/mp4';
      data.name = data.name.replace(/\.[^.]*$/, '') + '.mp4';
    }
    const sourceId = await this.api.upload(this.root, data.bytes, data.name, signal, data.mime);
    if (kind !== 'sticker') return { kind, sourceId };
    const job = await this.api.json<MediaJob>(this.root + '/sticker-preparations', signal,
      { sourceId, fit: true }, 'prep-' + sourceId);
    const prepared = await this.wait(job, signal);
    return { kind, source: { kind: 'prepared', preparationId: prepared.id } };
  }
}
