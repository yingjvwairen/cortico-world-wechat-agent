import { segment, type NativeClient } from './native.ts';

interface NativeMember {
  username?: string;
  id?: string;
  roomDisplayName?: string;
  mentionName?: string;
  nickname?: string;
  displayName?: string;
  alias?: string;
}
interface MemberPage { items: NativeMember[]; nextCursor?: string | null; coverage?: { partial?: boolean } }
export type Member = { id: string; name: string; nickname?: string };

// An exact account lookup must never fall back to somebody's display name.
export function memberFilter({wechatId,search=''}:Record<string,unknown>) {
  if (typeof search!=='string' || search.length>128) throw new Error('请检查搜索词。');
  const q=search.trim().toLowerCase();
  if (wechatId!==undefined) {
    if (typeof wechatId!=='string' || !wechatId.trim() || q) throw new Error('请单独用 wechatId 精确查找微信账号。');
    return (m:Member)=>m.id===wechatId;
  }
  return (m:Member)=>[m.name,m.nickname,m.id].some(n=>n?.toLowerCase().includes(q));
}

function label(value?: string) {
  return value?.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim().slice(0, 100) || '';
}

export function memberIds(input: unknown, max: number) {
  if (!Array.isArray(input) || !input.length || input.length > max ||
      input.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_.@-]{1,128}$/.test(id) ||
        id === 'notify@all' || id.endsWith('@chatroom')) || new Set(input).size !== input.length) {
    throw new Error('请选择 1 至 ' + max + ' 位不同的群成员，使用成员编号。');
  }
  return input.slice() as string[];
}

// Call invites and native mentions both use account IDs from the selected room.
// Never manufacture targets from the text of a message, nicknames or contact remarks.
export class GroupMembers {
  private readonly prefix: string;
  constructor(private readonly api: NativeClient, account: string, private readonly self: string) {
    this.prefix = '/accounts/' + segment(account) + '/groups/';
  }

  async list(room: string, signal: AbortSignal) {
    if (!room.endsWith('@chatroom')) throw new Error('请选择已接入的群聊。');
    const members = new Map<string, Member>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let partial = false;
    do {
      signal.throwIfAborted();
      const params = new URLSearchParams({ limit: '200' });
      if (cursor) params.set('cursor', cursor);
      const page: MemberPage = await this.api.json<MemberPage>(
        this.prefix + segment(room) + '/members?' + params, signal);
      if (!Array.isArray(page.items)) throw new Error('无法读取本机群成员列表。');
      partial ||= !!page.coverage?.partial;
      for (const row of page.items) {
        // Deleted entries have no username.
        const id = row.username;
        if (!id || row.id && row.id !== id || id === this.self || members.has(id) ||
            id === 'notify@all' || id.endsWith('@chatroom')) continue;
        const name = label(row.roomDisplayName) || label(row.mentionName) || label(row.nickname) || label(row.displayName) || id;
        const nickname = label(row.nickname);
        members.set(id, { id, name, ...(nickname && nickname !== name && { nickname }) });
      }
      cursor = page.nextCursor || undefined;
      if (cursor && (seen.has(cursor) || seen.size >= 49)) throw new Error('群成员列表不完整，请重新加载。');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { items: [...members.values()], partial };
  }

  async verify(room: string, ids: string[], signal: AbortSignal) {
    const { items } = await this.list(room, signal);
    const known = new Set(items.map(p => p.id));
    if (!ids.every(id => known.has(id))) {
      throw new Error('有成员不在本群当前的本机名单中。请重新查看成员编号，不能选择自己或其他群的成员。');
    }
  }
}
