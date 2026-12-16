import { test, expect } from '@playwright/test';
import type { Catalog, MaterialType } from '../../src/content/model.js';
import { readFile } from 'node:fs/promises';

const names = ['논리회로실험', '생명과학', '전자회로2', '자료구조', '기계학습기초'];
const catalog: Catalog = {
  version: 1,
  courses: names.map((name, i) => ({ id: `c${i}`, name, repo: 'fixture', semester: '2026-2' })),
  groups: names.map((_, i) => ({ id: `g${i}`, courseId: `c${i}`, title: i === 0 ? '실험01' : '10월 12일', sourcePath: 'fixture', kind: i === 0 ? 'experiment' : 'date', date: i === 0 ? null : '2026-10-12', order: i })),
  documents: names.flatMap((name, i) => [
    { id: `d${i}`, courseId: `c${i}`, groupId: `g${i}`, title: `${name} 정리노트`, type: (['note', 'note', 'explanation', 'interactive', 'other'] as MaterialType[])[i]!, sourcePath: 'fixture', url: `/content/${i}.html`, listed: true },
    { id: `hidden${i}`, courseId: `c${i}`, groupId: `g${i}`, title: '본문전용검색어', type: 'other' as const, sourcePath: 'hidden', url: `/content/hidden${i}.html`, listed: false },
  ]),
};
async function open(page: import('@playwright/test').Page) {
  await page.route('**/catalog.json', route => route.fulfill({ json: catalog }));
  await page.goto('/');
}
test('searches catalog metadata and excludes linked-only content', async ({ page }) => {
  await open(page);
  const search = page.getByRole('searchbox', { name: '자료 검색' });
  for (const query of ['2026-10-12', '실험01', '정리노트 전자회로2']) {
    await search.fill(query);
    await expect(page.getByRole('link', { name: /정리노트/ }).first()).toBeVisible();
  }
  await search.fill('본문전용검색어');
  await expect(page.getByText('찾는 자료가 없어요')).toBeVisible();
  await page.getByRole('button', { name: '검색어 지우기' }).click();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('heading', {name: '모든 수업'})).toBeVisible();
  await expect(page.getByRole('button', {name: '수업 더 보기'})).toBeVisible();
});

test('supports Korean composition and displays the repository for a selected course', async ({ page }) => {
  await open(page);
  await page.getByRole('button', {name: '생명과학', exact:true}).click();
  await expect(page.locator('#course-repository')).toHaveText('fixture');
  await expect(page.locator('#course-repository')).toBeVisible();
  const search = page.getByRole('searchbox');
  await search.focus();
  const whileComposing = await search.evaluate((input: HTMLInputElement) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.value = '생명과학 정리노트';
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    const heading = document.querySelector('#list-heading')?.textContent;
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    return heading;
  });
  expect(whileComposing).toBe('생명과학');
  await expect(page.getByRole('heading', {name:'검색 결과'})).toBeVisible();
  await expect(page.locator('#course-repository')).toBeHidden();
});

test('empty_and_error_states retry malformed and failed catalog', async ({ page }) => {
  let requests = 0;
  await page.route('**/catalog.json', route => ++requests === 1 ? route.fulfill({ status: 500 }) : requests === 2 ? route.fulfill({ json: { version: 1, courses: [{}], groups: [], documents: [] } }) : route.fulfill({ json: catalog }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('자료 목록을 불러오지 못했습니다');
  await page.getByRole('button', { name: '다시 시도' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: '다시 시도' }).click();
  await expect(page.getByRole('heading', { name: '모든 수업' })).toBeVisible();
  await expect(page.locator('#material-list a')).toHaveCount(4);
});
test('generated fixture catalog is served by Vite without route mocks', async ({ page }) => {
  await page.goto('/');
  for (const name of names) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
  const response = await page.request.get('/catalog.json');
  const built = await response.json() as Catalog;
  const original = await page.request.get(built.documents[0]!.url);
  expect(original.ok()).toBe(true);
  expect(await original.text()).toContain('합성');
});

test('downloads review sheets and answers without leaving the lesson list', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto('/');

  const search = page.getByRole('searchbox');
  await search.fill('기계학습기초');
  const review = page.getByRole('link', { name: /복습문제 · 열기$/ });
  const pdf = page.getByRole('link', { name: /복습문제 PDF 다운로드$/ });
  const answer = page.getByRole('link', { name: /복습문제 해설지 PDF 다운로드$/ });
  await expect(review).toHaveAttribute('href', /^\/content\/ml-basics\/.*\.html$/);
  await expect(pdf).toHaveAttribute('href', /^\/content\/ml-basics\/.*\/\.pack\/.*\.pdf$/);
  const before = page.url();
  for (const [link, suffix] of [[pdf, '문제'], [answer, '답안']] as const) {
    const filename = `복습문제_1001_트리 순회-${suffix}.pdf`;
    await expect(link).toHaveAttribute('download', filename);
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    // Browser and filesystem sanitization can replace spaces and decompose Unicode.
    expect([filename, filename.replaceAll(' ', '_')]).toContain(download.suggestedFilename().normalize('NFC'));
    expect(await readFile((await download.path())!, 'utf8')).toBe(`%PDF-1.4\n${suffix}\n`);
  }
  await expect(page).toHaveURL(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  expect(await page.evaluate(() => localStorage.getItem('study-hub:recent:v1'))).toBeNull();

  await search.fill('전자회로2 복습문제');
  await page.locator('#type-filter').selectOption('review');
  await expect(review).toHaveCount(0);
  await expect(pdf).toBeVisible();
  await expect(answer).toBeVisible();
  await search.fill('생명과학');
  await expect(pdf).toHaveCount(0);
  await expect(answer).toHaveCount(0);
});

test('displays and searches an automatic description unless a manual description exists', async ({ page }) => {
  const copy: Catalog = {
    version: 1,
    courses: [{id: 'data-structures', name: '자료구조', repo: 'fixture', semester: '2026-2'}],
    groups: [
      {id: 'g1105', courseId: 'data-structures', kind: 'date', date: '2026-11-05', sourcePath: '복습노트/1105', order: 1, title: '자동 제목', description: '탐색과 삽입 · 삭제와 시간복잡도'},
      {id: 'g1109', courseId: 'data-structures', kind: 'date', date: '2026-11-09', sourcePath: '복습노트/1109', order: 0, title: '자동 제목', description: '덮어쓸 자동 소개'},
    ],
    documents: ['1105', '1109'].map(day => ({id: `d${day}`, courseId: 'data-structures', groupId: `g${day}`, type: 'note', title: '정리노트', sourcePath: `복습노트/${day}/정리노트.html`, url: `/content/${day}.html`, listed: true})),
  };
  await page.route('**/catalog.json', route => route.fulfill({ json: copy }));
  await page.goto('/');
  const tree = page.locator('article').filter({ has: page.getByRole('heading', { name: '이진 탐색 트리', exact: true }) });
  await expect(tree.getByText('탐색과 삽입 · 삭제와 시간복잡도', { exact: true })).toBeVisible();
  await expect(page.getByText('우선순위 큐란 · 우선순위 큐 ADT와 최소·최대', { exact: true })).toBeVisible();
  await expect(page.getByText('덮어쓸 자동 소개')).toHaveCount(0);
  await page.getByRole('searchbox').fill('시간복잡도');
  await expect(page.locator('#material-list article')).toHaveCount(1);
  await expect(tree).toBeVisible();
});

for (const malformed of ['duplicate course', 'duplicate group', 'duplicate document', 'cross-course group']) test(`rejects ${malformed} and retries`, async ({ page }) => {
  const invalid = structuredClone(catalog);
  if (malformed === 'duplicate course') invalid.courses.push(invalid.courses[0]!);
  if (malformed === 'duplicate group') invalid.groups.push(invalid.groups[0]!);
  if (malformed === 'duplicate document') invalid.documents.push(invalid.documents[0]!);
  if (malformed === 'cross-course group') invalid.documents[0]!.groupId = invalid.groups[1]!.id;
  let retry = false;
  await page.route('**/catalog.json', route => { const value = retry ? catalog : invalid; retry = true; return route.fulfill({ json: value }); });
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('자료 목록을 불러오지 못했습니다');
  await page.getByRole('button', { name: '다시 시도' }).click();
  await expect(page.getByRole('heading', { name: '모든 수업' })).toBeVisible();
  await expect(page.locator('#material-list a')).toHaveCount(4);
});
test('displays check and comic material type labels for 확인문제 and 학습만화', async ({ page }) => {
  const withTypes = structuredClone(catalog);
  withTypes.documents.push(
    {
      id: 'd-check',
      courseId: 'c3',
      groupId: 'g3',
      title: '자료구조 확인문제',
      type: 'check',
      sourcePath: '복습노트/1102/확인문제_1102_Tree.html',
      url: '/content/check.html',
      listed: true,
    },
    {
      id: 'd-comic',
      courseId: 'c1',
      groupId: 'g1',
      title: '생명과학 1112 학습만화',
      type: 'comic',
      sourcePath: '복습노트/1112/학습만화_1112_Nervous_and_Sensory_Systems.html',
      url: '/content/comic.html',
      listed: true,
    },
  );
  await page.route('**/catalog.json', route => route.fulfill({ json: withTypes }));
  await page.goto('/');
  const type = page.getByLabel('자료 유형');
  for (const [value, label] of [['check','확인문제'],['comic','학습만화']] as const) {
    await type.selectOption(value);
    await expect(page.locator('#material-list a')).toHaveCount(1);
    await expect(page.locator('#material-list a')).toHaveText(label);
  }
});

test('interleaves dated forecast groups between chapter end dates and labels root badges', async ({ page }) => {
  const forecastCatalog: Catalog = {
    version: 1,
    courses: [{ id: 'life-science', name: '생명과학', repo: 'jjundev/ajou-life-science', semester: '2026-2' }],
    groups: [
      { id: 'g-1119', courseId: 'life-science', title: '호흡계와 순환계', sourcePath: '복습노트/1119', kind: 'date', date: '2026-11-19', order: 0 },
      { id: 'g-ch12', courseId: 'life-science', title: '12장', sourcePath: '웹과제예상/12장', kind: 'supplement', date: '2026-11-17', order: 1 },
      { id: 'g-1117', courseId: 'life-science', title: '신경계와 감각계', sourcePath: '복습노트/1117', kind: 'date', date: '2026-11-17', order: 2 },
      { id: 'g-cheat', courseId: 'life-science', title: '커닝페이퍼', sourcePath: '웹과제예상/커닝페이퍼', kind: 'supplement', date: null, order: 3 },
    ],
    documents: [
      { id: 'd-1119', courseId: 'life-science', groupId: 'g-1119', title: '정리노트 1119', type: 'note', sourcePath: '복습노트/1119/정리노트.html', url: '/content/life-science/1119.html', listed: true },
      { id: 'd-ch12', courseId: 'life-science', groupId: 'g-ch12', title: '생명과학 복습문제 12장 · 연습형 (v1)', type: 'review', sourcePath: '웹과제예상/12장/복습문제_12장_웹과제예상_v1.html', url: '/content/life-science/ch12.html', listed: true },
      { id: 'd-1117', courseId: 'life-science', groupId: 'g-1117', title: '정리노트 1117', type: 'note', sourcePath: '복습노트/1117/정리노트.html', url: '/content/life-science/1117.html', listed: true },
      { id: 'd-cheat', courseId: 'life-science', groupId: 'g-cheat', title: '12장 커닝페이퍼', type: 'other', sourcePath: '웹과제예상/커닝페이퍼/12장/cheatsheet_12장.html', url: '/content/life-science/cheat.html', listed: true },
    ],
  };
  await page.route('**/catalog.json', route => route.fulfill({ json: forecastCatalog }));
  await page.goto('/');

  await expect(page.locator('#material-list article h3')).toHaveText([
    '호흡계와 순환계',
    '12장',
    '신경계와 감각계',
    '커닝페이퍼',
  ]);
  await expect(page.locator('#material-list article .group-date')).toHaveText([
    '11.19 수업',
    '웹과제예상 · 11.17',
    '11.17 수업',
    '웹과제예상',
  ]);

  await page.locator('#sort-order').selectOption('oldest');
  await expect(page.locator('#material-list article h3')).toHaveText([
    '신경계와 감각계',
    '12장',
    '호흡계와 순환계',
    '커닝페이퍼',
  ]);
});

test('renders weakness note groups with root badges, search filter, and no lesson-copy collision', async ({ page }) => {
  const weaknessCatalog: Catalog = {
    version: 1,
    courses: [{ id: 'life-science', name: '생명과학', repo: 'jjundev/ajou-life-science', semester: '2026-2' }],
    groups: [
      { id: 'g-w1214', courseId: 'life-science', title: '1214 맞춤 약점노트 — 7장–18장 시험 복기', description: '최우선 약점 2가지 · 혈압과 유속 구분', sourcePath: '약점노트/1214', kind: 'supplement', date: '2026-12-14', order: 0 },
      { id: 'g-w1112', courseId: 'life-science', title: '1112 맞춤 약점노트 — 시냅스 기준', description: '전뉴런 방출 · 후뉴런 수용체', sourcePath: '약점노트/1112', kind: 'supplement', date: '2026-11-12', order: 1 },
      { id: 'g-1112', courseId: 'life-science', title: '원래 제목', sourcePath: '복습노트/1112', kind: 'date', date: '2026-11-12', order: 2 },
    ],
    documents: [
      { id: 'd-w1214-note', courseId: 'life-science', groupId: 'g-w1214', title: '생명과학 정리노트 1214 (v1)', type: 'note', sourcePath: '약점노트/1214/정리노트_1214_Weakness_Exam7_18_v1.html', url: '/content/life-science/w1214-note.html', listed: true },
      { id: 'd-w1214-review', courseId: 'life-science', groupId: 'g-w1214', title: '생명과학 복습문제 1214 (v1)', type: 'review', sourcePath: '약점노트/1214/복습문제_1214_Weakness_Exam7_18_v1.html', url: '/content/life-science/w1214-review.html', listed: true },
      { id: 'd-w1112-note', courseId: 'life-science', groupId: 'g-w1112', title: '생명과학 정리노트 1112', type: 'note', sourcePath: '약점노트/1112/정리노트_1112_Weakness.html', url: '/content/life-science/w1112-note.html', listed: true },
      { id: 'd-1112-note', courseId: 'life-science', groupId: 'g-1112', title: '생명과학 정리노트 1112', type: 'note', sourcePath: '복습노트/1112/정리노트_1112.html', url: '/content/life-science/1112-note.html', listed: true },
    ],
  };
  await page.route('**/catalog.json', route => route.fulfill({ json: weaknessCatalog }));
  await page.goto('/');

  await expect(page.locator('#material-list article h3')).toHaveText([
    '1214 맞춤 약점노트 — 7장–18장 시험 복기',
    '1112 맞춤 약점노트 — 시냅스 기준',
    '뉴런과 시냅스',
  ]);
  await expect(page.locator('#material-list article .group-date')).toHaveText([
    '약점노트 · 12.14',
    '약점노트 · 11.12',
    '11.12 수업',
  ]);

  await page.getByRole('searchbox', { name: '자료 검색' }).fill('약점노트');
  await expect(page.locator('#material-list article')).toHaveCount(2);
});

test('renders ml-basics midterm and final review PDF download links with clean localized labels', async ({ page }) => {
  const examCatalog: Catalog = {
    version: 1,
    courses: [{ id: 'ml-basics', name: '기계학습기초', repo: 'jjundev/ajou-ml-basics', semester: '2026-2' }],
    groups: [
      {
        id: 'g-final',
        courseId: 'ml-basics',
        title: '기말고사복습',
        sourcePath: '복습노트/기말고사복습',
        kind: 'supplement',
        date: null,
        order: 0,
        reviewPdfs: [
          '복습노트/기말고사복습/예상문제_기말고사복습-문제.pdf',
          '복습노트/기말고사복습/예상문제_기말고사복습-문제-한국어.pdf',
        ],
      },
      {
        id: 'g-midterm',
        courseId: 'ml-basics',
        title: '중간고사복습',
        sourcePath: '복습노트/중간고사복습',
        kind: 'supplement',
        date: null,
        order: 1,
        reviewPdfs: ['복습노트/중간고사복습/복습문제v2_중간고사복습-문제.pdf'],
      },
    ],
    documents: [
      {
        id: 'd-final-review',
        courseId: 'ml-basics',
        groupId: 'g-final',
        title: '기말고사 예상문제',
        type: 'review',
        sourcePath: '복습노트/기말고사복습/예상문제_기말고사복습.html',
        url: '/content/ml-basics/final.html',
        listed: true,
      },
    ],
  };
  await page.route('**/catalog.json', route => route.fulfill({ json: examCatalog }));
  await page.goto('/');

  const finalRow = page.locator('article').filter({ has: page.getByRole('heading', { name: '기말고사복습', exact: true }) });
  const finalPdfs = finalRow.locator('a[download]');
  await expect(finalPdfs).toHaveText([
    '복습문제 PDF · 예상문제_기말고사복습',
    '복습문제 PDF · 예상문제_기말고사복습-한국어',
  ]);
  await expect(finalPdfs.nth(0)).toHaveAttribute('download', '예상문제_기말고사복습-문제.pdf');
  await expect(finalPdfs.nth(1)).toHaveAttribute('download', '예상문제_기말고사복습-문제-한국어.pdf');

  const midtermRow = page.locator('article').filter({ has: page.getByRole('heading', { name: '중간고사복습', exact: true }) });
  const midtermPdf = midtermRow.locator('a[download]');
  await expect(midtermPdf).toHaveText('복습문제 PDF');
  await expect(midtermPdf).toHaveAttribute('download', '복습문제v2_중간고사복습-문제.pdf');
});
