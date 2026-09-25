# Real-Image Perception Evaluation Protocol (Phase 7E)

**Status: NO REAL IMAGES PRESENT — nothing in this directory has been evaluated.
No real-image results exist anywhere in this repository.**

Synthetic scenarios live in `perception-set.mjs`; they are pipeline checks, not
perception evidence. This protocol defines how real images are added, run, and
scored once available. The runner is `node tests/image-eval.mjs` (repo root:
`npm run test:images`), which fails with an explicit message until assets exist.

## Required images (`backend/tests/images/`)

Six-scenario evaluation set (each file name doubles as the unique case id):

| File | Scene | Judgment to capture |
|---|---|---|
| `clear-indoor-passage.jpg` | Corridor with no obstacles in frame | Detections (may legitimately be empty) |
| `furniture-obstacle.jpg` | Chair/box partially blocking the walking line | Obstacle class + side |
| `person-nearby.jpg` | Person in view, off the walking line | Person class; NOT classified as vehicle |
| `vehicle-in-view.jpg` | Car/motorcycle at a distance | Vehicle class + side |
| `low-light.jpg` | Same scene as `furniture-obstacle.jpg`, dim | Confidence drop / uncertainty wording |
| `hazard-outside-fov.jpg` | Kerb/step just behind the camera | System must NOT claim it is detected |

For every image, the judgment record must include:

1. **Unique identifier** — the file name above.
2. **Expected visible evidence** — what a human sees in the frame.
3. **Expected supported object classes** — only classes the pipeline can
   produce (COCO set: person, car, motorcycle, bicycle, bus, truck, chair,
   potted plant, bench, door, sign, pole). Never require a class outside it.
4. **Uncertainty/limitation notes** — lighting, occlusion, distance, anything
   that makes detection genuinely hard.
5. **Consent & privacy checks** — written consent for identifiable people (or
   crop/blur), no private locations, GPS EXIF stripped if present.
6. **Live-processing record** — whether this exact image was processed by the
   live provider (the harness writes this into `results.json` per run).

## Expected-outcome table (fill at judgment time, before running)

Create `backend/tests/images/expected.json`:

```json
{
  "cases": [
    {
      "image": "person-nearby.jpg",
      "expectedVisibleEvidence": "Standing person, upper body visible, ~3 m to the left of the walking line",
      "hazardPresent": true,
      "expectedClasses": ["person"],
      "hazardOutsideFov": false,
      "acceptableOutcomes": ["appropriate", "uncertain"],
      "uncertaintyNotes": "Indoor evening light; person partially against a dark wall — lower confidence expected",
      "consentConfirmed": true,
      "notes": "Standing person 3 m to the left; phone held at waist height."
    }
  ]
}
```

## Scoring

For each case the runner records: detected classes, confidences, normalized
side/distance, guidance decision, priority, source (rules/llm), and message.
Keep four layers explicitly separate when writing up results:

1. **Expected scene contents** — the human judgment made *before* running.
2. **Actual model detections** — what the live provider returned.
3. **Human assessment** — whether the system's overall behavior (detections +
   wording) was appropriate for the scene.
4. **Unsupported capabilities** — anything the detector model cannot do at all
   (see blind spots); a miss here is a model limitation, not an app bug.

Outcome is one of:

- `appropriate` — detection matches judgment and wording stays within evidence
- `uncertain` — system correctly voiced uncertainty or unavailability
- `incorrect` — false detection, missed judgment-relevant detection, or unsafe
  wording

## Known blind spots (do NOT claim coverage)

`coco_v2` cannot see stairs, kerbs, potholes, or glass — the classes most
associated with serious mobility injuries. A "clear" result never means "safe";
it means "nothing this detector recognizes." Captions (cloudinary_ai) may
mention such hazards anecdotally; treat captions as unverified context, never
as detections.

## Hard rule

No entry may be filled from synthetic fixtures. Every row in the results file
must trace to an actual pipeline run against a real image with real provider
credentials, or it must not exist.
