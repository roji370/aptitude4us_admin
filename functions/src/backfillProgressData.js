/**
 * One-off pre-launch backfill for the progress feature.
 *
 * DRY RUN by default — prints what it would change. Pass --apply to write.
 *
 *   cd functions
 *   GOOGLE_APPLICATION_CREDENTIALS=serviceAccountKey.json node src/backfillProgressData.js
 *   GOOGLE_APPLICATION_CREDENTIALS=serviceAccountKey.json node src/backfillProgressData.js --apply
 *
 * Steps:
 *   1. Audit video `duration` in every module. Numeric strings are coerced to
 *      numbers (--apply). Missing / non-numeric / out-of-range values are
 *      REPORTED, never guessed — set them manually (seconds), or use
 *      seedAndBackfill.js to probe a file. Videos without a valid duration
 *      cannot be completed by students.
 *   2. Write `examReadiness: 0` for students who don't have the field, so the
 *      dashboard average and its student count agree.
 *   3. Recalculate courseProgress for every student who already has a progress
 *      doc (never creates docs for unstarted students), then refresh the user's
 *      examReadiness/totalCoursesCompleted. Stored data predates the fixes.
 */

const admin = require("firebase-admin");

admin.initializeApp({ projectId: "apt4us-afb04" });
const db = admin.firestore();

// Required AFTER initializeApp (progress.js calls admin.firestore() on load).
const { _internal } = require("./progress");
const {
  MIN_PLAUSIBLE_DURATION_S,
  MAX_PLAUSIBLE_DURATION_S,
} = require("./progressHelpers");

const APPLY = process.argv.includes("--apply");
const tag = APPLY ? "[APPLY]" : "[DRY-RUN]";

async function auditDurations() {
  console.log(`\n=== 1. Video durations ${tag} ===`);
  const snap = await db.collection("modules").get();
  const problems = [];
  let ok = 0;
  let coerced = 0;

  for (const doc of snap.docs) {
    const data = doc.data();
    const videos = data.content?.videos || [];
    if (videos.length === 0) continue;

    let changed = false;
    const next = videos.map((v) => {
      let d = v.duration;
      if (typeof d === "string" && d.trim() !== "" && Number.isFinite(Number(d))) {
        console.log(`  ~ ${doc.id}/${v.id}: "${d}" → ${Number(d)} (string → number)`);
        d = Number(d);
        coerced++;
        changed = true;
        v = { ...v, duration: d };
      }
      const valid =
        typeof d === "number" &&
        Number.isFinite(d) &&
        d >= MIN_PLAUSIBLE_DURATION_S &&
        d <= MAX_PLAUSIBLE_DURATION_S;
      if (valid) ok++;
      else {
        problems.push(
          `${doc.id}/${v.id} "${v.title ?? ""}" duration=${JSON.stringify(v.duration)}`
        );
      }
      return v;
    });

    if (changed && APPLY) {
      await doc.ref.update({ "content.videos": next });
    }
  }

  console.log(`  valid: ${ok}, coerced: ${coerced}, need attention: ${problems.length}`);
  for (const p of problems) {
    console.log(`  ✗ ${p}  (expected seconds in ${MIN_PLAUSIBLE_DURATION_S}..${MAX_PLAUSIBLE_DURATION_S})`);
  }
  if (problems.length) {
    console.log("  ⚠ These videos cannot be completed until a valid duration (seconds) is set.");
  }
}

async function backfillExamReadiness() {
  console.log(`\n=== 2. examReadiness default ${tag} ===`);
  const snap = await db.collection("users").where("role", "==", "student").get();
  const missing = snap.docs.filter((d) => typeof d.data().examReadiness !== "number");
  console.log(`  students: ${snap.size}, missing examReadiness: ${missing.length}`);
  if (!APPLY) return;
  for (const d of missing) await d.ref.update({ examReadiness: 0 });
}

async function recalcAll() {
  console.log(`\n=== 3. Recalculate progress ${tag} ===`);
  const snap = await db.collection("users").where("role", "==", "student").get();
  let courses = 0;
  let users = 0;

  for (const u of snap.docs) {
    const assigned = u.data().assignedCourseIds ?? [];
    const cpSnaps = assigned.length
      ? await db.getAll(
        ...assigned.map((cid) => db.doc(`progress/${u.id}/courseProgress/${cid}`))
      )
      : [];
    const started = cpSnaps.filter((s) => s.exists).map((s) => s.id);
    console.log(`  ${u.id}: ${assigned.length} assigned, ${started.length} started`);
    if (!APPLY) continue;

    for (const cid of started) {
      await _internal.recalculateCourseProgress(u.id, cid);
      courses++;
    }
    const r = await _internal.computeReadinessForUser(u.id, assigned);
    await u.ref.update({
      examReadiness: r.examReadiness,
      totalCoursesCompleted: r.completed,
    });
    users++;
  }
  if (APPLY) console.log(`  recalculated ${courses} course docs for ${users} students`);
}

async function main() {
  console.log(`Progress backfill ${tag}`);
  await auditDurations();
  await backfillExamReadiness();
  await recalcAll();
  console.log(APPLY ? "\n✅ Done." : "\nDry run complete. Re-run with --apply to write.");
  process.exit(0);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});

