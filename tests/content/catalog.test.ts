import { expect, test } from "vitest";
import { createSourceFixture } from "../fixtures/source.js";
import { inspectSources } from "../../tools/content/source.js";
import { buildCatalog } from "../../tools/content/catalog.js";
import { courses } from "../../config/courses.js";

test("lists numbered logic lab experiments and excludes draft folders", async () => {
  const f = await createSourceFixture();
  try {
    const paths = ["실험07/실험07_문제설명.html", "실험10/실험10_문제설명.html"];
    for (const path of [...paths, "실험10-초안/초안.html", "1109/정리노트.html",
      "프로젝트/도어락_설계설명.html", "프로젝트/도어락_구두평가.html"])
      await f.write("복습노트/" + path, "");
    await f.track();
    const catalog = await buildCatalog(await inspectSources([f.config], f.settings));
    expect(catalog.groups.filter(group => group.kind === "experiment").map(group => group.title))
      .toEqual(["실험07", "실험10"]);
    expect(catalog.documents.filter(doc => doc.type === "explanation").map(doc => doc.sourcePath))
      .toEqual(paths.map(path => "복습노트/" + path));
    expect(catalog.documents.some(doc => doc.sourcePath.includes("초안"))).toBe(false);
    const project = catalog.groups.find(group => group.title === "프로젝트");
    expect(project?.kind).toBe("supplement");
    expect(catalog.documents.filter(doc => doc.groupId === project?.id && doc.listed)
      .map(doc => doc.type).sort()).toEqual(["check", "note"]);

    const other = courses.find(course => course.id === "life-science")!;
    const snapshot = await inspectSources([other], { roots: {[other.id]: f.root}, explicitUntracked: {} });
    const otherCatalog = await buildCatalog(snapshot);
    expect(otherCatalog.groups.map(group => [group.title, group.kind])).toEqual([["1109", "date"]]);
    expect(otherCatalog.documents.map(doc => doc.type)).toEqual(["note"]);
  } finally {
    await f.dispose();
  }
});

test("lists ml-basics midterm and final review folders as supplements", async () => {
  const f = await createSourceFixture();
  try {
    for (const path of [
      "중간고사복습/정리노트_중간고사복습.html",
      "중간고사복습/개념정리노트_중간고사복습.html",
      "중간고사복습/문제해설v2_중간고사복습.html",
      "중간고사복습/복습문제v2_중간고사복습-문제.pdf",
      "기말고사복습/개념정리노트_기말고사복습.html",
      "기말고사복습/예상문제_기말고사복습.html",
      "기말고사복습/문제해설_기말고사복습.html",
      "기말고사복습/예상문제_기말고사복습-문제.pdf",
      "기말고사복습/예상문제_기말고사복습-문제-한국어.pdf",
      "학기말복습/정리노트.html",
    ]) await f.write("복습노트/" + path, "");
    await f.track();
    const ml = courses.find(course => course.id === "ml-basics")!;
    const catalog = await buildCatalog(await inspectSources([ml], { roots: {[ml.id]: f.root}, explicitUntracked: {} }));
    expect(catalog.groups.map(group => [group.title, group.kind]).sort())
      .toEqual([["기말고사복습", "supplement"], ["중간고사복습", "supplement"]]);
    const midterm = catalog.groups.find(group => group.title === "중간고사복습")!;
    expect(midterm.reviewPdfs).toEqual(["복습노트/중간고사복습/복습문제v2_중간고사복습-문제.pdf"]);
    expect(catalog.documents.filter(doc => doc.groupId === midterm.id)
      .map(doc => doc.type).sort()).toEqual(["explanation", "note", "note"]);

    const finalExam = catalog.groups.find(group => group.title === "기말고사복습")!;
    expect(finalExam.reviewPdfs?.slice().sort()).toEqual([
      "복습노트/기말고사복습/예상문제_기말고사복습-문제-한국어.pdf",
      "복습노트/기말고사복습/예상문제_기말고사복습-문제.pdf",
    ]);
    expect(catalog.documents.filter(doc => doc.groupId === finalExam.id)
      .map(doc => doc.type).sort()).toEqual(["explanation", "note", "review"]);

    const other = courses.find(course => course.id === "life-science")!;
    const otherCatalog = await buildCatalog(await inspectSources([other], { roots: {[other.id]: f.root}, explicitUntracked: {} }));
    expect(otherCatalog.groups).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("lists_only_tracked_entry_html and classifies_types", async () => {
  const f = await createSourceFixture();
  try {
    for (const p of [
      "1001/정리노트.html",
      "실험02/실험02_기출문제.html",
      "칩 정리/unknown.html",
      "1001/.backup-old.html",
      "1001/제작.html",
    ])
      await f.write("복습노트/" + p, "<title>학습 &amp; 복습</title>");
    await f.track();
    await f.write("복습노트/1001/untracked.html", "<title>숨김</title>");
    const c = await buildCatalog(await inspectSources([f.config], f.settings));
    expect(c.documents.filter((d) => d.listed)).toHaveLength(3);
    expect(
      c.documents.find((d) => d.sourcePath.includes("기출문제"))?.type,
    ).toBe("review");
    expect(
      c.documents.find((d) => d.sourcePath.includes("unknown"))?.type,
    ).toBe("other");
    expect(c.groups.find((g) => g.kind === "experiment")?.date).toBeNull();
    expect(c.documents[0]?.title).toBe("학습 & 복습");
  } finally {
    await f.dispose();
  }
});
test("stable_ids and updates_catalog", async () => {
  const f = await createSourceFixture();
  try {
    await f.write("복습노트/1001/정리노트.html", "<title>원래 제목</title>");
    await f.track();
    const read = async () =>
      buildCatalog(await inspectSources([f.config], f.settings));
    const original = (await read()).documents[0]!;
    await f.write(original.sourcePath, "<title>새 제목</title>");
    expect((await read()).documents[0]?.id).toBe(original.id);
    await f.write("복습노트/1002/복습문제.html", "<html>제목 없음</html>");
    await f.track();
    expect((await read()).documents).toHaveLength(2);
    const { unlink } = await import("node:fs/promises");
    await unlink(f.root + "/" + original.sourcePath);
    await f.track();
    const c = await read();
    expect(c.documents).toHaveLength(1);
    expect(c.documents[0]?.title).toBe("복습문제");
  } finally {
    await f.dispose();
  }
});

test("uses the one distinct note heading as the date group title", async () => {
  const f = await createSourceFixture();
  try {
    await f.write(
      "복습노트/1113/정리노트.html",
      "<title>정리노트 1113</title><h1> 전류 반송 &amp;\n <em>귀환 극성</em> — 5살도 이해하는 정리노트 </h1>",
    );
    await f.write("복습노트/1113/정리노트_별본.html", "<h1>전류 반송 &amp; 귀환 극성</h1>");
    await f.write("복습노트/1113/문제설명.html", "<h1>다른 문제 제목</h1>");
    await f.write("복습노트/1114/정리노트.html", "<h1>가우시안 혼합 모델과 책임도</h1>");
    await f.track();
    const catalog = await buildCatalog(await inspectSources([f.config], f.settings));
    expect(catalog.groups.map((group) => group.title)).toEqual([
      "가우시안 혼합 모델과 책임도",
      "전류 반송 & 귀환 극성",
    ]);
    expect(catalog.documents.find((doc) => doc.sourcePath === "복습노트/1113/정리노트.html")?.title)
      .toBe("정리노트 1113");
  } finally {
    await f.dispose();
  }
});

test("keeps the group label when note headings are ambiguous or unavailable", async () => {
  const f = await createSourceFixture();
  try {
    const files = {
      "1101/정리노트.html": "<h1>전류 반송</h1>",
      "1101/정리노트_별본.html": "<h1>전압 귀환</h1>",
      "1102/정리노트.html": "<h1>전류 반송</h1><h1>전압 귀환</h1>",
      "1103/정리노트.html": "<title>정리노트 1103</title><h1> </h1><h1>1103</h1><h1>정리노트</h1>",
      "1104/문제설명.html": "<h1>연습 문제</h1>",
      "1105/정리노트.html": "<h1>자동 후보</h1>",
      "실험01/실험01_실험설명.html": "<h1>실험 주제</h1>",
    };
    for (const [path, html] of Object.entries(files))
      await f.write(`복습노트/${path}`, html);
    f.config.groupRules.unshift({ pattern: "^1105$", kind: "date", title: "과목 설정 제목" });
    await f.track();
    const catalog = await buildCatalog(await inspectSources([f.config], f.settings));
    expect(catalog.groups.map((group) => group.title)).toEqual([
      "과목 설정 제목",
      "1104",
      "1103",
      "1102",
      "1101",
      "실험01",
    ]);
  } finally {
    await f.dispose();
  }
});

test("takes up to two distinct lesson topics from the date note body", async () => {
  const f = await createSourceFixture();
  try {
    await f.write("복습노트/1102/정리노트.html", `
      <aside><h2>목차</h2></aside>
      <main>
        <h1>이진 트리의 표현과 순회</h1>
        <h2>0. 지난 수업 복습</h2>
        <h2>들어가며: 순회의 필요성</h2>
        <section hidden><h2>숨긴 소제목</h2></section>
        <h2>1. 이진 트리를 <em>컴퓨터에</em> 담는 법</h2>
        <h2>2. 이진 트리를 컴퓨터에 담는 법</h2>
        <h2>3. 한 장 요약 · 다음 시간 예고</h2>
        <h2>4. 전위 &amp; 후위 순회</h2>
        <h2>5. 순회로 계산하기</h2>
      </main>
    `);
    await f.write("복습노트/1102/정리노트_별본.html", "<main><h2>별본의 주제</h2></main>");
    await f.write("복습노트/1105/정리노트.html", "<h2>1. 탐색과 삽입</h2><h2>2. 요약 · 예고</h2>");
    await f.write("복습노트/1112/문제설명.html", "<main><h2>문제 소제목</h2></main>");
    await f.write("복습노트/실험01/실험01_실험설명.html", "<main><h2>실험 절차</h2></main>");
    f.config.groupRules.unshift({ pattern: "^1102$", kind: "date", title: "수동 제목" });
    await f.track();
    const catalog = await buildCatalog(await inspectSources([f.config], f.settings));
    expect(catalog.groups.map(({ title, description }) => [title, description])).toEqual([
      ["1112", undefined],
      ["1105", "탐색과 삽입"],
      ["수동 제목", "이진 트리를 컴퓨터에 담는 법 · 전위 & 후위 순회"],
      ["실험01", undefined],
    ]);
  } finally {
    await f.dispose();
  }
});

test("sorts dates newest first, experiments numerically, supplements last and rejects invalid dates", async () => {
  const f = await createSourceFixture();
  try {
    for (const g of ["0901", "1001", "실험06", "실험01", "칩 정리", "0230"])
      await f.write(`복습노트/${g}/정리노트.html`, "");
    await f.track();
    const c = await buildCatalog(await inspectSources([f.config], f.settings));
    expect(c.groups.map((g) => g.title)).toEqual([
      "1001",
      "0901",
      "실험01",
      "실험06",
      "칩 정리",
    ]);
  } finally {
    await f.dispose();
  }
});
test("readFile enforces allowed tracked paths and records selected bytes", async () => {
  const f = await createSourceFixture();
  try {
    await f.write("복습노트/1001/정리노트.html", "hello");
    await f.write("secret.html", "secret");
    await f.track();
    const s = await inspectSources([f.config], f.settings);
    await expect(s.readFile(f.config.id, "../secret.html")).rejects.toThrow();
    await expect(s.readFile(f.config.id, "secret.html")).rejects.toThrow();
    await expect(
      s.readFile(f.config.id, "복습노트/1001/new.html"),
    ).rejects.toThrow();
    expect(
      new TextDecoder().decode(
        await s.readFile(f.config.id, "복습노트/1001/정리노트.html"),
      ),
    ).toBe("hello");
  } finally {
    await f.dispose();
  }
});
test("explicit untracked inclusion and tracking recheck prevent stale permissions", async () => {
  const f = await createSourceFixture();
  try {
    const p = "복습노트/1001/정리노트.html";
    await f.write(p, "explicit");
    f.settings.explicitUntracked[f.config.id] = [p];
    const explicit = await inspectSources([f.config], f.settings);
    expect((await buildCatalog(explicit)).documents).toHaveLength(1);
    expect(explicit.selectedFiles[0]?.hash).toMatch(/^[a-f0-9]{64}$/);
    await f.track();
    f.settings.explicitUntracked = {};
    const tracked = await inspectSources([f.config], f.settings);
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["rm", "--cached", "--", p], { cwd: f.root });
    await expect(tracked.readFile(f.config.id, p)).rejects.toThrow();
  } finally {
    await f.dispose();
  }
});

// A wrong per-course rule order or missing filename spelling changes visible material types.
test("classifies all supported filename forms with ordered course rules", async () => {
  const f = await createSourceFixture();
  try {
    const cases = [
      ["정리노트_추가.html", "note"],
      ["복습문제_추가.html", "review"],
      ["문제풀이.html", "review"],
      ["확인문제_추가.html", "check"],
      ["문제설명_추가.html", "explanation"],
      ["실험02_문제설명.html", "explanation"],
      ["실험02_기출풀이.html", "explanation"],
      ["인터렉티브_퀴즈.html", "interactive"],
      ["인터랙티브_퀴즈.html", "interactive"],
      ["학습만화_추가.html", "comic"],
    ];
    for (const [filename] of cases)
      await f.write(`복습노트/1001/${filename}`, "");
    await f.track();
    const catalog = await buildCatalog(
      await inspectSources([f.config], f.settings),
    );
    for (const [filename, type] of cases)
      expect(
        catalog.documents.find((d) => d.sourcePath.endsWith("/" + filename))
          ?.type,
      ).toBe(type);
  } finally {
    await f.dispose();
  }
});

test("collects life-science forecast folders, infers chapter end dates, and disambiguates versions", async () => {
  const f = await createSourceFixture();
  try {
    const life = courses.find((c) => c.id === "life-science")!;
    await f.write("복습노트/1015/정리노트.html", "<title>1015</title><h1>유전체와 CRISPR</h1>");
    await f.write("복습노트/1117/정리노트.html", "<title>1117</title><h1>신경계와 감각계</h1>");
    await f.write("복습노트/1119/정리노트.html", "<title>1119</title><h1>호흡계와 순환계</h1>");
    await f.write(
      "웹과제예상/12장/복습문제_12장_웹과제예상_v1.html",
      "<title>생명과학 복습문제 12장 · 연습형</title>",
    );
    await f.write(
      "웹과제예상/12장/복습문제_12장_웹과제예상_v2.html",
      "<title>생명과학 복습문제 12장 · 연습형</title>",
    );
    await f.write(
      "웹과제예상/12장/문제해설_12장_웹과제예상_v1.html",
      `<title>생명과학 12장 웹과제 예상 v1 문제해설</title><a href="../../%EB%B3%B5%EC%8A%B5%EB%85%B8%ED%8A%B8/1117/%EC%A0%95%EB%A6%AC%EB%85%B8%ED%8A%B8.html">참고</a>`,
    );
    await f.write(
      "시험예상/1장-6장 v2/시험예상문제_1장-6장.html",
      `<title>시험 예상문제 1장-6장</title><a href="../../복습노트/1015/정리노트.html">참고</a>`,
    );
    await f.write(
      "시험예상/1장-6장 v2/문제해설_1장-6장_시험예상.html",
      "<title>생명과학 1장-6장 시험 예상 문제해설</title>",
    );
    await f.write(
      "웹과제예상/커닝페이퍼/12장/cheatsheet_12장.html",
      `<title>12장 신경계 커닝페이퍼</title><a href="../../../복습노트/1117/정리노트.html">참고</a>`,
    );
    await f.write("웹과제예상/커닝페이퍼/.pack/ignored.html", "<title>숨김</title>");
    await f.track();

    const catalog = await buildCatalog(
      await inspectSources([life], { roots: { [life.id]: f.root }, explicitUntracked: {} }),
    );
    expect(catalog.groups.map((g) => [g.sourcePath, g.date])).toEqual([
      ["복습노트/1119", "2026-11-19"],
      ["웹과제예상/12장", "2026-11-17"],
      ["복습노트/1117", "2026-11-17"],
      ["시험예상/1장-6장 v2", "2026-10-15"],
      ["복습노트/1015", "2026-10-15"],
      ["웹과제예상/커닝페이퍼", null],
    ]);
    const byPath = (p: string) => catalog.documents.find((d) => d.sourcePath === p);
    expect(byPath("웹과제예상/12장/복습문제_12장_웹과제예상_v1.html")).toMatchObject({
      type: "review",
      title: "생명과학 복습문제 12장 · 연습형 (v1)",
    });
    expect(byPath("웹과제예상/12장/복습문제_12장_웹과제예상_v2.html")).toMatchObject({
      type: "review",
      title: "생명과학 복습문제 12장 · 연습형 (v2)",
    });
    expect(byPath("웹과제예상/12장/문제해설_12장_웹과제예상_v1.html")).toMatchObject({
      type: "explanation",
      title: "생명과학 12장 웹과제 예상 v1 문제해설",
    });
    expect(byPath("시험예상/1장-6장 v2/시험예상문제_1장-6장.html")?.type).toBe("review");
    expect(byPath("시험예상/1장-6장 v2/문제해설_1장-6장_시험예상.html")?.type).toBe("explanation");
    expect(byPath("웹과제예상/커닝페이퍼/12장/cheatsheet_12장.html")?.type).toBe("other");
    expect(byPath("웹과제예상/커닝페이퍼/.pack/ignored.html")).toBeUndefined();
  } finally {
    await f.dispose();
  }
});

test("collects life-science weakness note folders with folder dates, titles, descriptions, and skips invalid dates", async () => {
  const f = await createSourceFixture();
  try {
    const life = courses.find((c) => c.id === "life-science")!;
    await f.write("복습노트/1201/정리노트.html", "<title>1201</title><h1>동물의 영양과 소화</h1>");
    await f.write(
      "약점노트/1201/정리노트_1201_Weakness_1201_v1.html",
      `<title>생명과학 정리노트 1201</title><main><h1>1201 맞춤 약점노트 — 소화 효소 다시 연결하기</h1><h2>1. 입과 위의 소화</h2><h2>2. 이자액의 중화</h2><a href="../../복습노트/1201/정리노트.html">원본</a></main>`,
    );
    await f.write(
      "약점노트/1201/복습문제_1201_Weakness_1201_v1.html",
      "<title>생명과학 복습문제 1201</title>",
    );
    await f.write(
      "약점노트/1201/문제설명_1201_Weakness_1201_v1.html",
      "<title>생명과학 문제설명 1201</title>",
    );
    await f.write(
      "약점노트/1214/정리노트_1214_Weakness_Exam7_18_v1.html",
      "<title>생명과학 정리노트 1214</title><main><h1>1214 맞춤 약점노트 — 7장–18장 시험 복기</h1><h2>1. 최우선 약점 2가지</h2><h2>2. 혈압과 유속 구분</h2></main>",
    );
    await f.write(
      "약점노트/1214/복습문제_1214_Weakness_Exam7_18_v1.html",
      "<title>생명과학 복습문제 1214</title>",
    );
    await f.write("약점노트/1214/.pack/ignored.html", "<title>숨김</title>");
    await f.write("약점노트/1399/정리노트_1399.html", "<title>잘못된 날짜</title>");
    await f.track();

    const catalog = await buildCatalog(
      await inspectSources([life], { roots: { [life.id]: f.root }, explicitUntracked: {} }),
    );
    expect(catalog.groups.map((g) => [g.sourcePath, g.kind, g.date])).toEqual([
      ["약점노트/1214", "supplement", "2026-12-14"],
      ["약점노트/1201", "supplement", "2026-12-01"],
      ["복습노트/1201", "date", "2026-12-01"],
    ]);
    const w1214 = catalog.groups.find((g) => g.sourcePath === "약점노트/1214");
    expect(w1214).toMatchObject({
      title: "1214 맞춤 약점노트 — 7장–18장 시험 복기",
      description: "최우선 약점 2가지 · 혈압과 유속 구분",
    });
    const byPath = (p: string) => catalog.documents.find((d) => d.sourcePath === p);
    expect(byPath("약점노트/1201/정리노트_1201_Weakness_1201_v1.html")?.type).toBe("note");
    expect(byPath("약점노트/1201/복습문제_1201_Weakness_1201_v1.html")?.type).toBe("review");
    expect(byPath("약점노트/1201/문제설명_1201_Weakness_1201_v1.html")?.type).toBe("explanation");
    expect(byPath("약점노트/1214/.pack/ignored.html")).toBeUndefined();
    expect(byPath("약점노트/1399/정리노트_1399.html")).toBeUndefined();
  } finally {
    await f.dispose();
  }
});

test("collects circuits-2 final exam prep root note and v1-v3 mock exams at the top", async () => {
  const f = await createSourceFixture();
  try {
    const circuits = courses.find((c) => c.id === "circuits-2")!;
    await f.write("복습노트/1209/정리노트.html", "<title>1209 정리</title><h1>종강 필터 정리</h1>");
    await f.write(
      "기말고사대비/파이널정리노트.html",
      `<title>전자회로2 기말 파이널 정리노트</title><a href="v1/기말고사대비_v1-문제.pdf">v1</a>`,
    );
    await f.write("기말고사대비/.final-note-src/fragments/s00.html", "<title>숨김</title>");
    await f.write("기말고사대비/README.md", "# 안내");
    await f.write("기말고사대비/v1/기말고사대비_v1-문제.pdf", "%PDF-1.4 v1");
    await f.write("기말고사대비/v1/문제해설_기말고사대비_v1.html", "<title>기말고사대비 v1 해설</title>");
    await f.write("기말고사대비/v2/기말고사대비_v2-문제.pdf", "%PDF-1.4 v2");
    await f.write("기말고사대비/v2/문제해설_기말고사대비_v2.html", "<title>기말고사대비 v2 해설</title>");
    await f.write("기말고사대비/v3/기말고사대비_v3-문제.pdf", "%PDF-1.4 v3");
    await f.write("기말고사대비/v3/문제해설_기말고사대비_v3.html", "<title>기말고사대비 v3 해설</title>");
    await f.write("기말고사대비/v1/.assets/figures/fig-Q1.svg", "<svg/>");
    await f.track();

    const catalog = await buildCatalog(
      await inspectSources([circuits], { roots: { [circuits.id]: f.root }, explicitUntracked: {} }),
    );
    expect(catalog.groups.map((g) => [g.sourcePath, g.kind, g.date])).toEqual([
      ["기말고사대비", "supplement", "2026-12-16"],
      ["기말고사대비/v1", "supplement", "2026-12-16"],
      ["기말고사대비/v2", "supplement", "2026-12-16"],
      ["기말고사대비/v3", "supplement", "2026-12-16"],
      ["복습노트/1209", "date", "2026-12-09"],
    ]);
    expect(catalog.groups.find((g) => g.sourcePath === "기말고사대비")?.title).toBe(
      "기말고사대비 · 파이널 정리노트",
    );
    expect(catalog.groups.find((g) => g.sourcePath === "기말고사대비/v1")?.reviewPdfs).toEqual([
      "기말고사대비/v1/기말고사대비_v1-문제.pdf",
    ]);
    expect(catalog.groups.find((g) => g.sourcePath === "기말고사대비/v2")?.reviewPdfs).toEqual([
      "기말고사대비/v2/기말고사대비_v2-문제.pdf",
    ]);
    expect(catalog.groups.find((g) => g.sourcePath === "기말고사대비/v3")?.reviewPdfs).toEqual([
      "기말고사대비/v3/기말고사대비_v3-문제.pdf",
    ]);
    const byPath = (p: string) => catalog.documents.find((d) => d.sourcePath === p);
    expect(byPath("기말고사대비/파이널정리노트.html")?.type).toBe("note");
    expect(byPath("기말고사대비/v1/문제해설_기말고사대비_v1.html")?.type).toBe("explanation");
    expect(byPath("기말고사대비/v2/문제해설_기말고사대비_v2.html")?.type).toBe("explanation");
    expect(byPath("기말고사대비/v3/문제해설_기말고사대비_v3.html")?.type).toBe("explanation");
    expect(byPath("기말고사대비/.final-note-src/fragments/s00.html")).toBeUndefined();
  } finally {
    await f.dispose();
  }
});

test("collects logic-lab final quiz summary notes and future vN mock exams at the top", async () => {
  const f = await createSourceFixture();
  try {
    const logicLab = courses.find((c) => c.id === "logic-lab")!;
    await f.write("복습노트/실험10/실험10_실험설명.html", "<title>실험 10</title>");
    await f.write(
      "퀴즈대비/기말퀴즈/파이널정리노트/실험06_파이널정리노트.html",
      `<title>실험 6 · Latch &amp; Flip-Flop — 기말퀴즈 파이널 정리노트</title>`,
    );
    await f.write(
      "퀴즈대비/기말퀴즈/파이널정리노트/실험10_파이널정리노트.html",
      `<title>실험 10 · D/A &amp; A/D Converter — 기말퀴즈 파이널 정리노트</title>`,
    );
    await f.write("퀴즈대비/기말퀴즈/파이널정리노트/.draft/ignored.html", "<title>숨김</title>");
    await f.write("퀴즈대비/기말퀴즈/v1/기말퀴즈_v1-문제.pdf", "%PDF-1.4 q1");
    await f.write("퀴즈대비/기말퀴즈/v1/기말퀴즈_v1-답안.pdf", "%PDF-1.4 a1");
    await f.write("퀴즈대비/기말퀴즈/v1/문제해설_기말퀴즈_v1.html", "<title>기말퀴즈 v1 해설</title>");
    await f.track();

    const catalog = await buildCatalog(
      await inspectSources([logicLab], { roots: { [logicLab.id]: f.root }, explicitUntracked: {} }),
    );
    expect(catalog.groups.map((g) => [g.sourcePath, g.kind, g.date])).toEqual([
      ["퀴즈대비/기말퀴즈/v1", "supplement", "2026-12-16"],
      ["퀴즈대비/기말퀴즈/파이널정리노트", "supplement", "2026-12-16"],
      ["복습노트/실험10", "experiment", null],
    ]);
    const v1Group = catalog.groups.find((g) => g.sourcePath === "퀴즈대비/기말퀴즈/v1");
    expect(v1Group?.reviewPdfs).toEqual(["퀴즈대비/기말퀴즈/v1/기말퀴즈_v1-문제.pdf"]);
    expect(v1Group?.answerPdfs).toEqual(["퀴즈대비/기말퀴즈/v1/기말퀴즈_v1-답안.pdf"]);
    const finalDocs = catalog.documents.filter((d) =>
      d.sourcePath.startsWith("퀴즈대비/기말퀴즈/파이널정리노트/"),
    );
    expect(finalDocs.map((d) => [d.sourcePath, d.type])).toEqual([
      ["퀴즈대비/기말퀴즈/파이널정리노트/실험06_파이널정리노트.html", "note"],
      ["퀴즈대비/기말퀴즈/파이널정리노트/실험10_파이널정리노트.html", "note"],
    ]);
    const byPath = (p: string) => catalog.documents.find((d) => d.sourcePath === p);
    expect(byPath("퀴즈대비/기말퀴즈/v1/문제해설_기말퀴즈_v1.html")?.type).toBe("explanation");
    expect(byPath("퀴즈대비/기말퀴즈/파이널정리노트/.draft/ignored.html")).toBeUndefined();
  } finally {
    await f.dispose();
  }
});
