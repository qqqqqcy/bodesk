import {useEffect, useMemo, useState} from 'react';
import {api, errorText} from './api.ts';
import type {ExternalRecord} from '../../extension/src/types.ts';
import type {MockConfig} from './types.ts';
import type {zhaopinFixture} from '../zhaopin.ts';

type Fixture = Omit<ReturnType<typeof zhaopinFixture>, 'messages'> & {favorites: string[]};

export function Zhaopin({config}: {config: MockConfig}) {
  const pathname = location.pathname;
  const chat = /^\/zhaopin\/im\/?$/.test(pathname);
  const favoritesPage = /^\/zhaopin\/favorites\/?$/.test(pathname);
  const detailId = /\/jobdetail\/([\w-]+)\.html?$/.exec(pathname)?.[1];
  const [fixture, setFixture] = useState<Fixture>();
  const [selected, setSelected] = useState<number>(chat ? -1 : 0);
  const [notice, setNotice] = useState('');
  const [timelineMap, setTimelineMap] = useState<Record<string, ExternalRecord[]>>({});
  useEffect(() => {
    void api<Fixture>('/__mock/zhaopin').then(setFixture).catch(error => setNotice(errorText(error)));
    return () => {delete window.$session; delete window.__INITIAL_STATE__;};
  }, []);

  const store = useMemo(() => ({state: {im: {activeTab: 'all', hasMoreSession: false, listLoading: false, listError: '', pageNo: 2,
    sessions: fixture?.sessions || [], currentSession: fixture?.sessions[selected], timelineMap, hasMoreMsg: false}},
    async dispatch(action: string, {session, endTime}: ExternalRecord) {
      if (action !== 'im/fetchServiceTimeline') throw new Error('未知模拟智联操作');
      return api<{list: ExternalRecord[]; isEndPage: boolean}>('/__mock/zhaopin/history?' + new URLSearchParams({sessionId: session.sessionId, endTime: String(endTime)}));
    },
  }), [fixture]);
  Object.assign(store.state.im, {currentSession: fixture?.sessions[selected], timelineMap});
  if (!fixture) return <p role="status">{notice || '正在载入智联模拟数据…'}</p>;

  window.$session = {hasLoginToken: true, userId: fixture.userId, user: {Name: config.user.name}};
  const position = (detailId ? fixture.positions.find(job => job.number === detailId) : fixture.positions[selected]) || fixture.positions[0];
  const favorite = fixture.favorites.includes(position.number);
  const jobDetail = {detailedPosition: position, detailedCompany: {companyName: position.companyName, companyId: position.companyId}};
  window.__INITIAL_STATE__ = {selectedJobId: position.number, jobDetail};

  async function openSession(index: number) {
    if (!fixture) return;
    setSelected(index);
    const {sessionId} = fixture.sessions[index];
    try {
      const {list} = await store.dispatch('im/fetchServiceTimeline', {session: {sessionId}, endTime: Date.now()});
      setTimelineMap(current => ({...current, [sessionId]: list}));
    } catch (error) {setNotice(errorText(error));}
  }

  async function toggleFavorite() {
    try {
      const next = await api<{favorites: string[]}>('/__mock/zhaopin/favorite', {number: position.number, favorite: !favorite});
      setFixture(current => current && {...current, favorites: next.favorites});
    } catch (error) {setNotice(errorText(error));}
  }

  return <>
    <header className="topbar"><strong>智联招聘</strong><a href="/zhaopin/jobs">职位搜索</a><a href="/zhaopin/im">消息</a><a href="/zhaopin/favorites">我的收藏</a><a href="/web/geek/chat">BOSS 模拟沟通</a></header>
    {!!notice && <p role="status">{notice}</p>}
    {chat ? <main className="zp-im-root lab" ref={node => {if (node) node.__vue__ = {$store: store};}}>
      <section aria-label="会话列表">
        {fixture.sessions.map((session, index) => <p key={session.sessionId}><button className="im-session-item" type="button" onClick={() => void openSession(index)}>{session.staffName} · {session.jobTitle}</button></p>)}
      </section>
      <section aria-label="聊天记录">
        {selected < 0 ? <p>选择一段会话</p> : <>
          <a href={'/zhaopin/jobdetail/' + fixture.sessions[selected].jobNumber + '.htm'}>查看职位详情</a>
          {(timelineMap[fixture.sessions[selected].sessionId] || []).map(message => <p key={message.id}>{message.content || message.listText}</p>)}
        </>}
      </section>
    </main> : favoritesPage ? <main className="main lab" ref={node => {if (node) node.__vue__ = {collectList: fixture.positions.filter(job => fixture.favorites.includes(job.number))};}}>
      {fixture.positions.filter(job => fixture.favorites.includes(job.number)).map(job => <p key={job.number}><a href={'/zhaopin/jobdetail/' + job.number + '.htm'}>{job.name}</a></p>)}
      {!fixture.favorites.length && <p>暂无收藏职位</p>}
    </main> : <main className="lab">
      {!detailId && <section aria-label="职位列表">{fixture.positions.map((job, index) => <p key={job.number}>
        <button type="button" className={index === selected ? 'job-card--active' : ''} onClick={() => setSelected(index)} ref={node => {if (node) node.__vue__ = {$props: {job}};}}>{job.name} · {job.companyName}</button>
      </p>)}</section>}
      <section className="job-detail-summary" ref={node => {if (node) node.__vue__ = {$props: {jobDetail}};}}>
        <h1>{position.name}</h1><p>{position.companyName} · <span className="job-detail-summary__salary">{position.salary}</span></p>
        <button type="button" className={'job-detail-summary__collection job-detail-summary__collection--' + (favorite ? 'on' : 'off')} onClick={() => void toggleFavorite()}>{favorite ? '已收藏' : '收藏'}</button>
        {!detailId && <p><a href={'/zhaopin/jobdetail/' + position.number + '.htm'}>打开职位详情</a></p>}
      </section>
    </main>}
  </>;
}
