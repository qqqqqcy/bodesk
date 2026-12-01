import type {ExternalRecord} from '../extension/src/types.ts';

export function zhaopinFixture(account: string, now: number) {
  const userId = account === 'alpha' ? 101 : 202;
  const company = {companyName: '星河科技', companyId: 15002};
  const positions = [
    {...company, number: 'CCL150020J01', name: '前端工程师', salary: '18-26K', workCity: '北京', cityDistrict: '海淀区', education: '本科', workingExp: '3-5年', positionStatus: 3},
    {companyName: '智联示例公司', companyId: 15003, number: 'CCL150030J02', name: '数据工程师', salary: '16-23K', workCity: '北京', cityDistrict: '朝阳区', education: '本科', workingExp: '1-3年', positionStatus: 3},
  ];
  const talkTime = now - 60_000;
  const attachment = {id: 'zl-3', type: 'custom', cardType: '177', time: talkTime, fromMe: true, sendState: 'success', listText: '已发送附件简历'};
  const messages: Record<string, ExternalRecord[]> = {
    'mock-zl-session-1': [{id: 'zl-1', type: 'text', time: talkTime - 30_000, fromMe: true, sendState: 'success', content: '您好，我对前端工程师岗位很感兴趣。'},
      {id: 'zl-2', type: 'text', time: talkTime - 10_000, fromMe: false, content: '您好，可以发一份附件简历吗？'}, attachment],
    'mock-zl-session-2': [{id: 'zl-4', type: 'text', time: talkTime, fromMe: false, content: '你好，有兴趣了解一下这个岗位吗？'}],
  };
  const sessions = positions.map((position, index) => ({sessionId: 'mock-zl-session-' + (index + 1), companyId: position.companyId,
    companyName: index === 0 ? '星河' : position.companyName, jobNumber: position.number, jobTitle: position.name, salary: position.salary,
    staffName: index === 0 ? '顾女士' : '陆先生', staffId: 801 + index, address: position.cityDistrict, sendTime: talkTime,
    senderId: index === 0 ? userId : 802, unreadCount: 0, text: messages['mock-zl-session-' + (index + 1)].at(-1)?.content || attachment.listText}));
  return {userId, positions, sessions, messages};
}
