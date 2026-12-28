/**
 * Projects verified Observer NDJSON captures onto the private
 * `listening_analytics` ingestion payloads:
 *
 * - `captures[i]` is the `jsonb` argument for `ingest_capture(c)`: one
 *   `source_files` provenance row plus one `observer_sessions` and its
 *   `observer_events`, keyed exactly as the columns those functions populate.
 * - `runs[i]` is the `jsonb` argument for `publish_observer_run(doc)` at each of
 *   the 5 / 15 / 30 minute inactivity windows, mapped from the existing
 *   deterministic `reconstruct` result.
 *
 * The projection is offline and writes nothing. It validates each file against
 * the strict v1 contract (`schema_version` 1), the `<owner>/<session_id>-<sha256>.ndjson`
 * object name (a single UUID owner folder, a `yyyyMMddTHHmmssZ-<hex>` session
 * stem, and a SHA-256 matching the bytes), and header/end/event consistency,
 * failing closed on any conflict. Exact source hashes are deduplicated so
 * reordered or repeated inputs produce byte-identical output. Errors never
 * include the object path or owner identifier, and no raw event fields are
 * emitted.
 */

export {
  hydrateStoredCapture,
  projectObserver,
  projectObserverIncremental,
  type IStoredCapture,
  type IStoredEventRow,
  type IStoredSessionRow,
  type ObserverCaptureProjection,
  type ObserverProjection,
  type ObserverRunProjection,
} from './observer-projection-core.ts';
