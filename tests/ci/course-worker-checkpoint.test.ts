import { expect, test } from 'vitest';
import {
  GitHubApiError,
  loadRecords,
  requestGitHubJson,
  saveCourseDeployment,
} from '../../tools/ci/course-worker-checkpoint.js';

const sha = 'a'.repeat(40);
const record = {
  courseId: 'life-science' as const,
  workerId: '2638a4fd95564b33803f50782a1e54f1',
  versionId: '200fa9a4-2284-4729-bb2d-e1e31f22b722',
  sourceSha: 'fd8304c34dbab068fa830ba278dd0e87fc5c6d31',
  bundleHash: '382f49dee41f43a677aa8547eff23557bdad2324715b55492c910ed109696186',
  catalogHash: '14dab4d2abbcbc561da88b12bea47fa2be6ca8c1b9578b9298f9505f561bc894',
};

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('retries only the status call on transient 5xx without creating duplicate deployments', async () => {
  const calls: string[] = [];
  const waits: number[] = [];
  let statusAttempts = 0;
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/deployments')) {
      return jsonResponse(201, {
        id: 8448283209,
        sha,
        creator: { login: 'github-actions[bot]' },
        environment: 'study-hub-life-science',
      });
    }
    if (url.endsWith('/deployments/8448283209/statuses')) {
      statusAttempts += 1;
      if (statusAttempts < 3) return jsonResponse(502, { message: 'Bad Gateway' });
      return jsonResponse(201, { id: 1, state: 'success' });
    }
    throw Error('Unexpected URL: ' + url);
  };

  const deploymentId = await saveCourseDeployment({
    id: 'life-science',
    token: 'tok',
    sha,
    run: '12345',
    attempt: '1',
    record,
    mode: 'verified',
    deps: { fetchFn, sleepFn: async ms => { waits.push(ms); } },
  });

  expect(deploymentId).toBe(8448283209);
  expect(calls.filter(url => url.endsWith('/deployments'))).toHaveLength(1);
  expect(calls.filter(url => url.endsWith('/deployments/8448283209/statuses'))).toHaveLength(3);
  expect(waits).toEqual([1000, 2000]);
});

test('does not retry non-retryable 4xx responses', async () => {
  let attempts = 0;
  const fetchFn: typeof fetch = async () => {
    attempts += 1;
    return jsonResponse(403, { message: 'Forbidden' });
  };

  await expect(requestGitHubJson('/deployments', 'tok', undefined, {
    fetchFn,
    sleepFn: async () => {},
  })).rejects.toMatchObject({ statusCode: '403' });
  expect(attempts).toBe(1);
});

test('reports step and status code when status retries are exhausted', async () => {
  const waits: number[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/deployments')) {
      return jsonResponse(201, {
        id: 99,
        sha,
        creator: { login: 'github-actions[bot]' },
        environment: 'study-hub-life-science',
      });
    }
    return jsonResponse(503, { message: 'secret provider text' }, { 'retry-after': '30' });
  };

  await expect(saveCourseDeployment({
    id: 'life-science',
    token: 'tok',
    sha,
    run: '12345',
    attempt: '1',
    record,
    mode: 'verified',
    deps: { fetchFn, sleepFn: async ms => { waits.push(ms); } },
  })).rejects.toMatchObject({
    name: 'Error',
    statusCode: '503',
    step: 'save-status',
  } satisfies Partial<GitHubApiError>);
  expect(waits).toEqual([15_000, 15_000, 15_000]);
});

test('loadRecords still ignores deployments without a bot-written success status', async () => {
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/deployments?')) {
      return jsonResponse(200, [
        { id: 100, creator: { login: 'github-actions[bot]' }, task: 'study-hub-verified-course', environment: 'study-hub-life-science', payload: record },
        { id: 99, creator: { login: 'github-actions[bot]' }, task: 'study-hub-verified-course', environment: 'study-hub-life-science', payload: { ...record, versionId: '62013f30-3c08-4532-b157-210e46c727c5' } },
      ]);
    }
    if (url.includes('/deployments/100/statuses')) return jsonResponse(200, []);
    if (url.includes('/deployments/99/statuses')) return jsonResponse(200, [{ state: 'success', creator: { login: 'github-actions[bot]' } }]);
    throw Error('Unexpected URL: ' + url);
  };

  const loaded = await loadRecords('life-science', 'tok', 'study-hub-verified-course', 'success', 5, {
    fetchFn,
    sleepFn: async () => {},
  });
  expect(loaded.map(item => item.versionId)).toEqual(['62013f30-3c08-4532-b157-210e46c727c5']);
});
