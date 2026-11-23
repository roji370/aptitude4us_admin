const { computeContentItemUpdate } = require("../../functions/src/progressHelpers");

const ids = { userId: "u1", courseId: "c1", moduleId: "m1", contentId: "x1" };
const T0 = { t: "t0" }; // opaque timestamps
const T1 = { t: "t1" };
const mk = (over) => ({
  existing: null, contentType: "note", action: "start", progressData: {},
  found: { item: { id: "x1" }, type: "note" },
  now: T1, nowMs: 1_000_000, threshold: 90, ids, ...over,
});

describe("computeContentItemUpdate", () => {
  test("B1: type-mismatched complete is rejected", () => {
    expect(() => computeContentItemUpdate(mk({
      contentType: "note", action: "complete",
      found: { item: { id: "x1", duration: 100 }, type: "video" },
    }))).toThrow(/mismatch/);
  });

  test("missing item is rejected", () => {
    expect(() => computeContentItemUpdate(mk({ found: null }))).toThrow(/not found/);
  });

  test("note: start stays in_progress; complete completes", () => {
    expect(computeContentItemUpdate(mk()).status).toBe("in_progress");
    const r = computeContentItemUpdate(mk({ action: "complete" }));
    expect(r.status).toBe("completed");
    expect(r.update.completedAt).toBe(T1);
  });

  test("B2: reopening a completed item keeps status and original completedAt", () => {
    const existing = { status: "completed", completedAt: T0, viewCount: 1, firstAccessedAt: T0 };
    const r = computeContentItemUpdate(mk({ existing, action: "start" }));
    expect(r.status).toBe("completed");
    expect(r.update.completedAt).toBe(T0);
    expect(r.update.viewCount).toBe(2);
    expect(r.update.firstAccessedAt).toBe(T0);
  });

  test("B2: repeated complete does not re-stamp completedAt", () => {
    const existing = { status: "completed", completedAt: T0 };
    const r = computeContentItemUpdate(mk({ existing, action: "complete" }));
    expect(r.update.completedAt).toBe(T0);
  });

  test("B2: video start with no payload sets lastServerCheckAt", () => {
    const r = computeContentItemUpdate(mk({
      contentType: "video", found: { item: { id: "x1", duration: 300 }, type: "video" },
      progressData: undefined,
    }));
    expect(r.update.videoProgress.lastServerCheckAt).toBe(1_000_000);
    expect(r.status).toBe("in_progress");
  });

  test("B2: completed video stays completed when duration later changes", () => {
    const existing = {
      status: "completed", completedAt: T0,
      videoProgress: { watchedSegments: [{ start: 0, end: 50 }], lastServerCheckAt: 999_000 },
    };
    const r = computeContentItemUpdate(mk({
      existing, contentType: "video", action: "update_position",
      found: { item: { id: "x1", duration: 3000 }, type: "video" },
    }));
    expect(r.status).toBe("completed");
    expect(r.update.completedAt).toBe(T0);
  });

  test("video: note+complete cannot complete (type check) and video complete action alone does not complete", () => {
    const r = computeContentItemUpdate(mk({
      contentType: "video", action: "complete",
      found: { item: { id: "x1", duration: 300 }, type: "video" },
    }));
    expect(r.status).toBe("in_progress");
  });

  test("PDF: reaching last page completes; going back never un-completes", () => {
    const found = { item: { id: "x1", pageCount: 10 }, type: "pdf" };
    const done = computeContentItemUpdate(mk({
      contentType: "pdf", found, progressData: { currentPage: 10 },
    }));
    expect(done.status).toBe("completed");
    const back = computeContentItemUpdate(mk({
      contentType: "pdf", found, existing: done.update, progressData: { currentPage: 2 },
    }));
    expect(back.status).toBe("completed");
    expect(back.update.documentProgress.currentPage).toBe(10);
    expect(back.update.completedAt).toBe(T1);
  });

  test("PDF: client-claimed totalPages ignored when server pageCount known", () => {
    const r = computeContentItemUpdate(mk({
      contentType: "pdf", found: { item: { id: "x1", pageCount: 50 }, type: "pdf" },
      progressData: { currentPage: 1, totalPages: 1 },
    }));
    expect(r.status).toBe("in_progress");
    expect(r.update.documentProgress.totalPages).toBe(50);
  });

  test("PDF: invalid pages are ignored", () => {
    const r = computeContentItemUpdate(mk({
      contentType: "pdf", found: { item: { id: "x1", pageCount: 5 }, type: "pdf" },
      progressData: { currentPage: -3 },
    }));
    expect(r.update.documentProgress.currentPage).toBe(0);
    expect(r.status).toBe("in_progress");
  });

  test("malformed video segments surface as Error", () => {
    expect(() => computeContentItemUpdate(mk({
      contentType: "video", found: { item: { id: "x1", duration: 300 }, type: "video" },
      progressData: { watchedSegments: [{ start: NaN, end: 5 }] },
    }))).toThrow(/Invalid segment/);
  });
});

describe("duration sanity range", () => {
  const vid = (duration) => ({ item: { id: "x1", duration }, type: "video" });
  const seg = { watchedSegments: [{ start: 0, end: 5 }] };
  test.each([0, 3, 9.9, 100000, NaN, "300"])("implausible duration %p is treated as unknown", (d) => {
    const r = computeContentItemUpdate(mk({ contentType: "video", found: vid(d), progressData: seg }));
    expect(r.update.videoProgress.totalDuration).toBe(0);
    expect(r.status).toBe("in_progress");
  });
  test("a 14s video (real backfilled data) is accepted", () => {
    const r = computeContentItemUpdate(mk({ contentType: "video", found: vid(14), progressData: seg }));
    expect(r.update.videoProgress.totalDuration).toBe(14);
  });
});

describe("error codes (client retry semantics)", () => {
  const { ProgressError } = require("../../functions/src/progressHelpers");
  const code = (fn) => { try { fn(); } catch (e) { return e; } return null; };
  test("missing item → not-found", () => {
    const e = code(() => computeContentItemUpdate(mk({ found: null })));
    expect(e).toBeInstanceOf(ProgressError);
    expect(e.code).toBe("not-found");
  });
  test("type mismatch → invalid-argument", () => {
    const e = code(() => computeContentItemUpdate(mk({
      contentType: "note", found: { item: { id: "x1" }, type: "video" } })));
    expect(e.code).toBe("invalid-argument");
  });
  test("malformed segment → invalid-argument", () => {
    const e = code(() => computeContentItemUpdate(mk({
      contentType: "video", found: { item: { id: "x1", duration: 300 }, type: "video" },
      progressData: { watchedSegments: [{ start: -1, end: 2 }] } })));
    expect(e.code).toBe("invalid-argument");
  });
  test("too many segments → invalid-argument", () => {
    const segs = Array.from({ length: 501 }, (_, i) => ({ start: i, end: i + 0.5 }));
    const e = code(() => computeContentItemUpdate(mk({
      contentType: "video", found: { item: { id: "x1", duration: 3000 }, type: "video" },
      progressData: { watchedSegments: segs } })));
    expect(e.code).toBe("invalid-argument");
  });
  test("unexpected bug is NOT a ProgressError (→ internal, retryable)", () => {
    const e = code(() => computeContentItemUpdate(mk({ found: { type: "note" }, contentType: "video" })));
    // type mismatch is typed; force a genuine TypeError via null found.item on video
    const e2 = code(() => computeContentItemUpdate(mk({ contentType: "video", found: { type: "video" } })));
    expect(e).toBeInstanceOf(ProgressError);
    expect(e2).not.toBeInstanceOf(ProgressError);
  });
});
