// Observation-age evaluation for the Clear Lake Watch dashboard.
//
// Every function here is pure: the caller supplies the evaluation clock
// (`asOfMs`, epoch milliseconds) and nothing reads the ambient clock. The
// dashboard captures one clock value per page load and passes it in.
//
// The evaluation mode selects an age rule. It confers no publication
// authority and never makes an observation "current."

export const SOURCE_TIME_ZONE = "America/Los_Angeles";

export const OPERATIONAL = "operational";
export const REVIEWED_SNAPSHOT = "reviewed_snapshot";

const MS_PER_DAY = 86_400_000;
// ECMAScript time values are limited to +/-8.64e15 ms around the epoch.
const MAX_TIME_VALUE = 8.64e15;

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
// Offset-bearing instants only: `Z` or `+HH:MM` / `-HH:MM`, with optional
// fractional seconds of one to nine digits.
const OFFSET_INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const isLeapYear = (year) =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const daysInMonth = (year, month) =>
  [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

const isGregorianDate = (year, month, day) =>
  month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);

// Days since 1970-01-01 for a proleptic Gregorian calendar date. setUTCFullYear
// avoids Date.UTC's remapping of years 0-99 to the twentieth century.
const dayOrdinal = ({ year, month, day }) => {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getTime() / MS_PER_DAY;
};

const parseDateOnly = (value) => {
  if (typeof value !== "string") {
    return null;
  }

  const match = DATE_ONLY_PATTERN.exec(value);

  if (!match) {
    return null;
  }

  const [year, month, day] = match.slice(1, 4).map(Number);
  return isGregorianDate(year, month, day) ? { year, month, day } : null;
};

const isClock = (value) =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_TIME_VALUE;

/**
 * Parse an offset-bearing ISO 8601 instant to epoch milliseconds.
 *
 * Real Gregorian dates and time components are validated before parsing, and
 * fractional seconds are truncated (never rounded) to milliseconds. Returns
 * null for anything else, including offset-free local datetimes, date-only
 * strings, and non-string input.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export const parseInstant = (value) => {
  if (typeof value !== "string") {
    return null;
  }

  const match = OFFSET_INSTANT_PATTERN.exec(value);

  if (!match) {
    return null;
  }

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const [, , , , , , , fraction = "", offsetSign, offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);

  if (!isGregorianDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  let offsetMinutes = 0;

  if (offsetSign) {
    const offsetHour = Number(offsetHourText);
    const offsetMinute = Number(offsetMinuteText);

    if (offsetHour > 23 || offsetMinute > 59) {
      return null;
    }

    offsetMinutes = (offsetSign === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }

  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const wallClockMs =
    dayOrdinal({ year, month, day }) * MS_PER_DAY +
    ((hour * 60 + minute) * 60 + second) * 1000 +
    milliseconds;
  const instantMs = wallClockMs - offsetMinutes * 60_000;

  return isClock(instantMs) ? instantMs : null;
};

const zoneFormatters = new Map();

const getZoneFormatter = (timeZone) => {
  if (typeof timeZone !== "string" || timeZone === "") {
    return null;
  }

  if (!zoneFormatters.has(timeZone)) {
    let formatter = null;

    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        calendar: "gregory",
        numberingSystem: "latn",
        year: "numeric",
        month: "numeric",
        day: "numeric",
      });
    } catch {
      formatter = null;
    }

    zoneFormatters.set(timeZone, formatter);
  }

  return zoneFormatters.get(timeZone);
};

const zoneDayOrdinal = (asOfMs, timeZone) => {
  const formatter = getZoneFormatter(timeZone);

  if (!formatter || !isClock(asOfMs)) {
    return null;
  }

  try {
    const parts = formatter.formatToParts(asOfMs);
    const part = (type) => Number(parts.find((entry) => entry.type === type)?.value);
    const date = { year: part("year"), month: part("month"), day: part("day") };

    return Object.values(date).every(Number.isInteger) ? dayOrdinal(date) : null;
  } catch {
    return null;
  }
};

/**
 * Whole calendar days from a date-only value to the calendar day containing
 * `asOfMs` in `timeZone`. Negative when the date is after that day. Returns
 * null for an invalid date, clock, or time zone.
 *
 * @param {unknown} date `YYYY-MM-DD`
 * @param {unknown} asOfMs
 * @param {unknown} timeZone IANA zone name
 * @returns {number | null}
 */
export const calendarAgeDays = (date, asOfMs, timeZone) => {
  const parsed = parseDateOnly(date);

  if (!parsed) {
    return null;
  }

  const evaluationDay = zoneDayOrdinal(asOfMs, timeZone);
  return evaluationDay === null ? null : evaluationDay - dayOrdinal(parsed);
};

const unknownEvaluation = (reason) => ({
  dataCurrency: "unknown",
  age: null,
  limit: null,
  unit: null,
  reason,
});

const isBudgetForUnit = (budget, unit) =>
  typeof budget === "object" &&
  budget !== null &&
  budget.unit === unit &&
  typeof budget.limit === "number" &&
  Number.isFinite(budget.limit) &&
  budget.limit >= 0 &&
  (unit !== "calendar_days" || Number.isInteger(budget.limit));

const isBlank = (value) =>
  value === null || value === undefined || (typeof value === "string" && value.trim() === "");

/**
 * Evaluate one observation against the caller's clock.
 *
 * Modes:
 * - `operational`: compare age with `budget` (`{ limit, unit }`, where unit is
 *   `seconds` for offset-bearing instants or `calendar_days` for date-only
 *   values in `timeZone`). Age over budget is strict: `age > limit`, compared
 *   before any display rounding (milliseconds for instants).
 * - `reviewed_snapshot`: a valid observation at or before the evaluation day
 *   is `historical`, with no budget, limit, or age.
 *
 * Observation problems are reported before budget problems, and no unknown
 * result carries an age claim.
 *
 * @param {{observedThrough?: unknown, mode?: unknown, budget?: unknown, timeZone?: unknown}} observation
 * @param {unknown} asOfMs
 * @returns {{dataCurrency: string, age: number | null, limit: number | null,
 *   unit: "seconds" | "calendar_days" | null, reason: string | null}}
 */
export const evaluateObservation = (observation, asOfMs) => {
  const { observedThrough, mode, budget, timeZone } =
    typeof observation === "object" && observation !== null ? observation : {};

  if (!isClock(asOfMs)) {
    return unknownEvaluation("invalid_clock");
  }

  if (isBlank(observedThrough)) {
    return unknownEvaluation("missing_observation");
  }

  const observedDate = parseDateOnly(observedThrough);
  const observedMs = observedDate ? null : parseInstant(observedThrough);

  if (!observedDate && observedMs === null) {
    return unknownEvaluation("invalid_observation");
  }

  let elapsed;

  if (observedDate) {
    // The date is valid and the clock is finite, so a null age means the
    // calendar zone is unusable: there is no evaluation day to compare with.
    elapsed = calendarAgeDays(observedThrough, asOfMs, timeZone);

    if (elapsed === null) {
      return unknownEvaluation("invalid_clock");
    }
  } else {
    elapsed = asOfMs - observedMs;
  }

  if (elapsed < 0) {
    return unknownEvaluation("future_observation");
  }

  if (mode === REVIEWED_SNAPSHOT) {
    return { dataCurrency: "historical", age: null, limit: null, unit: null, reason: null };
  }

  if (mode !== OPERATIONAL) {
    return unknownEvaluation("invalid_budget");
  }

  if (budget === null || budget === undefined) {
    return unknownEvaluation("missing_budget");
  }

  const unit = observedDate ? "calendar_days" : "seconds";

  if (!isBudgetForUnit(budget, unit)) {
    return unknownEvaluation("invalid_budget");
  }

  const overBudget = observedDate ? elapsed > budget.limit : elapsed > budget.limit * 1000;

  return {
    dataCurrency: overBudget ? "lagging" : "within_expected_lag",
    age: observedDate ? elapsed : elapsed / 1000,
    limit: budget.limit,
    unit,
    reason: null,
  };
};

/**
 * Age of a snapshot's generation instant at `asOfMs`, in whole calendar days
 * of `timeZone` (Pacific by default).
 *
 * The instant must carry an offset. A future instant has no age, even one
 * millisecond ahead on the same calendar date. Problems are reported in the
 * evaluator's order (clock, missing, invalid, future), and an unusable zone
 * is `invalid_clock`. An unknown result never carries an age.
 *
 * @param {unknown} generatedAt
 * @param {unknown} asOfMs
 * @param {unknown} [timeZone]
 * @returns {{ageDays: number | null, reason: string | null}}
 */
export const snapshotGenerationAge = (generatedAt, asOfMs, timeZone = SOURCE_TIME_ZONE) => {
  const unknown = (reason) => ({ ageDays: null, reason });

  if (!isClock(asOfMs)) {
    return unknown("invalid_clock");
  }

  if (isBlank(generatedAt)) {
    return unknown("missing_observation");
  }

  const generatedMs = parseInstant(generatedAt);

  if (generatedMs === null) {
    return unknown("invalid_observation");
  }

  if (generatedMs > asOfMs) {
    return unknown("future_observation");
  }

  const evaluationDay = zoneDayOrdinal(asOfMs, timeZone);
  const generationDay = zoneDayOrdinal(generatedMs, timeZone);

  if (evaluationDay === null || generationDay === null) {
    return unknown("invalid_clock");
  }

  return { ageDays: evaluationDay - generationDay, reason: null };
};

// UI projections of the existing Clear Lake Watch exports. They use the
// shared contract's currency values and never permit "current" labels.

const WEATHER_EXPORT_STATUSES = new Set(["partial", "stale", "unavailable", "live"]);

const isRecord = (value) => typeof value === "object" && value !== null;

const toIsoInstant = (value) => {
  const instantMs = parseInstant(value);
  return instantMs === null ? null : new Date(instantMs).toISOString();
};

const identityValue = (value) =>
  typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
    ? value
    : null;

const normalizeExportStatus = (value) => {
  if (typeof value !== "string") {
    return "unknown";
  }

  const normalized = value.trim().toLowerCase();
  return WEATHER_EXPORT_STATUSES.has(normalized) ? normalized : "unknown";
};

const isPositiveHours = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

// A present-but-unusable budget must surface as `invalid_budget`, not as a
// missing one, so it is passed through as a budget the evaluator rejects.
const UNUSABLE_SECONDS_BUDGET = Object.freeze({ limit: Number.NaN, unit: "seconds" });

const weatherBudget = (staleAfterHours) => {
  if (staleAfterHours === null || staleAfterHours === undefined) {
    return null;
  }

  return isPositiveHours(staleAfterHours)
    ? { limit: staleAfterHours * 3600, unit: "seconds" }
    : UNUSABLE_SECONDS_BUDGET;
};

// Evaluation reasons that leave a valid, not-future observation instant.
const OBSERVATION_USABLE_REASONS = new Set([null, "missing_budget", "invalid_budget"]);

const projectWeatherStation = (station, budget, asOfMs) => {
  const record = isRecord(station) ? station : {};
  const { observedAt } = record;
  let evaluation = evaluateObservation(
    { observedThrough: observedAt, mode: OPERATIONAL, budget, timeZone: SOURCE_TIME_ZONE },
    asOfMs,
  );

  // Weather observations are instants; a date-only value is malformed here.
  if (
    evaluation.reason !== "invalid_clock" &&
    !isBlank(observedAt) &&
    parseInstant(observedAt) === null
  ) {
    evaluation = unknownEvaluation("invalid_observation");
  }

  return {
    stationId: identityValue(record.stationId),
    displayName: identityValue(record.displayName),
    observedThrough: OBSERVATION_USABLE_REASONS.has(evaluation.reason)
      ? toIsoInstant(observedAt)
      : null,
    evaluation,
  };
};

/**
 * Project a stored weather-context export for display at `asOfMs`.
 *
 * `exportStatus` is the stored generation-time status, normalized; it is
 * independent of observation age. Each station is evaluated against its own
 * `observedAt` and the export's `staleAfterHours`, in input order.
 *
 * @param {unknown} exportData parsed `weather-context.json`
 * @param {unknown} asOfMs
 */
export const projectWeatherContext = (exportData, asOfMs) => {
  const record = isRecord(exportData) ? exportData : {};
  const budget = weatherBudget(record.staleAfterHours);
  const stations = Array.isArray(record.stations) ? record.stations : [];

  return {
    exportStatus: normalizeExportStatus(record.machineReadableStatus),
    snapshotGeneratedAt: toIsoInstant(record.generatedAt),
    staleAfterHours: isPositiveHours(record.staleAfterHours) ? record.staleAfterHours : null,
    stations: stations.map((station) => projectWeatherStation(station, budget, asOfMs)),
    currentObservationsAllowed: false,
  };
};

const sourceLoadState = (status) => {
  if (isBlank(status)) {
    return "unknown";
  }

  return typeof status === "string" && status.trim() === "ok" ? "loaded" : "attention";
};

/**
 * Project one manifest source for display at `asOfMs`.
 *
 * `sourceLoadState` describes the generation-time load recorded in the
 * manifest. A date-only `latestObservationDate` is historical evidence only
 * when it falls on or before both the render date and, when usable, the
 * generation date, in the source's Pacific calendar. The stored
 * `resourceAgeDays` is ignored; the resource date's distance from generation
 * is recalculated.
 *
 * @param {unknown} source one entry of `manifest.sources`
 * @param {unknown} manifest parsed `manifest.json`
 * @param {unknown} asOfMs
 */
export const projectManifestSource = (source, manifest, asOfMs) => {
  const record = isRecord(source) ? source : {};
  const generatedMs = parseInstant(isRecord(manifest) ? manifest.generatedAt : undefined);
  const observedDate = parseDateOnly(record.latestObservationDate)
    ? record.latestObservationDate
    : null;
  const atRender = evaluateObservation(
    { observedThrough: observedDate, mode: REVIEWED_SNAPSHOT, timeZone: SOURCE_TIME_ZONE },
    asOfMs,
  );
  const daysBeforeGeneration =
    observedDate === null || generatedMs === null
      ? null
      : calendarAgeDays(observedDate, generatedMs, SOURCE_TIME_ZONE);
  const historical =
    observedDate !== null &&
    atRender.dataCurrency === "historical" &&
    (generatedMs === null || (daysBeforeGeneration !== null && daysBeforeGeneration >= 0));

  const resourceDate = parseDateOnly(record.resourceDate) ? record.resourceDate : null;
  const resourceDays =
    resourceDate === null || generatedMs === null
      ? null
      : calendarAgeDays(resourceDate, generatedMs, SOURCE_TIME_ZONE);

  return {
    sourceLoadState: sourceLoadState(record.status),
    observedThrough: historical ? observedDate : null,
    snapshotGeneratedAt: generatedMs === null ? null : new Date(generatedMs).toISOString(),
    sourceResourceDate: resourceDate,
    resourceDaysBeforeSnapshot: resourceDays !== null && resourceDays >= 0 ? resourceDays : null,
    dataCurrency: historical ? "historical" : "unknown",
    currentObservationsAllowed: false,
  };
};
