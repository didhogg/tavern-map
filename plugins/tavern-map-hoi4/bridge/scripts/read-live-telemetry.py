"""沿用 Live Tools 的日志解析，保留数据库使用的原数字、顺序和重复字段。"""
import json
import sys
from types import SimpleNamespace

from hoi4_live.telemetry import parser


class NumberText(str):
    pass


class Fields(dict):
    def __init__(self, pairs):
        super().__init__(pairs)
        self.pairs = pairs


def load(text):
    return json.loads(text, parse_int=NumberText, parse_float=NumberText, object_pairs_hook=Fields)


def record(line):
    result = parser.parse_line(line)
    if not isinstance(result, Fields):
        return None
    fields = []
    for key, value in result.pairs:
        if isinstance(value, NumberText):
            fields.append([key, str(value), False])
        elif isinstance(value, str):
            fields.append([key, value, True])
        else:
            fields.append([key, json.dumps(value, ensure_ascii=False, separators=(",", ":")), False])
    return {"source": "HOI4LIVE", "kind": result["k"], "members": fields}


parser.json = SimpleNamespace(loads=load)
print(json.dumps([record(line) for line in json.load(sys.stdin)], ensure_ascii=False))
