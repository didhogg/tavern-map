"""用作者的国家报告读取桥接已经选定的那一份存档或遥测。"""

import ast
import inspect
from hashlib import sha256
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

from hoi4_live.gamedata import loc, scripts
from hoi4_live.state import assemble, model, queries
from hoi4_live.state.savefile import SaveFile
from hoi4_live.telemetry.parser import TelemetryStore


def remove_state_preview_limits():
    # 1.4.2 态势报告中只有这两处固定的州列表预览限制。
    # 仅改这个子进程里的函数。新版本是否读全由桥接和完整保存的州归属核对。
    tree = ast.parse(inspect.getsource(model.country_state))
    changed = 0
    for node in ast.walk(tree):
        if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id == "ids":
            if isinstance(node.slice, ast.Slice) and ast.unparse(node.slice) == ":400":
                node.slice.upper = None
                changed += 1
        if isinstance(node, ast.Call) and ast.unparse(node.func) == "sf.find":
            for kw in node.keywords:
                if kw.arg == "limit" and ast.unparse(kw.value) == "2000":
                    kw.value = ast.Name(id="limit", ctx=ast.Load())
                    changed += 1
    if changed == 2:
        exec(compile(ast.fix_missing_locations(tree), model.__file__, "exec"), model.__dict__)


def report(request, data, tmp):
    tag = request["tag"]
    telemetry = TelemetryStore()
    session = SimpleNamespace(telemetry=telemetry)
    lookup = None
    if request["source"] == "telemetry":
        telemetry.feed(data.read().decode("utf-8", errors="replace"), anchor=request["observedAt"])
        if not telemetry.snapshot(tag):
            return {"reason": "telemetry_country_not_observed", "sections": {}}
        result = assemble.collect(session, tag=tag, sections=assemble.SECTIONS, save="none", limit=sys.maxsize)
    else:
        filename = str(Path(tmp) / "snapshot.hoi4")
        with open(filename, "wb") as target:
            expected = request.get('expectedHash')
            if expected:
                digest = sha256()
                for chunk in iter(lambda: data.read(1024 * 1024), b''):
                    digest.update(chunk)
                    target.write(chunk)
                if digest.hexdigest() != expected:
                    return {'reason': 'original_save_hash_mismatch', 'sections': {}}
            else:
                shutil.copyfileobj(data, target)
        remove_state_preview_limits()
        # 使用桥接已匹配的组合。没有对应的文件时，作者报告仍能使用存档中的编号和数值。
        game = request.get("gameDir")
        mods = request["mods"]
        mod_paths = [m['path'] for m in mods]
        language = request['language'].removeprefix('l_')
        primary = loc.Localisation(game, mod_paths, language, cache_dir=tmp) if game else None
        english = loc.Localisation(game, mod_paths, 'english', cache_dir=tmp) if game and language != 'english' else None

        def lookup(keys):
            names = primary.get_many(keys) if primary else {}
            if english:
                names.update(english.get_many([key for key in keys if key not in names]))
            return names

        loc.for_session = lambda _: SimpleNamespace(get_many=lookup)
        readers = {"ideas": scripts.idea_slots, "techs": scripts.tech_costs}
        scripts.for_session = lambda _, kind: readers[kind](game, mods) if game else {}
        # 避免在用户目录为这次只读请求留下作者脚本索引。
        scripts._cache_dir = lambda: tmp
        # 用作者的 save_state 读取明确指定的存档。禁止它探测正在运行的游戏。
        assemble.find_save = lambda *args: (filename, None)
        with SaveFile(filename, use_cache=False) as save:
            queries.open_save = lambda _: save
            result = assemble.collect(session, tag=tag, sections=assemble.SECTIONS, save=filename, limit=sys.maxsize)
    raw_save = result["_raw"].get("save") or {}
    sections = {}
    for key in assemble.SECTIONS:
        section = result.get(key) or {}
        sources = section.get("_sources", {})
        values = {k: v for k, v in section.items() if k != "_sources"}
        saved = raw_save.get(key) or {}
        if saved:
            # 合成报告漏掉的原作者字段也保留，如基础稳定度、原始名称键。
            saved_fields = [k for k, value in saved.items() if value is not None and (k not in values or value != values[k])]
            for field in saved_fields:
                # 同名且作者的合成报告换了含义时，保留两者的出处。
                dest = f"save.{field}" if field in values else field
                values[dest] = saved[field]
                sources.setdefault("save", {"as_of": raw_save.get("save_date"), "fields": []})["fields"].append(dest)
        sections[key] = {"values": values, "sources": sources}
    save_source = result["sources"].get("save", {})
    if request["source"] == "save" and not raw_save:
        return {"reason": "save_model_unavailable", "detail": save_source.get("error"), "sections": {}}
    # 名称和提示一并从同一套游戏文件查。原始数据照旧保留供存档核对。
    keys = set()

    resources = set()

    def collect_refs(value, field=None):
        if isinstance(value, dict):
            for key, child in value.items():
                collect_refs(key)
                collect_refs(child, key)
        elif isinstance(value, list):
            for child in value:
                collect_refs(child, field)
        elif isinstance(value, str) and re.fullmatch(r"[A-Za-z_][\w.\-]*", value, re.ASCII):
            keys.add(value)
            if field in {"short_of", "short_of_resources", "production_short_of"}:
                resources.add(value)

    if lookup:
        for section in sections.values():
            for field, value in section["values"].items():
                collect_refs(field)
                collect_refs(value, field)
    # 游戏的生产本地化将资源名字放在 PRODUCTION_MATERIALS_ 命名空间。
    resource_keys = {f"PRODUCTION_MATERIALS_{key.upper()}": key for key in resources}
    labels = lookup(sorted(keys | {f"{key}_desc" for key in keys} | resource_keys.keys())) if keys else {}
    for qualified, key in resource_keys.items():
        if qualified in labels:
            labels.setdefault(key, labels[qualified])
    return {"sections": sections, "labels": labels, "asOf": result.get("date"), "name": result.get("name")}


def main():
    data = sys.stdin.buffer
    request = json.loads(data.readline())
    with tempfile.TemporaryDirectory(prefix="tavern-hoi4-state-") as tmp:
        result = report(request, data, tmp)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
