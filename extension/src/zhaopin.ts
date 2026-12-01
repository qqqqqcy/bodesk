import type {ExternalRecord} from './types.ts';
import {mockOrigins, zhaopinChat} from './sites.ts';
import {syncIntervalSeconds} from './sync-interval.ts';
import {validActivityWindow, withinActivityWindow} from './activity-window.ts';
import type {ActivityWindow} from './activity-window.ts';

const channel = 'boss-local-helper-v1';
const text = (value: unknown, length = 1200) => typeof value === 'string' ? value.trim().slice(0, length) : '';
const jobToken = (value: unknown) => typeof value === 'string' && /^[A-Z0-9_-]{1,150}$/i.test(value) ? 'zhaopin:' + value.toUpperCase() : '';
const timestamp = (value: unknown) => {
  const time = Number(value);
  return Number.isSafeInteger(time) && time > 0 ? time < 1e11 ? time * 1000 : time : 0;
};
const props = (selector: string) => document.querySelector(selector)?.__vue__?.$props;
const companyId = (value: unknown) => /^\d{1,20}$/.test(String(value || '')) ? String(value) : '';
const isMock = () => mockOrigins.includes(location.origin);
const store = () => document.querySelector('.zp-im-root')?.__vue__?.$store;

function currentUser() {
  const session = window.$session;
  if (session?.hasLoginToken !== true || !/^[1-9]\d{0,19}$/.test(String(session.userId))) return;
  if (typeof session.userId === 'number' && !Number.isSafeInteger(session.userId)) return;
  const uid = String(session.userId);
  const user = session.user || window.__INITIAL_STATE__?.user;
  return {uid, name: text(user?.Name || user?.name || document.querySelector('.c-login__top__name')?.textContent, 120)};
}

function jobDetails(position: ExternalRecord, company?: ExternalRecord) {
  return {
    jobId: jobToken(position.positionNumber || position.number || position.jobNumber),
    title: text(position.positionName || position.name || position.jobTitle, 200),
    companyName: text(company?.companyName || position.companyName, 180),
    zhaopinCompanyId: companyId(company?.companyId || position.companyId),
    zhaopinFullName: true,
    salary: text(position.salary || position.salaryReal, 100),
    location: text([position.positionWorkCity || position.workCity, position.positionCityDistrict || position.cityDistrict].filter(Boolean).join(' '), 100),
    experience: text(position.positionWorkingExp || position.workingExp, 100),
    degree: text(position.education, 100),
  };
}

function currentJob() {
  const initial = window.__INITIAL_STATE__;
  const active = props('.job-card--active')?.job;
  const summary = props('.job-detail-summary')?.jobDetail;
  const standalone = /\/jobdetail\/([\w-]+)\.html?$/i.exec(location.pathname)?.[1];
  const detail = summary || (standalone ? initial?.jobDetail : null);
  const position = detail?.detailedPosition;
  const job = position ? jobDetails(position, detail.detailedCompany) : null;
  const expected = jobToken(active?.number || standalone || initial?.selectedJobId);
  if (!job?.jobId || expected && job.jobId !== expected) return active ? jobDetails(active) : null;
  const collection = document.querySelector('.job-detail-summary__collection, .summary-planes__collection');
  const collected = text(collection?.textContent, 20).replace(/\s+/g, '');
  const favorite = collection?.classList.contains('job-detail-summary__collection--on') || /^(已收藏|取消收藏)$/.test(collected) ? true
    : collection?.classList.contains('job-detail-summary__collection--off') || collected === '收藏' ? false : undefined;
  const salary = text(document.querySelector('.job-detail-summary__salary, .summary-planes__salary')?.textContent, 100);
  const closed = /^(已下线|已关闭|已下架|职位已下线|职位已关闭|该职位已下线|已停止招聘)$/.test(text(document.querySelector('.job-detail-summary__status, .summary-planes__status, .job-offline')?.textContent, 70));
  const jobClosed = closed ? true : Number(position.positionStatus) === 3 ? false : undefined;
  return {...job, ...(salary ? {salary} : {}), ...(favorite === undefined ? {} : {favorite}), ...(jobClosed === undefined ? {} : {jobClosed})};
}

function sessionRow(session: ExternalRecord, uid: string) {
  const sessionId = text(session.sessionId || session.sessionid, 150);
  if (!/^[\w-]{1,150}$/.test(sessionId)) return null;
  const fromSelf = session.senderId && String(session.senderId) === uid ? true : session.senderId && session.staffId && String(session.senderId) === String(session.staffId) ? false : null;
  return {id: 'zhaopin:' + sessionId, jobId: jobToken(session.jobNumber), name: text(session.staffName, 100),
    companyName: text(session.companyName, 180), zhaopinCompanyId: companyId(session.companyId), jobTitle: text(session.jobTitle, 200),
    unread: Number(session.unreadCount) > 0, lastText: text(session.text), lastIsSelf: fromSelf, lastMessageAt: timestamp(session.sendTime)};
}

function cleanMessage(message: ExternalRecord, session: ExternalRecord) {
  const id = text(message.idServer || message.idClient || message.id, 150);
  if (!id || message.sendState === 'fail' || message.sendState === 'sending') return;
  const direction = message.fromMe === true || message.flow === 'out' ? 'out' : message.fromMe === false || message.flow === 'in' ? 'in' : 'unknown';
  const time = timestamp(message.time);
  const receiptTime = timestamp(session.msgReceiptTime || session.lastMessageReadTime);
  const isSystem = message.type !== 'text' && message.type !== 'image';
  let body = isSystem ? text(message.listText || message.listTitle || message.content, 6000) : text(message.content || message.body, 6000);
  if (isSystem && message.cardType === '177' && direction === 'out' && body === '已发送附件简历') body = '您的附件简历已发送给对方';
  const messageType = isSystem && /^(?:(?:面试邀请|面试邀约)(?:$|[：:，。！]|已)|.*邀请(?:您|你)参加(?:线上|线下)?面试)/.test(body) ? 'interview' : text(message.type, 40);
  return {id, time, direction, isSystem, text: body, messageType,
    status: direction === 'out' && time && receiptTime >= time ? 2 : direction === 'out' && message.sendState === 'success' ? 1 : null};
}

function cleanMessages(messages: ExternalRecord[], session: ExternalRecord) {
  return messages.map(message => cleanMessage(message, session)).filter(message => message !== undefined);
}

function collectRows() {
  const rows = document.querySelector('main.main, .main')?.__vue__?.collectList;
  if (!Array.isArray(rows)) return;
  return rows.map(item => ({...jobDetails(item.position || item), favorite: true})).filter(job => job.jobId && job.title && job.companyName);
}

function companyFavorites() {
  const base = window.__INITIAL_STATE__?.companyDetail?.companyBase;
  const companyName = text(base?.companyName, 180);
  const label = text(document.querySelector('.company-header__collect-text')?.textContent, 20);
  if (!companyName || !/^(收藏|已收藏|取消收藏)$/.test(label)) return;
  return [{companyName, zhaopinCompanyId: companyId(base.companyId), zhaopinFullName: true, favorite: label !== '收藏'}];
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, {once: true});
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function observeZhaopin() {
  const post = (data: ExternalRecord) => window.postMessage({channel, direction: 'to-extension', data}, location.origin);
  let identity: {uid: string; hash: Promise<string>} | undefined;
  let observing = false;
  const observations = new Map<string, string>();
  let activeRun: {id: string; account: string; controller: AbortController} | undefined;
  let inFlight = false;
  let lastRequest = -Infinity;
  let blockedUntil = 0;
  let requestCount = 0;
  const pending = new Map<string, (result: ExternalRecord) => void>();

  async function account() {
    const user = currentUser();
    if (!user) return;
    if (identity?.uid !== user.uid) {
      observations.clear();
      const bytes = new TextEncoder().encode((isMock() ? 'zhaopin:mock:' : 'zhaopin:') + user.uid);
      identity = {uid: user.uid, hash: crypto.subtle.digest('SHA-256', bytes).then(hash => [...new Uint8Array(hash)].slice(0, 12).map(value => value.toString(16).padStart(2, '0')).join(''))};
    }
    const id = await identity.hash;
    if (currentUser()?.uid === user.uid) return {...user, id};
  }

  function publishOnce(data: ExternalRecord) {
    const fingerprint = JSON.stringify(data);
    if (observations.get(data.type) === fingerprint) return;
    observations.set(data.type, fingerprint);
    post(data);
  }

  if (/^\/ResumeCenter\/MyCollect\/Index\/?$/i.test(location.pathname)) {
    const nativeOpen = XMLHttpRequest.prototype.open;
    const observations = new WeakMap<XMLHttpRequest, EventListener>();
    XMLHttpRequest.prototype.open = function(method: string, address: string | URL, ...args: unknown[]) {
      const previous = observations.get(this);
      if (previous) this.removeEventListener('loadend', previous);
      Reflect.apply(nativeOpen, this, [method, address, ...args]);
      try {
        const url = new URL(address, location.origin);
        if (method.toUpperCase() !== 'GET' || url.origin !== 'https://cgate.zhaopin.com' || url.pathname !== '/behavior/userforward/cancelPositionCollect') return;
        const jobs = (url.searchParams.get('numbers') || '').split(',').map(jobToken).filter(Boolean);
        if (!jobs.length) return;
        const startedWith = account();
        const loaded = async () => {
          if (this.status !== 200 || (this.responseType === 'json' ? this.response : JSON.parse(this.responseText))?.statusCode !== 200) return;
          const user = await startedWith;
          if (user && currentUser()?.uid === user.uid) post({type: 'FAVORITES', account: user.id, accountName: user.name, rows: jobs.map(jobId => ({jobId, favorite: false}))});
        };
        const listener = () => {observations.delete(this); void loaded().catch(() => {});};
        observations.set(this, listener);
        this.addEventListener('loadend', listener, {once: true});
      } catch {}
    };
  }

  async function observe() {
    if (observing) return;
    observing = true;
    try {
      const user = await account();
      if (!user) {
        if (identity) {identity = undefined; observations.clear(); post({type: 'ACCOUNT_CLEARED'});}
        return;
      }
      const scope = {account: user.id, accountName: user.name};
      if (zhaopinChat(location.origin, location.pathname)) {
        const im = store()?.state?.im;
        if (!Array.isArray(im?.sessions)) return;
        const selected = im.currentSession;
        const active = selected ? sessionRow(selected, user.uid) : null;
        const rows = im.sessions.slice(0, 10000).map((session: ExternalRecord) => sessionRow(session, user.uid)).filter(Boolean);
        if (active && !rows.some((row: ExternalRecord) => row.id === active.id)) rows.push(active);
        publishOnce({...scope, type: 'SNAPSHOT', rows: rows.slice(0, 10000), selectedId: active?.id || ''});
        const messages = im.timelineMap?.[selected?.sessionId];
        if (active && Array.isArray(messages) && messages.length) {
          publishOnce({...scope, type: 'CONVERSATION', row: active, detail: {salary: text(selected.formatSalary || selected.salary, 100), location: text(selected.address, 100)}, messages: cleanMessages(messages.slice(-2000), selected), history: {observedEnd: im.hasMoreMsg === false}});
        }
      } else {
        const job = currentJob();
        if (job?.jobId && job.title && job.companyName) publishOnce({...scope, type: 'PAGE_CONTEXT', ...job});
        const favorites = collectRows();
        if (favorites) publishOnce({...scope, type: 'FAVORITES', rows: favorites});
        const companies = companyFavorites();
        if (companies) publishOnce({...scope, type: 'COMPANY_FAVORITES', rows: companies});
      }
    } finally {observing = false;}
  }

  async function persist(data: ExternalRecord) {
    const requestId = crypto.randomUUID();
    try {
      const response = await waitFor(new Promise<ExternalRecord>(resolve => {
        pending.set(requestId, resolve);
        post({...data, requestId});
      }), AbortSignal.timeout(12000));
      if (response.account !== data.account || response.runId !== data.runId || !response.ok) throw new Error(response.error || '本地数据库更新失败');
    } finally {pending.delete(requestId);}
  }

  async function run(command: ExternalRecord, user: NonNullable<Awaited<ReturnType<typeof account>>>, controller: AbortController) {
    const scope = {account: user.id, accountName: user.name, runId: command.runId};
    const signal = controller.signal;
    const activityWindow: ActivityWindow | null = command.activityWindow ?? null;
    const interval = syncIntervalSeconds(command.intervalSeconds) * 1000;
    let total = 0, processed = 0;
    let failed = 0;
    const progress = (running: boolean, message: string, complete = false) => persist({...scope, type: 'SYNC_PROGRESS', sync: {running, message, complete, processed, total, failed, coverage: '智联消息'}});
    const imStore = store();

    function verifyPage() {
      if (currentUser()?.uid !== user.uid || store() !== imStore) throw new Error('智联账号或页面已切换');
      if (imStore.state.im.activeTab !== 'all') throw new Error('请在智联消息页选择「全部」后开始采集');
    }

    async function request(action: string, payload: ExternalRecord): Promise<ExternalRecord> {
      signal.throwIfAborted();
      const remaining = isMock() ? 0 : Math.max(lastRequest + interval, blockedUntil) - performance.now();
      if (remaining > 0) {
        await progress(true, '智联采集限速等待中，可随时停止');
        await waitFor(new Promise(resolve => setTimeout(resolve, remaining)), signal);
      }
      signal.throwIfAborted();
      verifyPage();
      if (inFlight) throw new Error('上一次请求仍在结束，请稍后重试');
      lastRequest = performance.now();
      inFlight = true;
      const operation = Promise.resolve().then(() => imStore.dispatch(action, payload)).finally(() => {inFlight = false;});
      try {
        const response = await waitFor(operation, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
        verifyPage();
        if (!response || !Array.isArray(response.list)) throw new Error('智联接口返回结构异常');
        return response;
      } catch (error) {
        if (!signal.aborted && !isMock()) blockedUntil = performance.now() + 300000;
        throw error;
      } finally {
        if (++requestCount % 20 === 0 && !isMock()) blockedUntil = Math.max(blockedUntil, performance.now() + 20000);
      }
    }

    try {
      verifyPage();
      await progress(true, '正在读取智联会话列表');
      while (imStore.state.im.hasMoreSession) {
        const previousPage = imStore.state.im.pageNo;
        await request('im/getSessionList', {reset: false});
        const nextPage = imStore.state.im.pageNo;
        if (imStore.state.im.hasMoreSession && (!Number.isSafeInteger(previousPage) || !Number.isSafeInteger(nextPage) || nextPage <= previousPage)) throw new Error('智联会话分页未前进');
      }
      const sessions = new Map<string, {session: ExternalRecord; row: NonNullable<ReturnType<typeof sessionRow>>}>();
      for (const session of imStore.state.im.sessions as ExternalRecord[]) {
        const row = sessionRow(session, user.uid);
        if (row && (!activityWindow?.start || !row.lastMessageAt || row.lastMessageAt >= activityWindow.start)) sessions.set(row.id, {row, session});
      }
      total = sessions.size;
      for (const {row, session} of sessions.values()) {
        let pages = 0, endTime = Date.now();
        while (true) {
          const result = await request('im/fetchServiceTimeline', {session, endTime});
          if (typeof result.isEndPage !== 'boolean' || result.list.length > 2000) throw new Error('智联历史分页结构异常');
          const messages = cleanMessages(result.list, session);
          const oldest = Math.min(...result.list.map((message: ExternalRecord) => timestamp(message.time)));
          if (result.list.length && (oldest <= 0 || oldest > endTime)) throw new Error('智联历史分页时间无效');
          const serverReportsEnd = result.isEndPage || !result.list.length;
          const rangeCovered = !!activityWindow?.start && oldest < activityWindow.start;
          signal.throwIfAborted();
          await persist({...scope, type: 'CONVERSATION', row, detail: {salary: text(session.formatSalary || session.salary, 100), location: text(session.address, 100)},
            messages: activityWindow ? messages.filter(message => withinActivityWindow(message.time, activityWindow)) : messages,
            history: {runId: command.runId, pages: ++pages, serverReportsEnd, continuousFromStart: true, count: messages.length}});
          if (serverReportsEnd || rangeCovered) break;
          endTime = oldest - 1;
        }
        processed++;
        await progress(true, '已采集 ' + processed + ' / ' + total + ' 个智联会话');
      }
      await progress(false, signal.aborted ? '已停止智联采集' : '智联采集完成', !signal.aborted);
    } catch (error) {
      if (!signal.aborted) {
        failed++;
        if (!isMock()) blockedUntil = Math.max(blockedUntil, performance.now() + 60000);
        const message = error instanceof Error ? error.message.slice(0, 150) : '智联采集异常';
        await progress(false, message);
      } else await progress(false, '已停止智联采集');
    } finally {activeRun = undefined;}
  }

  window.addEventListener('message', async event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== channel || event.data.direction !== 'to-page') return;
    const command = event.data.data;
    if (command?.type === 'INGEST_ACK') {pending.get(command.requestId)?.(command); return;}
    if (command?.type === 'SNAPSHOT') {observations.clear(); void observe(); return;}
    if (command?.type !== 'SYNC' && command?.type !== 'STOP_SYNC') return;
    const reply = (ok: boolean, error?: string) => post({type: 'COMMAND_RESULT', commandId: command.commandId, ok, error});
    if (command.type === 'STOP_SYNC') {
      if (!activeRun || activeRun.id !== command.runId || activeRun.account !== command.account) {reply(false, '采集任务已结束'); return;}
      activeRun.controller.abort(); reply(true); return;
    }
    const user = await account();
    if (!user || user.id !== command.account || !zhaopinChat(location.origin, location.pathname)) {reply(false, '请登录并打开对应的智联消息页'); return;}
    if (!command.runId || activeRun || inFlight || command.activityWindow != null && !validActivityWindow(command.activityWindow)) {reply(false, '采集正在运行或范围无效'); return;}
    const im = store()?.state?.im;
    if (!Array.isArray(im?.sessions) || im.listLoading || im.listError || im.activeTab !== 'all') {reply(false, '请等待智联消息页的「全部」会话加载'); return;}
    if (!isMock() && performance.now() < blockedUntil) {reply(false, '智联采集正在冷却，请稍后重试'); return;}
    const controller = new AbortController();
    activeRun = {id: command.runId, account: user.id, controller};
    reply(true);
    void run(command, user, controller).catch(() => {});
  });
  setInterval(() => {if (!document.hidden) void observe();}, 1200);
  document.addEventListener('visibilitychange', () => {if (!document.hidden) void observe();});
  void observe();
}
