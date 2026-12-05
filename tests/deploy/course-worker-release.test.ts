import { expect, test } from 'vitest';
import { readCourseWorkerTarget } from '../../tools/deploy/course-worker-target.js';
import { assertProductionRouting, CoursePublishError, probeCourseFiles, probeUntilConfirmed, publishCourseVersion, publishFailureCode, unconfirmedLiveCandidate } from '../../tools/deploy/course-worker-release.js';
import { waitForWorkerVersion } from '../../tools/deploy/profiled-wrangler.js';
import { publicProductionUrl } from '../../tools/deploy/worker-target.js';

const settings = { accountId: 'a'.repeat(32), workerIds: { 'life-science': 'b'.repeat(32) } };
const active = { deploymentId: '00000000-0000-0000-0000-000000000001', versionId: '00000000-0000-0000-0000-000000000002' };
const candidate = '00000000-0000-0000-0000-000000000003';
const target = { ...settings, courseId: 'life-science' as const, workerName: 'ajou-study-hub-life-science', workerId: settings.workerIds['life-science'], active };
const proof = { bundleHash: 'c'.repeat(64), catalogHash: 'd'.repeat(64), sourceSha: 'b'.repeat(40) };

test('rejects a wrong immutable worker id and public course endpoints', async () => {
  const urls: string[] = [];
  const read = (id: string) => async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    urls.push(path);
    const worker = { id, name: target.workerName, references: { domains: [] } };
    const result = path.endsWith('/workers/workers') ? [worker] : path.endsWith('/subdomain')
      ? { enabled: true, previews_enabled: false } : worker;
    return Response.json({ success: true, errors: [], result, ...(Array.isArray(result) ? { result_info: { page: 1, total_pages: 1 } } : {}) });
  };
  await expect(readCourseWorkerTarget('life-science', settings, { token: 'test', fetch: read('c'.repeat(32)) })).rejects.toThrow();
  expect(urls).toHaveLength(1);
  await expect(readCourseWorkerTarget('life-science', settings, { token: 'test', fetch: read(target.workerId) })).rejects.toThrow();
  expect(urls.at(-1)).toMatch(/\/subdomain$/);
});

test('promotes and rolls back the selected course after a definitive failed postcheck', async () => {
  let current = active;
  const writes: string[] = [];
  const receipt = await publishCourseVersion({
    courseId: target.courseId, proof, checkpoint: { courseId: target.courseId, workerId: target.workerId, versionId: active.versionId, ...proof, bundleHash: 'e'.repeat(64) },
    async probePrevious() { return true; },
    async readTarget() { return { ...target, active: current }; },
    async checkRouting() {},
    async upload() { return candidate; },
    async promote(worker) { writes.push(worker.workerName); current = { deploymentId: candidate, versionId: candidate }; },
    async probe() { return false; },
    async rollback(worker) { writes.push(worker.workerName); current = { ...active, deploymentId: candidate }; },
  });
  expect(receipt.status).toBe('rolled-back');
  expect(writes).toEqual([target.workerName, target.workerName]);
});

test('reconciles an ambiguous upload without overwriting another version', async () => {
  let changed = false;
  const fail = () => { throw new Error('unexpected write'); };
  const receipt = await publishCourseVersion({
    courseId: target.courseId, proof, checkpoint: { courseId: target.courseId, workerId: target.workerId, versionId: active.versionId, ...proof, bundleHash: 'e'.repeat(64) },
    async probePrevious() { return true; },
    async readTarget() { return { ...target, active: changed ? { deploymentId: candidate, versionId: candidate } : active }; },
    async checkRouting() {},
    async upload() { changed = true; throw Error('No receipt'); },
    promote: fail, rollback: fail, async probe() { return true; },
  });
  expect(receipt.status).toBe('outcome-unknown');
  expect(receipt.active).toEqual({ deploymentId: candidate, versionId: candidate });
});

test('rejects routing drift before any upload', async () => {
  const request = async () => Response.json({ schema: 1, profile: 'pilot', courseIds: ['life-science'] });
  await expect(assertProductionRouting('all', publicProductionUrl, request)).rejects.toThrow('Production routing');
  await expect(assertProductionRouting('pilot', publicProductionUrl, request)).resolves.toBeUndefined();
});

test('identifies definitive media failures while leaving temporary gateway failures uncertain', async () => {
  const catalog = {
    version: 1 as const,
    courses: [{ id: 'life-science', name: 'Life Science', repo: 'example/repo', semester: '2026-2' as const }],
    groups: [], documents: [],
  };
  const outputs = [{ path: 'content/life-science/handout.pdf', sha256: 'a'.repeat(64), size: 0 }];
  const probe = (file: Response) => async (url: RequestInfo | URL) =>
    String(url).endsWith('/catalog.json') ? Response.json(catalog) : file.clone();
  await expect(probeCourseFiles(publicProductionUrl, 'life-science', catalog, outputs,
    probe(new Response(null, { headers: { 'content-type': 'text/html' } })))).resolves.toBe(false);
  await expect(probeCourseFiles(publicProductionUrl, 'life-science', catalog, outputs,
    probe(new Response(null, { status: 503 })))).rejects.toThrow('unexpected HTTP 503');
});

test('waits for promotion while the recorded previous deployment remains active', async () => {
  const promoted = { deploymentId: candidate, versionId: candidate };
  let reads = 0;
  await expect(waitForWorkerVersion(async () => reads++ ? promoted : active, active, candidate)).resolves.toEqual(promoted);
  expect(reads).toBe(2);
});

const live = { deploymentId: candidate, versionId: candidate };
const unconfirmed = { courseId: target.courseId, workerId: target.workerId, versionId: candidate, ...proof };
const noWrite = () => { throw new Error('unexpected write'); };

test('recognises its own unconfirmed live candidate and fully re-probes an identical bundle', async () => {
  const probed: string[] = [];
  const receipt = await publishCourseVersion({
    courseId: target.courseId, proof, unconfirmed,
    checkpoint: { courseId: target.courseId, workerId: target.workerId, versionId: active.versionId, ...proof },
    async probePrevious(record) { probed.push(record.versionId); return true; },
    async readTarget() { return { ...target, active: live }; },
    async checkRouting() {},
    upload: noWrite, promote: noWrite, rollback: noWrite,
    async probe() { return true; },
  });
  expect(probed).toEqual([candidate]);
  expect(receipt).toMatchObject({ status: 'unchanged', adoptedUnconfirmed: true, previousVersionId: candidate });
  expect(receipt.checkpoint).toEqual(unconfirmed);
});

test('publishes over an unconfirmed live candidate and restores it after a failed postcheck', async () => {
  const next = '00000000-0000-0000-0000-000000000004';
  let current = live;
  const receipt = await publishCourseVersion({
    courseId: target.courseId, proof: { ...proof, bundleHash: 'f'.repeat(64) }, unconfirmed,
    async probePrevious() { return true; },
    async readTarget() { return { ...target, active: current }; },
    async checkRouting() {},
    async upload() { return next; },
    async promote() { current = { deploymentId: next, versionId: next }; },
    async probe() { return false; },
    async rollback(_worker, version) { current = { deploymentId: '00000000-0000-0000-0000-000000000005', versionId: version }; },
  });
  expect(receipt).toMatchObject({ status: 'rolled-back', adoptedUnconfirmed: true, previousVersionId: candidate });
  expect(receipt.checkpoint).toEqual(unconfirmed);
});

test('never adopts a record that is not the exact active version, and prefers a verified checkpoint', async () => {
  const options = {
    courseId: target.courseId, proof,
    async probePrevious() { return true; },
    async readTarget() { return { ...target, active }; },
    async checkRouting() {},
    upload: noWrite, promote: noWrite, rollback: noWrite,
    async probe() { return true; },
  };
  const rejected = publishCourseVersion({ ...options, unconfirmed });
  await expect(rejected).rejects.toBeInstanceOf(CoursePublishError);
  await expect(rejected).rejects.toMatchObject({ code: 'missing-checkpoint' });
  const verified = { courseId: target.courseId, workerId: target.workerId, versionId: active.versionId, ...proof };
  const receipt = await publishCourseVersion({ ...options, checkpoint: verified, unconfirmed: { ...unconfirmed, versionId: active.versionId } });
  expect(receipt.status).toBe('unchanged');
  expect(receipt.adoptedUnconfirmed).toBeUndefined();
});

test('labels an unconfirmed postcheck and records only a candidate that is live', async () => {
  let current = active;
  const receipt = await publishCourseVersion({
    courseId: target.courseId, proof,
    checkpoint: { courseId: target.courseId, workerId: target.workerId, versionId: active.versionId, ...proof, bundleHash: 'e'.repeat(64) },
    async probePrevious() { return true; },
    async readTarget() { return { ...target, active: current }; },
    async checkRouting() {},
    async upload() { return candidate; },
    async promote() { current = live; },
    async probe() { throw Error('gateway timeout'); },
    rollback: noWrite,
  });
  expect(receipt).toMatchObject({ status: 'outcome-unknown', reason: 'postcheck-error', active: live });
  expect(unconfirmedLiveCandidate(receipt, target.workerId, proof)).toEqual(unconfirmed);
  expect(unconfirmedLiveCandidate({ ...receipt, active }, target.workerId, proof)).toBeUndefined();
  expect(unconfirmedLiveCandidate({ ...receipt, status: 'rolled-back' }, target.workerId, proof)).toBeUndefined();
});

test('retries transient postcheck errors and surfaces only an undecided final attempt', async () => {
  const sequence = (...steps: (boolean | Error)[]) => async () => {
    const step = steps.shift();
    if (step instanceof Error) throw step;
    return step ?? false;
  };
  await expect(probeUntilConfirmed(sequence(Error('503'), Error('503'), true), [0, 0, 0])).resolves.toBe(true);
  await expect(probeUntilConfirmed(sequence(Error('503'), false, false), [0, 0, 0])).resolves.toBe(false);
  await expect(probeUntilConfirmed(sequence(false, false, Error('503')), [0, 0, 0])).rejects.toThrow('503');
});

test('maps publish failures to fixed codes without leaking provider text', () => {
  expect(publishFailureCode(new CoursePublishError('missing-checkpoint', 'x'))).toBe('missing-checkpoint');
  expect(publishFailureCode(Error('Course Worker identity mismatch'))).toBe('worker-identity-mismatch');
  expect(publishFailureCode(Error('provider private detail /home/runner'))).toBe('unexpected');
  expect(publishFailureCode('string')).toBe('unexpected');
});
