"""The portal may modify only Astra defaults and employee/project grants.

The embedded tools and the employee gateway both use this evaluator.
"""
import copy
import re

ASTRA = ("gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra")
SUFFIX = re.compile(r"-(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|openai-compact|xhigh|minimal|none|medium|high|low|max)$")
LABELS = {"person": "个人", "project": "项目", "key": "Key"}
EMPTY = {"unknown": "open", "defaults": {}, "scopes": {}}


def canonical(raw):
    name = raw.strip().lower().removeprefix("models/")
    n = re.sub(r"[-_\s]+", "-", name.rsplit("/", 1)[-1].strip())
    if n.startswith("gpt5"):
        n = "gpt-5" + n[4:]
    if n.startswith("gpt-") or "codex" in n:
        for a, b in (("gpt-5.4mini", "gpt-5.4-mini"), ("gpt-5.4nano", "gpt-5.4-nano"),
                     ("gpt-5.3-codexspark", "gpt-5.3-codex-spark"), ("gpt-5.3codexspark", "gpt-5.3-codex-spark"),
                     ("gpt-5.3codex", "gpt-5.3-codex")):
            n = n.replace(a, b)
        while SUFFIX.search(n):
            n = SUFFIX.sub("", n)
        return n
    return re.sub(r"[-_\s]+", "-", name) if name.startswith("gpt") else name


def scopes(key):
    return [f"{kind}:{key[field]}" for kind, field in (
        ("key", "key_id"), ("person", "employee_id"), ("project", "project_id"))
        if key.get(field) is not None]


def decide(policy, key, raw):
    model = canonical(raw)
    mode = policy["defaults"].get(model, policy["unknown"])
    if not model or mode == "closed":
        return False, "全局禁用"
    allowed = []
    for ref in scopes(key):
        scope = policy["scopes"].get(ref)
        if not scope:
            continue
        kind = LABELS[ref.split(":")[0]]
        rule = scope["rules"].get(model)
        if rule == "deny":
            return False, kind + "明确禁止"
        if scope.get("only") and rule != "allow":
            return False, "不在" + kind + "的限定清单内"
        if rule == "allow":
            allowed.append(kind)
    if allowed:
        return True, "、".join(allowed) + "授权"
    if mode == "open":
        return True, "默认开放"
    return False, "仅授权开放，未获授权"



def defaults(policy):
    return {m: policy["defaults"].get(m, policy["unknown"]) == "open" for m in ASTRA}


def grants(policy, ref):
    rules = policy["scopes"].get(ref, {}).get("rules", {})
    return [m for m in ASTRA if rules.get(m) == "allow"]


def supported(policy):
    """Never silently reinterpret old bans, per-key grants or allow-only lists."""
    if any(policy["defaults"].get(m) == "closed" for m in ASTRA):
        return False
    for ref, scope in policy["scopes"].items():
        if scope.get("only"):
            return False
        for m in ASTRA:
            rule = scope["rules"].get(m)
            if rule and (rule != "allow" or not ref.startswith(("project:", "person:"))):
                return False
    return True


def set_defaults(before, values):
    """Require explicit booleans for all three models. Missing is never false."""
    if (not isinstance(values, dict) or set(values) != set(ASTRA)
            or any(type(value) is not bool for value in values.values())):
        raise ValueError("请分别设置三款 Astra 模型的公司默认值。")
    after = copy.deepcopy(before)
    current = defaults(before)
    for model, opened in values.items():
        if current[model] == opened:
            continue
        mode = "open" if opened else "grant"
        if mode == before["unknown"]:
            after["defaults"].pop(model, None)
        else:
            after["defaults"][model] = mode
    return after


def set_grants(before, ref, selected):
    """Replace just this subject's Astra grants. No other scope is editable."""
    if (not isinstance(ref, str) or not ref.startswith(("person:", "project:"))
            or not isinstance(selected, list) or len(selected) > len(ASTRA)
            or any(m not in ASTRA for m in selected) or len(set(selected)) != len(selected)):
        raise ValueError("请核对员工、项目和所选的 Astra 模型。")
    after = copy.deepcopy(before)
    scope = after["scopes"].setdefault(ref, {"rules": {}})
    rules = scope["rules"]
    for model in ASTRA:
        if model in selected:
            rules[model] = "allow"
        elif rules.get(model) == "allow":
            del rules[model]
    if scope == {"rules": {}}:
        del after["scopes"][ref]
    return after
