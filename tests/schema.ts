/** The support tables, as the migrations create them, for PGlite. */
export const SCHEMA = `
  CREATE TABLE support_tickets (
    agent_unread boolean NOT NULL DEFAULT true,
    assignee varchar(320), category varchar(40) NOT NULL DEFAULT 'problem',
    close_reason varchar(40), context jsonb NOT NULL DEFAULT '{}',
    created_at timestamp NOT NULL DEFAULT now(),
    error_fingerprint varchar(128), first_response_at timestamp,
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    number bigserial NOT NULL,
    priority varchar(16) NOT NULL DEFAULT 'normal', replay_id varchar(64),
    requester_email varchar(320) NOT NULL, requester_id varchar(128),
    requester_name varchar(255),
    requester_unread boolean NOT NULL DEFAULT false, resolved_at timestamp,
    source varchar(40) NOT NULL DEFAULT 'web',
    status varchar(16) NOT NULL DEFAULT 'open', subject varchar(255) NOT NULL,
    submission_id varchar(64), trace_id varchar(64),
    updated_at timestamp NOT NULL DEFAULT now(),
    about_id varchar(255), about_type varchar(40), deleted_at timestamp,
    diagnostic_note text, fix_commit varchar(120), fix_summary text,
    fixed_at timestamp, follow_up_notes text, internal_notes text,
    report jsonb, retest varchar(10), verified_at timestamp,
    verified_by varchar(320)
  );
  CREATE UNIQUE INDEX support_tickets_submission_idx
    ON support_tickets (requester_email, submission_id);
  CREATE TABLE support_messages (
    author_id varchar(320), author_kind varchar(16) NOT NULL,
    author_name varchar(255), body text NOT NULL,
    created_at timestamp NOT NULL DEFAULT now(),
    id bigserial PRIMARY KEY, internal boolean NOT NULL DEFAULT false,
    ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    edited_at timestamp, kind varchar(16) NOT NULL DEFAULT 'reply', meta jsonb
  );
  CREATE TABLE support_events (
    actor varchar(320), at timestamp NOT NULL DEFAULT now(),
    from_value varchar(320), id bigserial PRIMARY KEY,
    kind varchar(20) NOT NULL, note text,
    ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    to_value varchar(320)
  );
  CREATE TABLE support_attachments (
    created_at timestamp NOT NULL DEFAULT now(),
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind varchar(16) NOT NULL, name varchar(255),
    purpose varchar(8) NOT NULL DEFAULT 'report', size_bytes integer,
    ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    uploaded_by varchar(320), url text NOT NULL
  );
  CREATE TABLE support_diagnostics (
    bundle jsonb NOT NULL, capture_id varchar(128) NOT NULL,
    created_at timestamp NOT NULL DEFAULT now(), expires_at timestamp NOT NULL,
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    size_bytes integer NOT NULL DEFAULT 0,
    ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX support_diagnostics_capture_idx
    ON support_diagnostics (ticket_id, capture_id);
  CREATE TABLE support_recipients (
    created_at timestamp NOT NULL DEFAULT now(), email varchar(320) NOT NULL,
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope varchar(40) NOT NULL DEFAULT 'all'
  );
  CREATE UNIQUE INDEX support_recipients_email_idx ON support_recipients (email);
`;
