import { createHash } from "node:crypto";
import { posix } from "node:path";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { contentUrl, type Catalog, type Group } from "../../src/content/model.js";
import type { SourceSnapshot } from "./source.js";
const id = (kind: string, course: string, path: string) =>
  kind +
  "-" +
  createHash("sha256")
    .update(course + "/" + path.replaceAll("\\", "/").normalize("NFC"))
    .digest("hex");

function* elementsByTag(
  node: DefaultTreeAdapterMap["node"],
  tag: string,
  skip?: (element: DefaultTreeAdapterMap["element"]) => boolean,
): Generator<DefaultTreeAdapterMap["element"], void> {
  if ("tagName" in node) {
    if (skip?.(node)) return;
    if (node.tagName === tag) yield node;
  }
  if ("childNodes" in node)
    for (const child of node.childNodes) yield* elementsByTag(child, tag, skip);
}

function textContent(node: DefaultTreeAdapterMap["node"]): string {
  if ("value" in node) return node.value;
  if ("tagName" in node && (node.tagName === "script" || node.tagName === "style"))
    return "";
  return "childNodes" in node ? node.childNodes.map(textContent).join("") : "";
}

function titleFromTree(
  tree: DefaultTreeAdapterMap["document"],
  fallback: string,
): string {
  const title = elementsByTag(tree, "title").next().value;
  if (!title) return fallback;
  const text = title.childNodes
    .map((node) => ("value" in node ? node.value : ""))
    .join("")
    .trim();
  return text || fallback;
}

export function documentTitle(html: string, fallback: string): string {
  return titleFromTree(parse(html), fallback);
}

function noteDescription(tree: DefaultTreeAdapterMap["document"]): string | undefined {
  const body = elementsByTag(tree, "main").next().value ?? elementsByTag(tree, "body").next().value;
  if (!body) return undefined;
  const topics = new Set<string>();
  const headings = elementsByTag(body, "h2", (element) =>
    ["aside", "nav", "header", "footer"].includes(element.tagName) ||
    element.attrs.some(({ name, value }) => name === "hidden" || (name === "aria-hidden" && value === "true")),
  );
  for (const heading of headings) {
    const label = textContent(heading).normalize("NFC").replace(/\s+/g, " ").trim();
    if (/^0\s*[.)]/u.test(label)) continue;
    const topic = label.replace(/^\d+\s*[.)]\s*/u, "");
    if (!topic || /^(?:목차|들어가며|지난 수업 복습|오늘의 큰 그림|(?:한 장 )?요약|예고|다음 시간 예고)(?=$|[\s:：·])/u.test(topic)) continue;
    topics.add(topic);
    if (topics.size === 2) break;
  }
  return [...topics].join(" · ") || undefined;
}

function validDate2026(mmdd: string): string | null {
  const month = Number(mmdd.slice(0, 2)),
    day = Number(mmdd.slice(2));
  const d = new Date(Date.UTC(2026, month - 1, day));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `2026-${mmdd.slice(0, 2)}-${mmdd.slice(2)}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function maxLinkedContentDate(
  tree: DefaultTreeAdapterMap["document"],
  contentRoot: string,
): string | null {
  const pattern = new RegExp(`(?:^|/)${escapeRegExp(contentRoot.normalize("NFC"))}/(\\d{4})/`);
  let latest: string | null = null;
  for (const anchor of elementsByTag(tree, "a")) {
    const href = anchor.attrs.find((a) => a.name === "href")?.value;
    if (!href) continue;
    let decoded = href;
    try {
      decoded = decodeURIComponent(href);
    } catch {
      continue;
    }
    const mmdd = pattern.exec(decoded.normalize("NFC"))?.[1];
    if (!mmdd) continue;
    const iso = validDate2026(mmdd);
    if (iso && (!latest || iso > latest)) latest = iso;
  }
  return latest;
}

export async function buildCatalog(snapshot: SourceSnapshot): Promise<Catalog> {
  const catalog: Catalog = {
    version: 1,
    courses: snapshot.configs.map(({ id, name, repo, semester }) => ({
      id,
      name,
      repo,
      semester,
    })),
    groups: [],
    documents: [],
  };
  const noteHeadings = new Map<Group, Set<string>>();
  const descriptionSources = new Map<Group, string>();
  for (const entry of snapshot.catalogInputs) {
    const config = snapshot.configs.find((c) => c.id === entry.courseId)!;
    const extraRoot = config.extraContentRoots?.find(
      (r) => entry.groupPath === r.root || entry.groupPath.startsWith(r.root + "/"),
    );
    const isRootGroup = Boolean(extraRoot && entry.groupPath === extraRoot.root);
    const name = posix.basename(entry.groupPath);
    const rules = extraRoot ? extraRoot.groupRules : config.groupRules;
    const rule = isRootGroup
      ? { kind: "supplement" as const, title: extraRoot!.rootGroupTitle, dateFromFolder: false }
      : rules.find((r) => new RegExp(r.pattern).test(name))!;
    const hasFolderDate = rule.kind === "date" || Boolean(rule.dateFromFolder);
    let group = catalog.groups.find(
      (g) => g.courseId === entry.courseId && g.sourcePath === entry.groupPath,
    );
    if (!group) {
      group = {
        id: id("group", entry.courseId, entry.groupPath),
        courseId: entry.courseId,
        title: rule.title ?? name,
        sourcePath: entry.groupPath,
        kind: rule.kind,
        date: hasFolderDate ? validDate2026(name) : (extraRoot?.defaultDate ?? null),
        order: 0,
      };
      catalog.groups.push(group);
      if (hasFolderDate && rule.title === undefined)
        noteHeadings.set(group, new Set());
    }
    if (entry.download) {
      (group[entry.download] ??= []).push(entry.sourcePath);
      continue;
    }
    const basename = posix.basename(entry.sourcePath);
    const type =
      config.typeRules.find((r) => new RegExp(r.pattern).test(basename))
        ?.type ?? "other";
    const tree = parse(
      new TextDecoder().decode(await snapshot.readFile(entry.courseId, entry.sourcePath)),
    );
    if (type === "note" && hasFolderDate) {
      const source = descriptionSources.get(group);
      const path = entry.sourcePath.normalize("NFC");
      if (source === undefined || path < source) {
        const description = noteDescription(tree);
        if (description) {
          group.description = description;
          descriptionSources.set(group, path);
        }
      }
    }
    const candidates = noteHeadings.get(group);
    if (type === "note" && candidates) {
      for (const heading of elementsByTag(tree, "h1")) {
        const topic = textContent(heading)
          .normalize("NFC")
          .replace(/\s+/g, " ")
          .trim()
          .replace(/\s*—\s*5살도 이해하는 정리노트$/, "");
        if (topic && topic !== group.title && topic !== "정리노트")
          candidates.add(topic);
      }
    }
    if (
      extraRoot &&
      group.kind === "supplement" &&
      !rule.dateFromFolder &&
      !(extraRoot.collectNestedHtmlIn?.includes(name) ?? false)
    ) {
      const linkedDate = maxLinkedContentDate(tree, config.contentRoot);
      if (linkedDate && (!group.date || linkedDate > group.date))
        group.date = linkedDate;
    }
    let title = titleFromTree(tree, basename.replace(/\.html?$/i, ""));
    const version = /_(v\d+)\.html?$/i.exec(basename)?.[1];
    if (version && !new RegExp(`\\b${version}\\b`, "i").test(title)) {
      title = `${title} (${version})`;
    }
    catalog.documents.push({
      id: id("document", entry.courseId, entry.sourcePath),
      courseId: entry.courseId,
      groupId: group.id,
      title,
      type,
      sourcePath: entry.sourcePath,
      url: contentUrl(entry.courseId, entry.sourcePath),
      listed: true,
    });
  }
  for (const [group, headings] of noteHeadings)
    if (headings.size === 1) group.title = [...headings][0]!;

  const bucket = (group: Group) =>
    group.date ? 0 : group.kind === "experiment" ? 1 : 2;
  catalog.groups.sort(
    (a, b) =>
      snapshot.configs.findIndex((c) => c.id === a.courseId) -
        snapshot.configs.findIndex((c) => c.id === b.courseId) ||
      bucket(a) - bucket(b) ||
      (a.date && b.date
        ? b.date.localeCompare(a.date) ||
          (b.kind === "date" ? 0 : 1) - (a.kind === "date" ? 0 : 1) ||
          a.sourcePath.localeCompare(b.sourcePath, undefined, { numeric: true })
        : a.sourcePath.localeCompare(b.sourcePath, undefined, {
            numeric: true,
          })),
  );
  catalog.groups.forEach((g, i) => (g.order = i));
  catalog.documents.sort(
    (a, b) =>
      catalog.groups.findIndex((g) => g.id === a.groupId) -
        catalog.groups.findIndex((g) => g.id === b.groupId) ||
      a.sourcePath.localeCompare(b.sourcePath),
  );
  return catalog;
}
