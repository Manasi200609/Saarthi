import { languageConfigFor } from "../../../shared/languages.js";
import SarthiMap from "./SarthiMap";

const STAGES = [
  { id: "idle", label: "Idle" },
  { id: "observe", label: "Observe" },
  { id: "reason", label: "Reason" },
  { id: "decide", label: "Decide" },
  { id: "speak", label: "Speak" },
];

const QUICK_COMMANDS = [
  { label: "What's ahead?", utterance: "What's ahead?" },
  { label: "Is the path clear?", utterance: "Is the path clear?" },
  { label: "Find the entrance", utterance: "Find the entrance" },
  { label: "Read this sign", utterance: "Read this sign" },
  { label: "Anyone near me?", utterance: "Is anyone near me?" },
];

// ---------------------------------------------------------------------------
// Live
// ---------------------------------------------------------------------------
export function Live(props) {
  const decision = props.lastFrame && props.lastFrame.decision;
  const world = props.world;
  const navigation = props.navigation;

  const navigationStatus =
    navigation?.status || "IDLE";

  const selectedPlace =
    navigation?.selectedPlace || null;

  const nextStep =
    navigation?.nextStep || null;

  const distanceToNextM =
    navigation?.distanceToNextM ?? null;

  const progress =
    typeof navigation?.progress === "number"
      ? navigation.progress
      : 0;

  return (
    <div className="live">
      <header className="live-topbar">
        <div className="brand">Sarthi · Live Assistance</div>

        <div className="pipeline">
          {STAGES.map((s, i) => (
            <span key={s.id} style={{ display: "contents" }}>
              {i > 0 && <span className="arrow">→</span>}

              <span
                className={
                  props.stage === s.id
                    ? "stage active"
                    : "stage"
                }
              >
                {s.label}
              </span>
            </span>
          ))}
        </div>

        <button
          className="btn-ghost end-button"
          onClick={props.onEnd}
        >
          End
        </button>
      </header>

      {props.error && props.errorKind === "camera" && (
        <div className="live-error" role="alert">
          {props.error}
        </div>
      )}

      {props.error && props.errorKind === "transient" && (
        <div className="live-error transient" role="status">
          {props.error}
        </div>
      )}

      <div className="main-grid">
        <section className="camera-pane">
          <div className="camera-frame">
            <video
              ref={props.onLiveVideoRef}
              playsInline
              muted
            />

            <div className="hud-overlay">
              {props.hudObjects.map((object, index) => (
                <HudBox
                  key={`${object.id}-${index}`}
                  object={object}
                  kind={kindOf(object, world)}
                />
              ))}
            </div>

            <div className="hud-meta">
              <span>
                frame ...{props.lastFrame?.frameId?.slice(-5) || "?"}
              </span>

              <span>
                {props.lastFrame?.cloudinaryPublicId
                  ? `cld ...${props.lastFrame.cloudinaryPublicId.slice(
                      -12,
                    )}`
                  : props.health
                  ? `media: ${props.health.media.name}`
                  : ""}
              </span>

              {props.latencyMs !== null && (
                <span>{props.latencyMs} ms</span>
              )}
            </div>

            {props.mock && (
              <div className="mock-badge">
                MOCK PERCEPTION · NOT A REAL CAMERA VIEW
              </div>
            )}

            {!props.mock && props.notice && (
              <div className="mock-badge notice-badge">
                {props.notice}
              </div>
            )}
          </div>

          <div
            className={
              "instruction-banner " +
              (decision
                ? decision.priority.toLowerCase()
                : "")
            }
          >
            <span className="priority-chip">
              {decision
                ? decision.priority
                : "STANDBY"}
            </span>

            <div>
              <div className="message">
                {decision
                  ? decision.message
                  : "Listening for your command."}
              </div>

              {decision && (
                <div className="sub">
                  {decision.rationale} · {decision.source} ·{" "}
                  {languageConfigFor(
                    decision.language,
                  ).name}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* ------------------------------------------------------------- MAP */}
        <section className="map-pane">
          <div className="map-header">
            <div>
              <span className="eyebrow">
                NAVIGATION
              </span>

              <h2>Journey map</h2>
            </div>

            <span
              className={
                "map-status " +
                (navigationStatus === "NAVIGATING"
                  ? "nav-navigating"
                  : navigationStatus === "REROUTING"
                  ? "nav-warn"
                  : navigationStatus === "FAILED"
                  ? "nav-critical"
                  : navigationStatus === "REACHED"
                  ? "nav-navigating"
                  : props.locationStatus === "denied" ||
                    props.locationStatus === "unavailable"
                  ? "nav-critical"
                  : props.locationStatus === "stale"
                  ? "nav-warn"
                  : "")
              }
            >
              {navigationStatus === "NAVIGATING"
                ? "NAVIGATING"
                : navigationStatus === "REROUTING"
                ? "FINDING A NEW ROUTE…"
                : navigationStatus === "REACHED"
                ? "ARRIVED"
                : navigationStatus === "FAILED"
                ? "COULD NOT CONTINUE — ASK FOR A NEW DESTINATION"
                : props.locationStatus === "active"
                ? "GPS ACTIVE"
                : props.locationStatus === "requesting"
                ? "LOCATING…"
                : props.locationStatus === "stale"
                ? "WAITING FOR A FRESH GPS SIGNAL…"
                : props.locationStatus === "denied"
                ? "LOCATION ACCESS DENIED — ENABLE GPS TO NAVIGATE"
                : props.locationStatus === "unavailable"
                ? "NO GPS ON THIS DEVICE"
                : "WAITING FOR GPS…"}
            </span>
          </div>

          <div className="map-container">
            <SarthiMap
              position={props.position}
              destination={
                navigation?.destination || null
              }
              route={
                navigation?.route?.geometry || []
              }
            />
          </div>

          {/* Navigation information */}
          {navigationStatus !== "IDLE" && (
            <div className="navigation-info">
              <div className="navigation-destination">
                <span className="eyebrow">
                  DESTINATION
                </span>

                <strong>
                  {selectedPlace?.name ||
                    navigation?.destination?.query ||
                    "Destination"}
                </strong>
              </div>

              {navigationStatus === "NAVIGATING" &&
                nextStep && (
                  <div className="navigation-next">
                    <span className="eyebrow">
                      NEXT
                    </span>

                    <strong>
                      {nextStep.instruction}
                    </strong>

                    {distanceToNextM !== null && (
                      <span className="navigation-distance">
                        {formatDistance(
                          distanceToNextM,
                        )}
                      </span>
                    )}
                  </div>
                )}

              {navigationStatus === "REROUTING" && (
                <div className="navigation-next">
                  <span className="eyebrow">
                    ROUTE
                  </span>

                  <strong>
                    Finding a new route…
                  </strong>
                </div>
              )}

              {navigationStatus === "REACHED" && (
                <div className="navigation-next">
                  <span className="eyebrow">
                    ARRIVAL
                  </span>

                  <strong>
                    You have reached your destination.
                  </strong>
                </div>
              )}

              {navigationStatus === "NAVIGATING" && (
                <div className="navigation-progress">
                  <div className="navigation-progress-track">
                    <div
                      className="navigation-progress-fill"
                      style={{
                        width: `${Math.max(
                          0,
                          Math.min(
                            100,
                            progress * 100,
                          ),
                        )}%`,
                      }}
                    />
                  </div>

                  <span>
                    {Math.round(
                      progress * 100,
                    )}
                    %
                  </span>
                </div>
              )}
            </div>
          )}
        </section>

        {/* ------------------------------------------------------------ RAIL */}
        <aside className="rail">
          <div className="rail-section">
            <h3>World state</h3>

            <div className="world-grid">
              <WorldRow
                k="Walkable path"
                v={
                  world
                    ? world.walkablePath.status
                    : "—"
                }
                tone={
                  world?.walkablePath.status ===
                  "clear"
                    ? "ok"
                    : world?.walkablePath.status ===
                      "obstructed"
                    ? "caution"
                    : "dim"
                }
              />

              <WorldRow
                k="Vehicles"
                v={
                  world
                    ? String(world.vehicles.length)
                    : "—"
                }
                tone={
                  world &&
                  world.vehicles.length > 0
                    ? "critical"
                    : "dim"
                }
              />

              <WorldRow
                k="Obstacles"
                v={
                  world
                    ? String(world.obstacles.length)
                    : "—"
                }
                tone={
                  world &&
                  world.obstacles.length > 0
                    ? "caution"
                    : "dim"
                }
              />

              <WorldRow
                k="Landmarks"
                v={
                  world
                    ? String(world.landmarks.length)
                    : "—"
                }
              />

              {/* Device diagnostics */}
              <WorldRow
                k="Perception"
                v={
                  props.health
                    ? props.health.media.name
                    : "—"
                }
                tone="dim"
              />

              <WorldRow
                k="Reasoner"
                v={
                  props.health
                    ? props.health.reasoner.name
                    : "—"
                }
                tone="dim"
              />

              {props.frameQuality ? (
                <WorldRow
                  k="Last capture"
                  v={props.frameQuality}
                  tone={
                    props.frameQuality ===
                    "ok"
                      ? "ok"
                      : "caution"
                  }
                />
              ) : null}

              <WorldRow
                k="Nearest"
                v={
                  world?.walkablePath
                    .nearestObstacle
                    ? `${
                        world.walkablePath
                          .nearestObstacle
                          .class
                      } · ${
                        world.walkablePath
                          .nearestObstacle
                          .side
                      }${
                        world.walkablePath
                          .nearestObstacle
                          .distanceMeters !==
                        null
                          ? ` · ${world.walkablePath.nearestObstacle.distanceMeters.toFixed(
                              1,
                            )} m`
                          : ""
                      }`
                    : "—"
                }
              />
            </div>
          </div>

          {/* ------------------------------------------------ NAVIGATION */}
          <div className="rail-section">
            <h3>Navigation</h3>

            <div className="world-grid">
              <WorldRow
                k="Status"
                v={navigationStatus}
                tone={
                  navigationStatus === "NAVIGATING"
                    ? "ok"
                    : navigationStatus === "REROUTING"
                    ? "caution"
                    : navigationStatus === "REACHED"
                    ? "ok"
                    : "dim"
                }
              />

              <WorldRow
                k="Destination"
                v={
                  selectedPlace?.name ||
                  navigation?.destination?.query ||
                  "—"
                }
              />

              {navigationStatus === "NAVIGATING" && (
                <WorldRow
                  k="Next"
                  v={
                    nextStep?.instruction ||
                    "—"
                  }
                />
              )}

              {distanceToNextM !== null && (
                <WorldRow
                  k="Distance"
                  v={formatDistance(
                    distanceToNextM,
                  )}
                />
              )}

              {navigationStatus === "NAVIGATING" && (
                <WorldRow
                  k="Progress"
                  v={`${Math.round(
                    progress * 100,
                  )}%`}
                />
              )}
            </div>
          </div>

          <div className="rail-section">
            <h3>Intent & confidence</h3>

            <div className="intent-line">
              {world?.userIntent
                ? `${world.userIntent.id}${
                    world.userIntent.target
                      ? ` · ${world.userIntent.target}`
                      : ""
                  }`
                : "GUIDE_ME (ambient)"}
            </div>

            <div className="confidence-bar">
              <div
                style={{
                  width: `${Math.round(
                    (decision?.confidence ?? 0) *
                      100,
                  )}%`,
                }}
              />
            </div>

            <div
              className="sub"
              style={{ marginTop: 6 }}
            >
              {decision
                ? `${Math.round(
                    decision.confidence * 100,
                  )}% — ${
                    decision.confidence < 0.6
                      ? "low confidence, uncertainty voiced"
                      : "confident"
                  }`
                : "—"}
            </div>

            {decision &&
              decision.confidence < 0.6 && (
                <div
                  className="sub"
                  style={{
                    color: "var(--caution)",
                  }}
                >
                  Uncertain perception — verify
                  before acting.
                </div>
              )}

            {world?.stale && (
              <div
                className="sub"
                style={{
                  color: "var(--caution)",
                }}
              >
                Perception is stale (
                {Math.round(
                  (world.perceptionAgeMs || 0) /
                    1000,
                )}
                s old) — not current.
              </div>
            )}
          </div>

          <div className="rail-section">
            <h3>Conversation</h3>

            <div className="transcript">
              {props.transcript.length === 0 && (
                <div className="line system">
                  <span className="who">
                    SYSTEM
                  </span>
                  Say “what's ahead?”, or tap a
                  command.
                </div>
              )}

              {props.transcript
                .slice(-8)
                .map((entry, index) => (
                  <div
                    key={index}
                    className={`line ${entry.who}`}
                  >
                    <span className="who">
                      {entry.who === "user"
                        ? "YOU"
                        : "SARTHI"}
                    </span>

                    {entry.text}
                  </div>
                ))}

              {props.interim && (
                <div className="line user">
                  <span className="who">
                    YOU
                  </span>
                  {props.interim}…
                </div>
              )}
            </div>
          </div>

          <div className="rail-section mic-section">
            <h3>Voice</h3>

            <button
              className={`mic-button${
                props.listening
                  ? " listening"
                  : ""
              }`}
              onClick={props.onMic}
            >
              <span className="dot" />

              {props.listening
                ? "Listening…"
                : "Tap to speak"}
            </button>

            <div className="pill-row">
              {QUICK_COMMANDS.map(
                (command) => (
                  <button
                    key={command.label}
                    onClick={() =>
                      props.onQuickCommand(
                        command.utterance,
                      )
                    }
                  >
                    {command.label}
                  </button>
                ),
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

function formatDistance(distanceM) {
  if (
    typeof distanceM !== "number" ||
    !Number.isFinite(distanceM) ||
    distanceM < 0
  ) {
    return "—";
  }

  if (distanceM < 1000) {
    return `${Math.round(distanceM)} m`;
  }

  return `${(distanceM / 1000).toFixed(1)} km`;
}

function WorldRow({ k, v, tone }) {
  const color =
    tone === "ok"
      ? "var(--ok)"
      : tone === "caution"
      ? "var(--caution)"
      : tone === "critical"
      ? "var(--critical)"
      : tone === "dim"
      ? "var(--text-dim)"
      : "var(--text)";

  return (
    <div className="world-row">
      <span className="k">{k}</span>

      <span
        className="v"
        style={{ color }}
      >
        {v}
      </span>
    </div>
  );
}

function HudBox({ object, kind }) {
  const color =
    kind === "vehicle"
      ? "var(--critical)"
      : kind === "obstacle"
      ? "var(--caution)"
      : "var(--ok)";

  const background =
    kind === "vehicle"
      ? "rgba(255,93,93,0.9)"
      : kind === "obstacle"
      ? "rgba(255,180,84,0.9)"
      : "rgba(122,211,160,0.9)";

  return (
    <div
      className="hud-box"
      style={{
        left: `${object.bbox.x * 100}%`,
        top: `${object.bbox.y * 100}%`,
        width: `${object.bbox.w * 100}%`,
        height: `${object.bbox.h * 100}%`,
        borderColor: color,
      }}
    >
      <span
        className="hud-label"
        style={{ background }}
      >
        {object.class} · {object.side}

        {object.distanceMeters !== null
          ? ` · ${object.distanceMeters.toFixed(
              1,
            )}m`
          : ""}

        {object.motion &&
        object.motion.direction !==
          "static"
          ? ` · ${object.motion.direction}`
          : ""}
      </span>
    </div>
  );
}

function kindOf(object, world) {
  if (!world) return "landmark";

  if (
    world.vehicles.some(
      (v) => v.id === object.id,
    )
  ) {
    return "vehicle";
  }

  if (
    world.obstacles.some(
      (o) => o.id === object.id,
    )
  ) {
    return "obstacle";
  }

  return "landmark";
}