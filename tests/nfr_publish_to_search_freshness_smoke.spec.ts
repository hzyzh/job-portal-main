// File: tests/nfr_publish_to_search_freshness_smoke.spec.ts

import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";

/**
 * CONFIGURATION (SMOKE VERSION)
 * -----------------------------
 * Designed to run quickly:
 * - Default JOBS_PER_WINDOW: 3 (instead of 250)
 * - Poll interval: 10 seconds
 * - Max per-job wait: 5 minutes
 *
 * You can still override via environment variables if needed.
 */
const FRONTEND_BASE_URL =
  process.env.FRONTEND_BASE_URL || "http://localhost:5173";

const EMPLOYER_EMAIL =
  process.env.EMPLOYER_EMAIL || "employer@example.com"; // MUST exist
const EMPLOYER_PASSWORD =
  process.env.EMPLOYER_PASSWORD || "password"; // MUST be correct

const JOBS_PER_WINDOW = Number(process.env.NFR_JOBS_PER_WINDOW || "3");
const POLL_INTERVAL_MS = Number(process.env.NFR_POLL_INTERVAL_MS || "10000"); // 10s
const MAX_POLL_TIME_MS = Number(
  process.env.NFR_MAX_POLL_TIME_MS || `${5 * 60 * 1000}` // 5 min
);

const OUTPUT_DIR = process.env.NFR_OUTPUT_DIR || "nfr-results";
const OUTPUT_FILE = path.join(
  OUTPUT_DIR,
  `publish_to_search_freshness_smoke_${Date.now()}.csv`
);

type TrafficWindow = "peak" | "offpeak";

interface JobLatencyRecord {
  jobIndex: number;
  trafficWindow: TrafficWindow;
  jobTitle: string;
  publishedAtClientMs: number;
  firstIndexedAtClientMs: number | null;
  latencySeconds: number | null;
  status: "found" | "timeout" | "error";
  errorMessage?: string;
}

function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return NaN;
  const index = Math.ceil(p * sortedValues.length) - 1;
  const clampedIndex = Math.min(
    Math.max(index, 0),
    sortedValues.length - 1
  );
  return sortedValues[clampedIndex];
}

function ensureOutputDir() {
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }
}

function writeCsv(records: JobLatencyRecord[]) {
  ensureOutputDir();
  const header = [
    "jobIndex",
    "trafficWindow",
    "jobTitle",
    "publishedAtClientMs",
    "firstIndexedAtClientMs",
    "latencySeconds",
    "status",
    "errorMessage",
  ];
  const lines = [header.join(",")];
  for (const r of records) {
    lines.push(
      [
        r.jobIndex,
        r.trafficWindow,
        `"${r.jobTitle.replace(/"/g, '""')}"`,
        r.publishedAtClientMs,
        r.firstIndexedAtClientMs ?? "",
        r.latencySeconds ?? "",
        r.status,
        r.errorMessage ? `"${r.errorMessage.replace(/"/g, '""')}"` : "",
      ].join(",")
    );
  }
  fs.writeFileSync(OUTPUT_FILE, lines.join("\n"), "utf-8");
  console.log(`Wrote SMOKE NFR latency results to: ${OUTPUT_FILE}`);
}

function logBackendPreReqWarning() {
  console.warn(
    [
      "WARN (SMOKE): Backend 'published_at' / 'first_indexed_at' logging cannot be verified from the frontend.",
      "             This test uses client-observed timestamps:",
      "               - publishedAtClientMs = time when Create Job request is submitted/accepted.",
      "               - firstIndexedAtClientMs = time when the job first appears in Home search results.",
    ].join("\n")
  );
}

async function loginAsEmployer(page) {
  await page.goto(FRONTEND_BASE_URL + "/login", { waitUntil: "networkidle" });

  await page.locator('input[type="email"]').fill(EMPLOYER_EMAIL);
  await page.locator('input[type="password"]').fill(EMPLOYER_PASSWORD);
  await page.getByRole("button", { name: /login/i }).click();

  await page.waitForTimeout(1000);
  await expect(
    page.getByText(new RegExp(`Logged in as\\s+${EMPLOYER_EMAIL}`, "i"))
  ).toBeVisible();
}

async function createJobViaUi(
  page,
  trafficWindow: TrafficWindow,
  jobIndex: number
): Promise<{ jobTitle: string; publishedAtClientMs: number }> {
  const today = new Date();
  const y = today.getFullYear();
  const m = String(today.getMonth() + 1).padStart(2, "0");
  const d = String(today.getDate()).padStart(2, "0");

  const jobTitle = `NFR2-FRESH-SMOKE-${y}${m}${d}-${trafficWindow.toUpperCase()}-${String(
    jobIndex
  ).padStart(3, "0")}`;

  await page.goto(FRONTEND_BASE_URL + "/employer/jobs", {
    waitUntil: "networkidle",
  });

  const inputs = page.locator("form >> input");
  const textareas = page.locator("form >> textarea");

  await inputs.nth(0).fill(jobTitle); // Title
  await inputs.nth(1).fill("TestCo Smoke"); // Company
  await inputs.nth(2).fill("Remote"); // Location

  await textareas
    .nth(0)
    .fill(`Smoke freshness test job #${jobIndex} (${trafficWindow} window).`);
  await textareas
    .nth(1)
    .fill(
      `${trafficWindow === "peak" ? "Peak" : "Off-peak"} freshness SMOKE test.`
    );

  const publishedAtClientMs = Date.now();

  await page.getByRole("button", { name: /create job/i }).click();
  await page.waitForTimeout(1000);

  await expect(page.getByText(jobTitle)).toBeVisible();

  return { jobTitle, publishedAtClientMs };
}

async function waitForJobToAppearInSearch(
  page,
  jobTitle: string
): Promise<number | null> {
  const start = Date.now();

  while (Date.now() - start <= MAX_POLL_TIME_MS) {
    await page.goto(FRONTEND_BASE_URL + "/", { waitUntil: "networkidle" });

    const keywordInput = page.getByPlaceholder("Title, company, skills...");
    await keywordInput.fill(jobTitle);

    await page.getByRole("button", { name: /search/i }).click();
    await page.waitForTimeout(1000);

    const resultLocator = page.getByText(jobTitle, { exact: false });

    if (await resultLocator.count().then((c) => c > 0)) {
      return Date.now();
    }

    await page.waitForTimeout(POLL_INTERVAL_MS);
  }

  return null;
}

test("SMOKE - NFR #2 Publish-to-Search Freshness", async ({ page }) => {
  logBackendPreReqWarning();

  console.log(
    `SMOKE test for Publish-to-Search Freshness: JOBS_PER_WINDOW=${JOBS_PER_WINDOW}, POLL_INTERVAL_MS=${POLL_INTERVAL_MS}, MAX_POLL_TIME_MS=${MAX_POLL_TIME_MS}`
  );

  await loginAsEmployer(page);

  const allRecords: JobLatencyRecord[] = [];

  const runForWindow = async (trafficWindow: TrafficWindow) => {
    for (let i = 1; i <= JOBS_PER_WINDOW; i++) {
      const jobIndex = i;
      console.log(
        `[SMOKE ${trafficWindow}] Creating job ${jobIndex}/${JOBS_PER_WINDOW}...`
      );

      try {
        const { jobTitle, publishedAtClientMs } = await createJobViaUi(
          page,
          trafficWindow,
          jobIndex
        );

        console.log(
          `[SMOKE ${trafficWindow}] Job created: "${jobTitle}", publishedAtClientMs=${publishedAtClientMs}`
        );

        console.log(
          `[SMOKE ${trafficWindow}] Polling search for "${jobTitle}"...`
        );
        const firstIndexedAtClientMs = await waitForJobToAppearInSearch(
          page,
          jobTitle
        );

        if (firstIndexedAtClientMs === null) {
          console.warn(
            `[SMOKE ${trafficWindow}] TIMEOUT: "${jobTitle}" did not appear in search within ${MAX_POLL_TIME_MS} ms`
          );
          allRecords.push({
            jobIndex,
            trafficWindow,
            jobTitle,
            publishedAtClientMs,
            firstIndexedAtClientMs: null,
            latencySeconds: null,
            status: "timeout",
          });
        } else {
          const latencySeconds =
            (firstIndexedAtClientMs - publishedAtClientMs) / 1000;
          console.log(
            `[SMOKE ${trafficWindow}] "${jobTitle}" first appeared after ${latencySeconds.toFixed(
              1
            )} seconds`
          );
          allRecords.push({
            jobIndex,
            trafficWindow,
            jobTitle,
            publishedAtClientMs,
            firstIndexedAtClientMs,
            latencySeconds,
            status: "found",
          });
        }
      } catch (err: any) {
        console.error(
          `[SMOKE ${trafficWindow}] ERROR jobIndex=${jobIndex}:`,
          err
        );
        allRecords.push({
          jobIndex,
          trafficWindow,
          jobTitle: `ERROR_JOB_INDEX_${jobIndex}`,
          publishedAtClientMs: Date.now(),
          firstIndexedAtClientMs: null,
          latencySeconds: null,
          status: "error",
          errorMessage: err?.message || String(err),
        });
      }
    }
  };

  // Run tiny sample for "peak" and "offpeak" in one go (for smoke).
  await runForWindow("peak");
  await runForWindow("offpeak");

  writeCsv(allRecords);

  const foundLatencies = allRecords
    .filter((r) => r.status === "found" && r.latencySeconds !== null)
    .map((r) => r.latencySeconds as number)
    .sort((a, b) => a - b);

  if (foundLatencies.length === 0) {
    test.fail(true, "SMOKE: No jobs were successfully indexed in search.");
    return;
  }

  const p95Seconds = percentile(foundLatencies, 0.95);
  const p99Seconds = percentile(foundLatencies, 0.99);

  const p95Minutes = p95Seconds / 60;
  const p99Minutes = p99Seconds / 60;

  console.log(
    `SMOKE NFR #2 metrics:
    - Total jobs (all statuses): ${allRecords.length}
    - Found jobs: ${foundLatencies.length}
    - P95 latency: ${p95Seconds.toFixed(1)} s (${p95Minutes.toFixed(2)} min)
    - P99 latency: ${p99Seconds.toFixed(1)} s (${p99Minutes.toFixed(2)} min)`
  );

  // Same acceptance thresholds as full test:
  expect(p95Seconds).toBeLessThanOrEqual(5 * 60);
  expect(p99Seconds).toBeLessThanOrEqual(10 * 60);
});
