export const bossOrigin = 'https://www.zhipin.com';
export const zhaopinOrigin = 'https://www.zhaopin.com';
export const zhaopinAccountOrigin = 'https://i.zhaopin.com';
export const mockOrigins = ['http://127.0.0.1:4173', 'http://localhost:4173'];
export const siteOrigins = [bossOrigin, zhaopinOrigin, zhaopinAccountOrigin, ...mockOrigins];
export type JobSource = 'boss' | 'zhaopin';
export const sourceLabels = {boss: 'BOSS直聘', zhaopin: '智联招聘'};

export function siteOrigin(value?: string) {
  try {
    const {origin} = new URL(value || '');
    return siteOrigins.includes(origin) ? origin : null;
  } catch {return null;}
}

export function sourceGroup(value?: string) {
  const origin = siteOrigin(value);
  return origin ? mockOrigins.includes(origin) ? 'mock' : 'real' : null;
}

export function pageSource(origin: string, path: string): JobSource {
  return origin === zhaopinOrigin || origin === zhaopinAccountOrigin || mockOrigins.includes(origin) && path.startsWith('/zhaopin/') ? 'zhaopin' : 'boss';
}

export function zhaopinPage(origin: string, path: string) {
  if (mockOrigins.includes(origin)) return /^\/zhaopin\/(?:jobs\/?|im\/?|jobdetail\/[\w-]+\.html?|favorites\/?)$/.test(path.replace(/\/$/, ''));
  if (origin === zhaopinOrigin) return /^\/(?:jobs\/?|recommend\/?|jobdetail\/[\w-]+\.html?|companydetail\/[\w-]+\.html?)$/.test(path);
  return origin === zhaopinAccountOrigin && /^\/(?:im\/?|ResumeCenter\/MyCollect\/Index\/?)$/i.test(path);
}

export function zhaopinChat(origin: string, path: string) {
  return origin === zhaopinAccountOrigin && /^\/im\/?$/.test(path) || mockOrigins.includes(origin) && /^\/zhaopin\/im\/?$/.test(path);
}

export function jobSource(token?: string, url?: string): JobSource {
  return token?.startsWith('zhaopin:') || siteOrigin(url) === zhaopinOrigin ? 'zhaopin' : 'boss';
}

export function jobLink(token: string, origin: string, previous?: string) {
  if (jobSource(token) === 'zhaopin') {
    const path = '/jobdetail/' + encodeURIComponent(token.slice('zhaopin:'.length)) + '.htm';
    return mockOrigins.includes(origin) ? origin + '/zhaopin' + path : zhaopinOrigin + path;
  }
  const oldOrigin = jobURL(previous) ? siteOrigin(previous) : null;
  return (oldOrigin || origin) + '/job_detail/' + encodeURIComponent(token) + '.html';
}

export function jobURL(value?: string) {
  try {
    const {origin, pathname} = new URL(value || '');
    const mock = mockOrigins.includes(origin);
    const boss = (mock || origin === bossOrigin) && /^\/job_detail\/[\w-]+\.html$/.test(pathname);
    const zhaopin = origin === zhaopinOrigin && /^\/jobdetail\/[\w-]+\.html?$/.test(pathname) || mock && /^\/zhaopin\/jobdetail\/[\w-]+\.html?$/.test(pathname);
    return boss || zhaopin ? origin + pathname : '';
  } catch {return '';}
}
