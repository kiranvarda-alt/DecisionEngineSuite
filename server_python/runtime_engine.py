import copy
import json
import math
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

from .common import ApiError


def _field_matches(record, field_path):
    if field_path in record:
        value = record[field_path]
        return list(_flatten_values(value))
    parts = field_path.replace("[*]", ".*").split(".")
    matches = []

    def collect(value, remaining):
        if not remaining:
            matches.extend(_flatten_values(value))
            return
        part, *rest = remaining
        if part == "*":
            if isinstance(value, list):
                for item in value:
                    collect(item, rest)
        elif isinstance(value, list):
            for item in value:
                collect(item, remaining)
        elif isinstance(value, dict) and part in value:
            collect(value[part], rest)

    for key, value in record.items():
        if ".".join(parts).startswith(f"{key}."):
            collect(value, parts[len(key.split(".")):])
    if matches:
        return matches

    aliases = [part.lower() for part in parts if part != "*"]

    def suffix_collect(value):
        if isinstance(value, list):
            for item in value:
                suffix_collect(item)
        elif isinstance(value, dict):
            for key, nested in value.items():
                key_parts = [part.lower() for part in key.split(".")]
                if len(key_parts) <= len(aliases) and key_parts == aliases[-len(key_parts):]:
                    matches.extend(_flatten_values(nested))
                else:
                    suffix_collect(nested)

    suffix_collect(record)
    return matches


def _flatten_values(value):
    if isinstance(value, list):
        for item in value:
            yield from _flatten_values(item)
    elif isinstance(value, dict) and "#text" in value:
        yield from _flatten_values(value["#text"])
    else:
        yield value


def _comparable(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value
    if isinstance(value, str) and value.strip():
        try:
            number = float(value)
            return number if math.isfinite(number) else value
        except ValueError:
            pass
    return value


def _date_timestamp(value, date_format=""):
    if not isinstance(value, str):
        return None
    text = value.strip()
    if date_format.lower() == "yyyy-mm-dd":
        date_format = "%Y-%m-%d"
        try:
            return datetime.strptime(text[:10], date_format).replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            return None
    if date_format:
        token_map = {
            "yyyy": "%Y", "yy": "%y", "MM": "%m", "dd": "%d",
            "HH": "%H", "mm": "%M", "ss": "%S", "SSS": "%f",
        }
        pattern = re.sub("|".join(sorted(token_map, key=len, reverse=True)),
                         lambda match: token_map[match.group(0)], date_format)
        try:
            return datetime.strptime(text, pattern).replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            return None
    try:
        normalized = text[:-1] + "+00:00" if text.endswith("Z") else text
        return datetime.fromisoformat(normalized).replace(tzinfo=timezone.utc).timestamp()
    except ValueError:
        for pattern in ("%Y-%m-%d", "%m/%d/%Y", "%m-%d-%Y"):
            try:
                return datetime.strptime(text, pattern).replace(tzinfo=timezone.utc).timestamp()
            except ValueError:
                continue
    return None


def _compare(value, operator, expected, date_format=""):
    if operator in {"eq", "equals", "equal", "ne", "not_equals", "gt", "gte", "lt", "lte"} and date_format:
        actual_date = _date_timestamp(value, date_format)
        expected_date = _date_timestamp(expected, date_format)
        if actual_date is not None and expected_date is not None:
            comparisons = {
                "eq": actual_date == expected_date, "equals": actual_date == expected_date,
                "equal": actual_date == expected_date, "ne": actual_date != expected_date,
                "not_equals": actual_date != expected_date, "gt": actual_date > expected_date,
                "gte": actual_date >= expected_date, "lt": actual_date < expected_date,
                "lte": actual_date <= expected_date,
            }
            return comparisons[operator]
    actual, target = _comparable(value), _comparable(expected)
    if operator in {"eq", "equals", "equal"}:
        return actual == target or str(actual).lower() == str(target).lower()
    if operator in {"ne", "not_equals"}:
        return not (actual == target or str(actual).lower() == str(target).lower())
    if operator == "gt":
        return actual > target
    if operator == "gte":
        return actual >= target
    if operator == "lt":
        return actual < target
    if operator == "lte":
        return actual <= target
    if operator == "contains":
        return any(_compare(item, "eq", expected) for item in value) if isinstance(value, list) \
            else str(expected or "").lower() in str(value or "").lower()
    if operator == "in":
        return isinstance(expected, list) and any(_compare(value, "eq", item) for item in expected)
    if operator == "exists":
        return value is None if expected is False else value is not None
    raise ApiError(f"Unsupported rule operator: {operator}.")


def _condition_fields(condition):
    if not isinstance(condition, dict):
        return []
    if isinstance(condition.get("all"), list):
        return [field for item in condition["all"] for field in _condition_fields(item)]
    if isinstance(condition.get("any"), list):
        return [field for item in condition["any"] for field in _condition_fields(item)]
    if condition.get("not"):
        return _condition_fields(condition["not"])
    field = condition.get("field", condition.get("variable"))
    return [field] if isinstance(field, str) and field.strip() else []


def _evaluate_condition(record, condition, date_format=""):
    if not isinstance(condition, dict):
        raise ApiError("Rule condition must be an object.")
    if isinstance(condition.get("all"), list):
        return all(_evaluate_condition(record, item, date_format) for item in condition["all"])
    if isinstance(condition.get("any"), list):
        return any(_evaluate_condition(record, item, date_format) for item in condition["any"])
    if condition.get("not"):
        return not _evaluate_condition(record, condition["not"], date_format)
    if isinstance(condition.get("expression"), str):
        raise ApiError("Convert the rule to supported JSON before running it.")
    field = condition.get("field", condition.get("variable"))
    if not isinstance(field, str) or not field.strip():
        raise ApiError("Rule condition must include a field name.")
    return any(_compare(value, condition.get("operator", "eq"), condition.get("value"), date_format)
               for value in _field_matches(record, field))


def _assert_fields(records, fields):
    for field in fields:
        if not any(_field_matches(record, field) for record in records):
            raise ApiError(f'The input does not contain the field "{field}". Check the rule description.')


def _process_rule(records, rule_json, variable_name):
    if not isinstance(rule_json, dict) or not isinstance(rule_json.get("action"), dict):
        raise ApiError("The approved rule is incomplete.")
    action = rule_json["action"]
    output = [copy.deepcopy(record) for record in records]
    matched_rows = []
    action_type = action.get("type")
    date_format = rule_json.get("dateFormat", "")
    if action_type == "aggregate":
        field = action.get("field")
        operation = action.get("operation")
        if operation not in ("max", "min") or not isinstance(field, str) or not field.strip():
            raise ApiError("The aggregation action is incomplete.")
        _assert_fields(records, [field])
        values_by_record = [list(_field_matches(record, field)) for record in records]
        values = [value for row in values_by_record for value in row if value is not None]
        if not values:
            extreme = None
        else:
            use_dates = any(_date_timestamp(value, date_format) is not None for value in values)
            comparable = [(_date_timestamp(value, date_format) if use_dates else _comparable(value), value)
                          for value in values]
            if any(left is None for left, _ in comparable):
                raise ApiError(f'Aggregation field "{field}" contains invalid or mixed values.')
            extreme = (max if operation == "max" else min)(comparable, key=lambda item: item[0])[1]
        for record, row_values in zip(output, values_by_record):
            record[variable_name] = extreme
            matched_rows.append(bool(row_values))
    else:
        if action_type == "extract":
            field = action.get("field")
            if not isinstance(field, str) or not field.strip():
                raise ApiError("The extraction action is incomplete.")
            _assert_fields(records, [*_condition_fields(rule_json.get("condition")), field])
        else:
            _assert_fields(records, _condition_fields(rule_json.get("condition")))
        action_value = action.get("value", action.get("result", action_type or True))
        for source, record in zip(records, output):
            matches = _evaluate_condition(source, rule_json.get("condition"), date_format)
            matched_rows.append(matches)
            if action_type == "extract":
                values = list(_field_matches(source, field)) if matches else []
                record[variable_name] = None if not values else values[0] if len(values) == 1 else values
            else:
                record[variable_name] = action_value if matches else None
    return output, matched_rows


def process_runtime_rules(records, rules):
    if not records:
        raise ApiError("The API request did not contain any input records.")
    if not rules:
        raise ApiError("No active approved rules match the selected letter.")
    ordered = sorted(rules, key=lambda rule: (float(rule["priority"]), int(rule["id"])))
    output = [copy.deepcopy(record) for record in records]
    assigned = [set() for _ in records]
    matched = [False for _ in records]
    for rule in ordered:
        variable = rule["variableName"]
        if not isinstance(variable, str) or not variable.strip():
            raise ApiError(f'Rule "{rule["ruleName"]}" has no output variable.')
        result, matched_rows = _process_rule(records, rule["ruleJson"], variable)
        for index, did_match in enumerate(matched_rows):
            output[index].setdefault(variable, None)
            if did_match:
                matched[index] = True
                if variable not in assigned[index]:
                    output[index][variable] = result[index][variable]
                    assigned[index].add(variable)
    return {
        "records": output,
        "rulesExecuted": len(ordered),
        "matched": sum(matched),
        "total": len(records),
    }


def _local_name(tag):
    return tag.rsplit("}", 1)[-1]


def _child(element, name):
    return next((item for item in element if _local_name(item.tag) == name), None)


def _add_path(root, path):
    current = root
    for part in path:
        name = part.removesuffix("[*]")
        child = _child(current, name)
        if child is None:
            child = ET.SubElement(current, name)
        current = child
    return current


def render_xml_output(source, records, rules, root_path_base):
    root = ET.fromstring(source)
    parts = [part for part in root_path_base.split(".") if part]
    if parts and parts[0] == _local_name(root.tag):
        parts = parts[1:]
    record_nodes = [root]
    for part in parts:
        next_nodes = []
        for node in record_nodes:
            next_nodes.extend(child for child in node if _local_name(child.tag) == part.removesuffix("[*]"))
        record_nodes = next_nodes
    if not record_nodes:
        record_nodes = [root]
    if len(record_nodes) != len(records):
        raise ApiError("The API input XML record structure does not match the configured primary sample.", 400)
    for node, record in zip(record_nodes, records):
        for rule in rules:
            variable = rule["variableName"]
            if variable not in record:
                continue
            target_path = [part for part in rule.get("outputRootPath", "").split(".") if part]
            if target_path and target_path[0] == _local_name(root.tag):
                target_path = target_path[1:]
            if parts and target_path[:len(parts)] == parts:
                target_path = target_path[len(parts):]
            target = _add_path(node, target_path)
            existing = _child(target, variable)
            if existing is None:
                existing = ET.SubElement(target, variable)
            value = record[variable]
            existing.text = json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else "" if value is None else str(value)
    return ET.tostring(root, encoding="unicode")

