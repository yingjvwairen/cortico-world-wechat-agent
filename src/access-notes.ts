import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PolicyState, Rule, LimitedGrant } from './call-policy.ts';

interface Peer { id: string; name: string; kind: string }
interface Receipt { digest: string; id: string; since: number; by: string }
interface Entry { subject: string; file: string; receipts: Receipt[] }
export type StoredPolicy = Omit<PolicyState, 'version' | 'rules'> & { version: 3; notes: Entry[] };
const begin = '<!-- coo:access -->';
const end = '<!-- /coo:access -->';
const flags = ['语音通话','视频通话','电脑操作','支付','管理员'];
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const keyOf = (...p: string[]) => hash(JSON.stringify(p)).slice(0,24);
const empty = (id: string): Rule => ({id,voice:false,video:false});

function cleanName(s: string) {
  return s.normalize('NFKC').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0,28).replace(/[\uD800-\uDBFF]$/u,'') || '未命名';
}

function linesFor(r: Rule) {
  const lines: string[] = [];
  if (r.voice) lines.push(flags[0]);
  if (r.video) lines.push(flags[1]);
  if (r.computerSince) lines.push(flags[2]);
  if (r.paymentGrant) lines.push(flags[3]);
  if (r.adminGrant) lines.push(flags[4]);
  for (const g of r.scopes ?? []) lines.push('约定' + (g.expires ? '['+new Date(g.expires).toISOString()+']' : '') + '：' + g.text);
  return lines;
}

function parse(text: string) {
  const left = text.indexOf(begin), right = text.indexOf(end);
  if (left < 0 || right < left || text.lastIndexOf(begin) !== left || text.lastIndexOf(end) !== right) {
    throw new Error('授权段缺失或重复，请在笔记里保留一对授权标记。');
  }
  const lines = text.slice(left+begin.length, right).split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
    .map(s=>s.replace(/^[-*]\s+/u,'').trim());
  if (lines.length > 64 || new Set(lines).size !== lines.length) throw new Error('授权条目重复或超过 64 条。');
  for (const line of lines) {
    if (!line || line.length > 640 || /[<>\p{Cc}\p{Cf}]/u.test(line)) throw new Error('请每行写一条授权，避免使用控制符和尖括号。');
    const until = /^约定\[([^\]]+)\][：:]/u.exec(line);
    if (line.startsWith('约定[') && (!until || !Number.isFinite(Date.parse(until[1])))) throw new Error('约定的截止时间无法识别。');
  }
  if (lines.includes('支付') && !lines.includes('电脑操作')) throw new Error('单独启用支付需先授权电脑操作。');
  return lines;
}

function section(lines: string[]) {
  return [begin,...lines.map(s=>'- '+s),end].join('\n');
}

// The text belongs to the normal memory workspace. Only fingerprints, provenance and
// activation times live in the account checkpoint, out of reach of the memory tools.
export class AccessNotes {
  private readonly entries = new Map<string,Entry>();
  private readonly cache = new Map<string,{ stamp:string; text:string; lines:string[] }>();
  private readonly root: string;
  constructor(workspace: string, private readonly binding: string, saved?: StoredPolicy, private readonly onRevoke?:()=>void) {
    this.root = resolve(workspace);
    for (const e of saved?.notes ?? []) this.entries.set(e.subject,e);
  }

  private subject(p: Peer) { return keyOf(this.binding,p.kind,p.id); }
  private folder(p: Peer) { return p.kind==='group'?'groups':'people'; }
  private initial(p: Peer) {
    const subject=this.subject(p);
    return {subject, file:'partner/'+this.folder(p)+'/'+cleanName(p.name)+'--'+subject+'.md',receipts:[]} as Entry;
  }
  path(p: Peer) { return this.entries.get(this.subject(p))?.file; }

  private file(e: Entry) {
    if (!/^partner\/(?:people|groups)\/[\p{L}\p{N}_-]+--[a-f0-9]{24}\.md$/u.test(e.file) ||
        !e.file.endsWith('--'+e.subject+'.md')) throw new Error('记忆路径无效。');
    const [folder, sub] = e.file.split('/');
    for (const dir of [this.root, join(this.root,folder),join(this.root,folder,sub)]) {
      let stat=lstatSync(dir,{throwIfNoEntry:false});
      if (!stat) {
        mkdirSync(dir,{recursive:true});
        stat=lstatSync(dir);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('记忆目录不能使用链接。');
    }
    const file=join(this.root,e.file);
    const stat=lstatSync(file,{throwIfNoEntry:false,bigint:true});
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1n || stat.size>2097152n)) {
      throw new Error('笔记必须是工作区内的普通文件，最大 2 MiB。');
    }
    return {file,stamp:stat && [stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/')};
  }

  private load(e: Entry) {
    const {file,stamp}=this.file(e);
    if (!stamp) throw new Error('找不到原笔记，请在原位置恢复。');
    const cache=this.cache.get(e.subject);
    if (cache?.stamp===stamp) return cache;
    const text=readFileSync(file,'utf8');
    const data={stamp,text,lines:parse(text)};
    this.cache.set(e.subject,data);
    return data;
  }

  private write(e: Entry, text: string, previous?: string) {
    parse(text);
    const {file,stamp}=this.file(e);
    if (stamp!==previous) throw new Error('笔记已变化，请重新读取。');
    if (!stamp) writeFileSync(file,text,{flag:'wx',mode:0o600,flush:true});
    else {
      const tmp=file+'.'+randomUUID()+'.tmp';
      try {
        writeFileSync(tmp,text,{flag:'wx',mode:0o600,flush:true});
        if (this.file(e).stamp!==stamp) throw new Error('笔记已变化，请重新读取。');
        renameSync(tmp,file);
      } finally { if (lstatSync(tmp,{throwIfNoEntry:false})) unlinkSync(tmp); }
    }
    this.cache.delete(e.subject);
  }

  private signing(e:Entry, lines:string[], by:string, previous=e.receipts) {
    return lines.map(line=>{
      const digest=hash(e.subject+'\n'+line);
      return previous.find(r=>r.digest===digest) ?? {digest,since:Date.now(),id:randomUUID(),by};
    });
  }

  private replace(e:Entry, data:{text:string;stamp:string}, lines:string[]) {
    const next=data.text.slice(0,data.text.indexOf(begin))+section(lines)+data.text.slice(data.text.indexOf(end)+end.length);
    this.write(e,next,data.stamp);
  }

  // Never import a previously detached file as a new grant. Its text remains a draft.
  attach(contacts:Peer[], initial:Rule[] = []) {
    const keep = new Set(contacts.map(p=>this.subject(p)));
    for (const key of this.entries.keys()) if (!keep.has(key)) {
      const detached=this.entries.get(key)!;
      try {
        if (this.file(detached).stamp) {
          const data=this.load(detached);
          if (data.lines.length) this.replace(detached,data,[]);
        }
      } catch {
        // Removing trust cannot depend on being able to rewrite an unavailable note.
        // On re-attachment there are no receipts and the old text is only a draft.
      }
      this.entries.delete(key);
      this.cache.delete(key);
    }
    for (const p of contacts) {
      const e=this.initial(p);
      if (this.entries.has(e.subject)) continue;
      const r=initial.find(x=>x.id===p.id) ?? empty(p.id);
      const lines=linesFor(r);
      if (!this.file(e).stamp) {
        const text='# '+cleanName(p.name)+'\n\n## 授权与偏好\n\n'+section(lines)+'\n';
        this.write(e,text);
        e.receipts=this.signing(e,lines,'迁移');
      } else if (lines.length) {
        const data=this.load(e);
        // Recovery after a write interrupted before the checkpoint rename.
        const merged=[...new Set([...lines,...data.lines])];
        if (merged.length!==data.lines.length) this.replace(e,data,merged);
        e.receipts=this.signing(e,lines,'迁移');
      }
      this.entries.set(e.subject,e);
    }
  }

  private inspect(p:Peer) {
    const rule=empty(p.id);
    const e=this.entries.get(this.subject(p));
    if (!e) return {rule};
    try {
      const data=this.load(e);
      const active: Receipt[]=[];
      for (const line of data.lines) {
        const proof=e.receipts.find(r=>r.digest===hash(e.subject+'\n'+line));
        if (!proof) continue;
        active.push(proof);
        const grant={id:proof.id,since:proof.since};
        if (line==='语音通话') rule.voice=true;
        else if (line==='视频通话') rule.video=true;
        else if (line==='电脑操作') rule.computerSince=proof.since;
        else if (line==='支付') rule.paymentGrant=grant;
        else if (line==='管理员' && p.kind==='direct') rule.adminGrant=grant;
        else if (line!=='管理员') {
          const match=/^约定(?:\[([^\]]+)\])?[：:](.*)$/u.exec(line);
          const expires=match?.[1]?Date.parse(match[1]):undefined;
          const scope:LimitedGrant={...grant,text:match?.[2] ?? line,expires,by:proof.by};
          (rule.scopes??=[]).push(scope);
        }
      }
      if (!rule.computerSince) delete rule.paymentGrant;
      if (active.length!==e.receipts.length) {
        // An observed removal is a revocation. A later Git restore must not silently undo it.
        e.receipts=active;
        this.onRevoke?.();
      }
      const dirty=active.length!==data.lines.length;
      return {rule, draft:dirty ? {id:p.id, file:e.file, text:data.lines.join('\n'), digest:hash(data.text)} : undefined};
    } catch (error) {
      return {rule:empty(p.id),draft:{id:p.id,file:e.file,error:error instanceof Error && /^[\u4e00-\u9fff]/u.test(error.message) ? error.message : '无法读取笔记。'}};
    }
  }

  drafts(contacts: Peer[]) {return contacts.flatMap(p=>this.inspect(p).draft ?? []);}
  view(state:PolicyState, contacts: Peer[]):PolicyState {
    return {...state,rules:contacts.map(p=>this.inspect(p).rule)};
  }

  confirm(p:Peer,digest:unknown) {
    const e=this.entries.get(this.subject(p));
    if (!e) throw new Error('聊天范围已更改。');
    const data=this.load(e);
    if (digest!==hash(data.text)) throw new Error('笔记已变化，请刷新后确认。');
    if (p.kind!=='direct' && data.lines.includes('管理员')) throw new Error('群聊不能成为管理员。');
    // The local user explicitly accepts the visible new block, invalidating old requests.
    const canonical=data.lines.map(line=>flags.includes(line) || /^约定(?:\[[^\]]+\])?[：:]/u.test(line) ? line : '约定：'+line);
    if (canonical.some((line,i)=>line!==data.lines[i])) this.replace(e,data,canonical);
    e.receipts=this.signing(e,canonical,'本机',[]);
  }

  update(contacts:Peer[],before:Rule[],after:Rule[],by:string) {
    for (const p of contacts) {
      const prev=linesFor(before.find(r=>r.id===p.id) ?? empty(p.id));
      const next=linesFor(after.find(r=>r.id===p.id) ?? empty(p.id));
      if (JSON.stringify(prev)===JSON.stringify(next)) continue;
      const e=this.entries.get(this.subject(p));
      if (!e || this.inspect(p).draft) throw new Error('笔记有未确认的手动改动，请先在本机核对。');
      this.replace(e,this.load(e),next);
      e.receipts=this.signing(e,next,by);
    }
  }

  rule(peer:Peer) { return this.inspect(peer).rule; }

  transaction(commit:()=>void) {
    const saved=Array.from(this.entries.values(), e=>({...e}));
    try { commit(); }
    catch (error) {
      // A partial write is an unconfirmed draft. Never grant authority on a failed checkpoint.
      this.cache.clear();
      this.entries.clear();
      for (const e of saved) this.entries.set(e.subject,e);
      throw error;
    }
  }

  checkpoint(state:PolicyState):StoredPolicy {
    const {rules, ...rest}=state;
    return {...rest,version:3,notes:[...this.entries.values()]};
  }
}
