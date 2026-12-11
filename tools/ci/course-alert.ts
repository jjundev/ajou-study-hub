import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Opens one issue per course on the first failed publish, keeps a failure count while it stays open,
// and closes it with a comment once the course publishes again. Runs on plain Node with no dependencies.

const repository = 'jjundev/ajou-study-hub';
const writer = 'github-actions[bot]';
const docs = 'https://github.com/' + repository + '/blob/main/docs/operations/automatic-updates.md#실행-확인과-정지';

export type OpenAlert = { number: number; failures: number };
export type AlertPlan =
  | { action: 'none' }
  | { action: 'create'; failures: 1 }
  | { action: 'update'; number: number; failures: number }
  | { action: 'close'; number: number };

const marker = (courseId: string) => '<!-- study-hub-course-alert:' + courseId + ' ';

export function findOpenAlert(courseId: string, issues: unknown): OpenAlert | undefined {
  if (!Array.isArray(issues)) throw Error('Invalid issue list');
  for (const issue of issues) {
    if (!issue || issue.pull_request || issue.state !== 'open' || issue.user?.login !== writer ||
        typeof issue.body !== 'string' || !issue.body.startsWith(marker(courseId)) || !Number.isSafeInteger(issue.number)) continue;
    const failures = Number(/failures=(\d+) -->/.exec(issue.body)?.[1] ?? 1);
    return { number: issue.number, failures: Number.isSafeInteger(failures) && failures > 0 ? failures : 1 };
  }
  return undefined;
}

export function planAlert(result: 'success' | 'failure', open?: OpenAlert): AlertPlan {
  if (result === 'success') return open ? { action: 'close', number: open.number } : { action: 'none' };
  return open ? { action: 'update', number: open.number, failures: open.failures + 1 } : { action: 'create', failures: 1 };
}

function guidance(reason: string): string {
  if (!reason) return '게시 전 단계(원본 수집·빌드·브라우저 검증)에서 실패했습니다. 실행 로그의 실패 단계를 확인하세요.';
  if (reason === 'missing-checkpoint') {
    return '운영 중인 Worker 버전이 검증 기록에 없어 게시를 멈췄습니다. 이전 실행의 `publish-receipt.json`에서 후보·활성 버전을 대조한 뒤, ' +
      '확인된 버전을 `STUDY_HUB_COURSE_WORKER_BASELINES`에 등록하거나 검증된 버전으로 되돌리세요.';
  }
  if (reason === 'checkpoint-save-failed') {
    return 'Cloudflare 게시는 완료됐지만 GitHub 배포 기록 저장에 실패했습니다. 실행의 `course-checkpoint-<과목>-<시도>` 아티팩트에서 버전과 해시를 확인해 ' +
      '`STUDY_HUB_COURSE_WORKER_BASELINES`에 등록한 뒤 재실행하세요.';
  }
  if (reason.startsWith('outcome-unknown')) {
    return '게시 결과를 확인하지 못했습니다. 후보가 운영 중이면 다음 실행이 그 버전을 자동으로 인식해 이어서 게시합니다. ' +
      '같은 사유가 반복되면 `publish-receipt.json` 아티팩트를 확인하세요.';
  }
  if (reason.startsWith('rolled-back')) return '게시 후 공개 응답 확인에 실패해 이전 버전으로 되돌렸습니다. 운영 사이트는 이전 자료를 제공합니다.';
  return '실행 로그의 `CI_COURSE_PUBLISH_FAILED_OR_UNCONFIRMED` 줄에서 사유를 확인하세요.';
}

export function alertBody(courseId: string, reason: string, failures: number, runUrl: string): string {
  return [
    marker(courseId) + 'failures=' + failures + ' -->',
    '`' + courseId + '` 과목의 자동 게시가 실패하고 있습니다. 이 과목은 성공할 때까지 새 자료가 운영 사이트에 반영되지 않습니다.',
    '',
    '- 연속 실패: ' + failures + '회',
    '- 마지막 사유: `' + (reason || 'before-publish') + '`',
    '- 마지막 실행: ' + runUrl,
    '',
    guidance(reason),
    '',
    '다음 게시가 성공하면 이 이슈는 자동으로 닫힙니다. 자세한 절차: ' + docs,
  ].join('\n');
}

const retryDelaysMs = [1000, 2000, 4000] as const;
const maxRetryAfterMs = 15_000;

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryWaitMs(attempt: number, retryAfter: string | null): number {
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    return Math.min(Number(retryAfter.trim()) * 1000, maxRetryAfterMs);
  }
  return retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1];
}

export async function requestGitHubAlertApi(
  token: string,
  path: string,
  method = 'GET',
  data?: object,
  deps: { fetchFn?: typeof fetch; sleepFn?: (ms: number) => Promise<void> } = {},
): Promise<any> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleepFn = deps.sleepFn ?? (ms => delay(ms));
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      const response = await fetchFn('https://api.github.com/repos/' + repository + path, {
        method, body: data ? JSON.stringify(data) : undefined, redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      if (!response.ok) {
        if (attempt < retryDelaysMs.length && isRetryableStatus(response.status)) {
          await sleepFn(retryWaitMs(attempt, response.headers?.get?.('retry-after') ?? null));
          continue;
        }
        throw Error('GitHub API request failed');
      }
      return await response.json();
    } catch (error) {
      if (error instanceof Error && error.message === 'GitHub API request failed') throw error;
      if (attempt < retryDelaysMs.length) {
        await sleepFn(retryDelaysMs[attempt]);
        continue;
      }
      throw Error('GitHub API request failed');
    }
  }
  throw Error('GitHub API request failed');
}

const api = (token: string, path: string, method = 'GET', data?: object) =>
  requestGitHubAlertApi(token, path, method, data);

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { GH_TOKEN: token = '', COURSE_ID: courseId = '', COURSE_RESULT: result = '', PUBLISH_REASON: rawReason = '',
      GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run = '', GITHUB_RUN_ATTEMPT: attempt = '' } = process.env;
    if (!token || repo !== repository || !/^[a-z0-9-]{1,40}$/.test(courseId) || (result !== 'success' && result !== 'failure') ||
        !/^\d+$/.test(run) || !/^\d+$/.test(attempt)) throw Error();
    const reason = /^[a-z0-9:-]{0,80}$/.test(rawReason) ? rawReason : 'unexpected';
    const runUrl = 'https://github.com/' + repository + '/actions/runs/' + run + '/attempts/' + attempt;
    const open = findOpenAlert(courseId, await api(token, '/issues?state=open&per_page=100&creator=' + encodeURIComponent(writer)));
    const plan = planAlert(result, open);
    if (plan.action === 'create') {
      await api(token, '/issues', 'POST', { title: '[학습 허브] ' + courseId + ' 자동 게시 실패', body: alertBody(courseId, reason, 1, runUrl) });
    } else if (plan.action === 'update') {
      await api(token, '/issues/' + plan.number, 'PATCH', { body: alertBody(courseId, reason, plan.failures, runUrl) });
    } else if (plan.action === 'close') {
      await api(token, '/issues/' + plan.number + '/comments', 'POST', { body: '게시가 다시 성공했습니다: ' + runUrl });
      await api(token, '/issues/' + plan.number, 'PATCH', { state: 'closed', state_reason: 'completed' });
    }
    console.log(JSON.stringify({ courseId, result, action: plan.action }));
  } catch {
    console.error('CI_COURSE_ALERT_FAILED');
    process.exitCode = 1;
  }
}
