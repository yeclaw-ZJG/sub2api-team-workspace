-- All product-specific tables live under team_*. Only the install service can create objects.
CREATE TABLE team_core.instance(
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 schema_version integer NOT NULL DEFAULT 1, mode text NOT NULL, owner_name text NOT NULL,
 gateway_user bigint NOT NULL, owner_key bigint, default_group bigint NOT NULL, image_group bigint,
 start_date date NOT NULL DEFAULT current_date,
 source_column text NOT NULL, unit_rate numeric NOT NULL CHECK (unit_rate>0),
 joined_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE team_core.group_config(
 id bigint PRIMARY KEY, label text NOT NULL, description text NOT NULL, position integer NOT NULL,
 requires_grant boolean NOT NULL DEFAULT false
);
CREATE TABLE team_core.selfserve_key_families(
 api_key_id bigint PRIMARY KEY, root_api_key_id bigint NOT NULL, CHECK (api_key_id<>root_api_key_id)
);
CREATE INDEX family_owner ON team_core.selfserve_key_families(root_api_key_id);
CREATE TABLE team_core.service_labels(root bigint PRIMARY KEY, title text NOT NULL);
CREATE FUNCTION team_core.default_group_id() RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog
AS $$ SELECT default_group FROM team_core.instance WHERE singleton $$;
CREATE FUNCTION team_core.owner_key_id() RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog
AS $$ SELECT owner_key FROM team_core.instance WHERE singleton $$;
CREATE FUNCTION team_core.owner_login() RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog
AS $$ SELECT owner_name FROM team_core.instance WHERE singleton $$;
CREATE VIEW team_keys.available_groups AS
 SELECT g.id,g.name,config.label,config.description,config.position,NULL::bigint AS only_root,config.requires_grant
 FROM team_core.group_config config JOIN team_core.groups g ON g.id=config.id
 WHERE g.status='active' AND g.deleted_at IS NULL;
CREATE VIEW team_portal.shared_labels AS SELECT root,title FROM team_core.service_labels;
