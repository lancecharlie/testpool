#!/usr/bin/env python3
"""pyscan.py — what the TS suite (src/testpool/python_scan.ts) needs to know about Python source, standard library only.

Extracted from tag backup/pre-ci-import (tools/dep_graph.py: Graph, closures, affected, data_readers; tools/testpool/suite.py:
scan_classes, class_methods) when the rule source lost its Python face (ci ticket 13-17, an internal ruling).
The R: neighbours come from parsing docs/code_index.txt directly and the test globs from adhoc_jobs/config/landing.json directly;
nothing here imports code_index, land or landing. It leaves with the last .py test in tests.tsv.

  python3 tools/pyscan.py [--json] [--root R]   one line per test (or {test: [closure files]})
  python3 tools/pyscan.py --self-test
"""
from __future__ import annotations

import argparse
import ast
import fnmatch
import hashlib
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SLICE_CAP = 12          # a call with more string constants than this only offers each constant alone, not every joined run
INDEX_ROW = re.compile(r"^(?P<path>[^:]+): F:.*? \| R:(?P<r>.*?) \| A:.*? \| S:.* @[0-9a-f]+ L\d+$")


def blob_sha(path: Path) -> str:
    data = path.read_bytes()
    # git blob id, not a security use (bandit B324)
    return hashlib.sha1(b"blob %d\0" % len(data) + data, usedforsecurity=False).hexdigest()


def index_neighbours(wt) -> dict[str, list[str]]:
    """path -> its R: paths, parsed from docs/code_index.txt of `wt`; a tree without the file has none."""
    try:
        text = (Path(wt) / "docs/code_index.txt").read_text(encoding="utf-8")
    except OSError:
        return {}
    out = {}
    for line in text.splitlines():
        m = INDEX_ROW.match(line)
        if m:
            out[m.group("path")] = [p.strip() for p in m.group("r").split(",") if p.strip() and p.strip() != "-"]
    return out


def test_globs(wt) -> list[str]:
    """landing.json's `tests` value: the tree's own (root or claude layout), else this library's."""
    for d in (Path(wt) / "adhoc_jobs/config", Path(wt) / ".claude/adhoc_jobs/config", ROOT / "adhoc_jobs/config"):
        f = d / "landing.json"
        if f.is_file():
            if d == ROOT / "adhoc_jobs/config" and Path(wt).resolve() != ROOT:
                print(f"pyscan: {wt} has no landing.json; using this library's test globs ({f})", file=sys.stderr)
            got = json.loads(f.read_text(encoding="utf-8")).get("tests")
            value = got.get("value") if isinstance(got, dict) else got
            if not isinstance(value, list):
                raise ValueError(f"{f}: tests is not a list")
            return value
    return []


def all_test_files(wt, globs) -> list[str]:
    wt = Path(wt)
    return sorted({str(f.relative_to(wt)) for g in globs for f in wt.glob(g) if f.is_file()})


def ordered_consts(node) -> list[str]:
    """The string constants under `node`, in source order."""
    if isinstance(node, ast.Constant):
        return [node.value] if isinstance(node.value, str) else []
    return [c for child in ast.iter_child_nodes(node) for c in ordered_consts(child)]


def path_candidates(tree) -> set[str]:
    """Every relative path a constant, or a run of constants in one call or `/` chain, spells."""
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            out.add(node.value)
        elif isinstance(node, (ast.Call, ast.BinOp)):
            cs = ordered_consts(node)
            if len(cs) <= SLICE_CAP:
                out.update("/".join(cs[i:j]) for i in range(len(cs)) for j in range(i + 1, len(cs) + 1))
    return {c for c in out if c.endswith(".py") and "\n" not in c}


def inserted_dirs(tree) -> list[str]:
    """The directories (as spelled by string constants) that `sys.path.insert/append` calls add."""
    out = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and node.args and ast.unparse(node.func) in ("sys.path.insert", "sys.path.append"):
            cs = ordered_consts(node.args[-1])
            if cs:
                out.append("/".join(cs))
    return out


def scan(tree) -> dict:
    """What a file's own text says about its edges: imports as [level, module, names], path candidates, inserted dirs. A function of the content
    alone (nothing is resolved against a path or the tree), so it can be cached by blob sha."""
    imports = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imports.append([0, "", [a.name for a in node.names]])
        elif isinstance(node, ast.ImportFrom):
            imports.append([node.level, node.module or "", [a.name for a in node.names]])
    return {"imports": imports, "paths": sorted(path_candidates(tree)), "dirs": inserted_dirs(tree)}


_CACHES: dict[Path, "BlobCache"] = {}


def cache_dir() -> Path:
    return Path(os.environ.get("DEP_GRAPH_CACHE_DIR") or ROOT / ".claude" / "data")


def forget_caches() -> None:
    """Drop the in-process copies; the next use reads the files again."""
    _CACHES.clear()


class BlobCache:
    """A json dict keyed by git blob sha, on disk and in this process. A file that is missing or does not parse reads as empty; a write that
    fails is dropped (the cache is an optimisation); the write is temp file plus os.replace, since land and nightly run at the same time."""

    def __init__(self, path: Path):
        self.path = path
        self.data = self._read()
        self.dirty = False

    def _read(self) -> dict:
        try:
            got = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return got if isinstance(got, dict) else {}

    def get(self, sha: str):
        return self.data.get(sha)

    def put(self, sha: str, value) -> None:
        if self.data.get(sha) != value:
            self.data[sha] = value
            self.dirty = True

    def flush(self) -> None:
        if not self.dirty:
            return
        merged = {**self._read(), **self.data}
        tmp = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=self.path.parent, prefix=self.path.name + ".", delete=False) as f:
                tmp = f.name
                json.dump(merged, f, sort_keys=True)
            os.replace(tmp, self.path)
            self.dirty = False
        except OSError:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass


def blob_cache(name: str) -> BlobCache:
    path = cache_dir() / name
    if path not in _CACHES:
        _CACHES[path] = BlobCache(path)
    return _CACHES[path]


def within(base: str, rel: str) -> str | None:
    """`rel` under `base`, normalised, as a path relative to the tree root; None when it leaves the tree."""
    p = os.path.normpath(os.path.join(base, rel))
    return None if p.startswith("..") or os.path.isabs(p) else p


class Graph:
    """The import graph of one tree; parses each file once."""

    def __init__(self, wt):
        self.wt = Path(wt)
        self._edges: dict[str, set[str]] = {}
        self._rows = None
        self._parse = blob_cache("closure_parse.json")
        self._scans = blob_cache("dep_edges.json")

    def is_file(self, rel: str) -> bool:
        return (self.wt / rel).is_file()

    def module_files(self, dotted: str, dirs) -> set[str]:
        parts = dotted.split(".")
        found = set()
        for d in dirs:
            for i in range(1, len(parts) + 1):
                base = os.path.join(d, *parts[:i])
                for cand in (base + ".py", os.path.join(base, "__init__.py")):
                    if self.is_file(cand):
                        found.add(os.path.normpath(cand))
        return found

    def import_edges(self, rel: str, imports, dirs) -> set[str]:
        out = set()
        for level, mod, names in imports:
            where = dirs
            if level:
                up = os.path.dirname(rel)
                for _ in range(level - 1):
                    up = os.path.dirname(up)
                where = [up]
            if mod:
                out |= self.module_files(mod, where)
            for a in names:
                out |= self.module_files(f"{mod}.{a}" if mod else a, where)
        return out

    def path_edges(self, rel: str, candidates) -> set[str]:
        out = set()
        for c in candidates:
            for base in (os.path.dirname(rel), ""):
                p = within(base, c)
                if p and self.is_file(p):
                    out.add(p)
        return out

    def edges(self, rel: str) -> set[str]:
        if rel not in self._edges:
            self._edges[rel] = self._compute(rel)
        return self._edges[rel]

    def scanned(self, rel: str) -> dict | None:
        """`scan` of the file, cached by blob sha (dep_edges.json); None when it cannot be read or does not parse. Fills the parse verdict too."""
        try:
            sha = blob_sha(self.wt / rel)
        except OSError:
            return None
        got = self._scans.get(sha)
        if got is not None:
            self._parse.put(sha, "ok")
            return got
        try:
            got = scan(ast.parse((self.wt / rel).read_text(encoding="utf-8")))
        except (OSError, SyntaxError, ValueError):
            self._parse.put(sha, "fail")
            return None
        self._scans.put(sha, got)
        self._parse.put(sha, "ok")
        return got

    def parses(self, rel: str) -> bool:
        """Whether the .py file reads and parses (closure_parse.json); only its content decides, so the blob sha is the whole key."""
        try:
            verdict = self._parse.get(blob_sha(self.wt / rel))
        except OSError:
            return False
        return verdict == "ok" if verdict is not None else self.scanned(rel) is not None

    def flush(self) -> None:
        self._parse.flush()
        self._scans.flush()

    def _compute(self, rel: str) -> set[str]:
        refs = self.scanned(rel)
        if refs is None:
            return set()
        fdir = os.path.dirname(rel)
        dirs = [fdir, ""]
        for d in refs["dirs"]:
            dirs += [p for p in (within(fdir, d), within("", d)) if p and (self.wt / p).is_dir()]
        return (self.import_edges(rel, refs["imports"], dirs) | self.path_edges(rel, refs["paths"])) - {rel}

    def index_reads(self) -> dict[str, list[str]]:
        if self._rows is None:
            self._rows = index_neighbours(self.wt)
        return self._rows

    def closure(self, test: str) -> list[str]:
        if not self.is_file(test):
            return []
        seen, todo = {test}, [test]
        while todo:
            for e in self.edges(todo.pop()):
                if e not in seen:
                    seen.add(e)
                    todo.append(e)
        reads = self.index_reads()
        seen |= {r for m in list(seen) for r in reads.get(m, []) if self.is_file(r)}
        self.flush()
        return sorted(seen)


def test_files(wt) -> list[str]:
    return all_test_files(wt, test_globs(wt))


def closures(wt) -> dict[str, list[str]]:
    g = Graph(wt)
    return {t: g.closure(t) for t in test_files(wt)}


def affected(wt, changed) -> set[str]:
    """The tests whose closure contains any of the changed files."""
    ch = set(changed)
    return {t for t, c in closures(wt).items() if ch & set(c)}


def seg_match(path: str, pat: str) -> bool:
    """A glob pattern against the tail of a path, one segment per segment: glob's `*` stops at a `/`, fnmatch's does not (`docs/*.md` is not `docs/plans/p.md`). A `**` pattern falls back to fnmatch."""
    if "**" in pat:
        return fnmatch.fnmatch(path, pat) or fnmatch.fnmatch(path, "*/" + pat.lstrip("/"))
    ps, xs = path.split("/"), pat.strip("/").split("/")
    return len(xs) <= len(ps) and all(fnmatch.fnmatch(a, b) for a, b in zip(ps[-len(xs):], xs))


def glob_base(call) -> list[str] | None:
    """The string constants of the directory a `X.glob(...)` call scans (`base / "sessions"` gives ["sessions"]); None when it has none (`Path(__file__).parent`, a variable) and for the module functions glob.glob/iglob, whose directory is the cwd or inside the pattern."""
    import ast
    f = call.func
    if not isinstance(f, ast.Attribute) or (isinstance(f.value, ast.Name) and f.value.id == "glob"):
        return None
    return [a.value for a in ast.walk(f.value) if isinstance(a, ast.Constant) and isinstance(a.value, str)] or None          # no constant: the directory is unknown, not known and unreachable


def data_readers(wt: Path, closures: dict[str, list[str]], data: list[str]) -> tuple[set[str], str | None, dict[str, str], dict[str, str]]:
    """Which tests may read a data path (not a .py: dep_graph has no edge to it). A test reads it when a string constant in a file of its import closure
    contains the path or its basename (a relative spelling such as `Path(__file__).parent / "x.json"` leaves only the basename), or equals a directory above it (a directory scan).
    A closure file that calls glob/rglob/iglob names its data by a pattern: its tests count as readers of a data path that the pattern (string constants in the call's arguments, as is or
    joined; a lone "*" is not matched by itself) matches by fnmatch, on the whole path or its tail; a call whose arguments hold no string constant (the pattern is a variable) is not counted (the fourth value names those tests; the cas line says so). A top-level directory constant alone ("tools") says nothing and does not count. A file that scans a directory (iterdir, os.listdir,
    os.scandir, os.walk) counts when a string constant of the file ends a directory above the data path at a path boundary (`listdir("config")` for adhoc_jobs/config/x.json); a file that
    builds a path in an f-string counts when one of its static pieces is a prefix or suffix of the data path or a directory above it (f"tools/{n}.tsv" for tools/pending.tsv). An f-string
    that only prints a message or a command joins up with no moved path and does not count. The third value says which test counted and why; the fourth, which tests were not counted for a glob pattern that is a variable. The second value says why nothing can be said
    (a closure file whose source cannot be read or parsed), else None. Limit: a test that reads data through a script outside its import closure (a subprocess), or that scans a directory
    named by no constant (`Path(__file__).parent.iterdir()`), is not seen; the nightly full suite covers that. It does not touch the step keys: only catch_up's choice of what runs again."""
    import ast
    ancestors = {p: {"/".join(p.split("/")[:i]) for i in range(1, p.count("/") + 1)} for p in data}
    def joins(piece: str, p: str) -> bool:
        s = piece.strip().strip("/")
        # a bare extension piece (f"{n}.json") would suffix every data path of that type, so it does not join
        return len(s) >= 4 and not (s.startswith(".") and "/" not in s) and (os.path.basename(p) in s or ("/" in s and any(q.startswith(s) or q.endswith(s) for q in ancestors[p] | {p})))          # a one-component piece ("tools/") is in every closure
    def names_dir(c: str, p: str) -> bool:
        s = c.strip().strip("/")
        return bool(s) and any(q.endswith("/" + s) or (q == s and "/" in q) for q in ancestors[p])          # the top-level directory alone ("tools", "docs") is in nearly every closure: it says nothing
    facts: dict[str, tuple[list[str], str | None, str | None, list[str]] | None] = {}
    def scan(rel: str):
        """(string constants, the glob call it makes, the directory scan it makes, the static pieces of its f-strings), or None when the source cannot be read."""
        if rel not in facts:
            try:
                nodes = list(ast.walk(ast.parse((wt / rel).read_text(encoding="utf-8"))))
            except (OSError, SyntaxError, ValueError):
                facts[rel] = None
                return None
            calls = {getattr(n.func, "attr", None) or getattr(n.func, "id", None) for n in nodes if isinstance(n, ast.Call)}
            facts[rel] = ([n.value for n in nodes if isinstance(n, ast.Constant) and isinstance(n.value, str)],
                          [([a.value for arg in n.args for a in ast.walk(arg) if isinstance(a, ast.Constant) and isinstance(a.value, str)] or None, glob_base(n))
                           for n in nodes if isinstance(n, ast.Call) and (getattr(n.func, "attr", None) or getattr(n.func, "id", None)) in ("glob", "rglob", "iglob")], next((c for c in ("iterdir", "listdir", "scandir", "walk") if c in calls), None),
                          [v.value for n in nodes if isinstance(n, ast.JoinedStr) for v in n.values if isinstance(v, ast.Constant) and isinstance(v.value, str)])
        return facts[rel]
    def why(rel: str, got) -> tuple[str | None, bool]:
        """(the reason this file's data access reaches a moved path or None, whether it makes a glob call whose pattern is a variable)."""
        variable_glob = False
        cs, globs, scan_call, pieces = got
        for pats, base in globs:          # a pattern constant that matches a moved path; a call with no constant (the pattern is a variable) is not counted, the caller says so
            if pats is None:
                variable_glob = True
                continue
            lits = [x for x in ["/".join(pats)] + [x for x in pats if "/" in x.strip("/")] if x.strip("*?[]/")]          # the joined whole, or a piece that carries its own directory part: a lone `*.json` of os.path.join(R, "*", "x", "*.json") is not the pattern
            if any(seg_match(p, x) and (base is None or "/" in x.strip("/") or any(names_dir(b, p) for b in base)) for x in lits for p in data):          # a pattern with no directory part matches in every directory by its tail: the receiver's constants must reach the path's directory
                return f"{rel} calls glob() with a pattern that matches a moved path", variable_glob
        if scan_call and any(names_dir(c, p) for c in cs for p in data):
            return f"{rel} scans a directory ({scan_call}()) named relatively", variable_glob
        if any(joins(x, p) for x in pieces for p in data):
            return f"{rel} builds a path in an f-string that joins up with a moved path", variable_glob
        return None, variable_glob
    reached, unreadable, dynamic, variable = set(), [], {}, {}
    for test, files in closures.items():
        unseen: list[str] = []
        for rel in files:
            if rel in data:
                reached.add(test)
                break
            if not rel.endswith(".py"):
                continue
            got = scan(rel)
            if got is None:
                unreadable.append(rel)
                break
            if any(os.path.basename(p) in c or p in c or ("/" in c.strip("/") and c.strip("/") in ancestors[p]) for c in got[0] for p in data):
                reached.add(test)
                break
            reason, variable_glob = why(rel, got)
            if variable_glob:
                unseen.append(rel)
            if reason:
                reached.add(test)
                dynamic[test] = reason
                break
        else:
            if unseen:
                variable[test] = unseen[0]
    return reached, (f"{unreadable[0]} cannot be read (at least 1 such file): source unreadable" if unreadable else None), dynamic, variable


def scan_classes(path: Path) -> tuple[list[str], str]:
    """(TestCase classes of a test file in file order, why there are none), read with `ast` (the file is never imported). A class counts when a base is
    `TestCase`, a class defined here that counts, or a name imported from a `*fixtures` module (land_fixtures.Repo); any other base (Exception, tuple, Enum) does not.
    A file with setUpModule/tearDownModule or a top-level `test_` function has module-level state a class step would not share, and a file with no such class
    is not unittest-shaped: both give no classes and the reason (the file then stays one step, and the caller says so)."""
    try:
        tree = ast.parse(Path(path).read_text(encoding="utf-8"))
    except (OSError, SyntaxError, ValueError) as e:
        return [], f"cannot be parsed ({type(e).__name__})"
    funcs = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    bad = next((n.name for n in funcs if n.name.startswith("test_") or n.name in ("setUpModule", "tearDownModule")), None)
    if bad:
        return [], f"has module-level {bad}"
    fixtures = {a.asname or a.name for n in tree.body if isinstance(n, ast.ImportFrom) and (n.module or "").endswith("fixtures") for a in n.names}
    classes = {n.name: n for n in tree.body if isinstance(n, ast.ClassDef)}
    found: dict[str, bool] = {}

    def is_case(c: ast.ClassDef) -> bool:
        if c.name not in found:
            found[c.name] = False          # a base cycle is not a test class
            names = [b.id if isinstance(b, ast.Name) else b.attr if isinstance(b, ast.Attribute) else "" for b in c.bases]
            found[c.name] = any(n == "TestCase" or n in fixtures or (n in classes and is_case(classes[n])) for n in names)
        return found[c.name]

    got = [c.name for c in classes.values() if is_case(c)]
    return got, "" if got else "has no TestCase class"



def class_methods(path: Path) -> dict[str, tuple[list[str], str]]:
    """class -> (test methods it runs in definition order, base first and inherited ones included; why it cannot be split by method, or ""), read with `ast`.
    A base imported from a module beside the test file (land_fixtures) is read there. A method is a step when its name starts with unittest's own prefix (TestLoader.testMethodPrefix, `test`). It cannot be split when its methods share class-level
    state (setUpClass/tearDownClass) or when a base is not defined in the file or `TestCase` (or cannot be read: their methods and class state are out of sight)."""
    prefix = unittest.TestLoader.testMethodPrefix
    modules: dict[Path, tuple[dict, dict]] = {}

    def load(p: Path):          # (classes, imported name -> module file beside p) of a file; ({}, {}) when it cannot be read
        if p not in modules:
            try:
                tree = ast.parse(p.read_text(encoding="utf-8"))
            except (OSError, SyntaxError, ValueError):
                tree = ast.Module(body=[], type_ignores=[])
            imp = {a.asname or a.name: p.with_name(n.module + ".py") for n in tree.body if isinstance(n, ast.ImportFrom) and n.module and "." not in n.module for a in n.names}
            modules[p] = ({n.name: n for n in tree.body if isinstance(n, ast.ClassDef)}, imp)
        return modules[p]

    def walk(c: ast.ClassDef, home: Path, seen: tuple = ()) -> tuple[list[str], str]:
        classes, imp = load(home)
        names, why = [], ""
        for b in c.bases:
            bn = b.id if isinstance(b, ast.Name) else b.attr if isinstance(b, ast.Attribute) else "?"
            if bn in classes and bn not in seen:
                m, w = walk(classes[bn], home, seen + (c.name,))
            elif bn in imp and bn in load(imp[bn])[0] and (imp[bn], bn) not in seen:          # a base imported from a module beside the test file is read there
                m, w = walk(load(imp[bn])[0][bn], imp[bn], seen + ((imp[bn], bn),))
            elif bn == "TestCase":
                continue
            else:
                m, w = [], f"base {bn} is not readable"
            names += [x for x in m if x not in names]
            why = why or w
        for n in c.body:
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if n.name in ("setUpClass", "tearDownClass"):
                    why = why or f"{n.name} shares class state"
                if n.name.startswith(prefix) and n.name not in names:
                    names.append(n.name)
        return names, why
    path = Path(path)
    classes = load(path)[0]
    return {c: walk(classes[c], path) for c in scan_classes(path)[0]}


def self_test() -> int:
    """A scratch tree: the closure follows an import and an R: row, affected and data_readers see the test, scan_classes and
    class_methods read its TestCase, an unparsable file does not parse."""
    with tempfile.TemporaryDirectory() as d:
        wt = Path(d)
        (wt / "docs").mkdir()
        (wt / "adhoc_jobs/config").mkdir(parents=True)
        (wt / "adhoc_jobs/config/landing.json").write_text(json.dumps({"tests": {"value": ["t/test_*.py"]}}))
        (wt / "t").mkdir()
        (wt / "t/helper.py").write_text("X = 1\n")
        (wt / "t/data.json").write_text("{}")
        (wt / "t/notes.md").write_text("n")
        (wt / "t/bad.py").write_text("def (")
        (wt / "t/test_a.py").write_text("import unittest\nimport helper\nP = 'data.json'\nclass A(unittest.TestCase):\n    def test_x(self): pass\n")
        (wt / "docs/code_index.txt").write_text("t/test_a.py: F:x | R:t/notes.md | A:- | S:- @abc L1\n")
        os.environ["DEP_GRAPH_CACHE_DIR"] = str(wt / "cache")
        arms = [
            ("closure", Graph(wt).closure("t/test_a.py"), ["t/helper.py", "t/notes.md", "t/test_a.py"]),
            ("affected", affected(wt, ["t/helper.py"]), {"t/test_a.py"}),
            ("affected none", affected(wt, ["t/other.py"]), set()),
            ("classes", scan_classes(wt / "t/test_a.py"), (["A"], "")),
            ("methods", class_methods(wt / "t/test_a.py"), {"A": (["test_x"], "")}),
            ("readers", data_readers(wt, closures(wt), ["t/data.json"])[0], {"t/test_a.py"}),
            ("parses", Graph(wt).parses("t/bad.py"), False),
        ]
        fails = [f"{n}: {g!r} != {w!r}" for n, g, w in arms if g != w]
        print("".join(f + "\n" for f in fails) + f"pyscan self-test: {'FAILED' if fails else 'PASSED'} {len(arms)} arms")
        return 1 if fails else 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--root", default=str(ROOT))
    ap.add_argument("--self-test", action="store_true")
    a = ap.parse_args(argv)
    if a.self_test:
        return self_test()
    d = closures(a.root)
    if a.json:
        print(json.dumps(d, indent=1, sort_keys=True))
    else:
        for t, c in sorted(d.items()):
            print(f"{t}\t{len(c)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
