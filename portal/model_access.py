"""Astra administration using the existing portal identity, audit and policy store."""

import hashlib
import hmac
import json
import secrets

from portal import check, one, many, require, valid
from model_rules import ASTRA, defaults, grants, set_defaults, set_grants, supported

_SIGNING_KEY = secrets.token_bytes(32)
_CHANGED = "权限或成员已有变化，请刷新后重新设置。"


def authorize(u):
    require(u["admin"] or u["leader"])


def load(c, u, session, *, lock=False):
    """Sign the displayed snapshot and roster. A save rechecks both under lock."""
    authorize(u)
    admin = bool(u["admin"])
    state = one(c, "SELECT revision,policy FROM model_acl WHERE singleton" +
                (" FOR UPDATE" if lock else ""))
    require(state, "权限服务未就绪。", 503)
    policy = state["policy"]
    require(supported(policy), "存在与简版授权不兼容的旧规则，请先核对原有策略。", 409)
    keys = many(c, """SELECT key_id,root_id,employee_id,employee_name,project_id,private
          FROM model_acl_keys ORDER BY key_id""")
    projects = many(c, """SELECT p.id::text AS id,p.name FROM projects p
        WHERE p.end_at IS NULL AND (%s OR NOT EXISTS (
            SELECT 1 FROM membership m JOIN excluded_roots x ON x.root=m.root
            WHERE m.project=p.id AND m.left_at IS NULL))
        ORDER BY p.name,p.id""", admin)
    payload = json.dumps([admin, state, keys, projects], default=str, sort_keys=True,
                         separators=(",", ":")).encode()
    stamp = hmac.new(_SIGNING_KEY, session + payload, hashlib.sha256).hexdigest()

    # Several keys can share one employee. Independent tools and private staff
    # are never returned as editable employees to an ordinary administrator.
    visible = {p["id"] for p in projects}
    people = {}
    for row in keys:
        root = row["employee_id"]
        if root is None or (row["private"] and not admin) or root in people:
            continue
        project = str(row["project_id"]) if row["project_id"] is not None else None
        ref = f"person:{root}"
        people[root] = dict(target=ref, name=row["employee_name"],
                            project=project if project in visible else None,
                            inherited=grants(policy, "project:" + project) if project else [],
                            assigned=project is not None, grants=grants(policy, ref))
    for p in projects:
        p["target"] = "project:" + p["id"]
        p["grants"] = grants(policy, p["target"])
    return policy, dict(revision=state["revision"], stamp=stamp, models=list(ASTRA),
                        defaults=defaults(policy), projects=projects,
                        people=sorted(people.values(), key=lambda p: (p["name"], p["target"])))


def overview(c, u, session, *, company=False):
    _, view = load(c, u, session)
    if company:
        return {k: view[k] for k in ("revision", "stamp", "models", "defaults")}
    return view


def changes(old, new, company):
    labels = ("全员开放", "仅授权可用") if company else ("授予", "取消")
    result = []
    for active, label in zip((True, False), labels):
        models = [m for m in ASTRA if old[m] != new[m] and new[m] == active]
        if models:
            result.append(label + " " + "、".join(models))
    return "，".join(result)


def save(c, session, data, *, company=False):
    # Same lock order as roster changes. Recheck the role after waiting.
    c.execute("SELECT pg_advisory_xact_lock(802157015)")
    c.execute("SELECT pg_advisory_xact_lock(802157014)")
    u = check(c, session)
    before, view = load(c, u, session, lock=True)
    expected = {"revision", "stamp"} | ({"defaults"} if company else {"target", "grants"})
    valid(set(data) == expected)
    stamp = data["stamp"]
    require(type(data["revision"]) is int and data["revision"] == view["revision"]
            and isinstance(stamp, str) and stamp.isascii()
            and hmac.compare_digest(view["stamp"], stamp), _CHANGED, 409)
    try:
        if company:
            after = set_defaults(before, data["defaults"])
            subject = "公司默认值"
            detail = changes(view["defaults"], defaults(after), True)
        else:
            ref = data["target"]
            target = next((t for t in view["people"] + view["projects"] if t["target"] == ref), None)
            require(target, "该员工或项目不存在，或无权管理。", 403)
            after = set_grants(before, ref, data["grants"])
            subject = ("个人授权" if ref.startswith("person:") else "项目授权") + " · " + target["name"]
            detail = changes({m: m in target["grants"] for m in ASTRA},
                             {m: m in data["grants"] for m in ASTRA}, False)
    except ValueError as err:
        require(False, str(err), 400)
    if not detail:
        return {"notice": "授权设置未变化。", "revision": view["revision"]}
    revision = view["revision"] + 1
    payload = json.dumps(after, ensure_ascii=False)
    require(len(payload.encode()) <= 512 * 1024, "策略已达到大小上限。", 400)
    c.execute("""UPDATE model_acl SET revision=%s,policy=%s::jsonb,modified_at=clock_timestamp()
                 WHERE singleton""", (revision, payload))
    note = f"v{revision} · {subject} · {detail}"
    c.execute("""INSERT INTO model_acl_history(revision,policy,actor,reason)
                 VALUES(%s,%s::jsonb,%s,%s)""", (revision, payload, u["name"], note))
    c.execute("INSERT INTO audit(actor,action,detail) VALUES(%s,%s,%s)", (u["name"], "模型权限", note))
    return {"notice": "公司默认值已保存。" if company else "模型授权已保存。", "revision": revision}
