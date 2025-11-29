// File: tests/nfr_publish_to_search_freshness.spec.ts

import { test, expect } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";

/**
 * CONFIGURATION
 * -------------
 * You can override these via environment variables to make dry-runs smaller.
 */
const FRONTEND_BASE_URL =
  process.env.FRONTEND_BASE_URL || "http://localhost:5173";

const EMPLOYER_EMAIL =
  process.env.EMPLOYER_EMAIL || "employer@example.com"; // MUST exist
const EMPLOYER_PASSWORD =
  process.env.EMPLOYER_PASSWORD || "password"; // MUST be correct

// Default counts per window per acceptance plan: 250 each (peak + off-peak)
const JOBS_PER_WINDOW = Number(process.env.NFR_JOBS_PER_WINDOW || "250");

// Poll every 15 seconds as per acceptance plan
const POLL_INTERVAL_MS = Number(process.env.NFR_POLL_INTERVAL_MS || "15000");

// Safety timeout per job (e.g. 30 minutes)
const MAX_POLL_TIME_MS = Number(
  process.env.NFR_MAX_POLL_TIME_MS || `${30 * 60 * 1000}`
);

// Results output file
const OUTPUT_DIR = process.env.NFR_OUTPUT_DIR || "nfr-results";
const OUTPUT_FILE = path.join(
  OUTPUT_DIR,
  `publish_to_search_freshness_${Date.now()}.csv`
);

/**
 * Helper: percentile (p between 0 and 1) of a numeric array.
 */
function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return NaN;
  const index = Math.ceil(p * sortedValues.length) - 1;
  const clampedIndex = Math.min(
    Math.max(index, 0),
    sortedValues.length - 1
  );
  return sortedValues[clampedIndex];
}

/**
 * Record type for each job’s measurement.
 */
type TrafficWindow = "peak" | "offpeak";

interface JobLatencyRecord {
  jobIndex: number;
  trafficWindow: TrafficWindow;
  jobTitle: string;
  publishedAtClientMs: number;
  firstIndexedAtClientMs: number | null; // null if timeout
  latencySeconds: number | null;
  status: "found" | "timeout" | "error";
  errorMessage?: string;
}

/**
 * Utility: ensure output directory exists.
 */
function ensureOutputDir() {
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }
}

/**
 * Utility: write CSV file with all job records.
 */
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
  console.log(`Wrote NFR latency results to: ${OUTPUT_FILE}`);
}

/**
 * Warn at runtime about backend pre-reqs (published_at / first_indexed_at logging).
 * We’re using client timestamps as a fallback.
 */
function logBackendPreReqWarning() {
  console.warn(
    [
      "WARN: Backend 'published_at' / 'first_indexed_at' logging cannot be verified from the frontend.",
      "      This test uses client-observed timestamps:",
      "        - publishedAtClientMs = time when Create Job request is submitted/accepted.",
      "        - firstIndexedAtClientMs = time when the job first appears in Home search results.",
      "      If you implement backend logging, you can correlate these results with server-side metrics.",
    ].join("\n")
  );
}

/**
 * Log in as employer via the real UI.
 * After running, the Playwright context will be authenticated.
 */
async function loginAsEmployer(page) {
  await page.goto(FRONTEND_BASE_URL + "/login", { waitUntil: "networkidle" });

  // Login form fields as per frontend implementation:
  // - first input (type="email") for email
  // - second input (type="password") for password
  await page.locator('input[type="email"]').fill(EMPLOYER_EMAIL);
  await page.locator('input[type="password"]').fill(EMPLOYER_PASSWORD);
  await page.getByRole("button", { name: /login/i }).click();

  // Wait for navbar text "Logged in as <email>" as confirmation.
  await page.waitForTimeout(1000);
  await expect(
    page.getByText(new RegExp(`Logged in as\\s+${EMPLOYER_EMAIL}`, "i"))
  ).toBeVisible();
}

/**
 * Create a job via Employer Jobs page UI and return its title + publish timestamp.
 */
async function createJobViaUi(
  page,
  trafficWindow: TrafficWindow,
  jobIndex: number
): Promise<{ jobTitle: string; publishedAtClientMs: number }> {
  const today = new Date();
  const y = today.getFullYear();
  const m = String(today.getMonth() + 1).padStart(2, "0");
  const d = String(today.getDate()).padStart(2, "0");

  const jobTitle = `NFR2-FRESHNESS-${y}${m}${d}-${trafficWindow.toUpperCase()}-${String(
    jobIndex
  ).padStart(3, "0")}`;

  // Navigate to Employer Jobs page
  await page.goto(FRONTEND_BASE_URL + "/employer/jobs", {
    waitUntil: "networkidle",
  });

  // Employer Jobs form order (per frontend code):
  // form input sequence: [Title, Company, Location]
  const inputs = page.locator("form >> input");
  const textareas = page.locator("form >> textarea");

  // Fill Title
  await inputs.nth(0).fill(jobTitle);
  // Company
  await inputs.nth(1).fill("TestCo");
  // Location
  await inputs.nth(2).fill("Remote");
  // Description (first textarea)
  await textareas.nth(0).fill(
    `Freshness test job #${jobIndex} (${trafficWindow} window).`
  );
  // Teaser (second textarea, optional)
  await textareas.nth(1).fill(
    `${trafficWindow === "peak" ? "Peak" : "Off-peak"} freshness test.`
  );

  // Capture client publish timestamp just before clicking "Create job"
  const publishedAtClientMs = Date.now();

  await page.getByRole("button", { name: /create job/i }).click();

  // Wait briefly for job to appear in "Your job postings" or for network idle
  await page.waitForTimeout(1000);

  // Basic sanity check: the new job title should be visible somewhere on the page
  await expect(page.getByText(jobTitle)).toBeVisible();

  return { jobTitle, publishedAtClientMs };
}

/**
 * Poll the Home search page every POLL_INTERVAL_MS until the job appears
 * or until MAX_POLL_TIME_MS is exceeded.
 *
 * Returns firstIndexedAtClientMs (number) or null on timeout.
 */
async function waitForJobToAppearInSearch(
  page,
  jobTitle: string
): Promise<number | null> {
  const start = Date.now();

  while (Date.now() - start <= MAX_POLL_TIME_MS) {
    await page.goto(FRONTEND_BASE_URL + "/", { waitUntil: "networkidle" });

    // Search page: Keyword input has placeholder "Title, company, skills..."
    const keywordInput = page.getByPlaceholder("Title, company, skills...");
    await keywordInput.fill(jobTitle);

    // Clear other filters (if needed)
    // (Location and Company inputs exist, but leaving them empty is fine.)
    await page.getByRole("button", { name: /search/i }).click();

    // Give results a chance to render
    await page.waitForTimeout(1000);

    const resultLocator = page.getByText(jobTitle, { exact: false });

    if (await resultLocator.count().then((c) => c > 0)) {
      const firstIndexedAtClientMs = Date.now();
      return firstIndexedAtClientMs;
    }

    // Not found yet; wait POLL_INTERVAL_MS then retry
    await page.waitForTimeout(POLL_INTERVAL_MS);
  }

  // Timed out
  return null;
}

/**
 * Main test:
 * Executes the full NFR Publish-to-Search Freshness test for both peak and off-peak windows.
 *
 * NOTE: To fully respect the "peak" vs "off-peak" distinction,
 * you should schedule two runs of this test during appropriate time windows
 * or parameterize `trafficWindow` and run separately.
 *
 * For simplicity, this script runs both sequentially. In production use,
 * you may prefer separate test executions around real traffic patterns.
 */
test("NFR #2 - Publish-to-Search Freshness (Peak & Off-peak)", async ({
  page,
}) => {
  logBackendPreReqWarning();

  console.log(
    `Running Publish-to-Search Freshness test with JOBS_PER_WINDOW=${JOBS_PER_WINDOW}, POLL_INTERVAL_MS=${POLL_INTERVAL_MS}, MAX_POLL_TIME_MS=${MAX_POLL_TIME_MS}`
  );

  // 1. Login as employer
  await loginAsEmployer(page);

  const allRecords: JobLatencyRecord[] = [];

  // Helper to run the full flow for a given traffic window
  const runForWindow = async (trafficWindow: TrafficWindow) => {
    for (let i = 1; i <= JOBS_PER_WINDOW; i++) {
      const jobIndex = i;
      console.log(
        `[${trafficWindow}] Creating job ${jobIndex}/${JOBS_PER_WINDOW}...`
      );

      try {
        // Step A: Create job via Employer UI
        const { jobTitle, publishedAtClientMs } = await createJobViaUi(
          page,
          trafficWindow,
          jobIndex
        );

        console.log(
          `[${trafficWindow}] Job created: title="${jobTitle}", publishedAtClientMs=${publishedAtClientMs}`
        );

        // Step B: Poll home search until job appears
        console.log(
          `[${trafficWindow}] Polling search for job "${jobTitle}"...`
        );
        const firstIndexedAtClientMs = await waitForJobToAppearInSearch(
          page,
          jobTitle
        );

        if (firstIndexedAtClientMs === null) {
          console.warn(
            `[${trafficWindow}] TIMEOUT: Job "${jobTitle}" did not appear in search within MAX_POLL_TIME_MS=${MAX_POLL_TIME_MS}`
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
            `[${trafficWindow}] Job "${jobTitle}" first appeared after ${latencySeconds.toFixed(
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
          `[${trafficWindow}] ERROR while processing job index=${jobIndex}:`,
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

  // 2. Run for peak window
  await runForWindow("peak");

  // 3. Run for off-peak window
  // NOTE: In practice, you may schedule this part in a separate run during low traffic hours.
  await runForWindow("offpeak");

  // 4. Persist raw data
  writeCsv(allRecords);

  // 5. Compute P95 / P99 on FOUND jobs only
  const foundLatencies = allRecords
    .filter((r) => r.status === "found" && r.latencySeconds !== null)
    .map((r) => r.latencySeconds as number)
    .sort((a, b) => a - b);

  if (foundLatencies.length === 0) {
    test.fail(true, "No jobs were successfully indexed in search (no data).");
    return;
  }

  const p95Seconds = percentile(foundLatencies, 0.95);
  const p99Seconds = percentile(foundLatencies, 0.99);

  const p95Minutes = p95Seconds / 60;
  const p99Minutes = p99Seconds / 60;

  console.log(
    `NFR #2 Publish-to-Search Freshness metrics:
    - Total jobs (all statuses): ${allRecords.length}
    - Found jobs: ${foundLatencies.length}
    - P95 latency: ${p95Seconds.toFixed(1)} seconds (${p95Minutes.toFixed(
      2
    )} minutes)
    - P99 latency: ${p99Seconds.toFixed(1)} seconds (${p99Minutes.toFixed(
      2
    )} minutes)`
  );

  // 6. Acceptance criteria:
  //    P95 ≤ 5 minutes (300 seconds) AND P99 ≤ 10 minutes (600 seconds)
  expect(p95Seconds).toBeLessThanOrEqual(5 * 60);
  expect(p99Seconds).toBeLessThanOrEqual(10 * 60);
});
