-- Version 1: additive activity imports. Weather/analysis migration is a later step.
CREATE TABLE import_runs (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    snapshot_directory TEXT NOT NULL UNIQUE,
    activity_count INTEGER NOT NULL
);

CREATE TABLE import_sources (
    import_id INTEGER NOT NULL REFERENCES import_runs(id),
    filename TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    byte_count INTEGER NOT NULL,
    PRIMARY KEY (import_id, filename)
);

CREATE TABLE activities (
    activity_id INTEGER PRIMARY KEY,
    first_import_id INTEGER NOT NULL REFERENCES import_runs(id)
);

-- Preserve the entire response, including fields we don't currently understand.
CREATE TABLE activity_versions (
    activity_id INTEGER NOT NULL REFERENCES activities(activity_id),
    payload_sha256 TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    first_import_id INTEGER NOT NULL REFERENCES import_runs(id),
    PRIMARY KEY (activity_id, payload_sha256)
);

-- Original order and version are recoverable for every completed import.
CREATE TABLE import_activities (
    import_id INTEGER NOT NULL REFERENCES import_runs(id),
    source_index INTEGER NOT NULL,
    activity_id INTEGER NOT NULL,
    payload_sha256 TEXT NOT NULL,
    PRIMARY KEY (import_id, activity_id),
    UNIQUE (import_id, source_index),
    FOREIGN KEY (activity_id, payload_sha256)
        REFERENCES activity_versions(activity_id, payload_sha256)
);

-- Most recently imported version for each ID. Absent IDs are retained.
CREATE VIEW current_activities AS
SELECT v.activity_id, v.payload_sha256, v.payload_json, ia.import_id
FROM import_activities ia
JOIN activity_versions v USING (activity_id, payload_sha256)
WHERE ia.import_id = (
    SELECT MAX(other.import_id) FROM import_activities other
    WHERE other.activity_id = ia.activity_id
);
CREATE INDEX import_activities_by_activity ON import_activities(activity_id, import_id);

-- Reserved for ID-based migrations; deliberately empty during step 2.
CREATE TABLE weather (
    id INTEGER PRIMARY KEY,
    activity_id INTEGER NOT NULL REFERENCES activities(activity_id),
    provider TEXT NOT NULL,
    weather_time INTEGER,
    retrieved_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('available', 'unavailable', 'failed')),
    payload_json TEXT NOT NULL,
    provenance_json TEXT NOT NULL
);
CREATE INDEX weather_by_activity ON weather(activity_id, provider);

CREATE TABLE race_analysis (
    id INTEGER PRIMARY KEY,
    activity_id INTEGER NOT NULL REFERENCES activities(activity_id),
    calculation_version TEXT NOT NULL,
    weather_id INTEGER REFERENCES weather(id),
    created_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('unverified', 'verified', 'failed')),
    payload_json TEXT NOT NULL,
    provenance_json TEXT NOT NULL
);
CREATE INDEX race_analysis_by_activity ON race_analysis(activity_id);

PRAGMA user_version = 1;
