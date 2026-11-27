/**
 * Canvas LMS client. Student access token.
 * Reads courses, assignments, and grades. Does not write planner overrides.
 */

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export const DEFAULT_HOST = "https://eastsideprep.instructure.com";

const PAGE_CAP = 3;
const ASSIGN_CAP = 80;
const FETCH_MS = 15_000;
const UNREACHABLE = "Could not reach that Canvas host";

/**
 * Addresses a student-supplied Canvas host may never resolve to. This Mac runs
 * LM Studio, BERT, and three other APIs on localhost, so a hostile host that
 * points at 127.0.0.1 or a LAN address would let Canvas calls probe them.
 */
const PRIVATE_NETS = new BlockList();
[
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
].forEach(([net, bits]) => PRIVATE_NETS.addSubnet(net, bits, "ipv4"));
[
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
].forEach(([net, bits]) => PRIVATE_NETS.addSubnet(net, bits, "ipv6"));

export function isPrivateAddress(raw) {
  const ip = String(raw || "").trim();
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return isPrivateAddress(mapped[1]);
  const family = isIP(ip);
  if (family === 4) return PRIVATE_NETS.check(ip, "ipv4");
  if (family === 6) return PRIVATE_NETS.check(ip.replace(/%.*$/, ""), "ipv6");
  return true;
}

function bareHostname(url) {
  return String(url.hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
}

export function normalizeHost(raw) {
  const s = String(raw || "").trim();
  if (!s) return DEFAULT_HOST;
  let url;
  try {
    url = new URL(s.includes("://") ? s : `https://${s}`);
  } catch {
    throw new Error("Canvas URL must be a valid https host.");
  }
  if (url.protocol !== "https:") {
    throw new Error("Canvas URL must be https.");
  }
  const name = bareHostname(url);
  if (!name || name === "localhost" || name.endsWith(".localhost") || isIP(name)) {
    throw new Error("Canvas URL must be a hostname like yourschool.instructure.com.");
  }
  return `${url.protocol}//${url.host}`;
}

function unreachable() {
  const err = new Error(UNREACHABLE);
  err.status = 502;
  return err;
}

/**
 * Resolve the Canvas hostname and refuse loopback, link-local, RFC1918, CGNAT,
 * unique-local, multicast, and unspecified answers. Any failure is the same
 * generic error so a bad host cannot be used to map ports on this Mac.
 */
async function assertPublicHost(base) {
  const name = bareHostname(new URL(base));
  let addrs;
  try {
    addrs = await lookup(name, { all: true });
  } catch {
    throw unreachable();
  }
  if (!Array.isArray(addrs) || !addrs.length) throw unreachable();
  if (addrs.some((a) => isPrivateAddress(a?.address))) throw unreachable();
}

/** Only a next page on the same origin as the configured host is followed. */
function sameOriginNext(base, next) {
  const href = String(next || "").trim();
  if (!href) return "";
  let url;
  try {
    url = new URL(href);
  } catch {
    return "";
  }
  if (url.protocol !== "https:") return "";
  return url.origin === new URL(base).origin ? url.href : "";
}

function absCanvasUrl(host, raw) {
  const href = String(raw || "").trim();
  if (!href) return "";
  if (/^https?:\/\//i.test(href)) return href;
  const base = normalizeHost(host || DEFAULT_HOST);
  return href.startsWith("/") ? `${base}${href}` : `${base}/${href}`;
}

export function inferTag(assignment) {
  const name = String(assignment?.name || assignment?.title || "");
  const prefix = name.match(/^\s*(CW|HW|QA|MA)\s*[:\-\u2013]\s*/i);
  if (prefix) return prefix[1].toUpperCase();

  const types = []
    .concat(assignment?.submission_types || [])
    .concat(assignment?.plannable_type || "")
    .map((t) => String(t).toLowerCase());
  const blob = `${name} ${types.join(" ")}`.toLowerCase();

  if (
    types.includes("online_quiz") ||
    /\b(qa|quiz|check[\s-]?in|checkin)\b/.test(blob)
  ) {
    return "QA";
  }
  if (/\b(cw|classwork|in[\s-]?class|do[\s-]?now|warmup|warm[\s-]?up)\b/.test(blob)) {
    return "CW";
  }
  if (
    /\b(exam|test|midterm|final|paper|project|essay|\bma\b)\b/.test(blob)
  ) {
    return "MA";
  }
  return "HW";
}

function linkHeaderNext(link) {
  const raw = String(link || "");
  const parts = raw.split(",");
  for (const part of parts) {
    if (!/rel="next"/i.test(part)) continue;
    const m = part.match(/<([^>]+)>/);
    if (m) return m[1];
  }
  return "";
}

export async function canvasFetch(host, token, pathAndQuery, pageCap = PAGE_CAP) {
  const base = normalizeHost(host);
  const tokenStr = String(token || "").trim();
  if (!tokenStr) {
    const err = new Error("Canvas rejected that token.");
    err.status = 401;
    throw err;
  }

  // Callers pass API paths only. An absolute URL here would let a response body
  // steer the next request, so it is treated as a path under /api/v1.
  const first = String(pathAndQuery || "").replace(/^https?:\/\/[^/]*/i, "");
  let url = `${base}/api/v1${first.startsWith("/") ? first : `/${first}`}`;

  await assertPublicHost(base);

  const out = [];
  const pages = Number.isFinite(pageCap) && pageCap > 0 ? pageCap : PAGE_CAP;
  for (let page = 0; page < pages && url; page += 1) {
    let res;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${tokenStr}`, Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_MS),
      });
    } catch (err) {
      const timedOut = err && err.name === "TimeoutError";
      const e = new Error(timedOut ? "Canvas timed out." : UNREACHABLE);
      e.status = 502;
      throw e;
    }
    if (res.status >= 300 && res.status < 400) {
      // Never follow a redirect: the target could be anything on this Mac.
      const err = new Error("Canvas sent a redirect instead of data.");
      err.status = 502;
      throw err;
    }
    if (res.status === 401 || res.status === 403) {
      const err = new Error("Canvas rejected that token.");
      err.status = 401;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`Canvas returned ${res.status}.`);
      err.status = res.status >= 400 && res.status < 600 ? res.status : 502;
      throw err;
    }
    const body = await res.json();
    if (Array.isArray(body)) out.push(...body);
    else return body;
    url = sameOriginNext(base, linkHeaderNext(res.headers.get("link")));
  }
  return out;
}

export async function validateToken(host, token) {
  const self = await canvasFetch(host, token, "/users/self");
  return {
    ok: true,
    displayName: String(self.short_name || self.name || "").trim(),
    canvasUserId: String(self.id || ""),
    email: String(self.primary_email || self.email || "").trim(),
    sisUserId: String(self.sis_user_id || "").trim(),
  };
}

function periodFromCode(code) {
  const s = String(code || "").trim();
  // EPS periods are A-H. Trailing digits are course levels (Spanish 4).
  const m = s.match(/(?:^|[\s\-])([A-H])$/i);
  return m ? m[1].toUpperCase() : "";
}

export function prettyCourseName(raw) {
  const src = String(raw || "").trim();
  const cleaned = src
    .replace(/\s*\([^)]*\)/g, " ")
    .replace(/\btri(?:mester)?\s*[1-3]\b/gi, " ")
    .replace(/\b(fall|winter|spring|year|trimester)\b/gi, " ")
    .replace(/\s*\d{4}(?:\s*[-/]\s*\d{2,4})?\S*/g, " ")
    .replace(/\s*:[a-z][a-z0-9_-]*$/i, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || src;
}

export function normalizeCourseName(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(fall|winter|spring|year|trimester)\b/g, " ")
    .replace(/\btri(?:mester)?\s*[1-3]\b/g, " ")
    .replace(/\d{4}-\d{2}\S*/g, " ")
    .replace(/:[a-z][a-z0-9_-]*$/i, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function periodLetter(period) {
  const p = String(period || "").trim().toUpperCase();
  return /^[A-H]$/.test(p) ? p : "";
}

export function isLetterGrade(raw) {
  return /^[ABCDF][+-]?$/i.test(String(raw || "").trim());
}

function courseBlob(course) {
  return normalizeCourseName(`${course?.name || ""} ${course?.courseCode || ""}`);
}

/** Library / peer mentors / advisory / class-of shells are not graded classes. */
export function isNonGradeCourse(course) {
  const n = courseBlob(course);
  if (!n) return false;
  if (/\bpeer\s*mentor(s|ing)?\b/.test(n)) return true;
  if (/\b(eps\s+)?library\b/.test(n)) return true;
  if (/\b(advisor|advisory)\b/.test(n)) return true;
  if (/\bclass of \d{4}\b/.test(n)) return true;
  return false;
}

/** Hide library / advisory / class-of from the class list. Keep peer mentors. */
export function isHiddenClassCourse(course) {
  const n = courseBlob(course);
  if (!n) return false;
  if (/\b(eps\s+)?library\b/.test(n)) return true;
  if (/\b(advisor|advisory)\b/.test(n)) return true;
  if (/\bclass of \d{4}\b/.test(n)) return true;
  return false;
}

export function courseNamesMatch(className, courseName) {
  const dash = normalizeCourseName(className);
  const canvas = normalizeCourseName(courseName);
  if (!dash || !canvas) return false;
  if (dash === canvas) return true;
  if (!canvas.includes(dash) && !dash.includes(canvas)) return false;
  const numA = dash.match(/\b(\d+)\s*$/);
  const numB = canvas.match(/\b(\d+)\s*$/);
  if (numA || numB) return Boolean(numA && numB && numA[1] === numB[1]);
  return true;
}

export function applyScheduleToGrades(grades, classes) {
  const rows = (grades || []).filter((c) => !isNonGradeCourse(c));
  const scheduled = (classes || []).filter((c) => !c.freePeriod && !isNonGradeCourse(c));
  return rows.map((g) => {
    const match = scheduled.find(
      (c) =>
        (g.id && (c.canvasCourseId === g.id || c.courseId === g.id || c.id === g.id)) ||
        courseNamesMatch(c.name, g.name)
    );
    return {
      ...g,
      currentGrade: isLetterGrade(g.currentGrade) ? g.currentGrade : "",
      period: periodLetter(match?.period || g.period),
    };
  });
}

function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string") {
    const cleaned = v.replace(/%/g, "").replace(/,/g, "").trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pickNum(...vals) {
  const nums = vals.map(numOrNull).filter((n) => n != null);
  if (!nums.length) return null;
  const nonzero = nums.find((n) => n !== 0);
  return nonzero != null ? nonzero : 0;
}

function pickLetter(...vals) {
  for (const v of vals) {
    const s = String(v || "").trim();
    if (isLetterGrade(s)) return s;
  }
  return "";
}

function letterFromPercent(score) {
  const n = numOrNull(score);
  if (n == null) return "";
  if (n >= 93) return "A";
  if (n >= 90) return "A-";
  if (n >= 87) return "B+";
  if (n >= 83) return "B";
  if (n >= 80) return "B-";
  if (n >= 77) return "C+";
  if (n >= 73) return "C";
  if (n >= 70) return "C-";
  if (n >= 67) return "D+";
  if (n >= 63) return "D";
  if (n >= 60) return "D-";
  return "F";
}

function preferScore(a, b) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  if (a === 0 && b !== 0) return b;
  if (b === 0 && a !== 0) return a;
  return a;
}

function studentEnrollment(course) {
  const rows = Array.isArray(course?.enrollments) ? course.enrollments : [];
  return (
    rows.find((e) => /student/i.test(String(e.type || e.role || ""))) ||
    rows[0] ||
    null
  );
}

function scoresFromEnrollment(enr) {
  if (!enr) {
    return {
      currentScore: null,
      currentGrade: "",
      finalScore: null,
      finalGrade: "",
      htmlUrl: "",
    };
  }
  const g = enr.grades || {};
  // Current / unposted current only. Final treats missing work as 0 and
  // is not what Canvas shows the student as their grade.
  const currentScore = pickNum(
    g.current_score,
    enr.computed_current_score,
    g.unposted_current_score,
    enr.computed_unposted_current_score,
    enr.current_period_computed_current_score,
    enr.current_period_computed_unposted_current_score
  );
  const currentGrade = pickLetter(
    g.current_grade,
    enr.computed_current_grade,
    enr.computed_current_letter_grade,
    g.unposted_current_grade,
    enr.computed_unposted_current_grade,
    enr.current_period_computed_current_grade,
    letterFromPercent(currentScore)
  );
  return {
    currentScore,
    currentGrade,
    finalScore: pickNum(g.final_score, enr.computed_final_score),
    finalGrade: pickLetter(g.final_grade, enr.computed_final_grade),
    htmlUrl: String(g.html_url || enr.html_url || "").trim(),
  };
}

function mapCourse(c) {
  const scored = scoresFromEnrollment(studentEnrollment(c));
  return {
    id: String(c.id),
    name: prettyCourseName(String(c.name || c.course_code || "Class").trim()),
    courseCode: String(c.course_code || "").trim(),
    period: periodFromCode(c.course_code),
    currentScore: scored.currentScore,
    currentGrade: scored.currentGrade,
    finalScore: scored.finalScore,
    finalGrade: scored.finalGrade,
    htmlUrl: scored.htmlUrl || String(c.html_url || "").trim(),
  };
}

function mergeScores(course, enr) {
  const scored = scoresFromEnrollment(enr);
  const currentScore = preferScore(course.currentScore, scored.currentScore);
  return {
    ...course,
    currentScore,
    currentGrade:
      course.currentGrade ||
      scored.currentGrade ||
      letterFromPercent(currentScore),
    finalScore: preferScore(course.finalScore, scored.finalScore),
    finalGrade: course.finalGrade || scored.finalGrade,
    htmlUrl: course.htmlUrl || scored.htmlUrl,
  };
}

async function attachEnrollmentGrades(host, token, courses) {
  let enrollments;
  try {
    enrollments = await canvasFetch(
      host,
      token,
      "/users/self/enrollments?type[]=StudentEnrollment&state[]=active&per_page=100"
    );
  } catch {
    enrollments = [];
  }
  if (!Array.isArray(enrollments) || !enrollments.length) {
    try {
      enrollments = await canvasFetch(
        host,
        token,
        "/users/self/enrollments?state[]=active&per_page=100"
      );
    } catch {
      return courses;
    }
  }
  if (!Array.isArray(enrollments)) return courses;
  const byCourse = new Map();
  for (const e of enrollments) {
    if (!e?.course_id) continue;
    if (e.type && !/student/i.test(String(e.type)) && !/student/i.test(String(e.role || ""))) {
      continue;
    }
    const id = String(e.course_id);
    const prev = byCourse.get(id);
    if (!prev) {
      byCourse.set(id, e);
      continue;
    }
    const next = scoresFromEnrollment(e);
    const old = scoresFromEnrollment(prev);
    if (preferScore(old.currentScore, next.currentScore) === next.currentScore &&
        next.currentScore !== old.currentScore) {
      byCourse.set(id, e);
    }
  }
  return courses.map((c) => mergeScores(c, byCourse.get(String(c.id))));
}

export async function listCourses(host, token) {
  let rows;
  try {
    rows = await canvasFetch(
      host,
      token,
      "/courses?enrollment_state=active&include[]=enrollments&include[]=total_scores&include[]=current_grading_period_scores&per_page=100"
    );
  } catch {
    rows = await canvasFetch(
      host,
      token,
      "/courses?enrollment_state=active&per_page=100"
    );
  }
  if (!Array.isArray(rows)) return [];
  const mapped = rows.filter((c) => c && c.id && !c.access_restricted_by_date).map(mapCourse);
  return attachEnrollmentGrades(host, token, mapped);
}

function htmlToText(raw) {
  return String(raw || "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Teacher notes on a submission. The student's own replies stay off the dashboard. */
export function teacherCommentsFromSubmission(row, selfId = "") {
  const self = String(selfId || "");
  const list = Array.isArray(row?.submission_comments) ? row.submission_comments : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const text = String(item?.comment || "").trim();
    const id = String(item?.id || "");
    if (!text || (id && seen.has(id))) continue;
    const author = String(item?.author_id || "");
    if (self && author && author === self) continue;
    if (id) seen.add(id);
    const at = String(item?.created_at || "").trim();
    out.push({ id, createdAt: at, visibleAt: at, comment: text });
  }
  return out.slice(-12);
}

function mergeCommentLists(a, b) {
  const out = [];
  const seen = new Set();
  for (const row of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const id = String(row?.id || row?.comment || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

function commentIsRecent(comment, now = Date.now()) {
  const ms = Date.parse(String(comment?.createdAt || ""));
  if (!Number.isFinite(ms)) return false;
  return now - ms < 72 * 60 * 60 * 1000;
}

function workFromSubmission(host, row) {
  const asg = row?.assignment || {};
  const title = String(asg.name || asg.title || "").trim();
  if (!title && !row?.assignment_id && !row?.id) return null;
  const score = numOrNull(row?.score);
  const pointsPossible = numOrNull(asg.points_possible);
  const submitted = Boolean(row?.submitted_at);
  const excused = Boolean(row?.excused);
  const missing = Boolean(row?.missing);
  const graded = String(row?.workflow_state || "").toLowerCase() === "graded" || score != null;
  if (!graded && !excused && !missing && !submitted) return null;
  return {
    id: String(asg.id || row.assignment_id || row.id || ""),
    title: title || "Assignment",
    score,
    grade: String(row?.grade || "").trim(),
    pointsPossible,
    due: String(asg.due_at || "").trim(),
    canvasLink: absCanvasUrl(host, asg.html_url || row.preview_url),
    excused,
    missing,
    late: Boolean(row?.late),
    submitted,
    tag: inferTag({ ...asg, name: title, title }),
  };
}

async function listCourseWork(host, token, courseId) {
  const id = encodeURIComponent(String(courseId || ""));
  if (!id) return [];
  const rows = await canvasFetch(
    host,
    token,
    `/courses/${id}/students/submissions?student_ids[]=self&include[]=assignment&order=graded_at&order_direction=descending&per_page=40`,
    1
  );
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => workFromSubmission(host, row)).filter(Boolean).slice(0, 40);
}

export async function listGrades(host, token, { work = false } = {}) {
  const courses = (await listCourses(host, token)).filter((c) => !isNonGradeCourse(c));
  if (!work) return courses.map((c) => ({ ...c, work: [] }));
  const head = await Promise.all(
    courses.slice(0, 12).map(async (c) => ({
      ...c,
      work: await listCourseWork(host, token, c.id).catch(() => []),
    }))
  );
  return [...head, ...courses.slice(12).map((c) => ({ ...c, work: [] }))];
}

function assignmentFromTodo(host, item, coursesById) {
  const asg = item?.assignment || item?.plannable || item;
  if (!asg || (!asg.id && !item.plannable_id)) return null;
  const courseId = String(
    asg.course_id || item.course_id || item.context_id || ""
  );
  const course = coursesById.get(courseId);
  const title = String(asg.name || asg.title || item.plannable?.title || "").trim();
  if (!title) return null;
  const canvasId = String(asg.id || item.plannable_id || "");
  const due = String(
    asg.due_at || item.plannable_date || item.due_at || ""
  ).trim();
  const done = Boolean(
    item.planner_override?.marked_complete ||
      asg.has_submitted_submissions ||
      asg.submitted_at ||
      item.submissions?.submitted
  );
  return {
    id: canvasId,
    canvasId,
    canvasLink: absCanvasUrl(host, asg.html_url || item.html_url),
    title,
    courseName: prettyCourseName(course?.name || String(item.context_name || "").trim()),
    courseId,
    due,
    tag: inferTag({ ...asg, name: title, title }),
    done,
    plannerOverrideId: String(item.planner_override?.id || "").trim(),
    plannableType: String(item.plannable_type || "assignment").trim() || "assignment",
    description: htmlToText(asg.description || item.description || ""),
  };
}

function assignmentFromPlanner(host, item, coursesById) {
  const p = item?.plannable || {};
  const type = String(item?.plannable_type || "").toLowerCase();
  if (type && !/assignment|quiz|discussion|planner_note/.test(type)) return null;
  const canvasId = String(p.id || item.plannable_id || "");
  const title = String(p.title || p.name || "").trim();
  if (!canvasId || !title) return null;
  const courseId = String(item.course_id || item.context_id || p.course_id || "");
  const course = coursesById.get(courseId);
  return {
    id: canvasId,
    canvasId,
    canvasLink: absCanvasUrl(host, item.html_url || p.html_url),
    title,
    courseName: prettyCourseName(course?.name || String(item.context_name || "").trim()),
    courseId,
    due: String(item.plannable_date || p.due_at || "").trim(),
    tag: inferTag({ ...p, name: title, title, plannable_type: type }),
    done: Boolean(item.planner_override?.marked_complete || item.submissions?.submitted),
    plannerOverrideId: String(item.planner_override?.id || "").trim(),
    plannableType: type || "assignment",
    description: htmlToText(p.description || p.details || item.description || ""),
  };
}

function isoDaysFromNow(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

export async function listAssignments(host, token) {
  const courses = await listCourses(host, token).catch(() => []);
  const coursesById = new Map(courses.map((c) => [c.id, c]));
  const seen = new Map();

  const add = (row) => {
    if (!row?.canvasId) return;
    const prev = seen.get(row.canvasId);
    if (!prev) {
      seen.set(row.canvasId, row);
      return;
    }
    seen.set(row.canvasId, {
      ...prev,
      ...row,
      done: Boolean(prev.done || row.done),
      plannerOverrideId: prev.plannerOverrideId || row.plannerOverrideId,
      plannableType: prev.plannableType || row.plannableType,
      description: prev.description || row.description || "",
      canvasComments: mergeCommentLists(prev.canvasComments, row.canvasComments),
    });
  };

  try {
    const todo = await canvasFetch(host, token, "/users/self/todo?per_page=50");
    if (Array.isArray(todo)) todo.forEach((item) => add(assignmentFromTodo(host, item, coursesById)));
  } catch {
    // planner is the fallback
  }

  try {
    const start = encodeURIComponent(isoDaysFromNow(-7));
    const end = encodeURIComponent(isoDaysFromNow(45));
    const planner = await canvasFetch(
      host,
      token,
      `/planner/items?start_date=${start}&end_date=${end}&per_page=50`
    );
    if (Array.isArray(planner)) {
      planner.forEach((item) => add(assignmentFromPlanner(host, item, coursesById)));
    }
  } catch {
    // todo-only is fine
  }

  const self = await canvasFetch(host, token, "/users/self").catch(() => null);
  const selfId = String(self?.id || "");
  await Promise.all(
    courses.slice(0, 8).map(async (course) => {
      const id = encodeURIComponent(String(course?.id || ""));
      if (!id) return;
      const rows = await canvasFetch(
        host,
        token,
        `/courses/${id}/students/submissions?student_ids[]=self&include[]=submission_comments&include[]=assignment&per_page=30`,
        1
      ).catch(() => []);
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        const comments = teacherCommentsFromSubmission(row, selfId);
        const canvasId = String(row?.assignment?.id || row?.assignment_id || "");
        if (!canvasId) continue;
        const description = htmlToText(row?.assignment?.description);
        const prev = seen.get(canvasId);
        if (prev) {
          if (comments.length) prev.canvasComments = mergeCommentLists(prev.canvasComments, comments);
          if (description && !prev.description) prev.description = description;
          continue;
        }
        if (!comments.some((item) => commentIsRecent(item))) continue;
        const asg = row.assignment || {};
        const title = String(asg.name || "").trim();
        if (!title) continue;
        seen.set(canvasId, {
          id: canvasId,
          canvasId,
          canvasLink: absCanvasUrl(host, asg.html_url),
          title,
          courseName: prettyCourseName(course?.name || ""),
          courseId: String(course.id || asg.course_id || ""),
          due: String(asg.due_at || "").trim(),
          tag: inferTag({ ...asg, name: title, title }),
          done: Boolean(row.submitted_at),
          description,
          canvasComments: comments,
          plannerOverrideId: "",
          plannableType: "assignment",
        });
      }
    })
  );

  return [...seen.values()]
    .sort((a, b) => String(a.due || "9999").localeCompare(String(b.due || "9999")))
    .slice(0, ASSIGN_CAP);
}

export async function dashboardPayload(host, token) {
  const self = await validateToken(host, token);
  const [courses, assignments] = await Promise.all([
    listCourses(host, token),
    listAssignments(host, token),
  ]);
  return { self, courses, assignments };
}
