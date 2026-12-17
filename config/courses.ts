import type { Course, Group, MaterialType } from "../src/content/model.js";
export type GroupRule = {
  kind: Group["kind"];
  pattern: string;
  title?: string;
  dateFromFolder?: boolean;
};
export type TypeRule = { pattern: string; type: MaterialType };
export type ExtraContentRoot = {
  root: string;
  groupRules: GroupRule[];
  collectNestedHtmlIn?: string[];
  collectRootHtml?: boolean;
  rootGroupTitle?: string;
  defaultDate?: string;
};
export type CourseConfig = Course & {
  contentRoot: string;
  extraContentRoots?: ExtraContentRoot[];
  allowedRoots: string[];
  groupRules: GroupRule[];
  typeRules: TypeRule[];
  extraFiles: string[];
  omittedLinks?: Record<string, string[]>;
};
import { logicWorkbookFigures } from "./dynamic-assets.js";
const additionalRoots: Record<string, string[]> = {
  "logic-lab": [
    "퀴즈대비/기말퀴즈",
    "보고서/프로젝트/FPGA/quartus/door_lock.qsf",
    ...["display_ctrl", "door_lock", "key_decode", "key_input", "seg_driver", "tick_gen"]
      .map(name => `보고서/프로젝트/FPGA/rtl/${name}.v`),
  ],
  "life-science": [
    "웹과제예상",
    "시험예상",
    "약점노트",
  ],
  "circuits-2": [
    "기말고사대비",
    "workbook/pdf/ch09-문제.pdf",
    "workbook/pdf/ch10-문제.pdf",
    "workbook/pdf/ch11-문제.pdf",
    "workbook/pdf/ch12-문제.pdf",
    "workbook/pdf/ch13-문제.pdf",
    ".claude/skills/ec2-problem-explain/assets/vendor/pretendard",
    ".claude/skills/ec2-problem-explain/assets/vendor/katex",
  ],
  "data-structures": [
    "자료구조_강의록_2026",
    "실습",
    "과제/과제2/HW2.pdf",
  ],
  "ml-basics": [
    "강의노트",
    "assets/vendor/pretendard",
    "assets/vendor/katex",
  ],
};
const groupRules: GroupRule[] = [
  { kind: "date", pattern: "^\\d{4}$" },
  { kind: "experiment", pattern: "^실험0[1-6]$" },
  { kind: "supplement", pattern: "^칩 정리$" },
];
const typeRules: TypeRule[] = [
  { pattern: "^(정리노트|실험\\d{2}_실험설명\\.html$)", type: "note" },
  {
    pattern: "^(복습문제|실험\\d{2}_기출문제|문제풀이\\.html$)",
    type: "review",
  },
  { pattern: "^확인문제", type: "check" },
  {
    pattern: "^(문제설명|실험\\d{2}_(문제설명|기출풀이))",
    type: "explanation",
  },
  { pattern: "^(인터렉티브|인터랙티브)", type: "interactive" },
  { pattern: "^학습만화", type: "comic" },
];
export const courses: CourseConfig[] = [
  ["logic-lab", "논리회로실험", "jjundev/ajou-nonhoesil"],
  ["life-science", "생명과학", "jjundev/ajou-life-science"],
  ["circuits-2", "전자회로2", "jjundev/ajou-electronic-circuits-2"],
  ["data-structures", "자료구조", "jjundev/ajou-jagual"],
  ["ml-basics", "기계학습기초", "jjundev/ajou-ml-basics"],
].map(([id, name, repo]) => ({
  id: id!,
  name: name!,
  repo: repo!,
  semester: "2026-2",
  contentRoot: "복습노트",
  ...(id === "logic-lab" ? {
    extraContentRoots: [
      {
        root: "퀴즈대비/기말퀴즈",
        defaultDate: "2026-12-16",
        groupRules: [
          { kind: "supplement" as const, pattern: "^파이널정리노트$" },
          { kind: "supplement" as const, pattern: "^v\\d+$" },
        ],
      },
    ],
  } : id === "life-science" ? {
    extraContentRoots: [
      {
        root: "시험예상",
        groupRules: [
          { kind: "supplement" as const, pattern: "^\\d+장(?:-\\d+장)?(?:\\s+v\\d+)?$" },
        ],
      },
      {
        root: "웹과제예상",
        groupRules: [
          { kind: "supplement" as const, pattern: "^\\d+장$" },
          { kind: "supplement" as const, pattern: "^커닝페이퍼$" },
        ],
        collectNestedHtmlIn: ["커닝페이퍼"],
      },
      {
        root: "약점노트",
        groupRules: [
          { kind: "supplement" as const, pattern: "^\\d{4}$", dateFromFolder: true },
        ],
      },
    ],
  } : id === "circuits-2" ? {
    extraContentRoots: [
      {
        root: "기말고사대비",
        collectRootHtml: true,
        rootGroupTitle: "기말고사대비 · 파이널 정리노트",
        defaultDate: "2026-12-16",
        groupRules: [
          { kind: "supplement" as const, pattern: "^v\\d+$" },
        ],
      },
    ],
  } : {}),
  ...(id === "logic-lab" ? { omittedLinks: {
    "복습노트/프로젝트/도어락_구두평가.html": ["보고서/프로젝트/제출용/FPGA_설계_결과보고서.pdf"],
  } } : {}),
  allowedRoots: ["복습노트", ...(additionalRoots[id!] ?? [])],
  groupRules: id === "logic-lab"
    ? [...groupRules.map(rule => rule.kind === "experiment"
      ? { ...rule, pattern: "^실험(?:0[1-9]|[1-9][0-9])$" }
      : rule), { kind: "supplement", pattern: "^프로젝트$" }]
    : id === "ml-basics"
      ? [...groupRules, { kind: "supplement", pattern: "^(?:중간|기말)고사복습$" }]
      : groupRules,
  typeRules: id === "logic-lab" ? [
    ...typeRules,
    { pattern: "^실험\\d{2}_파이널정리노트\\.html$", type: "note" },
    { pattern: "^도어락_설계설명\\.html$", type: "note" },
    { pattern: "^도어락_구두평가\\.html$", type: "check" },
    { pattern: "^예상문제", type: "review" },
    { pattern: "^문제해설", type: "explanation" },
  ] : id === "life-science" ? [
    ...typeRules,
    { pattern: "^시험예상문제", type: "review" },
    { pattern: "^문제해설", type: "explanation" },
  ] : id === "circuits-2" ? [
    ...typeRules,
    { pattern: "^파이널정리노트", type: "note" },
    { pattern: "^문제해설", type: "explanation" },
  ] : id === "ml-basics" ? [
    ...typeRules,
    { pattern: "^개념정리노트", type: "note" },
    { pattern: "^예상문제", type: "review" },
    { pattern: "^문제해설", type: "explanation" },
  ] : typeRules,
  extraFiles: id === "logic-lab" ? logicWorkbookFigures : [],
}));
