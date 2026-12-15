import { hash } from './outbox.ts';
import type { Message } from './native.ts';

// The complete key is also the existing outbox/source key. Never truncate it on disk.
export const messageKey = (account:string, thread:string, id:string) =>
  hash([account,thread,id]).slice(0,24);

export interface MessageTarget {
  ref:string;
  threadId:string;
  messageId:string;
  serverId:string | null;
  article?:string;
  attachmentHashes?:string[];
  recalled?:boolean;
}

const minLength=8;
export const looksLikeRef = (s:unknown):s is string => typeof s==='string' && /^[a-f0-9]{8,24}$/.test(s);
const stale='消息引用已失效。原消息可能已撤回、聊天已移除或引用不属于本次查询，请重新查阅对应聊天的历史。';
const ambiguous='消息短引用有歧义，请重新查阅历史并使用返回的较长引用。';

// Recent incoming messages remain owned by the session. Looking at history adds
// only a target for this turn, never a new reply source or a red packet claim.
export class MessageRefs {
  private readonly targets=new Map<string,MessageTarget>();
  private readonly conflicts=new Set<string>();

  constructor(private readonly binding:string,private readonly recent:()=>readonly MessageTarget[]) {}

  private *keys() {
    for (const row of this.recent()) yield row.ref;
    for (const row of this.targets.values()) yield row.ref;
  }

  short(full:string) {
    for (let n=minLength;n<full.length;n+=2) {
      const prefix=full.slice(0,n);
      if(this.conflicts.has(prefix)) continue;
      let unique=true;
      for(const key of this.keys()) {
        if(key!==full && key.startsWith(prefix)){
          this.conflicts.add(prefix);
          unique=false;
          break;
        }
      }
      if(unique)return prefix;
    }
    return full;
  }

  expand(value:string) {
    if(!looksLikeRef(value))throw new Error(stale);
    let match:string|undefined;
    for(const key of this.keys()) {
      if(!key.startsWith(value))continue;
      if(match && match!==key){this.conflicts.add(value);throw new Error(ambiguous);}
      match=key;
    }
    if(!match)throw new Error(stale);
    if(this.conflicts.has(value))throw new Error(ambiguous);
    return match;
  }

  private slot(origin:string|undefined,full:string) {return (origin??'')+'/'+full;}

  remember(origin:string|undefined,m:Message,article?:string) {
    const ref=messageKey(this.binding,m.threadId,m.id);
    const slot=this.slot(origin,ref);
    const prior=this.targets.get(slot);
    if(prior && prior.serverId===m.serverId && prior.article===article)return ref;
    if(this.targets.size>=200)this.targets.delete(this.targets.keys().next().value!);
    this.targets.set(slot,{ref,threadId:m.threadId,messageId:m.id,serverId:m.serverId,article});
    return ref;
  }

  // Resolve first across all chats, then check ownership. Never choose a
  // different match merely because the intended one is outside this scope.
  target(value:string,origin?:string,thread?:string,historyOnly=false) {
    const ref=this.expand(value);
    const row=this.targets.get(this.slot(origin,ref)) ??
      (!historyOnly ? this.recent().find(r=>r.ref===ref) : undefined);
    if(!row || row.recalled || (thread!==undefined && thread!==row.threadId))throw new Error(stale);
    return row;
  }

  forget(thread:string,id?:string,server?:string) {
    for(const [key,r] of this.targets){
      if(r.threadId===thread && (id ? r.messageId===id : server && r.serverId===server))this.targets.delete(key);
    }
  }
  hasAttachment(thread:string,digest:string) {
    for(const row of this.targets.values()){
      if(row.threadId===thread && row.attachmentHashes?.includes(digest))return true;
    }
    return false;
  }

  endTurn() {this.targets.clear();}
}
