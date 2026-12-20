SET LOCAL check_function_bodies = false;

CREATE FUNCTION team_requests.apply(session_hash bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    employee team_requests.employees;
BEGIN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('team_requests.roster', 0));
    employee := team_requests.identity(session_hash);
    SELECT e.* INTO employee FROM team_requests.employees e WHERE e.name = employee.name FOR UPDATE;
    IF employee.api_key_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM team_core.api_keys k WHERE k.id = employee.api_key_id AND k.deleted_at IS NOT NULL
    ) THEN
        RAISE SQLSTATE 'KR410';
    END IF;
    IF cardinality(team_requests.matching_defaults(employee.name)) > 0 THEN
        RAISE SQLSTATE 'KR414';
    END IF;
    INSERT INTO team_requests.applications AS a (employee_name, kind)
    VALUES (employee.name, 'create')
    ON CONFLICT (employee_name) WHERE status = 'pending' DO UPDATE
        SET kind = 'create' WHERE a.kind <> 'create';
END;
$$;

CREATE FUNCTION team_requests.change_password(session_hash bytea, verified_hash text, replacement_hash text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    employee team_requests.employees;
BEGIN
    SELECT e.* INTO employee FROM team_requests.employees e
    WHERE e.name = (team_requests.identity(session_hash)).name FOR NO KEY UPDATE;
    IF employee.password_hash IS DISTINCT FROM verified_hash
        OR NOT EXISTS (SELECT 1 FROM team_requests.sessions s
                       WHERE s.token_hash = session_hash AND s.employee_name = employee.name AND s.expires_at > now()) THEN
        RAISE SQLSTATE 'KS401';
    END IF;
    UPDATE team_requests.employees e SET password_hash = replacement_hash WHERE e.name = employee.name;
    DELETE FROM team_requests.sessions s WHERE s.employee_name = employee.name;
END;
$$;

CREATE FUNCTION team_requests.close_session(session_hash bytea) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    DELETE FROM team_requests.sessions s WHERE s.token_hash = session_hash;
$$;

CREATE FUNCTION team_requests.copy_key(session_hash bytea, client_ip inet) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    employee team_requests.employees := team_requests.identity(session_hash);
    raw_key text;
BEGIN
    SELECT k.key INTO raw_key
    FROM team_core.api_keys k
    JOIN team_core.users u ON u.id = k.user_id
    WHERE k.id = employee.api_key_id AND team_keys.usable_key(k, client_ip)
      AND u.status = 'active' AND u.deleted_at IS NULL;
    IF NOT FOUND THEN
        RAISE SQLSTATE 'KR404';
    END IF;
    RETURN raw_key;
END;
$$;

CREATE TABLE team_requests.employees (
    name text NOT NULL,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    is_admin boolean DEFAULT false NOT NULL,
    api_key_id bigint
);

CREATE FUNCTION team_requests.identity(session_hash bytea) RETURNS team_requests.employees
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    employee team_requests.employees;
BEGIN
    SELECT e.* INTO employee
    FROM team_requests.sessions s
    JOIN team_requests.employees e ON e.name = s.employee_name
    WHERE s.token_hash = session_hash AND s.expires_at > now();
    IF NOT FOUND THEN
        RAISE SQLSTATE 'KS401';
    END IF;
    RETURN employee;
END;
$$;

CREATE FUNCTION team_requests.matching_defaults(employee text) RETURNS bigint[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT COALESCE(array_agg(d.api_key_id), '{}'::bigint[])
    FROM team_keys.default_keys d
    JOIN team_core.api_keys k ON k.id = d.api_key_id
    WHERE k.deleted_at IS NULL AND lower(btrim(k.name)) = employee;
$$;

CREATE FUNCTION team_requests.open_session(employee text, verified_hash text, session_hash bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('team_requests.roster', 0));
    PERFORM 1 FROM team_requests.employees e
    WHERE e.name = employee AND e.password_hash = verified_hash FOR SHARE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    DELETE FROM team_requests.sessions s WHERE s.expires_at <= now();
    INSERT INTO team_requests.sessions (token_hash, employee_name, expires_at)
    VALUES (session_hash, employee, now() + interval '7 days');
    RETURN true;
END;
$$;

CREATE FUNCTION team_requests.password_for(employee text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT e.password_hash
    FROM team_requests.employees e
    WHERE e.name = employee;
$$;

CREATE FUNCTION team_requests.renew_session(session_hash bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    UPDATE team_requests.sessions s SET expires_at = now() + interval '7 days'
    WHERE s.token_hash = session_hash AND s.expires_at > now()
      AND isfinite(s.expires_at);
    RETURN FOUND;
END;
$$;

CREATE FUNCTION team_requests.session_password(session_hash bytea) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT e.password_hash FROM team_requests.identity(session_hash) e;
$$;

CREATE FUNCTION team_requests.state(session_hash bytea) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT jsonb_build_object(
        'name', e.display_name,
        'is_admin', e.is_admin,
        'key', CASE WHEN k.id IS NOT NULL AND k.deleted_at IS NULL THEN jsonb_build_object(
            'masked_key', 'sk-••••••••' || right(k.key, 4)
        ) END,
        'request', (
            SELECT jsonb_build_object('status', a.status, 'reason', a.reason, 'kind', a.kind)
            FROM team_requests.applications a WHERE a.employee_name = e.name
            ORDER BY a.id DESC LIMIT 1
        ),
        'can_reapply', k.deleted_at IS NOT NULL
            AND cardinality(team_requests.matching_defaults(e.name)) = 0,
        'matched_default', e.api_key_id IS NULL AND cardinality(team_requests.matching_defaults(e.name)) > 0
    )
    FROM team_requests.identity(session_hash) e
    LEFT JOIN team_core.api_keys k ON k.id = e.api_key_id;
$$;

CREATE FUNCTION team_keys.create_key(session_hash bytea, client_ip inet, selected_group bigint, new_secret text) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE
    me record;
    original team_core.api_keys%ROWTYPE;
    group_label text;
    new_id bigint;
BEGIN
    IF to_regclass('public.auth_cache_invalidation_outbox') IS NULL THEN
        RAISE EXCEPTION 'Sub2API auth cache outbox is unavailable';
    END IF;
    SELECT * INTO me FROM team_keys.session_identity(session_hash, client_ip);
    PERFORM pg_advisory_xact_lock(hashtextextended('key-self-service:' || me.root_id::text, 0));
    SELECT * INTO me FROM team_keys.session_identity(session_hash, client_ip);
    SELECT * INTO original FROM team_core.api_keys WHERE id = me.root_id FOR SHARE;
    -- A concurrent Sub2 suspension may have committed while we waited for the row.
    IF NOT FOUND OR team_keys.usable_key(original, client_ip) IS NOT TRUE THEN
        RAISE SQLSTATE 'KS401';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM team_keys.default_keys
                   WHERE api_key_id = me.root_id AND can_create_children FOR SHARE) THEN
        RAISE SQLSTATE 'KS406';
    END IF;
    SELECT label INTO group_label FROM team_keys.groups_for(me.root_id)
    WHERE id = selected_group;
    IF group_label IS NULL THEN
        RAISE SQLSTATE 'KS403';
    END IF;
    IF original.quota > 0 OR greatest(original.rate_limit_5h, original.rate_limit_1d, original.rate_limit_7d) > 0 THEN
        RAISE SQLSTATE 'KS412';
    END IF;
    IF (
        SELECT count(*)
        FROM team_core.selfserve_key_families f
        JOIN team_core.api_keys k ON k.id = f.api_key_id
        WHERE f.root_api_key_id = me.root_id AND k.deleted_at IS NULL
    ) >= 2 THEN
        RAISE SQLSTATE 'KS409';
    END IF;
    IF new_secret IS NULL OR new_secret !~ '^sk-[0-9a-f]{64}$' THEN
        RAISE SQLSTATE 'KS400';
    END IF;
    INSERT INTO team_core.api_keys (user_id, key, name, group_id, expires_at, ip_whitelist, ip_blacklist)
    VALUES (
        original.user_id, new_secret, left(original.name, 100 - char_length(group_label) - 1) || '-' || group_label,
        selected_group, original.expires_at, original.ip_whitelist, original.ip_blacklist
    )
    RETURNING id INTO new_id;
    INSERT INTO team_core.selfserve_key_families (api_key_id, root_api_key_id) VALUES (new_id, me.root_id);
    PERFORM public.enqueue_auth_cache_invalidation(new_secret);
    INSERT INTO team_keys.changes (root_id, actor_id, target_id, group_id, operation)
    VALUES (me.root_id, me.actor_id, new_id, selected_group, 'create');
    RETURN new_id;
END;
$_$;

CREATE FUNCTION team_keys.delete_key(session_hash bytea, client_ip inet, target_id bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
    me record;
    previous_group bigint;
BEGIN
    IF to_regclass('public.auth_cache_invalidation_outbox') IS NULL THEN
        RAISE EXCEPTION 'Sub2API auth cache outbox is unavailable';
    END IF;
    SELECT * INTO me FROM team_keys.session_identity(session_hash, client_ip);
    PERFORM pg_advisory_xact_lock(hashtextextended('key-self-service:' || me.root_id::text, 0));
    SELECT * INTO me FROM team_keys.session_identity(session_hash, client_ip);
    IF target_id = me.root_id THEN
        RAISE SQLSTATE 'KS405';
    END IF;

    -- Keep the row and its family association for historical usage. Replace
    -- the raw credential just as the native Sub2API key deletion does.
    UPDATE team_core.api_keys k
    SET key = '__deleted__' || k.id::text || '__' || gen_random_uuid()::text,
        deleted_at = now(),
        updated_at = now()
    FROM team_core.selfserve_key_families f, team_core.api_keys r
    WHERE f.api_key_id = target_id AND f.root_api_key_id = me.root_id
      AND k.id = f.api_key_id AND k.deleted_at IS NULL
      AND r.id = me.root_id AND k.user_id = r.user_id
    RETURNING k.group_id INTO previous_group;
    IF NOT FOUND THEN
        RAISE SQLSTATE 'KS404';
    END IF;

    -- The native trigger refreshes the original credential's gateway cache.
    DELETE FROM team_keys.sessions s WHERE s.actor_id = target_id;
    INSERT INTO team_keys.changes (root_id, actor_id, target_id, previous_group_id, operation)
    VALUES (me.root_id, me.actor_id, target_id, previous_group, 'delete');
    RETURN target_id = me.actor_id;
END;
$$;

CREATE FUNCTION team_keys.group_eligible(employee_root bigint, selected_group bigint) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT EXISTS (
        SELECT 1
        FROM team_core.api_keys k
        JOIN team_core.users u ON u.id = k.user_id AND u.deleted_at IS NULL AND u.status = 'active'
        JOIN team_core.groups g ON g.id = selected_group AND g.deleted_at IS NULL AND g.status = 'active'
        WHERE k.id = employee_root AND (
            (g.subscription_type = 'standard' AND (
                (NOT g.is_exclusive AND NOT u.restrict_public_groups) OR EXISTS (
                    SELECT 1 FROM team_core.user_allowed_groups a WHERE a.user_id = u.id AND a.group_id = g.id
                )
            )) OR (g.subscription_type = 'subscription' AND EXISTS (
                SELECT 1 FROM team_core.user_subscriptions s
                WHERE s.user_id = u.id AND s.group_id = g.id AND s.status = 'active'
                  AND s.deleted_at IS NULL AND s.expires_at > now()
            ))
        )
    );
$$;

CREATE FUNCTION team_keys.groups_for(employee_root bigint) RETURNS SETOF team_keys.available_groups
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT g.* FROM team_keys.available_groups g
 WHERE team_keys.group_eligible(employee_root,g.id) AND
 (NOT g.requires_grant OR EXISTS (SELECT FROM team_keys.group_grants a
 WHERE a.root_id=employee_root AND a.group_id=g.id)
 OR EXISTS (SELECT FROM team_portal.live_grants a WHERE a.root=employee_root AND a.group_id=g.id));
$$;

CREATE FUNCTION team_keys.guard_child_activation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    parent_id bigint;
BEGIN
    SELECT root_api_key_id INTO parent_id FROM team_core.selfserve_key_families WHERE api_key_id = NEW.id;
    IF FOUND THEN
        -- Do not wait on a parent transaction that may itself need this row.
        PERFORM 1 FROM team_core.api_keys r WHERE r.id = parent_id AND r.status = 'active'
            AND r.deleted_at IS NULL AND r.user_id = NEW.user_id FOR SHARE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Enable the default Key before enabling a child Key' USING ERRCODE = 'KS406';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION team_keys.guard_new_child() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    PERFORM 1 FROM team_core.api_keys r
    JOIN team_keys.default_keys d ON d.api_key_id = r.id
    JOIN team_core.api_keys c ON c.id = NEW.api_key_id AND c.user_id = r.user_id
    WHERE r.id = NEW.root_api_key_id AND r.status = 'active' AND r.deleted_at IS NULL
      AND d.can_create_children AND c.deleted_at IS NULL
      AND NOT EXISTS (SELECT FROM team_keys.default_keys WHERE api_key_id = c.id)
    FOR SHARE OF r, d;
    IF NOT FOUND THEN RAISE SQLSTATE 'KS406'; END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION team_keys.login(raw_key text, session_hash bytea, client_ip inet) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    current_id bigint;
BEGIN
    SELECT k.id INTO current_id
    FROM team_core.api_keys k
    JOIN team_core.users u ON u.id = k.user_id
    JOIN team_keys.default_keys d ON d.api_key_id = k.id
    WHERE k.key = raw_key
      AND team_keys.usable_key(k, client_ip)
      AND u.status = 'active' AND u.deleted_at IS NULL;
    IF current_id IS NULL THEN
        RETURN false;
    END IF;
    DELETE FROM team_keys.sessions WHERE expires_at <= now();
    INSERT INTO team_keys.sessions (token_hash, actor_id, actor_key_hash, expires_at)
    VALUES (session_hash, current_id, sha256(convert_to(raw_key, 'UTF8')), now() + interval '7 days');
    RETURN true;
END;
$$;

CREATE FUNCTION team_keys.logout(session_hash bytea) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    DELETE FROM team_keys.sessions WHERE token_hash = session_hash;
$$;

CREATE FUNCTION team_keys.reveal_key(session_hash bytea, client_ip inet, target_id bigint) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    me record;
    revealed text;
BEGIN
    SELECT * INTO me FROM team_keys.session_identity(session_hash, client_ip);
    SELECT k.key INTO revealed
    FROM team_core.api_keys k
    LEFT JOIN team_core.selfserve_key_families f ON f.api_key_id = k.id
    WHERE k.id = target_id
      AND COALESCE(f.root_api_key_id, k.id) = me.root_id
      AND team_keys.usable_key(k, client_ip);
    IF NOT FOUND THEN
        RAISE SQLSTATE 'KS404';
    END IF;
    RETURN revealed;
END;
$$;

CREATE FUNCTION team_keys.session_identity(session_hash bytea, client_ip inet) RETURNS TABLE(actor_id bigint, root_id bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    RETURN QUERY
    SELECT k.id, k.id
    FROM team_keys.sessions s
    JOIN team_core.api_keys k ON k.id = s.actor_id
    JOIN team_core.users u ON u.id = k.user_id
    JOIN team_keys.default_keys d ON d.api_key_id = k.id
    WHERE s.token_hash = session_hash AND s.expires_at > now()
      AND s.actor_key_hash = sha256(convert_to(k.key, 'UTF8'))
      AND team_keys.usable_key(k, client_ip)
      AND u.status = 'active' AND u.deleted_at IS NULL;
    IF NOT FOUND THEN
        RAISE SQLSTATE 'KS401';
    END IF;
END;
$$;

CREATE FUNCTION team_keys.switch_group(session_hash bytea, client_ip inet, target_id bigint, selected_group bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
    me record;
    previous_group bigint;
BEGIN
    IF to_regclass('public.auth_cache_invalidation_outbox') IS NULL THEN
        RAISE EXCEPTION 'Sub2API auth cache outbox is unavailable';
    END IF;
    SELECT * INTO me FROM team_keys.session_identity(session_hash, client_ip);
    PERFORM pg_advisory_xact_lock(hashtextextended('key-self-service:' || me.root_id::text, 0));
    SELECT * INTO me FROM team_keys.session_identity(session_hash, client_ip);
    IF NOT EXISTS (
        SELECT 1 FROM team_keys.groups_for(me.root_id) WHERE id = selected_group
    ) THEN
        RAISE SQLSTATE 'KS403';
    END IF;
    SELECT k.group_id INTO previous_group
    FROM team_core.api_keys k
    LEFT JOIN team_core.selfserve_key_families f ON f.api_key_id = k.id
    WHERE k.id = target_id AND COALESCE(f.root_api_key_id, k.id) = me.root_id
      AND team_keys.usable_key(k, client_ip)
    FOR UPDATE OF k;
    IF NOT FOUND THEN
        RAISE SQLSTATE 'KS404';
    END IF;
    IF previous_group IS NOT DISTINCT FROM selected_group THEN
        RETURN;
    END IF;
    -- Sub2API's own trigger enqueues invalidation in the same transaction.
    UPDATE team_core.api_keys SET group_id = selected_group, updated_at = now() WHERE id = target_id;
    INSERT INTO team_keys.changes (root_id, actor_id, target_id, previous_group_id, group_id, operation)
    VALUES (me.root_id, me.actor_id, target_id, previous_group, selected_group, 'switch');
END;
$$;

CREATE FUNCTION team_keys.sync_children() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
    IF TG_OP = 'DELETE' OR NEW.deleted_at IS NOT NULL THEN
        -- Deletion/reissue is not a temporary pause. Never revive old secrets.
        DELETE FROM team_keys.paused_children WHERE child_id = OLD.id OR root_id = OLD.id;
        UPDATE team_core.api_keys c SET status = 'inactive', updated_at = now()
        FROM team_core.selfserve_key_families f
        WHERE f.root_api_key_id = OLD.id AND f.api_key_id = c.id
          AND c.deleted_at IS NULL AND c.status = 'active';
    ELSIF NEW.status <> 'active' THEN
        WITH stopped AS (
            UPDATE team_core.api_keys c SET status = 'inactive', updated_at = now()
            FROM team_core.selfserve_key_families f
            WHERE f.root_api_key_id = NEW.id AND f.api_key_id = c.id
              AND c.deleted_at IS NULL AND c.status = 'active'
            RETURNING c.id
        )
        INSERT INTO team_keys.paused_children (child_id, root_id)
        SELECT id, NEW.id FROM stopped ON CONFLICT (child_id) DO NOTHING;
    ELSE
        WITH paused AS (
            DELETE FROM team_keys.paused_children WHERE root_id = NEW.id RETURNING child_id
        )
        UPDATE team_core.api_keys c SET status = 'active', updated_at = now()
        FROM paused p JOIN team_core.selfserve_key_families f ON f.api_key_id = p.child_id
        WHERE c.id = p.child_id AND f.root_api_key_id = NEW.id AND c.user_id = NEW.user_id
          AND c.status = 'inactive' AND c.deleted_at IS NULL AND OLD.deleted_at IS NULL
          AND (c.expires_at IS NULL OR c.expires_at > now())
          AND (c.quota <= 0 OR c.quota_used < c.quota);
    END IF;
    RETURN NULL;
END;
$$;

CREATE FUNCTION team_keys.usable_key(k team_core.api_keys, client_ip inet) RETURNS boolean
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    RETURN k.id IS NOT NULL AND k.status = 'active' AND k.deleted_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > now())
        AND (k.quota <= 0 OR k.quota_used < k.quota)
        AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(COALESCE(k.ip_blacklist, '[]')) AS ip
            WHERE client_ip <<= ip.value::inet
        )
        AND (
            COALESCE(k.ip_whitelist, '[]') = '[]'
            OR EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(k.ip_whitelist) AS ip
                WHERE client_ip <<= ip.value::inet
            )
        );
EXCEPTION WHEN data_exception THEN
    RETURN false;
END;
$$;

CREATE FUNCTION team_portal.allowed(r bigint) RETURNS SETOF team_keys.available_groups
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT * FROM team_keys.groups_for(r);
$$;

CREATE FUNCTION team_portal.change_role(ticket bytea, emp text, enable boolean, job text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE actor team_requests.employees; title text;
BEGIN
 PERFORM pg_advisory_xact_lock(802157015);
 actor:=team_requests.identity(ticket);
 IF NOT actor.is_admin THEN RAISE SQLSTATE 'KR401'; END IF;
 SELECT display_name INTO title FROM team_requests.employees WHERE name=emp AND NOT is_admin FOR SHARE;
 IF NOT FOUND THEN RAISE SQLSTATE 'KR419'; END IF;
 IF job NOT IN ('hr','leader') OR job IS NULL THEN RAISE SQLSTATE 'KS400'; END IF;
 IF enable THEN
    INSERT INTO team_portal.office_roles(employee,duty) VALUES(emp,job) ON CONFLICT DO NOTHING;
 ELSE DELETE FROM team_portal.office_roles WHERE employee=emp AND duty=job;
 END IF;
 IF NOT FOUND THEN RAISE SQLSTATE 'KR410'; END IF;
 INSERT INTO team_portal.audit(actor,action,detail) VALUES(actor.display_name,CASE WHEN enable THEN '指定' ELSE '撤销' END||CASE WHEN job='hr' THEN '人事' ELSE '管理员' END,title);
END $$;

CREATE FUNCTION team_portal.detach_group(r bigint, g bigint) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE target bigint; moved integer;
BEGIN
 PERFORM team_portal.lock_roots(ARRAY[r]);
 IF EXISTS (SELECT FROM team_keys.groups_for(r) WHERE id=g) THEN RETURN 0; END IF;
 IF NOT EXISTS(SELECT FROM team_keys.available_groups WHERE id=g AND requires_grant) THEN RETURN 0; END IF;
 SELECT id INTO target FROM team_keys.groups_for(r) WHERE NOT requires_grant ORDER BY position,id LIMIT 1;
 IF target IS NULL AND EXISTS (SELECT FROM team_core.api_keys k WHERE k.group_id=g AND k.deleted_at IS NULL AND (k.id=r OR k.id IN
   (SELECT api_key_id FROM team_core.selfserve_key_families WHERE root_api_key_id=r))) THEN RAISE SQLSTATE 'KR420'; END IF;
 UPDATE team_core.api_keys k SET group_id=target, updated_at=clock_timestamp()
 WHERE k.group_id=g AND k.deleted_at IS NULL AND (k.id=r OR k.id IN
   (SELECT api_key_id FROM team_core.selfserve_key_families WHERE root_api_key_id=r));
 GET DIAGNOSTICS moved=ROW_COUNT;
 RETURN moved;
END $$;

CREATE FUNCTION team_portal.eligible(r bigint, g bigint) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT team_keys.group_eligible(r,g);
$$;

CREATE FUNCTION team_portal.enforce() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE rec record; n integer:=0; target text;
BEGIN
 IF NOT EXISTS(SELECT FROM team_portal.progress WHERE refreshed>now()-interval '2 minutes') THEN RETURN 0; END IF;
 FOR rec IN SELECT s.root,s.name,s.status,b.owner,b.cap,b.spend,b.missing,h.root AS held
 FROM team_portal.staff s JOIN team_portal.balances b ON b.owner=coalesce(s.project::text,'u:'||s.root)
 LEFT JOIN team_portal.holds h ON h.root=s.root
 WHERE NOT s.deleted AND ((s.status='active' AND b.cap IS NOT NULL AND b.spend>=b.cap)
    OR h.root IS NOT NULL) ORDER BY s.root
 LOOP
  target:=NULL;
  IF rec.status='active' AND rec.spend>=rec.cap THEN target:='budget_paused';
  ELSIF rec.status='budget_paused' AND rec.held IS NOT NULL AND
        (rec.cap IS NULL OR (rec.missing=0 AND rec.spend<rec.cap)) THEN target:='active';
  ELSIF rec.status<>'budget_paused' THEN DELETE FROM team_portal.holds WHERE root=rec.root;
  END IF;
  IF target IS NULL THEN CONTINUE; END IF;
  PERFORM team_portal.lock_roots(ARRAY[rec.root]);
  UPDATE team_core.api_keys SET status=target,updated_at=clock_timestamp()
   WHERE id=rec.root AND deleted_at IS NULL AND status=rec.status
   AND (target='budget_paused' OR ((expires_at IS NULL OR expires_at>now()) AND (quota<=0 OR quota_used<quota)));
  IF NOT FOUND THEN CONTINUE; END IF;
  IF target='budget_paused' THEN
   INSERT INTO team_portal.holds(root,owner) VALUES(rec.root,rec.owner) ON CONFLICT(root) DO UPDATE SET owner=excluded.owner,since=now();
  ELSE DELETE FROM team_portal.holds WHERE root=rec.root; END IF;
  INSERT INTO team_portal.audit(actor,action,detail) VALUES ('系统',CASE WHEN target='active' THEN '预算恢复' ELSE '预算暂停' END,
    rec.name||' · 已用 ¥'||round(rec.spend,2));
  n:=n+1;
 END LOOP;
 RETURN n;
END $$;

CREATE FUNCTION team_portal.hr_options(ticket bytea) RETURNS TABLE(employee text, title text, assigned boolean, leader boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT e.name,e.display_name,h.employee IS NOT NULL,l.employee IS NOT NULL FROM team_requests.employees e
 LEFT JOIN team_portal.office_roles h ON h.employee=e.name AND h.duty='hr'
 LEFT JOIN team_portal.office_roles l ON l.employee=e.name AND l.duty='leader'
 WHERE (team_requests.identity(ticket)).is_admin AND NOT e.is_admin ORDER BY e.display_name;
$$;

CREATE FUNCTION team_portal.inbox(ticket bytea) RETURNS TABLE(id bigint, title text, state text, created_at timestamp with time zone, reviewed_at timestamp with time zone, reviewer text, reason text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT r.id,r.display_name,r.state,r.created_at,r.reviewed_at,CASE WHEN NOT (team_requests.identity(ticket)).is_admin AND r.reviewer IN (SELECT display_name FROM team_requests.employees WHERE is_admin) THEN '管理人员' ELSE r.reviewer END,r.reason FROM team_portal.registrations r
 WHERE (team_portal.is_leader(ticket) OR team_portal.may_review(ticket)) AND (r.state='pending' OR r.reviewed_at>=now()-interval '90 days')
 ORDER BY r.state='pending' DESC,r.id DESC;
$$;

CREATE FUNCTION team_portal.is_leader(ticket bytea) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT e.is_admin OR EXISTS(SELECT FROM team_portal.office_roles a WHERE a.employee=e.name AND a.duty='leader') FROM team_requests.identity(ticket) e;
$$;

CREATE FUNCTION team_portal.lock_roots(roots bigint[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE r bigint;
BEGIN
 FOR r IN SELECT DISTINCT a FROM unnest(roots) a ORDER BY 1 LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('key-self-service:'||r::text,0));
 END LOOP;
END $$;

CREATE FUNCTION team_portal.manage_group(ticket bytea, r bigint, g bigint, enabled boolean) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE actor bigint; n integer:=0;
BEGIN
 IF NOT team_portal.is_leader(ticket) OR (EXISTS(SELECT FROM team_portal.excluded_roots WHERE root=r) AND NOT (team_requests.identity(ticket)).is_admin) THEN RAISE SQLSTATE 'PC403'; END IF;
 SELECT root INTO actor FROM team_portal.who(ticket);
 IF actor IS NULL THEN RAISE SQLSTATE 'KR401'; END IF;
 PERFORM team_portal.lock_roots(ARRAY[r]);
 IF NOT EXISTS(SELECT FROM team_portal.staff WHERE root=r) OR
    NOT EXISTS(SELECT FROM team_keys.available_groups WHERE id=g AND requires_grant) THEN RAISE SQLSTATE 'KS400'; END IF;
 IF enabled THEN
   IF NOT team_keys.group_eligible(r,g) THEN RAISE SQLSTATE 'KR421'; END IF;
   INSERT INTO team_keys.group_grants(root_id,group_id) VALUES(r,g) ON CONFLICT DO NOTHING;
 ELSE
   DELETE FROM team_keys.group_grants WHERE root_id=r AND group_id=g;
   IF FOUND THEN n:=team_portal.detach_group(r,g); END IF;
 END IF;
 INSERT INTO team_keys.changes(root_id,actor_id,target_id,group_id,operation)
 VALUES(r,actor,r,g,CASE WHEN enabled THEN 'grant_group' ELSE 'revoke_group' END);
 RETURN n;
END $$;

CREATE FUNCTION team_portal.manual_child_pause() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
 DELETE FROM team_keys.paused_children WHERE child_id=NEW.id;
 RETURN NEW;
END $$;

CREATE FUNCTION team_portal.may_review(ticket bytea) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT e.is_admin OR EXISTS(SELECT FROM team_portal.office_roles h WHERE h.employee=e.name AND h.duty='hr') FROM team_requests.identity(ticket) e;
$$;

CREATE FUNCTION team_portal.members(ticket bytea) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE actor team_requests.employees; lead boolean;
BEGIN
 actor:=team_requests.identity(ticket);
 lead:=team_portal.is_leader(ticket);
 IF NOT (lead OR team_portal.may_review(ticket)) THEN RAISE SQLSTATE 'PC403'; END IF;
 RETURN jsonb_build_object('employees',coalesce((
  SELECT jsonb_agg(to_jsonb(m)||jsonb_build_object('removable',m.employee<>actor.name AND NOT m.admin AND
     (actor.is_admin OR NOT m.leader AND (lead OR NOT m.hr))) ORDER BY m.title)
    FROM team_portal.member_list m WHERE actor.is_admin OR NOT m.admin),'[]'::jsonb),
  'removed',coalesce((SELECT jsonb_agg(to_jsonb(z)) FROM (
   SELECT d.title,CASE WHEN NOT actor.is_admin AND d.actor IN (SELECT display_name FROM team_requests.employees WHERE is_admin)
    THEN '管理人员' ELSE d.actor END AS actor,d.removed_at,d.key_count
    FROM team_portal.departures d ORDER BY d.id DESC LIMIT 100) z),'[]'::jsonb));
END $$;

CREATE FUNCTION team_portal.my_call_key(ticket bytea, ip inet, chosen bigint) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE credential text;
BEGIN
 SELECT k.key INTO credential FROM team_portal.who(ticket) w
 JOIN team_core.api_keys r ON r.id=w.root JOIN team_core.users u ON u.id=r.user_id
 JOIN team_core.api_keys k ON k.user_id=u.id AND k.id=chosen
 LEFT JOIN team_core.selfserve_key_families f ON f.api_key_id=k.id
 WHERE coalesce(f.root_api_key_id,k.id)=w.root AND u.status='active' AND u.deleted_at IS NULL
 AND team_keys.usable_key(r,ip) AND team_keys.usable_key(k,ip);
 IF NOT FOUND THEN RAISE SQLSTATE 'KR404'; END IF;
 RETURN credential;
END $$;

CREATE FUNCTION team_portal.onboard(ticket bytea, entry bigint, approval boolean, commentary text, fresh text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE actor team_requests.employees; item team_portal.registrations; new_id bigint; owner_id bigint;
BEGIN
 PERFORM pg_advisory_xact_lock(802157015);
 PERFORM pg_advisory_xact_lock(802157014);
 actor:=team_requests.identity(ticket);
 IF NOT (team_portal.is_leader(ticket) OR EXISTS(SELECT FROM team_portal.office_roles WHERE employee=actor.name AND duty='hr')) THEN RAISE SQLSTATE 'KR401'; END IF;
 SELECT * INTO item FROM team_portal.registrations WHERE id=entry AND state='pending' FOR UPDATE;
 IF NOT FOUND THEN RAISE SQLSTATE 'KR410'; END IF;
 IF approval THEN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('team_requests.roster',0));
  IF fresh IS NULL OR fresh !~ '^sk-[0-9a-f]{64}$' THEN RAISE SQLSTATE 'KS400'; END IF;
  IF EXISTS(SELECT FROM team_requests.employees WHERE name=item.employee) THEN RAISE SQLSTATE 'KR409'; END IF;
  IF cardinality(team_requests.matching_defaults(item.employee))>0 THEN RAISE SQLSTATE 'KR414'; END IF;
  SELECT k.user_id INTO owner_id FROM team_core.api_keys k JOIN team_core.users u ON u.id=k.user_id
   WHERE k.id=team_core.owner_key_id() AND k.deleted_at IS NULL AND u.status='active' AND u.deleted_at IS NULL AND team_keys.group_eligible(k.id,team_core.default_group_id());
  IF NOT FOUND THEN RAISE SQLSTATE 'KR412'; END IF;
  INSERT INTO team_core.api_keys(user_id,key,name,group_id) VALUES(owner_id,fresh,item.display_name,team_core.default_group_id()) RETURNING id INTO new_id;
  INSERT INTO team_keys.default_keys(api_key_id,employee_name) VALUES(new_id,item.employee);
  INSERT INTO team_requests.employees(name,display_name,password_hash,api_key_id)
   VALUES(item.employee,item.display_name,item.password_hash,new_id)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE SQLSTATE 'KR409'; END IF;
  INSERT INTO team_requests.applications(employee_name,kind,status,reviewed_at,reviewed_by)
    VALUES(item.employee,'create','approved',clock_timestamp(),actor.name);
  PERFORM public.enqueue_auth_cache_invalidation(fresh);
  UPDATE team_portal.settings SET revision=revision+1;
  PERFORM team_portal.enforce();
 END IF;
 UPDATE team_portal.registrations SET state=CASE WHEN approval THEN 'approved' ELSE 'rejected' END,
  password_hash=CASE WHEN approval THEN NULL ELSE password_hash END,
  reviewed_at=clock_timestamp(),reviewer=actor.display_name,reason=CASE WHEN approval THEN '' ELSE left(commentary,300) END
  WHERE id=entry;
 INSERT INTO team_portal.audit(actor,action,detail) VALUES(actor.display_name,
   CASE WHEN approval THEN '通过账号注册' ELSE '拒绝账号注册' END,item.display_name);
END $_$;

CREATE FUNCTION team_portal.own_action(ticket bytea, ip inet, op text, chosen bigint, g bigint, fresh text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE proof bytea:=sha256(convert_to(gen_random_uuid()::text,'UTF8')); answer text;
BEGIN
 IF NOT team_keys.login(team_requests.copy_key(ticket,ip),proof,ip) THEN RAISE SQLSTATE 'KR404'; END IF;
 CASE op
  WHEN 'create' THEN PERFORM team_keys.create_key(proof,ip,g,fresh);
  WHEN 'switch' THEN PERFORM team_keys.switch_group(proof,ip,chosen,g);
  WHEN 'delete' THEN PERFORM team_keys.delete_key(proof,ip,chosen);
  WHEN 'copy' THEN answer:=team_keys.reveal_key(proof,ip,chosen);
  ELSE RAISE SQLSTATE 'KS400';
 END CASE;
 PERFORM team_keys.logout(proof);
 RETURN answer;
END $$;

CREATE FUNCTION team_portal.pending_keys(session_hash bytea) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    employee team_requests.employees := team_requests.identity(session_hash);
BEGIN
    IF NOT team_portal.is_leader(session_hash) THEN
        RAISE SQLSTATE 'KR401';
    END IF;
    RETURN jsonb_build_object('requests', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
            'id', a.id, 'name', e.display_name, 'kind', a.kind, 'created_at', a.created_at,
            'is_reissue', k.deleted_at IS NOT NULL
        ) ORDER BY a.created_at, a.id)
        FROM team_requests.applications a JOIN team_requests.employees e ON e.name = a.employee_name
        LEFT JOIN team_core.api_keys k ON k.id = e.api_key_id
        WHERE (employee.is_admin OR NOT e.is_admin) AND a.status = 'pending' AND a.kind = 'create'
          AND (e.api_key_id IS NULL OR k.deleted_at IS NOT NULL)
          AND cardinality(team_requests.matching_defaults(e.name)) = 0
    ), '[]'::jsonb));
END;
$$;

CREATE FUNCTION team_portal.personal_keys(ticket bytea) RETURNS TABLE(id bigint, label text, group_id bigint, group_name text, primary_key boolean, status text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT k.id,k.name::text,k.group_id,g.label,k.id=w.root,k.status::text
 FROM team_portal.who(ticket) w JOIN team_core.api_keys k ON k.deleted_at IS NULL
 LEFT JOIN team_keys.available_groups g ON g.id=k.group_id
 LEFT JOIN team_core.selfserve_key_families f ON f.api_key_id=k.id
 WHERE coalesce(f.root_api_key_id,k.id)=w.root
 ORDER BY k.id<>w.root,k.id;
$$;

CREATE FUNCTION team_portal.registration_status(emp text) RETURNS TABLE(state text, password_hash text, reason text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT state,password_hash,reason FROM team_portal.registrations WHERE employee=emp AND password_hash IS NOT NULL ORDER BY id DESC LIMIT 1;
$$;

CREATE FUNCTION team_portal.remove_member(ticket bytea, emp text, revision text, confirmed text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE actor team_requests.employees; person team_requests.employees; entry team_portal.member_list;
 r bigint; n integer:=0; removed timestamptz; lead boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(802157015);
 PERFORM pg_advisory_xact_lock(802157014);
 PERFORM pg_advisory_xact_lock(hashtextextended('team_requests.roster',0));
 actor:=team_requests.identity(ticket);
 lead:=team_portal.is_leader(ticket);
 IF NOT (lead OR team_portal.may_review(ticket)) OR emp=actor.name THEN RAISE SQLSTATE 'PC403'; END IF;
 SELECT * INTO person FROM team_requests.employees WHERE name=emp AND NOT is_admin FOR UPDATE;
 IF NOT FOUND THEN RAISE SQLSTATE 'KR419'; END IF;
 r:=person.api_key_id;
 IF r IS NOT NULL THEN
  PERFORM team_portal.lock_roots(ARRAY[r]);
  PERFORM 1 FROM team_core.api_keys k WHERE k.id=r OR k.id IN
   (SELECT api_key_id FROM team_core.selfserve_key_families WHERE root_api_key_id=r) ORDER BY k.id FOR UPDATE;
 END IF;
 SELECT * INTO entry FROM team_portal.member_list WHERE employee=emp;
 IF NOT actor.is_admin AND (entry.leader OR entry.hr AND NOT lead) THEN RAISE SQLSTATE 'PC403'; END IF;
 IF entry.version IS DISTINCT FROM revision OR confirmed IS DISTINCT FROM person.display_name THEN RAISE SQLSTATE 'KR410'; END IF;
 removed:=clock_timestamp();
 IF r IS NOT NULL THEN
  IF EXISTS(SELECT FROM team_portal.excluded_roots WHERE root=r) THEN RAISE SQLSTATE 'PC403'; END IF;
  UPDATE team_portal.membership SET left_at=removed WHERE root=r AND left_at IS NULL;
  UPDATE team_portal.projects SET pm=NULL WHERE pm=r AND end_at IS NULL;
  UPDATE team_portal.requests SET state='closed',reviewer=actor.display_name,reviewed_at=removed,decision_note='申请人已离职'
    WHERE applicant=r AND state='pending';
  DELETE FROM team_portal.holds WHERE root=r;
  DELETE FROM team_keys.sessions WHERE actor_id=r;
  DELETE FROM team_keys.group_grants WHERE root_id=r;
  UPDATE team_core.api_keys k SET status='inactive',deleted_at=removed,updated_at=removed
    WHERE k.deleted_at IS NULL AND k.id IN (SELECT api_key_id FROM team_core.selfserve_key_families WHERE root_api_key_id=r);
  UPDATE team_core.api_keys SET status='inactive',deleted_at=removed,updated_at=removed WHERE id=r AND deleted_at IS NULL;
  DELETE FROM team_keys.paused_children WHERE root_id=r;
  UPDATE team_keys.default_keys SET employee_name='__retired__'||r,can_create_children=false WHERE api_key_id=r;
  n:=entry.active_keys;
 END IF;
 INSERT INTO team_portal.departures(root,title,actor,removed_at,key_count,old_applications)
    SELECT r,person.display_name,actor.display_name,removed,n,coalesce(jsonb_agg(to_jsonb(a)),'[]'::jsonb)
    FROM team_requests.applications a WHERE a.employee_name=emp;
 DELETE FROM team_requests.sessions WHERE employee_name=emp;
 DELETE FROM team_requests.applications WHERE employee_name=emp;
 UPDATE team_requests.applications SET reviewed_by=NULL WHERE reviewed_by=emp;
 UPDATE team_requests.roster SET active=false WHERE name=emp AND active;
 DELETE FROM team_requests.employees WHERE name=emp;
 UPDATE team_portal.registrations SET state='rejected',password_hash=NULL,reason='账号已移除',reviewer=actor.display_name,
   reviewed_at=removed WHERE employee=emp AND state='pending';
 INSERT INTO team_portal.audit(actor,action,detail) VALUES(actor.display_name,'移除成员',person.display_name||' · 已移除 '||n||' 把 Key');
 UPDATE team_portal.settings s SET revision=s.revision+1;
 RETURN n;
END $$;

CREATE FUNCTION team_portal.review_key(session_hash bytea, application_id bigint, decision text, rejection_reason text, new_secret text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE
    reviewer team_requests.employees;
    applicant team_requests.employees;
    application team_requests.applications;
    default_id bigint;
    gateway_user bigint;
BEGIN
    PERFORM pg_advisory_xact_lock(802157015);
    PERFORM pg_advisory_xact_lock(802157014);
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('team_requests.roster', 0));
    reviewer := team_requests.identity(session_hash);
    IF NOT team_portal.is_leader(session_hash) THEN
        RAISE SQLSTATE 'KR401';
    END IF;
    SELECT e.* INTO applicant FROM team_requests.employees e
    JOIN team_requests.applications a ON a.employee_name = e.name
    WHERE a.id = application_id AND (reviewer.is_admin OR NOT e.is_admin) FOR UPDATE OF e;
    IF NOT FOUND THEN
        RAISE SQLSTATE 'KR410';
    END IF;
    SELECT a.* INTO application FROM team_requests.applications a WHERE a.id = application_id;
    IF application.status IS DISTINCT FROM 'pending' OR application.kind IS DISTINCT FROM 'create' THEN
        RAISE SQLSTATE 'KR410';
    END IF;
    IF cardinality(team_requests.matching_defaults(applicant.name)) > 0 THEN
        RAISE SQLSTATE 'KR414';
    END IF;
    INSERT INTO team_portal.audit(actor,action,detail) VALUES(reviewer.display_name,CASE WHEN decision='reject' THEN '驳回默认 Key' ELSE '审批默认 Key' END,applicant.display_name);
    IF decision = 'reject' THEN
        UPDATE team_requests.applications SET status = 'rejected', reviewed_by = reviewer.name,
            reviewed_at = now(), reason = left(COALESCE(rejection_reason, ''), 500)
        WHERE id = application_id;
        RETURN;
    END IF;
    IF decision IS DISTINCT FROM 'approve' OR new_secret IS NULL OR new_secret !~ '^sk-[0-9a-f]{64}$' THEN
        RAISE SQLSTATE 'KS400';
    END IF;
    IF applicant.api_key_id IS NOT NULL THEN
        -- Rotate the deleted credential in place to retain usage and child Key ownership.
        PERFORM pg_advisory_xact_lock(hashtextextended('key-self-service:' || applicant.api_key_id::text, 0));
        UPDATE team_core.api_keys k
        SET key = new_secret, deleted_at = NULL, updated_at = now()
        FROM team_core.users u
        WHERE k.id = applicant.api_key_id AND k.deleted_at IS NOT NULL
          AND u.id = k.user_id AND u.deleted_at IS NULL AND u.status = 'active';
        IF NOT FOUND THEN
            RAISE SQLSTATE 'KR410';
        END IF;
        DELETE FROM team_keys.sessions s WHERE s.actor_id = applicant.api_key_id;
    ELSE
        IF NOT team_keys.group_eligible(team_core.owner_key_id(),team_core.default_group_id()) THEN
            RAISE SQLSTATE 'KR412';
        END IF;
        SELECT k.user_id INTO gateway_user FROM team_core.api_keys k
        JOIN team_core.users u ON u.id = k.user_id
        WHERE k.id = team_core.owner_key_id() AND u.deleted_at IS NULL AND u.status = 'active';
        IF NOT FOUND THEN
            RAISE SQLSTATE 'KR412';
        END IF;
        INSERT INTO team_core.api_keys (user_id, key, name, group_id)
        VALUES (gateway_user, new_secret, applicant.display_name, team_core.default_group_id())
        RETURNING id INTO default_id;
        INSERT INTO team_keys.default_keys (api_key_id, employee_name) VALUES (default_id, applicant.name);
        UPDATE team_requests.employees SET api_key_id = default_id WHERE name = applicant.name;
    END IF;
    PERFORM public.enqueue_auth_cache_invalidation(new_secret);
    UPDATE team_portal.settings SET revision=revision+1;
    PERFORM team_portal.enforce();
    UPDATE team_requests.applications SET status = 'approved', reviewed_by = reviewer.name, reviewed_at = now()
    WHERE id = application_id;
END;
$_$;

CREATE FUNCTION team_portal.submit_registration(emp text, disp text, credential text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('team-signup:'||emp,0));
 IF emp=team_core.owner_login() OR EXISTS (SELECT FROM team_requests.employees WHERE name=emp) THEN RAISE SQLSTATE 'KR409'; END IF;
 IF EXISTS (SELECT FROM team_portal.registrations WHERE employee=emp AND state='pending') THEN RAISE SQLSTATE 'PC409'; END IF;
 IF credential !~ '^[a-f0-9]{32}[$][a-f0-9]{64}$' OR length(emp) NOT BETWEEN 1 AND 60 THEN RAISE SQLSTATE 'KS400'; END IF;
 UPDATE team_portal.registrations SET password_hash=NULL WHERE employee=emp AND state='rejected' AND password_hash IS NOT NULL;
 INSERT INTO team_portal.registrations(employee,display_name,password_hash) VALUES(emp,disp,credential);
END $_$;

CREATE FUNCTION team_portal.who(ticket bytea) RETURNS TABLE(root bigint, name text, admin boolean)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
 SELECT api_key_id,display_name,is_admin FROM team_requests.identity(ticket);
$$;

CREATE TABLE team_requests.applications (
    id bigint NOT NULL,
    employee_name text NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reviewed_at timestamp with time zone,
    reviewed_by text,
    reason text DEFAULT ''::text NOT NULL,
    CONSTRAINT applications_kind_check CHECK ((kind = ANY (ARRAY['link'::text, 'create'::text]))),
    CONSTRAINT applications_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);

ALTER TABLE team_requests.applications ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME team_requests.applications_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE team_requests.roster (
    name text NOT NULL,
    display_name text NOT NULL,
    active boolean DEFAULT true NOT NULL
);

CREATE TABLE team_requests.sessions (
    token_hash bytea NOT NULL,
    employee_name text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE team_keys.changes (
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    root_id bigint NOT NULL,
    actor_id bigint NOT NULL,
    target_id bigint NOT NULL,
    previous_group_id bigint,
    group_id bigint,
    operation text DEFAULT 'key_change'::text NOT NULL
);

CREATE TABLE team_keys.default_keys (
    api_key_id bigint NOT NULL,
    employee_name text NOT NULL,
    can_create_children boolean DEFAULT true NOT NULL
);

CREATE TABLE team_keys.group_grants (
    root_id bigint NOT NULL,
    group_id bigint NOT NULL
);

CREATE TABLE team_keys.paused_children (
    child_id bigint NOT NULL,
    root_id bigint NOT NULL,
    paused_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE team_keys.sessions (
    token_hash bytea NOT NULL,
    actor_id bigint NOT NULL,
    actor_key_hash bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE team_portal.audit (
    id bigint NOT NULL,
    performed timestamp with time zone DEFAULT now(),
    actor text NOT NULL,
    action text NOT NULL,
    detail text NOT NULL
);

ALTER TABLE team_portal.audit ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME team_portal.audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE VIEW team_portal.balances AS
SELECT
    NULL::text AS owner,
    NULL::numeric(15,2) AS base,
    NULL::numeric AS extra,
    NULL::numeric AS cap,
    NULL::numeric AS spend,
    NULL::numeric AS missing;

CREATE TABLE team_portal.departures (
    id bigint NOT NULL,
    root bigint,
    title text NOT NULL,
    actor text NOT NULL,
    removed_at timestamp with time zone DEFAULT now() NOT NULL,
    key_count integer NOT NULL,
    old_applications jsonb NOT NULL
);

ALTER TABLE team_portal.departures ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME team_portal.departures_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE team_portal.private_roots (
    root bigint NOT NULL
);

CREATE VIEW team_portal.excluded_roots AS
 WITH protected AS (
         SELECT private_roots.root
           FROM team_portal.private_roots
        UNION
         SELECT employees.api_key_id
           FROM team_requests.employees
          WHERE (employees.is_admin AND (employees.api_key_id IS NOT NULL))
        )
 SELECT protected.root
   FROM protected
UNION
 SELECT f.api_key_id AS root
   FROM (team_core.selfserve_key_families f
     JOIN protected p ON ((f.root_api_key_id = p.root)));

CREATE TABLE team_portal.membership (
    id bigint NOT NULL,
    project uuid NOT NULL,
    root bigint NOT NULL,
    joined timestamp with time zone DEFAULT now() NOT NULL,
    left_at timestamp with time zone,
    CONSTRAINT membership_check CHECK (((left_at IS NULL) OR (left_at >= joined)))
);

CREATE VIEW team_portal.staff AS
 SELECT e.api_key_id AS root,
    e.display_name AS name,
    k.status,
    (k.deleted_at IS NOT NULL) AS deleted,
    k.group_id,
    g.label,
    m.project,
    d.can_create_children,
    ARRAY( SELECT a.group_id
           FROM (team_keys.group_grants a
             JOIN team_keys.available_groups v ON (((v.id = a.group_id) AND v.requires_grant)))
          WHERE (a.root_id = d.api_key_id)
          ORDER BY a.group_id) AS personal
   FROM ((((team_requests.employees e
     JOIN team_keys.default_keys d ON ((d.api_key_id = e.api_key_id)))
     JOIN team_core.api_keys k ON ((k.id = d.api_key_id)))
     LEFT JOIN team_keys.available_groups g ON ((k.group_id = g.id)))
     LEFT JOIN team_portal.membership m ON (((m.root = d.api_key_id) AND (m.left_at IS NULL))));

CREATE VIEW team_portal.history_people AS
 SELECT s.root,
    s.name,
    false AS departed
   FROM team_portal.staff s
UNION ALL
 SELECT d.root,
    d.title AS name,
    true AS departed
   FROM team_portal.departures d
  WHERE (d.root IS NOT NULL);

CREATE TABLE team_portal.holds (
    root bigint NOT NULL,
    owner text NOT NULL,
    since timestamp with time zone DEFAULT now()
);

CREATE TABLE team_portal.ledger (
    block bigint NOT NULL,
    day date NOT NULL,
    root bigint NOT NULL,
    project uuid,
    model text NOT NULL,
    cost numeric NOT NULL,
    tokens bigint NOT NULL,
    requests bigint NOT NULL,
    missing bigint NOT NULL,
    source text DEFAULT ''::text NOT NULL
);

CREATE TABLE team_portal.project_grants (
    project uuid NOT NULL,
    group_id bigint NOT NULL
);

CREATE TABLE team_portal.projects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    pm bigint,
    start_at timestamp with time zone DEFAULT now() NOT NULL,
    end_at timestamp with time zone,
    budget numeric(15,2),
    imported boolean DEFAULT false NOT NULL,
    CONSTRAINT projects_budget_check CHECK ((budget >= (0)::numeric)),
    CONSTRAINT projects_name_check CHECK (((length(name) >= 1) AND (length(name) <= 60)))
);

CREATE VIEW team_portal.live_grants AS
 SELECT m.root,
    a.group_id
   FROM ((team_portal.membership m
     JOIN team_portal.projects p ON (((p.id = m.project) AND (p.end_at IS NULL))))
     JOIN team_portal.project_grants a ON ((a.project = m.project)))
  WHERE (m.left_at IS NULL);

CREATE TABLE team_portal.office_roles (
    employee text NOT NULL,
    duty text NOT NULL,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT office_roles_duty_check CHECK ((duty = ANY (ARRAY['hr'::text, 'leader'::text])))
);

CREATE VIEW team_portal.member_list AS
 WITH people AS (
         SELECT e.name AS employee,
            e.display_name AS title,
            e.is_admin AS admin,
            (EXISTS ( SELECT
                   FROM team_portal.office_roles o
                  WHERE ((o.employee = e.name) AND (o.duty = 'leader'::text)))) AS leader,
            (EXISTS ( SELECT
                   FROM team_portal.office_roles o
                  WHERE ((o.employee = e.name) AND (o.duty = 'hr'::text)))) AS hr,
            p.name AS project,
            ARRAY( SELECT x.name
                   FROM team_portal.projects x
                  WHERE ((x.pm = e.api_key_id) AND (x.end_at IS NULL))
                  ORDER BY x.id) AS pm,
            ARRAY( SELECT k.id
                   FROM (team_core.api_keys k
                     LEFT JOIN team_core.selfserve_key_families f ON ((k.id = f.api_key_id)))
                  WHERE ((COALESCE(f.root_api_key_id, k.id) = e.api_key_id) AND (k.deleted_at IS NULL))
                  ORDER BY k.id) AS ids,
            (e.xmin)::text AS rev
           FROM ((team_requests.employees e
             LEFT JOIN team_portal.membership m ON (((e.api_key_id = m.root) AND (m.left_at IS NULL))))
             LEFT JOIN team_portal.projects p ON ((p.id = m.project)))
        )
 SELECT employee,
    title,
    admin,
    leader,
    hr,
    project,
    pm,
    cardinality(ids) AS active_keys,
    md5((to_jsonb(people.*))::text) AS version
   FROM people;

ALTER TABLE team_portal.membership ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME team_portal.membership_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE team_portal.model_acl (
    singleton boolean DEFAULT true NOT NULL,
    revision bigint NOT NULL,
    policy jsonb NOT NULL,
    modified_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT model_acl_policy_check CHECK (((jsonb_typeof(policy) = 'object'::text) AND (policy ?& ARRAY['defaults'::text, 'scopes'::text, 'unknown'::text]) AND (jsonb_typeof((policy -> 'defaults'::text)) = 'object'::text) AND (jsonb_typeof((policy -> 'scopes'::text)) = 'object'::text) AND ((policy ->> 'unknown'::text) = ANY (ARRAY['open'::text, 'grant'::text])))),
    CONSTRAINT model_acl_revision_check CHECK ((revision > 0)),
    CONSTRAINT model_acl_singleton_check CHECK (singleton)
);

CREATE TABLE team_portal.model_acl_history (
    revision bigint NOT NULL,
    policy jsonb NOT NULL,
    actor text NOT NULL,
    reason text NOT NULL,
    changed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

CREATE VIEW team_portal.model_acl_keys AS
 SELECT k.id AS key_id,
    COALESCE(f.root_api_key_id, k.id) AS root_id,
    s.root AS employee_id,
    p.id AS project_id,
    k.group_id,
    s.name AS employee_name,
        CASE
            WHEN (s.root IS NULL) THEN l.title
            ELSE NULL::text
        END AS shared_title,
    (((k.status)::text = 'active'::text) AND ((k.expires_at IS NULL) OR (k.expires_at > now()))) AS active,
    (EXISTS ( SELECT 1
           FROM team_portal.excluded_roots x
          WHERE (x.root = COALESCE(f.root_api_key_id, k.id)))) AS private,
    COALESCE(g.model_allowlist, '{}'::jsonb) AS group_rules
   FROM (((((team_core.api_keys k
     LEFT JOIN team_core.selfserve_key_families f ON ((f.api_key_id = k.id)))
     LEFT JOIN team_portal.staff s ON (((s.root = COALESCE(f.root_api_key_id, k.id)) AND (NOT s.deleted))))
     LEFT JOIN team_portal.projects p ON (((p.id = s.project) AND (p.end_at IS NULL))))
     LEFT JOIN team_portal.shared_labels l ON ((l.root = COALESCE(f.root_api_key_id, k.id))))
     LEFT JOIN team_core.groups g ON (((g.id = k.group_id) AND (g.deleted_at IS NULL))))
  WHERE (k.deleted_at IS NULL);

CREATE TABLE team_portal.overrides (
    root bigint NOT NULL,
    monthly numeric(15,2),
    CONSTRAINT overrides_monthly_check CHECK ((monthly >= (0)::numeric))
);

CREATE TABLE team_portal.progress (
    id boolean DEFAULT true NOT NULL,
    cursor_id bigint DEFAULT 0,
    refreshed timestamp with time zone,
    rebuilt timestamp with time zone,
    rates_digest text,
    CONSTRAINT progress_id_check CHECK (id)
);

CREATE TABLE team_portal.project_topups (
    id bigint NOT NULL,
    project uuid NOT NULL,
    amount numeric(15,2) NOT NULL,
    actor text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT project_topups_amount_check CHECK ((amount > (0)::numeric))
);

ALTER TABLE team_portal.project_topups ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME team_portal.project_topups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE team_portal.registrations (
    id bigint NOT NULL,
    employee text NOT NULL,
    display_name text NOT NULL,
    password_hash text,
    state text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reviewed_at timestamp with time zone,
    reviewer text,
    reason text DEFAULT ''::text NOT NULL,
    CONSTRAINT registrations_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);

ALTER TABLE team_portal.registrations ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME team_portal.registrations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE team_portal.requests (
    id bigint NOT NULL,
    project uuid NOT NULL,
    applicant bigint NOT NULL,
    amount numeric(15,2) NOT NULL,
    reason text NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    reviewer text,
    reviewed_at timestamp with time zone,
    decision_note text DEFAULT ''::text NOT NULL,
    CONSTRAINT requests_amount_check CHECK ((amount > (0)::numeric))
);

ALTER TABLE team_portal.requests ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME team_portal.requests_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE team_portal.settings (
    id boolean DEFAULT true NOT NULL,
    revision bigint DEFAULT 1 NOT NULL,
    monthly numeric(15,2),
    seeded boolean DEFAULT false,
    installed_at timestamp with time zone DEFAULT now(),
    CONSTRAINT settings_id_check CHECK (id),
    CONSTRAINT settings_monthly_check CHECK ((monthly >= (0)::numeric))
);

CREATE VIEW team_portal.team_ledger AS
 SELECT block,
    day,
    root,
    project,
    model,
    cost,
    tokens,
    requests,
    missing,
    source
   FROM team_portal.ledger l
  WHERE (NOT (EXISTS ( SELECT
           FROM team_portal.excluded_roots r
          WHERE (r.root = l.root))));

CREATE VIEW team_portal.team_balances AS
 WITH totals AS (
         SELECT (team_ledger.project)::text AS owner,
            sum(team_ledger.cost) AS spend,
            sum(team_ledger.missing) AS missing
           FROM team_portal.team_ledger
          WHERE (team_ledger.project IS NOT NULL)
          GROUP BY team_ledger.project
        )
 SELECT b.owner,
    b.base,
    b.extra,
    b.cap,
        CASE
            WHEN (b.owner ~~ 'u:%'::text) THEN b.spend
            ELSE COALESCE(t.spend, (0)::numeric)
        END AS spend,
        CASE
            WHEN (b.owner ~~ 'u:%'::text) THEN b.missing
            ELSE COALESCE(t.missing, (0)::numeric)
        END AS missing,
    (EXISTS ( SELECT
           FROM (team_portal.membership m
             JOIN team_portal.excluded_roots r ON ((m.root = r.root)))
          WHERE ((m.project)::text = b.owner))) AS limited
   FROM (team_portal.balances b
     LEFT JOIN totals t ON ((t.owner = b.owner)))
  WHERE (NOT (EXISTS ( SELECT
           FROM team_portal.excluded_roots r
          WHERE (b.owner = ('u:'::text || r.root)))));

CREATE TABLE team_portal.topups (
    owner text NOT NULL,
    month date NOT NULL,
    amount numeric(15,2) NOT NULL,
    CONSTRAINT topups_amount_check CHECK ((amount >= (0)::numeric)),
    CONSTRAINT topups_owner_check CHECK ((owner ~~ 'u:%'::text))
);

ALTER TABLE ONLY team_requests.applications
    ADD CONSTRAINT applications_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_requests.employees
    ADD CONSTRAINT employees_api_key_id_key UNIQUE (api_key_id);

ALTER TABLE ONLY team_requests.employees
    ADD CONSTRAINT employees_pkey PRIMARY KEY (name);

ALTER TABLE ONLY team_requests.roster
    ADD CONSTRAINT roster_pkey PRIMARY KEY (name);

ALTER TABLE ONLY team_requests.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY team_keys.default_keys
    ADD CONSTRAINT default_keys_employee_name_key UNIQUE (employee_name);

ALTER TABLE ONLY team_keys.default_keys
    ADD CONSTRAINT default_keys_pkey PRIMARY KEY (api_key_id);

ALTER TABLE ONLY team_keys.group_grants
    ADD CONSTRAINT group_grants_pkey PRIMARY KEY (root_id, group_id);

ALTER TABLE ONLY team_keys.paused_children
    ADD CONSTRAINT paused_children_pkey PRIMARY KEY (child_id);

ALTER TABLE ONLY team_keys.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY team_portal.audit
    ADD CONSTRAINT audit_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.departures
    ADD CONSTRAINT departures_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.departures
    ADD CONSTRAINT departures_root_key UNIQUE (root);

ALTER TABLE ONLY team_portal.holds
    ADD CONSTRAINT holds_pkey PRIMARY KEY (root);

ALTER TABLE ONLY team_portal.membership
    ADD CONSTRAINT membership_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.model_acl_history
    ADD CONSTRAINT model_acl_history_pkey PRIMARY KEY (revision);

ALTER TABLE ONLY team_portal.model_acl
    ADD CONSTRAINT model_acl_pkey PRIMARY KEY (singleton);

ALTER TABLE ONLY team_portal.office_roles
    ADD CONSTRAINT office_roles_pkey PRIMARY KEY (employee, duty);

ALTER TABLE ONLY team_portal.overrides
    ADD CONSTRAINT overrides_pkey PRIMARY KEY (root);

ALTER TABLE ONLY team_portal.private_roots
    ADD CONSTRAINT private_roots_pkey PRIMARY KEY (root);

ALTER TABLE ONLY team_portal.progress
    ADD CONSTRAINT progress_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.project_grants
    ADD CONSTRAINT project_grants_pkey PRIMARY KEY (project, group_id);

ALTER TABLE ONLY team_portal.project_topups
    ADD CONSTRAINT project_topups_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.registrations
    ADD CONSTRAINT registrations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.requests
    ADD CONSTRAINT requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.settings
    ADD CONSTRAINT settings_pkey PRIMARY KEY (id);

ALTER TABLE ONLY team_portal.topups
    ADD CONSTRAINT topups_pkey PRIMARY KEY (owner, month);

CREATE INDEX team_requests_applications_employee ON team_requests.applications USING btree (employee_name, id DESC);

CREATE UNIQUE INDEX team_requests_one_pending ON team_requests.applications USING btree (employee_name) WHERE (status = 'pending'::text);

CREATE INDEX team_requests_sessions_expiry ON team_requests.sessions USING btree (expires_at);

CREATE INDEX team_keys_sessions_expiry ON team_keys.sessions USING btree (expires_at);

CREATE UNIQUE INDEX active_proj_name ON team_portal.projects USING btree (lower(name)) WHERE (end_at IS NULL);

CREATE INDEX block_lookup ON team_portal.ledger USING btree (block);

CREATE UNIQUE INDEX one_open_membership ON team_portal.membership USING btree (root) WHERE (left_at IS NULL);

CREATE UNIQUE INDEX one_pending_registration ON team_portal.registrations USING btree (employee) WHERE (state = 'pending'::text);

CREATE UNIQUE INDEX pending_extra ON team_portal.requests USING btree (project) WHERE (state = 'pending'::text);

CREATE INDEX period_lookup ON team_portal.ledger USING btree (day, root);

CREATE INDEX periods ON team_portal.membership USING btree (root, joined, left_at);

CREATE INDEX project_lookup ON team_portal.ledger USING btree (project, day);

CREATE INDEX signup_history ON team_portal.registrations USING btree (employee, id DESC);

CREATE OR REPLACE VIEW team_portal.balances AS
 WITH m AS (
         SELECT (date_trunc('month'::text, (now() AT TIME ZONE 'Asia/Shanghai'::text)))::date AS start_day
        ), totals AS (
         SELECT ('u:'::text || ledger.root) AS owner,
            sum(ledger.cost) AS spend,
            sum(ledger.missing) AS missing
           FROM team_portal.ledger,
            m
          WHERE ((ledger.project IS NULL) AND (ledger.day >= m.start_day) AND (ledger.day < (m.start_day + '1 mon'::interval)))
          GROUP BY ledger.root
        UNION ALL
         SELECT (ledger.project)::text AS project,
            sum(ledger.cost) AS sum,
            sum(ledger.missing) AS sum
           FROM team_portal.ledger
          WHERE (ledger.project IS NOT NULL)
          GROUP BY ledger.project
        ), caps AS (
         SELECT ('u:'::text || s.root) AS owner,
                CASE
                    WHEN (o.root IS NOT NULL) THEN o.monthly
                    ELSE b.monthly
                END AS base,
            COALESCE(t.amount, (0)::numeric) AS extra
           FROM ((((team_portal.staff s
             CROSS JOIN team_portal.settings b)
             CROSS JOIN m)
             LEFT JOIN team_portal.overrides o ON ((o.root = s.root)))
             LEFT JOIN team_portal.topups t ON (((t.owner = ('u:'::text || s.root)) AND (t.month = m.start_day))))
        UNION ALL
         SELECT (p.id)::text AS id,
            p.budget,
            COALESCE(sum(a.amount), (0)::numeric) AS "coalesce"
           FROM (team_portal.projects p
             LEFT JOIN team_portal.project_topups a ON ((a.project = p.id)))
          GROUP BY p.id
        )
 SELECT c.owner,
    c.base,
    c.extra,
    (c.base + c.extra) AS cap,
    COALESCE(ag.spend, (0)::numeric) AS spend,
    COALESCE(ag.missing, (0)::numeric) AS missing
   FROM (caps c
     LEFT JOIN totals ag ON ((ag.owner = c.owner)));

ALTER TABLE ONLY team_requests.applications
    ADD CONSTRAINT applications_employee_name_fkey FOREIGN KEY (employee_name) REFERENCES team_requests.employees(name);

ALTER TABLE ONLY team_requests.applications
    ADD CONSTRAINT applications_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES team_requests.employees(name);

ALTER TABLE ONLY team_requests.employees
    ADD CONSTRAINT employees_api_key_id_fkey FOREIGN KEY (api_key_id) REFERENCES team_keys.default_keys(api_key_id);

ALTER TABLE ONLY team_requests.sessions
    ADD CONSTRAINT sessions_employee_name_fkey FOREIGN KEY (employee_name) REFERENCES team_requests.employees(name);

ALTER TABLE ONLY team_keys.group_grants
    ADD CONSTRAINT group_grants_group_id_fkey FOREIGN KEY (group_id) REFERENCES team_core.group_config(id) ON DELETE CASCADE;

ALTER TABLE ONLY team_keys.group_grants
    ADD CONSTRAINT group_grants_root_id_fkey FOREIGN KEY (root_id) REFERENCES team_keys.default_keys(api_key_id);

ALTER TABLE ONLY team_portal.membership
    ADD CONSTRAINT membership_project_fkey FOREIGN KEY (project) REFERENCES team_portal.projects(id);

ALTER TABLE ONLY team_portal.office_roles
    ADD CONSTRAINT office_roles_employee_fkey FOREIGN KEY (employee) REFERENCES team_requests.employees(name) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY team_portal.project_grants
    ADD CONSTRAINT project_grants_project_fkey FOREIGN KEY (project) REFERENCES team_portal.projects(id);

ALTER TABLE ONLY team_portal.project_topups
    ADD CONSTRAINT project_topups_project_fkey FOREIGN KEY (project) REFERENCES team_portal.projects(id);

ALTER TABLE ONLY team_portal.projects
    ADD CONSTRAINT projects_pm_fkey FOREIGN KEY (pm) REFERENCES team_keys.default_keys(api_key_id);

ALTER TABLE ONLY team_portal.requests
    ADD CONSTRAINT requests_project_fkey FOREIGN KEY (project) REFERENCES team_portal.projects(id);
