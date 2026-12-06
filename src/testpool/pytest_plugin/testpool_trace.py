"""pytest plugin that testpool loads with -p testpool_trace when it may skip unchanged pytest files.

It records which paths under TESTPOOL_TRACE_ROOT one run depended on, and writes {"complete", "why", "files"} to
TESTPOOL_TRACE_FILE at the end of the session. testpool skips the file next time only if every recorded path is as
it was: a file unchanged, and a path that was absent still absent. Recorded:

- every imported module's source, also when only its .pyc was opened and the module has left sys.modules since
  (mock.patch.dict(sys.modules, ...) removes what was imported inside it);
- every path opened, and every path that code other than pytest's checked with os.path.exists, isfile, isdir,
  lexists, islink or pathlib's exists, is_file, is_dir, stat, lstat, found or not, and whether it was a file, a
  directory or absent;
- for an import that no finder could resolve, the files that would have satisfied it in each directory searched,
  so that adding one (an optional `try: import fast` with a fallback) changes the key.

With sys.monitoring (Python 3.12+), it also writes "functions": for each source file under the root that the run only
imported, never read as data (opened by other code than the import system, or checked with os.path and friends), the
qualnames of its functions that ran, with lambdas and generator expressions folded into the function around them.
testpool then keys such a file by its skeleton and those functions' bodies (testpool_blocks.py), so an edit to a
function this run never called does not rerun it. Line numbers are not part of that key: a test that asserts a line
number of code it ran without reading the source is not rerun when an edit above moves it.

"complete" is false when the run depended on something it cannot record: it started a process (subprocess, os.fork,
multiprocessing), or code other than pytest and the import system listed a directory under the root (a glob over
test cases: a file added there would change the run, and no recorded path would show it).

Not seen: paths outside the root (a symlink pointing out is followed through its in-root name, but a file reached by
an absolute path elsewhere, or a path elsewhere that is a symlink into the root, is not), a bare os.stat call, files
a C extension reads, a module that a new file in an earlier sys.path directory would shadow, and data read at import
time by a plugin that pytest loads before this one. Installed
packages (site-packages, dist-packages, a .venv in the root included) are left to the lock files testpool keys on.
"""

import importlib.machinery
import importlib.util
import json
import os
import pathlib
import sys
import threading

_OUT = os.environ.get("TESTPOOL_TRACE_FILE")
_GIVEN_ROOT = os.path.abspath(os.environ.get("TESTPOOL_TRACE_ROOT", "."))
_ROOTS = tuple({_GIVEN_ROOT, os.path.realpath(_GIVEN_ROOT)})
# site-packages and dist-packages paths are kept: testpool drops those git does not track (installed packages)
_IGNORED = ("__pycache__", ".pytest_cache", ".git")
_STDLIB = os.path.realpath(os.path.dirname(os.__file__)) + os.sep
_PYTEST_OWN = ("_pytest", "pytest", "pluggy", "iniconfig", "py.py")
_paths = set()
_data = set()  # paths read or checked by code other than the import system: keyed by their bytes
_functions = {}  # rel path -> qualnames that ran
_monitoring = [False]
_state = {"complete": True, "why": None}


_PREFIXES = tuple(root + os.sep for root in _ROOTS)
_cwd = [None]  # os.getcwd() on every check is most of its cost; forgotten on each os.chdir
_IGNORED_PARTS = tuple(os.sep + part + os.sep for part in _IGNORED)


def _inside(path):
    """The path relative to the root, or None when it is outside it or ignored. The name as given is used, not the
    resolved one, so a file reached through an in-root symlink is keyed by its in-root name; plain string work, since
    this runs on every os.path.exists call."""
    try:
        text = os.fsdecode(path)
    except (TypeError, ValueError):
        return None
    if not text.startswith(os.sep):
        cwd = _cwd[0]
        if cwd is None:
            cwd = _cwd[0] = os.getcwd()
        text = cwd + os.sep + text
    if "/." in text or "//" in text:
        text = os.path.normpath(text)
    for prefix in _PREFIXES:
        if text.startswith(prefix):
            rel = text[len(prefix) :]
            if not rel or any(part in os.sep + rel + os.sep for part in _IGNORED_PARTS):
                return None
            return rel
    return None


def _record(path, data=False):
    if isinstance(path, (str, bytes, os.PathLike)):
        text = os.fsdecode(path)
        if text.endswith(".pyc") and "__pycache__" in text:
            try:
                text = importlib.util.source_from_cache(text)
            except (ValueError, NotImplementedError):
                return
        rel = _inside(text)
        if rel is not None:
            _paths.add(rel)
            if data:
                _data.add(rel)


def _opened_by_import(depth=2):
    """Whether the first Python frame above an open event is the import system's."""
    frame = sys._getframe(depth)
    while frame is not None:
        name = frame.f_code.co_filename
        if name.startswith("<frozen importlib"):
            return True
        if name.startswith("<frozen ") or name == __file__:
            frame = frame.f_back
            continue
        return False
    return False


def _incomplete(why):
    if _state["complete"]:
        _state["complete"] = False
        _state["why"] = why


def _listed_by_test_code(depth=2):
    """Whether the first caller outside the standard library is code other than pytest's and this plugin's. A listing
    or a check by the import system, or by pytest collecting, has no such caller."""
    frame = sys._getframe(depth)
    while frame is not None:
        name = frame.f_code.co_filename
        if name.startswith("<frozen importlib"):
            return False  # the import system looking for a module: its misses are recorded by _MissedImports
        real = "" if name.startswith("<") else os.path.realpath(name)
        parts = real.split(os.sep)
        if not real or (real.startswith(_STDLIB) and "site-packages" not in parts):
            frame = frame.f_back
            continue
        if real == os.path.realpath(__file__):
            return False
        if "site-packages" in parts:
            after = parts[parts.index("site-packages") + 1 :]
            if after and after[0] in _PYTEST_OWN:
                return False
        return True
    return False


def _audit(event, args):
    if event == "os.chdir":
        _cwd[0] = None
    elif event == "open":
        if args:
            _record(args[0], data=not _opened_by_import())
    elif event == "sqlite3.connect":
        # sqlite opens its database in C, raising no "open" event; a URI (file:x.db?mode=ro) names a path
        if args and isinstance(args[0], (str, bytes, os.PathLike)):
            name = os.fsdecode(args[0])
            if name.startswith("file:"):
                import urllib.parse

                name = urllib.parse.unquote(name[5:].split("?", 1)[0].split("#", 1)[0])
                if name.startswith("//"):
                    name = name[name.find("/", 2) :] if name.find("/", 2) > 0 else ""
            if name and name != ":memory:":
                _record(name, data=True)
    elif event in ("subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn", "os.fork", "os.forkpty"):
        _incomplete(event)
    elif event in ("os.listdir", "os.scandir", "glob.glob", "glob.glob/2"):
        path = args[0] if args and args[0] is not None else "."
        if isinstance(path, int):
            if _listed_by_test_code():
                _incomplete(f"{event} of a file descriptor")
            return
        if not isinstance(path, (str, bytes, os.PathLike)):
            return
        text = os.fsdecode(path)
        if event.startswith("glob"):
            text = os.path.dirname(text) or "."
        if _inside(text) is None and os.path.realpath(text) not in _ROOTS:
            return
        if _listed_by_test_code():
            _incomplete(f"{event} {text}")


_busy = threading.local()


def _wrap(owner, name, method=False):
    """Records the path argument of owner.name. os.stat itself is left alone: replacing it changes what
    os.supports_fd and friends report and makes it unpicklable."""
    original = getattr(owner, name)

    def checked(*args, **kwargs):
        if args and not getattr(_busy, "on", False):
            _busy.on = True
            try:
                # pytest checks every entry it collects past (is it a virtualenv?); those checks are pytest's, and
                # keying on them would tie each test file to its siblings
                if _inside(args[0]) is not None and _listed_by_test_code(2):
                    _record(args[0], data=True)
            finally:
                _busy.on = False
        return original(*args, **kwargs)

    checked.__wrapped__ = original
    checked.__name__ = original.__name__
    checked.__qualname__ = getattr(original, "__qualname__", name)
    checked.__module__ = getattr(original, "__module__", None)
    setattr(owner, name, checked)


_SUPPORTS = ("supports_fd", "supports_dir_fd", "supports_effective_ids", "supports_follow_symlinks")


def _wrap_checks():
    for name in ("exists", "lexists", "isfile", "isdir", "islink"):
        _wrap(os.path, name)
    # os.access raises no audit event; the os.supports_* sets name it, so the wrapper takes its place there
    original = os.access
    _wrap(os, "access")
    # a symlink is keyed by where it points too, so a test reading the link itself is recorded
    _wrap(os, "readlink")
    _wrap(os.path, "realpath")
    for name in _SUPPORTS:
        found = getattr(os, name, None)
        if isinstance(found, set) and original in found:
            found.discard(original)
            found.add(os.access)
    for name in ("exists", "is_file", "is_dir", "stat", "lstat"):
        if hasattr(pathlib.Path, name):
            _wrap(pathlib.Path, name)


class _MissedImports:
    """Last on sys.meta_path, so reached only when every other finder failed. Records the files that would have
    satisfied the import in each directory searched, and resolves nothing."""

    @staticmethod
    def find_spec(fullname, path=None, target=None):
        machinery = importlib.machinery
        leaf = fullname.rpartition(".")[2]
        suffixes = list(machinery.SOURCE_SUFFIXES) + list(machinery.EXTENSION_SUFFIXES)
        for directory in path if path is not None else sys.path:
            if not isinstance(directory, str):
                continue
            base = os.path.join(directory or os.getcwd(), leaf)
            if _inside(base) is None:
                continue
            _record(base)  # a directory appearing here would be a namespace package
            for suffix in suffixes:
                _record(base + suffix)
            _record(os.path.join(base, "__init__.py"))
        return None


def _patch_fork_exec():
    """multiprocessing's spawn and forkserver start processes through _posixsubprocess.fork_exec, which raises no
    audit event, so it is wrapped."""
    try:
        import _posixsubprocess
    except ImportError:
        return
    original = _posixsubprocess.fork_exec

    def fork_exec(*args, **kwargs):
        _incomplete("_posixsubprocess.fork_exec")
        return original(*args, **kwargs)

    _posixsubprocess.fork_exec = fork_exec


def _fold(qualname):
    """The function a code object belongs to: f.<locals>.<lambda> and f.<locals>.<genexpr> run as part of f."""
    parts = qualname.split(".")
    while parts and parts[-1].startswith("<"):
        parts.pop()
    return ".".join(parts)


_rel_of = {}


def _started(code, offset):
    filename = code.co_filename
    rel = _rel_of.get(filename, False)
    if rel is False:
        rel = _rel_of[filename] = _inside(filename) if filename.endswith(".py") else None
    if rel is not None:
        name = _fold(code.co_qualname)
        if name:
            _functions.setdefault(rel, set()).add(name)
    return sys.monitoring.DISABLE


def _monitor():
    monitoring = getattr(sys, "monitoring", None)
    if monitoring is None:
        return
    for tool in (3, 4):
        try:
            monitoring.use_tool_id(tool, "testpool_trace")
        except ValueError:
            continue  # taken by another tool (a debugger, coverage): try the next, else key whole files
        monitoring.register_callback(tool, monitoring.events.PY_START, _started)
        monitoring.set_events(tool, monitoring.events.PY_START)
        _monitoring[0] = True
        return


if _OUT:
    if hasattr(sys, "addaudithook"):
        sys.addaudithook(_audit)
        _wrap_checks()
        sys.meta_path.append(_MissedImports)
        _patch_fork_exec()
        _monitor()
    else:
        _incomplete("this Python has no audit hooks (needs 3.8)")


def pytest_sessionfinish(session, exitstatus):
    if not _OUT:
        return
    for module in list(sys.modules.values()):
        path = getattr(module, "__file__", None)
        if isinstance(path, str):
            _record(path)
    # testpool keys each path as a file's content, a directory, or absent, so all of them are kept
    files = sorted(_paths)
    result = {"complete": _state["complete"], "why": _state["why"], "files": files}
    if _monitoring[0]:
        result["functions"] = {
            rel: sorted(_functions.get(rel, ())) for rel in files if rel.endswith(".py") and rel not in _data
        }
    with open(_OUT, "w", encoding="utf-8") as out:
        json.dump(result, out)
