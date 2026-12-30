-- ENERGDIVE local-development bootstrap (DRAFT)
--
-- Purpose: provide the minimum current-schema foundation for isolated local
-- newsletter, signup, database-backed OTP verification, and onboarding tests.
-- This file contains no production/staging connection information, no copied
-- records, no destructive statements, and no external-service configuration.
--
-- Intended target: a brand-new, isolated local PostgreSQL database only.
-- Do not run this against a shared, staging, or production database.
--
-- Source authority:
--   - app/api/subscribe/route.ts
--   - app/api/auth/signup/route.ts
--   - app/api/auth/verify-otp/route.ts
--   - app/api/onboarding/submit/route.ts
--   - lib/queries/users.ts, lib/otp.ts, lib/consent-logger.ts,
--     lib/system-logger.ts
--   - migrations/004, 005, 007, 009-011, 013-015, 020, 021, and 025
--
-- This is deliberately not a replacement for the full production schema.
-- It excludes unrelated features, reporting tables, and production data.

BEGIN;

-- Core user record. Integer IDs match the active application queries and
-- migrations. clerk_id is nullable because OTP-first routes can create a user
-- before Clerk-backed onboarding occurs.
CREATE TABLE IF NOT EXISTS users (
    id                        SERIAL PRIMARY KEY,
    clerk_id                  VARCHAR(255) UNIQUE,
    email                     VARCHAR(255) NOT NULL UNIQUE,
    first_name                VARCHAR(255),
    last_name                 VARCHAR(255),
    salutation                VARCHAR(20),
    phone                     VARCHAR(50),
    organization              VARCHAR(255),
    job_title                 VARCHAR(255),
    country                   VARCHAR(255),
    state                     VARCHAR(255),

    source                    VARCHAR(50) DEFAULT 'website',
    verification_status       VARCHAR(30) DEFAULT 'pending_verification',
    email_verified            BOOLEAN DEFAULT false,
    phone_verified            BOOLEAN DEFAULT false,
    registration_method       VARCHAR(10),
    onboarding_completed      BOOLEAN NOT NULL DEFAULT false,

    preferred_frequency       VARCHAR(20) DEFAULT 'daily',
    preferred_formats         TEXT[] NOT NULL DEFAULT '{}',
    content_digest_opted_out  BOOLEAN DEFAULT false,
    last_content_digest_sent_at TIMESTAMPTZ,

    membership_id             VARCHAR(30) UNIQUE,
    membership_seq            INTEGER,
    duplicate_created         BOOLEAN DEFAULT false,

    crm_lead_id               VARCHAR(100),
    crm_duplicate_lead_id     VARCHAR(100),
    crm_duplicate_id          VARCHAR(100),
    brevo_contact_id          VARCHAR(100),
    brevo_synced_at           TIMESTAMPTZ,
    crm_synced_at             TIMESTAMPTZ,
    sync_status               VARCHAR(30) DEFAULT 'pending',

    magic_token               TEXT,
    magic_token_expires_at    TIMESTAMPTZ,

    consent_version           VARCHAR(50),
    consent_timestamp         TIMESTAMPTZ,
    ip_address_at_consent     VARCHAR(45),
    data_source               VARCHAR(50),

    -- UTM fields are written non-fatally by onboarding when supplied.
    utm_source                TEXT,
    utm_medium                TEXT,
    utm_campaign              TEXT,
    utm_term                  TEXT,
    utm_content               TEXT,

    -- Retained because current profile queries select this field.
    has_submitted_abstract    BOOLEAN NOT NULL DEFAULT false,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email_lower
    ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_magic_token
    ON users (magic_token) WHERE magic_token IS NOT NULL;

-- Taxonomy used by onboarding and by the verified-user snapshot. The active
-- code refers to the singular table name "industry", not "industries".
CREATE TABLE IF NOT EXISTS industry (
    id          SERIAL PRIMARY KEY,
    name        VARCHAR(255) NOT NULL UNIQUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sub_industries (
    id          SERIAL PRIMARY KEY,
    industry_id INTEGER NOT NULL REFERENCES industry(id) ON DELETE CASCADE,
    name        VARCHAR(255) NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (industry_id, name)
);

CREATE INDEX IF NOT EXISTS idx_sub_industries_industry
    ON sub_industries (industry_id);

CREATE TABLE IF NOT EXISTS communities (
    id          SERIAL PRIMARY KEY,
    name        VARCHAR(255) NOT NULL UNIQUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sub_communities (
    id           SERIAL PRIMARY KEY,
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    name         VARCHAR(255) NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (community_id, name)
);

CREATE INDEX IF NOT EXISTS idx_sub_communities_community
    ON sub_communities (community_id);

-- User-to-taxonomy mappings are replaced atomically by onboarding.
CREATE TABLE IF NOT EXISTS user_industries (
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    industry_id     INTEGER NOT NULL REFERENCES industry(id) ON DELETE RESTRICT,
    sub_industry_id INTEGER NOT NULL REFERENCES sub_industries(id) ON DELETE RESTRICT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, industry_id, sub_industry_id)
);

CREATE INDEX IF NOT EXISTS idx_user_industries_user
    ON user_industries (user_id);

CREATE TABLE IF NOT EXISTS user_communities (
    user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    community_id     INTEGER NOT NULL REFERENCES communities(id) ON DELETE RESTRICT,
    sub_community_id INTEGER NOT NULL REFERENCES sub_communities(id) ON DELETE RESTRICT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, community_id, sub_community_id)
);

CREATE INDEX IF NOT EXISTS idx_user_communities_user
    ON user_communities (user_id);

-- Pending registration state. The unique email constraint is required by the
-- signup/magic-link upserts. Extra fields below are read by the active OTP
-- verification flow and are intentionally nullable until supplied.
CREATE TABLE IF NOT EXISTS pending_verifications (
    id                        SERIAL PRIMARY KEY,
    email                     VARCHAR(255) NOT NULL UNIQUE,
    name                      VARCHAR(255),
    phone                     VARCHAR(50),
    company                   VARCHAR(255),
    source                    VARCHAR(50) NOT NULL DEFAULT 'zoho_form',
    verification_status       VARCHAR(30) NOT NULL DEFAULT 'pending',
    crm_lead_id               VARCHAR(100),

    magic_token               VARCHAR(512),
    magic_token_hash          VARCHAR(128),
    magic_token_expires_at    TIMESTAMPTZ,
    token_used                BOOLEAN NOT NULL DEFAULT false,
    otp_verified              BOOLEAN NOT NULL DEFAULT false,
    otp_attempts              INTEGER NOT NULL DEFAULT 0,
    verified_at               TIMESTAMPTZ,
    user_id                   INTEGER REFERENCES users(id) ON DELETE SET NULL,

    communities               JSONB,
    sub_communities           JSONB,
    job_title                 VARCHAR(255),
    industry                  VARCHAR(255),
    community_portal          TEXT,
    city                      VARCHAR(255),
    country                   VARCHAR(255),
    sync_status               VARCHAR(30) DEFAULT 'pending',

    consent_version           VARCHAR(50),
    consent_timestamp         TIMESTAMPTZ,
    ip_address                VARCHAR(45),
    campaign_id               VARCHAR(255),

    -- Read non-fatally by the verified OTP route when present.
    utm_source                TEXT,
    utm_medium                TEXT,
    utm_campaign              TEXT,
    utm_term                  TEXT,
    utm_content               TEXT,

    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pending_verifications_magic_token
    ON pending_verifications (magic_token);
CREATE INDEX IF NOT EXISTS idx_pending_verifications_magic_token_hash
    ON pending_verifications (magic_token_hash);
CREATE INDEX IF NOT EXISTS idx_pending_verifications_status
    ON pending_verifications (verification_status);

-- Database-backed OTP implementation used by /api/auth/verify-otp.
CREATE TABLE IF NOT EXISTS otp_codes (
    id          SERIAL PRIMARY KEY,
    email       VARCHAR(255) NOT NULL,
    otp         VARCHAR(10) NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    used        BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_otp_codes_email ON otp_codes (email);
CREATE INDEX IF NOT EXISTS idx_otp_codes_expires ON otp_codes (expires_at);

-- Non-fatal application audit/event logging invoked after OTP verification.
CREATE TABLE IF NOT EXISTS system_logs (
    id          SERIAL PRIMARY KEY,
    event_type  VARCHAR(50) NOT NULL,
    email       VARCHAR(255),
    detail      TEXT,
    metadata    JSONB,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_system_logs_event ON system_logs (event_type);
CREATE INDEX IF NOT EXISTS idx_system_logs_email ON system_logs (email);
CREATE INDEX IF NOT EXISTS idx_system_logs_time ON system_logs (created_at);

-- Consent records written by verification/onboarding. This intentionally omits
-- unrelated DPA-tracking tables from migration 014.
CREATE TABLE IF NOT EXISTS consent_log (
    id                        SERIAL PRIMARY KEY,
    user_id                   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    email                     VARCHAR(255) NOT NULL,
    source                    VARCHAR(50) NOT NULL,
    consent_version           VARCHAR(50) NOT NULL,
    consent_text_snapshot     TEXT NOT NULL,
    opt_in_method             VARCHAR(50) NOT NULL,
    ip_address                VARCHAR(45),
    campaign_id               VARCHAR(255),
    third_party_agreement_ref VARCHAR(255),
    consent_purpose           VARCHAR(100) DEFAULT 'registration',
    metadata                  JSONB DEFAULT '{}',
    consent_timestamp         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_consent_log_email ON consent_log (email);
CREATE INDEX IF NOT EXISTS idx_consent_log_user_id ON consent_log (user_id);
CREATE INDEX IF NOT EXISTS idx_consent_log_source ON consent_log (source);
CREATE INDEX IF NOT EXISTS idx_consent_log_timestamp ON consent_log (consent_timestamp);
CREATE INDEX IF NOT EXISTS idx_consent_log_version ON consent_log (consent_version);

-- Membership IDs are generated by the current migration-009 convention. The
-- application also has a fallback assignment path for first-insert users.
CREATE SEQUENCE IF NOT EXISTS membership_id_seq START WITH 153;

-- Do not replace an existing function or trigger. This condition is primarily
-- for safe re-runs against the same isolated local database.
DO $bootstrap$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'assign_membership_id_on_verify'
          AND p.pronargs = 0
          AND pg_get_function_identity_arguments(p.oid) = ''
    ) THEN
        EXECUTE $function$
            CREATE FUNCTION public.assign_membership_id_on_verify()
            RETURNS TRIGGER AS $trigger$
            BEGIN
                IF NEW.verification_status = 'verified'
                   AND OLD.verification_status IS DISTINCT FROM 'verified'
                   AND NEW.membership_id IS NULL THEN
                    NEW.membership_seq := nextval('membership_id_seq');
                    NEW.membership_id := 'ENCL-STN-' || NEW.membership_seq::TEXT;
                END IF;
                RETURN NEW;
            END;
            $trigger$ LANGUAGE plpgsql
        $function$;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger
        WHERE tgname = 'trg_assign_membership_id'
          AND tgrelid = 'public.users'::regclass
          AND NOT tgisinternal
    ) THEN
        EXECUTE $trigger_sql$
            CREATE TRIGGER trg_assign_membership_id
                BEFORE UPDATE ON public.users
                FOR EACH ROW
                EXECUTE FUNCTION public.assign_membership_id_on_verify()
        $trigger_sql$;
    END IF;
END;
$bootstrap$;

-- Newsletter-only subscription source of truth. This includes all columns
-- created at runtime by the current /api/subscribe route.
CREATE TABLE IF NOT EXISTS subscribe_letterbox (
    id                        SERIAL PRIMARY KEY,
    email                     TEXT NOT NULL,
    "timestamp"               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    location                  TEXT,
    ip_address                TEXT,
    source                    TEXT NOT NULL DEFAULT 'subscribe_form',
    subscribed_from_url       TEXT,
    subscribed_from_title     TEXT,
    subscribed_from_page      TEXT,
    preferred_frequency       VARCHAR(20),
    content_digest_opted_out  BOOLEAN NOT NULL DEFAULT false,
    last_content_digest_sent_at TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscribe_letterbox_email
    ON subscribe_letterbox (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_subscribe_letterbox_timestamp
    ON subscribe_letterbox ("timestamp" DESC);

-- Synthetic local taxonomy only. These records are deliberately not copied
-- from any remote database and let onboarding tests reference valid IDs.
INSERT INTO industry (name)
VALUES ('Local Test Industry')
ON CONFLICT (name) DO NOTHING;

INSERT INTO sub_industries (industry_id, name)
SELECT id, 'Local Test Sub-industry'
FROM industry
WHERE name = 'Local Test Industry'
ON CONFLICT (industry_id, name) DO NOTHING;

INSERT INTO communities (name)
VALUES ('Local Test Community')
ON CONFLICT (name) DO NOTHING;

INSERT INTO sub_communities (community_id, name)
SELECT id, 'Local Test Sub-community'
FROM communities
WHERE name = 'Local Test Community'
ON CONFLICT (community_id, name) DO NOTHING;


-- Local dashboard download and saved-article badges.
-- Migration 017: Create user_downloads tracking table
CREATE TABLE IF NOT EXISTS user_downloads (
    id SERIAL PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    paper_slug VARCHAR(255) NOT NULL,
    paper_title TEXT NOT NULL,
    pdf_url TEXT NOT NULL,
    downloaded_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT unique_user_paper_download UNIQUE (user_id, paper_slug)
);

CREATE INDEX IF NOT EXISTS idx_user_downloads_user ON user_downloads(user_id, downloaded_at DESC);
ALTER TABLE user_downloads ADD COLUMN IF NOT EXISTS item_type TEXT NOT NULL DEFAULT 'paper';

CREATE TABLE IF NOT EXISTS saved_articles (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  url        TEXT NOT NULL,
  saved_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_articles_user_url
  ON saved_articles (user_id, url);

CREATE INDEX IF NOT EXISTS idx_saved_articles_user_saved_at
  ON saved_articles (user_id, saved_at DESC);

COMMIT;
