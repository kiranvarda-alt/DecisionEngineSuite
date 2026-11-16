import csv
import io
import json
import math
import re
import xml.etree.ElementTree as ET
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path


MAX_FILE_BYTES = 5_000_000
MAX_RECORDS = 10_000


def _normalize_nested(value):
    if isinstance(value, list):
        return [_normalize_nested(item) for item in value]
    if isinstance(value, dict):
        return _flatten(value)
    if isinstance(value, datetime):
        return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, date):
        return f"{value.isoformat()}T00:00:00.000Z"
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > 9_007_199_254_740_991:
        return str(value)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if isinstance(value, bytes):
        return value.hex()
    return value


def _flatten(value, prefix=""):
    result = {}
    if not isinstance(value, dict):
        return result
    for key, nested in value.items():
        field = f"{prefix}.{key}" if prefix else str(key)
        if isinstance(nested, dict):
            result.update(_flatten(nested, field))
        elif isinstance(nested, list):
            result[field] = [_normalize_nested(item) for item in nested]
        else:
            result[field] = _normalize_nested(nested)
    return result


def _find_record_array(value):
    if isinstance(value, list) and all(isinstance(item, dict) for item in value):
        return value
    if isinstance(value, dict):
        for nested in value.values():
            rows = _find_record_array(nested)
            if rows is not None:
                return rows
    return None


def describe_fields(records):
    descriptors = {}

    def visit(name, values, inside_array=False):
        is_array = inside_array or any(isinstance(value, list) for value in values)
        existing = descriptors.get(name, False)
        descriptors[name] = bool(existing or is_array)
        objects = []
        for value in values:
            nested_values = value if isinstance(value, list) else [value]
            objects.extend(item for item in nested_values if isinstance(item, dict))
        children = dict.fromkeys(key for item in objects for key in item)
        for child in children:
            visit(f"{name}{'[*]' if is_array else ''}.{child}",
                  [item.get(child) for item in objects], inside_array or is_array)

    for name in dict.fromkeys(key for record in records for key in record):
        visit(name, [record.get(name) for record in records])
    return [{"name": name, "isArray": is_array} for name, is_array in descriptors.items()]


def _normalize_records(rows):
    if not isinstance(rows, list) or not rows:
        raise ValueError("The file contains no data rows.")
    records = [_flatten(row) for row in rows]
    fields = list(dict.fromkeys(key for record in records for key in record))
    if not fields:
        raise ValueError("No fields were found in this file.")
    return {
        "fields": describe_fields(records),
        "records": [{field: record.get(field) for field in fields} for record in records],
    }


def _xml_value(element):
    value = {}
    for key, attribute in element.attrib.items():
        value[f"@_{key}"] = attribute
    children = list(element)
    if children:
        for child in children:
            item = _xml_value(child)
            key = child.tag
            if key in value:
                if not isinstance(value[key], list):
                    value[key] = [value[key]]
                value[key].append(item)
            else:
                value[key] = item
        text = (element.text or "").strip()
        if text:
            value["#text"] = text
        return value
    text = (element.text or "").strip()
    if value:
        if text:
            value["#text"] = text
        return value
    return text


def _omit_path(value, path, depth=0):
    if depth == len(path):
        return None
    if isinstance(value, list):
        return [_omit_path(item, path, depth + 1) if index == path[depth] else item
                for index, item in enumerate(value) if index != path[depth] or depth + 1 < len(path)]
    if not isinstance(value, dict):
        return value
    result = {}
    for key, nested in value.items():
        child = _omit_path(nested, path, depth + 1) if key == path[depth] else nested
        if child is not None:
            result[key] = child
    return result


def _xml_record_candidates(value, path=(), candidates=None):
    candidates = candidates if candidates is not None else []
    if isinstance(value, list):
        for index, item in enumerate(value):
            _xml_record_candidates(item, path + (index,), candidates)
        return candidates
    if not isinstance(value, dict):
        return candidates
    for key, nested in value.items():
        child_path = path + (key,)
        inside_record = any(
            isinstance(part, str) and re.fullmatch(
                r"(row|record|item|employee|application|transaction|claim|person|member|user|account|result|entry|dependent)",
                part, re.IGNORECASE,
            ) for part in path
        )
        if (not inside_record and isinstance(nested, list) and nested
                and all(isinstance(item, dict) for item in nested)):
            field_count = len({key for item in nested for key in _flatten(item)})
            parent = str(path[-1]).lower() if path else ""
            child = key.lower()
            plural = parent in (child + "s", child + "es", child[:-1] + "ies")
            standard = re.fullmatch(
                r"(row|record|item|employee|application|transaction|claim|leaveperiod)s?", key, re.IGNORECASE
            )
            record_node = 10_000_000 if standard else 1_000_000 if plural else 0
            score = field_count * 1000 + record_node + min(len(nested), 999) - len(child_path)
            candidates.append((score, nested, child_path))
        _xml_record_candidates(nested, child_path, candidates)
    return candidates


def _parse_xml(text):
    root = ET.fromstring(text)
    parsed = {root.tag: _xml_value(root)}
    candidates = sorted(_xml_record_candidates(parsed), key=lambda item: item[0], reverse=True)
    if candidates:
        _, rows, path = candidates[0]
        surrounding = _flatten(_omit_path(parsed, path))
        normalized = _normalize_records([{**surrounding, **_flatten(row)} for row in rows])
        normalized["outputRootPathBase"] = ".".join(str(part) for part in path)
        return normalized
    return _normalize_records([_flatten(parsed)])


def _parse_delimited(text, delimiter):
    if not delimiter:
        try:
            delimiter = csv.Sniffer().sniff(text[:4096], delimiters=",\t;|").delimiter
        except csv.Error:
            delimiter = ","
    rows = list(csv.reader(io.StringIO(text), delimiter=delimiter, strict=True))
    rows = [row for row in rows if any(cell.strip() for cell in row)]
    if len(rows) < 2 or not rows[0]:
        raise ValueError("The delimited file needs a header row and at least one data row.")
    headers = [str(value or "").strip() or f"column_{index + 1}" for index, value in enumerate(rows[0])]
    width = max(len(headers), *(len(row) for row in rows[1:]))
    headers.extend(f"column_{index + 1}" for index in range(len(headers), width))
    unique = []
    for header in headers:
        name = header
        suffix = 2
        while name in unique:
            name = f"{header}_{suffix}"
            suffix += 1
        unique.append(name)
    return _normalize_records([
        {name: row[index] if index < len(row) else None for index, name in enumerate(unique)}
        for row in rows[1:]
    ])


def _looks_like_xml(text):
    clean = text.lstrip("\ufeff").lstrip()
    clean = re.sub(r"^(?:<!--[\s\S]*?-->\s*)+", "", clean).lstrip()
    return bool(re.match(r"^(?:<\?xml(?:\s|\?)|<!DOCTYPE\b|<[A-Za-z_:][\w:.-]*(?:\s|>|/))", clean, re.I))


def _parse_columnar(data, extension):
    import pyarrow as pa
    import pyarrow.ipc as ipc
    import pyarrow.parquet as parquet

    if extension == ".parquet":
        rows = parquet.read_table(pa.BufferReader(data)).to_pylist()
    else:
        try:
            reader = ipc.open_file(pa.BufferReader(data))
            table = reader.read_all()
        except pa.ArrowInvalid:
            table = ipc.open_stream(pa.BufferReader(data)).read_all()
        rows = table.to_pylist()
    return _normalize_records(rows)


def read_input_file(path, selected_format="", data=None):
    path = Path(path)
    data = path.read_bytes() if data is None else data
    if len(data) > MAX_FILE_BYTES:
        raise ValueError(f"{path.name} is larger than the 5 MB upload limit.")
    extension = path.suffix.lower()
    text = ""
    if extension in (".xml", ".csv", ".tsv", ".txt") or selected_format in ("xml", "delimited"):
        text = data.decode("utf-8-sig")
    format_name = selected_format or (
        "xml" if extension == ".xml" or _looks_like_xml(text)
        else "delimited" if extension in (".csv", ".tsv", ".txt")
        else "json" if extension == ".json"
        else "columnar" if extension in (".parquet", ".arrow", ".feather")
        else ""
    )
    if format_name == "xml":
        parsed = _parse_xml(text)
    elif format_name == "delimited":
        parsed = _parse_delimited(text, "\t" if extension == ".tsv" else "")
    elif format_name == "json":
        value = json.loads(text or data.decode("utf-8-sig"))
        rows = value if isinstance(value, list) else _find_record_array(value)
        if rows is None and isinstance(value, dict):
            rows = [value]
        parsed = _normalize_records(rows)
    elif format_name == "columnar":
        if extension not in (".parquet", ".arrow", ".feather"):
            raise ValueError("Columnar input must use a .parquet, .arrow, or .feather file.")
        parsed = _parse_columnar(data, extension)
    else:
        raise ValueError("Unsupported file type. Use XML, CSV, TSV, JSON, Parquet, or Arrow.")
    if len(parsed["records"]) > MAX_RECORDS:
        raise ValueError(f"{path.name} has more than 10,000 rows.")
    parsed["format"] = format_name
    return parsed
