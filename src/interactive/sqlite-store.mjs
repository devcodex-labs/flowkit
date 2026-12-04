import {DatabaseSync} from 'node:sqlite';
import {Buffer} from 'node:buffer';
import {closeSync,openSync} from 'node:fs';
import {
  MAX_CHECKPOINT_BYTES, MAX_ACTIVE_CHECKPOINT_BYTES, MAX_JOURNAL_BYTES, assertSHA256,
  canonicalBytes, decodeCanonical, safeJSONSnapshot, sha256Bytes,
} from './canonical.mjs';

import {checkpointPolicy,decodeCheckpoint,encodeCheckpoint} from './checkpoint.mjs';
import {prepareOperationLedger} from './operation-ledger.mjs';
import {artifactTables,prepareArtifactLedger} from './artifact-ledger.mjs';
import {isInteractiveStage,publishedInteractivePending,runDeadlineExpired,parallelPendingEntries,groupOwnsCompensation,userPauseActive} from './protocol.mjs';

const TERMINAL = new Set(['succeeded', 'failed', 'errored', 'cancelled']);
const STATUSES = new Set(['running', 'waiting', 'paused', ...TERMINAL]);
export const sqliteAdminTerminate=Symbol('SQLite admin terminate');
export const sqlitePauseControl=Symbol('SQLite user pause control');
export const sqliteHostTrust=Symbol('SQLite Host trust');
export const sqliteOperationLedger=Symbol('SQLite workflow operation ledger');
export const sqliteArtifactLedger=Symbol('SQLite workflow artifact ledger');
const digest=value=>sha256Bytes(canonicalBytes(value));
const SQLITE_SCHEMA_VERSION = 8;
function boundedCheckpointBytes(input) {
  try { return canonicalBytes(input); }
  catch (error) {
    if (error instanceof RangeError && /Canonical JSON exceeds maximum bytes/.test(error.message)) {
      throw failure('FK_I_CHECKPOINT_CAPACITY', 'Checkpoint exceeds 2 MiB hard limit');
    }
    throw error;
  }
}
function boundedCheckpoint(input) {
  return JSON.parse(boundedCheckpointBytes(input).toString('utf8'));
}

function failure(code, detail) {
  return Object.assign(new Error(code + ': ' + detail), {code});
}
function identifier(value, name) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(name + ' must be a nonempty, bounded identifier');
  }
  return value;
}
function assertCheckpoint(value, namespace, runId, revision, artifactHash) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.schemaVersion !== 1 || value.namespace !== namespace
    || value.runId !== runId || value.revision !== revision
    || !Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw failure('FK_I_INVALID_CHECKPOINT', 'namespace/run/revision/schema mismatch');
  }
  assertSHA256(value.artifactHash);
  if (artifactHash !== undefined && value.artifactHash !== artifactHash) {
    throw failure('FK_I_PROGRAM_MISMATCH', 'run artifact is immutable');
  }
  if (!STATUSES.has(value.status)
    || typeof value.blockId !== 'string' || !value.blockId
    || typeof value.phase !== 'string' || !value.phase
    || !value.blockId.endsWith('::' + value.phase)
    || !value.state || typeof value.state !== 'object' || Array.isArray(value.state)
    || !Array.isArray(value.controlStack)) {
    throw failure('FK_I_INVALID_CHECKPOINT', 'incomplete state-machine checkpoint');
  }
  if (revision > 0) {
    identifier(value.startKey, 'checkpoint.startKey');
    assertSHA256(value.startIntentHash);
  }
}
function immutableIdentity(previous, next) {
  for (const key of ['namespace', 'runId', 'schemaVersion', 'artifactHash', 'startKey', 'startIntentHash', 'policyHash']) {
    if (previous[key] !== next[key]) {
      throw failure('FK_I_INVALID_CHECKPOINT', 'immutable field changed: ' + key);
    }
  }
  if (digest(previous.program)!==digest(next.program) || digest(previous.policyIdentity)!==digest(next.policyIdentity)) {
    throw failure('FK_I_INVALID_CHECKPOINT','Program and policy identity are immutable');
  }
}
function journalDigest(namespace, runId, revision, transitionId, previousHash, checkpointHash, entry) {
  return sha256Bytes(canonicalBytes({
    namespace, runId, revision, transitionId, previousHash, checkpointHash, entry,
  }, MAX_JOURNAL_BYTES));
}

/**
 * Host-owned, synchronous P0-A SQLite persistence. No model/skill calls here.
 * Each run is fully scoped to the constructor's namespace. Node's DatabaseSync
 * is experimental on Node 22; the CI matrix tests it as an explicit boundary.
 */
export function createSqliteCheckpointStore(file, {namespace} = {}) {
  identifier(file, 'SQLite file');
  identifier(namespace, 'namespace');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    // Neither a storage driver nor an in-memory database may silently weaken durability.
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    const synchronous = db.prepare('PRAGMA synchronous').get()?.synchronous;
    const foreignKeys = db.prepare('PRAGMA foreign_keys').get()?.foreign_keys;
    if (journalMode !== 'wal' || synchronous !== 2 || foreignKeys !== 1) {
      throw failure('FK_I_STORE_UNSAFE', 'WAL, synchronous FULL and foreign keys are required');
    }
    const version=db.prepare('PRAGMA user_version').get().user_version;
    if (version!==SQLITE_SCHEMA_VERSION) {
      if (version!==0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fk_i_runs'").get()) {
        throw failure('FK_I_STORE_SCHEMA','initialize a new Interactive SQLite store');
      }
      db.exec([
      'BEGIN IMMEDIATE;',
      'CREATE TABLE IF NOT EXISTS fk_i_artifacts (',
      ' namespace TEXT NOT NULL, artifact_hash TEXT NOT NULL, source_hash TEXT NOT NULL,',
      ' identity_json TEXT NOT NULL, program_bytes BLOB NOT NULL,',
      ' PRIMARY KEY (namespace, artifact_hash)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_runs (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, start_key TEXT NOT NULL,',
      ' start_intent_hash TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 0),',
      ' artifact_hash TEXT NOT NULL, checkpoint_json TEXT NOT NULL, checkpoint_hash TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, run_id), UNIQUE (namespace, start_key),',
      ' FOREIGN KEY (namespace, artifact_hash) REFERENCES fk_i_artifacts(namespace, artifact_hash)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_receipt_index (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, request_id TEXT NOT NULL,',
      ' node_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt >= 1),',
      ' digest TEXT NOT NULL, accepted_revision INTEGER NOT NULL CHECK(accepted_revision >= 1),',
      ' entry_hash TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, run_id, request_id),',
      ' UNIQUE (namespace, run_id, accepted_revision),',
      ' FOREIGN KEY (namespace, run_id) REFERENCES fk_i_runs(namespace, run_id)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_journal (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL,',
      ' transition_id TEXT NOT NULL, previous_hash TEXT, checkpoint_hash TEXT NOT NULL,',
      ' entry_json TEXT NOT NULL, entry_hash TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, run_id, revision), UNIQUE (namespace, run_id, transition_id),',
      ' FOREIGN KEY (namespace, run_id) REFERENCES fk_i_runs(namespace, run_id)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_fork_points (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL,',
      ' node_id TEXT NOT NULL, checkpoint_json TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, run_id, revision),',
      ' FOREIGN KEY (namespace, run_id, revision) REFERENCES fk_i_journal(namespace, run_id, revision)',
      ') STRICT;',
      'CREATE INDEX IF NOT EXISTS fk_i_fork_point_node ON fk_i_fork_points(namespace,run_id,node_id,revision);',
      "CREATE INDEX IF NOT EXISTS fk_i_fork_receipt_node ON fk_i_journal(namespace,run_id,json_extract(entry_json,'$.nodeId'),revision)",
      " WHERE json_extract(entry_json,'$.kind')='receipt-accepted';",
      'CREATE TABLE IF NOT EXISTS fk_i_run_forks (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, source_run TEXT NOT NULL,',
      ' selected_revision INTEGER NOT NULL, entry_revision INTEGER NOT NULL, redo_writes INTEGER NOT NULL CHECK (redo_writes IN (0,1)),',
      ' PRIMARY KEY (namespace, run_id),',
      ' FOREIGN KEY (namespace, run_id) REFERENCES fk_i_runs(namespace, run_id),',
      ' FOREIGN KEY (namespace, source_run, entry_revision) REFERENCES fk_i_fork_points(namespace, run_id, revision)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_operations (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, operation_key TEXT NOT NULL,',
      ' request_id TEXT NOT NULL, input_hash TEXT NOT NULL, business_key TEXT, read_only INTEGER NOT NULL CHECK (read_only IN (0,1)),',
      " effect TEXT CHECK (effect IN ('applied', 'no-effect')),",
      ' evidence_hash TEXT, result_json TEXT, result_hash TEXT,',
      ' compensation_plan TEXT, compensation_key TEXT, compensation_evidence_hash TEXT,',
      ' PRIMARY KEY (namespace, run_id, operation_key),',
      ' FOREIGN KEY (namespace, run_id) REFERENCES fk_i_runs(namespace, run_id),',
      ' CHECK ((effect IS NULL AND evidence_hash IS NULL AND result_json IS NULL AND result_hash IS NULL)',
      ' OR (effect IS NOT NULL AND evidence_hash IS NOT NULL AND result_json IS NOT NULL AND result_hash IS NOT NULL)),',
      ' CHECK (compensation_key IS NULL OR compensation_plan IS NOT NULL),',
      ' CHECK (compensation_evidence_hash IS NULL OR compensation_key IS NOT NULL)',
      ') STRICT;',
      "CREATE UNIQUE INDEX IF NOT EXISTS fk_i_operation_active_effect ON fk_i_operations (namespace, run_id, business_key) WHERE effect IS NOT 'no-effect';",
      'CREATE INDEX IF NOT EXISTS fk_i_operation_business_history ON fk_i_operations (namespace, run_id, business_key);',
      'CREATE TABLE IF NOT EXISTS fk_i_compensation_attempts (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, operation_key TEXT NOT NULL,',
      ' attempt_key TEXT NOT NULL, no_effect_evidence TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, run_id, operation_key, attempt_key),',
      ' FOREIGN KEY (namespace, run_id, operation_key) REFERENCES fk_i_operations(namespace, run_id, operation_key)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_admin_events (',
      ' namespace TEXT NOT NULL, run_id TEXT NOT NULL, transition_id TEXT NOT NULL,',
      ' admin_subject_id TEXT NOT NULL, reason_code TEXT NOT NULL, created_at TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, run_id, transition_id),',
      ' FOREIGN KEY (namespace, run_id, transition_id) REFERENCES fk_i_journal(namespace, run_id, transition_id)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_host_policy_keys (',
      ' namespace TEXT NOT NULL, policy_hash TEXT NOT NULL, key_hash TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, policy_hash, key_hash)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_revoked_keys (',
      ' namespace TEXT NOT NULL, key_hash TEXT NOT NULL, revoked_at TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, key_hash)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS fk_i_draining_policies (',
      ' namespace TEXT NOT NULL, policy_hash TEXT NOT NULL,',
      ' PRIMARY KEY (namespace, policy_hash)',
      ') STRICT;',
      ...artifactTables,
      'PRAGMA user_version = ' + SQLITE_SCHEMA_VERSION + '; COMMIT;',
      ].join('\n'));
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const read = db.prepare('SELECT * FROM fk_i_runs WHERE namespace = ? AND run_id = ?');
  const byStartKey = db.prepare('SELECT * FROM fk_i_runs WHERE namespace = ? AND start_key = ?');
  const latest = db.prepare('SELECT revision, transition_id, checkpoint_hash, entry_hash FROM fk_i_journal WHERE namespace = ? AND run_id = ? ORDER BY revision DESC LIMIT 1');
  const allEntries = db.prepare('SELECT * FROM fk_i_journal WHERE namespace = ? AND run_id = ? ORDER BY revision');
  const artifact = db.prepare('SELECT * FROM fk_i_artifacts WHERE namespace = ? AND artifact_hash = ?');
  const putArtifact = db.prepare('INSERT OR IGNORE INTO fk_i_artifacts(namespace, artifact_hash, source_hash, identity_json, program_bytes) VALUES (?, ?, ?, ?, ?)');
  const insertRun = db.prepare('INSERT INTO fk_i_runs(namespace, run_id, start_key, start_intent_hash, revision, artifact_hash, checkpoint_json, checkpoint_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const updateRun = db.prepare('UPDATE fk_i_runs SET revision = ?, checkpoint_json = ?, checkpoint_hash = ? WHERE namespace = ? AND run_id = ? AND revision = ?');
  const insertJournal = db.prepare('INSERT INTO fk_i_journal(namespace, run_id, revision, transition_id, previous_hash, checkpoint_hash, entry_json, entry_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const readReceipt = db.prepare('SELECT * FROM fk_i_receipt_index WHERE namespace = ? AND run_id = ? AND request_id = ?');
  const insertReceipt = db.prepare('INSERT OR IGNORE INTO fk_i_receipt_index(namespace, run_id, request_id, node_id, attempt, digest, accepted_revision, entry_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const journalAtRevision = db.prepare('SELECT * FROM fk_i_journal WHERE namespace = ? AND run_id = ? AND revision = ?');
  const insertForkPoint = db.prepare('INSERT INTO fk_i_fork_points(namespace,run_id,revision,node_id,checkpoint_json) VALUES (?,?,?,?,?)');
  const forkPoint = db.prepare('SELECT revision,node_id FROM fk_i_fork_points WHERE namespace=? AND run_id=? AND revision=?');
  const earlierForkPoint = db.prepare('SELECT revision,node_id FROM fk_i_fork_points WHERE namespace=? AND run_id=? AND node_id=? AND revision<? ORDER BY revision DESC LIMIT 1');
  const forkPointBody = db.prepare('SELECT checkpoint_json FROM fk_i_fork_points WHERE namespace=? AND run_id=? AND revision=?');
  // Mirror describeForkPoint's latest preceding entry for unscoped receipts.
  // The representative must be chosen before applying the page cursor.
  const forkSelections = db.prepare(`
    SELECT point.revision FROM fk_i_fork_points AS point
    WHERE point.namespace=:ns AND point.run_id=:id AND point.node_id=:node AND point.revision<:before
      AND NOT EXISTS (
        SELECT 1 FROM fk_i_journal AS receipt
        WHERE receipt.namespace=:ns AND receipt.run_id=:id AND receipt.revision>point.revision
          AND json_extract(receipt.entry_json,'$.kind')='receipt-accepted'
          AND json_extract(receipt.entry_json,'$.nodeId')=:node
          AND coalesce(json_array_length(receipt.entry_json,'$.scope'),0)=0
          AND receipt.revision<coalesce((
            SELECT min(next.revision) FROM fk_i_fork_points AS next
            WHERE next.namespace=:ns AND next.run_id=:id AND next.node_id=:node AND next.revision>point.revision
          ),9223372036854775807)
      )
    UNION
    SELECT revision FROM fk_i_journal WHERE namespace=:ns AND run_id=:id AND revision<:before
      AND json_extract(entry_json,'$.kind')='receipt-accepted' AND json_extract(entry_json,'$.nodeId')=:node
    ORDER BY revision DESC LIMIT 51`);
  const insertRunFork = db.prepare('INSERT INTO fk_i_run_forks VALUES (?,?,?,?,?,?)');
  const runFork = db.prepare('SELECT redo_writes FROM fk_i_run_forks WHERE namespace=? AND run_id=?');
  const unsettledWrites = db.prepare(`SELECT 1 FROM fk_i_operations WHERE namespace=? AND run_id=? AND read_only=0
    AND (effect IS NULL OR compensation_evidence_hash IS NULL AND
      (compensation_key IS NOT NULL OR ? AND effect='applied' AND compensation_plan IS NOT NULL)) LIMIT 1`);
  const journalById = db.prepare('SELECT * FROM fk_i_journal WHERE namespace = ? AND run_id = ? AND transition_id = ?');
  const pendingOperationEffects=db.prepare('SELECT effect FROM fk_i_operations WHERE namespace=? AND run_id=? AND request_id=?');
  const unsettledOperations=db.prepare(`SELECT 1 FROM fk_i_operations WHERE namespace=? AND run_id=?
    AND (effect IS NULL OR compensation_key IS NOT NULL AND compensation_evidence_hash IS NULL) LIMIT 1`);
  const addAdminEvent=db.prepare(`INSERT INTO fk_i_admin_events
    (namespace,run_id,transition_id,admin_subject_id,reason_code,created_at) VALUES (?,?,?,?,?,?)`);
  const registerKey=db.prepare('INSERT OR IGNORE INTO fk_i_host_policy_keys VALUES (?,?,?)');
  const revokeKey=db.prepare('INSERT OR IGNORE INTO fk_i_revoked_keys VALUES (?,?,?)');
  const revokedPolicy=db.prepare(`SELECT 1 FROM fk_i_host_policy_keys AS p JOIN fk_i_revoked_keys AS r
    USING (namespace,key_hash) WHERE p.namespace=? AND p.policy_hash=? LIMIT 1`);
  const registeredKey=db.prepare('SELECT 1 FROM fk_i_host_policy_keys WHERE namespace=? AND policy_hash=? AND key_hash=?');
  const setDraining=db.prepare('INSERT OR IGNORE INTO fk_i_draining_policies VALUES (?,?)');
  const isDraining=db.prepare('SELECT 1 FROM fk_i_draining_policies WHERE namespace=? AND policy_hash=?');

  function assertActive(policyHash) {
    if (revokedPolicy.get(namespace,policyHash)) throw failure('FK_I_HOST_DENIED','Host policy has been revoked');
  }
  const businessArtifacts=prepareArtifactLedger(db,{namespace,transaction,assertActive,
    load:runId=>decodeRow(read.get(namespace,runId)),receipt:(runId,requestId)=>readReceipt.get(namespace,runId,requestId)});
  function assertStartAllowed(policyHash) {
    assertActive(policyHash);
    if (isDraining.get(namespace,policyHash)) throw failure('FK_I_HOST_DENIED','Host policy only drains existing Runs');
  }

  function transaction(mode, work) {
    db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function decodeRow(row) {
    if (!row) return null;
    const cp = decodeCheckpoint(decodeCanonical(row.checkpoint_json, row.checkpoint_hash, MAX_CHECKPOINT_BYTES));
    assertCheckpoint(cp, namespace, row.run_id, row.revision, row.artifact_hash);
    if (cp.startKey !== row.start_key || cp.startIntentHash !== row.start_intent_hash) {
      throw failure('FK_I_STORE_CORRUPT', 'run identity differs from checkpoint');
    }
    const tail = latest.get(namespace, row.run_id);
    if (!tail || tail.revision !== row.revision || tail.checkpoint_hash !== row.checkpoint_hash
      || cp.lastTransitionId!==(tail.transition_id.startsWith('sha256:')?tail.transition_id:digest(['store-cas',tail.transition_id]))) {
      throw failure('FK_I_STORE_CORRUPT', 'journal does not match latest checkpoint');
    }
    const accepted=cp.receivedSubmission;
    if (accepted && accepted.acceptedRevision<cp.revision) {
      // Pause control advances the checkpoint without accepting the receipt again.
      const saved=readReceipt.get(namespace,cp.runId,accepted.requestId);
      if (!saved || saved.accepted_revision!==accepted.acceptedRevision || saved.digest!==accepted.canonicalDigest
        || saved.node_id!==cp.candidate.nodeId || saved.attempt!==accepted.attempt) {
        throw failure('FK_I_STORE_CORRUPT','paused submission differs from its original receipt');
      }
      receiptProof(cp.runId,{requestId:accepted.requestId,nodeId:saved.node_id,attempt:saved.attempt,
        digest:saved.digest,acceptedRevision:saved.accepted_revision,entryHash:saved.entry_hash});
    }
    return cp;
  }
  function receiptProof(runId, record) {
    const journalRow = journalAtRevision.get(namespace, runId, record.acceptedRevision);
    if (!journalRow || journalRow.entry_hash !== record.entryHash) {
      throw failure('FK_I_STORE_CORRUPT', 'receipt index has no matching journal revision');
    }
    const detail = decodeCanonical(journalRow.entry_json,
      sha256Bytes(Buffer.from(journalRow.entry_json, 'utf8')), MAX_JOURNAL_BYTES);
    if (journalRow.entry_hash !== journalDigest(namespace, runId, record.acceptedRevision,
      journalRow.transition_id, journalRow.previous_hash, journalRow.checkpoint_hash, detail)
      || detail.kind !== 'receipt-accepted'
      || detail.nodeId !== record.nodeId || detail.attempt !== record.attempt
      || detail.requestId !== record.requestId || detail.digest !== record.digest) {
      throw failure('FK_I_STORE_CORRUPT', 'receipt index differs from immutable journal');
    }
  }
  function putReceiptIndex(runId, record, entryHash) {
    identifier(record.requestId, 'receipt.requestId');
    identifier(record.nodeId, 'receipt.nodeId');
    if (!Number.isSafeInteger(record.attempt) || record.attempt < 1
      || !Number.isSafeInteger(record.acceptedRevision) || record.acceptedRevision < 1) {
      throw failure('FK_I_STORE_CORRUPT', 'invalid receipt index identity');
    }
    assertSHA256(record.digest);
    assertSHA256(entryHash);
    insertReceipt.run(namespace, runId, record.requestId, record.nodeId, record.attempt,
      record.digest, record.acceptedRevision, entryHash);
    const saved = readReceipt.get(namespace, runId, record.requestId);
    if (!saved || saved.node_id !== record.nodeId || saved.attempt !== record.attempt
      || saved.digest !== record.digest || saved.accepted_revision !== record.acceptedRevision
      || saved.entry_hash !== entryHash) {
      throw failure('FK_I_RECEIPT_CONFLICT', 'accepted request identity changed');
    }
  }
  function saveForkPoint(checkpoint, bytes) {
    if (checkpoint.status!=='running' || checkpoint.phase!=='enter' || checkpoint.parallel ||
        checkpoint.controlStack.length || checkpoint.pending || checkpoint.prepared || checkpoint.candidate) return;
    const nodeId=checkpoint.blockId.slice(0,-'::enter'.length);
    if (!nodeId || !checkpoint.blockId.endsWith('::enter')) return;
    insertForkPoint.run(namespace,checkpoint.runId,checkpoint.revision,nodeId,bytes.toString('utf8'));
  }

  function checkedForkJournal(runId, revision) {
    const row=journalAtRevision.get(namespace,runId,revision);
    if (!row) return null;
    const entry=JSON.parse(row.entry_json);
    if (journalDigest(namespace,runId,revision,row.transition_id,row.previous_hash,row.checkpoint_hash,entry)!==row.entry_hash) {
      throw failure('FK_I_STORE_CORRUPT','invalid fork journal record');
    }
    return {row,entry};
  }

  function describeForkPoint(runId, revision) {
    const record=checkedForkJournal(runId,revision);
    if (!record) return null;
    const {entry}=record;
    const exact=forkPoint.get(namespace,runId,revision);
    const scope=entry.kind==='receipt-accepted' ? entry.scope??[] : [];
    const nodeId=exact?.node_id??(entry.kind==='receipt-accepted'?entry.nodeId:null);
    if (!nodeId) return null;
    const point=exact??earlierForkPoint.get(namespace,runId,scope[0]?.groupId??nodeId,revision);
    if (!point) return null;
    return {revision,nodeId,entryRevision:point.revision,startNodeId:point.node_id,scope,
      ...(entry.activation===undefined?{}:{activation:entry.activation,attempt:entry.attempt})};
  }

  function readForkPoint(runId, revision) {
    const head=decodeRow(read.get(namespace,runId));
    if (!head || !TERMINAL.has(head.status)) throw failure('FK_I_FORK_UNAVAILABLE','source Run must be terminal');
    if (unsettledWrites.get(namespace,runId,Number(head.status==='cancelled'))) {
      throw failure('FK_I_FORK_UNAVAILABLE','source Run has unsettled writes or unresolved compensation');
    }
    const point=describeForkPoint(runId,revision);
    if (!point) throw failure('FK_I_FORK_UNAVAILABLE','no saved entry for this execution');
    const record=checkedForkJournal(runId,point.entryRevision);
    const saved=forkPointBody.get(namespace,runId,point.entryRevision);
    if (!record || !saved) throw failure('FK_I_STORE_CORRUPT','fork checkpoint is missing');
    const checkpoint=decodeCheckpoint(decodeCanonical(saved.checkpoint_json,record.row.checkpoint_hash,MAX_CHECKPOINT_BYTES));
    if (checkpoint.namespace!==namespace || checkpoint.runId!==runId || checkpoint.revision!==point.entryRevision ||
        checkpoint.artifactHash!==head.artifactHash || checkpoint.policyHash!==head.policyHash ||
        checkpoint.blockId!==point.startNodeId+'::enter' || checkpoint.phase!=='enter' || checkpoint.parallel ||
        checkpoint.controlStack.length || checkpoint.status!=='running' || checkpoint.pending || checkpoint.prepared || checkpoint.candidate) {
      throw failure('FK_I_STORE_CORRUPT','fork checkpoint identity differs');
    }
    return {point,checkpoint,headRevision:head.revision,checkpointHash:record.row.checkpoint_hash};
  }

  function appendJournal(runId, revision, transitionId, checkpointHash, previousHash, entry) {
    identifier(transitionId, 'transitionId');
    const detail = safeJSONSnapshot(entry, MAX_JOURNAL_BYTES);
    const json = canonicalBytes(detail, MAX_JOURNAL_BYTES).toString('utf8');
    const digest = journalDigest(namespace, runId, revision, transitionId, previousHash, checkpointHash, detail);
    insertJournal.run(namespace, runId, revision, transitionId, previousHash, checkpointHash, json, digest);
    return digest;
  }

  function writeControl(current,next,kind,eventDigest,proposalDigest) {
    const {runId,revision,blockId,artifactHash}=current;
    const transitionId=digest([namespace,runId,revision,blockId,eventDigest,artifactHash,proposalDigest]);
    const transition={namespace,runId,transitionId,fromRevision:revision,toRevision:next.revision,
      fromBlockId:blockId,toBlockId:TERMINAL.has(next.status)?null:next.blockId,programHash:artifactHash,
      eventDigest,proposalDigest,committedAt:new Date().toISOString()};
    next.lastTransitionId=transitionId;
    const bytes=boundedCheckpointBytes(encodeCheckpoint(next)), checkpointHash=sha256Bytes(bytes);
    if (!TERMINAL.has(next.status) && bytes.byteLength>MAX_ACTIVE_CHECKPOINT_BYTES) {
      throw failure('FK_I_CHECKPOINT_CAPACITY','nonterminal Checkpoint reserve exhausted');
    }
    const previous=latest.get(namespace,runId);
    if (updateRun.run(next.revision,bytes.toString('utf8'),checkpointHash,namespace,runId,revision).changes!==1) {
      throw failure('FK_I_CAS_CONFLICT','revision changed during Run control transaction');
    }
    appendJournal(runId,next.revision,transitionId,checkpointHash,previous.entry_hash,{kind,transition});
    return transition;
  }

  return Object.freeze({
    namespace,
    close() { db.close(); },
    [sqliteOperationLedger]: prepareOperationLedger(db,namespace,{
      transaction,
      assertDispatch(runId,requestId,inputHash,operationKey,businessKey,compensationPlan,alreadyClaimed) {
        identifier(runId,'runId');
        identifier(requestId,'requestId');
        const current=decodeRow(read.get(namespace,runId));
        if (current && !TERMINAL.has(current.status) && userPauseActive(current) && !alreadyClaimed) {
          throw failure('FK_I_RUN_PAUSED','Run is fenced against new operation claims');
        }
        const pending=current&&publishedInteractivePending(current).find(task=>task.requestId===requestId);
        if (!pending || !['action','agent'].includes(pending.kind)) {
          throw failure('FK_I_STALE_RECEIPT','Operation dispatch requires the current Pending');
        }
        assertActive(current.policyHash);
        if (runDeadlineExpired(current) || pending.preparedTask?.task.execution.deadlineMs<=Date.now()) {
          throw failure('FK_I_STALE_RECEIPT','Task dispatch deadline expired');
        }
        const readOnly=pending.kind==='action' && pending.task.effect==='read-only';
        if (!readOnly && runFork.get(namespace,runId)?.redo_writes===0) {
          throw failure('FK_I_HOST_DENIED','This fork did not authorize new external writes');
        }
        if (readOnly && compensationPlan) {
          throw failure('FK_I_INVALID_OPERATION','Read-only Actions do not have a compensation plan');
        }
        const groups=current.parallel ? parallelPendingEntries(current.parallel)
          .find(entry=>entry.pending.requestId===requestId)?.groups??[] : [];
        if (!readOnly && groups.some(group=>group.strategy==='any'&&!group.effectMode)) {
          throw failure('FK_I_INVALID_OPERATION','Parallel any writes require an explicit effect policy');
        }
        if (!readOnly && groups.some(group=>group.strategy==='any'&&group.effectMode==='compensate') && !compensationPlan) {
          throw failure('FK_I_INVALID_OPERATION','Parallel any write requires an authorized compensation plan');
        }
        if (!readOnly && current.parallel && !businessKey) {
          throw failure('FK_I_INVALID_OPERATION','Parallel writes require a stable business key');
        }
        if (pending.kind==='action' && (digest(pending.task)!==inputHash
          || pending.task.operationKey!==operationKey)) {
          throw failure('FK_I_OPERATION_CONFLICT','operation input does not match the published Action');
        }
        return {readOnly};
      },
      assertCompensable(runId,requestId,alreadyClaimed) {
        const current=decodeRow(read.get(namespace,runId));
        if (current?.status==='cancelled') return;
        if (current && userPauseActive(current) && !alreadyClaimed) {
          throw failure('FK_I_RUN_PAUSED','Run is fenced against new compensation claims');
        }
        const group=current?.parallel;
        if (!groupOwnsCompensation(group,requestId)) {
          throw failure('FK_I_OPERATION_CONFLICT','Compensation is limited to sealed losers or cancelled Runs');
        }
        assertActive(current.policyHash);
      },
    }),
    [sqliteHostTrust]:Object.freeze({
      register(policyHash,keys,drainOnly) {
        transaction('write',()=>{
          for (const key of keys) registerKey.run(namespace,policyHash,key);
          if (drainOnly) setDraining.run(namespace,policyHash);
        });
      },
      assertActive,
      assertStartAllowed,
      sign(policyHash,keyHash,sign) {
        return transaction('write',()=>{
          assertActive(policyHash);
          if (!registeredKey.get(namespace,policyHash,keyHash)) {
            throw failure('FK_I_HOST_DENIED','signing key is outside the Run policy');
          }
          return sign();
        });
      },
      revoke(keyHash) {
        assertSHA256(keyHash);
        return transaction('write',()=>revokeKey.run(namespace,keyHash,new Date().toISOString()).changes===1);
      },
    }),
    [sqliteArtifactLedger]:businessArtifacts,
    [sqlitePauseControl]:Object.freeze({
      change(runId,expected,subjectId,policyHash,resume) {
        identifier(runId,'runId');
        identifier(subjectId,'subjectId');
        return transaction('write',()=>{
          const current=decodeRow(read.get(namespace,runId));
          if (!current) throw failure('FK_I_HOST_DENIED','Run is not accessible');
          if (current.policyHash!==policyHash) throw failure('FK_I_POLICY_MISMATCH','Run policy differs');
          assertActive(policyHash);
          const saved=current.userPause;
          const repeatPause=userPauseActive(current) && saved.revision===expected+1;
          if (resume ? saved?.revision!==expected : !repeatPause && current.revision!==expected) {
            throw failure('FK_I_CAS_CONFLICT','Run pause request revision differs');
          }
          if (TERMINAL.has(current.status) || (resume ? saved.resumed : userPauseActive(current))) return current;
          if (current.revision>=Number.MAX_SAFE_INTEGER) throw failure('FK_I_REVISION_EXHAUSTED','revision range exceeded');
          const revision=current.revision+1;
          const userPause=resume?{revision:saved.revision,resumed:true}:{revision};
          const next={...current,revision,userPause};
          const kind=resume?'run-resume-paused':'run-pause';
          writeControl(current,next,kind,digest({kind,subjectId,expected}),digest({kind,userPause}));
          return next;
        });
      },
      reason(runId,revision) {
        return transaction('read',()=>{
          const current=decodeRow(read.get(namespace,runId));
          if (!current || current.revision!==revision || !userPauseActive(current) || TERMINAL.has(current.status)) {
            throw failure('FK_I_STORE_UNCERTAIN','Run pause view changed');
          }
          return current.pauseReason==='reconciliation'||unsettledOperations.get(namespace,runId)
            ?'reconciliation':'user-requested';
        });
      },
    }),
    [sqliteAdminTerminate](runId,reason,subjectId,policyHash) {
      identifier(runId,'runId');
      identifier(subjectId,'subjectId');
      return transaction('write',()=>{
        const current=decodeRow(read.get(namespace,runId));
        if (!current) throw failure('FK_I_HOST_DENIED','Run is not accessible');
        const admin=policyHash===undefined;
        if (!admin) {
          if (current.policyHash!==policyHash) throw failure('FK_I_POLICY_MISMATCH','Run policy differs');
          assertActive(policyHash);
        }
        if (TERMINAL.has(current.status)) return current;
        if (current.revision>=Number.MAX_SAFE_INTEGER) throw failure('FK_I_REVISION_EXHAUSTED','revision range exceeded');
        const next={...current,status:'cancelled',revision:current.revision+1,
          pending:null,prepared:null,candidate:null,receivedSubmission:null,terminal:null,pauseReason:null,parallel:null,
          cancelledRequests:[...(current.cancelledRequests??[]),...publishedInteractivePending(current).map(task=>task.requestId)]};
        const kind=admin?'admin-terminate':'run-cancel';
        const eventDigest=digest({kind,subjectId,reason});
        const proposalDigest=digest({kind,status:'cancelled'});
        const transition=writeControl(current,next,kind,eventDigest,proposalDigest);
        if (admin) addAdminEvent.run(namespace,runId,transition.transitionId,subjectId,reason,transition.committedAt);
        return next;
      });
    },

    /** Preserve exact compiler-produced bytes, keyed by their content hash. */
    putArtifact({programIdentity, bytes}) {
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Program bytes must be Uint8Array');
      if (bytes.byteLength > 4 * 1024 * 1024) {
        throw failure('FK_I_PROGRAM_MISMATCH', 'Program exceeds 4 MiB');
      }
      if (!programIdentity || typeof programIdentity !== 'object') throw new TypeError('Program identity required');
      const identity = safeJSONSnapshot(programIdentity);
      assertSHA256(identity.artifactHash);
      assertSHA256(identity.sourceHash);
      assertSHA256(identity.graphStructureHash);
      if (identity.programAbiVersion !== 1
        || identity.semanticsVersion !== 'interactive-state-machine-v1'
        || !isInteractiveStage(identity.implementedStage)) {
        throw failure('FK_I_PROGRAM_MISMATCH', 'unsupported Program identity');
      }
      const copied = Buffer.from(bytes);
      if (copied.length > 4 * 1024 * 1024 || sha256Bytes(copied) !== identity.artifactHash) {
        throw failure('FK_I_PROGRAM_MISMATCH', 'Program bytes are not the declared artifact');
      }
      const identityJson = canonicalBytes(identity).toString('utf8');
      transaction('write', () => {
        putArtifact.run(namespace, identity.artifactHash, identity.sourceHash, identityJson, copied);
        const existing = artifact.get(namespace, identity.artifactHash);
        if (!existing || existing.identity_json !== identityJson || !Buffer.from(existing.program_bytes).equals(copied)) {
          throw failure('FK_I_PROGRAM_MISMATCH', 'artifact identity is immutable');
        }
      });
      return identity.artifactHash;
    },

    getArtifact(artifactHash) {
      assertSHA256(artifactHash);
      return transaction('read', () => {
        const record = artifact.get(namespace, artifactHash);
        if (!record) return null;
        if (record.program_bytes.byteLength > 4 * 1024 * 1024) {
          throw failure('FK_I_STORE_CORRUPT', 'artifact exceeds 4 MiB');
        }
        const copied = Buffer.from(record.program_bytes);
        if (sha256Bytes(copied) !== artifactHash) {
          throw failure('FK_I_STORE_CORRUPT', 'artifact bytes modified');
        }
        const identity = JSON.parse(record.identity_json);
        if (!canonicalBytes(identity).equals(Buffer.from(record.identity_json, 'utf8'))
          || identity.artifactHash !== artifactHash || identity.sourceHash !== record.source_hash) {
          throw failure('FK_I_STORE_CORRUPT', 'artifact metadata modified');
        }
        return {programIdentity: identity, bytes: copied};
      });
    },

    /** Deliberately refuses removal while any historical run references bytes. */
    deleteArtifact(artifactHash) {
      assertSHA256(artifactHash);
      return transaction('write', () => {
        const count = db.prepare('SELECT COUNT(*) AS n FROM fk_i_runs WHERE namespace = ? AND artifact_hash = ?').get(namespace, artifactHash).n;
        if (count !== 0) throw failure('FK_I_ARTIFACT_IN_USE', 'cannot delete referenced Program');
        return db.prepare('DELETE FROM fk_i_artifacts WHERE namespace = ? AND artifact_hash = ?').run(namespace, artifactHash).changes !== 0;
      });
    },

    /**
     * Durable idempotent start: the server computes the intent fingerprint,
     * including tenant, artifact, initial State and caller options.
     */
    createRun({startKey, startIntent = null, checkpoint, genesis}) {
      identifier(startKey, 'startKey');
      const base = boundedCheckpoint(checkpoint);
      identifier(base?.runId, 'checkpoint.runId');
      assertCheckpoint(base, namespace, base.runId, 0);
      if (base.status==='cancelled') throw failure('FK_I_INVALID_TRANSITION','cancelled requires management authorization');
      if (base.startKey !== undefined || base.startIntentHash !== undefined) {
        throw failure('FK_I_INVALID_CHECKPOINT', 'start identity is store-generated');
      }
      const intent = safeJSONSnapshot(startIntent);
      const startIntentHash = sha256Bytes(boundedCheckpointBytes({
        namespace, startKey, artifactHash:base.artifactHash, state:base.state,
        policyHash:base.policyHash ?? null, intent,
      }));
      return transaction('write', () => {
        assertStartAllowed(base.policyHash??digest({}));
        const registered=artifact.get(namespace,base.artifactHash);
        if (!registered) throw failure('FK_I_PROGRAM_MISMATCH','Program bytes must be registered first');
        const program=JSON.parse(registered.identity_json);
        if (base.program && digest(base.program)!==digest(program)) throw failure('FK_I_PROGRAM_MISMATCH','Program identity mismatch');
        const initial={...base,startKey,startIntentHash,program,activationSeq:base.activationSeq??0,
          policyHash:base.policyHash??digest({}),policyIdentity:base.policyIdentity??checkpointPolicy({},base.policyHash??digest({})),
          receivedSubmission:null,stageCount:0,receiptCount:0};
        const origin=intent?.kind==='node-fork' ? intent : null;
        if (origin) {
          const source=readForkPoint(origin.runId,origin.revision);
          const saved=source.checkpoint;
          if (source.point.entryRevision!==origin.entryRevision || source.headRevision!==origin.headRevision ||
              source.checkpointHash!==origin.checkpointHash || typeof origin.redoWrites!=='boolean' ||
              initial.artifactHash!==saved.artifactHash || initial.policyHash!==saved.policyHash || initial.phase!=='enter' ||
              initial.blockId!==saved.blockId || initial.status!=='running' || initial.controlStack.length ||
              initial.pending || initial.prepared || initial.candidate ||
              digest([initial.state,initial.regionCounters??null,initial.contextError??null,initial.unavailableParallelKeys??null])!==
              digest([saved.state,saved.regionCounters??null,saved.contextError??null,saved.unavailableParallelKeys??null])) {
            throw failure('FK_I_FORK_UNAVAILABLE','fork start does not match the recorded entry');
          }
        }
        const eventDigest=digest(['genesis',startIntentHash]);
        const proposalDigest=digest(['create',initial.blockId]);
        const transitionId=digest([namespace,initial.runId,null,null,eventDigest,initial.artifactHash,proposalDigest]);
        if (genesis && genesis.transitionId!==transitionId) throw failure('FK_I_INVALID_TRANSITION','invalid genesis');
        const transition=genesis??{namespace,runId:initial.runId,programHash:initial.artifactHash,
          fromRevision:null,toRevision:0,fromBlockId:null,toBlockId:initial.blockId,eventDigest,proposalDigest,
          transitionId,committedAt:new Date().toISOString()};
        initial.lastTransitionId=transitionId;
        const checkpointBytes=boundedCheckpointBytes(encodeCheckpoint(initial));
        const checkpointHash=sha256Bytes(checkpointBytes);
        const existing = byStartKey.get(namespace, startKey);
        if (existing) {
          const current = decodeRow(existing);
          if (existing.start_intent_hash !== startIntentHash) {
            throw failure('FK_I_START_CONFLICT', 'startKey belongs to different intent');
          }
          return {created:false, checkpoint:current};
        }
        if (read.get(namespace, initial.runId)) {
          throw failure('FK_I_RUN_CONFLICT', 'runId already belongs to another start');
        }
        if (checkpointBytes.byteLength > MAX_ACTIVE_CHECKPOINT_BYTES) {
          throw failure('FK_I_CHECKPOINT_CAPACITY', 'initial Run would leave no error reserve');
        }
        insertRun.run(namespace, initial.runId, startKey, startIntentHash, 0,
          initial.artifactHash, checkpointBytes.toString('utf8'), checkpointHash);
        appendJournal(initial.runId,0,transitionId,checkpointHash,null,{kind:'created',transition});
        if (origin) insertRunFork.run(namespace,initial.runId,origin.runId,origin.revision,origin.entryRevision,Number(origin.redoWrites));
        saveForkPoint(initial,checkpointBytes);
        return {created:true,checkpoint:decodeCheckpoint(JSON.parse(checkpointBytes.toString('utf8')))};
      });
    },

    /** Linearizable checkpoint and journal-head read from one SQLite snapshot. */
    load(runId) {
      identifier(runId, 'runId');
      return transaction('read', () => decodeRow(read.get(namespace, runId)));
    },

    /** Atomic, per-phase optimistic CAS; all conflicts leave both tables unchanged. */
    compareAndSwap({runId, expectedRevision, nextCheckpoint, transitionId, journalEntry = null}) {
      identifier(runId, 'runId');
      identifier(transitionId, 'transitionId');
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new TypeError('expectedRevision must be a nonnegative safe integer');
      }
      const next = boundedCheckpoint(nextCheckpoint);
      if (next.status==='cancelled') throw failure('FK_I_INVALID_TRANSITION','cancelled requires management authorization');
      const journal = safeJSONSnapshot(journalEntry, MAX_JOURNAL_BYTES);
      return transaction('write', () => {
        const row = read.get(namespace, runId);
        if (!row) throw failure('FK_I_RUN_NOT_FOUND', 'run is not accessible in this namespace');
        const current = decodeRow(row);
        assertActive(current.policyHash);
        if (row.revision !== expectedRevision) {
          return {committed:false, checkpoint:current};
        }
        if (TERMINAL.has(current.status)) {
          throw failure('FK_I_TERMINAL_IMMUTABLE', 'final checkpoint cannot advance');
        }
        if (row.revision >= Number.MAX_SAFE_INTEGER) {
          throw failure('FK_I_REVISION_EXHAUSTED', 'revision range exceeded');
        }
        assertCheckpoint(next, namespace, runId, expectedRevision + 1, row.artifact_hash);
        immutableIdentity(current, next);
        if (current.userPause?.revision!==next.userPause?.revision || current.userPause?.resumed!==next.userPause?.resumed) {
          throw failure('FK_I_INVALID_TRANSITION','Run pause requires management authorization');
        }
        if (userPauseActive(current) && journal?.kind!=='receipt-accepted' && !TERMINAL.has(next.status)) {
          throw failure('FK_I_RUN_PAUSED','Run is fenced against execution transitions');
        }
        next.lastTransitionId=transitionId.startsWith('sha256:') ? transitionId : digest(['store-cas',transitionId]);
        const persisted=encodeCheckpoint(next);
        const bytes=boundedCheckpointBytes(persisted);
        const checkpoint=decodeCheckpoint(persisted);
        if (!TERMINAL.has(next.status) && bytes.byteLength > MAX_ACTIVE_CHECKPOINT_BYTES) {
          throw failure('FK_I_CHECKPOINT_CAPACITY', 'nonterminal Checkpoint reserve exhausted');
        }
        const checkpointHash = sha256Bytes(bytes);
        const last = latest.get(namespace, runId);
        if (!last) throw failure('FK_I_STORE_CORRUPT', 'missing journal head');
        const updated = updateRun.run(next.revision, bytes.toString('utf8'), checkpointHash,
          namespace, runId, expectedRevision);
        if (updated.changes !== 1) throw failure('FK_I_CAS_CONFLICT', 'revision changed during transaction');
        const entryHash = appendJournal(runId, next.revision, transitionId, checkpointHash,
          last.entry_hash, journal);
        if (current.phase!=='enter' || current.blockId!==checkpoint.blockId) saveForkPoint(checkpoint,bytes);
        if (journal?.kind === 'receipt-accepted') {
          if (runDeadlineExpired(current)) throw failure('FK_I_RUN_DEADLINE','Run deadline expired before acceptance');
          const laneReceipt=next.parallel?.receipt;
          const accepted=next.receivedSubmission??laneReceipt;
          const candidate=next.candidate??laneReceipt;
          const pending=publishedInteractivePending(current).find(task=>task.requestId===journal.requestId);
          if (pending?.preparedTask?.task.execution.deadlineMs<=Date.now()) {
            throw failure('FK_I_RUN_DEADLINE','Task deadline expired before acceptance');
          }
          if (current.status!=='waiting' || accepted?.acceptedRevision!==next.revision
            || candidate?.requestId!==journal.requestId
            || candidate?.nodeId!==journal.nodeId || candidate?.attempt!==journal.attempt
            || accepted?.canonicalDigest!==journal.digest || accepted.kind!==pending?.kind
            || pending?.nodeId!==journal.nodeId || pending.attempt!==journal.attempt
            || next.receiptCount!==current.receiptCount+1) {
            throw failure('FK_I_INVALID_RECEIPT', 'receipt transition does not match the Pending');
          }
          if (journal.operationSafety!==undefined) {
            const effects=pendingOperationEffects.all(namespace,runId,pending.requestId);
            const safe=journal.operationSafety==='unclaimed'?effects.length===0
              :journal.operationSafety==='settled'?effects.every(item=>item.effect!==null)
              :journal.operationSafety==='no-effect'&&effects.every(item=>item.effect==='no-effect');
            if (!safe) throw failure('FK_I_OPERATION_CHANGED','Pending operations changed before receipt acceptance');
          }
          if(journal.stepKind==='human'&&journal.humanProof) {
            businessArtifacts.commitReview(runId,journal.requestId,journal.humanProof,next.revision);
          }
          putReceiptIndex(runId, {
            requestId:journal.requestId,nodeId:journal.nodeId,attempt:journal.attempt,
            digest:journal.digest,acceptedRevision:next.revision,
          },entryHash);
        } else if (next.receiptCount!==current.receiptCount || (current.status==='waiting' && next.phase==='validate')) {
          throw failure('FK_I_INVALID_RECEIPT','receipt acceptance requires the durable index entry');
        }
        return {committed:true,checkpoint};
      });
    },

    listForkPoints(runId,nodeId,before) {
      return transaction('read',()=>{
        const head=decodeRow(read.get(namespace,runId));
        if (!head || !TERMINAL.has(head.status) || unsettledWrites.get(namespace,runId,Number(head.status==='cancelled'))) {
          return {points:[],next:null};
        }
        const rows=forkSelections.all({ns:namespace,id:runId,node:nodeId,before});
        const page=rows.slice(0,50);
        return {points:page.map(row=>describeForkPoint(runId,row.revision)).filter(Boolean),
          next:rows.length>50?page.at(-1).revision:null};
      });
    },
    readForkPoint(runId,revision) {return transaction('read',()=>readForkPoint(runId,revision));},

    /** Immutable, namespaced accepted-receipt lookup without growing CP. */
    getReceipt(runId, requestId) {
      identifier(runId, 'runId');
      identifier(requestId, 'requestId');
      return transaction('read', () => {
        const run = read.get(namespace, runId);
        if (!run) return null;
        decodeRow(run);
        const record = readReceipt.get(namespace, runId, requestId);
        const indexed = record ? {
          requestId:record.request_id,nodeId:record.node_id,attempt:record.attempt,
          digest:record.digest,acceptedRevision:record.accepted_revision,
          entryHash:record.entry_hash,
        } : null;
        if (indexed) {
          receiptProof(runId, indexed);
          return {
            requestId:indexed.requestId,nodeId:indexed.nodeId,attempt:indexed.attempt,
            digest:indexed.digest,acceptedRevision:indexed.acceptedRevision,
          };
        }
        return null;
      });
    },

    /** Indexed read used by the async Store facade. Old records keep their original IDs. */
    readJournalRecord(runId, {transitionId,revision}) {
      identifier(runId, 'runId');
      if (transitionId!==undefined) identifier(transitionId,'transitionId');
      return transaction('read',()=>{
        const cp=decodeRow(read.get(namespace,runId));
        if (!cp) return null;
        const row=transitionId===undefined ? journalAtRevision.get(namespace,runId,revision)
          : journalById.get(namespace,runId,transitionId);
        if (!row) return null;
        const entry=JSON.parse(row.entry_json);
        if (journalDigest(namespace,runId,row.revision,row.transition_id,row.previous_hash,row.checkpoint_hash,entry)
          !==row.entry_hash) throw failure('FK_I_STORE_CORRUPT','invalid journal record');
        return {revision:row.revision,transitionId:row.transition_id,entry};
      });
    },

    listJournalPage(runId,{afterRevision,limit}) {
      identifier(runId,'runId');
      if (!Number.isSafeInteger(afterRevision)||afterRevision< -1 || !Number.isSafeInteger(limit)||limit<1||limit>100) {
        throw failure('FK_I_INVALID_TRANSITION','invalid journal page');
      }
      return transaction('read',()=>{
        const head=read.get(namespace,runId);
        if (!head) return null;
        decodeRow(head);
        if (afterRevision>head.revision) throw failure('FK_I_INVALID_TRANSITION','cursor exceeds Run revision');
        const records=[];
        const anchor=afterRevision<0?null:journalAtRevision.get(namespace,runId,afterRevision);
        if (afterRevision>=0&&!anchor) throw failure('FK_I_STORE_CORRUPT','missing journal cursor');
        let previousHash=anchor?.entry_hash??null;
        for (let revision=afterRevision+1;revision<=Math.min(head.revision,afterRevision+limit);revision++) {
          const row=journalAtRevision.get(namespace,runId,revision);
          if (!row) throw failure('FK_I_STORE_CORRUPT','missing journal revision');
          const entry=JSON.parse(row.entry_json);
          if (row.previous_hash!==previousHash || row.entry_hash!==journalDigest(namespace,runId,revision,
            row.transition_id,row.previous_hash,row.checkpoint_hash,entry) || revision===head.revision&&row.checkpoint_hash!==head.checkpoint_hash) {
            throw failure('FK_I_STORE_CORRUPT','invalid journal page');
          }
          records.push({revision,transitionId:row.transition_id,entry});
          previousHash=row.entry_hash;
        }
        return {records,headRevision:head.revision};
      });
    },

    /** Audit chain is verified on each read, independently of a live Coordinator. */
    listJournal(runId) {
      identifier(runId, 'runId');
      return transaction('read', () => {
        const row = read.get(namespace, runId);
        if (!row) return [];
        decodeRow(row);
        const result = [];
        let previousHash = null;
        let revision = 0;
        for (const entry of allEntries.all(namespace, runId)) {
          const detail = decodeCanonical(entry.entry_json, sha256Bytes(Buffer.from(entry.entry_json, 'utf8')), MAX_JOURNAL_BYTES);
          if (entry.revision !== revision++ || entry.previous_hash !== previousHash
            || entry.entry_hash !== journalDigest(namespace, runId, entry.revision,
              entry.transition_id, previousHash, entry.checkpoint_hash, detail)) {
            throw failure('FK_I_STORE_CORRUPT', 'invalid journal hash chain');
          }
          result.push({
            revision:entry.revision, transitionId:entry.transition_id,
            previousHash, entryHash:entry.entry_hash,
            checkpointHash:entry.checkpoint_hash, entry:detail,
          });
          previousHash = entry.entry_hash;
        }
        if (result.length !== row.revision + 1
          || result.at(-1)?.checkpointHash !== row.checkpoint_hash) {
          throw failure('FK_I_STORE_CORRUPT', 'journal is missing committed revisions');
        }
        return result;
      });
    },
  });
}
