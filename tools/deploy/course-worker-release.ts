import { createHash } from 'node:crypto';
import { appendFile, cp, readFile, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { boundCourseIds, courseWorkers, isCourseId, workerProfile, type CourseId, type StaticWorkerProfile } from '../../config/course-workers.js';
import { catalogSlice, isCatalog } from '../../src/content/catalog-validation.js';
import { routingDescriptor, routingPath } from '../../src/worker/hub.js';
import { assertCourseWorkerProof, inspectCourseArtifact, type CourseWorkerProof, type CourseWorkerProofInput } from '../course-worker-proof.js';
import { readCourseArtifacts } from '../ci/verify-course-worker.js';
import { writeReport, type BuildReport } from '../content/report.js';
import { parseCourseWorkerSettings, readCourseWorkerTarget, type CourseWorkerSettings, type CourseWorkerTarget } from './course-worker-target.js';
import { workerVersionId, publicProductionUrl, readActiveDeployment, validatePublicSettings, type ActiveDeployment, type ReadOptions } from './worker-target.js';
import { anonymousProbe, encodedPath, PublicProbeError, verifyPublicFiles } from './public-release.js';
import { withProfiledWrangler, staticAssets, workerCompatibilityDate, uploadedVersion, waitForWorkerVersion } from './profiled-wrangler.js';
import type { Catalog } from '../../src/content/model.js';

type Fingerprint = Pick<CourseWorkerProof, 'bundleHash' | 'catalogHash' | 'sourceSha'>;
export type CourseWorkerCheckpoint = Fingerprint & { courseId: CourseId; workerId: string; versionId: string };
/** Which step left the outcome unconfirmed. Safe to log: fixed codes only. */
export type UnknownOutcomeReason =
  | 'upload-unconfirmed' | 'active-changed-before-promotion' | 'promotion-unconfirmed'
  | 'postcheck-error' | 'active-changed-after-postcheck' | 'rollback-precondition' | 'rollback-unconfirmed';
export type CourseWorkerReceipt = {
  status: 'verified' | 'unchanged' | 'rolled-back' | 'outcome-unknown';
  courseId: CourseId; previousVersionId: string; candidateVersionId?: string;
  active?: ActiveDeployment; checkpoint?: CourseWorkerCheckpoint;
  /** Set when the previous active version came from an unconfirmed candidate record instead of a verified checkpoint. */
  adoptedUnconfirmed?: true;
  reason?: UnknownOutcomeReason;
  probeFailure?: string;
};

/** Fixed, log-safe failure codes for errors thrown before a receipt exists. */
export class CoursePublishError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

type PublishOptions = {
  courseId: CourseId; proof: Fingerprint; checkpoint?: CourseWorkerCheckpoint;
  /**
   * A candidate this pipeline uploaded and promoted whose postcheck never confirmed it.
   * It may stand in for the previous checkpoint only while it is still the exact active version.
   */
  unconfirmed?: CourseWorkerCheckpoint;
  readTarget(): Promise<CourseWorkerTarget>; checkRouting(): Promise<void>;
  upload(target: CourseWorkerTarget): Promise<string>;
  promote(target: CourseWorkerTarget, version: string): Promise<void>;
  probe(): Promise<boolean>;
  probePrevious(checkpoint: CourseWorkerCheckpoint): Promise<boolean>;
  rollback(target: CourseWorkerTarget, version: string): Promise<void>;
};

export function createCourseWorkerConfig(id: CourseId, directory: string) {
  return { name: courseWorkers[id].name, main: './worker.mjs', compatibility_date: workerCompatibilityDate,
    workers_dev: false, preview_urls: false, assets: { ...staticAssets, directory } };
}

export async function assertProductionRouting(expected: StaticWorkerProfile, origin: string, request: typeof fetch = fetch): Promise<void> {
  try {
    await anonymousProbe(origin, { fetch: request })(routingPath, async response => {
      if (!response.ok || !isDeepStrictEqual(await response.json(), routingDescriptor(expected))) throw Error();
    });
  } catch {
    throw new CoursePublishError('routing-mismatch', 'Production routing does not match the selected profile');
  }
}

async function probePreviousCatalog(courseId: CourseId, checkpoint: CourseWorkerCheckpoint): Promise<boolean> {
  return anonymousProbe(publicProductionUrl, {})('/catalog.json', async response => {
    if (!response.ok) return false;
    const value: unknown = await response.json();
    if (!isCatalog(value)) return false;
    const digest = createHash('sha256').update(JSON.stringify(catalogSlice(value, courseId)) + '\n').digest('hex');
    return digest === checkpoint.catalogHash;
  });
}

export async function probeCourseFiles(origin: string, courseId: CourseId, catalog: Catalog, outputs: BuildReport['outputs'], request?: typeof fetch, onFailure?: (reason: string) => void): Promise<boolean> {
  const probe = anonymousProbe(origin, { fetch: request });
  try {
    const matches = await probe('/catalog.json', async response => {
      if (!response.ok) {
        if (response.status < 500 && ![408, 429].includes(response.status)) {
          onFailure?.(`catalog-http-${response.status}`);
          return false;
        }
        throw Error('Public catalog unavailable');
      }
      const value: unknown = await response.json().catch(() => undefined);
      if (!isCatalog(value)) {
        onFailure?.('catalog-invalid');
        return false;
      }
      if (!isDeepStrictEqual(catalogSlice(value, courseId), catalogSlice(catalog, courseId))) {
        onFailure?.('catalog-mismatch');
        return false;
      }
      return true;
    });
    if (!matches) return false;
    await verifyPublicFiles(probe, outputs.filter(row => row.path.startsWith('content/' + courseId + '/'))
      .map(row => ({ row, path: encodedPath(row.path) })));
    return true;
  } catch (error) {
    if (error instanceof PublicProbeError && error.definitive) {
      onFailure?.(`file-probe:${error.message}`);
      return false;
    }
    throw error;
  }
}

/**
 * Retries the public postcheck while a new version propagates. A transient (non-definitive) error is retried
 * like a mismatch; it only surfaces when the final attempt still cannot decide.
 */
export async function probeUntilConfirmed(check: () => Promise<boolean>, waits: readonly number[] = [0, 1000, 3000, 6000, 10000, 15000]): Promise<boolean> {
  let failure: { error: unknown } | undefined;
  for (const wait of waits) {
    await delay(wait);
    try {
      if (await check()) return true;
      failure = undefined;
    } catch (error) {
      failure = { error };
    }
  }
  if (failure) throw failure.error;
  return false;
}

function describesActive(record: CourseWorkerCheckpoint | undefined, target: CourseWorkerTarget): record is CourseWorkerCheckpoint {
  return !!record && record.courseId === target.courseId && record.workerId === target.workerId &&
    record.versionId === target.active.versionId && /^[a-f0-9]{64}$/.test(record.bundleHash) &&
    /^[a-f0-9]{64}$/.test(record.catalogHash) && /^[a-f0-9]{40}$/.test(record.sourceSha);
}

export async function publishCourseVersion(input: PublishOptions): Promise<CourseWorkerReceipt> {
  await input.checkRouting();
  const target = await input.readTarget();
  if (target.courseId !== input.courseId || target.workerName !== courseWorkers[input.courseId].name) {
    throw new CoursePublishError('wrong-target', 'Wrong course publish target');
  }
  const previousVersionId = target.active.versionId;
  // A verified checkpoint wins. Otherwise only a candidate this pipeline itself promoted, and which is still
  // the exact active version, may stand in; a version of unknown origin is never overwritten.
  const adopted = !describesActive(input.checkpoint, target) && describesActive(input.unconfirmed, target);
  const previous = adopted ? input.unconfirmed : input.checkpoint;
  const base = { courseId: input.courseId, previousVersionId, ...(adopted ? { adoptedUnconfirmed: true as const } : {}) };
  if (!describesActive(previous, target)) {
    throw new CoursePublishError('missing-checkpoint', 'Active course version is missing a verified checkpoint');
  }
  if (!await input.probePrevious(previous)) {
    throw new CoursePublishError('previous-catalog-mismatch', 'Active course version is missing a verified checkpoint');
  }
  if (previous.bundleHash === input.proof.bundleHash &&
      previous.catalogHash === input.proof.catalogHash && await input.probe()) {
    return { ...base, status: 'unchanged', active: target.active, checkpoint: { ...previous, sourceSha: input.proof.sourceSha } };
  }
  let candidateVersionId: string | undefined;
  async function reread() {
    const current = await input.readTarget();
    if (current.workerId !== target.workerId || current.accountId !== target.accountId || current.workerName !== target.workerName) {
      throw Error('Course Worker target changed');
    }
    return current;
  }
  const unknown = (reason: UnknownOutcomeReason, active?: ActiveDeployment): CourseWorkerReceipt =>
    ({ ...base, status: 'outcome-unknown', reason, candidateVersionId, active });
  try {
    const candidate = await input.upload(target);
    if (!workerVersionId.test(candidate) || candidate === previousVersionId) return unknown('upload-unconfirmed', (await reread()).active);
    candidateVersionId = candidate;
  } catch {
    return unknown('upload-unconfirmed', (await reread().catch(() => undefined))?.active);
  }
  await input.checkRouting();
  const before = await reread();
  if (!isDeepStrictEqual(before.active, target.active)) return unknown('active-changed-before-promotion', before.active);
  try {
    await input.promote(target, candidateVersionId);
  } catch {
    // The provider may have accepted the promotion before the command failed.
  }
  const readActive = async () => (await reread()).active;
  const deployed = await waitForWorkerVersion(readActive, before.active, candidateVersionId).catch(() => undefined);
  if (deployed?.versionId !== candidateVersionId) return unknown('promotion-unconfirmed', deployed);
  try {
    if (await input.probe()) {
      const verified = await reread();
      if (!isDeepStrictEqual(verified.active, deployed)) return unknown('active-changed-after-postcheck', verified.active);
      return { ...base, status: 'verified', candidateVersionId, active: verified.active,
        checkpoint: { courseId: input.courseId, workerId: target.workerId, versionId: candidateVersionId, ...input.proof } };
    }
  } catch {
    return unknown('postcheck-error', deployed);
  }
  const current = await reread().catch(() => undefined);
  if (!current || !isDeepStrictEqual(current.active, deployed)) return unknown('rollback-precondition', current?.active);
  try {
    await input.checkRouting();
    if (!isDeepStrictEqual((await reread()).active, deployed)) return unknown('rollback-precondition');
    await input.rollback(target, previousVersionId);
    const restored = await waitForWorkerVersion(readActive, deployed, previousVersionId);
    if (restored.versionId === previousVersionId && await input.probePrevious(previous)) return { ...base, status: 'rolled-back', candidateVersionId, active: restored, checkpoint: previous };
    return unknown('rollback-unconfirmed', restored);
  } catch {
    return unknown('rollback-unconfirmed', (await reread().catch(() => undefined))?.active);
  }
}

/**
 * The candidate is live but unconfirmed: record it so a later run can recognise its own promotion
 * instead of stalling on "missing checkpoint" forever.
 */
export function unconfirmedLiveCandidate(receipt: CourseWorkerReceipt, workerId: string, proof: Fingerprint): CourseWorkerCheckpoint | undefined {
  const version = receipt.candidateVersionId;
  if (receipt.status !== 'outcome-unknown' || !version || receipt.active?.versionId !== version) return undefined;
  return { courseId: receipt.courseId, workerId, versionId: version,
    sourceSha: proof.sourceSha, bundleHash: proof.bundleHash, catalogHash: proof.catalogHash };
}

const safeCodes = new Map<string, string>([
  ['Course is outside the deployed profile', 'outside-profile'],
  ['Invalid course Worker settings', 'invalid-settings'],
  ['Course Worker identity mismatch', 'worker-identity-mismatch'],
  ['Course Worker exposure could not be verified', 'worker-exposure-unverified'],
  ['Course Worker has a public route', 'worker-public-route'],
  ['Cloudflare active Worker version could not be verified', 'active-version-unreadable'],
  ['Cloudflare publish credentials required', 'missing-credentials'],
]);

/** Maps an error to a fixed code; provider text and paths never reach the log. */
export function publishFailureCode(error: unknown): string {
  if (error instanceof CoursePublishError) return error.code;
  return (error instanceof Error && safeCodes.get(error.message)) || 'unexpected';
}

export type CourseWorkerReleaseInput = CourseWorkerProofInput & {
  proof: CourseWorkerProof; settings: CourseWorkerSettings; profile: StaticWorkerProfile; checkpoint?: CourseWorkerCheckpoint;
  unconfirmed?: CourseWorkerCheckpoint; token?: string; readOptions?: ReadOptions;
};

export async function releaseCourseWorker(input: CourseWorkerReleaseInput): Promise<CourseWorkerReceipt> {
  const { courseId, profile, settings, project, outputDir, proof, manifest, checkpoint, unconfirmed } = input;
  if (!boundCourseIds(profile).includes(courseId)) throw Error('Course is outside the deployed profile');
  await assertCourseWorkerProof(input);
  const { catalog } = await inspectCourseArtifact(outputDir, courseId, manifest);
  return withProfiledWrangler(project, settings.accountId, input.token, createCourseWorkerConfig(courseId, './assets'), 'course-assets',
    async (directory, run) => {
      const isolated = resolve(directory, 'assets');
      await cp(outputDir, isolated, { recursive: true, force: false, errorOnExist: true });
      let lastProbeFailure: string | undefined;
      const receipt = await publishCourseVersion({
        courseId, proof: { sourceSha: proof.sourceSha, bundleHash: proof.bundleHash, catalogHash: proof.catalogHash }, checkpoint, unconfirmed,
        readTarget: () => readCourseWorkerTarget(courseId, settings, input.readOptions),
        checkRouting: () => assertProductionRouting(profile, publicProductionUrl),
        async upload() {
          await assertCourseWorkerProof({ ...input, outputDir: isolated });
          return uploadedVersion(await run(['versions', 'upload', '--strict']));
        },
        async promote(_target, version) { await run(['versions', 'deploy', version + '@100%', '--yes']); },
        probe: () => probeUntilConfirmed(() => probeCourseFiles(publicProductionUrl, courseId, catalog, manifest.outputs, undefined, reason => { lastProbeFailure = reason; })),
        probePrevious: checkpoint => probePreviousCatalog(courseId, checkpoint),
        async rollback(_target, version) { await run(['rollback', version, '--yes']); },
      });
      return receipt.status === 'rolled-back' && lastProbeFailure ? { ...receipt, probeFailure: lastProbeFailure } : receipt;
    });
}

async function readRecords(path: string): Promise<CourseWorkerCheckpoint[]> {
  try {
    const rows: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!Array.isArray(rows)) throw Error();
    return rows;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
}

async function reportOutcome(values: Record<string, string>, summary: string) {
  const { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: stepSummary } = process.env;
  if (output) await appendFile(output, Object.entries(values).map(([key, value]) => key + '=' + value + '\n').join(''));
  if (stepSummary) await appendFile(stepSummary, summary + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let stage = 'setup';
  let detail = '';
  let unconfirmedRecorded = false;
  try {
    const id = process.argv[2] ?? '';
    if (!isCourseId(id) || process.argv.length !== 3 || process.env.STUDY_HUB_AUTOMATIC_UPDATES !== 'enabled') throw Error();
    const input = await readCourseArtifacts(await realpath(process.cwd()), id);
    const proof = JSON.parse(await readFile(input.proofPath, 'utf8')) as CourseWorkerProof;
    const settings = parseCourseWorkerSettings(JSON.parse(process.env.STUDY_HUB_COURSE_WORKER_SETTINGS ?? '{}'));
    const hub = JSON.parse(process.env.STUDY_HUB_PUBLIC_DEPLOYMENT_SETTINGS ?? '{}');
    validatePublicSettings(hub);
    if (hub.accountId !== settings.accountId || !process.env.CLOUDFLARE_READ_TOKEN ||
        input.snapshot.appSha !== process.env.GITHUB_SHA) throw Error();
    const checkpoints = await readRecords(resolve(input.project, '.local/course-checkpoints.json'));
    const unconfirmedRecords = await readRecords(resolve(input.project, '.local/course-unconfirmed.json'));
    stage = 'release';
    const profile = workerProfile(process.env.STUDY_HUB_STATIC_WORKER_PROFILE);
    const readOptions = { token: process.env.CLOUDFLARE_READ_TOKEN };
    const snapshotVersions = async () => {
      const hubVersion = await readActiveDeployment(hub, readOptions);
      const courses = await Promise.all(boundCourseIds(profile).map(async course => {
        const target = await readCourseWorkerTarget(course, settings, readOptions).catch(() => undefined);
        return [course, target?.active.versionId ?? null] as const;
      }));
      return { hub: hubVersion.versionId, courses: Object.fromEntries(courses) };
    };
    const before = await snapshotVersions().catch(() => undefined);
    const selected = await readCourseWorkerTarget(id, settings, readOptions);
    detail = ' active=' + selected.active.versionId;
    const matches = (row: CourseWorkerCheckpoint) => row.courseId === id && row.workerId === selected.workerId && row.versionId === selected.active.versionId;
    const checkpoint = checkpoints.find(matches);
    const unconfirmed = checkpoint ? undefined : unconfirmedRecords.find(matches);
    const receipt = await releaseCourseWorker({ ...input, proof, settings, checkpoint, unconfirmed,
      profile, token: process.env.CLOUDFLARE_API_TOKEN, readOptions });
    const after = await snapshotVersions().catch(() => undefined);
    await writeReport({ ...receipt, before, after }, resolve(input.reportDir, 'publish-receipt.json'), [input.outputDir], input.project);
    if (receipt.status !== 'verified' && receipt.status !== 'unchanged') {
      const live = unconfirmedLiveCandidate(receipt, selected.workerId, proof);
      if (live) {
        await writeReport(live, resolve(input.reportDir, 'unconfirmed.json'), [input.outputDir], input.project);
        unconfirmedRecorded = true;
      }
      stage = receipt.status + (receipt.reason ? ':' + receipt.reason : '');
      detail = ' previous=' + receipt.previousVersionId + ' candidate=' + (receipt.candidateVersionId ?? 'none') +
        ' active=' + (receipt.active?.versionId ?? 'unknown');
      throw Error();
    }
    await writeReport(receipt.checkpoint, resolve(input.reportDir, 'checkpoint.json'), [input.outputDir], input.project);
    await reportOutcome({ reason: '' }, 'Course publish: ' + receipt.status + (receipt.adoptedUnconfirmed ? ' (recovered an unconfirmed live version)' : ''));
    console.log(JSON.stringify({ status: receipt.status, courseId: id, active: receipt.active, adoptedUnconfirmed: receipt.adoptedUnconfirmed ?? false, before, after }));
  } catch (error) {
    // Only fixed codes and Worker version IDs are printed; provider messages and paths stay private.
    const reason = stage === 'release' ? publishFailureCode(error) : stage === 'setup' ? 'setup' : stage;
    const line = 'CI_COURSE_PUBLISH_FAILED_OR_UNCONFIRMED reason=' + reason + detail;
    console.error(line);
    await reportOutcome({ reason: reason.replace(/[^a-z0-9:-]/g, ''), unconfirmed: String(unconfirmedRecorded) }, 'Course publish failed: `' + line + '`')
      .catch(() => {});
    process.exitCode = 1;
  }
}
