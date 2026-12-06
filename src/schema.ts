import { caseRegistrySchema } from './case-registry.js';
import { lineAttachmentSchema } from './line-attachments.js';
import { lineGroupSchema } from './line-groups.js';

export const schema = `
  CREATE TABLE IF NOT EXISTS cases (
    caseId TEXT PRIMARY KEY, name TEXT NOT NULL, destination TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS case_access (
    actorId TEXT NOT NULL, caseId TEXT NOT NULL REFERENCES cases, PRIMARY KEY(actorId, caseId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sources (
    sourceId TEXT PRIMARY KEY, caseId TEXT NOT NULL REFERENCES cases, version INTEGER NOT NULL CHECK(version > 0),
    excerpt TEXT NOT NULL CHECK(length(excerpt) BETWEEN 1 AND 2000), active INTEGER NOT NULL CHECK(active IN (0,1))
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS require_new_source_version
  BEFORE UPDATE ON sources WHEN NEW.version < OLD.version OR
    ((NEW.excerpt <> OLD.excerpt OR NEW.caseId <> OLD.caseId) AND NEW.version = OLD.version)
  BEGIN SELECT RAISE(ABORT, 'source change requires a new version'); END;
  CREATE TABLE IF NOT EXISTS source_access (
    actorId TEXT NOT NULL, sourceId TEXT NOT NULL REFERENCES sources, PRIMARY KEY(actorId, sourceId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    eventId TEXT PRIMARY KEY, binding TEXT NOT NULL, denial TEXT, acceptedKey TEXT,
    CHECK(denial IS NULL OR acceptedKey IS NULL)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS proposals (
    proposalId TEXT PRIMARY KEY, eventId TEXT NOT NULL UNIQUE REFERENCES events,
    actorId TEXT NOT NULL, caseId TEXT NOT NULL REFERENCES cases, sourceId TEXT NOT NULL REFERENCES sources,
    sourceVersion INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision = 1),
    destination TEXT NOT NULL, reason TEXT NOT NULL, expiresAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS operations (
    operationKey TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK(state IN ('prepared','blocked','dispatching','succeeded','failed','unknown')),
    ownerPid INTEGER, receipt TEXT, detail TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS operation_approvals (
    proposalId TEXT PRIMARY KEY REFERENCES proposals, operationKey TEXT NOT NULL REFERENCES operations
  ) STRICT;
  CREATE INDEX IF NOT EXISTS approvals_for_operation ON operation_approvals(operationKey);
  CREATE TABLE IF NOT EXISTS proposal_rejections (
    proposalId TEXT PRIMARY KEY REFERENCES proposals,
    destination TEXT NOT NULL, providerId TEXT NOT NULL, userId TEXT NOT NULL,
    rejectedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS rejection_reason_scope ON proposal_rejections(destination,providerId,userId,expiresAt);
  CREATE TABLE IF NOT EXISTS proposal_rejection_reasons (
    eventId TEXT PRIMARY KEY, proposalId TEXT NOT NULL REFERENCES proposal_rejections,
    reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000), decision TEXT
      CHECK(decision IN ('clarify','reselect','replace','close'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reasons_for_proposal ON proposal_rejection_reasons(proposalId);
  CREATE TABLE IF NOT EXISTS line_attachment_replacements (
    reasonEventId TEXT PRIMARY KEY REFERENCES proposal_rejection_reasons(eventId),
    readyAt INTEGER NOT NULL,
    replacementSourceId TEXT UNIQUE REFERENCES line_attachments(sourceId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS clarifications (
    requestEventId TEXT PRIMARY KEY REFERENCES events, cause TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    selectionEventId TEXT UNIQUE REFERENCES events
  ) STRICT;
  ${lineAttachmentSchema}
  ${lineGroupSchema}
  ${caseRegistrySchema}
`;
