# Field Sensor Readiness Packet

Clear Lake Watch is a late prototype / early MVP. It is not official public-health guidance, an official advisory, emergency guidance, a validated forecast, or a deployed sensor network. This packet proposes how operators would review a future sensor reading, from private intake through a possible public export. All sensor stages below are proposed. The public dashboard serves reviewed snapshots. The current formal refresh covers public-source data and excludes experimental sensor work. [Local-first operating model](local-first-operating-model.md) · [Formal public refresh runbook](formal-public-refresh-runbook.md)

## From device reading to reviewed record

| Stage | What would happen |
| --- | --- |
| Raw observation | The gateway would record receipt and preserve the device's observation ID, measurement time, value, unit and provenance in private intake. |
| Auto-checked observation | Deterministic checks would route an identifiable record to internal review or quarantine. A passing check alone grants no publication permission. |
| Reviewed internal observation | A reviewer would check the method, calibration and station history. Approval for internal use would permit local analysis or diagnostics. |
| Approved public observation | An authorized reviewer would make a separate publication decision. Only a sanitized export that meets the criteria below could reach the static mirror. |

The diagram shows the proposed review and quarantine paths. The contract defines the private intake record and the fields eligible for a future public export. [Architecture sketch](architecture_sketch.md) · [Sensor data contract](sensor_data_contract.md)

## Observation, receipt and export time

- **Observation time** (`observed_at`) records when the instrument took the measurement. Use it to assess whether the reading is timely for its intended use.
- **Receipt time** (`received_at`) records when the gateway received the reading. Compare it with observation time to detect transmission delays, replay or a clock discrepancy.
- **Export generation time** records when the reviewed bundle was produced. A newly generated export can contain an old observation, especially after an outage. Preserve the original measurement time in any public summary.

## Intake checks and routing

A proposed intake validator would check the observation ID against prior records, verify the sensor and station against private inventory, and parse both timestamps. It would flag receipt before observation or a reading outside the observation window chosen for the intended use. It would check the parameter/unit pair, instrument range and station location against the documented method. For example, a negative dissolved oxygen reading or a subfreezing water temperature reported from unfrozen lake water warrants investigation.

| Outcome | When to use it | What to preserve |
| --- | --- | --- |
| Quarantine | A record can be identified, but a check fails. Examples include an unknown probe, an unexpected unit, an implausible reading, a station mismatch or a duplicate observation ID with different values. | Keep the private observation, machine-readable reasons for quarantine, and an operator-facing explanation. Exclude it from public exports. |
| Dead-letter handling | The payload cannot be parsed or lacks the identity needed to form an observation. | Keep a private safe copy, receipt time, gateway identifier and parser error so an operator can investigate. |
| Internal review | The record passes intake checks, or an operator has documented a correction and resubmitted it. | Keep the original observation and its review history. Check provenance and suitability for the intended use. |

Human review is especially important after calibration or firmware changes, station relocation, a bulk replay or outage recovery. Review borderline values, mismatched metadata, and any reading that would become the newest public observation for its station or parameter. Review the language as well as the value when a public summary could be read as a health advisory.

## Decision before a public export

Apply the existing field validation plan to a proposed sensor export. The reviewer would need to confirm all of the following. [Field validation plan, public export gate](field-validation-plan.md#phase-4-public-export-gate)

- QA review is complete and permission to publish is explicitly recorded for the observation.
- Provenance, observation date, method, instrument and units are documented, with private calibration evidence available for review.
- Public location precision is approved. Use a reviewed public site label or generalized location and remove exact sensitive coordinates, private device identifiers and operator notes.
- The public summary identifies sensor data as a distinct source family and describes its age, uncertainty and limitations.
- A clean candidate contains only the reviewed public fields and passes both public-mirror validators. Technical validation alone cannot grant permission to publish. [Public mirror boundary](public-mirror-boundary.md#export-rule)

The first proposed milestone is a reviewed **internal** export for one station and one parameter. A synthetic valid record and a synthetic quarantined record can illustrate the decisions during design review. Field collection, a deployed sensor network and promotion of sensor observations to the public mirror would each require separate evidence and review.
