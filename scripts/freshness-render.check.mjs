// Production-page check for observation and snapshot freshness (CHE-22), run
// locally and in CI.
//
// Serves this checkout on an ephemeral loopback port, loads the real
// index.html/app.js in Chromium with a frozen page clock, substitutes only the
// fixture paths, and asserts the rendered DOM.
// A separate context with the service worker enabled checks that the shipped
// static cache includes the freshness module.
//
//   node scripts/freshness-render.check.mjs
//
// Playwright is not a project dependency. Set PLAYWRIGHT_MODULE to the
// absolute path of a Playwright package entry point (for example an isolated
// install's node_modules/playwright/index.js), or run from a directory where
// `require("playwright")` resolves. Keep that installation outside the checkout.

import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_DIR = path.join(ROOT, "tests", "fixtures", "freshness");
const STATIC_CACHE = "clear-lake-watch-static-v5";
const FRESHNESS_MODULE_PATH = "/scripts/freshness-status.js";

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};

const readJson = (filePath) => JSON.parse(readFileSync(filePath, "utf8"));
const pinnedManifest = () => readJson(path.join(FIXTURE_DIR, "clw-manifest-2026-05-05.json"));
const pinnedWeather = () =>
  readJson(path.join(FIXTURE_DIR, "clw-weather-context-2026-05-13.json"));
const unavailableWeather = () => readJson(path.join(ROOT, "data", "weather-context.example.json"));

// The May 5, 2026 live snapshot, pinned by Git blob id in
// tests/public_mirror_fixtures.py and left unchanged by a reviewed refresh of
// data/. Cases that assert snapshot dates use it, with the generation time
// stated explicitly, so a refresh of the served data/live.json cannot look
// like a dashboard regression.
const PINNED_LIVE_PATH = path.join(
  ROOT,
  "tests",
  "fixtures",
  "public-mirror-2026-05-05",
  "data",
  "live.json",
);
const PINNED_LIVE_GENERATED_AT = "2026-05-05T01:44:50.0415334-07:00";
const pinnedLiveAt = (generatedAt = PINNED_LIVE_GENERATED_AT) => ({
  ...readJson(PINNED_LIVE_PATH),
  generatedAt,
});

const loadPlaywright = async () => {
  const explicitPath = process.env.PLAYWRIGHT_MODULE;

  if (explicitPath) {
    const loaded = await import(pathToFileURL(path.resolve(explicitPath)).href);
    return loaded.chromium ? loaded : loaded.default;
  }

  try {
    return createRequire(path.join(process.cwd(), "noop.cjs"))("playwright");
  } catch (error) {
    throw new Error(
      "Playwright could not be loaded. Set PLAYWRIGHT_MODULE to the absolute path of a " +
        `Playwright package entry point outside this checkout. (${error.message})`,
    );
  }
};

const startServer = () =>
  new Promise((resolve, reject) => {
    const server = createServer(async (request, response) => {
      try {
        const { pathname } = new URL(request.url, "http://127.0.0.1");
        const relative = decodeURIComponent(pathname).replace(/^\/+/, "") || "index.html";
        const filePath = path.resolve(ROOT, relative);
        const insideRoot = filePath.startsWith(`${ROOT}${path.sep}`);
        const hidden = relative.split("/").some((segment) => segment.startsWith("."));
        const info = insideRoot && !hidden ? await stat(filePath).catch(() => null) : null;

        if (!info?.isFile()) {
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          response.end("Not found");
          return;
        }

        response.writeHead(200, {
          "cache-control": "no-store",
          "content-type":
            MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
        });
        response.end(await readFile(filePath));
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        response.end(String(error));
      }
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

const isLoopback = (url) => {
  const { protocol, hostname } = new URL(url);
  return (
    ["data:", "blob:", "about:"].includes(protocol) ||
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "[::1]"
  );
};

const normalize = (text) => (text ?? "").replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------------------
// Page inspection helpers

const cardsIn = (page, gridSelector) =>
  page.$$eval(`${gridSelector} > *`, (elements) =>
    elements.map((element) => ({
      text: element.textContent.replace(/\s+/g, " ").trim(),
      visible: element.getClientRects().length > 0 &&
        getComputedStyle(element).visibility !== "hidden",
      times: Array.from(element.querySelectorAll("time")).map((time) => ({
        datetime: time.getAttribute("datetime"),
        text: time.textContent.replace(/\s+/g, " ").trim(),
      })),
      exactTexts: Array.from(element.querySelectorAll("*"))
        .filter((child) => child.children.length === 0)
        .map((child) => child.textContent.replace(/\s+/g, " ").trim()),
      // Snapshot strip cards: label and value as separate fields.
      label: element.querySelector(".stat-label")?.textContent.replace(/\s+/g, " ").trim() ?? null,
      value:
        element.querySelector(".snapshot-status-value, .stat-value")?.textContent.replace(/\s+/g, " ").trim() ??
        null,
    })),
  );

const stripValue = (stripCards, label) =>
  stripCards.find((card) => card.label === label)?.value ?? null;

const assertStripValue = (check, stripCards, label, expected) => {
  const actual = stripValue(stripCards, label);
  check.ok(actual === expected, `snapshot strip "${label}": expected "${expected}", saw "${actual}"`);
};

const makeChecker = () => {
  const failures = [];
  return {
    failures,
    ok(condition, message) {
      if (!condition) {
        failures.push(message);
      }
    },
    includes(haystack, needle, where) {
      if (!haystack.includes(needle)) {
        failures.push(`${where}: expected text "${needle}"`);
      }
    },
    excludes(haystack, needle, where) {
      if (haystack.includes(needle)) {
        failures.push(`${where}: unexpected text "${needle}"`);
      }
    },
  };
};

const findCard = (cards, needle) => cards.find((card) => card.text.includes(needle));

const assertObservationTime = (check, card, where) => {
  const time = card?.times.find((entry) => entry.datetime === "2026-05-14T05:57:00.000Z");
  check.ok(Boolean(time), `${where}: missing <time datetime="2026-05-14T05:57:00.000Z">`);

  if (time) {
    check.ok(
      time.text === "May 13, 2026 at 10:57 PM PDT",
      `${where}: observation time text was "${time.text}"`,
    );
  }
};

const assertGenerationShownSeparately = (check, cards, where) => {
  const generation = cards
    .flatMap((card) => card.times)
    .find((entry) => entry.datetime === "2026-05-14T06:17:06.349Z");
  check.ok(Boolean(generation), `${where}: missing export generation <time>`);
  check.ok(
    cards.some((card) => card.text.includes("Export generated:")),
    `${where}: missing "Export generated:" line`,
  );
};

const assertNoBareLive = (check, cards, where) => {
  for (const card of cards) {
    for (const text of card.exactTexts) {
      check.ok(!/^live$/i.test(text), `${where}: bare "Live" label`);
      check.ok(!/^status:\s*live$/i.test(text), `${where}: bare "Status: Live" label`);
    }

    const stripped = card.text.replaceAll("Reported live by source", "");
    check.ok(!/\blive\b/i.test(stripped.replaceAll("Not live", "")), `${where}: live claim in "${card.text}"`);
  }
};

const assertFourSourceCards = (check, sourceCards, where) => {
  const visible = sourceCards.filter((card) => card.visible);
  check.ok(visible.length === 4, `${where}: expected 4 visible source cards, saw ${visible.length}`);
};

// ---------------------------------------------------------------------------
// Cases

const T = "2026-11-17T12:00:00Z";
const AT_LIMIT = "2026-05-14T11:57:00Z";
const ONE_SECOND_BEFORE_LIMIT = "2026-05-14T11:56:59Z";
const ONE_SECOND_OVER_LIMIT = "2026-05-14T11:57:01Z";

const withinStatement = "Observation within expected age (6 hours)";
const exceedsStatement = "Observation exceeds expected age (6 hours)";

const weatherAgeCase = (name, asOf, timezoneId, expectStale) => ({
  name,
  asOf,
  timezoneId,
  substitutions: { weather: pinnedWeather(), manifest: pinnedManifest() },
  async verify({ weatherCards }, check) {
    const all = weatherCards.map((card) => card.text).join(" | ");
    const station = findCard(weatherCards, "KELC1");

    check.includes(all, "Reviewed public-source snapshot", "weather grid");
    check.includes(all, "Export status at generation: Partial", "weather grid");
    check.ok(Boolean(station), "weather grid: no KELC1 station card");
    assertObservationTime(check, station, "KELC1 card");
    assertGenerationShownSeparately(check, weatherCards, "weather grid");

    if (station) {
      if (expectStale) {
        check.includes(station.text, exceedsStatement, "KELC1 card");
        check.includes(station.text, "Stale observation", "KELC1 card");
        check.excludes(station.text, "within expected age", "KELC1 card");
      } else {
        check.includes(station.text, withinStatement, "KELC1 card");
        check.excludes(station.text, "exceeds expected age", "KELC1 card");
        check.excludes(station.text, "Stale observation", "KELC1 card");
      }
    }
  },
});

const hydrologyCases = () => {
  const live = pinnedLiveAt();
  const withPointDates = (pointDates) => ({
    ...live,
    hydrologySeries: live.hydrologySeries.map((series, index) => ({
      ...series,
      points: pointDates[index].map((date, pointIndex) => ({ date, value: pointIndex + 1 })),
    })),
  });

  return [
    ["Pinned May 5 hydrology dates", { live }, "April 5, 2026 to May 3, 2026"],
    ["Changed and unordered hydrology dates", {
      live: withPointDates([["2026-06-06", "2026-06-02"], ["2026-06-09", "2026-06-05"]]),
    }, "June 2, 2026 to June 9, 2026"],
    ["Single valid hydrology date", {
      live: withPointDates([["2026-02-30", "2026-03-04"], ["2026-03-04", "2026-03-13T00:00:00Z"]]),
    }, "March 4, 2026"],
    ["Hydrology dates absent", { live: withPointDates([[], []]) }, "Observation dates unavailable."],
    ["Snapshot unavailable", { live: { status: 404 } }, "Observation dates unavailable."],
  ].map(([name, substitutions, expectedCaption]) => ({
    name,
    asOf: T,
    timezoneId: "America/Los_Angeles",
    substitutions,
    async verify({ hydrology }, check) {
      check.ok(
        hydrology.heading === "Hydrology Snapshot",
        'hydrology heading: expected "Hydrology Snapshot", saw ' + JSON.stringify(hydrology.heading),
      );
      check.ok(
        hydrology.visible && hydrology.caption === expectedCaption,
        "hydrology caption: expected visible " + JSON.stringify(expectedCaption) +
          ", saw " + JSON.stringify(hydrology),
      );
    },
  }));
};

const hydrologyTableCases = () => {
  const live = readJson(path.join(ROOT, "data", "live.json"));
  const withoutObservations = {
    ...live,
    hydrologySeries: live.hydrologySeries.map((series) => ({ ...series, points: [] })),
  };

  return [
    {
      name: "Hydrology tables match plotted observations",
      asOf: T,
      timezoneId: "America/Los_Angeles",
      substitutions: {},
      async verify(_evidence, check, page) {
        const cards = page.locator("#trend-grid .trend-card");
        check.ok(await cards.count() === live.hydrologySeries.length, "one card per hydrology series");
        for (const [index, series] of live.hydrologySeries.entries()) {
          const card = cards.nth(index);
          const summary = card.locator("summary");
          const name = series.label + " data table";
          const table = card.getByRole("table", { name: series.label + " daily observations", exact: true });
          if (!(await summary.isVisible())) {
            check.ok(false, name + " disclosure is missing");
            continue;
          }

          check.ok(await summary.textContent() === name, name + " has a distinct label");
          check.ok(!(await table.isVisible()), name + " is initially collapsed");
          await summary.focus();
          await page.keyboard.press(index === 0 ? "Enter" : "Space");
          check.ok(await table.isVisible(), name + " opens from the keyboard");
          if (!(await table.isVisible())) continue;

          const rows = await table.evaluate((element) => ({
            headers: [...element.querySelectorAll("thead th[scope=col]")].map((cell) => cell.textContent),
            points: [...element.querySelectorAll("tbody tr")].map((row) => [
              row.querySelector("th[scope=row]")?.textContent,
              row.querySelector("td")?.textContent,
            ]),
          }));
          check.ok(JSON.stringify(rows.headers) === JSON.stringify(["Date", "Value (" + series.unit + ")"]),
            name + " labels the date and the chart unit");
          const expected = series.points.map(({ date, value }) => [date, String(value)]);
          check.ok(JSON.stringify(rows.points) === JSON.stringify(expected),
            name + " exposes all " + expected.length + " chart points in order");
          check.ok(await summary.evaluate((element) => element === document.activeElement),
            name + " retains focus when expanded");
          await page.keyboard.press(index === 0 ? "Space" : "Enter");
          check.ok(!(await table.isVisible()), name + " closes from the keyboard");
        }
      },
    },
    {
      name: "Empty hydrology series have no table disclosure",
      asOf: T,
      timezoneId: "America/Los_Angeles",
      substitutions: { live: withoutObservations },
      async verify(_evidence, check, page) {
        check.ok(await page.locator("#trend-grid .trend-value").allTextContents().then(
          (values) => values.length === live.hydrologySeries.length && values.every((value) => value === "No data"),
        ), "empty series retain their no-data labels");
        check.ok(await page.locator("#trend-grid summary:visible").count() === 0, "no empty data-table control");
      },
    },
  ];
};

const catalogCases = () => {
  const catalog = readJson(path.join(ROOT, "data", "sources.json"));
  const extendedCatalog = {
    ...catalog,
    sources: [...catalog.sources, { ...catalog.sources[0], name: "Fixture-only source family" }],
  };

  return [
    ["Shipped source catalog", {}, "8"],
    ["Extended source catalog", { sources: extendedCatalog }, "9"],
  ].map(([name, substitutions, expectedCount]) => ({
    name,
    asOf: T,
    timezoneId: "America/Los_Angeles",
    substitutions,
    pagePath: "/project.html",
    async verify({ summaryCards }, check) {
      const families = summaryCards.find(({ label }) => label === "Catalogued source families");
      const automated = summaryCards.find(({ label }) => label === "Automated public feeds");

      check.ok(Boolean(families?.visible), 'catalog card: expected visible "Catalogued source families"');
      check.ok(
        families?.value === expectedCount,
        "catalog count: expected " + expectedCount + ", saw " + (families?.value ?? "no value"),
      );
      check.ok(automated?.visible && automated.value === "2", "automated feed count: expected visible 2");
      check.includes(automated?.text ?? "", "USGS hydrology and FHABS reports", "automated feed note");
      check.ok(
        !summaryCards.some(({ label }) => label === "Verified public feeds"),
        'catalog card: unexpected "Verified public feeds" label',
      );
    },
  }));
};

// ---------------------------------------------------------------------------
// Snapshot generation age and time. The hero, badge, screen-reader summary,
// live summary, and stale notice read live.json `generatedAt`; the snapshot
// strip reads manifest.json `generatedAt`. Each file is checked on its own.

const STALE_NOTICE_TAG = "snapshot-stale";
const UNAVAILABLE_LIVE_SUMMARY =
  "Snapshot generation time unavailable. Dates shown below are observation dates from the source systems.";
// The pinned manifest (strip) and pinned live snapshot (hero, live summary)
// were both generated at 1:44 AM PDT on May 5, 2026.
const PINNED_MANIFEST_GENERATED_DISPLAY = "May 5, 2026 at 1:44 AM PDT";
const PINNED_LIVE_GENERATED_DISPLAY = "May 5, 2026 at 1:44 AM PDT";

// Runs before app.js in the case's own ephemeral context: enables local
// notices and records each constructed notice instead of showing it.
const recordNotices = () => {
  window.__recordedNotices = [];

  class RecordingNotification {
    constructor(title, options = {}) {
      window.__recordedNotices.push({ title, tag: options.tag ?? null });
    }

    static get permission() {
      return "granted";
    }

    static requestPermission() {
      return Promise.resolve("granted");
    }
  }

  Object.defineProperty(window, "Notification", {
    configurable: true,
    writable: true,
    value: RecordingNotification,
  });
  localStorage.setItem("clearLakeNotificationsEnabled", "true");
  localStorage.setItem("clearLakeNotificationRules", JSON.stringify({ stale: true }));
};

const readSnapshotState = (page) =>
  page.evaluate((tag) => {
    const text = (selector) =>
      document.querySelector(selector)?.textContent.replace(/\s+/g, " ").trim() ?? null;

    return {
      liveSummary: text("#live-summary"),
      srSummary: text("#live-sr-summary"),
      liveCardCount: document.querySelectorAll("#live-stats .stat-card").length,
      staleNotices: (window.__recordedNotices ?? []).filter((notice) => notice.tag === tag).length,
      loadFailure: Boolean(document.querySelector(".error-message")),
    };
  }, STALE_NOTICE_TAG);

const snapshotGenerationCases = () => {
  const live = pinnedLiveAt();
  const liveAt = pinnedLiveAt;
  const manifestAt = (generatedAt) => ({ ...pinnedManifest(), generatedAt });
  const expectCardsRendered = (check, state) => {
    check.ok(
      state.liveCardCount === live.liveCards.length,
      `snapshot cards: expected ${live.liveCards.length}, saw ${state.liveCardCount}`,
    );
    check.ok(!state.loadFailure, "load-failure message is shown");
  };

  // Generation pinned to noon Pacific: the old elapsed-24-hour count gives
  // 7 -> 7 across these midnights, the Pacific calendar gives 7 -> 8.
  const thresholdCases = [
    ["PDT", "2026-07-08T12:00:00-07:00", "2026-07-16T06:59:59Z", "2026-07-16T07:00:00Z"],
    ["PST", "2026-11-09T12:00:00-08:00", "2026-11-17T07:59:59Z", "2026-11-17T08:00:00Z"],
  ].flatMap(([zoneLabel, generatedAt, beforeMidnight, atMidnight]) =>
    [
      [beforeMidnight, 7, "Snapshot refreshed 7 days ago"],
      [atMidnight, 8, "Snapshot is 8 days old"],
    ].map(([asOf, ageDays, badgeText]) => ({
      name: `Snapshot age ${ageDays} days across ${zoneLabel} midnight`,
      asOf,
      timezoneId: "America/Los_Angeles",
      substitutions: { live: liveAt(generatedAt), manifest: manifestAt(generatedAt) },
      initScript: recordNotices,
      async verify({ freshnessBadge }, check, page) {
        const state = await readSnapshotState(page);
        check.ok(freshnessBadge?.text === badgeText, `badge: expected "${badgeText}", saw "${freshnessBadge?.text}"`);
        check.includes(state.srSummary ?? "", `Snapshot age is ${ageDays} days.`, "screen-reader summary");
        check.ok(
          state.staleNotices === (ageDays > 7 ? 1 : 0),
          `"${STALE_NOTICE_TAG}" notices: expected ${ageDays > 7 ? 1 : 0}, saw ${state.staleNotices}`,
        );
        expectCardsRendered(check, state);
      },
    })),
  );

  // T is 04:00 PST on November 17; the future value is 1 ms later that day.
  const unusableCases = [
    ["malformed", "not-a-date"],
    ["offset-free", "2026-11-17T04:00:00"],
    ["1 ms in the future on the same Pacific date", "2026-11-17T04:00:00.001-08:00"],
  ].map(([label, generatedAt]) => ({
    name: `Unusable live generation time (${label})`,
    asOf: T,
    timezoneId: "America/Los_Angeles",
    substitutions: { live: liveAt(generatedAt), manifest: pinnedManifest() },
    initScript: recordNotices,
    async verify({ freshnessBadge, hero, stripCards }, check, page) {
      const state = await readSnapshotState(page);
      check.ok(hero?.label === "Snapshot generated", `hero label was "${hero?.label}"`);
      check.ok(hero?.value === "Unavailable", `hero value was "${hero?.value}"`);
      check.ok(
        freshnessBadge?.text === "Snapshot freshness unknown",
        `badge was "${freshnessBadge?.text}"`,
      );
      check.ok(state.liveSummary === UNAVAILABLE_LIVE_SUMMARY, `live summary was "${state.liveSummary}"`);
      check.includes(state.srSummary ?? "", "Snapshot age is unknown.", "screen-reader summary");
      check.ok(state.staleNotices === 0, `"${STALE_NOTICE_TAG}" notices: saw ${state.staleNotices}`);
      expectCardsRendered(check, state);
      // The strip reads the manifest, which is still usable.
      assertStripValue(check, stripCards, "Reviewed snapshot generated", PINNED_MANIFEST_GENERATED_DISPLAY);
    },
  }));

  return [
    ...thresholdCases,
    ...unusableCases,
    {
      name: "Future manifest generation time with usable live data",
      asOf: T,
      timezoneId: "America/Los_Angeles",
      substitutions: { live: pinnedLiveAt(), manifest: manifestAt("2026-11-17T04:00:00.001-08:00") },
      async verify({ freshnessBadge, hero, stripCards }, check, page) {
        const state = await readSnapshotState(page);
        check.ok(hero?.label === "Snapshot generated", `hero label was "${hero?.label}"`);
        check.ok(hero?.value === "May 5, 2026", `hero value was "${hero?.value}"`);
        check.ok(freshnessBadge?.text === "Snapshot is 196 days old", `badge was "${freshnessBadge?.text}"`);
        check.ok(
          state.liveSummary ===
            `Last refreshed ${PINNED_LIVE_GENERATED_DISPLAY}. Dates shown below are observation dates from the source systems.`,
          `live summary was "${state.liveSummary}"`,
        );
        expectCardsRendered(check, state);
        assertStripValue(check, stripCards, "Reviewed snapshot generated", "Unavailable");
      },
    },
    {
      // May 5 at 9:30 PM in California is May 6 in Tokyo.
      name: "Generation time shown in Pacific time to a Tokyo browser",
      asOf: T,
      timezoneId: "Asia/Tokyo",
      substitutions: {
        live: liveAt("2026-05-05T21:30:00.000-07:00"),
        manifest: manifestAt("2026-05-05T21:30:00.000-07:00"),
      },
      async verify({ freshnessBadge, hero, stripCards }, check, page) {
        const state = await readSnapshotState(page);
        check.ok(hero?.value === "May 5, 2026", `hero value was "${hero?.value}"`);
        assertStripValue(check, stripCards, "Reviewed snapshot generated", "May 5, 2026 at 9:30 PM PDT");
        check.ok(
          state.liveSummary ===
            "Last refreshed May 5, 2026 at 9:30 PM PDT. Dates shown below are observation dates from the source systems.",
          `live summary was "${state.liveSummary}"`,
        );
        check.ok(freshnessBadge?.text === "Snapshot is 196 days old", `badge was "${freshnessBadge?.text}"`);
        expectCardsRendered(check, state);
      },
    },
  ];
};

const buildCases = () => [
  weatherAgeCase("F01 one second before limit", ONE_SECOND_BEFORE_LIMIT, "Asia/Tokyo", false),
  weatherAgeCase("F01 exactly at limit", AT_LIMIT, "Asia/Tokyo", false),
  weatherAgeCase("F01 exactly at limit (Pacific browser)", AT_LIMIT, "America/Los_Angeles", false),
  weatherAgeCase("F02 one second over limit", ONE_SECOND_OVER_LIMIT, "Asia/Tokyo", true),
  {
    name: "F02 stored live export over limit",
    asOf: ONE_SECOND_OVER_LIMIT,
    timezoneId: "UTC",
    substitutions: {
      weather: { ...pinnedWeather(), machineReadableStatus: "live" },
      manifest: pinnedManifest(),
    },
    async verify({ weatherCards }, check) {
      const all = weatherCards.map((card) => card.text).join(" | ");
      const station = findCard(weatherCards, "KELC1");

      check.includes(all, "Export status at generation: Reported live by source", "weather grid");
      assertNoBareLive(check, weatherCards, "weather grid");
      check.ok(Boolean(station), "weather grid: no KELC1 station card");
      check.includes(station?.text ?? "", exceedsStatement, "KELC1 card");
      check.includes(station?.text ?? "", "Stale observation", "KELC1 card");
    },
  },
  {
    name: "F02 mixed stations at limit",
    asOf: AT_LIMIT,
    timezoneId: "Asia/Tokyo",
    substitutions: {
      weather: (() => {
        const weather = pinnedWeather();
        weather.stations.push({
          ...weather.stations[0],
          stationId: "TEST2",
          displayName: "Second test station",
          observedAt: "2026-05-14T05:56:59Z",
        });
        return weather;
      })(),
      manifest: pinnedManifest(),
    },
    async verify({ weatherCards }, check) {
      const kelc1 = findCard(weatherCards, "KELC1");
      const second = findCard(weatherCards, "TEST2");

      check.ok(Boolean(kelc1), "weather grid: no KELC1 station card");
      check.ok(Boolean(second), "weather grid: no TEST2 station card");
      check.ok(kelc1 !== second, "weather grid: stations share one card");
      check.includes(kelc1?.text ?? "", withinStatement, "KELC1 card");
      check.excludes(kelc1?.text ?? "", "Stale observation", "KELC1 card");
      check.includes(second?.text ?? "", exceedsStatement, "TEST2 card");
      check.includes(second?.text ?? "", "Stale observation", "TEST2 card");
      const indexOf = (card) => weatherCards.indexOf(card);
      check.ok(indexOf(kelc1) < indexOf(second), "weather grid: stations out of input order");
    },
  },
  {
    name: "F04 missing observation and source status",
    asOf: T,
    timezoneId: "Asia/Tokyo",
    substitutions: {
      weather: (() => {
        const weather = pinnedWeather();
        weather.stations[0].observedAt = null;
        return weather;
      })(),
      manifest: (() => {
        const manifest = pinnedManifest();
        delete manifest.sources[0].status;
        delete manifest.sources[0].latestObservationDate;
        return manifest;
      })(),
    },
    async verify({ weatherCards, sourceCards }, check) {
      const all = weatherCards.map((card) => card.text).join(" | ");
      const station = findCard(weatherCards, "KELC1");

      check.includes(station?.text ?? "", "Observation time unavailable", "KELC1 card");
      check.excludes(all, "within expected age", "weather grid");
      check.excludes(all, "exceeds expected age", "weather grid");
      check.ok(
        !(station?.times ?? []).some((time) => time.datetime === "2026-05-14T06:17:06.349Z"),
        "KELC1 card: generation time used in place of the observation",
      );
      check.includes(sourceCards[0]?.text ?? "", "Source check status unknown", "first source card");
      check.includes(sourceCards[0]?.text ?? "", "Latest observation: unavailable", "first source card");
      check.excludes(sourceCards[0]?.text ?? "", "Historical observation", "first source card");
      assertFourSourceCards(check, sourceCards, "source grid");
    },
  },
  {
    name: "F08 reviewed history at T",
    asOf: T,
    timezoneId: "Asia/Tokyo",
    substitutions: { weather: pinnedWeather(), manifest: pinnedManifest(), live: pinnedLiveAt() },
    async verify({ sourceCards, stripCards, freshnessBadge, hero }, check) {
      check.ok(hero?.label === "Snapshot generated", `hero label was "${hero?.label}"`);
      check.ok(hero?.value === "May 5, 2026", `hero date was "${hero?.value}"`);

      const strip = stripCards.map((card) => card.text).join(" | ");
      check.includes(strip, "Reviewed snapshot generated", "snapshot strip");
      check.includes(strip, "May 5, 2026", "snapshot strip");
      assertStripValue(check, stripCards, "USGS observations through", "May 3, 2026");
      assertStripValue(check, stripCards, "Latest Clear Lake FHABS report", "September 7, 2025");
      assertStripValue(check, stripCards, "Latest FHABS lab-linked sample", "January 11, 2024");

      const expected = [
        ["USGS Lakeport lake level", "May 3, 2026", false],
        ["USGS Cole Creek discharge", "May 3, 2026", false],
        ["FHABS bloom reports", "September 7, 2025", true],
        ["FHABS lab results", "January 11, 2024", true],
      ];

      for (const [label, date, hasResource] of expected) {
        const card = findCard(sourceCards, label);
        const where = `${label} card`;
        check.ok(Boolean(card), `source grid: no ${label} card`);
        check.includes(card?.text ?? "", "Source loaded at snapshot generation", where);
        check.includes(card?.text ?? "", "Historical observation", where);
        check.includes(card?.text ?? "", `Latest observation: ${date}`, where);
        check.excludes(card?.text ?? "", "Resource file age", where);

        if (hasResource) {
          check.includes(
            card?.text ?? "",
            "Resource file date: May 4, 2026 (1 day before snapshot generation)",
            where,
          );
        } else {
          check.excludes(card?.text ?? "", "Resource file date", where);
        }
      }

      assertFourSourceCards(check, sourceCards, "source grid");
      check.ok(freshnessBadge?.visible === true, "lake snapshot age cue is not visible");
      check.ok(
        /^Snapshot is \d+ days old$/.test(freshnessBadge?.text ?? ""),
        `lake snapshot age cue text was "${freshnessBadge?.text}"`,
      );
    },
  },
  {
    name: "Weather unavailable (HTTP 404)",
    asOf: T,
    timezoneId: "Asia/Tokyo",
    substitutions: { weather: { status: 404 }, manifest: pinnedManifest() },
    async verify({ weatherCards, sourceCards, stripCards }, check) {
      const all = weatherCards.map((card) => card.text).join(" | ");
      check.includes(all, "Weather backbone not connected yet", "weather grid");
      check.excludes(all, "expected age", "weather grid");
      check.excludes(all, "Reviewed public-source snapshot", "weather grid");
      assertFourSourceCards(check, sourceCards, "source grid");
      check.includes(
        stripCards.map((card) => card.text).join(" | "),
        "Reviewed snapshot generated",
        "snapshot strip",
      );
    },
  },
  {
    name: "Weather unavailable export (no stations)",
    asOf: T,
    timezoneId: "Asia/Tokyo",
    substitutions: { weather: unavailableWeather(), manifest: pinnedManifest() },
    async verify({ weatherCards, sourceCards }, check) {
      const all = weatherCards.map((card) => card.text).join(" | ");
      check.includes(all, "Export status at generation: Unavailable", "weather grid");
      check.includes(all, "Observation time unavailable", "weather grid");
      check.excludes(all, "expected age", "weather grid");
      check.excludes(all, "Stale observation", "weather grid");
      check.excludes(all, "Reviewed public-source snapshot", "weather grid");
      assertNoBareLive(check, weatherCards, "weather grid");
      assertFourSourceCards(check, sourceCards, "source grid");
    },
  },
  {
    // One fixture, checked in both the source cards and the snapshot strip.
    name: "Unusable observation dates agree in cards and strip",
    asOf: T,
    timezoneId: "Asia/Tokyo",
    substitutions: {
      weather: pinnedWeather(),
      manifest: (() => {
        const manifest = pinnedManifest();
        const byId = (id) => manifest.sources.find((source) => source.id === id);
        // After the render date (2026-11-17 Pacific at T).
        byId("fhabs-bloom-reports").latestObservationDate = "2026-11-18";
        // After the 2026-05-05 Pacific generation date, before the render date.
        byId("usgs-lake-level").latestObservationDate = "2026-05-06";
        return manifest;
      })(),
    },
    async verify({ sourceCards, stripCards }, check) {
      for (const label of ["FHABS bloom reports", "USGS Lakeport lake level"]) {
        const card = findCard(sourceCards, label);
        check.includes(card?.text ?? "", "Latest observation: unavailable", `${label} card`);
        check.excludes(card?.text ?? "", "Historical observation", `${label} card`);
      }

      check.includes(
        findCard(sourceCards, "USGS Cole Creek discharge")?.text ?? "",
        "Latest observation: May 3, 2026",
        "USGS Cole Creek discharge card",
      );
      assertStripValue(check, stripCards, "Latest Clear Lake FHABS report", "Unavailable");
      assertStripValue(check, stripCards, "USGS observations through", "May 3, 2026");
      assertStripValue(check, stripCards, "Latest FHABS lab-linked sample", "January 11, 2024");

      const strip = stripCards.map((card) => card.text).join(" | ");
      check.excludes(strip, "November 18, 2026", "snapshot strip");
      check.excludes(strip, "May 6, 2026", "snapshot strip");
    },
  },
  ...hydrologyCases(),
  ...hydrologyTableCases(),
  ...catalogCases(),
  ...snapshotGenerationCases(),
];

// ---------------------------------------------------------------------------
// Runner

// Defense in depth beside the per-context routes: no proxy, and no host
// resolves except the loopback server.
const LAUNCH_ARGS = [
  "--no-proxy-server",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
];

const guardNetwork = async (context, origin, blocked) => {
  context.on("request", (request) => {
    if (!isLoopback(request.url())) {
      blocked.push(request.url());
    }
  });

  await context.route("**/*", (route) => {
    const url = route.request().url();
    return isLoopback(url) && url.startsWith(origin) ? route.fallback() : route.abort();
  });
};

const substitute = async (context, origin, substitutions) => {
  const routes = {
    manifest: `${origin}/data/manifest.json`,
    weather: `${origin}/data/weather-context.json`,
    live: `${origin}/data/live.json`,
    sources: `${origin}/data/sources.json`,
  };

  for (const [key, body] of Object.entries(substitutions)) {
    await context.route(
      (url) => url.href.split("?")[0] === routes[key],
      (route) =>
        body?.status === 404
          ? route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" })
          : route.fulfill({
              status: 200,
              contentType: "application/json; charset=utf-8",
              body: JSON.stringify(body),
            }),
    );
  }
};

const runCase = async (browser, origin, testCase) => {
  const check = makeChecker();
  const pageErrors = [];
  const blocked = [];
  const context = await browser.newContext({
    serviceWorkers: "block",
    timezoneId: testCase.timezoneId,
    locale: "en-US",
  });

  try {
    await guardNetwork(context, origin, blocked);
    await substitute(context, origin, testCase.substitutions);

    if (testCase.initScript) {
      await context.addInitScript(testCase.initScript);
    }

    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.clock.setFixedTime(new Date(testCase.asOf));
    await page.goto(origin + (testCase.pagePath ?? "/index.html"));
    if (testCase.pagePath === "/project.html") {
      await page.locator("#summary .stat-card").first().waitFor({ timeout: 15_000 });
    } else {
      await page.waitForFunction(
        () =>
          document.querySelector("#weather-context-grid")?.children.length > 0 &&
          document.querySelector("#source-status-grid")?.children.length > 0 &&
          document.querySelector("#snapshot-status-grid")?.children.length > 0,
        null,
        { timeout: 15_000 },
      );
    }

    const evidence = {
      pageClock: await page.evaluate(() => new Date().toISOString()),
      hydrology: await page.evaluate(() => {
        const heading = document.querySelector("#trend-grid")?.previousElementSibling?.querySelector("h2");
        const caption = document.querySelector("#hydrology-observation-dates");

        return {
          heading: heading?.textContent.trim() ?? null,
          caption: caption?.textContent.trim() ?? null,
          visible: Boolean(caption?.getClientRects().length),
        };
      }),
      weatherCards: await cardsIn(page, "#weather-context-grid"),
      sourceCards: await cardsIn(page, "#source-status-grid"),
      stripCards: await cardsIn(page, "#snapshot-status-grid"),
      summaryCards: await cardsIn(page, "#summary"),
      freshnessBadge: await page
        .$eval("#freshness-row .freshness-badge", (badge) => ({
          text: badge.textContent.replace(/\s+/g, " ").trim(),
          visible: badge.getClientRects().length > 0,
        }))
        .catch(() => null),
      hero: await page.evaluate(() => ({
        label: document.querySelector("#generated-label")?.textContent.trim() ?? null,
        value: document.querySelector("#generated-on")?.textContent.trim() ?? null,
      })),
    };

    check.ok(
      evidence.pageClock === new Date(testCase.asOf).toISOString(),
      `page clock was ${evidence.pageClock}`,
    );
    await testCase.verify(evidence, check, page);
    return { evidence, failures: check.failures, pageErrors, blocked };
  } catch (error) {
    return { evidence: null, failures: [...check.failures, error.message], pageErrors, blocked };
  } finally {
    await context.close();
  }
};

const runAssetCacheCheck = async (browser, origin) => {
  const failures = [];
  const blocked = [];
  const pageErrors = [];
  const context = await browser.newContext({ serviceWorkers: "allow", locale: "en-US" });

  try {
    context.on("request", (request) => {
      if (!isLoopback(request.url())) {
        blocked.push(request.url());
      }
    });

    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${origin}/index.html`);
    const result = await page.evaluate(
      async ({ cacheName, modulePath }) => {
        const timeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("service worker not ready after 15 s")), 15_000),
        );
        await Promise.race([navigator.serviceWorker.ready, timeout]);
        const cacheNames = await caches.keys();
        const cache = await caches.open(cacheName);
        const urls = (await cache.keys()).map((request) => request.url);
        const moduleUrl = new URL(`.${modulePath}`, location.href).href;
        return { cacheNames, moduleUrl, cached: urls.includes(moduleUrl), urlCount: urls.length };
      },
      { cacheName: STATIC_CACHE, modulePath: FRESHNESS_MODULE_PATH },
    );

    if (!result.cacheNames.includes(STATIC_CACHE)) {
      failures.push(`cache ${STATIC_CACHE} missing; saw ${result.cacheNames.join(", ") || "none"}`);
    }

    if (!result.cached) {
      failures.push(`${result.moduleUrl} is not in ${STATIC_CACHE}`);
    }

    return { evidence: result, failures, pageErrors, blocked };
  } catch (error) {
    return { evidence: null, failures: [...failures, error.message], pageErrors, blocked };
  } finally {
    await context.close();
  }
};

const runCacheCleanupCheck = async (browser, origin) => {
  const context = await browser.newContext({ serviceWorkers: "allow" });
  const check = makeChecker();
  const blocked = [];
  const pageErrors = [];

  try {
    await guardNetwork(context, origin, blocked);
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));

    // Seed this origin before any page script can register the worker.
    const setupUrl = `${origin}/cache-setup.html`;
    await page.route(setupUrl, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(setupUrl);
    const sibling = "other-project-v1";
    const obsolete = "clear-lake-watch-obsolete-test";
    const currentData = "clear-lake-watch-data-v3";
    await page.evaluate(async (names) => {
      await Promise.all(names.map((name) => caches.open(name)));
      await navigator.serviceWorker.register("./sw.js");
    }, [sibling, obsolete, currentData]);

    // The activated state follows completion of the activate event's waitUntil.
    await page.waitForFunction(
      () => navigator.serviceWorker.controller?.state === "activated",
      null,
      { timeout: 15_000 },
    );
    const cacheNames = await page.evaluate(() => caches.keys());
    check.ok(cacheNames.includes(sibling), `activation removed sibling cache ${sibling}`);
    check.ok(!cacheNames.includes(obsolete), `activation kept obsolete cache ${obsolete}`);
    check.ok(cacheNames.includes(currentData), `activation removed current cache ${currentData}`);
    return { evidence: { cacheNames }, failures: check.failures, pageErrors, blocked };
  } catch (error) {
    return { evidence: null, failures: [...check.failures, error.message], pageErrors, blocked };
  } finally {
    await context.close();
  }
};

const summarize = (evidence) => {
  if (!evidence) {
    return [];
  }

  if (!evidence.weatherCards) {
    return [`    cache: ${JSON.stringify(evidence)}`];
  }

  const weather = evidence.weatherCards
    .filter((card) => !/^(Weather source|Air temperature|Relative humidity|Wind speed)\b/.test(card.text))
    .map((card) => card.text);
  return [
    `    page clock: ${evidence.pageClock}`,
    ...weather.map((text) => `    weather: ${text}`),
    `    source[0]: ${evidence.sourceCards[0]?.text ?? "(none)"}`,
    `    strip[0]: ${evidence.stripCards[0]?.text ?? "(none)"}`,
    `    age cue: ${evidence.freshnessBadge?.text ?? "(none)"}`,
    `    hero: ${evidence.hero?.label ?? "(none)"} / ${evidence.hero?.value ?? "(none)"}`,
  ];
};

const report = (name, detail, result) => {
  const failures = [
    ...result.failures,
    ...result.pageErrors.map((message) => `uncaught page error: ${message}`),
    ...result.blocked.map((url) => `non-loopback request attempted: ${url}`),
  ];
  console.log(`${failures.length ? "FAIL" : "PASS"} ${name} ${detail}`);
  summarize(result.evidence).forEach((line) => console.log(line));
  failures.forEach((failure) => console.log(`    ✗ ${failure}`));
  return failures.length === 0;
};

const main = async () => {
  const playwright = await loadPlaywright();
  const server = await startServer();
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  let passed = 0;
  let failed = 0;

  try {
    browser = await playwright.chromium.launch({ args: LAUNCH_ARGS });
    console.log(`playwright ${playwright.chromium.name()} ${browser.version()} at ${origin}`);

    for (const testCase of buildCases()) {
      const result = await runCase(browser, origin, testCase);
      const ok = report(testCase.name, `(${testCase.timezoneId}, clock ${testCase.asOf})`, result);
      ok ? passed++ : failed++;
    }

    const cacheResult = await runAssetCacheCheck(browser, origin);
    const ok = report("Service worker static cache", `(${STATIC_CACHE})`, cacheResult);
    ok ? passed++ : failed++;

    const cleanupResult = await runCacheCleanupCheck(browser, origin);
    const cleanupOk = report("Service worker cache cleanup", "(activation)", cleanupResult);
    cleanupOk ? passed++ : failed++;

    // The pre-render hero placeholder is static HTML, visible until app.js runs.
    const servedHtml = await (await fetch(`${origin}/index.html`)).text();
    const placeholder = /<strong id="generated-on">([^<]*)<\/strong>/.exec(servedHtml)?.[1];
    const placeholderOk = report("Served hero placeholder", "(index.html before render)", {
      evidence: null,
      failures:
        placeholder === "Loading public snapshot"
          ? []
          : [`#generated-on placeholder was "${placeholder}"`],
      pageErrors: [],
      blocked: [],
    });
    placeholderOk ? passed++ : failed++;
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`${passed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
};

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
