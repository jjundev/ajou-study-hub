import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isCourseId, type CourseId } from '../../config/course-workers.js';
import { courseWorkerPaths } from './course-build.js';
import type { CourseWorkerCheckpoint } from '../deploy/course-worker-release.js';
import { publicProductionUrl, workerVersionId } from '../deploy/worker-target.js';

const repository = 'jjundev/ajou-study-hub';
const origin = 'https://api.github.com/repos/' + repository;
const task = 'study-hub-verified-course';
const unconfirmedTask = 'study-hub-unconfirmed-course';
const writer = 'github-actions[bot]';
const retryDelaysMs = [1000, 2000, 4000] as const;
const maxRetryAfterMs = 15_000;

export type CheckpointStep =
  | 'validate'
  | 'load'
  | 'save-deployment'
  | 'save-status'
  | 'save-unconfirmed-deployment'
  | 'save-unconfirmed-status';

export class GitHubApiError extends Error {
  readonly statusCode: string;
  readonly step?: CheckpointStep;
  constructor(statusCode: string, step?: CheckpointStep) {
    super('GitHub API request failed');
    this.statusCode = statusCode;
    this.step = step;
  }
}

export type RequestDeps = {
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
};

function isCheckpoint(value: unknown, id: CourseId): value is CourseWorkerCheckpoint {
  const row = value as CourseWorkerCheckpoint;
  return !!row && row.courseId === id && /^[a-f0-9]{32}$/.test(row.workerId) &&
    workerVersionId.test(row.versionId) && /^[a-f0-9]{40}$/.test(row.sourceSha) &&
    /^[a-f0-9]{64}$/.test(row.bundleHash) && /^[a-f0-9]{64}$/.test(row.catalogHash);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryWaitMs(attempt: number, retryAfter: string | null): number {
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    return Math.min(Number(retryAfter.trim()) * 1000, maxRetryAfterMs);
  }
  return retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1];
}

export async function requestGitHubJson(
  path: string,
  token: string,
  data?: object,
  deps: RequestDeps = {},
): Promise<any> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleepFn = deps.sleepFn ?? (ms => delay(ms));
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      const response = await fetchFn(origin + path, {
        method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined, redirect: 'error',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        const status = response.status;
        if (attempt < retryDelaysMs.length && isRetryableStatus(status)) {
          await sleepFn(retryWaitMs(attempt, response.headers?.get?.('retry-after') ?? null));
          continue;
        }
        throw new GitHubApiError(String(status));
      }
      return await response.json();
    } catch (error) {
      if (error instanceof GitHubApiError) throw error;
      const code = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        ? 'timeout' : 'network';
      if (attempt < retryDelaysMs.length) {
        await sleepFn(retryDelaysMs[attempt]);
        continue;
      }
      throw new GitHubApiError(code);
    }
  }
  throw new GitHubApiError('network');
}

export async function loadRecords(
  id: CourseId,
  token: string,
  name: string,
  state: 'success' | 'error',
  limit: number,
  deps: RequestDeps = {},
): Promise<CourseWorkerCheckpoint[]> {
  const environment = 'study-hub-' + id;
  const entries = await requestGitHubJson('/deployments?per_page=100&environment=' + environment + '&task=' + name, token, undefined, deps);
  if (!Array.isArray(entries)) throw new GitHubApiError('invalid', 'load');
  const records: CourseWorkerCheckpoint[] = [];
  const candidates = entries.filter(row => row && row.creator?.login === writer && row.task === name &&
    row.environment === environment && Number.isSafeInteger(row.id) && row.id > 0 && isCheckpoint(row.payload, id));
  for (const entry of candidates) {
    const statuses = await requestGitHubJson('/deployments/' + entry.id + '/statuses?per_page=1', token, undefined, deps);
    if (Array.isArray(statuses) && statuses[0]?.state === state && statuses[0]?.creator?.login === writer) {
      records.push(entry.payload);
    }
    if (records.length >= limit) break;
  }
  return records;
}

export async function saveCourseDeployment(input: {
  id: CourseId;
  token: string;
  sha: string;
  run: string;
  attempt: string;
  record: CourseWorkerCheckpoint;
  mode: 'verified' | 'unconfirmed';
  deps?: RequestDeps;
}): Promise<number> {
  const { id, token, sha, run, attempt, record, mode, deps = {} } = input;
  const environment = 'study-hub-' + id;
  const isVerified = mode === 'verified';
  const deployStep: CheckpointStep = isVerified ? 'save-deployment' : 'save-unconfirmed-deployment';
  const statusStep: CheckpointStep = isVerified ? 'save-status' : 'save-unconfirmed-status';
  let deployment: any;
  try {
    deployment = await requestGitHubJson('/deployments', token, {
      ref: sha,
      task: isVerified ? task : unconfirmedTask,
      auto_merge: false,
      required_contexts: [],
      environment,
      description: isVerified ? 'Public study course verified' : 'Public study course candidate live but unconfirmed',
      production_environment: true,
      payload: record,
    }, deps);
  } catch (error) {
    throw new GitHubApiError(error instanceof GitHubApiError ? error.statusCode : 'invalid', deployStep);
  }
  if (!Number.isSafeInteger(deployment?.id) || deployment.id < 1 || deployment.sha !== sha ||
      deployment.creator?.login !== writer || deployment.environment !== environment) {
    throw new GitHubApiError('invalid', deployStep);
  }
  const statusBody = isVerified
    ? {
      state: 'success',
      auto_inactive: false,
      environment,
      environment_url: publicProductionUrl,
      log_url: 'https://github.com/' + repository + '/actions/runs/' + run + '/attempts/' + attempt,
    }
    : {
      state: 'error',
      auto_inactive: false,
      environment,
      description: 'Postcheck did not confirm this live candidate',
      log_url: 'https://github.com/' + repository + '/actions/runs/' + run + '/attempts/' + attempt,
    };
  try {
    await requestGitHubJson('/deployments/' + deployment.id + '/statuses', token, statusBody, deps);
  } catch (error) {
    throw new GitHubApiError(error instanceof GitHubApiError ? error.statusCode : 'invalid', statusStep);
  }
  return deployment.id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let step: CheckpointStep = 'validate';
  const mode = process.argv[2];
  try {
    const id = process.env.COURSE_ID ?? '';
    const token = process.env.GH_TOKEN ?? '';
    if (!isCourseId(id) || !token || process.env.GITHUB_REPOSITORY !== repository ||
        process.env.GITHUB_REF !== 'refs/heads/main') throw new GitHubApiError('invalid', 'validate');
    // Only records this workflow's bot wrote, completed with the expected status, are trusted.
    if (mode === 'load') {
      step = 'load';
      const checkpoints = await loadRecords(id, token, task, 'success', 5);
      const seed = JSON.parse(process.env.COURSE_BASELINES || '{}')[id];
      if (isCheckpoint(seed, id)) checkpoints.push(seed);
      await writeFile('.local/course-checkpoints.json', JSON.stringify(checkpoints), { flag: 'wx', mode: 0o600 });
      const unconfirmed = await loadRecords(id, token, unconfirmedTask, 'error', 3);
      await writeFile('.local/course-unconfirmed.json', JSON.stringify(unconfirmed), { flag: 'wx', mode: 0o600 });
    } else if (mode === 'save-unconfirmed') {
      const sha = process.env.GITHUB_SHA ?? '';
      const run = process.env.GITHUB_RUN_ID ?? '';
      const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '';
      if (!/^[a-f0-9]{40}$/.test(sha) || !/^\d+$/.test(run) || !/^\d+$/.test(attempt)) throw new GitHubApiError('invalid', 'validate');
      const reportDir = courseWorkerPaths(process.cwd(), id).reportDir;
      const record: unknown = JSON.parse(await readFile(resolve(reportDir, 'unconfirmed.json'), 'utf8'));
      const receipt = JSON.parse(await readFile(resolve(reportDir, 'publish-receipt.json'), 'utf8'));
      // Record only our own promoted candidate that the receipt shows as the live version.
      if (!isCheckpoint(record, id) || receipt.status !== 'outcome-unknown' || receipt.candidateVersionId !== record.versionId ||
          receipt.active?.versionId !== record.versionId) throw new GitHubApiError('invalid', 'validate');
      step = 'save-unconfirmed-deployment';
      await saveCourseDeployment({ id, token, sha, run, attempt, record, mode: 'unconfirmed' });
    } else if (mode === 'save') {
      const sha = process.env.GITHUB_SHA ?? '';
      const run = process.env.GITHUB_RUN_ID ?? '';
      const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '';
      if (!/^[a-f0-9]{40}$/.test(sha) || !/^\d+$/.test(run) || !/^\d+$/.test(attempt)) throw new GitHubApiError('invalid', 'validate');
      const reportDir = courseWorkerPaths(process.cwd(), id).reportDir;
      const checkpoint: unknown = JSON.parse(await readFile(resolve(reportDir, 'checkpoint.json'), 'utf8'));
      const receipt = JSON.parse(await readFile(resolve(reportDir, 'publish-receipt.json'), 'utf8'));
      if (!isCheckpoint(checkpoint, id) || !['verified', 'unchanged'].includes(receipt.status) ||
          receipt.active?.versionId !== checkpoint.versionId) throw new GitHubApiError('invalid', 'validate');
      step = 'save-deployment';
      await saveCourseDeployment({ id, token, sha, run, attempt, record: checkpoint, mode: 'verified' });
    } else {
      throw new GitHubApiError('invalid', 'validate');
    }
  } catch (error) {
    const failedStep = error instanceof GitHubApiError && error.step ? error.step : step;
    const status = error instanceof GitHubApiError ? error.statusCode : 'invalid';
    console.error('CI_COURSE_CHECKPOINT_UNAVAILABLE step=' + failedStep + ' status=' + status);
    if (mode === 'save' && process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, 'reason=checkpoint-save-failed\n').catch(() => {});
    }
    process.exitCode = 1;
  }
}
