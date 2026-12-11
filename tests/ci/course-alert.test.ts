import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { alertBody, findOpenAlert, planAlert, requestGitHubAlertApi } from '../../tools/ci/course-alert.js';

const issue = (courseId: string, failures: number, extra: object = {}) => ({
  number: 7, state: 'open', user: { login: 'github-actions[bot]' },
  body: alertBody(courseId, 'missing-checkpoint', failures, 'https://example.test/run'), ...extra,
});

test('opens once, counts repeated failures and closes after recovery', () => {
  expect(planAlert('failure')).toEqual({ action: 'create', failures: 1 });
  const open = findOpenAlert('circuits-2', [issue('ml-basics', 1), issue('circuits-2', 3)]);
  expect(open).toEqual({ number: 7, failures: 3 });
  expect(planAlert('failure', open)).toEqual({ action: 'update', number: 7, failures: 4 });
  expect(planAlert('success', open)).toEqual({ action: 'close', number: 7 });
  expect(planAlert('success')).toEqual({ action: 'none' });
});

test('trusts only open bot issues for the same course', () => {
  expect(findOpenAlert('circuits-2', [
    issue('circuits-2', 2, { user: { login: 'someone' } }),
    issue('circuits-2', 2, { pull_request: {} }),
    issue('circuits-2', 2, { state: 'closed' }),
    issue('circuits-2-extra', 2),
  ])).toBeUndefined();
  expect(() => findOpenAlert('circuits-2', {})).toThrow();
});

test('explains the stalled checkpoint case, checkpoint-save-failed, and the pre-publish case', () => {
  expect(alertBody('circuits-2', 'missing-checkpoint', 2, 'https://example.test/run'))
    .toMatch(/연속 실패: 2회[\s\S]*STUDY_HUB_COURSE_WORKER_BASELINES/);
  expect(alertBody('circuits-2', 'checkpoint-save-failed', 1, 'https://example.test/run'))
    .toMatch(/course-checkpoint-<과목>-<시도>[\s\S]*STUDY_HUB_COURSE_WORKER_BASELINES/);
  expect(alertBody('circuits-2', '', 1, 'https://example.test/run')).toContain('`before-publish`');
});

test('retries transient GitHub API errors in alert requests', async () => {
  let attempts = 0;
  const waits: number[] = [];
  const fetchFn: typeof fetch = async () => {
    attempts += 1;
    if (attempts < 3) return new Response('{}', { status: 502 });
    return new Response(JSON.stringify([{ number: 8 }]), { status: 200 });
  };
  const result = await requestGitHubAlertApi('tok', '/issues', 'GET', undefined, {
    fetchFn,
    sleepFn: async ms => { waits.push(ms); },
  });
  expect(result).toEqual([{ number: 8 }]);
  expect(attempts).toBe(3);
  expect(waits).toEqual([1000, 2000]);
});

test('alert job holds only issue and read permissions and no deployment secrets', async () => {
  const workflow = parse(await readFile('.github/workflows/study-hub-update.yml', 'utf8'));
  const job = workflow.jobs['course-alert'];
  expect(job.permissions).toEqual({ contents: 'read', issues: 'write' });
  expect(job.needs).toEqual(['dispatch', 'course']);
  expect(job.if).toContain('always()');
  expect(job.if).toContain("needs.dispatch.outputs.verify_only != 'true'");
  expect(JSON.stringify(job)).not.toMatch(/secrets\./);
  expect(job.steps.filter((step: any) => step.uses).every((step: any) => /@[a-f0-9]{40}$/.test(step.uses))).toBe(true);
});
