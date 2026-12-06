# Contributing

## Setup

Requires Node >= 22.19 and git; Python 3 for the Python test scanning (`tools/pyscan.py`).

```sh
git clone https://github.com/lancecharlie/testpool.git
cd testpool
npm ci
npm run check   # biome and tsc --noEmit
npm test        # this project's own tests
```

`npm test` needs the tree committed, because whole-tree keys read tracked files. The real-AWS test arm is skipped unless `REMOTE_SUITE_REAL_AWS=1` is set; it starts a billed instance.

To try a change from an agent, register the server from your clone (see the README) and reconnect the client: a running server keeps the code it started with.

## Code

How the code is organised, what one run does and what is kept between runs are in [ARCHITECTURE.md](ARCHITECTURE.md). testpool was split out of a larger private project, and some code comments still cite its rulings and tickets; they record why code is the way it is and need no lookup.

## Releases

The version is in `package.json`, each release is the git tag `vX.Y.Z`, and [CHANGELOG.md](CHANGELOG.md) says what is public and what each release changed.

To release, set the version in `package.json` and `package-lock.json` and add its `CHANGELOG.md` section, all before tagging, so the tag holds them (a test keeps the three in step). Commit, then tag `vX.Y.Z`. Afterwards, tell whoever pinned an older version what changed; this repository's documents do not name a current version, so they need no edit after the tag.
