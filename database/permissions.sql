-- The runtime login has no public table grants. Sensitive operations run inside narrowly scoped functions.
REVOKE ALL ON SCHEMA team_core,team_portal,team_keys,team_requests FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA team_requests,team_portal,team_keys,team_core FROM PUBLIC;
GRANT USAGE ON SCHEMA team_portal,team_requests,team_keys,team_core TO team_workspace_app;
GRANT SELECT ON team_core.usage_logs,team_core.selfserve_key_families,team_keys.available_groups TO team_workspace_app;
GRANT SELECT(start_date,image_group,mode,default_group,source_column,unit_rate) ON team_core.instance TO team_workspace_app;
GRANT SELECT ON team_portal.staff,team_portal.history_people,team_portal.shared_labels,team_portal.excluded_roots,
 team_portal.team_ledger,team_portal.balances,team_portal.team_balances,team_portal.model_acl_keys TO team_workspace_app;
GRANT SELECT,INSERT ON team_portal.audit,team_portal.project_topups,team_portal.model_acl_history TO team_workspace_app;
GRANT SELECT,UPDATE ON team_portal.progress,team_portal.settings,team_portal.model_acl TO team_workspace_app;
GRANT SELECT,INSERT,UPDATE ON team_portal.projects,team_portal.membership,team_portal.topups,team_portal.requests TO team_workspace_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON team_portal.ledger,team_portal.project_grants,team_portal.overrides TO team_workspace_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA team_portal TO team_workspace_app;
DO $permissions$
DECLARE f regprocedure;
BEGIN
 FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE (n.nspname='team_requests' AND p.proname IN ('state','password_for','open_session','close_session','renew_session',
  'copy_key','apply','session_password','change_password')) OR
 (n.nspname='team_portal' AND p.proname IN ('who','is_leader','may_review','hr_options','inbox','personal_keys',
  'allowed','pending_keys','members','remove_member','change_role','onboard','own_action','my_call_key',
  'registration_status','submit_registration','review_key','enforce','lock_roots','eligible','detach_group','manage_group','authorize_call'))
 LOOP EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO team_workspace_app',f); END LOOP;
END $permissions$;
