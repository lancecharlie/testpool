"""Fingerprints of Python source files for keying a pytest step by what it executed.

Reads {"files": [absolute paths]} as JSON from the file named by its argument and writes one JSON object to stdout:
{"version": ..., "files": {path: {"blob": git blob sha of the bytes parsed, "skeleton": sha, "defs": {qualname: sha},
"classes": [qualname]} or null}}. The blob sha says which content the fingerprint is of, so a file edited after the
caller hashed it is not filed under the old content.

A file splits into blocks. Each function's body is its own block; everything else is the skeleton: module-level
statements, class bodies, and each function's header (name, parameters and their defaults, annotations, decorators,
docstring), which run when the module is imported or the enclosing body runs. A function defined inside another one
leaves its header in the outer body's block. Qualnames follow CPython's co_qualname (C.m, f.<locals>.g); functions
sharing one (a property's getter and setter, a def in each branch of an if) share one block.

Hashes are of the AST without positions, so an edit that moves code or only changes comments or formatting changes
no hash. A file that cannot be read or parsed is null, and testpool keys it by its bytes instead.
"""

import ast
import hashlib
import json
import sys

VERSION = f"1 py{sys.version_info[0]}.{sys.version_info[1]}"
_DEFS = (ast.FunctionDef, ast.AsyncFunctionDef)


def _sha(node):
    return hashlib.sha1(ast.dump(node, include_attributes=False).encode()).hexdigest()


def _docstring(body):
    first = body[0] if body else None
    if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
        return [first], body[1:]
    return [], body


def fingerprint(source):
    tree = ast.parse(source)
    defs = {}
    classes = []

    def header(node, scope):
        """The def as the enclosing block sees it; its body becomes its own block under its qualname."""
        name = scope + node.name
        doc, rest = _docstring(node.body)
        body = ast.Module(body=[rewrite(stmt, name + ".<locals>.") for stmt in rest], type_ignores=[])
        defs.setdefault(name, []).append(_sha(body))
        kept = type(node)(
            name=node.name,
            args=node.args,
            body=doc or [ast.Pass()],
            decorator_list=node.decorator_list,
            returns=node.returns,
            type_comment=None,
            **({"type_params": node.type_params} if hasattr(node, "type_params") else {}),
        )
        return kept

    def rewrite(node, scope):
        """node with every def under it replaced by its header; scope is the qualname prefix of names bound here."""
        if isinstance(node, _DEFS):
            return header(node, scope)
        if isinstance(node, ast.ClassDef):
            name = scope + node.name
            classes.append(name)
            inner = name + "."
            node = ast.ClassDef(
                name=node.name,
                bases=node.bases,
                keywords=node.keywords,
                body=[rewrite(stmt, inner) for stmt in node.body],
                decorator_list=node.decorator_list,
                **({"type_params": node.type_params} if hasattr(node, "type_params") else {}),
            )
            return node
        # statements holding statements (if, for, while, try, with, match): defs inside keep this scope
        for field, value in ast.iter_fields(node):
            if isinstance(value, list) and value and isinstance(value[0], ast.AST):
                setattr(node, field, [rewrite(item, scope) if isinstance(item, ast.AST) else item for item in value])
            elif isinstance(value, ast.AST) and not isinstance(value, ast.expr):
                setattr(node, field, rewrite(value, scope))
        return node

    skeleton = ast.Module(body=[rewrite(stmt, "") for stmt in tree.body], type_ignores=[])
    return {
        "skeleton": _sha(skeleton),
        "defs": {name: hashlib.sha1("\n".join(shas).encode()).hexdigest() for name, shas in defs.items()},
        "classes": sorted(set(classes)),
    }


def main():
    with open(sys.argv[1], encoding="utf-8") as handle:
        request = json.load(handle)
    out = {}
    for path in request["files"]:
        try:
            with open(path, "rb") as handle:
                data = handle.read()
            blob = hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()
            out[path] = {"blob": blob, **fingerprint(data)}
        except (OSError, SyntaxError, ValueError, RecursionError):
            out[path] = None
    json.dump({"version": VERSION, "files": out}, sys.stdout)


if __name__ == "__main__":
    main()
