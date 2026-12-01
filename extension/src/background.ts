import type {ExternalRecord, Contributions, JobRecord, TimedHumanMessagePreview} from './types.ts';
type Change = [string, 'put' | 'delete', any];

import {inferStatus, isChatMessage, isCompetitionCard, isCompetitionSummary, isWithdrawn, mergeAutoContribution, mergeJob, validStatus} from './core.ts';
import {registerBuildReload} from './build-reload.ts';
import {normalizeStatus} from './status.ts';
import {syncInterval, syncIntervalSeconds, validSyncInterval} from './sync-interval.ts';
import {validActivityWindow, withinActivityWindow} from './activity-window.ts';
import {readBackup} from './backup.ts';
import {isCompanyJobsPath} from './company-jobs.ts';
import {bossOrigin, jobLink, jobSource, jobURL, mockOrigins, pageSource, siteOrigin, sourceGroup, zhaopinAccountOrigin, zhaopinChat, zhaopinPage} from './sites.ts';
import type {JobSource} from './sites.ts';
const DB_NAME='boss-local-helper', DB_VERSION=3, STATUS_SCHEMA=7;
const stores=['companies','jobs','conversations','messages','events','meta'];
const dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    for (const name of stores) {
      const store = request.result.objectStoreNames.contains(name)
        ? request.transaction!.objectStore(name) : request.result.createObjectStore(name, {keyPath: 'id'});
      if (name !== 'meta' && !store.indexNames.contains('account')) store.createIndex('account', 'account');
      if ((name === 'messages' || name === 'jobs') && !store.indexNames.contains('conversationId')) store.createIndex('conversationId', 'conversationId');
      if (name === 'jobs' && !store.indexNames.contains('conversationIds')) store.createIndex('conversationIds', 'conversationIds', {multiEntry: true});
    }
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
function readResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function accountRows(store: string, account: string): Promise<ExternalRecord[]> {
  if (!account) return [];
  const db = await dbPromise;
  return readResult(db.transaction(store).objectStore(store).index('account').getAll(account));
}
function op(store: string, method: 'get', value: IDBValidKey): Promise<ExternalRecord | undefined>;
function op(store: string, method: 'put' | 'delete', value: any): Promise<unknown>;
async function op(store: string, method: 'get' | 'put' | 'delete', value: any) {const db=await dbPromise;return new Promise((resolve,reject)=>{const writing=method==='put'||method==='delete';const tx=db.transaction(store,writing?'readwrite':'readonly');let result: unknown;const req=tx.objectStore(store)[method](value);req.onsuccess=()=>{result=req.result;};tx.oncomplete=()=>{if(writing&&affectsDashboard(store,value))notifyDashboard();resolve(result);};tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('数据库写入中断'));});}
async function conversationMessages(id: string): Promise<ExternalRecord[]>{const db=await dbPromise;return readResult(db.transaction('messages').objectStore('messages').index('conversationId').getAll(id));}
async function commit(changes: Change[]){if(!changes.length)return;const db=await dbPromise;return new Promise<void>((resolve,reject)=>{const tx=db.transaction([...new Set(changes.map(([store])=>store))],'readwrite');try{for(const [store,method,value] of changes)tx.objectStore(store)[method](value);}catch(error: any){tx.abort();reject(error);return;}tx.oncomplete=()=>{if(changes.some(([store,,value])=>affectsDashboard(store,value)))notifyDashboard();resolve();};tx.onerror=()=>reject(tx.error||new Error('数据库写入失败'));tx.onabort=()=>reject(tx.error||new Error('数据库写入中断'));});}
function affectsDashboard(store: string,value: ExternalRecord){
  return store!=='meta'||value?.id==='accounts'||value?.id==='activeAccount'||/:(sync|syncIntervalSeconds|accountName)$/.test(value?.id);
}
let dashboardNotification: ReturnType<typeof setTimeout> | undefined;
function notifyDashboard(){
  if(dashboardNotification!==undefined)return;
  dashboardNotification=setTimeout(()=>{
    dashboardNotification=undefined;
    chrome.runtime.sendMessage?.({type:'DASHBOARD_CHANGED'})?.catch(()=>{});
  },120);
}
let queue: Promise<unknown>=Promise.resolve();
function serialize<Result>(fn: () => Result | Promise<Result>){const run=queue.then(fn);queue=run.catch(()=>{});return run;}
const key=(a: string,id: string)=>`${a}:${id}`;
const earliest=(...values: unknown[])=>values.reduce<number>((min,value)=>typeof value==='number'&&Number.isFinite(value)&&value>0&&(!min||value<min)?value:min,0);
const companyKey=(account: string,name: string)=>key(account,'company:'+name.normalize('NFKC').trim().toLowerCase());
const validJobId=(account: string,id: unknown)=>typeof id==='string'&&id.length<=200&&id.startsWith(key(account,'job:'))&&!!id.slice(key(account,'job:').length).trim();
async function getCompany(account: string,id: string,read=(companyId: string)=>op('companies','get',companyId)) {
  const visited=new Set<string>();
  while(typeof id==='string'&&id.startsWith(key(account,'company:'))&&!visited.has(id)){
    visited.add(id);
    const company=await read(id);
    if(!company||company.account!==account)return undefined;
    if(!company.mergedInto)return company;
    id=company.mergedInto;
  }
}
async function resolveZhaopinCompanies(account: string, rows: ExternalRecord[]) {
  const candidates=rows.filter(row=>typeof row.companyName==='string'&&row.companyName.trim()&&row.companyName.length<=180&&/^\d{1,20}$/.test(row.zhaopinCompanyId||''));
  if(!candidates.length)return;
  const companies=await accountRows('companies',account);
  const byId=new Map(companies.map(company=>[company.id,company]));
  const bySiteId=new Map(companies.filter(company=>company.zhaopinCompanyId).map(company=>[company.zhaopinCompanyId,company]));
  for(const row of candidates){
    const siteId=row.zhaopinCompanyId;
    const previous=bySiteId.get(siteId);
    const suppliedName=row.companyName.trim();
    const name=previous?.zhaopinFullName&&!row.zhaopinFullName?previous.name||suppliedName:suppliedName;
    const id=previous&&!row.zhaopinFullName?previous.id:companyKey(account,name);
    const current=byId.get(id);
    const target=current?.mergedInto?undefined:current;
    const alternate=byId.get(companyKey(account,suppliedName));
    const alias=alternate&&alternate.id!==id&&!alternate.mergedInto&&(!alternate.zhaopinCompanyId||alternate.zhaopinCompanyId===siteId)?alternate:undefined;
    const moved=previous&&previous.id!==id?previous:alias;
    const fullName=row.zhaopinFullName===true||previous?.zhaopinFullName===true;
    row.companyName=target?.name||name;
    if(!moved&&target&&target.zhaopinCompanyId===siteId&&target.zhaopinFullName===fullName)continue;
    const next: ExternalRecord={...moved,...target,id,account,name:row.companyName,zhaopinCompanyId:siteId,zhaopinFullName:fullName};
    if(moved){
      if(moved.deleted||target?.deleted)Object.assign(next,{deleted:true,deletedAt:Math.max(moved.deletedAt||0,target?.deletedAt||0)});
      else{
        const movedFavorites=companyFavorites(moved),targetFavorites=companyFavorites(target);
        next.favoriteBySource={boss:!!(movedFavorites.boss||targetFavorites.boss),zhaopin:!!(movedFavorites.zhaopin||targetFavorites.zhaopin)};
        next.favorite=Object.values(next.favoriteBySource).some(Boolean);
        if(!target?.note&&moved.note)next.note=moved.note;
        const conflicts=[...(target?.noteConflicts||[]),...(moved.noteConflicts||[]),...(moved.note?[{text:moved.note,sourceId:moved.id}]:[])];
        next.noteConflicts=[...new Map(conflicts.filter(entry=>entry.text!==next.note).map(entry=>[entry.text,entry])).values()];
      }
    }
    const changes: Change[]=[['companies','put',next]];
    if(moved){
      const [jobs,conversations]=await Promise.all([accountRows('jobs',account),accountRows('conversations',account)]);
      const relatedJobs=jobs.filter(job=>job.companyId===moved.id||job.companyId===id);
      if(next.deleted)changes.push(...await deleteJobs(account,relatedJobs.filter(job=>!job.deleted),id,moved.id));
      for(const job of relatedJobs.filter(job=>job.companyId===moved.id&&(!next.deleted||job.deleted)))changes.push(['jobs','put',{...job,companyId:id}]);
      if(!next.deleted)for(const conversation of conversations.filter(item=>item.companyId===moved.id))changes.push(['conversations','put',{...conversation,companyId:id}]);
      const redirect={id:moved.id,account,name:moved.name,mergedInto:id};
      for(const old of byId.values())if(old.mergedInto===moved.id){
        const updated={...old,mergedInto:id};
        changes.push(['companies','put',updated]);
        byId.set(old.id,updated);
      }
      changes.push(['companies','put',redirect]);
      byId.set(moved.id,redirect);
    }
    await commit(changes);
    byId.set(id,next);
    bySiteId.set(siteId,next);
  }
}
async function deleteJobs(account: string,jobs: ExternalRecord[],companyId?: string,previousCompanyId?: string): Promise<Change[]> {
  const ids=new Set(jobs.map(job=>job.id));
  const tokens=new Set(jobs.map(job=>job.id.slice(key(account,'job:').length)));
  const [conversations,events]=await Promise.all([accountRows('conversations',account),accountRows('events',account)]);
  const changes: Change[]=jobs.map(job=>['jobs','put',{id:job.id,account,deleted:true,autoSchemaVersion:STATUS_SCHEMA,deletedAt:Date.now(),...(companyId?{companyId}:{})}]);
  for(const conversation of conversations){
    if(conversation.account!==account)continue;
    const clearCompany=!!companyId&&(conversation.companyId===companyId||!!previousCompanyId&&conversation.companyId===previousCompanyId);
    const clearJob=tokens.has(conversation.jobId);
    if(clearCompany||clearJob)changes.push(['conversations','put',{...conversation,...(clearCompany?{companyId:''}:{}),...(clearJob?{jobId:'',jobTitle:''}:{})}]);
  }
  for(const event of events)if(event.account===account&&ids.has(event.jobId))changes.push(['events','delete',event.id]);
  return changes;
}
function validateNote(note: unknown){if(typeof note!=='string'||note.length>10000)throw new Error('备注需为不超过 10000 字的文本');}
async function noteCompany(account: string,id: string,name?: string): Promise<ExternalRecord>{
  if(typeof id!=='string'||!id.startsWith(key(account,'company:')))throw new Error('无效公司 ID');
  if(name!==undefined&&(typeof name!=='string'||!name.normalize('NFKC').trim()||name.length>180))throw new Error('无效公司名称');
  const existing=await getCompany(account,id);
  if(existing){if(existing.account!==account||existing.deleted)throw new Error('找不到当前账号的公司');return existing;}
  if(name===undefined||id!==companyKey(account,name))throw new Error('公司 ID 与名称不匹配');
  return {id,account,name:name.trim()};
}
async function saveJob(message: ExternalRecord,origin?: string | null){
  if(typeof message.account!=='string'||!message.account)throw new Error('请选择账号');
  const account=await resolveAccount(message.account);
  if(!validJobId(account,message.jobId))throw new Error('无效 JD ID');
  const hasStatus=Object.hasOwn(message,'status'),hasNote=Object.hasOwn(message,'note');
  if(!hasStatus&&!hasNote)throw new Error('请提供状态或备注');
  if(hasNote)validateNote(message.note);
  const hasExpectedNote=Object.hasOwn(message,'expectedNote'),hasExpectedStatus=Object.hasOwn(message,'expectedManualStatus');
  if(hasExpectedNote)validateNote(message.expectedNote);
  if(hasExpectedStatus&&message.expectedManualStatus!==null&&(typeof message.expectedManualStatus!=='string'||!validStatus(message.expectedManualStatus)))throw new Error('无效的预期人工状态');
  if(hasStatus&&(typeof message.status!=='string'||message.status!=='auto'&&!validStatus(message.status)))throw new Error('无效状态');
  await ensureStatusSchema(account);
  let job=await op('jobs','get',message.jobId),company;
  if(job&&job.account!==account)throw new Error('找不到当前账号的 JD');
  if(job?.deleted)throw new Error('该职位已删除，不能继续修改');
  if(hasExpectedNote&&(job?.note??'')!==message.expectedNote)throw new Error('备注冲突：内容已更改，请刷新后重试');
  if(hasExpectedStatus&&(job?.manualStatus??null)!==message.expectedManualStatus)throw new Error('状态冲突：人工状态已更改，请刷新后重试');
  if(!job){
    const context=message.context;
    if(!context||typeof context!=='object'||Array.isArray(context)||typeof context.title!=='string'||!context.title.trim()||context.title.length>200)throw new Error('缺少有效的职位上下文');
    company=await noteCompany(account,context.companyId,context.companyName);
    const jobSite=origin||(await accountSource(account)==='mock'?mockOrigins[0]:bossOrigin);
    const token=message.jobId.slice(key(account,'job:').length);
    job={id:message.jobId,account,companyId:company.id,title:context.title.trim(),url:jobLink(token,jobSite),source:jobSource(token),autoContributions:{},autoSchemaVersion:STATUS_SCHEMA,autoStatus:'unknown',autoLabel:'未知',status:'unknown',manual:false,manualStatus:null,conversationIds:[],firstConversationAt:0};
    if(origin)observeJobClosure(job,context.jobClosed);
  }
  const next: ExternalRecord={...job,updatedAt:Date.now()};
  if(origin&&message.context?.preview===true)next.tracked=true;
  if(hasNote)next.note=message.note;
  if(hasStatus){next.manualStatus=message.status==='auto'?null:message.status;next.manual=!!next.manualStatus;next.status=next.manualStatus||next.autoStatus||'unknown';}
  const changes: Change[]=[['jobs','put',next]];
  if(company)changes.unshift(['companies','put',company]);
  if(hasStatus&&(job?.manualStatus??null)!==next.manualStatus)changes.push(['events','put',{id:key(account,crypto.randomUUID()),account,jobId:next.id,status:next.status,source:'manual',evidence:message.status==='auto'?'恢复自动状态':'用户修订',time:next.updatedAt}]);
  await commit(changes);
  return {ok:true};
}
async function meta(id: string,fallback: unknown){return (await op('meta','get',id))?.value??fallback;}
async function setMeta(id: string,value: unknown){await op('meta','put',{id,value});}
async function currentAccount(){return meta('activeAccount',null);}
async function accountSource(account: string,expected?: string | null){
  let group=await meta(key(account,'sourceGroup'),null);
  if(!group){
    const groups=new Set((await accountRows('jobs',account)).filter(j=>jobURL(j.url)).map(j=>sourceGroup(j.url)));
    if(groups.size!==1)throw new Error('无法确定历史账号来源，请重新识别账号');
    group=[...groups][0];
    if(expected&&group!==expected)throw new Error('账号与页面来源不匹配');
    await setMeta(key(account,'sourceGroup'),group);
  }
  if(!['real','mock'].includes(group)||expected&&group!==expected)throw new Error('账号与页面来源不匹配');
  return group;
}
async function registerAccount(account: string,group: string,displayName: unknown,changes: Change[]=[]){
  const accounts=await meta('accounts',[]),active=await currentAccount();
  let known=accounts.includes(account)||active===account;
  if(!known){
    const db=await dbPromise;
    for(const store of stores.filter(s=>s!=='meta')){
      if(await readResult(db.transaction(store).objectStore(store).index('account').getKey(account))!==undefined){known=true;break;}
    }
  }
  if(known)await accountSource(account,group);
  else changes.push(['meta','put',{id:key(account,'sourceGroup'),value:group}]);
  if(active&&!accounts.includes(active)||!accounts.includes(account))changes.push(['meta','put',{id:'accounts',value:[...new Set([...accounts,...(active?[active]:[]),account])]}]);
  if(!active)changes.push(['meta','put',{id:'activeAccount',value:account}]);
  const name=typeof displayName==='string'?displayName.trim().slice(0,120):'';
  const nameKey=key(account,'accountName');
  if(name&&name!==await meta(nameKey,''))changes.push(['meta','put',{id:nameKey,value:name}]);
  await commit(changes);
}

const identityKey=(group: string, source: JobSource, id: string)=>'identity:'+group+':'+source+':'+id;
async function platformAccounts(account: string): Promise<Partial<Record<JobSource,string>>> {
  return meta(key(account,'platformAccounts'),{boss:account});
}
async function registerPlatformAccount(id: string, group: string, source: JobSource, name: unknown) {
  const binding=identityKey(group,source,id);
  let account: string | null=await meta(binding,null);
  if(account){await registerAccount(account,group,source==='boss'||!(await platformAccounts(account)).boss?name:undefined);return account;}
  const accounts: string[]=await meta('accounts',[]);
  if(accounts.includes(id)){
    const identities=await platformAccounts(id);
    if(identities[source]&&identities[source]!==id)throw new Error('平台账号与现有工作台不匹配');
    account=id;
  }else{
    const matching: string[]=[];
    for(const candidate of accounts)if(await accountSource(candidate).catch(()=>null)===group)matching.push(candidate);
    if(matching.length===1&&!(await platformAccounts(matching[0]))[source])account=matching[0];
  }
  const existing=account?await platformAccounts(account):{};
  account??=id;
  await registerAccount(account,group,source==='boss'||!existing.boss?name:undefined,[
    ['meta','put',{id:key(account,'platformAccounts'),value:{...existing,[source]:id}}],
    ['meta','put',{id:binding,value:account}],
  ]);
  return account;
}
async function requireSiteAccount(account: string,sender: chrome.runtime.MessageSender){
  if(typeof account!=='string'||!account)throw new Error('页面账号尚未识别，请稍后重试');
  await resolveAccount(account);
  await accountSource(account,sourceGroup(sender.url));
  let bound=tabAccounts.get(sender.tab!.id);
  if(!bound){const saved=await meta('tab-binding:'+sender.tab!.id,null);if(saved?.group===sourceGroup(sender.url)){bound=saved.account;tabAccounts.set(sender.tab!.id,bound!);}}
  if(bound!==account)throw new Error('页面账号尚未识别或不匹配，请刷新页面');
}

async function importBackup(json: unknown){
  const backup=readBackup(json),{account}=backup;
  const accounts: string[]=await meta('accounts',[]);
  if(accounts.includes(account)&&(await syncTask(account)).running)throw new Error('请先停止该账号的采集');
  const knownGroup=await accountSource(account).catch(()=>null);
  const jobGroups=new Set(backup.tables.find(([store])=>store==='jobs')?.[1].map(job=>sourceGroup(job.url)).filter(Boolean));
  if(jobGroups.size>1||backup.sourceGroup&&jobGroups.size&&!jobGroups.has(backup.sourceGroup))throw new Error('备份包含不同来源的职位');
  const group=backup.sourceGroup??[...jobGroups][0]??knownGroup;
  if(knownGroup&&group!==knownGroup)throw new Error('备份与现有账号的来源不一致');
  const changes: Change[]=[];
  if(backup.platformAccounts&&group){
    const identities=knownGroup?await platformAccounts(account):{};
    for(const source of ['boss','zhaopin'] as const){
      const id=backup.platformAccounts[source];
      if(!id)continue;
      const binding=identityKey(group,source,id);
      const owner=await meta(binding,null);
      if(owner&&owner!==account||identities[source]&&identities[source]!==id)throw new Error('备份的平台账号已关联其他工作台');
      identities[source]=id;
      changes.push(['meta','put',{id:binding,value:account}]);
    }
    changes.push(['meta','put',{id:key(account,'platformAccounts'),value:identities}]);
  }
  let added=0,skipped=0;
  for(const [store,rows] of backup.tables){
    if(!rows.length)continue;
    const db=await dbPromise;
    const existing=new Set(await readResult(db.transaction(store).objectStore(store).index('account').getAllKeys(account)));
    for(const row of rows){
      if(existing.has(row.id)){skipped++;continue;}
      changes.push([store,'put',row]);added++;
    }
  }
  if(group&&!knownGroup)changes.push(['meta','put',{id:key(account,'sourceGroup'),value:group}]);
  if(!accounts.includes(account))changes.push(['meta','put',{id:'accounts',value:[...accounts,account]}]);
  if(!await currentAccount())changes.push(['meta','put',{id:'activeAccount',value:account}]);
  if(added)changes.push(['meta','delete',key(account,'conversationOrderVersion')]);
  await commit(changes);
  return {ok:true,account,added,skipped};
}
function filterExportData(account: string, exported: ExternalRecord, jobIds: unknown): ExternalRecord {
  if (!Array.isArray(jobIds) || jobIds.length > 10000 || jobIds.some(id => !validJobId(account, id))) throw new Error('无效的导出职位列表');
  const selectedJobs = new Set<string>(jobIds);
  const jobs = exported.jobs.filter((job: ExternalRecord) => selectedJobs.has(job.id));
  const keptJobs = new Set<string>(jobs.map((job: ExternalRecord) => job.id));
  const jobPrefix = key(account, 'job:');
  const keptJobTokens = new Set<string>(jobs.map((job: ExternalRecord) => job.id.slice(jobPrefix.length)));
  const referencedConversations = new Set<string>();
  for (const job of jobs) {
    if (typeof job.conversationId === 'string' && job.conversationId) referencedConversations.add(job.conversationId);
    if (Array.isArray(job.conversationIds)) for (const id of job.conversationIds) if (typeof id === 'string' && id) referencedConversations.add(id);
    if (job.autoContributions && typeof job.autoContributions === 'object') {
      for (const id of Object.keys(job.autoContributions)) referencedConversations.add(id);
    }
  }
  const conversations = exported.conversations.filter((conversation: ExternalRecord) =>
    referencedConversations.has(conversation.id) ||
    (Array.isArray(conversation.jobIds) && conversation.jobIds.some((id: string) => keptJobs.has(id))) ||
    (typeof conversation.jobId === 'string' && keptJobTokens.has(conversation.jobId))
  );
  const keptConversations = new Set<string>(conversations.map((conversation: ExternalRecord) => conversation.id));
  const referencedCompanies = new Set<string>(
    [...jobs, ...conversations].map((item: ExternalRecord) => item.companyId).filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  const companies = exported.companies.filter((company: ExternalRecord) => referencedCompanies.has(company.id)||referencedCompanies.has(company.mergedInto));
  const messages = exported.messages.filter((message: ExternalRecord) =>
    keptConversations.has(message.conversationId) && (!message.jobId || keptJobTokens.has(message.jobId))
  );
  const events = exported.events.filter((event: ExternalRecord) =>
    event.jobId ? keptJobs.has(event.jobId) : Boolean(event.conversationId && keptConversations.has(event.conversationId))
  );
  return {...exported, companies, jobs, conversations, messages, events};
}
async function resolveAccount(requested?: string | null): Promise<string>{const accounts=await meta('accounts',[]), account=requested===undefined?await currentAccount():requested;if(!accounts.includes(account))throw new Error('未知账号');return account;}
async function addEvent(account: string,jobId: string,status: string,source: string,evidence: string){await op('events','put',{id:key(account,crypto.randomUUID()),account,jobId,status,source,evidence,time:Date.now()});}
const tabAccounts=new Map<number | undefined, string>();
const RUN_LEASE_MS=90000;
async function syncTask(account: string){
  let task=await meta(key(account,'sync'),{});
  if(task.running&&(!task.runId||!Number.isInteger(task.tabId)||Date.now()-(Number(task.updatedAt)||0)>RUN_LEASE_MS)){
    task={...task,running:false,complete:false,interrupted:true,message:'采集已中断，可重试',updatedAt:Date.now()};
    await setMeta(key(account,'sync'),task);
  }
  return task;
}
if (chrome.alarms) registerBuildReload(reload => serialize(async () => {
  for (const account of await meta('accounts', [])) {
    if ((await syncTask(account)).running) return;
  }
  await reload();
}));
async function requireRun(d: ExternalRecord,sender: chrome.runtime.MessageSender){
  const task=await syncTask(d.account);
  if(!task.running||!d.runId||task.runId!==d.runId||task.tabId!==sender.tab!.id)throw new Error('采集任务已过期或不属于此标签页');
  return task;
}
function invalidateTab(id: number){
  tabAccounts.delete(id);
  serialize(async()=>{
    await op('meta','delete','tab-binding:'+id);
    for(const account of await meta('accounts',[])){
      const task=await syncTask(account);
      if(task.running&&task.tabId===id)await setMeta(key(account,'sync'),{...task,running:false,complete:false,interrupted:true,message:'聊天页已关闭或重新加载，采集已中断',updatedAt:Date.now()});
    }
  }).catch(()=>{});
}
chrome.tabs.onRemoved.addListener(invalidateTab);
chrome.tabs.onUpdated.addListener((id,change)=>{if(change.url||change.status==='loading')invalidateTab(id);});
function validate(value: unknown,depth=0){if(depth>8)throw new Error('数据结构过深');if(typeof value==='string'&&value.length>6000)throw new Error('字符串过长');if(typeof value==='number'&&!Number.isFinite(value))throw new Error('无效数字');if(value&&typeof value==='object'){if(Array.isArray(value)){if(value.length>10000)throw new Error('数据过多');for(const item of value)validate(item,depth+1);}else{const entries=Object.entries(value);if(entries.length>100)throw new Error('字段过多');for(const [name,item] of entries){if(name.length>100||name==='__proto__'||name==='constructor'||name==='prototype')throw new Error('无效字段');if((name==='id'||name==='jobId'||name==='selectedId'||name==='conversationId')&&item!=null&&(typeof item!=='string'||item.length>200))throw new Error('无效 ID');validate(item,depth+1);}}}}
function validateIngest(d: ExternalRecord){if(!d||typeof d!=='object'||Array.isArray(d)||typeof d.account!=='string'||!/^[a-f0-9]{24}$/.test(d.account))throw new Error('未识别账号');validate(d);if(d.type==='SNAPSHOT'&&(!Array.isArray(d.rows)||d.rows.length>10000||d.liveMessages!==undefined&&(!Array.isArray(d.liveMessages)||d.liveMessages.length>2000)))throw new Error('无效会话列表');if(d.type==='CONVERSATION'&&(!d.row||typeof d.row!=='object'||Array.isArray(d.row)||!d.row.id||!Array.isArray(d.messages||[])||(d.messages||[]).length>2000))throw new Error('无效会话数据');if(d.type==='SNAPSHOT'&&d.rows.some((row: ExternalRecord)=>!row||typeof row!=='object'||Array.isArray(row)||!row.id))throw new Error('无效会话数据');if(d.type==='CONVERSATION'&&((d.detail!=null&&(typeof d.detail!=='object'||Array.isArray(d.detail)))||(d.history!=null&&(typeof d.history!=='object'||Array.isArray(d.history)))||(d.messages||[]).some((m: ExternalRecord)=>!m||typeof m!=='object'||Array.isArray(m))))throw new Error('无效会话数据');for(const row of d.type==='SNAPSHOT'?d.rows:d.type==='CONVERSATION'?[d.row]:[]){for(const field of ['name','companyName','jobId','jobTitle','lastText'])if(row[field]!=null&&typeof row[field]!=='string')throw new Error('无效会话字段');}for(const field of ['companyName','jobId','title','salary','location','experience','degree'])if(d.detail?.[field]!=null&&typeof d.detail[field]!=='string')throw new Error('无效职位字段');if(d.type==='SYNC_PROGRESS'&&(!d.sync||typeof d.sync!=='object'||Array.isArray(d.sync)||typeof d.sync.running!=='boolean'))throw new Error('无效采集进度');}
function observeJobClosure(job: ExternalRecord, closed: unknown) {
  if(typeof closed!=='boolean'||job.jobClosed===closed)return false;
  if(closed||job.jobClosed===true)job.jobClosedObservedAt=Date.now();
  job.jobClosed=closed;
  return true;
}
function validateJobClosure(value: ExternalRecord){
  if(Object.hasOwn(value,'jobClosed')&&typeof value.jobClosed!=='boolean')throw new Error('无效职位关闭状态');
}
const validJobToken=(token: unknown,source: JobSource)=>typeof token==='string'&&(source==='zhaopin'?/^zhaopin:[a-zA-Z0-9_-]{1,150}$/:/^[a-zA-Z0-9_-]{1,150}$/).test(token);
function validateFavorites(rows: ExternalRecord[],source: JobSource){
  if(!Array.isArray(rows)||rows.length>10000)throw new Error('无效收藏列表');
  for(const row of rows){
    if(!row||typeof row!=='object'||Array.isArray(row)||!validJobToken(row.jobId,source)||typeof row.favorite!=='boolean')throw new Error('无效收藏职位');
    validateJobClosure(row);
    for(const [field,max] of [['companyName',180],['title',200],['salary',100],['location',100],['experience',100],['degree',100]] as const)if(row[field]!=null&&(typeof row[field]!=='string'||row[field].length>max))throw new Error('无效收藏字段');
    if(row.favorite&&(!row.companyName?.trim()||!row.title?.trim()))throw new Error('收藏职位缺少公司或标题');
  }
}
async function ingestFavorites(account: string,rows: ExternalRecord[],origin: string){
  const changes: Change[]=[];
  for(const row of new Map(rows.map(row=>[row.jobId,row])).values()){
    const id=key(account,'job:'+row.jobId),previous=await op('jobs','get',id);
    if(previous?.deleted)continue;
    if(!row.favorite&&previous?.favorite!==true)continue;
    const proposedCompany=previous?.companyId||(row.favorite?companyKey(account,row.companyName):null);
    const company=proposedCompany?await getCompany(account,proposedCompany):null;
    const companyId=company?.id||proposedCompany;
    if(company?.deleted)continue;
    if(row.favorite&&!company)changes.push(['companies','put',{id:companyId,account,name:row.companyName.trim(),updatedAt:Date.now()}]);
    const next: ExternalRecord=previous?{...previous}:{id,account,companyId,title:row.title.trim(),status:'unknown',autoStatus:'unknown',manual:false,manualStatus:null,autoContributions:{},autoSchemaVersion:STATUS_SCHEMA,conversationIds:[],firstConversationAt:0};
    next.favorite=row.favorite;
    if(row.favorite)observeJobClosure(next,row.jobClosed);
    next.url=jobLink(row.jobId,origin,previous?.url);
    next.source=jobSource(row.jobId);
    for(const field of ['salary','location','experience','degree'])if(!next[field]&&row[field])next[field]=row[field];
    if(!previous||Object.entries(next).some(([field,value])=>!Object.is(previous[field],value)))changes.push(['jobs','put',{...next,updatedAt:Date.now()}]);
  }
  if(changes.length){await commit(changes);chrome.runtime.sendMessage?.({type:'FAVORITES_CHANGED',account})?.catch(()=>{});}
}
function validateCompanyFavorites(rows: ExternalRecord[]){
  if(!Array.isArray(rows)||rows.length>10000||rows.some(row=>!row||typeof row.companyName!=='string'||!row.companyName.trim()||row.companyName.length>180||typeof row.favorite!=='boolean'))throw new Error('无效收藏公司');
}
const companyFavorites=(company?: ExternalRecord): Partial<Record<JobSource,boolean>>=>company?.favoriteBySource||{boss:company?.favorite===true};
async function ingestCompanyFavorites(account: string,rows: ExternalRecord[],source: JobSource){
  const changes: Change[]=[];
  for(const [id,row] of new Map(rows.map(row=>[companyKey(account,row.companyName),row]))){
    const previous=await getCompany(account,id);
    const bySource=companyFavorites(previous);
    if(previous?.deleted||!!bySource[source]===row.favorite)continue;
    const favoriteBySource={...bySource,[source]:row.favorite};
    changes.push(['companies','put',{...previous,id:previous?.id||id,account,name:previous?.name||row.companyName.trim(),favorite:Object.values(favoriteBySource).some(Boolean),favoriteBySource,updatedAt:Date.now()}]);
  }
  if(changes.length){await commit(changes);chrome.runtime.sendMessage?.({type:'FAVORITES_CHANGED',account})?.catch(()=>{});}
}
function awaitingContact(job: ExternalRecord,withMessages: Set<string>){
  return !job.manual&&!job.manualStatus&&(!job.status||job.status==='unknown')&&!withMessages.has(job.id);
}
async function ingestBatch(account: string,items: ExternalRecord[],selectedId?: string,origin=bossOrigin){
  const changes: Change[]=[], cache=new Map();let summary: ExternalRecord | null=null,legacyConversations: ExternalRecord[] | undefined;
  async function get(store: string,id: string): Promise<ExternalRecord | undefined>{const k=store+'\0'+id;if(!cache.has(k))cache.set(k,await op(store,'get',id));return cache.get(k);}
  function put(store: string,value: ExternalRecord){cache.set(store+'\0'+value.id,value);changes.push([store,'put',value]);}
  function remove(store: string,id: string){cache.set(store+'\0'+id,undefined);changes.push([store,'delete',id]);}
  function contribution(row: ExternalRecord,messages: ExternalRecord[],jobToken: string,multiple: boolean){
    const verified=inferStatus({},messages.filter(m=>m.jobId===jobToken));
    if(multiple)return {verified};
    const unverified=inferStatus(row,messages.filter(m=>!m.jobId));
    unverified.evidence+='；联系人当前JD关联，历史归属未独立验证';
    return {verified,unverified};
  }
  async function migrateContributions(job: ExternalRecord | null | undefined){
    if(!job||job.autoContributions&&job.autoSchemaVersion===STATUS_SCHEMA)return job;
    legacyConversations??=await accountRows('conversations',account);
    // Older records may only retain the last contact; include stored backlinks before attributing anything.
    const related=legacyConversations.filter(c=>c.account===account&&c.jobIds?.includes(job.id)).map(c=>c.id);
    const ids=[...new Set([...(job.conversationIds||[]),job.conversationId,...related].filter(Boolean))],autoContributions: Record<string, Contributions>={};
    const jobToken=job.id.slice(key(account,'job:').length);
    for(const id of ids){
      const conversation=await get('conversations',id);
      if(!conversation||conversation.account!==account||!conversation.jobIds?.includes(job.id))continue;
      const multiple=conversation.jobIds.length>1;
      let value=contribution(conversation,await conversationMessages(id),jobToken,multiple);
      // Recompute from stored messages; old automatic stages used a different rule.
      autoContributions[id]=value;
    }
    return mergeJob(job,{autoContributions,autoSchemaVersion:STATUS_SCHEMA,conversationIds:ids});
  }
  for(const {row,detail={},messages=[],history} of items){
    const cid=key(account,'conversation:'+row.id),prev=await get('conversations',cid);
    const jobToken=detail.jobId||row.jobId, jid=jobToken?key(account,'job:'+jobToken):null;
    const storedPrevious=jid?await get('jobs',jid):null;
    const previous=storedPrevious?.deleted?null:await migrateContributions(storedPrevious);
    const companyName=String(detail.companyName||(!previous?.detailCompany&&row.companyName)||'公司待识别').slice(0,180);
    const proposedCompany=storedPrevious?.deleted&&storedPrevious.companyId?storedPrevious.companyId:detail.companyName||!previous?.companyId?companyKey(account,companyName):previous.companyId;
    const company=await getCompany(account,proposedCompany,id=>get('companies',id));
    const companyId=company?.id||proposedCompany;
    const name=company?.zhaopinFullName?company.name:companyName;
    if(!company?.deleted&&(!previous?.companyId||detail.companyName||!previous?.detailCompany))put('companies',{...company,id:companyId,account,name,updatedAt:Date.now()});
    const saved=new Map((await conversationMessages(cid)).map(m=>[m.id,m]));
    for(const m of messages){if(!m.id)continue;const id=key(account,'message:'+row.id+':'+m.id),old=saved.get(id);const item={...old,...m,id,messageId:m.id,account,conversationId:cid};if(m.isSystem==null&&typeof old?.isSystem==='boolean')item.isSystem=old.isSystem;if((!m.text)&&old?.text)item.text=old.text;if(m.direction==='unknown'&&old?.direction){item.direction=old.direction;item.directionBasis=old.directionBasis||'legacy';}if(!m.time&&old?.time)item.time=old.time;if(m.templateId==null&&old?.templateId!=null)item.templateId=old.templateId;if(old?.status===2||old?.status===1&&m.status!==2)item.status=old.status;saved.set(item.id,item);put('messages',item);}
    const firstMessageAt=earliest(prev?.firstMessageAt,...[...saved.values()].map(m=>m.time));
    const pendingId=key(account,'job:pending:'+row.id);
    const jobIds=[...new Set([...(prev?.jobIds||[]).filter((id: string)=>id!==pendingId||id===jid),...(jid?[jid]:[])])];
    let next;
    if(jid&&!storedPrevious?.deleted&&!company?.deleted){
      const multiple=jobIds.length>1;
      const observations=[...saved.values()];
      if(multiple)for(const oldId of jobIds.filter(id=>id!==jid)){
        const old=await get('jobs',oldId);
        if(!old||old.deleted)continue;
        const migrated=(await migrateContributions(old))!;
        const value=mergeAutoContribution(migrated.autoContributions[cid],contribution({},observations,oldId.slice(key(account,'job:').length),true),true);
        const updated=mergeJob(migrated,{autoContributions:{...migrated.autoContributions,[cid]:value},firstConversationAt:earliest(migrated.firstConversationAt,firstMessageAt),updatedAt:Date.now()});
        put('jobs',updated);
        if(old.status!==updated.status)put('events',{id:key(account,crypto.randomUUID()),account,jobId:old.id,status:updated.status,source:'automatic',evidence:updated.evidence,time:Date.now()});
      }
      const value=mergeAutoContribution(previous?.autoContributions?.[cid],contribution(row,observations,jobToken,multiple),multiple);
      next=mergeJob(previous,{id:jid,account,companyId,title:detail.title||(!previous?.detailTitle&&row.jobTitle)||previous?.title||'待识别 JD',detailTitle:!!detail.title||!!previous?.detailTitle,detailCompany:!!detail.companyName||!!previous?.detailCompany,url:jobLink(jobToken,origin,previous?.url),source:jobSource(jobToken),salary:detail.salary||previous?.salary||'',location:detail.location||previous?.location||'',experience:detail.experience||previous?.experience||'',degree:detail.degree||previous?.degree||'',autoContributions:{...previous?.autoContributions,[cid]:value},autoSchemaVersion:STATUS_SCHEMA,conversationId:cid,conversationIds:[cid],firstConversationAt:earliest(previous?.firstConversationAt,firstMessageAt),updatedAt:Date.now()});
      observeJobClosure(next,detail.jobClosed);
      const pending=await get('jobs',pendingId);if(pending&&pendingId!==jid){
        next.firstConversationAt=earliest(next.firstConversationAt,pending.firstConversationAt);
        const conflicts=[...(Array.isArray(next.noteConflicts)?next.noteConflicts:[])];
        const addConflict=(entry: ExternalRecord)=>{if(!conflicts.some(x=>x.sourceId===entry.sourceId&&x.text===entry.text))conflicts.push(entry);};
        if(Array.isArray(pending.noteConflicts))for(const entry of pending.noteConflicts)addConflict(entry);
        if(pending.note){if(!next.note)next.note=pending.note;else if(next.note!==pending.note)addConflict({sourceId:pendingId,text:pending.note});}
        if(conflicts.length)next.noteConflicts=conflicts;
        if(!next.manualStatus&&pending.manualStatus){next.manualStatus=pending.manualStatus;next.manual=true;next.status=pending.manualStatus;}
        remove('jobs',pendingId);
      }
      put('jobs',next);
      if(storedPrevious?.status!==next.status)put('events',{id:key(account,crypto.randomUUID()),account,jobId:jid,status:next.status,source:'automatic',evidence:next.evidence,time:Date.now()});
    }
    // Historical records can retain associations on either side, even when this page has no JD.
    const db=await dbPromise, store=db.transaction('jobs').objectStore('jobs');
    const [single,shared]=await Promise.all(['conversationId','conversationIds'].map(name=>readResult(store.index(name).getAllKeys(cid))));
    const backlinks=[...single,...shared];
    for(const oldId of new Set([...(prev?.jobIds||[]),...backlinks])){
      if(oldId===jid||oldId===pendingId&&jid)continue;
      const old=await get('jobs',oldId);
      if(old?.account===account&&!old.deleted)put('jobs',{...old,firstConversationAt:earliest(old.firstConversationAt,firstMessageAt)});
    }
    let storedHistory=prev?.history?{...prev.history}:undefined;
    if(history?.runId){
      const runs={...storedHistory?.syncRuns};
      const previousRun=runs[history.runId];
      if(history.pages!==(previousRun?.pages||0)+1||history.continuousFromStart!==true)throw new Error('采集页序不连续');
      const proof={runId:history.runId,pages:history.pages,serverReportsEnd:history.serverReportsEnd===true,continuousFromStart:true,count:history.count,updatedAt:Date.now(),activityWindow:history.activityWindow??null};
      runs[history.runId]=proof;
      storedHistory={...storedHistory,...proof,syncRuns:runs};
    }else if(history){
      storedHistory={...storedHistory,observedEnd:history.observedEnd===true,observedAt:Date.now()};
    }
    if(storedHistory)delete storedHistory.complete;
    const storedRow=storedPrevious?.deleted||company?.deleted?{...row,jobId:'',jobTitle:''}:row;
    put('conversations',{...prev,...storedRow,id:cid,account,companyId:company?.deleted?'':jid?companyId:(prev?.companyId||companyId),jobIds:jid&&!company?.deleted?jobIds:(prev?.jobIds||[]),firstMessageAt,history:storedHistory,updatedAt:Date.now()});
    if(row.id===selectedId||items.length===1)summary={companyName:company?.zhaopinFullName?name:detail.companyName||((await get('companies',companyId))?.name)||companyName,jobTitle:next?.title||row.jobTitle||'待识别 JD',status:next?.status||'unknown',manual:!!next?.manual};
  }
  await commit(changes);return summary;
}
// Backfill from local messages and both directions of the historical association.
async function ensureConversationOrder(account: string,jobs: ExternalRecord[]){
  if(await meta(key(account,'conversationOrderVersion'),0)===1)return;
  const [conversations,messages]=await Promise.all([accountRows('conversations',account),accountRows('messages',account)]);
  const times=new Map();
  for(const m of messages)times.set(m.conversationId,earliest(times.get(m.conversationId),m.time));
  const changes: Change[]=[],byId=new Map(),contactsByJob=new Map<string,string[]>();
  for(const c of conversations){
    const time=earliest(c.firstMessageAt,times.get(c.id));byId.set(c.id,time);
    for(const jobId of c.jobIds||[]){
      const contacts=contactsByJob.get(jobId);
      if(contacts)contacts.push(c.id);else contactsByJob.set(jobId,[c.id]);
    }
    changes.push(['conversations','put',{...c,firstMessageAt:time}]);
  }
  for(const job of jobs){
    if(job.deleted)continue;
    const ids=new Set([...(job.conversationIds||[]),job.conversationId,...(contactsByJob.get(job.id)??[])]);
    job.firstConversationAt=earliest(job.firstConversationAt,...[...ids].map(id=>byId.get(id)));
    changes.push(['jobs','put',job]);
  }
  if(changes.length)await commit(changes);
  await setMeta(key(account,'conversationOrderVersion'),1);
}
// Normalize interview stages independently of automatic status schema and current conversations.
async function migrateInterviews(account: string){
  const normalize=(value: unknown)=>typeof value==='string'&&/^interview_[1-9]\d*$/.test(value)?'interviewing':value;
  const jobs=await accountRows('jobs',account),changes: Change[]=[];
  for(const job of jobs){
    if(job.deleted)continue;
    const manualStatus=normalize(job.manualStatus)||(job.manual&&normalize(job.status)==='interviewing'?'interviewing':job.manualStatus);
    const autoStatus=normalize(job.autoStatus),status=manualStatus||normalize(job.status);
    if(manualStatus!==job.manualStatus||autoStatus!==job.autoStatus||status!==job.status){
      Object.assign(job,{manualStatus,autoStatus,status,...(manualStatus?{manual:true}:{})});
      changes.push(['jobs','put',job]);
    }
  }
  if(changes.length)await commit(changes);
  const settings=await op('meta','get',key(account,'settings'));
  if(settings?.value&&Object.hasOwn(settings.value,'interviewRounds')){const {interviewRounds,...rest}=settings.value;await setMeta(settings.id,rest);}
  return jobs;
}
// Recompute old automatic states from local messages before any view or manual reset.
async function ensureStatusSchema(account: string){
  if(!account)return [];
  const jobs=await migrateInterviews(account);
  if(jobs.every(job=>job.autoSchemaVersion===STATUS_SCHEMA))return jobs;
  const prefix=key(account,'conversation:'),jobPrefix=key(account,'job:');
  const conversations=(await accountRows('conversations',account)).filter(c=>c.id.startsWith(prefix));
  const items=conversations.map(c=>{const only=c.jobIds?.length===1&&c.jobIds[0]?.startsWith(jobPrefix)?c.jobIds[0].slice(jobPrefix.length):'';return{row:{...c,id:c.id.slice(prefix.length),jobId:c.jobId||only}};}).filter(x=>x.row.id&&x.row.jobId);
  for(let i=0;i<items.length;i+=50)await ingestBatch(account,items.slice(i,i+50));
  const migrated=await accountRows('jobs',account),changes: Change[]=[];
  for(const job of migrated){
    if(job.autoSchemaVersion===STATUS_SCHEMA)continue;
    Object.assign(job,{autoContributions:{},autoSchemaVersion:STATUS_SCHEMA,autoStatus:'unknown',autoLabel:'未知',evidence:'旧记录缺少可关联的会话，无法按新规则确认',status:job.manualStatus||'unknown',manual:!!job.manualStatus});
    changes.push(['jobs','put',job]);
  }
  await commit(changes);
  return migrated;
}
function visibleJobs(jobs: ExternalRecord[],conversations: ExternalRecord[]){
  const conversationIds=new Set(conversations.map(conversation=>conversation.id));
  const jobIds=new Set(conversations.flatMap(conversation=>Array.isArray(conversation.jobIds)?conversation.jobIds:[]));
  return jobs.filter(job=>!job.deleted&&(job.tracked===true||job.favorite!==false||jobIds.has(job.id)||conversationIds.has(job.conversationId)||(Array.isArray(job.conversationIds)&&job.conversationIds.some(id=>conversationIds.has(id)))));
}
const messageIdOrder = new Intl.Collator('en', {numeric: true});
const messageReceipt = (status: unknown) => status === 2 ? 'read' : status === 1 ? 'delivered' : undefined;
async function* conversationHistories(conversations: ExternalRecord[]) {
  const db = await dbPromise;
  const batchSize = 32;
  for (let offset = 0; offset < conversations.length; offset += batchSize) {
    const batch = conversations.slice(offset, offset + batchSize);
    const index = db.transaction('messages').objectStore('messages').index('conversationId');
    const histories = await Promise.all(batch.map(contact => readResult(index.getAll(contact.id))));
    for (const [indexInBatch, conversation] of batch.entries()) yield {conversation, messages: histories[indexInBatch]};
  }
}
async function latestJobMessages(account: string, related: JobRecord[], allJobs: ExternalRecord[], conversations: ExternalRecord[], options: {includeListPreview?: boolean; activity?: Map<string, Set<number>>; withMessages?: Set<string>} = {}) {
  const {includeListPreview, activity, withMessages} = options;
  if (!related.length) return new Map<string, TimedHumanMessagePreview>();
  const relevantJobs = new Map(related.map(job => [job.id, job]));
  const associations = new Map<string, Set<string>>(conversations.map(conversation => [conversation.id, new Set(conversation.jobIds || [])]));
  for (const job of allJobs) {
    for (const conversationId of [...(job.conversationIds || []), job.conversationId]) associations.get(conversationId)?.add(job.id);
  }

  const latest = new Map<string, TimedHumanMessagePreview & {messageId: string}>();
  const relevantContacts = conversations.filter(contact => [...associations.get(contact.id)!].some(jobId => relevantJobs.has(jobId)));
  for await (const {conversation, messages} of conversationHistories(relevantContacts)) {
    const conversationId = conversation.id;
    const jobIds = associations.get(conversationId)!;
    const soleJob = jobIds.size === 1 ? jobIds.values().next().value : undefined;
    const listJob = key(account, 'job:' + conversation.jobId) === soleJob ? soleJob : undefined;
    const listTime = earliest(conversation.lastMessageAt);
    function recordActivity(jobId: string, time: number) {
      if (!activity || !time) return;
      const day = new Date(time).setHours(0, 0, 0, 0);
      if (!Number.isFinite(day)) return;
      const times = activity.get(jobId) ?? new Set<number>();
      times.add(day);
      activity.set(jobId, times);
    }
    const listText = typeof conversation.lastText === 'string' ? conversation.lastText.trim() : '';
    const competitionSummary = isCompetitionSummary(listText, messages);
    if (!competitionSummary && (listTime || listText)) {
      const currentJob = key(account, 'job:' + conversation.jobId);
      if (jobIds.has(currentJob)) withMessages?.add(currentJob);
      else if (soleJob) withMessages?.add(soleJob);
    }
    const listReceipt = conversation.lastIsSelf === true ? messageReceipt(conversation.lastMsgStatus) : undefined;
    let newestSavedAt = 0;
    for (const message of messages) {
      if (isCompetitionCard(message)) continue;
      const time = earliest(message.time);
      newestSavedAt = Math.max(newestSavedAt, time);
      const jobId = message.jobId ? key(account, 'job:' + message.jobId) : soleJob;
      if (withMessages) {
        if (jobId && jobIds.has(jobId)) withMessages.add(jobId);
        else if (!message.jobId) for (const possibleJob of jobIds) withMessages.add(possibleJob);
      }
      if (!jobId || !jobIds.has(jobId) || !relevantJobs.has(jobId)) continue;
      recordActivity(jobId, time);
      if (!isChatMessage(message)) continue;
      const image = message.messageType === 'image' || Number(message.bodyType) === 3;
      const text = (typeof message.text === 'string' ? message.text.trim() : '') || (image ? '[图片]' : '');
      if (!text) continue;
      const messageId = String(message.messageId || message.id);
      const previous = latest.get(jobId);
      if (previous && (time < previous.time || (time === previous.time && messageIdOrder.compare(messageId, previous.messageId) <= 0))) continue;
      const direction = message.direction === 'in' || message.direction === 'out' ? message.direction : 'unknown';
      const matchedReceipt = jobId === listJob && time > 0 && time === listTime && text === listText ? listReceipt : undefined;
      const receipt = direction === 'out' ? (matchedReceipt === 'read' ? matchedReceipt : messageReceipt(message.status) ?? matchedReceipt) : undefined;
      latest.set(jobId, {text, direction, time, messageId, ...(receipt ? {receipt} : {})});
    }
    if (!includeListPreview || !listJob || typeof conversation.lastIsSelf !== 'boolean') continue;
    if (listTime <= Math.max(newestSavedAt, latest.get(listJob)?.time ?? 0) || !listText || isWithdrawn(listText) || competitionSummary) continue;
    const inferred = relevantJobs.get(listJob)?.autoContributions?.[conversationId]?.unverified;
    const status = conversation.lastIsSelf ? 'awaiting_boss' : 'awaiting_self';
    if (inferred?.status !== status || inferred.observedAt !== listTime) continue;
    latest.set(listJob, {text: listText, direction: conversation.lastIsSelf ? 'out' : 'in', time: listTime, messageId: '', fromList: true,
      ...(listReceipt ? {receipt: listReceipt} : {})});
  }
  return new Map([...latest].map(([jobId, {messageId, ...preview}]) => [jobId, preview]));
}
async function data(account: string,includeHidden=false): Promise<ExternalRecord>{
  const jobs=await ensureStatusSchema(account);
  const [accounts,sync,companies,conversations,events]=await Promise.all([
    meta('accounts',[]),syncTask(account),accountRows('companies',account),
    accountRows('conversations',account),accountRows('events',account),
  ]);
  const shown=includeHidden?jobs.filter(job=>!job.deleted):visibleJobs(jobs,conversations);
  const referenced=new Set([...shown,...conversations].map(row=>row.companyId).filter(Boolean));
  const shownCompanies=companies.filter(company=>!company.deleted&&(company.mergedInto?includeHidden&&referenced.has(company.mergedInto):company.favorite===true||referenced.has(company.id)||typeof company.note==='string'&&company.note.length>0));
  return {account,accounts,settings:{},sync,companies:shownCompanies,jobs:shown,conversations,events};
}
function jobsWithStatusTimes(jobs: JobRecord[], events: ExternalRecord[]): JobRecord[] {
  const manualEvents = new Map<string, ExternalRecord>();
  for (const event of events) {
    if (event.source !== 'manual' || typeof event.status !== 'string' || !Number.isFinite(event.time) || event.time <= 0) continue;
    const previous = manualEvents.get(event.jobId);
    if (!previous || event.time > previous.time || event.time === previous.time && event.evidence === '恢复自动状态') {
      manualEvents.set(event.jobId, event);
    }
  }
  return jobs.map(job => {
    const status = job.manualStatus || job.status || job.autoStatus;
    if (job.manual || job.manualStatus) {
      const event = manualEvents.get(job.id);
      const statusAt = typeof status === 'string' && event && event.evidence === '用户修订' && normalizeStatus(event.status) === normalizeStatus(status) ? event.time : undefined;
      return {...job, statusAt};
    }
    const statusAt = status && status !== 'unknown' && status === job.autoStatus ? job.observedAt : undefined;
    const manualEvent = manualEvents.get(job.id);
    const restoredAt = manualEvent?.evidence === '恢复自动状态' ? manualEvent.time : 0;
    const contributions: Contributions[] = Object.values(job.autoContributions ?? {});
    const interviewClosedAt = status === 'interviewing' ? 0 : contributions.reduce((latest, {verified, unverified}) =>
      Math.max(latest, earliest(verified?.interviewClosedAt), earliest(unverified?.interviewClosedAt)), 0);
    const statusActivityAt = Math.max(restoredAt, interviewClosedAt) || undefined;
    return {...job, statusAt, statusActivityAt};
  });
}
async function chatTab(account: string, source?: JobSource) {
  if(!source){
    const sources=Object.keys(await platformAccounts(account)) as JobSource[];
    if(sources.length===1)source=sources[0];
  }
  const patterns=[...(source==='zhaopin'?[]:[bossOrigin,...mockOrigins].map(origin=>origin+'/web/geek/chat*')),
    ...(source==='boss'?[]:[zhaopinAccountOrigin+'/im',zhaopinAccountOrigin+'/im?*',zhaopinAccountOrigin+'/im/',...mockOrigins.map(origin=>origin+'/zhaopin/im*')])];
  const tabs=await chrome.tabs.query({url:patterns});
  const group=await accountSource(account);
  const matching=[];
  for(const tab of tabs){
    if(tab.id===undefined||tab.url&&sourceGroup(tab.url)!==group)continue;
    if(tab.url){
      const {origin,pathname}=new URL(tab.url);
      const platform=pageSource(origin,pathname);
      if(source&&platform!==source||platform==='zhaopin'&&!zhaopinChat(origin,pathname))continue;
    }
    if(!tabAccounts.has(tab.id))try{
      const reply=await chrome.tabs.sendMessage(tab.id,{type:'ACCOUNT_INFO'});
      if(reply?.account===account)tabAccounts.set(tab.id,account);
    }catch{}
    if(tabAccounts.get(tab.id)===account)matching.push(tab);
  }
  if(!matching.length)throw new Error('没有与该账号匹配的'+(source==='zhaopin'?'智联消息':source==='boss'?' BOSS 聊天':' BOSS 聊天或智联消息')+'页，请打开并刷新');
  return matching.find(tab=>tab.active)||matching[matching.length-1];
}
function openDashboardTab(windowId: number | undefined, account?: string) {
  const url = new URL(chrome.runtime.getURL('dist/dashboard.html'));
  if (account) url.searchParams.set('account', account);
  return chrome.tabs.create({url: url.href, ...(Number.isInteger(windowId) ? {windowId} : {})});
}

chrome.action.onClicked.addListener(tab => openDashboardTab(tab?.windowId, tab?.id === undefined ? undefined : tabAccounts.get(tab.id)));
chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  const origin=siteOrigin(sender.url);
  const path=origin?new URL(sender.url!).pathname:'';
  const platform=origin?pageSource(origin,path):'boss';
  const fromSite=!!sender.tab&&!!origin&&(platform==='zhaopin'?zhaopinPage(origin,path):path.startsWith('/web/')||path.startsWith('/job_detail/')||isCompanyJobsPath(path));
  const fromUI=sender.url?.startsWith(chrome.runtime.getURL(''));
  (async()=>{
    if(message.type==='ACCOUNT_CLEARED'&&fromSite){invalidateTab(sender.tab!.id!);return {ok:true};}
    if(message.type==='INGEST'&&fromSite){return serialize(async()=>{
      const d={...message.data};validateIngest(d);
      if(d.type==='SNAPSHOT'||d.type==='CONVERSATION'){
        const rows=d.type==='SNAPSHOT'?d.rows:[d.row];
        if(rows.some((row: ExternalRecord)=>row.id.startsWith('zhaopin:')!==(platform==='zhaopin')||row.jobId&&row.jobId.startsWith('zhaopin:')!==(platform==='zhaopin'))||d.detail?.jobId&&d.detail.jobId.startsWith('zhaopin:')!==(platform==='zhaopin'))throw new Error('职位或会话的来源不匹配');
      }
      if(d.type==='FAVORITES')validateFavorites(d.rows,platform);
      if(d.type==='PAGE_CONTEXT')validateJobClosure(d);
      if(d.type==='PAGE_CONTEXT'&&Object.hasOwn(d,'favorite'))validateFavorites([d],platform);
      if(d.type==='COMPANY_FAVORITES')validateCompanyFavorites(d.rows);
      if(d.type==='PAGE_CONTEXT'&&Object.hasOwn(d,'companyFavorite'))validateCompanyFavorites([{companyName:d.companyName,favorite:d.companyFavorite}]);
      const group=sourceGroup(sender.url)!;
      const pageAccount=d.account;
      const isSync=d.runId||['SYNC_PROGRESS','SYNC_ERROR'].includes(d.type);
      if(isSync)d.account=await meta(identityKey(group,platform,pageAccount),pageAccount);
      const task=isSync?await requireRun(d,sender):null;
      if(d.type==='CONVERSATION'&&d.history&&(d.history.runId||d.history.continuousFromStart||d.history.serverReportsEnd||d.history.pages)){
        if(!task||!d.requestId||d.history.runId!==d.runId||!Number.isInteger(d.history.pages)||d.history.pages<1)throw new Error('缺少本次采集保存凭据');
      }
      d.account=await registerPlatformAccount(pageAccount,group,platform,d.accountName);
      const migratedJobs=await migrateInterviews(d.account);
      await ensureConversationOrder(d.account,migratedJobs);
      tabAccounts.set(sender.tab!.id,d.account);
      await setMeta('tab-binding:'+sender.tab!.id,{account:d.account,group,platform});
      if(platform==='zhaopin'){
        const rows=d.type==='PAGE_CONTEXT'?[d]:['FAVORITES','COMPANY_FAVORITES','SNAPSHOT'].includes(d.type)?d.rows:d.type==='CONVERSATION'?[d.row,d.detail].filter(Boolean):[];
        await resolveZhaopinCompanies(d.account,rows);
      }
      if(d.type==='FAVORITES'){await ingestFavorites(d.account,d.rows,origin!);return {ok:true,account:d.account,count:d.rows.length};}
      if(d.type==='COMPANY_FAVORITES'){await ingestCompanyFavorites(d.account,d.rows,platform);return {ok:true,account:d.account,count:d.rows.length};}
      if(d.type==='PAGE_CONTEXT'){
        if(typeof d.favorite==='boolean')await ingestFavorites(d.account,[d],origin!);
        if(typeof d.companyFavorite==='boolean')await ingestCompanyFavorites(d.account,[{companyName:d.companyName,favorite:d.companyFavorite}],platform);
        let job=await op('jobs','get',key(d.account,'job:'+d.jobId));
        const observedJob=platform==='zhaopin'?validJobToken(d.jobId,platform):path.match(/^\/job_detail\/([a-zA-Z0-9_-]{1,150})\.html$/)?.[1]===d.jobId;
        const title=typeof d.title==='string'&&d.title.length<=200?d.title.trim():'';
        if(job&&job.account===d.account&&!job.deleted&&observedJob){
          const next={...job};
          const closureChanged=observeJobClosure(next,d.jobClosed);
          const titleChanged=title&&title!=='待识别 JD'&&(!job.title?.trim()||job.title==='待识别 JD');
          if(titleChanged)Object.assign(next,{title,detailTitle:true});
          let conditionsChanged=false;
          if(platform==='zhaopin')for(const field of ['salary','location','experience','degree']){
            if(typeof d[field]!=='string'||!d[field]||d[field].length>100||d[field]===job[field])continue;
            next[field]=d[field];conditionsChanged=true;
          }
          if(closureChanged||titleChanged||conditionsChanged){job={...next,updatedAt:Date.now()};await op('jobs','put',job);}
        }
        const company=typeof d.companyName==='string'?await getCompany(d.account,companyKey(d.account,d.companyName)):undefined;
        if(company?.name)d.companyName=company.name;
        const jobs=company&&!company.deleted?(await accountRows('jobs',d.account)).filter(j=>!j.deleted&&j.companyId===company.id):[];
        return {ok:true,account:d.account,companyName:d.companyName,summary:job?{companyName:d.companyName,jobTitle:job.title,status:job.status,manual:job.manual}:{companyName:d.companyName||'公司待识别',jobTitle:d.title,status:'unknown',manual:false},companyJobCount:jobs.length};
      }
      if(d.type==='SNAPSHOT'){const summary=await ingestBatch(d.account,d.rows.map((row: ExternalRecord)=>({row})),d.selectedId,origin!);return {ok:true,account:d.account,companyName:summary?.companyName,summary,count:d.rows.length};}
      if(d.type==='CONVERSATION'){
        const history=task&&d.history?.runId?{...d.history,activityWindow:task.activityWindow}:d.history;
        const messages=d.messages||[];
        if(task?.activityWindow&&messages.some((item: ExternalRecord)=>typeof item.time!=='number'||!withinActivityWindow(item.time,task.activityWindow)))throw new Error('消息时间超出本次采集范围');
        const summary=await ingestBatch(d.account,[{row:d.row,detail:d.detail||{},messages,history}],d.row.id,origin!);
        if(task)await setMeta(key(d.account,'sync'),{...task,updatedAt:Date.now()});
        return {ok:true,account:d.account,summary};
      }
      if(d.type==='SYNC_PROGRESS'){
        await setMeta(key(d.account,'sync'),{...d.sync,runId:task.runId,tabId:task.tabId,activityWindow:task.activityWindow,startedAt:task.startedAt,stopping:!!task.stopping,complete:!task.stopping&&!d.sync.running&&d.sync.complete===true,updatedAt:Date.now()});return {ok:true};
      }
      if(d.type==='SYNC_ERROR'){await op('events','put',{id:key(d.account,crypto.randomUUID()),account:d.account,conversationId:d.conversationId,source:'sync_error',evidence:String(d.error).slice(0,250),time:Date.now()});return {ok:true};}
      throw new Error('不支持的观察数据');
    });}
    if(message.type==='WIDGET_GET'&&fromSite)return serialize(async()=>{
      if(typeof message.account!=='string'||!message.account)throw new Error('请选择账号');
      for(const [field,max] of [['jobId',200],['companyName',180],['title',6000]] as const)if(message[field]!=null&&(typeof message[field]!=='string'||message[field].length>max))throw new Error('无效职位字段');
      await requireSiteAccount(message.account,sender);
      const account=message.account,candidate=message.jobId?key(account,'job:'+message.jobId):null,jobId=validJobId(account,candidate)?candidate:null;
      const allJobs=await ensureStatusSchema(account);
      await ensureConversationOrder(account,allJobs);
      const conversations=await accountRows('conversations',account);
      const visible=visibleJobs(allJobs,conversations),found=allJobs.find(j=>j.id===jobId),job=visible.find(j=>j.id===jobId);
      const proposedCompany=found?.companyId||(message.companyName?.normalize('NFKC').trim()?companyKey(account,message.companyName):null);
      const company=proposedCompany?await getCompany(account,proposedCompany):null;
      const companyId=company?.id||proposedCompany;
      if(company?.deleted)return {ok:true,data:{companyName:message.companyName||'',companyDeleted:true,jobs:[]}};
      const previewPage=platform==='zhaopin'?!zhaopinChat(origin!,path):/^\/web\/geek\/jobs\/?$/.test(path)||path==='/job_detail/'+message.jobId+'.html'||isCompanyJobsPath(path);
      const previewJob=message.preview&&previewPage&&jobId&&validJobToken(message.jobId,platform)&&companyId&&message.title?.trim()&&message.title.trim().length<=200&&!found?.deleted;
      const related=companyId?visible.filter(j=>j.companyId===companyId):[];
      if(previewJob&&found&&!job)related.push(found);
      const withMessages=new Set<string>();
      const latestMessages=await latestJobMessages(account,related,allJobs,conversations,{withMessages});
      let current=job?.id||(previewJob&&found?.id)||null;
      if(!jobId&&message.title){const matches=related.filter(j=>j.title===message.title);if(matches.length===1)current=matches[0].id;}
      const events=related.length?await accountRows('events',account):[];
      const relatedWithStatusTimes=jobsWithStatusTimes(related,events);
      const jobs: ExternalRecord[]=relatedWithStatusTimes.map(j=>({id:j.id,title:j.title,url:j.url||'',updatedAt:j.updatedAt,favorite:j.favorite===true,...(j.jobClosed===true?{jobClosed:true}:{}),status:j.status||'unknown',label:j.autoLabel||'',manual:!!j.manual,...(typeof j.statusAt==='number'&&j.statusAt>0?{statusAt:j.statusAt}:{}),current:j.id===current,note:j.note??'',persisted:true,firstConversationAt:earliest(j.firstConversationAt),...(Array.isArray(j.noteConflicts)&&j.noteConflicts.length?{noteConflicts:j.noteConflicts.filter((n: ExternalRecord)=>typeof n?.text==='string').map((n: ExternalRecord)=>({text:n.text}))}:{})}));
      for (const job of jobs) {
        if (awaitingContact(job,withMessages)) {job.status = 'awaiting_contact'; delete job.statusAt;}
        const preview = latestMessages.get(job.id);
        if (preview) {
          const {text,direction,receipt}=preview;
          job.latestMessage = {text,direction,...(receipt?{receipt}:{})};
        }
      }
      if(!current&&!found&&(previewJob||(!message.preview&&message.title))){current=jobId;jobs.push({id:jobId,title:message.title,status:previewJob?'awaiting_contact':'unknown',manual:false,current:true,note:'',persisted:false,firstConversationAt:0,...(message.jobClosed===true&&(platform==='zhaopin'||path==='/job_detail/'+message.jobId+'.html')?{jobClosed:true}:{})});}
      jobs.sort((a,b)=>{const timeA=a.firstConversationAt||Infinity,timeB=b.firstConversationAt||Infinity;if(timeA!==timeB)return timeA<timeB?-1:1;if(a.id==null)return b.id==null?0:1;if(b.id==null)return -1;return a.id<b.id?-1:a.id>b.id?1:0;});
      return {ok:true,data:{companyId,companyName:company?.name||(message.companyName||''),companyNote:company?.note??'',...(Array.isArray(company?.noteConflicts)&&company.noteConflicts.length?{companyNoteConflicts:company.noteConflicts}:{}),...(company?{companyPersisted:true,...(company.favorite===true?{companyFavorite:true}:{})}:{}),settings:{},jobs,currentJobId:current}};
    });
    if(message.type==='DB_GET'&&(fromUI||fromSite))return serialize(async()=>{
      const account=fromSite?(message.account===undefined?tabAccounts.get(sender.tab!.id):message.account):(message.account===undefined?await currentAccount():await resolveAccount(message.account));
      if(fromSite)await requireSiteAccount(account,sender);
      const snapshot=await data(account);
      if(fromUI)snapshot.accountNames=Object.fromEntries(await Promise.all(snapshot.accounts.map(async (id: string)=>[id,await meta(key(id,'accountName'),'')])));
      if(fromUI&&account){
        snapshot.sources=Object.keys(await platformAccounts(account));
        snapshot.syncIntervalSeconds=syncIntervalSeconds(await meta(key(account,'syncIntervalSeconds'),undefined));
        const activity=new Map<string,Set<number>>();
        const withMessages=new Set<string>();
        const latestMessages=await latestJobMessages(account,snapshot.jobs,snapshot.jobs,snapshot.conversations,{includeListPreview:true,activity,withMessages});
        snapshot.jobs=jobsWithStatusTimes(snapshot.jobs,snapshot.events).map(job=>{
          const latestMessage=latestMessages.get(job.id);
          const messageActivity=activity.get(job.id);
          return {...job,...(awaitingContact(job,withMessages)?{status:'awaiting_contact'}:{}),...(latestMessage?{latestMessage}:{}),...(messageActivity?.size?{messageActivity:[...messageActivity]}:{})};
        });
      }
      return {ok:true,data:snapshot};
    });
    if(message.type==='OPEN_DASHBOARD'&&fromSite){
      const account=message.account===undefined?tabAccounts.get(sender.tab!.id):message.account;
      if(typeof account!=='string'||!account)throw new Error('页面账号尚未识别，请稍后重试');
      await serialize(()=>requireSiteAccount(account,sender));
      const tab=await openDashboardTab(sender.tab!.windowId,account);
      return {ok:true,tabId:tab?.id};
    }
    if(message.type==='SAVE_JOB'&&(fromUI||fromSite))return serialize(async()=>{if(fromSite)await requireSiteAccount(message.account,sender);return saveJob(message,fromSite?siteOrigin(sender.url):null);});
    if(message.type==='SAVE_COMPANY_NOTE'&&(fromUI||fromSite))return serialize(async()=>{
      if(typeof message.account!=='string'||!message.account)throw new Error('请选择账号');
      const account=await resolveAccount(message.account);
      if(fromSite)await requireSiteAccount(account,sender);
      validateNote(message.note);
      const hasExpectedNote=Object.hasOwn(message,'expectedNote');
      if(hasExpectedNote)validateNote(message.expectedNote);
      const company=await noteCompany(account,message.companyId,message.companyName);
      if(hasExpectedNote&&(company.note??'')!==message.expectedNote)throw new Error('备注冲突：内容已更改，请刷新后重试');
      await commit([['companies','put',{...company,note:message.note,updatedAt:Date.now()}]]);
      return {ok:true};
    });
    if(message.type==='DELETE_COMPANY'&&(fromUI||fromSite))return serialize(async()=>{
      const account=await resolveAccount(message.account);
      if(fromSite)await requireSiteAccount(account,sender);
      const companyId=message.companyId;
      if(typeof companyId!=='string'||!companyId.startsWith(key(account,'company:')))throw new Error('无效公司 ID');
      const company=await op('companies','get',companyId);
      if(!company||company.account!==account||company.deleted)throw new Error('找不到当前账号的公司');
      if(Object.hasOwn(message,'expectedNote')&&(company.note??'')!==message.expectedNote)throw new Error('公司备注已更改，请关闭浮层后重新确认');
      const jobs=(await accountRows('jobs',account)).filter(job=>job.companyId===companyId&&!job.deleted);
      const changes=await deleteJobs(account,jobs,companyId);
      changes.push(['companies','put',{id:companyId,account,deleted:true,deletedAt:Date.now()}]);
      await commit(changes);
      return {ok:true};
    });
    if(message.type==='DELETE_JOB'&&(fromUI||fromSite))return serialize(async()=>{
      const account=await resolveAccount(message.account);
      if(fromSite)await requireSiteAccount(account,sender);
      if(!validJobId(account,message.jobId))throw new Error('无效 JD ID');
      const job=await op('jobs','get',message.jobId);
      if(!job||job.account!==account||job.deleted)throw new Error('找不到当前账号的 JD');
      if(Object.hasOwn(message,'expectedUpdatedAt')&&message.expectedUpdatedAt!==job.updatedAt)throw new Error('职位已更改，请刷新后重新删除');
      await commit(await deleteJobs(account,[job]));
      chrome.runtime.sendMessage?.({type:'FAVORITES_CHANGED',account})?.catch(()=>{});
      return {ok:true};
    });
    if(!fromUI)throw new Error('此操作仅可在扩展页面中使用');
    if(message.type==='SET_SYNC_INTERVAL')return serialize(async()=>{
      if(!validSyncInterval(message.intervalSeconds))throw new Error('请求间隔必须是 '+syncInterval.min+'–'+syncInterval.max+' 秒之间的整数');
      const account=await resolveAccount(message.account);
      await setMeta(key(account,'syncIntervalSeconds'),message.intervalSeconds);
      return {ok:true};
    });
    if(message.type==='SELECT_ACCOUNT')return serialize(async()=>{if(message.account===undefined)throw new Error('请选择账号');const a=await resolveAccount(message.account);await setMeta('activeAccount',a);return {ok:true};});
    if(message.type==='EXPORT')return serialize(async()=>{const a=await resolveAccount(message.account);const d=await data(a,true);d.messages=await accountRows('messages',a);const group=await accountSource(a).catch(()=>null);if(group)d.sourceGroup=group;const identities=await platformAccounts(a);if(identities.zhaopin)d.platformAccounts=identities;const result=message.jobIds===undefined?d:filterExportData(a,d,message.jobIds);return {ok:true,data:result};});
    if(message.type==='IMPORT')return serialize(()=>importBackup(message.json));
    if(message.type==='SET_STATUS')return serialize(async()=>{const a=await resolveAccount(message.account);if(message.status!=='auto'&&!validStatus(message.status))throw new Error('无效状态');await ensureStatusSchema(a);const j=await op('jobs','get',message.jobId);if(!j||j.account!==a||j.deleted)throw new Error('找不到当前账号的 JD');j.manualStatus=message.status==='auto'?null:message.status;j.manual=!!j.manualStatus;j.status=j.manualStatus||j.autoStatus||'unknown';j.updatedAt=Date.now();await op('jobs','put',j);await addEvent(a,j.id,j.status,'manual',message.status==='auto'?'恢复自动状态':'用户修订');return {ok:true};});
    if(['SYNC','STOP_SYNC'].includes(message.type)){
      const account=await serialize(()=>resolveAccount(message.account));
      // Reserve under the DB queue, but never hold that queue while waiting for page ACKs.
      let task;
      let intervalSeconds: number | undefined;
      const activityWindow=message.type==='SYNC'?message.activityWindow??null:null;
      if(activityWindow!==null&&!validActivityWindow(activityWindow))throw new Error('无效采集日期范围');
      if(message.type==='SYNC'){
        if(message.source!==undefined&&message.source!=='boss'&&message.source!=='zhaopin')throw new Error('无效采集来源');
        const tab=await chatTab(account,message.source);
        task=await serialize(async()=>{
          const previous=await syncTask(account);
          if(previous.running)throw new Error('该账号正在采集中');
          if(tabAccounts.get(tab.id)!==account)throw new Error('聊天页账号不匹配');
          intervalSeconds=syncIntervalSeconds(await meta(key(account,'syncIntervalSeconds'),undefined));
          const next={runId:crypto.randomUUID(),tabId:tab.id,activityWindow,running:true,complete:false,processed:0,failed:0,startedAt:Date.now(),updatedAt:Date.now(),message:'正在启动采集'};
          await setMeta(key(account,'sync'),next);return next;
        });
      }else{
        task=await serialize(async()=>{
          const current=await syncTask(account);
          if(!current.running)throw new Error('该账号当前没有运行中的采集');
          const next={...current,stopping:true,complete:false,message:'正在停止采集',updatedAt:Date.now()};
          await setMeta(key(account,'sync'),next);return next;
        });
      }
      try{
        const response=await chrome.tabs.sendMessage(task.tabId,{type:message.type,account,runId:task.runId,...(intervalSeconds===undefined?{}:{intervalSeconds,...(activityWindow?{activityWindow}:{})})});
        if(!response?.ok)throw new Error(response?.error||'网页未响应，请刷新聊天页');
        return {...response,runId:task.runId};
      }catch(error: any){
        await serialize(async()=>{
          const current=await meta(key(account,'sync'),{});
          if(current.runId===task.runId&&current.running)await setMeta(key(account,'sync'),{...current,running:false,complete:false,interrupted:true,message:String(error.message).slice(0,250),updatedAt:Date.now()});
        });
        throw error;
      }
    }
    throw new Error('未知操作');
  })().then(sendResponse).catch(error=>sendResponse({ok:false,error:String(error.message||error).slice(0,300)}));
  return true;
});
