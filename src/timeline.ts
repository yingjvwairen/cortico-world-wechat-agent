import { randomUUID } from 'node:crypto';
import { NativeClient, NativeError, segment, type Message, type Thread } from './native.ts';

type Peer = { id: string; kind: string; name: string };
type Page = { items: Message[]; nextCursor?: string | null; coverage?: {partial?:boolean} };
type Anchor = { thread: string; message: string };
type Bookmark = { thread: string; search: string; next: string; until: number };
const labels: Record<number, string> = {
  3: '图片', 34: '语音', 42: '名片', 43: '视频', 47: '表情', 48: '位置', 49: '分享',
  50: '通话', 62: '视频', 10000: '系统消息', 10002: '系统消息',
};

function clean(value?: string | null, limit=160) {
  if (!value || /^\s*(?:<\?xml|<(?:msg|appmsg|sysmsg|voicemsg|emoji|videomsg)(?:\s|>))/i.test(value)) return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,'')
    .trim().slice(0,limit).replace(/[\uD800-\uDBFF]$/, '');
}

function label(type:number, subtype?:number, summary?:Message['summary']) {
  if (summary?.kind === 'red_packet') return '微信红包';
  if (summary?.kind === 'split_bill') return '群收款';
  if (summary?.kind === 'transfer') return '微信转账';
  if (summary?.kind === 'file' || (type===49 && subtype===6)) return '文件';
  if (type===49 && subtype===5) return '链接';
  if (type===49 && subtype===57) return '';
  return labels[type] ?? (type===1 ? '' : '消息');
}

function summary(m: Message) {
  if (m.recall) return { kind:'', text:'消息已撤回', system:true };
  const s=m.summary;
  const system = m.type===10000 || m.type===10002 || s?.kind==='pat';
  const kind=system || m.quote ? '' : m.link ? '链接' : label(m.type,m.appMessageType,s);
  const raw=m.link?.title || s?.displayText || s?.title || s?.greeting || m.body;
  const text=clean(raw, 32000);
  return { kind, system, text: text || (kind ? '' : '暂无可显示内容'),
    truncated: !!raw && raw.trim().length>32000 && !!text,
    quote: m.quote?.embeddedText ? clean(m.quote.embeddedText, 300) : undefined,
    quotedName: clean(m.quote?.senderName,60),
    description: clean(m.link?.description,240) };
}

async function pool<T,R>(items:T[], count:number, fn:(item:T)=>Promise<R>) {
  let index=0;
  const result:R[]=[];
  await Promise.all(Array.from({length:Math.min(count,items.length)}, async()=>{
    while(index<items.length) {
      const i=index++;
      result[i]=await fn(items[i]);
    }
  }));
  return result;
}

// Local panel only. No tool calls, event delivery, read-state changes or attachment downloads.
export class Timeline {
  private readonly bookmarks=new Map<string,Bookmark>();
  private readonly members=new Map<string,{name:string; until:number}>();
  private readonly prefix:string;
  private readonly revisions = new Map<string, number>();
  private revision = 0;
  constructor(private readonly api:NativeClient, private readonly account:string,
    private readonly peers:()=>Peer[], private readonly signal:AbortSignal) {
    this.prefix='/accounts/'+segment(account);
  }

  // A version signals that this chat needs a fresh read, not that a message arrived.
  get versions() {
    return Object.fromEntries(this.peers().map(p => [p.id, this.revisions.get(p.id) ?? 0]));
  }
  changed(thread: string) { this.revisions.set(thread, ++this.revision); }
  reset(threads: readonly string[]) {
    this.bookmarks.clear();
    this.members.clear();
    this.revisions.clear();
    for (const thread of threads) this.changed(thread);
  }

  private assertPeer(p:Peer) {
    this.signal.throwIfAborted();
    if(!this.peers().includes(p)) throw new Error('会话范围已变化，请刷新后重试。');
  }

  private async member(peer:Peer, id:string) {
    const key=JSON.stringify([peer.id,id]);
    const cached=this.members.get(key);
    if(cached && cached.until>Date.now()) return cached.name;
    const fallback=this.peers().find(p=>p.kind==='direct' && p.id===id)?.name || '群成员';
    try {
      const url=this.prefix+'/groups/'+segment(peer.id)+'/members/'+segment(id);
      const info=await this.api.json<{ groupId?:string; username?:string; member?:{
        nickname?:string; roomDisplayName?:string;displayName?:string } }>(url,AbortSignal.any([this.signal,AbortSignal.timeout(1200)]));
      this.assertPeer(peer);
      if((info.groupId && info.groupId!==peer.id) || (info.username && info.username!==id)) return fallback;
      const m=info.member;
      const name=clean(m?.roomDisplayName || m?.displayName || m?.nickname || fallback,64);
      if(this.members.size>=300) this.members.delete(this.members.keys().next().value!);
      this.members.set(key,{name,until:Date.now()+300000});
      return name;
    } catch {return fallback;}
  }

  async conversations(threads?: unknown) {
    if (threads !== undefined && (!Array.isArray(threads) || !threads.every(id=>typeof id==='string'))) {
      throw new Error('请指定要更新的会话。');
    }
    const only = Array.isArray(threads) ? new Set(threads) : undefined;
    const peers=this.peers().filter(p=>!only || only.has(p.id));
    const rows=await pool(peers,5,async p=>{
      this.assertPeer(p);
      const base={id:p.id,name:p.name,kind:p.kind};
      try {
        const t=await this.api.json<Thread & {lastMessage?:{
          id:string; createdAt?:string; type:number; direction:string; senderName?:string;
          summary?:Message['summary']; text?:string } }>(this.prefix+'/threads/'+segment(p.id),
          AbortSignal.any([this.signal,AbortSignal.timeout(3000)]));
        this.assertPeer(p);
        if(t.accountId!==this.account || t.id!==p.id) throw new Error('会话不匹配');
        const last=t.lastMessage;
        const sender=last?.direction==='outgoing'?'我':p.kind==='group'?clean(last?.senderName,32):'';
        const media=last && label(last.type,undefined,last.summary);
        const preview=last && (clean(last.text,128).replace(/\s+/g,' ') || (media?'['+media+']':''));
        return {...base,preview:preview ? (sender?sender+'：':'')+preview : '',
          lastId:last?.id, time:Date.parse(last?.createdAt || '') || 0};
      } catch(e) {
        return {...base,preview:'',time:0,lastId:undefined,unavailable:!(e instanceof NativeError && e.statusCode===404)};
      }
    });
    for(const p of peers) this.assertPeer(p);
    return rows.sort((a,b)=>b.time-a.time);
  }

  private cursor(thread:string,search:string,next?:string|null) {
    if(!next) return null;
    for(const [id,b] of this.bookmarks) if(b.until<=Date.now()) this.bookmarks.delete(id);
    if(this.bookmarks.size>=80)this.bookmarks.delete(this.bookmarks.keys().next().value!);
    const key=randomUUID();
    this.bookmarks.set(key,{thread,search,next,until:Date.now()+1800000});
    return key;
  }

  async history(thread:unknown, filter:unknown='', cursor:unknown=null, anchor?:Anchor) {
    const peer=this.peers().find(p=>p.id===thread);
    if(!peer || typeof filter!=='string' || Buffer.byteLength(filter)>256) throw new Error('请选择已接入的会话，搜索词请控制在 256 字节内。');
    this.assertPeer(peer);
    const search=filter.trim();
    const bookmark=typeof cursor==='string' && this.bookmarks.get(cursor);
    if(cursor!=null && (!bookmark || bookmark.thread!==thread || bookmark.search!==search || bookmark.until<=Date.now())) {
      throw new Error('翻页位置已失效，请刷新记录。');
    }
    if(anchor && (anchor.thread!==peer.id || search || bookmark)) throw new Error('待核对的消息与当前会话不一致。');
    let next=bookmark?bookmark.next:undefined;
    let items:Message[]=[];
    let newer:Message[]=[];
    let partial=false;
    let hit=false;
    const seen=new Set<string>();
    // A targeted receipt lookup reads pages until its exact incoming ID appears, never matches by text.
    for(let page=0;page<(anchor?25:1);page++) {
      this.assertPeer(peer);
      const q=new URLSearchParams({limit:'36'});
      if(search)q.set('search',search);
      if(next)q.set('cursor',next);
      let data:Page;
      try{
        data=await this.api.json<Page>(this.prefix+'/threads/'+segment(peer.id)+'/messages?'+q,this.signal);
      }catch(e){
        if (e instanceof NativeError && e.statusCode===404 && !next) return {items:[],next:null,partial:false,missingAnchor:!!anchor};
        throw e;
      }
      this.assertPeer(peer);
      if(!Array.isArray(data.items)) throw new Error('本机消息记录暂不可用。');
      partial ||= !!data.coverage?.partial;
      items=data.items.filter(m=>m.id && m.accountId===this.account && m.threadId===peer.id);
      next=data.nextCursor || undefined;
      if(next && (seen.has(next) || next===(bookmark && bookmark.next))) throw new Error('微信返回了重复的翻页位置，请刷新记录。');
      if(next)seen.add(next);
      if(!anchor || (hit=items.some(m=>m.id===anchor.message)) || !next) break;
      newer=items.slice(-6);
    }
    if(anchor && !hit) return {items:[],next:null,partial,missingAnchor:true};
    // Keep the replies immediately after a question even when it is on a page boundary.
    if (anchor && newer.length) items=[...newer,...items];
    const senders=peer.kind==='group' ? [...new Set(items.flatMap(m=>
      m.senderId && m.direction==='incoming' && !m.recall && m.type!==10000 ? [m.senderId] : []))] : [];
    const names=new Map(await pool(senders,6,async s=>[s,await this.member(peer,s)] as const));
    this.assertPeer(peer);
    const messages=items.reverse().map(m=>{
      const preview=summary(m);
      return {id:m.id, time:Date.parse(m.createdAt || '') || 0, own:m.direction==='outgoing',
        sender:preview.system?'':m.direction==='outgoing'?'我':peer.kind==='direct'?peer.name:names.get(m.senderId || '') || '群成员',
        ...preview};
    });
    return { items:messages, next:this.cursor(peer.id,search,next),partial,anchor:anchor?.message };
  }
}
