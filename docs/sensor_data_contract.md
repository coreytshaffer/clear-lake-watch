# Sensor Data Contract

This proposal describes a private intake record for a future sensor observation and the smaller record a reviewer could clear for public use. Clear Lake Watch currently has no sensor ingestion or public sensor export. The two linked examples use invented measurements, devices and stations to illustrate review decisions.

## Private intake record

Keep the intake record and its supporting evidence in private storage. Each record has the following fields.

| Required fields | Type and meaning |
| --- | --- |
| `observation_id` | Nonempty string, unique to one observation. A replay retains the original ID so the intake process can detect duplicates. |
| `sensor_id`, `station_id` | Nonempty strings identifying the reported instrument and station. An unknown ID can be recorded for quarantine. |
| `observed_at`, `received_at` | UTC timestamps ending in `Z`. The first is the measurement time and the second is the intake time. Receipt must be at or after observation. |
| `parameter`, `value`, `unit` | Parameter name, finite JSON number and unit string. The example pairs are `dissolved_oxygen` with `mg/L` and `water_temperature` with `C` (degrees Celsius). Keep the unit in its own field. |
| `source` | `example` for a synthetic record or `sensor` for an instrument observation. |
| `method_ref`, `calibration_ref` | Nonempty private reference strings for the method and calibration evidence, or `null` when evidence is missing. Approval requires review of both. |
| `quality_flag` | One of `raw`, `valid`, `suspect`, `invalid`, `quarantined`. This describes the measurement and its checks. |
| `review_status` | One of `unreviewed`, `auto_checked`, `human_review_required`, `approved_for_internal_use`, `approved_for_publication`, `rejected`. A reviewer sets approval. |
| `permission_to_publish` | JSON boolean. Start with `false`. Set `true` only after recording explicit publication permission. All synthetic examples keep `false`. |
| `public_location_precision` | `unreviewed`, `withheld` or `generalized`. `withheld` means omit location. `generalized` permits only a separately reviewed public site label. Store any exact coordinates and their provenance in the private station record. |
| `quarantine_reasons` | Array of distinct reason codes. A quarantined record requires at least one code, and other records use `[]`. The negative example uses `unknown_sensor` and `implausible_value`. |
| `notes` | Nonempty private text explaining limitations or the review decision. Pair each quarantine reason with an operator-readable explanation here. |

The [valid example](../examples/sample_observation_valid.json) represents a synthetic dissolved-oxygen reading approved for internal use. Its publication permission is `false`. The [quarantined example](../examples/sample_observation_quarantined.json) requires human review because the probe is unknown and the reported temperature is implausible for the stated sample. Its timestamps also illustrate a delayed delivery. A freshness decision depends on the observation time and intended use.

## Reviewed public export

For a future export, a reviewer would first verify the source, method, calibration, observation age and limitations. Only a `sensor` record with `quality_flag: valid`, `review_status: approved_for_publication`, `permission_to_publish: true`, no quarantine reasons and a reviewed location decision (`withheld` or `generalized`) could be considered. Internal approval, quarantine or rejection stops public export. Apply the [field validation plan](field-validation-plan.md#phase-4-public-export-gate) and [public mirror boundary](public-mirror-boundary.md#export-rule), including review of the sanitized output and successful public-mirror validation before publication.

Construct a new public record using only the fields below.

| Public fields | Source |
| --- | --- |
| `public_record_id`, `source_family` | Assign a public identifier and use `field-sensor` as a distinct source family. |
| `observed_at`, `parameter`, `value`, `unit` | Copy the reviewed measurement and its observation time. |
| `method_summary`, `provenance_summary`, `limitations` | Write public-safe descriptions of how the value was measured, where it came from and how it may be interpreted. |
| `public_site_label` (optional) | Include only the approved generalized label. Omit the field when location is withheld. |

Record the export generation time separately on the export itself. Private IDs, coordinates, references, receipt times, notes and quarantine details stay in private storage. The existing `data/reviewed-field-observations.json` is a separate `field-microscopy` export. These synthetic examples are documentation only.
